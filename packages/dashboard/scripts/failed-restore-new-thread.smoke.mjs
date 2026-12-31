// Real component, store and message handler with production CSS; a local fake socket never spawns a provider.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../', import.meta.url))
const shots = process.env.FAILED_RESTORE_SCREENSHOTS || '/tmp/chroxy-p2-smoke'
const vite = await createServer({
  root, base: '/', logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  plugins: [{
    name: 'failed-restore-new-thread-fixture',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith('/__failed-restore')) return next()
        try {
          const meta = '<meta name="chroxy-config" content=\'{"authRequired":false}\'>'
          const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head>${meta}</head><body><div id="root"></div><script type="module" src="/scripts/failed-restore-new-thread.fixture.tsx"></script></body></html>`)
          res.setHeader('Content-Type', 'text/html')
          res.end(html)
        } catch (error) { next(error) }
      })
    },
  }],
})
await vite.listen()
const base = `http://127.0.0.1:${vite.httpServer.address().port}/__failed-restore`
const browser = await chromium.launch({ headless: true, ...(process.env.SMOKE_BROWSER_CHANNEL ? { channel: process.env.SMOKE_BROWSER_CHANNEL } : {}) })
try {
  await mkdir(shots, { recursive: true })
  for (const width of [900, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: 'dark' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    await page.goto(base)
    await page.getByRole('button', { name: 'Start a new thread' }).click()
    const checkbox = page.getByRole('checkbox', { name: "Send the old conversation's transcript with my first message" })
    assert.equal(await checkbox.isChecked(), false)
    const confirm = page.getByRole('button', { name: 'Confirm new thread' })
    for (const control of [confirm, page.locator('.fr-transcript-option')]) {
      const rect = await control.boundingBox()
      assert.ok(rect.width >= 44 && rect.height >= 44, '44px control target')
    }
    await page.screenshot({ path: join(shots, `confirm-${width}.png`) })
    await confirm.click()
    await page.getByRole('alert').filter({ hasText: 'no longer exists' }).waitFor()
    assert.equal(await page.locator('body').getAttribute('data-transcript'), 'false')
    await page.getByRole('button', { name: 'Start a new thread' }).click()
    await checkbox.check()
    await confirm.click()
    await page.waitForFunction(() => document.body.dataset.switched === 'successor')
    assert.equal(await page.locator('body').getAttribute('data-transcript'), 'true')
    await page.getByText('Earlier Codex work', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Archive Earlier Codex work' }).isEnabled(), true)
    assert.equal(await page.getByRole('button', { name: 'Acknowledge Earlier Codex work' }).isEnabled(), true)
    assert.deepEqual(errors, [])
    await page.goto(`${base}?worktree=1`)
    const blocked = page.getByRole('button', { name: 'Start a new thread' })
    assert.equal(await blocked.isDisabled(), true)
    const explanationId = await blocked.getAttribute('aria-describedby')
    await page.locator(`[id="${explanationId}"]`).filter({ hasText: 'which the failed entry still owns' }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Confirm new thread' }).count(), 0)
    await page.screenshot({ path: join(shots, `worktree-${width}.png`) })
    await page.goto(`${base}?legacy=1`)
    await page.getByText('Earlier Codex work', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Start a new thread' }).count(), 0)
    await page.close()
    console.log(`PASS failed-restore new-thread browser smoke ${width}px: consent, refusal, success, predecessor, worktree refusal, capability, targets`)
  }
} finally {
  await browser.close()
  await vite.close()
}
