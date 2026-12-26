// #9844: a message the daemon refused reads "Not sent" on its bubble, a dispatched one does not, and the
// "Stop was not sent" notice goes when the connection comes back. The real <App /> on the real store
// (app-shell.fixture.tsx) in a real browser; exits non-zero when an expectation fails.
//
//   node packages/dashboard/scripts/refused-message.smoke.mjs            # asserts
//   REFUSED_SCREENSHOTS=/some/dir node packages/dashboard/scripts/refused-message.smoke.mjs   # also writes PNGs
//
// Not wired into CI (the vitest tests are the gate); it is the manual check, run for the screenshots.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../', import.meta.url))
const shots = process.env.REFUSED_SCREENSHOTS
const vite = await createServer({
  root, base: '/', logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  plugins: [{
    name: 'refused-message-fixture',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith('/__app-shell')) return next()
        try {
          const meta = '<meta name="chroxy-config" content=\'{"authRequired":false}\'>'
          const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head>${meta}</head><body><div id="root"></div><script type="module" src="/scripts/app-shell.fixture.tsx"></script></body></html>`)
          res.setHeader('Content-Type', 'text/html')
          res.end(html)
        } catch (error) { next(error) }
      })
    },
  }],
})
await vite.listen()
const base = `http://127.0.0.1:${vite.httpServer.address().port}/__app-shell`
const browser = await chromium.launch({ headless: true })
try {
  if (shots) await mkdir(shots, { recursive: true })
  const open = async (query) => {
    const context = await browser.newContext({ viewport: { width: 900, height: 640 }, serviceWorkers: 'block', colorScheme: 'dark' })
    await context.routeWebSocket(/.*/, (ws) => ws.close())
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    await page.goto(`${base}?${query}`)
    await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
    return { context, page }
  }

  {
    const { context, page } = await open('refused=1&turn=0')
    const refused = page.getByTestId('msg-not-sent-u2')
    await refused.waitFor({ state: 'visible' })
    assert.equal((await refused.textContent())?.trim(), 'Not sent')
    assert.equal(await page.getByTestId('msg-not-sent-u1').count(), 0, 'the dispatched message carries no mark')
    assert.equal(await page.getByTestId('msg-queued-u2').count(), 0, 'the refused message carries no Queued badge')
    if (shots) await page.screenshot({ path: join(shots, 'refused-message-dashboard.png') })
    await context.close()
  }

  {
    const { context, page } = await open('stopnotice=1&phase=reconnecting')
    const sentence = 'Stop cannot reach the server: reconnecting. The turn may still be running.'
    await page.getByText(sentence).first().waitFor({ state: 'visible' })
    if (shots) await page.screenshot({ path: join(shots, 'stop-notice-during-outage-dashboard.png') })
    await page.evaluate(() => window.__reconnect())
    await page.getByText(sentence).first().waitFor({ state: 'detached' })
    if (shots) await page.screenshot({ path: join(shots, 'stop-notice-after-reconnect-dashboard.png') })
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await vite.close()
}
