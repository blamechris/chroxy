// #10324: real App/store smoke for final uncertainty, provisional send, Stop and late completion.
// UNCERTAIN_SCREENSHOTS=/dir node packages/dashboard/scripts/uncertain-delivery.smoke.mjs
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../', import.meta.url))
const shots = process.env.UNCERTAIN_SCREENSHOTS
const vite = await createServer({
  root, base: '/', logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  plugins: [{
    name: 'uncertain-delivery-fixture',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith('/__app-shell')) return next()
        try {
          const meta = '<meta name="color-scheme" content="dark"><meta name="chroxy-config" content=\'{"authRequired":false}\'>'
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

  const { context, page } = await open('uncertain=1')
  const note = page.getByTestId('msg-delivery-uncertain-u1')
  await note.waitFor({ state: 'visible' })
  assert.equal((await note.textContent())?.trim(), 'May not have been delivered. Check for a reply before sending it again.')
  assert.equal(await page.getByTestId('msg-delivery-uncertain-u2').count(), 0, 'provisional uncertainty is quiet')
  assert.equal(await page.getByTestId('msg-delivery-uncertain-u3').count(), 0, 'Stop before confirmation is quiet')
  assert.equal(await page.getByTestId('msg-not-sent-restore-u1').count(), 0, 'no resend control')
  if (shots) await page.screenshot({ path: join(shots, 'uncertain-delivery-dashboard.png') })
  await page.evaluate(() => window.__completeUncertain())
  await note.waitFor({ state: 'detached' })
  if (shots) await page.screenshot({ path: join(shots, 'uncertain-delivery-after-completion-dashboard.png') })
  await context.close()
  console.log('ok')
} finally {
  await browser.close()
  await vite.close()
}
