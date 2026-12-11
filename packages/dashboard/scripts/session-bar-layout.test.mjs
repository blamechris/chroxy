import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

// #9422: at a 390px window the session tab bar pushed the main column past the
// screen: the active tab did not shrink, so its name, provider badge and close
// control ran off the edge, and the sidebar (240px at any viewport) left the
// whole main column 150px. The real SessionBar and ViewSwitcher, with the real
// Sidebar in the dashboard's own grid shell and the production stylesheet, are
// measured here in a real browser: the page must not scroll sideways, the
// active tab must shorten its name with an ellipsis (the full name stays in its
// tooltip and in the DOM text, which is its accessible name) and keep a 44px
// close control that takes a click, and the view tabs must scroll inside their
// own strip. jsdom lays nothing out, so this cannot live in vitest. Runs in the
// Dashboard Smoke job beside header-layout.test.mjs.

const root = fileURLToPath(new URL('../', import.meta.url))
let browser
let vite
let url

const LONG_NAME = 'A long session name that cannot fit a phone'

async function openPage(width, query = '', height = 800) {
  const page = await browser.newPage({ viewport: { width, height } })
  page.setDefaultTimeout(10000)
  await page.goto(url + query)
  await page.locator('.session-tab.active').waitFor({ state: 'attached' })
  await page.waitForFunction(() => document.fonts.status === 'loaded')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page
}

describe('session tab bar layout at phone width (#9422)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'session-bar-layout-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url.startsWith('/__session-bar-layout')) return next()
            try {
              const html = await server.transformIndexHtml(req.url, '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/scripts/session-bar-layout.fixture.tsx"></script></body></html>')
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
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__session-bar-layout`
    browser = await chromium.launch({ headless: true })
    const probe = await browser.newPage()
    try {
      await probe.goto(url)
      await probe.locator('.session-tab.active').waitFor({ state: 'attached', timeout: 10000 })
    } finally {
      await probe.close()
    }
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  for (const width of [390, 320]) {
    test(`${width}px: the page does not scroll sideways, with one session and with two`, async () => {
      for (const query of ['', '?sessions=2']) {
        const page = await openPage(width, query)
        try {
          const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, vw: innerWidth, main: document.querySelector('.main-wrapper').getBoundingClientRect().right }))
          assert.ok(m.scrollWidth <= m.vw, `${query || 'one session'}: the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
          assert.ok(m.main <= m.vw + 0.5, `${query || 'one session'}: the main column ends at ${m.main.toFixed(1)} of ${m.vw}`)
        } finally {
          await page.close()
        }
      }
    })
  }

  test('390px: the active tab stays inside its strip and shortens its name, keeping the whole name', async () => {
    const page = await openPage(390, '?sessions=2')
    try {
      const m = await page.evaluate(() => {
        const strip = document.querySelector('.session-tabs').getBoundingClientRect()
        const tab = document.querySelector('.session-tab.active')
        const t = tab.getBoundingClientRect()
        const name = tab.querySelector('.tab-name')
        const cs = getComputedStyle(name)
        return {
          strip: { left: strip.left, right: strip.right },
          tab: { left: t.left, right: t.right },
          name: { overflow: cs.overflow, textOverflow: cs.textOverflow, scrollWidth: name.scrollWidth, clientWidth: name.clientWidth, text: name.textContent },
          title: tab.getAttribute('title'),
          provider: (() => { const r = tab.querySelector('.tab-provider').getBoundingClientRect(); return { left: r.left, right: r.right } })(),
        }
      })
      assert.ok(m.tab.left >= m.strip.left - 0.5 && m.tab.right <= m.strip.right + 0.5, `the tab spans ${m.tab.left.toFixed(1)}..${m.tab.right.toFixed(1)} in a strip of ${m.strip.left.toFixed(1)}..${m.strip.right.toFixed(1)}`)
      assert.ok(m.provider.right <= m.tab.right + 0.5, 'the provider badge is inside the tab')
      assert.equal(m.name.overflow, 'hidden')
      assert.equal(m.name.textOverflow, 'ellipsis')
      assert.ok(m.name.scrollWidth > m.name.clientWidth, `the name is shortened (${m.name.clientWidth}px of ${m.name.scrollWidth}px)`)
      assert.equal(m.name.text, LONG_NAME, 'the full name is still the tab\'s text, and so its accessible name')
      assert.ok(m.title.startsWith(LONG_NAME), `the tooltip carries the full name (${m.title})`)
    } finally {
      await page.close()
    }
  })

  // #8222: a starting session says so on its tab and its sidebar row, in the slot
  // that was already there: neither grows taller, "Starting…" is never cut, and the
  // name is what gives way, down to the narrowest strip the dashboard allows.
  for (const width of [1660, 390, 320]) {
    test(`${width}px: "Starting…" is whole on the tab and the sidebar row, and neither changes height`, async () => {
      const measure = page => page.evaluate(() => {
        const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height } }
        const tab = document.querySelector('.session-tab.active')
        const row = document.querySelector('.sidebar-session-item')
        const part = (host, sel) => {
          const el = host.querySelector(sel)
          return el ? { ...box(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : null
        }
        return {
          tab: box(tab), row: box(row),
          tabStarting: part(tab, '.tab-starting'), tabName: part(tab, '.tab-name'),
          rowStarting: part(row, '.sidebar-starting'), rowName: part(row, '.sidebar-session-name'),
          scrollWidth: document.documentElement.scrollWidth, vw: innerWidth,
        }
      })
      const plain = await openPage(width, '?sessions=2')
      const starting = await openPage(width, '?sessions=2&starting=1')
      try {
        const before = await measure(plain)
        const m = await measure(starting)
        assert.equal(before.tabStarting, null, 'a settled tab has no Starting… text')
        assert.ok(Math.abs(m.tab.height - before.tab.height) < 0.5, `the tab is ${m.tab.height}px high while starting and ${before.tab.height}px otherwise`)
        assert.ok(Math.abs(m.row.height - before.row.height) < 0.5, `the row is ${m.row.height}px high while starting and ${before.row.height}px otherwise`)
        for (const [label, part, host] of [['tab', m.tabStarting, m.tab], ['row', m.rowStarting, m.row]]) {
          assert.ok(part && part.clientWidth > 0, `the ${label} shows Starting…`)
          assert.ok(part.scrollWidth <= part.clientWidth, `the ${label}'s Starting… is cut (${part.clientWidth}px of ${part.scrollWidth}px)`)
          assert.ok(part.left >= host.left - 0.5 && part.right <= host.right + 0.5, `the ${label}'s Starting… spans ${part.left.toFixed(1)}..${part.right.toFixed(1)} in a ${label} of ${host.left.toFixed(1)}..${host.right.toFixed(1)}`)
        }
        if (width < 1660) {
          assert.ok(m.tabName.scrollWidth > m.tabName.clientWidth, 'in a narrow strip the name is what gives way')
        }
        assert.ok(m.scrollWidth <= m.vw, `the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
      } finally {
        await plain.close()
        await starting.close()
      }
    })
  }

  // The footer spans both grid tracks; its nowrap row used to widen the `1fr` track (488px at 390px).
  for (const width of [390, 320]) {
    test(`${width}px: the footer does not widen the page, and QR and Share are fully on screen`, async () => {
      const page = await openPage(width)
      try {
        const m = await page.evaluate(() => {
          const box = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }
          return { vw: innerWidth, scrollWidth: document.documentElement.scrollWidth, footer: box('[data-testid="footer-bar"]'), qr: box('[aria-label="Show QR code"]'), share: box('[aria-label="Share this session"]') }
        })
        assert.ok(m.scrollWidth <= m.vw, `the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
        assert.ok(m.footer.right <= m.vw + 0.5, `the footer ends at ${m.footer.right.toFixed(1)} of ${m.vw}`)
        for (const name of ['qr', 'share']) {
          const b = m[name]
          assert.ok(b.left >= -0.5 && b.right <= m.vw + 0.5 && b.right <= m.footer.right + 0.5, `${name} spans ${b.left.toFixed(1)}..${b.right.toFixed(1)} of ${m.vw}`)
          assert.ok(b.width >= 44 - 0.5 && b.height >= 44 - 0.5, `${name} is ${b.width.toFixed(1)}x${b.height.toFixed(1)}`)
        }
      } finally {
        await page.close()
      }
    })
  }

  // #9425: #9422 stopped the footer widening the page by letting the left group shrink to
  // nothing, so at 390px the connection dot, label and cwd were clipped away (0..5px) and at
  // 320px the model chip wrapped and the footer grew to two rows. The status must stay, the
  // model chip must give way first (ellipsis, full name in its tooltip), and one row is one row.
  // #9580: the footer no longer carries the model or cost chips (the header names the model and
  // shows the cost once), so this asserts they are gone and the rest still fits.
  for (const width of [390, 320]) {
    test(`${width}px: the footer keeps its connection status, one row high, without model or cost chips`, async () => {
      const page = await openPage(width)
      try {
        const m = await page.evaluate(() => {
          const el = sel => document.querySelector(sel)
          const box = sel => { const r = el(sel).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }
          const cwd = el('.footer-cwd')
          return {
            vw: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            footer: box('[data-testid="footer-bar"]'),
            left: box('.footer-left'),
            dot: box('.footer-status-dot'),
            label: box('.footer-status-label'),
            labelText: el('.footer-status-label').textContent,
            labelTitle: el('.footer-status-label').getAttribute('title'),
            hasModel: !!el('.footer-model'),
            hasCost: !!el('.footer-cost'),
            cwdTitle: cwd.getAttribute('title'),
            qr: box('[aria-label="Show QR code"]'),
            share: box('[aria-label="Share this session"]'),
          }
        })
        assert.ok(m.scrollWidth <= m.vw, `the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
        assert.ok(m.footer.height <= 50, `the footer is ${m.footer.height.toFixed(1)}px high; one row is 49 (a 44px control plus padding and border)`)
        for (const name of ['dot', 'label']) {
          const b = m[name]
          assert.ok(b.width > 0 && b.left >= -0.5 && b.right <= m.vw + 0.5, `the status ${name} is ${b.width.toFixed(1)}px wide at ${b.left.toFixed(1)}..${b.right.toFixed(1)} of ${m.vw}`)
          assert.ok(b.right <= m.left.right + 0.5, `the status ${name} ends at ${b.right.toFixed(1)}, inside its group (which ends at ${m.left.right.toFixed(1)}), not clipped by it`)
        }
        assert.ok(m.label.width >= 20, `the status label ("${m.labelText}") is readable, ${m.label.width.toFixed(1)}px`)
        assert.ok(m.labelTitle.includes(m.cwdTitle), 'the full working directory stays reachable from the visible status label even when the cwd itself is hidden')
        assert.equal(m.hasModel, false, 'the footer does not repeat the model (#9580)')
        assert.equal(m.hasCost, false, 'the footer does not repeat the cost (#9580)')
        for (const name of ['qr', 'share']) {
          const b = m[name]
          assert.ok(b.left >= -0.5 && b.right <= m.vw + 0.5 && b.width >= 44 - 0.5 && b.height >= 44 - 0.5, `${name} is ${b.width.toFixed(1)}x${b.height.toFixed(1)} at ${b.left.toFixed(1)}..${b.right.toFixed(1)} of ${m.vw}`)
        }
      } finally {
        await page.close()
      }
    })
  }

  // #9425 review: the longest status label must shorten rather than push QR and Share out of the
  // footer. (#9580 moved the cost out of the footer; the header shows it.)
  for (const width of [360, 320]) {
    test(`${width}px: the longest status label ends in an ellipsis, and QR and Share stay on screen`, async () => {
      const page = await openPage(width, '?tunnel=warming')
      try {
        const m = await page.evaluate(() => {
          const label = document.querySelector('.footer-status-label')
          const box = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }
          const cs = getComputedStyle(label)
          return {
            vw: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            footer: box('[data-testid="footer-bar"]'),
            dot: box('.footer-status-dot'),
            label: { ...box('.footer-status-label'), text: label.textContent, title: label.getAttribute('title'), overflow: cs.overflow, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace, scrollWidth: label.scrollWidth, clientWidth: label.clientWidth },
            qr: box('[aria-label="Show QR code"]'),
            share: box('[aria-label="Share this session"]'),
          }
        })
        assert.ok(m.label.text.startsWith('Tunnel warming up'), `the fixture shows the warming label (${m.label.text})`)
        assert.ok(m.scrollWidth <= m.vw, `the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
        assert.ok(m.footer.height <= 50, `the footer is ${m.footer.height.toFixed(1)}px high, one row`)
        assert.ok(m.dot.width > 0 && m.dot.right <= m.vw, 'the dot is visible')
        assert.equal(m.label.whiteSpace, 'nowrap')
        assert.equal(m.label.textOverflow, 'ellipsis')
        assert.ok(m.label.height <= 30, `the label is ${m.label.height.toFixed(1)}px high, not wrapped`)
        assert.ok(m.label.scrollWidth > m.label.clientWidth, `the label is shortened (${m.label.clientWidth}px of ${m.label.scrollWidth}px)`)
        assert.ok(m.label.title.includes(m.label.text), 'its tooltip carries the full text')
        for (const name of ['qr', 'share']) {
          const b = m[name]
          assert.ok(b.left >= -0.5 && b.right <= m.vw + 0.5 && b.width >= 44 - 0.5 && b.height >= 44 - 0.5, `${name} is ${b.width.toFixed(1)}x${b.height.toFixed(1)} at ${b.left.toFixed(1)}..${b.right.toFixed(1)} of ${m.vw}`)
        }
      } finally {
        await page.close()
      }
    })
  }

  // #9580: the ACTIVE tab never renders its model chip (the header names the model), so the
  // phone-width hide rule is checked on the inactive tab, which still carries one.
  test('390px: the working-directory and model chips are hidden on the tab', async () => {
    const page = await openPage(390, '?sessions=2')
    try {
      const m = await page.evaluate(() => [['active', '.tab-cwd'], ['active', '.tab-model'], ['inactive', '.tab-model']].map(([which, sel]) => {
        const el = document.querySelector(`.session-tab${which === 'active' ? '.active' : ':not(.active)'} ${sel}`)
        return { which, sel, found: !!el, display: el && getComputedStyle(el).display }
      }))
      assert.deepEqual(m, [
        { which: 'active', sel: '.tab-cwd', found: true, display: 'none' },
        { which: 'active', sel: '.tab-model', found: false, display: null },
        { which: 'inactive', sel: '.tab-model', found: true, display: 'none' },
      ])
    } finally {
      await page.close()
    }
  })

  test('1660px: a name that fits is not shortened (the ellipsis is for a narrow strip only)', async () => {
    const page = await openPage(1660, '?sessions=2')
    try {
      const m = await page.evaluate(() => {
        const name = document.querySelector('.session-tab.active .tab-name')
        return { scrollWidth: name.scrollWidth, clientWidth: name.clientWidth, cwd: getComputedStyle(document.querySelector('.session-tab.active .tab-cwd')).display }
      })
      assert.ok(m.scrollWidth <= m.clientWidth, `the name is cut at ${m.clientWidth}px of ${m.scrollWidth}px with room to spare`)
      assert.notEqual(m.cwd, 'none', 'the working-directory chip stays on a wide window')
    } finally {
      await page.close()
    }
  })

  test('390px: the close control is 44px, inside the screen, on top, and takes a click', async () => {
    const page = await openPage(390, '?sessions=2')
    try {
      const m = await page.evaluate(() => {
        const close = document.querySelector('.session-tab.active .tab-close')
        const r = close.getBoundingClientRect()
        const inset = 2
        const points = [[r.left + inset, r.top + inset], [r.right - inset, r.top + inset], [r.left + inset, r.bottom - inset], [r.right - inset, r.bottom - inset], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]]
        return {
          box: { left: r.left, right: r.right, width: r.width, height: r.height },
          vw: innerWidth,
          opacity: getComputedStyle(close).opacity,
          topmost: points.map(([x, y]) => { const el = document.elementFromPoint(x, y); return el === close || close.contains(el) }),
        }
      })
      assert.ok(m.box.width >= 44 - 0.5 && m.box.height >= 44 - 0.5, `the close control is ${m.box.width.toFixed(1)}x${m.box.height.toFixed(1)}`)
      assert.ok(m.box.left >= -0.5 && m.box.right <= m.vw + 0.5, `it is on screen (${m.box.left.toFixed(1)}..${m.box.right.toFixed(1)} of ${m.vw})`)
      assert.equal(m.opacity, '1', 'it is visible without a hover (a touch screen has none)')
      assert.deepEqual(m.topmost, [true, true, true, true, true], 'every part of the 44px box is the control, not a neighbour or a clip')
      await page.locator('.session-tab.active .tab-close').click({ timeout: 3000 })
      assert.deepEqual(await page.evaluate(() => window.__closed), ['s1'], 'a click on it closes the session')
    } finally {
      await page.close()
    }
  })

  test('390px: the new-session button is 44px and on screen', async () => {
    const page = await openPage(390)
    try {
      const m = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="new-session-btn"]').getBoundingClientRect()
        const el = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)
        return { left: r.left, right: r.right, width: r.width, height: r.height, vw: innerWidth, topmost: el?.getAttribute('data-testid') }
      })
      assert.ok(m.width >= 44 - 0.5 && m.height >= 44 - 0.5, `the button is ${m.width.toFixed(1)}x${m.height.toFixed(1)}`)
      assert.ok(m.left >= -0.5 && m.right <= m.vw + 0.5, `it is on screen (${m.left.toFixed(1)}..${m.right.toFixed(1)} of ${m.vw})`)
      assert.equal(m.topmost, 'new-session-btn')
    } finally {
      await page.close()
    }
  })

  for (const width of [390, 320]) {
    test(`${width}px: the view tabs scroll inside their own strip, not the page`, async () => {
      const page = await openPage(width)
      try {
        const m = await page.evaluate(() => {
          const wrapper = document.querySelector('.view-switch-wrapper').getBoundingClientRect()
          const strip = document.querySelector('.view-switch')
          const s = strip.getBoundingClientRect()
          const tabs = [...strip.querySelectorAll('.view-tab')]
          return {
            vw: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            wrapper: { left: wrapper.left, right: wrapper.right },
            strip: { left: s.left, right: s.right, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, overflowX: getComputedStyle(strip).overflowX },
            tabs: tabs.length,
            first: tabs[0].getBoundingClientRect().left,
          }
        })
        assert.ok(m.tabs >= 6, `the strip holds ${m.tabs} view tabs`)
        assert.ok(m.wrapper.right <= m.vw + 0.5 && m.strip.right <= m.vw + 0.5, `the strip ends at ${m.strip.right.toFixed(1)} of ${m.vw}`)
        assert.ok(m.strip.scrollWidth > m.strip.clientWidth, `the tabs need ${m.strip.scrollWidth}px in a ${m.strip.clientWidth}px strip (the case is not vacuous)`)
        assert.equal(m.strip.overflowX, 'auto', 'so the strip scrolls')
        assert.ok(m.first >= m.strip.left - 0.5, 'and it starts at its first tab')
        assert.ok(m.scrollWidth <= m.vw, `while the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
      } finally {
        await page.close()
      }
    })
  }
})
