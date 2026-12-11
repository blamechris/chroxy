import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

// #8943: the collapsed sidebar panel header let its tab labels overlap the
// launcher and the metric text. The real SidebarPanelSlot is mounted collapsed
// with the production stylesheet at the widths below and a long metric, and
// every control's bounding box is measured in a real browser: no two of the
// tabs, launcher, metric and toggle intersect, the toggle shares row 1 with
// the tabs, every control is at least 44x44, and the header is a single row
// once the container query lets it be. jsdom lays nothing out, so this cannot
// live in vitest (SidebarPanelSlotHeaderLayout.test.tsx only pins the CSS
// properties). Runs in the Dashboard Smoke job beside sidebar-layout.test.mjs.

const root = fileURLToPath(new URL('../', import.meta.url))
let browser
let vite
let url

// 155 is the sidebar column of a 390px-wide window (#6777).
const WIDTHS = [155, 240, 320, 480]
const WIDE = 480
const METRIC = '1234.5M tokens used today'
const FLOOR = 44

async function measure(page, width) {
  const section = page.locator(`[data-case="${width}"]`)
  await section.locator('[data-testid="sidebar-panel-slot-collapsed-metric"]').waitFor({ state: 'visible' })
  return section.evaluate(el => {
    const box = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
    const q = id => el.querySelector(`[data-testid="${id}"]`)
    const named = [
      ['tab-tokens', q('sidebar-panel-slot-tab-tokens')],
      ['tab-mcp', q('sidebar-panel-slot-tab-mcp')],
      ['tab-agents', q('sidebar-panel-slot-tab-agents')],
      ['launcher', q('sidebar-panel-slot-launcher-control-room')],
      ['metric', q('sidebar-panel-slot-collapsed-metric')],
      ['toggle', q('sidebar-panel-slot-collapse-toggle')],
    ]
    const strip = el.querySelector('[role="tablist"]')
    const stripOverflowX = getComputedStyle(strip).overflowX
    // What the pointer can reach of a tab: its box, clipped to the strip's box
    // only when the strip actually clips (overflow-x is not visible).
    const reach = e => {
      const b = box(e)
      if (stripOverflowX === 'visible') return b
      const s = box(strip)
      return { ...b, left: Math.max(b.left, s.left), right: Math.min(b.right, s.right) }
    }
    // The direct observable: a pointer press at the centre of each reachable tab
    // box lands on that tab, and a press at the toggle's centre lands on the toggle.
    const hitsOn = (e, b) => {
      if (!e || b.right - b.left < 1) return null
      const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)
      return hit === e || e.contains(hit)
    }
    const hits = named.filter(([n]) => n.startsWith('tab-') || n === 'toggle').map(([name, e]) => {
      const ok = hitsOn(e, name === 'toggle' ? box(e) : reach(e))
      return { name, ok }
    })
    return {
      stripOverflowX,
      hits,
      controls: named.map(([name, e]) => ({ name, ...(e ? box(e) : { missing: true }) })),
      header: box(q('sidebar-panel-slot-header')),
      strip: box(el.querySelector('[role="tablist"]')),
    }
  })
}

// A control that did not mount (or measured NaN) must fail, not satisfy a
// comparison against nothing.
const present = m => {
  const missing = m.controls.filter(c => c.missing || !Number.isFinite(c.left)).map(c => c.name)
  assert.deepEqual(missing, [], 'every control is mounted and measured')
}

describe('collapsed sidebar panel header layout (#8943)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'panel-header-layout-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url.startsWith('/__panel-header-layout')) return next()
            try {
              const html = await server.transformIndexHtml(req.url, '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/scripts/panel-header-layout.fixture.tsx"></script></body></html>')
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
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__panel-header-layout?widths=${WIDTHS.join(',')}&metric=${encodeURIComponent(METRIC)}`
    browser = await chromium.launch({ headless: true })
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  for (const width of WIDTHS) {
    const withPage = async (fn) => {
      const page = await browser.newPage({ viewport: { width: 700, height: 900 } })
      try {
        page.setDefaultTimeout(10000)
        await page.goto(url)
        const m = await measure(page, width)
        console.log(`# ${width}: ${JSON.stringify(m)}`)
        present(m)
        await fn(m, page)
      } finally {
        await page.close()
      }
    }

    test(`${width}px: no two of the tabs, launcher, metric and toggle intersect`, () => withPage(m => {
      const overlaps = []
      // A tab scrolled out of the strip is clipped by it: what the pointer can
      // reach is the tab's box inside the strip's box.
      const clip = c => c.name.startsWith('tab-') && m.stripOverflowX !== 'visible'
        ? { ...c, left: Math.max(c.left, m.strip.left), right: Math.min(c.right, m.strip.right) }
        : c
      const reach = m.controls.map(clip)
      for (let i = 0; i < reach.length; i++) {
        for (let j = i + 1; j < reach.length; j++) {
          const a = reach[i]
          const b = reach[j]
          const x = Math.min(a.right, b.right) - Math.max(a.left, b.left)
          const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          if (x > 0.5 && y > 0.5) overlaps.push(`${a.name} x ${b.name} (${x.toFixed(1)}x${y.toFixed(1)}px)`)
        }
      }
      assert.deepEqual(overlaps, [], 'overlapping header controls')
    }))

    test(`${width}px: a press at the centre of each reachable tab and of the toggle lands on it`, () => withPage(m => {
      const wrong = m.hits.filter(h => h.ok === false).map(h => h.name)
      assert.ok(wrong.length === 0, `a press landed on another element for: ${wrong.join(', ')}`)
      assert.ok(m.hits.some(h => h.name === 'toggle' && h.ok === true), 'the toggle was hit-tested')
    }))

    // #6777: the strip scrolls, so it clips whatever lies outside it. The
    // keyboard focus ring of the selected tab must lie inside the strip. Focus
    // arrives by a real Tab press (from a throwaway button placed just before the
    // case), and the page confirms the tab matches :focus-visible, so the ring is
    // the one a keyboard user sees.
    test(`${width}px: the keyboard focus ring of the selected tab lies inside the tab strip`, () => withPage(async (m, page) => {
      const section = page.locator(`[data-case="${width}"]`)
      await section.evaluate(el => {
        const probe = document.createElement('button')
        probe.setAttribute('data-probe', 'true')
        el.parentNode.insertBefore(probe, el)
        probe.focus()
      })
      await page.keyboard.press('Tab')
      const ring = await section.evaluate(el => {
        const tab = el.querySelector('[data-testid="sidebar-panel-slot-tab-tokens"]')
        const strip = el.querySelector('[role="tablist"]')
        document.querySelector('[data-probe]')?.remove()
        const cs = getComputedStyle(tab)
        const t = tab.getBoundingClientRect()
        const s = strip.getBoundingClientRect()
        const grow = (parseFloat(cs.outlineOffset) || 0) + (parseFloat(cs.outlineWidth) || 0)
        return {
          focused: document.activeElement === tab,
          focusVisible: tab.matches(':focus-visible'),
          width: cs.outlineWidth, style: cs.outlineStyle, color: cs.outlineColor, offset: cs.outlineOffset,
          left: t.left - grow - s.left, right: s.right - (t.right + grow),
          top: t.top - grow - s.top, bottom: s.bottom - (t.bottom + grow),
        }
      })
      console.log(`# ${width} ring: ${JSON.stringify(ring)}`)
      assert.ok(ring.focused && ring.focusVisible, 'the Tab press focused the selected tab and :focus-visible matches')
      assert.ok(ring.style !== 'none' && parseFloat(ring.width) > 0, `the focus ring is drawn (${ring.style} ${ring.width})`)
      const eps = -0.5
      assert.ok(ring.left >= eps && ring.right >= eps && ring.top >= eps && ring.bottom >= eps,
        `the focus ring leaves the strip (left ${ring.left.toFixed(1)}, right ${ring.right.toFixed(1)}, top ${ring.top.toFixed(1)}, bottom ${ring.bottom.toFixed(1)}; offset ${ring.offset}, width ${ring.width})`)
    }))

    test(`${width}px: the tab strip and the toggle do not intersect`, () => withPage(m => {
      const toggle = m.controls.find(c => c.name === 'toggle')
      const x = Math.min(m.strip.right, toggle.right) - Math.max(m.strip.left, toggle.left)
      const y = Math.min(m.strip.bottom, toggle.bottom) - Math.max(m.strip.top, toggle.top)
      assert.ok(!(x > 0.5 && y > 0.5), `the strip and the toggle overlap by ${x.toFixed(1)}x${y.toFixed(1)}px`)
    }))

    test(`${width}px: the toggle is on the first row, with the tabs`, () => withPage(m => {
      const toggle = m.controls.find(c => c.name === 'toggle')
      const tab = m.controls.find(c => c.name === 'tab-tokens')
      assert.ok(Math.abs(toggle.top - tab.top) <= 1, `the toggle (top ${toggle.top.toFixed(1)}) must share the tabs' row (top ${tab.top.toFixed(1)})`)
    }))

    test(`${width}px: every control is at least ${FLOOR}x${FLOOR}`, () => withPage(m => {
      const small = m.controls.filter(c => c.name !== 'metric' && (c.width < FLOOR - 0.5 || c.height < FLOOR - 0.5)).map(c => `${c.name} ${c.width.toFixed(1)}x${c.height.toFixed(1)}`)
      assert.deepEqual(small, [], `a control under ${FLOOR}x${FLOOR}`)
    }))

    if (width === 155) {
      // A tab beyond the strip's edge is reached by scrolling the strip. The
      // strip must really overflow (so `overflow-x: hidden` would strand a tab),
      // and once scrolled into view a press lands on the tab, not the toggle.
      test(`${width}px: the strip overflows and the Agents tab is reachable once scrolled into view`, () => withPage(async (m, page) => {
        const section = page.locator(`[data-case="${width}"]`)
        // A user can scroll the strip (wheel over it): `overflow-x: hidden` would not.
        const stripBox = await section.locator('[role="tablist"]').boundingBox()
        await page.mouse.move(stripBox.x + stripBox.width / 2, stripBox.y + stripBox.height / 2)
        await page.mouse.wheel(300, 0)
        // The wheel does not wait for the scroll: poll (bounded) for it, and on a
        // timeout fall through to the assertion below so the failure says why.
        await page.waitForFunction(
          () => document.querySelector('[data-case="155"] [role="tablist"]').scrollLeft > 0,
          undefined,
          { timeout: 5000 },
        ).catch(() => {})
        const wheeled = await section.evaluate(el => el.querySelector('[role="tablist"]').scrollLeft)
        assert.ok(wheeled > 0, `a horizontal wheel over the strip scrolls it (scrollLeft ${wheeled})`)
        await section.evaluate(el => { el.querySelector('[role="tablist"]').scrollLeft = 0 })
        const r = await section.evaluate(el => {
          const strip = el.querySelector('[role="tablist"]')
          const tab = el.querySelector('[data-testid="sidebar-panel-slot-tab-agents"]')
          const toggle = el.querySelector('[data-testid="sidebar-panel-slot-collapse-toggle"]')
          const out = { scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, overflowX: getComputedStyle(strip).overflowX }
          tab.scrollIntoView({ inline: 'nearest', block: 'nearest' })
          const t = tab.getBoundingClientRect()
          const s = strip.getBoundingClientRect()
          const g = toggle.getBoundingClientRect()
          const left = Math.max(t.left, s.left)
          const right = Math.min(t.right, s.right)
          out.reachableWidth = right - left
          const hit = document.elementFromPoint((left + right) / 2, (t.top + t.bottom) / 2)
          out.hitTab = hit === tab || tab.contains(hit)
          out.stripToggleGap = g.left - s.right
          return out
        })
        assert.ok(r.scrollWidth > r.clientWidth, `the strip overflows (scrollWidth ${r.scrollWidth}, clientWidth ${r.clientWidth}, overflow-x ${r.overflowX})`)
        assert.ok(r.reachableWidth >= 1, `the Agents tab is inside the strip after scrolling (${r.reachableWidth.toFixed(1)}px)`)
        assert.ok(r.hitTab, 'a press at the centre of the scrolled-in Agents tab lands on it')
        assert.ok(r.stripToggleGap >= -0.5, `the strip and the toggle still do not intersect (gap ${r.stripToggleGap.toFixed(1)}px)`)
      }))
    }

    if (width === WIDE) {
      test(`${width}px: the header is a single row`, () => withPage(m => {
        const centers = m.controls.map(c => (c.top + c.bottom) / 2)
        const spread = Math.max(...centers) - Math.min(...centers)
        assert.ok(spread <= 1, `all controls share one row (vertical centers differ by ${spread.toFixed(1)}px)`)
        assert.ok(m.header.height <= FLOOR + 2, `the header is one control tall (${m.header.height.toFixed(1)}px)`)
      }))
    }
  }
})
