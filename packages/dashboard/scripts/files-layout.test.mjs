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
// The keyboard-focus regression is only red in WebKit (Chromium makes a scroll area focusable by
// itself), and CI runs this file in Chromium: the two jsdom cases in FileBrowserPanel.follow.test.tsx
// (the viewer's tabindex, role and name; focus does not pause Follow) are the floor CI has for the
// attributes, and a WebKit run of this file is the check for the behaviour.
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

async function openFiles(width, height, spaced, query = '') {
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
  await page.goto(appUrl + query)
  if (spaced) await page.addStyleTag({ content: ':root { letter-spacing: 0.6px; }' })
  await page.locator(query.includes('view=git') ? '.git-branch-badge' : '.file-viewer-content .file-viewer-line').first().waitFor({ state: 'attached' })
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

// Every box the narrow-window cases compare, read in one pass from the page.
async function measureFiles(page) {
  return page.evaluate(() => {
    const box = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
    const q = sel => document.querySelector(sel)
    const panel = q('[data-testid="file-browser-panel"]')
    const tree = q('.file-browser-tree')
    const viewer = q('.file-browser-viewer')
    const content = q('.file-viewer-content')
    const entries = q('.file-browser-entries')
    const parts = row => [['name', '.file-tree-name'], ['git', '.file-tree-git'], ['count', '.file-tree-count'], ['size', '.file-tree-size']]
      .flatMap(([kind, sel]) => [...row.querySelectorAll(sel)].map(e => ({ kind, ...box(e), scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, clipped: e.scrollWidth > e.clientWidth + 1 })))
    const badge = q('.file-browser-branch')
    return {
      vw: innerWidth,
      vh: innerHeight,
      pageScrollWidth: document.documentElement.scrollWidth,
      panel: box(panel),
      panelScrollWidth: panel.scrollWidth,
      tree: box(tree),
      treeScrollWidth: tree.scrollWidth,
      viewer: box(viewer),
      content: box(content),
      entries: box(entries),
      entriesOverflowY: getComputedStyle(entries).overflowY,
      contentOverflowY: getComputedStyle(content).overflowY,
      rows: [...document.querySelectorAll('.file-tree-btn')].map(row => ({ name: row.querySelector('.file-tree-name')?.textContent ?? '', ...box(row), parts: parts(row) })),
      badge: badge ? { ...box(badge), scrollWidth: badge.scrollWidth, clientWidth: badge.clientWidth, clipped: badge.scrollWidth > badge.clientWidth + 1 } : null,
    }
  })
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

  // #9796: use the same real App/sidebar and store replies for the Git view.
  for (const width of [390, 320, 1280]) {
    for (const branch of ['fix/narrow', `fix/${'long-branch-name-'.repeat(12)}`]) {
      test(`Git toolbar: ${width}px with ${branch.length > 40 ? 'a long' : 'a short'} branch stays reachable`, async () => {
        const { context, page, errors, blocked } = await openFiles(width, 900, false, `?view=git&branch=${encodeURIComponent(branch)}`)
        try {
          const m = await page.locator('.git-toolbar').evaluate(el => {
            const r = el.getBoundingClientRect()
            const cs = getComputedStyle(el)
            return {
              width: r.width, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
              wrap: cs.flexWrap, padding: cs.padding,
              sidebar: document.querySelector('.sidebar').getBoundingClientRect().width,
              controls: [...el.querySelectorAll('button')].map(button => {
                const b = button.getBoundingClientRect()
                // Stay inside the rounded corners rather than probing their transparent pixels.
                const points = [[b.left + 4, b.top + 4], [b.right - 4, b.top + 4], [b.left + 4, b.bottom - 4], [b.right - 4, b.bottom - 4]]
                return { name: button.textContent.trim(), width: b.width, height: b.height,
                  inside: b.left >= r.left && b.right <= r.right && b.top >= r.top && b.bottom <= r.bottom,
                  reachable: points.every(([x, y]) => button.contains(document.elementFromPoint(x, y))) }
              }),
            }
          })
          assert.ok(m.sidebar > 0 && m.sidebar < width, 'the real sidebar is open')
          assert.deepEqual(m.controls.map(c => c.name), ['Changes', 'Branches', 'Create PR', 'Refresh'])
          if (width < 500) {
            assert.ok(m.scrollWidth <= m.clientWidth + 1, `toolbar overflow: ${m.scrollWidth} > ${m.clientWidth}`)
            for (const c of m.controls) {
              assert.ok(c.inside && c.reachable, `${c.name} is fully inside the toolbar and takes a press near all four corners: ${JSON.stringify(c)}`)
              assert.ok(c.width >= 44 && c.height >= 44, `${c.name}: ${c.width}x${c.height}, at least 44x44`)
            }
            // Exercise the actual handlers, including opening and closing the PR form.
            await page.getByRole('button', { name: 'Branches', exact: true }).click()
            assert.ok(await page.locator('.git-tab.active').textContent() === 'Branches')
            await page.getByRole('button', { name: 'Changes', exact: true }).click()
            await page.getByTestId('git-create-pr-open-btn').click()
            await page.getByTestId('git-pr-form').waitFor()
            await page.getByTestId('git-create-pr-open-btn').click()
            await page.getByRole('button', { name: 'Refresh', exact: true }).click()
          } else {
            assert.equal(m.wrap, 'nowrap', 'desktop keeps its single-row layout')
            assert.equal(m.padding, '8px 16px', 'desktop keeps its spacing')
          }
          if (process.env.LAYOUT_SCREENSHOT_DIR && branch === 'fix/narrow') {
            await page.screenshot({ path: `${process.env.LAYOUT_SCREENSHOT_DIR}/git-${engineName || 'chromium'}-${width}.png` })
          }
          assert.deepEqual(errors, [], 'no page error')
          assert.deepEqual(blocked, [], 'nothing left the fixture origin')
        } finally {
          await context.close()
        }
      })
    }
  }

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

    // ---- #9733: the tree column fits the panel on narrow windows ----
    //
    // Nothing here is a width in pixels: the panel's own box is the measure. At the widths below the
    // page's sidebar leaves the panel 234px (390) and 192px (320) wide; the layout stacks the tree
    // above the viewer when the PANEL is narrow, whatever the window or the sidebar says.
    for (const [width, height] of [[1280, 800], [390, 700], [320, 568]]) {
      const name = `${width}px window`
      test(`${name}: the tree and the viewer lie inside the Files panel and nothing scrolls sideways${tag}`, () => withApp(width, height, async (page) => {
        const m = await measureFiles(page)
        const inside = (b, p) => b.left >= p.left - 0.5 && b.right <= p.right + 0.5 && b.top >= p.top - 0.5 && b.bottom <= p.bottom + 0.5
        assert.ok(m.panel.width > 0 && m.tree.width > 0 && m.viewer.width > 0, `the panel, the tree and the viewer are laid out (${JSON.stringify([m.panel.width, m.tree.width, m.viewer.width])})`)
        assert.ok(inside(m.tree, m.panel), `the tree column lies inside the panel (tree ${m.tree.left.toFixed(1)}-${m.tree.right.toFixed(1)}, panel ${m.panel.left.toFixed(1)}-${m.panel.right.toFixed(1)})`)
        assert.ok(inside(m.viewer, m.panel), 'the viewer lies inside the panel')
        assert.ok(m.panelScrollWidth <= m.panel.width + 0.5, `the panel does not scroll sideways (${m.panelScrollWidth} > ${m.panel.width})`)
        assert.ok(m.treeScrollWidth <= m.tree.width + 0.5, `the tree column does not scroll sideways (${m.treeScrollWidth} > ${m.tree.width})`)
        assert.ok(m.pageScrollWidth <= m.vw + 0.5, `the page does not scroll sideways (${m.pageScrollWidth} > ${m.vw})`)
      }))

      test(`${name}: no row, size or branch badge reaches past the tree column's edge, and none is clipped${tag}`, () => withApp(width, height, async (page) => {
        const m = await measureFiles(page)
        assert.ok(m.rows.length >= 4, `the tree shows its rows (${m.rows.length})`)
        const out = []
        for (const r of m.rows) {
          for (const part of r.parts) {
            if (part.right > m.tree.right + 0.5 || part.left < m.tree.left - 0.5) out.push(`${r.name} / ${part.kind}: ${part.left.toFixed(1)}-${part.right.toFixed(1)} past ${m.tree.left.toFixed(1)}-${m.tree.right.toFixed(1)}`)
            // A size or a git badge is either shown whole or not at all: never cut mid-text.
            if (part.kind !== 'name' && part.clipped) out.push(`${r.name} / ${part.kind} is clipped (${part.scrollWidth} > ${part.clientWidth})`)
          }
        }
        assert.deepEqual(out, [], 'row content leaves the tree column or is cut')
        assert.ok(m.rows.some(r => r.parts.some(p => p.kind === 'size')), 'file sizes are in the rows')
        assert.ok(m.badge, 'the branch badge is shown')
        assert.ok(m.badge.left >= m.tree.left - 0.5 && m.badge.right <= m.tree.right + 0.5, `the branch badge lies inside the tree column (${m.badge.left.toFixed(1)}-${m.badge.right.toFixed(1)})`)
        assert.ok(!m.badge.clipped, `the branch badge is not cut (${m.badge.scrollWidth} > ${m.badge.clientWidth})`)
      }))
    }

    test(`a wide window puts the tree beside the viewer; a narrow one stacks the tree above it, and the viewer keeps most of the height${tag}`, async () => {
      const read = (width, height) => {
        let m
        return withApp(width, height, async (page) => { m = await measureFiles(page) }).then(() => m)
      }
      const wide = await read(1280, 800)
      assert.ok(wide.tree.right <= wide.viewer.left + 0.5, 'wide: the tree is left of the viewer')
      assert.ok(Math.abs(wide.tree.top - wide.viewer.top) <= 1, 'wide: the tree and the viewer share the top')
      // 800px tall: under a 568px window the shell's own rows (header, tabs, footer) leave the Files panel about a
      // hundred pixels, which no split of it can make usable; the widths are what this case is about.
      for (const [width, height] of [[390, 800], [320, 800]]) {
        const m = await read(width, height)
        const label = `${width}px`
        assert.ok(m.tree.bottom <= m.viewer.top + 0.5, `${label}: the tree is above the viewer (tree bottom ${m.tree.bottom.toFixed(1)}, viewer top ${m.viewer.top.toFixed(1)})`)
        assert.ok(Math.abs(m.tree.width - m.panel.width) <= 1, `${label}: the tree takes the panel's width (${m.tree.width.toFixed(1)} of ${m.panel.width.toFixed(1)})`)
        assert.ok(Math.abs(m.viewer.width - m.panel.width) <= 1, `${label}: the viewer takes the panel's width`)
        assert.ok(m.tree.height <= m.panel.height * 0.5 + 1, `${label}: the tree leaves the viewer at least half of the panel (tree ${m.tree.height.toFixed(1)} of ${m.panel.height.toFixed(1)})`)
        assert.ok(m.viewer.height >= m.panel.height * 0.5 - 1, `${label}: the viewer keeps at least half of the panel (${m.viewer.height.toFixed(1)} of ${m.panel.height.toFixed(1)})`)
        assert.ok(m.content.height >= m.rows[0].height - 0.5, `${label}: the viewer body shows at least one line's worth (${m.content.height.toFixed(1)})`)
      }
    })

    test(`stacked, the tree column and the viewer scroll on their own, every row is reachable and the panel does not move${tag}`, () => withApp(320, 800, async (page) => {
      const r = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="file-browser-panel"]')
        const tree = document.querySelector('.file-browser-tree')
        const content = document.querySelector('.file-viewer-content')
        const out = { treeOverflow: getComputedStyle(tree).overflowY, contentOverflow: getComputedStyle(content).overflowY }
        content.scrollTop = 10000
        out.viewerScrolled = content.scrollTop
        // Give the tree more rows than its box holds, then scroll it to the end: the last row is
        // inside the tree's box, and the viewer keeps its position.
        const list = tree.querySelector('ul')
        for (let i = 0; i < 40; i++) list.appendChild(list.firstElementChild.cloneNode(true))
        const viewerBefore = content.scrollTop
        tree.scrollTop = 100000
        out.treeScrolled = tree.scrollTop
        const last = list.lastElementChild.getBoundingClientRect()
        const box = tree.getBoundingClientRect()
        out.lastRowInside = last.top >= box.top - 0.5 && last.bottom <= box.bottom + 0.5
        out.viewerAfter = content.scrollTop - viewerBefore
        out.panelScrolled = panel.scrollTop + document.documentElement.scrollTop + document.body.scrollTop
        out.panelSideways = panel.scrollWidth - panel.clientWidth
        return out
      })
      assert.ok(r.treeOverflow === 'auto' || r.treeOverflow === 'scroll', `the tree column scrolls (${r.treeOverflow})`)
      assert.ok(r.contentOverflow === 'auto' || r.contentOverflow === 'scroll', `the viewer scrolls (${r.contentOverflow})`)
      assert.ok(r.viewerScrolled > 0, `the viewer scrolls on its own (${r.viewerScrolled})`)
      assert.ok(r.treeScrolled > 0, `the tree column scrolls on its own (${r.treeScrolled})`)
      assert.ok(r.lastRowInside, 'scrolled to the end, the last tree row is inside the tree column')
      assert.equal(r.viewerAfter, 0, 'scrolling the tree does not move the viewer')
      assert.equal(r.panelScrolled, 0, 'neither scroll moved the panel or the page')
      assert.ok(r.panelSideways <= 1, 'the panel does not scroll sideways')
    }))

    test(`the layout follows the panel: from a narrow window to a wide one the viewer is never narrower than the tree and nothing scrolls sideways${tag}`, async () => {
      const seen = []
      for (const width of [320, 390, 500, 640, 760, 900, 1100, 1280]) {
        await withApp(width, 800, async (page) => {
          const m = await measureFiles(page)
          const stacked = m.viewer.top >= m.tree.bottom - 0.5
          seen.push(`${width}: panel ${m.panel.width.toFixed(0)} ${stacked ? 'stacked' : 'beside'}`)
          if (!stacked) assert.ok(m.viewer.width >= m.tree.width - 0.5, `${width}px window: side by side, the viewer (${m.viewer.width.toFixed(1)}) is narrower than the tree (${m.tree.width.toFixed(1)})`)
          assert.ok(m.tree.right <= m.panel.right + 0.5 && m.viewer.right <= m.panel.right + 0.5, `${width}px window: tree and viewer lie inside the panel`)
          assert.ok(m.pageScrollWidth <= m.vw + 0.5 && m.panelScrollWidth <= m.panel.width + 0.5, `${width}px window: nothing scrolls sideways`)
        })
      }
      // The sweep crosses the switch: both layouts were measured.
      assert.ok(seen.some(x => x.endsWith('stacked')) && seen.some(x => x.endsWith('beside')), `both layouts occurred (${seen.join('; ')})`)
    })

    test(`the stacking rule includes a panel of exactly 560px and not one of 561px${tag}`, () => withApp(1280, 800, async (page) => {
      const layoutAt = async (px) => {
        await page.evaluate((w) => {
          const panel = document.querySelector('[data-testid="file-browser-panel"]')
          panel.style.width = `${w}px`
          panel.style.maxWidth = `${w}px`
          panel.style.flex = 'none'
        }, px)
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const m = await measureFiles(page)
        return { width: m.panel.width, stacked: m.viewer.top >= m.tree.bottom - 0.5 }
      }
      const at560 = await layoutAt(560)
      const at561 = await layoutAt(561)
      assert.ok(Math.abs(at560.width - 560) < 0.5 && Math.abs(at561.width - 561) < 0.5, `the panel took the widths asked for (${at560.width}, ${at561.width})`)
      assert.equal(at560.stacked, true, 'a 560px panel is stacked (the rule says 560px or narrower)')
      assert.equal(at561.stacked, false, 'a 561px panel is side by side')
    }))

    test(`the "Definition not found" pill stays inside the viewer after scrolling right on a long line${tag}`, () => withApp(1280, 800, async (page) => {
      // The pill is shown by a failed go-to-definition, which the fixture cannot trigger; a node of
      // the same class is placed where the component puts it, ahead of the code.
      const r = await page.evaluate(() => {
        const content = document.querySelector('.file-viewer-content')
        const pill = document.createElement('div')
        pill.className = 'file-viewer-def-notfound'
        pill.textContent = 'Definition not found for value'
        content.insertBefore(pill, content.firstChild)
        content.scrollLeft = 100000
        content.scrollTop = 40
        const p = pill.getBoundingClientRect()
        const c = content.getBoundingClientRect()
        return { scrolled: content.scrollLeft, p: { left: p.left, right: p.right, top: p.top, bottom: p.bottom }, c: { left: c.left, right: c.right, top: c.top, bottom: c.bottom } }
      })
      assert.ok(r.scrolled > 0, `the viewer scrolled sideways (${r.scrolled})`)
      assert.ok(r.p.left >= r.c.left - 0.5 && r.p.right <= r.c.right + 0.5 && r.p.top >= r.c.top - 0.5 && r.p.bottom <= r.c.bottom + 0.5,
        `the pill lies inside the viewer (pill ${JSON.stringify(r.p)}, viewer ${JSON.stringify(r.c)})`)
    }))
  }
})
