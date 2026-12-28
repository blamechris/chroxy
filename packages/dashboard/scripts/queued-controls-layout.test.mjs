import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

// #10095: the queued Edit / Cancel controls and the not-sent Edit have 44px hit areas that must not
// overlap: a press on Edit's edge must never Cancel the message. jsdom lays nothing out, so the REAL
// ChatView is mounted with the production stylesheet and pressed at the boundary points in a real
// browser. Runs in the Dashboard Smoke job beside tool-layout.test.mjs.
const root = fileURLToPath(new URL('../', import.meta.url))
let browser
let vite
let url

// What a point resolves to: the nearest button's test id (its hit area, pseudo-elements included).
const targetAt = (page, x, y) => page.evaluate(([px, py]) => {
  const el = document.elementFromPoint(px, py)
  return el?.closest('button')?.dataset.testid ?? null
}, [x, y])

async function boxes(page) {
  await page.getByTestId('msg-queued-edit-q1').waitFor({ state: 'visible' })
  return page.evaluate(() => {
    const r = (id) => { const b = document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height } }
    return { edit: r('msg-queued-edit-q1'), cancel: r('msg-queued-cancel-q1'), restore: r('msg-not-sent-restore-n1') }
  })
}

describe('queued controls hit areas (#10095)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'queued-controls-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url.split('?')[0] !== '/__queued-controls') return next()
            try {
              const html = await server.transformIndexHtml(req.url, '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/scripts/queued-controls-layout.fixture.tsx"></script></body></html>')
              res.setHeader('Content-Type', 'text/html')
              res.end(html)
            } catch (error) {
              next(error)
            }
          })
        },
      }],
    })
    await vite.listen()
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__queued-controls`
    browser = await chromium.launch({ headless: true })
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  // The chat column: roomy; the narrowest window the dashboard supports (320px, where the viewport is
  // the column too, see small-window-layout.test.mjs); and 240px, narrower than any supported layout.
  const WIDTHS = [600, 320, 240]

  async function withPage(width, fn) {
    const page = await browser.newPage({ viewport: { width: Math.min(800, width), height: 700 } })
    try {
      page.setDefaultTimeout(10000)
      await page.goto(`${url}?width=${width}`)
      await fn(page, await boxes(page))
    } finally {
      await page.close()
    }
  }

  const IDS = { edit: 'msg-queued-edit-q1', cancel: 'msg-queued-cancel-q1', restore: 'msg-not-sent-restore-n1' }

  for (const width of WIDTHS) {
    test(`${width}px: the controls keep their size (nothing squeezes them)`, () => withPage(width, (page, b) => {
      assert.ok(Math.abs(b.cancel.width - 18) < 0.5 && Math.abs(b.cancel.height - 18) < 0.5, `cancel is ${b.cancel.width}x${b.cancel.height}`)
      assert.ok(b.edit.width >= 29.5 && b.restore.width >= 29.5, `edit is ${b.edit.width}, restore ${b.restore.width}`)
      assert.ok(b.edit.height < 30 && b.restore.height < 30, 'edit buttons stay compact')
      assert.ok(b.cancel.left - b.edit.right >= 19.5, `edit and cancel are ${b.cancel.left - b.edit.right}px apart`)
    }))

    test(`${width}px: the whole 44x44 area of each control, corners and edges included, is its own`, () => withPage(width, async (page, b) => {
      for (const name of ['edit', 'cancel', 'restore']) {
        const box = b[name]
        const cx = (box.left + box.right) / 2
        const cy = (box.top + box.bottom) / 2
        const miss = []
        for (const dx of [-21, -10, 0, 10, 21]) {
          for (const dy of [-21, -10, 0, 10, 21]) {
            const got = await targetAt(page, cx + dx, cy + dy)
            if (got !== IDS[name]) miss.push(`(${dx},${dy}) -> ${got}`)
          }
        }
        assert.deepEqual(miss, [], `${name} area points that are not its own`)
      }
    }))

    test(`${width}px: across the row Edit gives way to Cancel once, with no Cancel point inside Edit's box`, () => withPage(width, async (page, b) => {
      const cy = (b.edit.top + b.edit.bottom) / 2
      const order = []
      for (let x = Math.floor(b.edit.left); x <= Math.ceil(b.cancel.right); x++) order.push(await targetAt(page, x, cy))
      const seq = order.filter((t, i) => t !== order[i - 1] && t !== null)
      assert.deepEqual(seq, [IDS.edit, IDS.cancel], `sweep order ${JSON.stringify(seq)}`)
      const firstCancel = order.indexOf(IDS.cancel) + Math.floor(b.edit.left)
      assert.ok(firstCancel >= b.edit.right, `cancel's area starts at ${firstCancel}, inside Edit's box ending ${b.edit.right}`)
    }))

    test(`${width}px: real presses on Edit's right half, Cancel's left half and the not-sent Edit reach only their own handler`, () => withPage(width, async (page, b) => {
      const cy = (b.edit.top + b.edit.bottom) / 2
      await page.mouse.click(b.edit.right - 1, cy)
      await page.mouse.click((b.edit.left + b.edit.right) / 2 + 21, cy) // the report's point: 21px right of Edit's centre
      await page.mouse.click(b.cancel.left + 1, cy)
      await page.mouse.click((b.restore.left + b.restore.right) / 2, (b.restore.bottom + 10))
      assert.deepEqual(await page.evaluate(() => window.__clicks), ['edit:q1', 'edit:q1', 'cancel:q1', 'restore:n1'])
    }))
  }
})
