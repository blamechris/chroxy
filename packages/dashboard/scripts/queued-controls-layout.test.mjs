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
            if (req.url !== '/__queued-controls') return next()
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

  async function withPage(fn) {
    const page = await browser.newPage({ viewport: { width: 800, height: 700 } })
    try {
      page.setDefaultTimeout(10000)
      await page.goto(url)
      await fn(page, await boxes(page))
    } finally {
      await page.close()
    }
  }

  test('the controls keep their small visual size', () => withPage((page, b) => {
    assert.ok(b.cancel.width <= 20 && b.cancel.height <= 20, `cancel is ${b.cancel.width}x${b.cancel.height}`)
    assert.ok(b.edit.height < 30 && b.restore.height < 30, 'edit buttons stay compact')
  }))

  test('every control resolves its own 44x44 area around its centre', () => withPage(async (page, b) => {
    for (const [name, box, id] of [['edit', b.edit, 'msg-queued-edit-q1'], ['cancel', b.cancel, 'msg-queued-cancel-q1'], ['restore', b.restore, 'msg-not-sent-restore-n1']]) {
      const cx = (box.left + box.right) / 2
      const cy = (box.top + box.bottom) / 2
      // (Below a button the row's timestamp paints on top; it is not a control, so only above is probed.)
      for (const [dx, dy] of [[0, 0], [21, 0], [-21, 0], [0, -10]]) {
        // Inside the 44px square, clear of the neighbour, the point is this control's.
        if (name === 'edit' && dx > 0 && cx + dx > b.cancel.left - 13) continue
        if (name === 'cancel' && dx < 0 && cx + dx < b.edit.right + 7) continue
        assert.equal(await targetAt(page, cx + dx, cy + dy), id, `${name} at (${dx},${dy})`)
      }
    }
  }))

  test('the boundary between Edit and Cancel: no point reaches Cancel from Edit, nor the reverse', () => withPage(async (page, b) => {
    const cy = (b.edit.top + b.edit.bottom) / 2
    // Edit's own right edge and everything left of the gap midpoint belongs to Edit or nothing, never Cancel.
    assert.equal(await targetAt(page, b.edit.right - 1, cy), 'msg-queued-edit-q1')
    assert.equal(await targetAt(page, b.edit.right - 4, cy), 'msg-queued-edit-q1')
    assert.equal(await targetAt(page, b.cancel.left + 1, cy), 'msg-queued-cancel-q1')
    // Sweep the whole row between the two boxes: a point is Edit, nothing, or Cancel, in that order only.
    const order = []
    for (let x = Math.floor(b.edit.left); x <= Math.ceil(b.cancel.right); x++) order.push(await targetAt(page, x, cy))
    const seq = order.filter((t, i) => t !== order[i - 1] && t !== null)
    assert.deepEqual(seq, ['msg-queued-edit-q1', 'msg-queued-cancel-q1'], `sweep order ${JSON.stringify(seq)}`)
    // No Cancel point lies left of Edit's box, and none of Edit's lie right of Cancel's.
    const firstCancel = order.indexOf('msg-queued-cancel-q1') + Math.floor(b.edit.left)
    const lastEdit = order.lastIndexOf('msg-queued-edit-q1') + Math.floor(b.edit.left)
    assert.ok(lastEdit < firstCancel, `edit ends ${lastEdit}, cancel starts ${firstCancel}`)
    assert.ok(firstCancel >= b.edit.right, `cancel's area starts at ${firstCancel}, inside Edit's box ending ${b.edit.right}`)
  }))

  test('a real press on Edit\'s right edge and Cancel\'s left edge reaches the right handler only', () => withPage(async (page, b) => {
    const cy = (b.edit.top + b.edit.bottom) / 2
    await page.mouse.click(b.edit.right - 1, cy)
    await page.mouse.click(b.cancel.left + 1, cy)
    await page.mouse.click((b.restore.left + b.restore.right) / 2, (b.restore.top + b.restore.bottom) / 2)
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['edit:q1', 'cancel:q1', 'restore:n1'])
  }))
})
