// #9770: real composer and production CSS, including narrow windows and long declarations.
import assert from 'node:assert/strict'
import { before, after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../', import.meta.url))
let vite
let browser
let url

describe('MCP prompt slash picker (#9770)', () => {
  before(async () => {
    vite = await createServer({
      root, base: '/', logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'slash-picker-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url.split('?')[0] !== '/__slash-picker') return next()
            try {
              const html = await server.transformIndexHtml(req.url, '<!doctype html><html><head><meta name="color-scheme" content="dark"></head><body><div id="root"></div><script type="module" src="/scripts/slash-picker.fixture.tsx"></script></body></html>')
              res.setHeader('Content-Type', 'text/html')
              res.end(html)
            } catch (error) { next(error) }
          })
        },
      }],
    })
    await vite.listen()
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__slash-picker`
    browser = await chromium.launch({ headless: true })
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  for (const width of [900, 320]) {
    for (const many of [false, true]) {
      it(`${width}px, ${many ? 'long' : 'ordinary'} declarations: readable hints and selection`, { timeout: 30000 }, async () => {
        const page = await browser.newPage({ viewport: { width, height: 700 }, colorScheme: 'dark' })
        const errors = []
        page.on('pageerror', (error) => errors.push(error.message))
        page.setDefaultTimeout(10000)
        try {
          await page.goto(`${url}${many ? '?many=1' : ''}`)
          const input = page.getByRole('textbox')
          await input.fill('/mcp')
          const row = page.getByRole('option')
          await row.waitFor({ state: 'visible' })
          const hint = await row.locator('.slash-picker-args').textContent()
          if (many) {
            assert.ok(hint.includes(`0${'x'.repeat(39)}... (required)`))
            assert.ok(hint.endsWith('and 2 more'))
            assert.ok(!hint.includes('x'.repeat(40)))
          } else {
            assert.equal(hint, 'Arguments: file (required), focus')
          }
          const layout = await row.evaluate((el) => {
            const rect = el.getBoundingClientRect()
            return { height: rect.height, right: rect.right, viewport: window.innerWidth, width: el.clientWidth, scroll: el.scrollWidth }
          })
          assert.ok(layout.height >= 44)
          assert.ok(layout.right <= layout.viewport && layout.scroll <= layout.width, JSON.stringify(layout))
          await row.locator('.slash-picker-name').click()
          assert.equal(await input.inputValue(), '/mcp__stub__review ')
          assert.equal(await input.evaluate((el) => el === document.activeElement), true)
          await input.pressSequentially('file="a b.js" focus=perf')
          assert.equal(await input.inputValue(), '/mcp__stub__review file="a b.js" focus=perf')
          assert.equal(await page.getByTestId('slash-picker').count(), 0)
          assert.deepEqual(errors, [])
        } finally { await page.close() }
      })
    }
  }
})
