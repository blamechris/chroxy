import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium, webkit } from 'playwright'

// #9743 / #9733: the IDE Files view, the REAL app on the Files view with a file open (the real
// FileBrowserPanel, tree, breadcrumb and viewer, with the production stylesheet), measured in a real
// browser. jsdom lays nothing out and has no engine focus rules, so neither defect shows there.
//
//   #9743  The viewer's scroll area (.file-viewer-content) must take keyboard focus by Tab, show a
//          visible ring inside the window and inside its own column, scroll by the keys a reader
//          uses, and let Tab leave. WebKit (the desktop app's engine) does not make a scroll area
//          focusable by itself.
//
// FILES_LAYOUT_ENGINE=webkit runs the same cases in WebKit; CI runs Chromium (the default). Anything
// but empty, `chromium` or `webkit` throws: a typo would run the Chromium suite and say nothing.
// Every case runs twice, the second time with 0.6px of letter spacing on the root, standing in for
// a font that sets the same text wider (CI's Linux fonts). No expectation is a literal text width.

const root = fileURLToPath(new URL('../', import.meta.url))
const ENGINES = { '': chromium, chromium, webkit }
const engineName = process.env.FILES_LAYOUT_ENGINE ?? ''
if (!Object.prototype.hasOwnProperty.call(ENGINES, engineName)) {
  throw new Error(`FILES_LAYOUT_ENGINE must be empty, "chromium" or "webkit" (got "${engineName}")`)
}
const engine = ENGINES[engineName]
let browser
let vite
let appUrl

const FILE = 'configuration-loader.ts'

function isDevServerOwnSocket(raw) {
  const u = new URL(raw)
  const ports = new Set([new URL(appUrl).port, '0', '5173'])
  return u.hostname === new URL(appUrl).hostname && ports.has(u.port) && u.pathname === '/' && /^\?token=[A-Za-z0-9_-]+$/.test(u.search)
}

async function openFiles(width, height, spaced) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', e => { errors.push(String(e)) })
  // Nothing leaves the fixture's origin, and no socket opens.
  const blocked = []
  await context.route(/.*/, (route) => {
    if (new URL(route.request().url()).origin === new URL(appUrl).origin) return route.continue()
    blocked.push(route.request().url())
    return route.abort('blockedbyclient')
  })
  await context.routeWebSocket(/.*/, (ws) => { if (!isDevServerOwnSocket(ws.url())) blocked.push(`websocket ${ws.url()}`); return ws.close() })
  await page.goto(appUrl)
  if (spaced) await page.addStyleTag({ content: ':root { letter-spacing: 0.6px; }' })
  await page.locator('.file-viewer-content .file-viewer-line').first().waitFor({ state: 'attached' })
  await page.waitForFunction(() => document.fonts.status === 'loaded')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return { context, page, errors, blocked }
}

// Where an element sits in the Files view, for the tab order.
const ZONE = `(el) => {
  if (!el) return 'none'
  if (el.closest('.file-viewer-content')) return 'viewer-body'
  if (el.closest('.file-viewer-header')) return 'viewer-header'
  if (el.closest('.file-browser-tree')) return 'tree'
  return 'elsewhere'
}`

// Press Tab from the first control of the page until the viewer body has focus (bounded), and
// return every stop on the way.
async function tabToViewer(page) {
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0) })
  const stops = []
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab')
    const zone = await page.evaluate(`(${ZONE})(document.activeElement)`)
    stops.push(zone)
    if (zone === 'viewer-body') {
      // WebKit can drop a key pressed in the same frame as the Tab that focused the scroller:
      // let two frames pass, as a person's next key press always does.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      return stops
    }
  }
  return stops
}

describe('IDE Files view layout (#9743, #9733)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'files-layout-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url.startsWith('/__files-layout')) return next()
            try {
              // The real app's page carries the daemon's `chroxy-config` meta; for --no-auth it gives the store a local retry target.
              const meta = '<meta name="chroxy-config" content=\'{"authRequired":false}\'>'
              const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head>${meta}</head><body><div id="root"></div><script type="module" src="/scripts/files-layout.fixture.tsx"></script></body></html>`)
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
    appUrl = `http://127.0.0.1:${vite.httpServer.address().port}/__files-layout`
    browser = await engine.launch({ headless: true })
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  for (const spaced of [false, true]) {
    const tag = spaced ? ' with letter spacing' : ''
    const withApp = async (width, height, fn) => {
      const { context, page, errors, blocked } = await openFiles(width, height, spaced)
      try {
        await fn(page)
        assert.deepEqual(errors, [], 'no page error')
        assert.deepEqual(blocked, [], 'nothing left the fixture origin')
      } finally {
        await context.close()
      }
    }

    // ---- #9743: keyboard focus in the viewer ----

    test(`Tab reaches the viewer body after the tree and the viewer header, and the region is named after the file${tag}`, () => withApp(1280, 800, async (page) => {
      const stops = await tabToViewer(page)
      assert.equal(stops.at(-1), 'viewer-body', `Tab never reached the viewer body (stops: ${stops.join(',')})`)
      const info = await page.evaluate(() => {
        const el = document.activeElement
        return { role: el.getAttribute('role'), name: el.getAttribute('aria-label'), focusVisible: el.matches(':focus-visible') }
      })
      assert.ok(info.focusVisible, 'the Tab press focuses the viewer body with :focus-visible')
      assert.equal(info.role, 'region')
      assert.ok((info.name ?? '').includes(FILE), `the region's name includes the file (${info.name})`)
      // Order: the tree, then the viewer header controls, then the body, and nothing else between.
      // WebKit on macOS (the desktop app's engine) leaves buttons out of the Tab order unless the
      // system's "Press Tab to highlight each item" is on, so there the tree rows and the close
      // button are no stops: the body is then the first (and the page's only) stop of this view.
      // Every other stop of this view must still come in that order.
      const buttonsTab = engineName !== 'webkit'
      if (buttonsTab) assert.ok(stops.includes('tree') && stops.includes('viewer-header'), `the tree and the viewer header take tab stops (${stops.join(',')})`)
      const rank = { tree: 0, 'viewer-header': 1, 'viewer-body': 2 }
      const ranks = stops.filter(z => z in rank).map(z => rank[z])
      assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `the stops come in view order (${stops.join(',')})`)
      assert.equal(stops.at(-1), 'viewer-body', 'the body is the last stop of the walk')
    }))

    test(`the focus ring is drawn, inside the window and inside the viewer column${tag}`, () => withApp(1280, 800, async (page) => {
      await tabToViewer(page)
      const ring = await page.evaluate(() => {
        const el = document.activeElement
        const col = el.closest('.file-browser-viewer').getBoundingClientRect()
        const cs = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        const grow = (parseFloat(cs.outlineOffset) || 0) + (parseFloat(cs.outlineWidth) || 0)
        return {
          style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) || 0, offset: cs.outlineOffset,
          left: r.left - grow, right: r.right + grow, top: r.top - grow, bottom: r.bottom + grow,
          col: { left: col.left, right: col.right, top: col.top, bottom: col.bottom },
          vw: innerWidth, vh: innerHeight,
        }
      })
      assert.ok(ring.style !== 'none' && ring.width > 0, `a ring is drawn (${ring.style} ${ring.width}px)`)
      assert.ok(ring.left >= -0.5 && ring.top >= -0.5 && ring.right <= ring.vw + 0.5 && ring.bottom <= ring.vh + 0.5, `the ring lies inside the window (${JSON.stringify(ring)})`)
      assert.ok(ring.left >= ring.col.left - 0.5 && ring.right <= ring.col.right + 0.5 && ring.top >= ring.col.top - 0.5 && ring.bottom <= ring.col.bottom + 0.5,
        `the ring lies inside the viewer column that clips it (offset ${ring.offset}, width ${ring.width})`)
    }))

    test(`Page Down, Page Up, arrows, Space, End and Home scroll the focused viewer${tag}`, () => withApp(1280, 800, async (page) => {
      await tabToViewer(page)
      const top = () => page.evaluate(() => document.activeElement.scrollTop)
      const max = await page.evaluate(() => { const e = document.activeElement; return e.scrollHeight - e.clientHeight })
      assert.ok(max > 100, `the file is taller than the viewer (${max}px of scroll)`)
      assert.equal(await top(), 0, 'the viewer starts at the top')
      const moved = []
      // A key press scrolls with the engine's own animation: poll (bounded) until the position has held
      // still for about half a second. (A long-running rAF loop inside the page made WebKit drop the
      // next arrow key, so the page is only ever asked for the number.)
      const settled = async () => {
        let last = await top()
        let still = 0
        for (let i = 0; i < 40 && still < 5; i++) {
          await page.waitForTimeout(100)
          const now = await top()
          still = now === last ? still + 1 : 0
          last = now
        }
        return last
      }
      const press = async (key, expect) => {
        const before = await top()
        await page.keyboard.press(key)
        const after = await settled()
        if (!(expect > 0 ? after > before : after < before)) moved.push(`${key}: ${before} -> ${after}`)
      }
      await press('PageDown', 1)
      await press('ArrowDown', 1)
      await press('Space', 1)
      await press('PageUp', -1)
      await press('End', 1)
      assert.ok(Math.abs((await top()) - max) <= 1, 'End reaches the bottom')
      await press('Home', -1)
      assert.equal(await top(), 0, 'Home reaches the top')
      assert.deepEqual(moved, [], 'every key moved the scroll position')
    }))

    test(`Tab leaves the viewer in both directions (no focus trap)${tag}`, () => withApp(1280, 800, async (page) => {
      await tabToViewer(page)
      await page.keyboard.press('Tab')
      const forward = await page.evaluate(`(${ZONE})(document.activeElement)`)
      const where = await page.evaluate(() => `${document.activeElement.tagName}.${document.activeElement.className}`)
      assert.notEqual(forward, 'viewer-body', `Tab moved on from the viewer body (now on ${where})`)
      await tabToViewer(page)
      await page.keyboard.press('Shift+Tab')
      const back = await page.evaluate(`(${ZONE})(document.activeElement)`)
      assert.notEqual(back, 'viewer-body', 'Shift+Tab moved back from the viewer body')
      if (engineName !== 'webkit') assert.equal(back, 'viewer-header', 'Shift+Tab goes back to the viewer header control')
    }))

    test(`focusing the viewer does not pause Follow; a scroll key and a pointer press do${tag}`, () => withApp(1280, 800, async (page) => {
      const toggle = page.getByTestId('follow-toggle')
      await toggle.click()
      assert.equal(await toggle.getAttribute('data-follow-state'), 'on', 'Follow is on')
      await tabToViewer(page)
      assert.equal(await toggle.getAttribute('data-follow-state'), 'on', 'a Tab press into the viewer leaves Follow on')
      await page.keyboard.press('PageDown')
      assert.equal(await toggle.getAttribute('data-follow-state'), 'paused', 'a scroll key pauses Follow')
      await toggle.click()
      assert.equal(await toggle.getAttribute('data-follow-state'), 'on', 'Follow resumes from the toggle')
      const box = await page.locator('.file-viewer-content').boundingBox()
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      assert.equal(await toggle.getAttribute('data-follow-state'), 'paused', 'a pointer press pauses Follow')
    }))
  }
})
