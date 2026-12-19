import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium, webkit } from 'playwright'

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
// SESSION_BAR_LAYOUT_ENGINE=webkit runs the same cases in WebKit, the Tauri shell's engine. CI runs
// Chromium (the default). Anything but empty, `chromium` or `webkit` throws, as in header-layout.test.mjs.
const ENGINES = { '': chromium, chromium, webkit }
const engineName = process.env.SESSION_BAR_LAYOUT_ENGINE ?? ''
if (!Object.prototype.hasOwnProperty.call(ENGINES, engineName)) {
  throw new Error(`SESSION_BAR_LAYOUT_ENGINE must be empty, "chromium" or "webkit" (got "${engineName}")`)
}
const engine = ENGINES[engineName]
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
    browser = await engine.launch({ headless: true })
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

  // #8222: a starting session says so on its tab and its sidebar row, in the slot that was
  // already there. Nothing below pins a pixel value taken from one machine's fonts: the widths
  // under test (the viewport and sidebar widths) are what the layout is asked to fit, and every
  // expectation is derived from the page's own measurements, so a font that sets "Starting…" a
  // few pixels wider moves the page and the expectation together.
  //   * "Starting…" is whole and inside its tab / row and the sidebar, at every width, always.
  //   * The name gets up to four characters' width where the page has room for them: the host's
  //     content width, minus the natural width of everything else shown in it and the gaps. Where
  //     it does not, it gets whatever room is left (nothing on a 320px tab). That narrow-width
  //     check is only a lower bound; the order-of-giving-way checks below are the real assertions
  //     there. A separate case asserts the room was there on at least one tested width.
  //   * What gives way instead is the provider chip (the row hides it while starting, the tab at
  //     phone width, a media query on the viewport), then the stdin and cost badges, then the
  //     worktree badge, then the name below four characters. Never "Starting…".
  // The sidebar row carries a provider badge here, as the real page's does (without it these
  // cases pass where the real page cuts the text).
  const roomSeen = []
  // Measures one host (a tab or a row): `kind` is 'tab' or 'row'. Runs in the page; sizes are as laid out.
  const measureHost = function (kind) {
    const host = document.querySelector(kind === 'tab' ? '.session-tab.active' : '.sidebar-session-item')
    const nameEl = host.querySelector(kind === 'tab' ? '.tab-name' : '.sidebar-session-name')
    const chipEl = host.querySelector(kind === 'tab' ? '.tab-starting' : '.sidebar-starting')
    const hs = getComputedStyle(host)
    const px = v => Number.parseFloat(v) || 0
    const content = host.clientWidth - px(hs.paddingLeft) - px(hs.paddingRight)
    const gap = px(hs.columnGap)
    const shown = Array.from(host.children).filter(el => { const c = getComputedStyle(el); return c.display !== 'none' && c.position !== 'absolute' })
    const natural = el => {
      const c = getComputedStyle(el)
      const border = el.offsetWidth - el.clientWidth
      return Math.max(el.getBoundingClientRect().width, el.scrollWidth + border) + px(c.marginLeft) + px(c.marginRight)
    }
    const others = shown.filter(el => el !== nameEl).reduce((sum, el) => sum + natural(el), 0)
    const room = content - others - gap * (shown.length - 1)
    const cs = getComputedStyle(nameEl)
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }
    const part = sel => {
      const el = host.querySelector(sel)
      if (!el) return null
      const c = getComputedStyle(el)
      return { ...box(el), display: c.display, clipped: el.scrollWidth > el.clientWidth + 0.5, hPad: px(c.paddingLeft) + px(c.paddingRight) + (el.offsetWidth - el.clientWidth), clientWidth: el.clientWidth }
    }
    return {
      host: box(host), room, four: ctx.measureText('0000').width, name: box(nameEl), chip: chipEl ? { ...box(chipEl), clipped: chipEl.scrollWidth > chipEl.clientWidth } : null,
      sidebar: box(document.querySelector('.sidebar')), strip: box(document.querySelector('.session-tabs')),
      close: part('.tab-close'), provider: part(kind === 'tab' ? '.tab-provider' : '.sidebar-provider-badge'),
      worktree: part('.sidebar-worktree-badge'), stdin: part('.sidebar-stdin-disabled-badge'), cost: part('.sidebar-cost-badge'),
      scrollWidth: document.documentElement.scrollWidth, vw: innerWidth,
    }
  }
  const measureOn = (page, kind) => page.evaluate(`(${measureHost.toString()})(${JSON.stringify(kind)})`)
  // The common assertions for one measured host.
  const assertStarting = (kind, m, label) => {
    const outer = kind === 'tab' ? m.strip : m.sidebar
    assert.ok(m.chip && m.chip.width > 0, `${label}: shows Starting…`)
    assert.equal(m.chip.clipped, false, `${label}: Starting… is not clipped`)
    assert.ok(m.chip.left >= m.host.left - 0.5 && m.chip.right <= m.host.right + 0.5, `${label}: Starting… spans ${m.chip.left.toFixed(1)}..${m.chip.right.toFixed(1)} in a ${kind} of ${m.host.left.toFixed(1)}..${m.host.right.toFixed(1)}`)
    assert.ok(m.chip.right <= outer.right + 0.5, `${label}: Starting… ends at ${m.chip.right.toFixed(1)}, ${kind === 'tab' ? 'the strip' : 'the sidebar'} at ${outer.right.toFixed(1)}`)
    // The name has the room that is left, up to four characters.
    const expected = Math.min(m.four, Math.max(0, m.room))
    assert.ok(m.name.width >= expected - 1.5, `${label}: the name is ${m.name.width.toFixed(1)}px wide; room for ${m.room.toFixed(1)}px, four characters are ${m.four.toFixed(1)}px`)
    roomSeen.push({ kind, label, hasRoom: m.room >= m.four })
  }
  for (const width of [1660, 390, 320]) {
    test(`${width}px: "Starting…" is whole on the tab and the sidebar row, the name keeps the room there is, and neither changes height`, async () => {
      const plain = await openPage(width, '?sessions=2')
      const starting = await openPage(width, '?sessions=2&starting=1')
      try {
        const before = { tab: await measureOn(plain, 'tab'), row: await measureOn(plain, 'row') }
        const m = { tab: await measureOn(starting, 'tab'), row: await measureOn(starting, 'row') }
        assert.ok(Math.abs(m.tab.host.height - before.tab.host.height) < 0.5, `the tab is ${m.tab.host.height}px high while starting and ${before.tab.host.height}px otherwise`)
        assert.ok(Math.abs(m.row.host.height - before.row.host.height) < 0.5, `the row is ${m.row.host.height}px high while starting and ${before.row.host.height}px otherwise`)
        assertStarting('tab', m.tab, `${width}px tab`)
        assertStarting('row', m.row, `${width}px row`)
        // The close control is asserted at every width. Where the parts that cannot shrink (padding, dot,
        // chip, close control, gaps) fit the tab, it is fully inside it. Where they do not (the 320px strip),
        // the name has given way completely (under 1px: nothing is left to give) and the control's centre is
        // still inside the tab and the strip, so it can be hit. Measured here (this fixture's long provider
        // label, Chromium and WebKit alike): at 320px the close control hangs out of the settled tab by about
        // 24px and out of the starting tab by 5.6px (33px and 14.6px with 1px of letter spacing); at 390px it
        // is inside both. The starting tab is not worse than the settled one on these numbers, but with a
        // short provider label the settled tab would fit, so that is not asserted.
        const tabClose = m.tab.close
        const centre = (tabClose.left + tabClose.right) / 2
        if (m.tab.room >= -0.5) {
          assert.ok(tabClose.right <= m.tab.host.right + 0.5, `the close control ends at ${tabClose.right.toFixed(1)}, the tab at ${m.tab.host.right.toFixed(1)}`)
        } else {
          assert.ok(m.tab.name.width < 1, `the parts that cannot shrink do not fit (room ${m.tab.room.toFixed(1)}px), yet the name is still ${m.tab.name.width.toFixed(1)}px wide`)
          assert.ok(centre >= m.tab.host.left && centre <= m.tab.host.right, `the close control's centre ${centre.toFixed(1)} is outside the tab ${m.tab.host.left.toFixed(1)}..${m.tab.host.right.toFixed(1)} (settled tab overhang ${(before.tab.close.right - before.tab.host.right).toFixed(1)}px, starting ${(tabClose.right - m.tab.host.right).toFixed(1)}px)`)
          assert.ok(centre >= m.tab.strip.left && centre <= m.tab.strip.right, `the close control's centre ${centre.toFixed(1)} is outside the strip ${m.tab.strip.left.toFixed(1)}..${m.tab.strip.right.toFixed(1)}`)
        }
        assert.ok(m.tab.host.left >= m.tab.strip.left - 0.5 && m.tab.host.right <= m.tab.strip.right + 0.5, 'the tab is inside its strip')
        // The provider chip is what gives way: the row hides it while starting, the tab at phone width (the
        // 600px media query, so it follows the viewport and not the fonts).
        assert.equal(m.row.provider.display, 'none', 'the row hides its provider badge while starting')
        assert.notEqual(before.row.provider.display, 'none', 'CONTROL: a settled row shows its provider badge')
        assert.equal(m.tab.provider.display, width <= 600 ? 'none' : before.tab.provider.display, 'the tab hides its provider chip at phone width only')
        assert.ok(m.row.scrollWidth <= m.row.vw, `the page is ${m.row.scrollWidth}px wide on a ${m.row.vw}px screen`)
      } finally {
        await plain.close()
        await starting.close()
      }
    })
  }

  // #8222: a starting row that carries badges, at the sidebar's drag-resize minimum (160px) on a wide
  // window (the phone rules do not apply). The order of giving way is stdin and cost, then the worktree
  // badge (it says where the session runs), then the name below four characters; "Starting…" never.
  // The second run of each adds 1px of letter spacing, standing in for a font that sets the same text wider
  // (CI's Linux fonts differ from a developer's): the order must hold there too, with more to give up.
  for (const [badges, wide] of [['worktree', false], ['all', false], ['worktree', true], ['all', true]]) {
    test(`1280px, sidebar 160px, row with ${badges} badges${wide ? ' and wider text' : ''}: "Starting…" is whole inside the row and the sidebar and the badges give way before the name`, async () => {
      const page = await openPage(1280, `?sessions=2&starting=1&sidebar=160&badges=${badges}`)
      try {
        if (wide) {
          await page.addStyleTag({ content: ':root { letter-spacing: 1px; }' })
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        }
        const m = await measureOn(page, 'row')
        assertStarting('row', m, `160px sidebar, ${badges} badges, row`)
        assert.ok(m.worktree && m.worktree.display !== 'none' && m.worktree.right <= m.host.right + 0.5, 'the worktree badge is still shown, inside the row')
        // The worktree badge is the last badge to give way: while it is cut, the stdin and cost badges are gone.
        if (m.worktree.clipped) {
          for (const key of ['stdin', 'cost']) {
            if (m[key]) assert.ok(m[key].clientWidth - m[key].hPad <= 1, `the worktree badge is cut while the ${key} badge still shows ${m[key].clientWidth}px`)
          }
        }
        // And the name only goes below four characters once every badge is as small as it gets.
        if (m.name.width < m.four - 1.5) {
          for (const key of ['worktree', 'stdin', 'cost']) {
            if (m[key]) assert.ok(m[key].clientWidth - m[key].hPad <= 1, `the name is under four characters (${m.name.width.toFixed(1)}px) while the ${key} badge still shows ${m[key].clientWidth}px`)
          }
        }
      } finally {
        await page.close()
      }
    })
  }

  // #8222: the order of giving way across sidebar widths, with every badge on the row: as the sidebar
  // narrows, the stdin and cost badges are cut first and the worktree badge only once they are gone.
  // The sidebar widths are a sweep, not a pinned state: which of them cuts what depends on the fonts,
  // so the case asserts the order wherever a badge is cut, and that the sweep saw the interesting
  // state (stdin or cost cut while the worktree badge was whole) at least once on this run.
  test('1280px, row with all badges: across sidebar widths the stdin and cost badges are cut before the worktree badge, and the worktree badge before the name', async () => {
    const seen = []
    for (let sidebar = 160; sidebar <= 260; sidebar += 10) {
      const page = await openPage(1280, `?sessions=2&starting=1&sidebar=${sidebar}&badges=all`)
      try {
        const m = await measureOn(page, 'row')
        assertStarting('row', m, `sidebar ${sidebar}px, all badges, row`)
        const gone = el => el.clientWidth - el.hPad <= 1
        const side = m.stdin.clipped || m.cost.clipped
        if (m.worktree.clipped) assert.ok(gone(m.stdin) && gone(m.cost), `sidebar ${sidebar}px: the worktree badge is cut while the stdin and cost badges still show (${m.stdin.clientWidth}px, ${m.cost.clientWidth}px)`)
        if (m.name.width < m.four - 1.5) assert.ok(gone(m.worktree) && gone(m.stdin) && gone(m.cost), `sidebar ${sidebar}px: the name is under four characters (${m.name.width.toFixed(1)}px) while a badge still shows`)
        if (side && !m.worktree.clipped) seen.push(sidebar)
      } finally {
        await page.close()
      }
    }
    assert.ok(seen.length > 0, 'no sidebar width in the sweep cut the stdin or cost badge while the worktree badge was whole')
  })

  // #8222: the room conditional above must have been exercised: on this run, at least one tested width
  // had room for four characters, for the tab and for the row.
  test('the name-room assertions ran with room for four characters on at least one tested width', () => {
    for (const kind of ['tab', 'row']) {
      const withRoom = roomSeen.filter(r => r.kind === kind && r.hasRoom).map(r => r.label)
      assert.ok(withRoom.length > 0, `no tested ${kind} width had room for four characters (${roomSeen.filter(r => r.kind === kind).length} measured)`)
    }
  })

  // #8222: what is dimmed. A starting tab and row look unavailable by dimming what is in them (not
  // the tab or row, and not "Starting…", which has to be readable); deleting either dimming rule
  // would leave every other case green. The settled page is the control.
  test('1280px: a starting tab and row dim their contents to 0.6, and not the tab, the row or Starting…', async () => {
    const read = page => page.evaluate(() => {
      const op = el => (el ? Number(getComputedStyle(el).opacity) : null)
      const tab = document.querySelector('.session-tab.active')
      const row = document.querySelector('.sidebar-session-item')
      return {
        tab: op(tab), tabName: op(tab.querySelector('.tab-name')), tabDot: op(tab.querySelector('.tab-status-dot')), tabProvider: op(tab.querySelector('.tab-provider')), tabChip: op(tab.querySelector('.tab-starting')),
        row: op(row), rowName: op(row.querySelector('.sidebar-session-name')), rowDot: op(row.querySelector('.sidebar-session-dot')), rowBadge: op(row.querySelector('.sidebar-worktree-badge')), rowChip: op(row.querySelector('.sidebar-starting')),
      }
    })
    const settled = await openPage(1280, '?sessions=2&badges=worktree')
    const starting = await openPage(1280, '?sessions=2&starting=1&badges=worktree')
    try {
      const control = await read(settled)
      for (const key of ['tab', 'tabName', 'tabDot', 'tabProvider', 'row', 'rowName', 'rowDot', 'rowBadge']) assert.equal(control[key], 1, `settled: ${key} is at full opacity`)
      const m = await read(starting)
      for (const key of ['tabName', 'tabDot', 'tabProvider', 'rowName', 'rowDot', 'rowBadge']) assert.equal(m[key], 0.6, `starting: ${key} is dimmed (${m[key]})`)
      for (const key of ['tab', 'tabChip', 'row', 'rowChip']) assert.equal(m[key], 1, `starting: ${key} is not dimmed (${m[key]})`)
    } finally {
      await settled.close()
      await starting.close()
    }
  })

  // #8222: "Starting…" is the reason a control is dimmed, so it must be readable (4.5:1) on a tab and a
  // row, active or not, in every built-in theme. The ratio is measured from the page: the computed text
  // colour, then each ancestor's background and opacity carried up to the page (white).
  test('"Starting…" has at least 4.5:1 contrast on an inactive and an active tab and row, in every theme', async () => {
    const probe = await openPage(1660, '?sessions=2&starting=all')
    let ids
    try { ids = await probe.evaluate(() => window.__themeIds) } finally { await probe.close() }
    assert.ok(ids.includes('default') && ids.length > 1, `the fixture lists the built-in themes (${ids.join(', ')})`)
    const failures = []
    let measured = 0
    for (const id of ids) {
      const page = await openPage(1660, `?sessions=2&starting=all&theme=${encodeURIComponent(id)}`)
      try {
        const ratios = await page.evaluate(() => {
          const parse = css => {
            const m = /^rgba?\(([^)]+)\)$/.exec(css) ?? /^color\(srgb ([^)]+)\)$/.exec(css)
            if (!m) throw new Error(`cannot read the colour ${css}`)
            const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
            const scale = css.startsWith('color(') ? 255 : 1
            return [parts[0] * scale, parts[1] * scale, parts[2] * scale, parts[3] ?? 1]
          }
          // RGBA over RGBA (not premultiplied), then an element's opacity scales the alpha of everything in it.
          const over = (fg, bg) => {
            const a = fg[3] + bg[3] * (1 - fg[3])
            if (a === 0) return [0, 0, 0, 0]
            return [0, 1, 2].map(i => (fg[i] * fg[3] + bg[i] * bg[3] * (1 - fg[3])) / a).concat(a)
          }
          const fade = (c, o) => [c[0], c[1], c[2], c[3] * o]
          const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]) }
          const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
          // The text and the background right behind it, each carried up through every ancestor:
          // laid over that ancestor's own background, then faded by that ancestor's opacity (a child
          // cannot undo its parent's opacity), and finally over the white page.
          const contrastOf = el => {
            const cs = getComputedStyle(el)
            const bg = parse(cs.backgroundColor)
            let text = fade(over(parse(cs.color), bg), Number(cs.opacity))
            let behind = fade(bg, Number(cs.opacity))
            for (let n = el.parentElement; n; n = n.parentElement) {
              const a = getComputedStyle(n)
              const nbg = parse(a.backgroundColor)
              text = fade(over(text, nbg), Number(a.opacity))
              behind = fade(over(behind, nbg), Number(a.opacity))
            }
            const white = [255, 255, 255, 1]
            return ratio(over(text, white), over(behind, white))
          }
          return [
            ['inactive tab', document.querySelector('.session-tab:not(.active) .tab-starting')],
            ['active tab', document.querySelector('.session-tab.active .tab-starting')],
            ['inactive row', document.querySelector('.sidebar-session-item:not(.active) .sidebar-starting')],
            ['active row', document.querySelector('.sidebar-session-item.active .sidebar-starting')],
          ].map(([name, el]) => [name, el ? contrastOf(el) : null])
        })
        for (const [name, ratio] of ratios) {
          assert.notEqual(ratio, null, `${id}: no Starting… on the ${name}`)
          measured++
          if (!(ratio >= 4.5)) failures.push(`${id} ${name} ${ratio.toFixed(2)}`)
        }
      } finally {
        await page.close()
      }
    }
    assert.equal(measured, ids.length * 4, 'every theme was measured on all four surfaces')
    assert.deepEqual(failures, [], `Starting… is under 4.5:1: ${failures.join('; ')}`)
  })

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

  // #9789: the name span has pointer-events: none, so a double-click on a tab lands on the tab. A
  // vitest case on the span passed while the real thing never fired, because jsdom ignores
  // pointer-events; this presses at the name's own pixels with a real mouse.
  async function nameCentre(page, which) {
    return page.evaluate(sel => {
      const r = document.querySelector(sel).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }, `.session-tab${which} .tab-name`)
  }

  test('1280px: a double-click on a tab name starts the rename, and a single click still switches', async () => {
    const page = await openPage(1280, '?sessions=2')
    try {
      const pointer = await page.evaluate(() => getComputedStyle(document.querySelector('.session-tab:not(.active) .tab-name')).pointerEvents)
      assert.equal(pointer, 'none', 'the name still passes presses to the tab (the case is not vacuous)')
      const at = await nameCentre(page, ':not(.active)')
      await page.mouse.click(at.x, at.y)
      assert.deepEqual(await page.evaluate(() => window.__switched), ['s2'], 'a single click on the name switches')
      assert.equal(await page.locator('.tab-rename-input').count(), 0, 'a single click does not rename')
      await page.mouse.dblclick(at.x, at.y)
      await page.locator('.tab-rename-input').waitFor({ state: 'visible', timeout: 3000 })
      assert.equal(await page.inputValue('.tab-rename-input'), 'Second', 'the editor holds the tab name')
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('Renamed')
      await page.keyboard.press('Enter')
      assert.deepEqual(await page.evaluate(() => window.__renamed), [['s2', 'Renamed']])
    } finally {
      await page.close()
    }
  })

  test('1280px: a double-click on the close control does not start a rename', async () => {
    const page = await openPage(1280, '?sessions=2')
    try {
      await page.locator('.session-tab:not(.active) .tab-close').dblclick({ timeout: 3000 })
      assert.equal(await page.locator('.tab-rename-input').count(), 0, 'no editor opened')
      assert.ok((await page.evaluate(() => window.__closed)).length > 0, 'the control took its clicks')
    } finally {
      await page.close()
    }
  })

  test('1280px: dragging a tab by its name still reorders (the name keeps passing presses to the draggable tab)', async () => {
    const page = await openPage(1280, '?sessions=2')
    try {
      const draggable = await page.evaluate(() => document.querySelector('.session-tab:not(.active)').getAttribute('draggable'))
      assert.equal(draggable, 'true', 'the tab is draggable')
      const at = await nameCentre(page, ':not(.active)')
      const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.session-tab')?.getAttribute('data-testid'), at)
      assert.equal(hit, 'session-tab-s2', 'a press on the name reaches the tab, which owns the drag')
    } finally {
      await page.close()
    }
  })

  // #9794: Close chosen from the tab menu with the keyboard. The menu hands focus back to the tab,
  // then the tab leaves the bar; focus has to end on the selected tab, not the page body.
  async function focusedTab(page) {
    return page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName)
  }

  test('1280px: Close from the tab menu with the keyboard leaves focus on the selected tab', async () => {
    const page = await openPage(1280, '?sessions=2&removable=1')
    try {
      await page.focus('[data-testid="session-tab-s2"]')
      await page.keyboard.press('Shift+F10')
      await page.locator('[data-testid="session-context-menu"]').waitFor({ state: 'visible', timeout: 3000 })
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => !document.querySelector('[data-testid="session-tab-s2"]'))
      assert.deepEqual(await page.evaluate(() => window.__closed), ['s2'])
      assert.equal(await focusedTab(page), 'session-tab-s1', 'focus is on the selected tab')
    } finally {
      await page.close()
    }
  })

  test('1280px: Close from the tab menu with the mouse does not move focus to a tab', async () => {
    const page = await openPage(1280, '?sessions=2&removable=1')
    try {
      await page.locator('[data-testid="session-tab-s2"]').click({ button: 'right' })
      await page.locator('[data-testid="session-context-menu-item-close"]').click({ timeout: 3000 })
      await page.waitForFunction(() => !document.querySelector('[data-testid="session-tab-s2"]'))
      assert.equal(await focusedTab(page), 'BODY', 'a mouse close keeps the browser focus behaviour')
    } finally {
      await page.close()
    }
  })
})
