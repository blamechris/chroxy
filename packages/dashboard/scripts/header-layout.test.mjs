import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium, webkit } from 'playwright'

// #8618: the dashboard header clipped the thinking level ("xhigh" → "Xhi") and
// truncated the sandbox badge on a codex session. Every control in
// `.header-center` is measured here, in a real browser, against the production
// stylesheet: a <select> must be at least as wide as THIS engine needs to show
// each option it can select (a clone holding only that option, sized by its
// intrinsic width — no floor, no cap, no flex), every control must sit inside
// the center column rather than past its hidden overflow, and the sandbox
// badge must show its own text at its own width, with the full label in its
// title. jsdom lays nothing out, so this cannot live in vitest; it runs in the
// Dashboard Smoke job beside tool-layout.test.mjs.

const root = fileURLToPath(new URL('../', import.meta.url))
// HEADER_LAYOUT_ENGINE=webkit runs the same cases in WebKit, the Tauri shell's engine. CI runs
// Chromium (the default); WebKit is a local check (#9713 brought its widths in line with Chromium's).
// Anything but empty, `chromium` or `webkit` throws (#9420): a typo ran the Chromium suite and said nothing.
const ENGINES = { '': chromium, chromium, webkit }
const engineName = process.env.HEADER_LAYOUT_ENGINE ?? ''
if (!Object.prototype.hasOwnProperty.call(ENGINES, engineName)) {
  throw new Error(`HEADER_LAYOUT_ENGINE must be empty, "chromium" or "webkit" (got "${engineName}")`)
}
const engine = ENGINES[engineName]
let browser
let vite
let url
let collapseUrl
let appShellUrl

// The codex binary's own reasoning roster (`supportedReasoningEfforts`, #7730),
// written by hand here because this is a test (scripts/lint-thinking-level-roster.sh
// exempts tests on purpose) and handed to the fixture on the query string.
const CODEX_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh']
const SELECTED_LEVEL = 'xhigh'

const CASES = [
  // [case, viewport width, the sandbox label the fixture renders for it (null: no badge)]
  ['roomy', 1660, 'Read-only'],
  ['tight', 1660, 'Workspace write'],
  ['phone', 390, 'Workspace write'],
  ['no-badge', 1660, null],
  ['gate-off', 1660, 'Workspace write'],
]

async function measure(page, name) {
  const section = page.locator(`[data-case="${name}"]`)
  await section.locator('select[data-kind="thinking"]').waitFor({ state: 'visible' })
  return section.evaluate(section => {
    const center = section.querySelector('.header-center')
    if (!center) throw new Error('Fixture must render .header-center')
    const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width } }
    const selects = [...center.querySelectorAll('select')].map(select => {
      const needs = [...select.options].filter(o => !o.disabled).map(option => {
        // The width this engine needs to render exactly this option unclipped.
        // The clone sits beside the original so the same stylesheet applies;
        // the inline style strips any floor/cap/flex so what is left is the
        // label plus the select's own chrome (padding, border, arrow).
        const clone = select.cloneNode(false)
        const only = document.createElement('option')
        only.textContent = option.textContent
        clone.appendChild(only)
        clone.style.cssText = 'width:auto;min-width:0;max-width:none;flex:none;position:absolute;visibility:hidden'
        center.appendChild(clone)
        const needed = clone.getBoundingClientRect().width
        clone.remove()
        return { label: option.textContent, needed }
      })
      return { kind: select.dataset.kind, selected: select.selectedOptions[0]?.textContent ?? null, ...box(select), needs }
    })
    const badge = center.querySelector('[data-testid="codex-sandbox-badge"]')
    let badgeMeasure = null
    if (badge) {
      const twin = badge.cloneNode(true)
      twin.style.cssText = 'width:auto;min-width:0;max-width:none;flex:none;position:absolute;visibility:hidden'
      center.appendChild(twin)
      const natural = twin.getBoundingClientRect().width
      twin.remove()
      badgeMeasure = { text: badge.textContent, title: badge.getAttribute('title') ?? '', ...box(badge), natural, scrollWidth: badge.scrollWidth, clientWidth: badge.clientWidth }
    }
    const controls = [...center.children].map(el => ({ tag: el.tagName, kind: el.dataset.kind ?? null, ...box(el) }))
    return {
      center: box(center),
      selects,
      controls,
      badge: badgeMeasure,
    }
  })
}

// The header fixtures only need the loopback Vite origin, never a live connection.
async function loadHeaderFixture(page, target) {
  const origin = new URL(target).origin
  await page.route(/.*/, route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort('blockedbyclient'))
  await page.routeWebSocket(/.*/, ws => ws.close())
  await page.goto(target)
}

describe('header controls layout (#8618)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'header-layout-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            // Two fixtures: the isolated controls (#8618) and the real AppHeader (#8629).
            const fixture = req.url.startsWith('/__header-layout') ? 'header-layout'
              : req.url.startsWith('/__header-collapse') ? 'header-collapse'
              : req.url.startsWith('/__app-shell') ? 'app-shell'
              : null
            if (!fixture) return next()
            try {
              // The real app's page carries the daemon's `chroxy-config` meta; for --no-auth it gives the store a local retry target.
              const meta = fixture === 'app-shell' ? '<meta name="chroxy-config" content=\'{"authRequired":false}\'>' : ''
              const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head>${meta}</head><body><div id="root"></div><script type="module" src="/scripts/${fixture}.fixture.tsx"></script></body></html>`)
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
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__header-layout?levels=${encodeURIComponent(CODEX_LEVELS.join(','))}&selected=${SELECTED_LEVEL}`
    const levels = `levels=${encodeURIComponent(CODEX_LEVELS.join(','))}&selected=${SELECTED_LEVEL}`
    collapseUrl = `http://127.0.0.1:${vite.httpServer.address().port}/__header-collapse?${levels}`
    appShellUrl = `http://127.0.0.1:${vite.httpServer.address().port}/__app-shell`
    browser = await engine.launch({ headless: true })
    const probe = await browser.newPage()
    try {
      await loadHeaderFixture(probe, url)
      await probe.locator('[data-case="roomy"] select[data-kind="thinking"]').waitFor({ state: 'visible', timeout: 10000 })
    } finally {
      await probe.close()
    }
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  for (const [name, viewport, sandboxLabel] of CASES) {
    const withPage = async (fn) => {
      const page = await browser.newPage({ viewport: { width: viewport, height: 800 } })
      try {
        page.setDefaultTimeout(10000)
        await loadHeaderFixture(page, url)
        await fn(await measure(page, name))
      } finally {
        await page.close()
      }
    }

    test(`${name}: every header <select> is wide enough for every option it can show`, () => withPage(m => {
      const thinking = m.selects.find(s => s.kind === 'thinking')
      assert.ok(thinking, 'the fixture renders the thinking select')
      assert.equal(thinking.selected, 'Xhigh', 'the fixture has xhigh selected')
      assert.ok(thinking.needs.some(n => n.label === 'Medium'), 'the codex roster is the binary\'s own, Medium included')
      assert.ok(m.selects.some(s => s.kind === 'permission'), 'the fixture renders the permission select')
      const clipped = m.selects.flatMap(s => s.needs.filter(n => s.width + 0.5 < n.needed).map(n => `${s.kind} is ${s.width.toFixed(1)}px but "${n.label}" needs ${n.needed.toFixed(1)}px`))
      assert.deepEqual(clipped, [], 'a select narrower than one of its labels clips that label mid-glyph')
      if (name === 'gate-off') {
        // The roster also carries "Auto (disabled on this server)" and "Plan
        // (unavailable)", which the value never shows. A select sized by its
        // own intrinsic width (every option, disabled ones included) would be
        // some 100px wider than its widest selectable label and could not
        // shrink; the sizers must govern instead.
        const permission = m.selects.find(s => s.kind === 'permission')
        const widest = Math.max(...permission.needs.map(n => n.needed))
        // The sizers' arrow allowance (2em) is sized for Chromium's menulist arrow; WebKit's is narrower,
        // so the same label leaves it about 11px of slack there (120.1px for 109px) against Chromium's few.
        // A select sized by "Auto (disabled on this server)" is some 90px over either way.
        const slack = engineName === 'webkit' ? 16 : 8
        assert.ok(permission.width <= widest + slack, `permission select is ${permission.width.toFixed(1)}px for a widest selectable label needing ${widest.toFixed(1)}px — sized by a label it never shows`)
      }
    }))

    test(`${name}: every control sits inside the center column instead of past its hidden overflow`, () => withPage(m => {
      const expected = sandboxLabel === null ? 3 : 4
      assert.equal(m.controls.length, expected, `model, permission${sandboxLabel === null ? '' : ', badge'} and thinking are all mounted (got ${m.controls.length})`)
      const outside = m.controls.filter(c => c.left < m.center.left - 0.5 || c.right > m.center.right + 0.5).map(c => `${c.tag}[${c.kind}] ${c.left.toFixed(1)}..${c.right.toFixed(1)} vs column ${m.center.left.toFixed(1)}..${m.center.right.toFixed(1)}`)
      assert.deepEqual(outside, [], 'a control past the column edge is cut off by .header-center { overflow: hidden }')
    }))

    test(`${name}: the sandbox badge carries its full label and sizes to its own text`, () => withPage(m => {
      if (sandboxLabel === null) {
        assert.equal(m.badge, null, 'a session without a codex sandbox renders no badge')
        return
      }
      assert.ok(m.badge.title.includes(sandboxLabel), `title names the sandbox (${m.badge.title})`)
      assert.ok(m.badge.text.includes(sandboxLabel), `the visible text is the full label (${m.badge.text})`)
      // Wider than its own text means it inherited the model slot's floor
      // (#4464's 160px); narrower is only allowed under a real squeeze, where
      // the title still carries the full text.
      assert.ok(m.badge.width <= m.badge.natural + 1, `badge is ${m.badge.width.toFixed(1)}px for ${m.badge.natural.toFixed(1)}px of text — padded to a floor`)
      if (name === 'roomy') {
        assert.ok(m.badge.width >= m.badge.natural - 1, `badge truncated with room to spare (${m.badge.width.toFixed(1)} < ${m.badge.natural.toFixed(1)})`)
        assert.ok(m.badge.scrollWidth <= m.badge.clientWidth + 1, 'badge text is cut off although the column has room')
      }
    }))
  }

  // #9713: with a long disabled entry in the permission list ("Auto (disabled on this server)"),
  // each select is exactly as wide as its cell, and the cell exactly as wide as the widest label the
  // select can show. The sizers define that width; a native select's own intrinsic width (its widest
  // option, disabled ones included) must not reach the track. Chromium already agrees; WebKit, the
  // Tauri shell's engine, gave the permission select 211px for a 120px cell before the fix.
  // CI installs and runs Chromium only, so the WebKit run is local:
  //   HEADER_LAYOUT_ENGINE=webkit node packages/dashboard/scripts/header-layout.test.mjs
  // (the browser binary is Playwright's, `npx playwright install webkit`; this change adds nothing to CI's install).
  test('gate-off: a long disabled entry does not widen the select: select = cell = widest selectable label, within 1px', async () => {
    const page = await browser.newPage({ viewport: { width: 1660, height: 800 } })
    try {
      page.setDefaultTimeout(10000)
      await loadHeaderFixture(page, url)
      await page.locator('[data-case="gate-off"] select[data-kind="thinking"]').waitFor({ state: 'visible' })
      await page.waitForFunction(() => document.fonts.status === 'loaded')
      const m = await page.locator('[data-case="gate-off"]').evaluate(section => {
        const out = {}
        for (const kind of ['permission', 'thinking']) {
          const fit = section.querySelector(`.header-center .header-select-fit[data-kind="${kind}"]`)
          const cell = fit.querySelector('.header-select-fit-cell')
          const select = fit.querySelector('select')
          // Each sizer's own width: a clone out of the track, sized by its content.
          const sizers = [...cell.querySelectorAll('.header-select-fit-sizer')].map(sizer => {
            const twin = sizer.cloneNode(true)
            twin.style.cssText = 'position:absolute;width:max-content'
            cell.appendChild(twin)
            const width = twin.getBoundingClientRect().width
            twin.remove()
            return { label: sizer.textContent, width }
          })
          // What this engine needs for each option, as the select itself would show it.
          const needs = [...select.options].map(option => {
            const clone = select.cloneNode(false)
            const only = document.createElement('option')
            only.textContent = option.textContent
            clone.appendChild(only)
            clone.style.cssText = 'width:auto;min-width:0;max-width:none;flex:none;position:absolute;visibility:hidden'
            section.querySelector('.header-center').appendChild(clone)
            const width = clone.getBoundingClientRect().width
            clone.remove()
            return { label: option.textContent, disabled: option.disabled, width }
          })
          out[kind] = { select: select.getBoundingClientRect().width, cell: cell.getBoundingClientRect().width, sizers, needs }
        }
        return out
      })
      const disabled = m.permission.needs.filter(n => n.disabled)
      const widestSelectable = Math.max(...m.permission.needs.filter(n => !n.disabled).map(n => n.width))
      assert.ok(disabled.length > 0 && Math.max(...disabled.map(n => n.width)) > widestSelectable + 40, `the fixture's disabled entries are much wider than any selectable label (the case is not vacuous): ${JSON.stringify(m.permission.needs.map(n => [n.label, n.width.toFixed(1)]))}`)
      for (const kind of ['permission', 'thinking']) {
        const { select, cell, sizers } = m[kind]
        assert.ok(sizers.length > 0, `${kind} lists its selectable labels as sizers`)
        const widestSizer = Math.max(...sizers.map(s => s.width))
        assert.ok(Math.abs(select - cell) <= 1, `${kind}: the select is ${select.toFixed(1)}px in a ${cell.toFixed(1)}px cell`)
        assert.ok(Math.abs(cell - widestSizer) <= 1, `${kind}: the cell is ${cell.toFixed(1)}px for a widest selectable sizer of ${widestSizer.toFixed(1)}px (a label that cannot be selected must not widen it)`)
      }
    } finally {
      await page.close()
    }
  })

// #8629: the real header, every zone, at widths from a roomy desktop down to a
// phone. The center column cannot always hold the model, permission, sandbox,
// thinking and effective controls; the contract is that each one is either fully
// inside the column or offered from the overflow menu (never cut at the column
// edge, which is what `overflow: hidden` used to do), and that the right-hand
// group (CI chip, bell, More actions) is on screen at every width.
const KINDS = ['permission', 'model', 'codex-sandbox', 'thinking', 'thinking-effective']
const COLLAPSE_WIDTHS = [1660, 1200, 900, 760, 640, 601, 520, 390]
// A non-Claude provider (the smoke-acp stub): the read-only model badge instead of selects, the
// widest CI chip state (no GitHub remote), a dev-preview link and a v0.11.10 left zone.
const ACP_QUERY = '&variant=acp'
const ACP_WIDTHS = [1660, 900, 640, 601, 390]
// Widths where the right-hand group and the page width are checked, for both fixtures.
const REACH_WIDTHS = [1660, 900, 640, 601, 520, 390]

async function openCollapsePage(width, query = '', height = 800) {
  const page = await browser.newPage({ viewport: { width, height } })
  page.setDefaultTimeout(10000)
  await loadHeaderFixture(page, collapseUrl + query)
  await page.locator('.header-center [data-kind]').first().waitFor({ state: 'attached' })
  // The hook measures in a layout effect and again on the observers' first
  // callback; wait until the row has settled rather than for a fixed time.
  await page.waitForFunction(() => document.fonts.status === 'loaded')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page
}

async function openHeaderSettings(page) {
  const settings = page.getByTestId('header-settings-trigger')
  await (await settings.count() ? settings : page.getByTestId('header-overflow-trigger')).click()
}

// What the inline row shows and what the overflow menu offers, with geometry.
async function measureCollapse(page) {
  const inline = await page.evaluate(() => {
    const center = document.querySelector('.header-center')
    const c = center.getBoundingClientRect()
    return {
      column: { left: c.left, right: c.right },
      controls: [...center.children].filter(el => el.dataset.kind).map(el => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          kind: el.dataset.kind,
          left: r.left,
          right: r.right,
          collapsed: el.dataset.collapsed === 'true',
          visible: cs.visibility === 'visible',
          inert: el.inert === true,
          // the text a control shows is cut when its box is narrower than its text
          cut: el.scrollWidth > el.clientWidth + 1,
        }
      }),
    }
  })
  await openHeaderSettings(page)
  const menu = await page.evaluate(() => {
    const vw = innerWidth
    const group = document.querySelector('[data-testid="header-settings-controls"]')
    const items = group ? [...group.querySelectorAll('[data-control]')] : []
    return {
      grouped: !!group,
      controls: items.map(el => {
        const r = el.getBoundingClientRect()
        const control = el.querySelector('select, button, [data-kind]')
        const cr = control.getBoundingClientRect()
        return { kind: el.dataset.control, left: r.left, right: r.right, vw, height: cr.height, tag: control.tagName, name: control.getAttribute('aria-label') ?? control.textContent, cut: control.scrollWidth > control.clientWidth + 1 }
      }),
    }
  })
  return { inline, menu }
}

  describe('header controls collapse into the overflow menu (#8629)', () => {
  test('1030px: Codex has a settings overflow beside the last visible control (#10134)', async () => {
    const page = await openCollapsePage(1030, '&model=gpt-6.3-astra&modelLabel=GPT-6.3-Astra&gateOff=1&mode=approve')
    try {
      const m = await page.evaluate(() => {
        const center = document.querySelector('.header-center')
        const controls = [...center.children].filter(el => el.dataset.kind)
        const visible = controls.filter(el => el.dataset.collapsed !== 'true')
        const next = controls.find(el => el.dataset.collapsed === 'true')
        const last = visible.at(-1)
        const trigger = document.querySelector('[data-testid="header-settings-trigger"]')
        const box = el => el ? { left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height } : null
        return {
          sidebar: box(document.querySelector('.sidebar')),
          center: box(center), last: box(last), next: box(next), trigger: box(trigger),
          gap: parseFloat(getComputedStyle(center).columnGap) || 0,
          collapsed: controls.filter(el => el.dataset.collapsed === 'true').map(el => el.dataset.kind),
        }
      })
      console.log(`# 1030px Codex layout: ${JSON.stringify(m)}`)
      assert.equal(m.sidebar.width, 240, 'the sidebar is open at its production default width')
      assert.ok(m.collapsed.includes('thinking'), 'the reported case really collapses effort')
      assert.ok(m.trigger, 'collapsed settings have their own visible overflow trigger')
      assert.ok(m.trigger.width >= 44 && m.trigger.height >= 44, 'the settings trigger has a 44px hit area')
      assert.ok(Math.abs(m.trigger.left - ((m.last?.right ?? m.center.left) + (m.last ? m.gap : 0))) < 1,
        'the settings trigger sits immediately after the last visible setting')
      assert.ok(m.trigger.right <= m.center.right + 0.5, 'the settings trigger fits its column')
      // The next whole control cannot share the remaining space with the overflow
      // affordance and its gap. Empty room smaller than that is expected.
      const free = m.center.right - (m.last?.right ?? m.center.left)
      assert.ok(free + 0.5 < m.next.width + m.trigger.width + (m.last ? 2 : 1) * m.gap,
        `a collapsed control (${m.next.width}px) and the overflow trigger could fit the ${free}px gap`)
      await page.getByTestId('header-settings-trigger').click()
      const thinking = page.getByTestId('header-settings-controls').getByRole('combobox', { name: 'Thinking level' })
      assert.equal(await thinking.isEnabled(), true)
      await thinking.selectOption('high')
      await page.keyboard.press('Escape')
      assert.equal(await page.getByTestId('header-settings-trigger').getAttribute('aria-expanded'), 'false')
      assert.equal(await page.getByTestId('header-settings-trigger').evaluate(el => el === document.activeElement), true)
    } finally {
      await page.close()
    }
  })

  // #10134: reserving 44px for settings can leave the action column narrower
  // than an unbreakable CI label at 320px. Wider font metrics (as on Linux CI)
  // expose the overflow even when macOS's default font happens to fit.
  const NARROW_HEADERS = [
    ['Codex', ''],
    ['Codex without CI', '&ci=none'],
    ['Codex with Auto gated', '&gateOff=1'],
    ['unsupported Plan on Claude TUI', '&gateOff=1&mode=plan&provider=claude-tui'],
    ['read-only provider', ACP_QUERY],
    ['version mismatch and wide CI reason', '&clientVersion=0.11.9&ciReason=word+word+word+word+word+word+word+word+word+word'],
  ]
  for (const [label, query] of NARROW_HEADERS) {
    test(`320-600px ${label}: the settings and action groups stay on screen with native and wider text, menu closed and open`, async () => {
      for (const { width, spaced } of [320, 375, 390, 600].flatMap(width => [false, true].map(spaced => ({ width, spaced })))) {
        const page = await openCollapsePage(width, query)
        try {
          if (spaced) {
            await page.addStyleTag({ content: ':root { letter-spacing: 0.6px; }' })
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
          }
          const settings = page.getByTestId('header-settings-trigger')
          for (const open of [false, true]) {
            if (open) {
              if (await settings.count() === 0) {
                assert.equal(await page.locator('.header-center > [data-collapsed="true"]').count(), 0,
                  'a header without a settings trigger has no collapsed controls')
                break
              }
              await settings.click()
            }
            const m = await page.evaluate(() => {
              const box = el => {
                const r = el.getBoundingClientRect()
                return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
              }
              const center = document.querySelector('.header-center')
              const inline = [...center.children].filter(el => el.dataset.kind && el.dataset.collapsed !== 'true')
              const trigger = document.querySelector('[data-testid="header-settings-trigger"]')
              const popover = document.querySelector('[data-testid="header-settings-popover"]')
              return {
                vw: innerWidth, scrollWidth: document.documentElement.scrollWidth,
                groups: ['.header-left', '.header-settings', '.header-right'].map(sel => ({ name: sel, ...box(document.querySelector(sel)) })),
                actions: [...document.querySelector('.header-right').children].map(box),
                center: box(center), last: inline.length ? box(inline.at(-1)) : null,
                trigger: trigger ? box(trigger) : null, popover: popover ? box(popover) : null,
                gap: parseFloat(getComputedStyle(center).columnGap) || 0,
              }
            })
            const at = `${width}px ${label}, ${spaced ? 'wider' : 'native'} text, menu ${open ? 'open' : 'closed'}`
            if (open) assert.ok(m.popover, `${at}: the settings popover is open`)
            assert.ok(m.scrollWidth <= m.vw, `${at}: the header makes the page ${m.scrollWidth}px wide on a ${m.vw}px screen`)
            for (const b of [...m.groups, ...m.actions, ...(m.popover ? [m.popover] : [])]) {
              assert.ok(b.left >= -0.5 && b.right <= m.vw + 0.5, `${at}: a group, action or menu leaves the viewport (${b.left}..${b.right})`)
            }
            for (let i = 0; i < m.groups.length; i++) {
              for (const b of m.groups.slice(i + 1)) {
                const a = m.groups[i]
                assert.ok(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5,
                  `${at}: ${a.name} overlaps ${b.name}`)
              }
            }
            if (m.trigger) {
              assert.ok(m.trigger.width >= 44 && m.trigger.height >= 44, `${at}: settings keeps its 44px hit area`)
              assert.ok(Math.abs(m.trigger.left - (m.last ? m.last.right + m.gap : m.center.left)) < 1,
                `${at}: settings stays beside the last visible control`)
              assert.ok(m.trigger.right <= m.center.right + 0.5, `${at}: settings fits its column`)
            }
          }
        } finally {
          await page.close()
        }
      }
    })
  }

  const CASES_COLLAPSE = [
    ...COLLAPSE_WIDTHS.map(width => ({ width, query: '', kinds: KINDS, label: '' })),
    ...ACP_WIDTHS.map(width => ({ width, query: ACP_QUERY, kinds: ['model-readonly'], label: 'acp ' })),
  ]
  for (const { width, query, kinds, label } of CASES_COLLAPSE) {
    test(`${label}${width}px: every center control is fully inline or in the overflow menu, none cut at the column edge`, async () => {
      const page = await openCollapsePage(width, query)
      try {
        const { inline, menu } = await measureCollapse(page)
        assert.deepEqual(inline.controls.map(c => c.kind), kinds, 'the fixture mounts every control of this provider in priority order')
        const inRow = inline.controls.filter(c => !c.collapsed)
        const cutInRow = inRow.filter(c => c.left < inline.column.left - 0.5 || c.right > inline.column.right + 0.5 || c.cut || !c.visible)
          .map(c => `${c.kind} ${c.left.toFixed(1)}..${c.right.toFixed(1)} vs column ${inline.column.left.toFixed(1)}..${inline.column.right.toFixed(1)} cut=${c.cut}`)
        assert.deepEqual(cutInRow, [], 'a control left in the row must fit it entirely')
        const collapsed = inline.controls.filter(c => c.collapsed)
        assert.ok(collapsed.every(c => !c.visible && c.inert), 'a collapsed control is hidden and inert in the row (one live copy, in the menu)')
        assert.deepEqual(menu.controls.map(c => c.kind), collapsed.map(c => c.kind), 'the menu offers exactly the controls the row gave up, in priority order')
        const firstCollapsed = inline.controls.findIndex(c => c.collapsed)
        assert.ok(firstCollapsed === -1 || inline.controls.slice(firstCollapsed).every(c => c.collapsed), 'collapsed controls are a suffix of the priority order')
        for (const c of menu.controls) {
          assert.ok(c.left >= -0.5 && c.right <= c.vw + 0.5, `${c.kind} in the menu is on screen (${c.left.toFixed(1)}..${c.right.toFixed(1)} of ${c.vw})`)
          assert.ok(c.height >= 44 - 0.5 || !['SELECT', 'BUTTON'].includes(c.tag), `${c.kind} in the menu has a 44px tap target (${c.height.toFixed(1)})`)
          assert.ok(!c.cut, `${c.kind} in the menu shows all of its text`)
        }
      } finally {
        await page.close()
      }
    })
  }

  test('a roomy window collapses nothing and a squeezed one does (the sweep is not vacuous)', async () => {
    const counts = {}
    for (const width of [1660, 640]) {
      const page = await openCollapsePage(width)
      try {
        counts[width] = (await measureCollapse(page)).menu.controls.length
      } finally {
        await page.close()
      }
    }
    assert.equal(counts[1660], 0, 'at 1660px every control fits the column')
    assert.ok(counts[640] > 0, 'at 640px the column cannot hold five controls, so some must collapse')
  })

  test('the controls offered in the menu are the real ones, named and enabled', async () => {
    const page = await openCollapsePage(320)
    try {
      const { menu } = await measureCollapse(page)
      const thinking = menu.controls.find(c => c.kind === 'thinking')
      assert.ok(thinking, 'at 320px the thinking level has moved to the menu')
      assert.equal(thinking.tag, 'SELECT', 'as a real select')
      assert.equal(thinking.name, 'Thinking level', 'keeping its accessible name')
      const select = page.locator('[data-testid="header-settings-controls"] select[aria-label="Thinking level"]')
      assert.equal(await select.isEnabled(), true)
      assert.equal(await page.evaluate(() => !!document.querySelector('[role="menu"] [role="group"], [role="menu"] select'))
        , false, 'an ARIA menu holds only menuitems: the controls sit beside the list, not in it')
      assert.equal(await page.getByRole('group', { name: 'More header controls' }).count(), 1)
      // Playwright only completes this when the select is visible, enabled and
      // not covered; the fixture's handler is a no-op, so the controlled select
      // snaps back and its value is not the thing to assert.
      await select.selectOption('low', { timeout: 3000 })
      // Settings-only overflow focuses its first form control.
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Permission mode')
    } finally {
      await page.close()
    }
  })

  // #10195: the action group moves to a second row on phones. Which settings
  // fit inline depends on the font, so check the control a person can reach.
  async function assertReachable(control, label) {
    const box = await control.evaluate(root => {
      const el = root.querySelector('select') ?? root
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return {
        left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight,
        topmost: hit !== null && el.contains(hit), cut: el.scrollWidth > el.clientWidth + 1,
      }
    })
    if (process.env.HEADER_LAYOUT_VERBOSE) console.log(`# ${label}: ${JSON.stringify(box)}`)
    assert.ok(box.left >= -0.5 && box.right <= box.vw + 0.5 && box.top >= -0.5 && box.bottom <= box.vh + 0.5,
      `${label} leaves the viewport: ${JSON.stringify(box)}`)
    assert.ok(box.topmost, `${label} is covered at its centre`)
    assert.ok(!box.cut, `${label} is clipped`)
  }

  test('520px: the collapsed thinking level is named, enabled and usable (#10195)', async () => {
    const page = await openCollapsePage(520)
    try {
      await page.getByTestId('header-settings-trigger').click()
      const group = page.getByRole('group', { name: 'More header controls' })
      const thinking = group.getByRole('combobox', { name: 'Thinking level' })
      assert.equal(await page.locator('[role="menu"] select').count(), 0)
      assert.equal(await thinking.isEnabled(), true)
      assert.equal(await thinking.inputValue(), SELECTED_LEVEL)
      await assertReachable(thinking, 'Thinking level')
      await thinking.selectOption('low', { timeout: 3000 })
    } finally {
      await page.close()
    }
  })

  test('acp 390px: the read-only badge shows the full provider default (#10195)', async () => {
    const page = await openCollapsePage(390, ACP_QUERY)
    try {
      const inline = page.locator('.header-center > [data-kind="model-readonly"]')
      if (await inline.getAttribute('data-collapsed') === 'true') await page.getByTestId('header-settings-trigger').click()
      const badge = page.getByTestId('active-model-badge').filter({ visible: true })
      assert.equal(await badge.count(), 1)
      assert.equal(await badge.innerText(), 'Provider default')
      await assertReachable(badge, 'ACP model badge')
    } finally {
      await page.close()
    }
  })

  test('390x500: every setting is reachable inline or inside the bounded menu (#10195)', async () => {
    const page = await openCollapsePage(390, '', 500)
    try {
      const inline = page.locator('.header-center > [data-kind]:not([data-collapsed="true"])')
      const kinds = await inline.evaluateAll(els => els.map(el => el.dataset.kind))
      for (const [i, kind] of kinds.entries()) await assertReachable(inline.nth(i), kind)
      await page.getByTestId('header-settings-trigger').click()
      const popover = page.getByTestId('header-settings-popover')
      const pop = await popover.boundingBox()
      assert.ok(pop.x >= -0.5 && pop.x + pop.width <= 390.5 && pop.y >= -0.5 && pop.y + pop.height <= 500.5,
        `the settings menu fits the short window: ${JSON.stringify(pop)}`)
      const rows = popover.locator('[data-control]')
      const offered = await rows.evaluateAll(els => els.map(el => el.dataset.control))
      assert.ok(offered.length > 0, 'some settings must overflow')
      assert.deepEqual([...kinds, ...offered], KINDS)
      for (const [i, kind] of offered.entries()) {
        const row = rows.nth(i)
        await row.scrollIntoViewIfNeeded()
        const box = await row.boundingBox()
        assert.ok(box.y >= pop.y - 0.5 && box.y + box.height <= pop.y + pop.height + 0.5,
          `${kind} fits the visible part of the menu after scrolling`)
        await assertReachable(row.locator(`[data-kind="${kind}"]`), kind)
      }
    } finally {
      await page.close()
    }
  })

  // #9076: the permission-mode and thinking-level selectors carry a visible caption
  // (a real <label> for the select), so `Approve` reads as the selected mode and
  // not as a button. A captioned control has three states: captioned, bare (select
  // inline, caption out of the flow) and in the overflow menu. A caption never
  // costs a control its place: the caption sets "both", "permission only" and
  // "none" are tried in that order, and a set is accepted only if it collapses
  // nothing a caption-free row would not (the effective-thinking readout may go
  // first). Everything below reads the real AppHeader in Chromium.
  const SHAPES = [
    { name: 'typical, no CI chip', query: '&mode=approve&sandbox=none&ci=none' },
    { name: 'typical, CI chip', query: '&mode=approve&sandbox=none' },
    { name: 'codex, no CI chip', query: '&mode=approve&ci=none' },
    { name: 'codex, CI chip', query: '&mode=approve' },
  ]
  const MENU_CAPTIONS = { permission: 'Permission mode', thinking: 'Thinking level' }
  const SHED_ORDER = ['thinking', 'permission']

  // One frame, as a pace for the polling loops below (never as the wait itself).
  const rafs = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))

  // Every control of the row with the boxes the hook reads: the select cell (bare
  // width), the caption's own width and the root's gap.
  async function readHeader(page) {
    return page.evaluate(() => {
      const center = document.querySelector('.header-center')
      const c = center.getBoundingClientRect()
      return {
        column: { left: c.left, right: c.right, width: c.width },
        overflowWidth: document.querySelector('[data-header-settings-overflow]').getBoundingClientRect().width,
        gap: parseFloat(getComputedStyle(center).columnGap) || 0,
        controls: [...center.children].filter(el => el.dataset.kind).map(el => {
          const r = el.getBoundingClientRect()
          const cap = [...el.children].find(x => x.classList.contains('header-control-caption'))
          const cell = [...el.children].find(x => x.classList.contains('header-select-fit-cell'))
          const cs = cap ? getComputedStyle(cap) : null
          const shed = el.dataset.captionShed === 'true'
          return {
            kind: el.dataset.kind,
            left: r.left,
            right: r.right,
            collapsed: el.dataset.collapsed === 'true',
            shed,
            cut: el.scrollWidth > el.clientWidth + 1,
            hasCaption: !!cap,
            bare: cell ? cell.getBoundingClientRect().width : r.width,
            captionWidth: cap ? cap.getBoundingClientRect().width : 0,
            rootGap: parseFloat(getComputedStyle(el).columnGap) || 0,
            captionVisible: cap ? cs.display !== 'none' && cs.visibility === 'visible' : null,
            captionTied: cap ? cap.htmlFor === el.querySelector('select')?.id && cap.htmlFor !== '' : null,
          }
        }),
      }
    })
  }

  // The rule, computed from the measured widths alone (not from the code under test).
  function expectedState(h, available = h.column.width) {
    const full = c => (c.hasCaption ? c.bare + c.rootGap + c.captionWidth : c.bare)
    const collapsedWith = shed => {
      let used = 0
      let n = 0
      for (const c of h.controls) {
        const next = used + (n > 0 ? h.gap : 0) + (shed.has(c.kind) ? c.bare : full(c))
        if (next > available + 0.5) break
        used = next
        n += 1
      }
      return h.controls.slice(n).map(c => c.kind)
    }
    const owners = SHED_ORDER.filter(kind => h.controls.some(c => c.kind === kind && c.hasCaption))
    const bareCollapsed = new Set(collapsedWith(new Set(owners)))
    for (let i = 0; i <= owners.length; i++) {
      const shed = new Set(owners.slice(0, i))
      const collapsed = collapsedWith(shed)
      if (i < owners.length && !collapsed.every(k => bareCollapsed.has(k) || k === 'thinking-effective')) continue
      if (available === h.column.width && collapsed.length > 0) {
        return expectedState(h, Math.max(0, available - h.overflowWidth - h.gap))
      }
      return { collapsed, shed: owners.slice(0, i).filter(k => !collapsed.includes(k)) }
    }
    throw new Error('unreachable')
  }

  const summary = h => `menu=[${h.controls.filter(c => c.collapsed).map(c => c.kind)}] shed=[${h.controls.filter(c => c.shed).map(c => c.kind)}]`

  async function openShape(query, width = 1900) {
    const page = await openCollapsePage(width, query)
    return page
  }

  // One page per shape, shared by every case of that shape (a fresh load per case
  // was most of the file's time). Each case sets its own window width.
  const sharedPages = new Map()
  function sharedPage(key, query, init) {
    if (!sharedPages.has(key)) {
      sharedPages.set(key, (async () => {
        const page = await openShape(query)
        if (init) await init(page)
        return page
      })())
    }
    return sharedPages.get(key)
  }
  after(async () => {
    for (const pending of sharedPages.values()) await (await pending.catch(() => null))?.close().catch(() => {})
  })
  const memo = fn => {
    const cache = new Map()
    return key => {
      if (!cache.has(key)) cache.set(key, fn(key))
      return cache.get(key)
    }
  }

  // A wait is a bound on a condition: the header settles into the state the rule
  // names for the widths just measured, or the case fails with that state and the
  // rule's answer. No fixed sleep and no tick count.
  const SETTLE_LIMIT_MS = 4000
  async function settledRead(page, width) {
    await page.setViewportSize({ width, height: 800 })
    const started = Date.now()
    for (;;) {
      await rafs(page)
      const h = await readHeader(page)
      const want = expectedState(h)
      const got = { collapsed: h.controls.filter(c => c.collapsed).map(c => c.kind), shed: h.controls.filter(c => c.shed).map(c => c.kind) }
      got.shed.sort()
      want.shed.sort()
      if (JSON.stringify(got) === JSON.stringify(want)) return h
      if (Date.now() - started > SETTLE_LIMIT_MS) {
        assert.deepEqual(got, want, `${width}px: the header did not reach the state the rule names from its measured widths within ${SETTLE_LIMIT_MS} ms`)
      }
    }
  }
  // Resolves once the header's subtree has seen no attribute or child change for
  // `quiet` consecutive frames: nothing happens without a resize. Fails, not hangs,
  // if it keeps changing for SETTLE_LIMIT_MS.
  function quietFor(page, quiet = 4) {
    return page.evaluate(({ quiet, limit }) => new Promise((resolve, reject) => {
      const center = document.querySelector('.header-center')
      let still = 0
      let changed = false
      const observer = new MutationObserver(() => { changed = true })
      observer.observe(center, { attributes: true, childList: true, subtree: true })
      const started = performance.now()
      const frame = () => {
        if (performance.now() - started > limit) {
          observer.disconnect()
          reject(new Error(`the header kept changing for ${limit} ms with no resize`))
          return
        }
        if (changed) { changed = false; still = 0 } else still += 1
        if (still >= quiet) { observer.disconnect(); resolve() } else requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }), { quiet, limit: SETTLE_LIMIT_MS })
  }

  test('600 → 601 → 600px: open settings follows the trigger and the collapsed controls (#10195)', async () => {
    const page = await openCollapsePage(600)
    try {
      const trigger = page.getByTestId('header-settings-trigger')
      await trigger.click()
      const popover = page.getByTestId('header-settings-popover')
      const states = []
      for (const width of [600, 601, 600]) {
        await page.setViewportSize({ width, height: 800 })
        await quietFor(page)
        assert.equal(await trigger.getAttribute('aria-expanded'), 'true', `${width}px: settings stayed open`)
        const header = await readHeader(page)
        const collapsed = header.controls.filter(c => c.collapsed).map(c => c.kind)
        states.push(collapsed)
        assert.deepEqual(await popover.locator('[data-control]').evaluateAll(els => els.map(el => el.dataset.control)), collapsed)
        const button = await trigger.boundingBox()
        const menu = await popover.boundingBox()
        if (process.env.HEADER_LAYOUT_VERBOSE) console.log(`# ${width}px: ${JSON.stringify({ collapsed, button, menu })}`)
        assert.ok(button.width >= 44 && button.height >= 44, `${width}px: settings keeps its tap target`)
        assert.ok(Math.abs(menu.y - button.y - button.height - 6) < 1, `${width}px: settings follows the trigger`)
        const anchor = button.x + button.width / 2
        assert.ok(menu.x <= anchor && menu.x + menu.width >= anchor, `${width}px: settings opens under its trigger`)
        assert.ok(menu.x >= -0.5 && menu.x + menu.width <= width + 0.5 && menu.y + menu.height <= 800.5,
          `${width}px: settings left the viewport: ${JSON.stringify(menu)}`)
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px: no horizontal scroll`)
        await assertReachable(trigger, `${width}px settings trigger`)
      }
      assert.notDeepEqual(states[1], states[0], 'the breakpoint actually moves settings between the row and the menu')
      assert.deepEqual(states[2], states[0], 'returning to 600px restores the original control set')
    } finally {
      await page.close()
    }
  })

  // Everything one shape's cases need, measured once: the 20px sweep, a bisect to
  // every boundary, and the widest window at which each control is collapsed.
  const COLLAPSE_KINDS = ['model', 'permission', 'codex-sandbox', 'thinking']
  const SWEEP_STEP = 10
  // Where the search for a collapse point stops: 300px is a phone held narrow, below the 390px the layout
  // cases here use. The search ends as soon as the kind is out of the row, so a shape whose controls leave
  // above 700px (every one does here, with margin) never looks below it.
  const COLLAPSE_FLOOR = 300
  const sweepOf = memo(async index => {
    const shape = SHAPES[index]
    const page = await sharedPage(`shape${index}`, shape.query)
    const entries = new Map()
    const at = async width => {
      const h = await settledRead(page, width)
      entries.set(width, h)
      return h
    }
    for (let width = 1900; width >= 700; width -= SWEEP_STEP) await at(width)
    const boundaries = []
    for (let width = 1900 - SWEEP_STEP; width >= 700; width -= SWEEP_STEP) {
      const narrow = summary(entries.get(width))
      if (summary(entries.get(width + SWEEP_STEP)) === narrow) continue
      // Bisect to the widest width at the narrower state.
      let hi = width + SWEEP_STEP
      let lo = width
      while (hi - lo > 1) {
        const mid = Math.floor((hi + lo) / 2)
        if (summary(await at(mid)) === narrow) lo = mid
        else hi = mid
      }
      boundaries.push(lo)
    }
    return { page, entries, boundaries, collapsePoints: await collapsePointsOf(page, new Map(entries)) }
  })
  // The widest window at which `kind` is collapsed, to the pixel: the coarse sweep
  // brackets it and a bisect resolves it.
  async function collapsePointsOf(page, coarse) {
    const points = {}
    for (const kind of COLLAPSE_KINDS) {
      const isOut = async width => {
        const h = coarse.get(width) ?? await settledRead(page, width)
        coarse.set(width, h)
        return h.controls.some(c => c.kind === kind && c.collapsed)
      }
      let hi = 0
      for (let width = 1900; width >= COLLAPSE_FLOOR; width -= SWEEP_STEP) {
        if (await isOut(width)) { hi = width; break }
      }
      if (hi === 0) { points[kind] = 0; continue }
      let lo = hi
      let up = hi + SWEEP_STEP
      if (hi === 1900) { points[kind] = 1900; continue }
      // `up` is in, `lo` is out: find the widest width that is out.
      while (up - lo > 1) {
        const mid = Math.floor((up + lo) / 2)
        if (await isOut(mid)) lo = mid
        else up = mid
      }
      points[kind] = lo
    }
    return points
  }

  for (const [index, shape] of SHAPES.entries()) {
    test(`${shape.name}: from 1900px down to 700px every 10px step matches the caption rule, and nothing overlaps, clips or leaves the column`, async () => {
      const { entries } = await sweepOf(index)
      // The sweep holds exactly 1900px down to 700px in 10px steps (plus the bisection reads between them):
      // a read below 700px is a window the caption rule's ordering was never meant to cover.
      const widths = [...entries.keys()]
      const grid = widths.filter(w => w % SWEEP_STEP === 0)
      assert.ok(Math.max(...widths) === 1900 && Math.min(...widths) === 700 && grid.length === 121, `the sweep holds ${Math.min(...widths)}px to ${Math.max(...widths)}px with ${grid.length} grid widths, not 700px to 1900px with 121`)
      const seen = new Set()
      for (const width of [...entries.keys()].sort((a, b) => b - a)) {
        const h = entries.get(width)
        seen.add(summary(h))
        // A select inline without its caption only when showing it would have moved a control.
        for (const c of h.controls.filter(c => c.hasCaption && !c.collapsed)) {
          assert.equal(c.captionVisible, !c.shed, `${width}px: ${c.kind} caption visibility follows its shed flag`)
          assert.equal(c.captionTied, true, `${width}px: ${c.kind} caption stays the label of its select`)
        }
        const inline = h.controls.filter(c => !c.collapsed)
        for (const c of inline) {
          assert.ok(c.left >= h.column.left - 0.5 && c.right <= h.column.right + 0.5, `${width}px: ${c.kind} ${c.left.toFixed(1)}..${c.right.toFixed(1)} is past the column ${h.column.left.toFixed(1)}..${h.column.right.toFixed(1)}`)
          assert.ok(!c.cut, `${width}px: ${c.kind} is clipped`)
        }
        for (let i = 1; i < inline.length; i++) {
          assert.ok(inline[i - 1].right <= inline[i].left + 0.5, `${width}px: ${inline[i - 1].kind} overlaps ${inline[i].kind}`)
        }
      }
      assert.ok(seen.size >= 6, `the sweep crosses every band, not one state (${seen.size} distinct states)`)
    })
  }

  for (const [index, shape] of SHAPES.entries()) {
    test(`${shape.name}: at every change of state, 2px either side, the state is stable without a resize and does not depend on the way there`, async () => {
      const { page, boundaries } = await sweepOf(index)
      assert.ok(boundaries.length >= 6, `the sweep found the boundaries (${boundaries.length})`)
      // `lo` is the widest width at the narrower state and `lo + 1` the narrowest at the wider one.
      for (const boundary of boundaries) {
        for (const width of [boundary - 2, boundary, boundary + 1, boundary + 3]) {
          const first = summary(await settledRead(page, width))
          await quietFor(page)
          assert.equal(summary(await readHeader(page)), first, `${width}px (boundary ${boundary}): the state changed with no resize`)
        }
        // The same width reached from the other side.
        for (const width of [boundary, boundary + 1]) {
          await page.setViewportSize({ width: width - 40, height: 800 })
          const fromNarrow = summary(await settledRead(page, width))
          await page.setViewportSize({ width: width + 40, height: 800 })
          const fromWide = summary(await settledRead(page, width))
          assert.equal(fromNarrow, fromWide, `${width}px: the state depends on the direction of the resize`)
        }
        // And from a fresh load.
        const fresh = await sharedPage(`fresh${index}`, shape.query)
        await fresh.setViewportSize({ width: boundary, height: 800 })
        await fresh.reload()
        await fresh.locator('.header-center [data-kind]').first().waitFor({ state: 'attached' })
        await fresh.waitForFunction(() => document.fonts.status === 'loaded')
        const loaded = summary(await settledRead(fresh, boundary))
        const resized = summary(await settledRead(page, boundary))
        assert.equal(loaded, resized, `${boundary}px: a fresh load differs from a resize`)
      }
    })
  }

  // The three caption states of a typical session without the CI chip, with both
  // selects inline. Their widths are not literals: they come from this shape's
  // measured sweep, so they hold with whatever fonts the engine has (a pixel width
  // measured on one platform is a different state on another). Each state's widest
  // contiguous run (10px grid) is found, the page is resized to the middle of it
  // and what the page shows there is read from the DOM.
  const STATES = {
    both: { label: 'both captions shown', shed: [] },
    permissionOnly: { label: 'the permission caption only', shed: ['thinking'] },
    none: { label: 'no captions, both selects still inline', shed: ['permission', 'thinking'] },
  }
  const stateOf = h => {
    const inline = h.controls.filter(c => !c.collapsed).map(c => c.kind)
    if (!inline.includes('permission') || !inline.includes('thinking')) return null
    const shed = expectedState(h).shed.sort().join()
    return Object.entries(STATES).find(([, s]) => [...s.shed].sort().join() === shed)?.[0] ?? null
  }
  const bandsOf = memo(async () => {
    const { entries } = await sweepOf(0)
    // Runs of consecutive 10px grid widths with the same state, widest first.
    const grid = [...entries.keys()].filter(w => w % SWEEP_STEP === 0).sort((a, b) => b - a)
    const runs = []
    for (const width of grid) {
      const state = stateOf(entries.get(width))
      const last = runs[runs.length - 1]
      if (last && last.state === state && last.widths[last.widths.length - 1] - SWEEP_STEP === width) last.widths.push(width)
      else runs.push({ state, widths: [width] })
    }
    // The first run of each state, widest window first. Runs where a select has left the row
    // (state null) are skipped: they are no state of this table, and that includes the permission
    // caption's later short returns once the thinking select is in the menu. Among the rest the
    // states must come in the order both, permission only, none; one that shows up above an earlier
    // one is an out-of-order band, named here and asserted by each state's case.
    const keys = Object.keys(STATES)
    const found = {}
    for (const key of keys) found[key] = runs.find(r => r.state === key)
    let orderViolation = null
    let rank = -1
    for (const run of runs) {
      if (run.state === null) continue
      const at = keys.indexOf(run.state)
      if (at < rank && !orderViolation) {
        orderViolation = `"${STATES[run.state].label}" appears at ${run.widths[0]}px, below a window showing "${STATES[keys[rank]].label}": the states must narrow from both captions, to the permission caption only, to none`
      }
      rank = Math.max(rank, at)
    }
    return { found, runs, orderViolation }
  })
  const middleOf = run => run.widths[Math.floor(run.widths.length / 2)]

  for (const [key, state] of Object.entries(STATES)) {
    test(`typical session without the CI chip: ${state.label}, in the middle of its first run in the sweep, widest window first`, async () => {
      const { found, orderViolation } = await bandsOf()
      const run = found[key]
      assert.ok(run, `the sweep never shows the state "${state.label}" with both selects inline (a rule under which it never occurs fails here)`)
      assert.ok(orderViolation === null, `caption states out of order: ${orderViolation}`)
      const page = await sharedPage('shape0', SHAPES[0].query)
      const h = await settledRead(page, middleOf(run))
      const inline = h.controls.filter(c => !c.collapsed).map(c => c.kind)
      assert.ok(inline.includes('permission') && inline.includes('thinking'), `both selects are inline (${summary(h)})`)
      assert.deepEqual(h.controls.filter(c => c.shed).map(c => c.kind).sort(), [...state.shed].sort(), summary(h))
      for (const kind of ['permission', 'thinking']) {
        const c = h.controls.find(x => x.kind === kind)
        assert.equal(c.captionVisible, !state.shed.includes(kind), `${kind} caption is ${state.shed.includes(kind) ? 'not shown' : 'visible'}`)
      }
    })
  }

  // The first consequence of the rule: a caption never moves a control into the
  // menu earlier than a caption-free row would. The same search runs on a page
  // where every caption is forced out of the layout (display: none leaves the hook
  // only the bare widths), and the widest window at which each control is
  // collapsed must agree to the pixel.
  for (const [index, shape] of SHAPES.entries()) {
    test(`${shape.name}: the windows at which model, permission, sandbox and thinking move into the menu are the same with and without captions`, async () => {
      const { collapsePoints } = await sweepOf(index)
      const without = await sharedPage(`off${index}`, shape.query, page => page.addStyleTag({ content: '.header-control-caption { display: none !important }' }))
      const bare = await collapsePointsOf(without, new Map())
      assert.deepEqual(collapsePoints, bare, 'captions moved a control into the menu earlier than a caption-free row does')
      // Every select (and the sandbox badge) of the shape leaves the row somewhere above the floor on any
      // engine; "not found" reads 0, which must not pass as "equal".
      const mustLeave = ['permission', 'thinking', ...(shape.query.includes('sandbox=none') ? [] : ['codex-sandbox'])]
      for (const kind of mustLeave) {
        assert.ok(collapsePoints[kind] > 0, `${kind} never leaves the row with captions between 1900px and ${COLLAPSE_FLOOR}px`)
        assert.ok(bare[kind] > 0, `${kind} never leaves the row without captions between 1900px and ${COLLAPSE_FLOOR}px`)
      }
    })
  }

  // #9713: the same session with the default configuration's permission list, whose "Auto (disabled
  // on this server)" entry is far wider than any label the select can show. The select's width, and so
  // every state of the row (which caption is shed, which control is in the menu), must be what it is
  // without that entry, at every window width of the sweep and at every collapse point. Chromium agrees
  // already; in WebKit (local run: HEADER_LAYOUT_ENGINE=webkit node packages/dashboard/scripts/header-layout.test.mjs,
  // CI runs Chromium only) the permission select lost its caption and moved into the menu about 90px early.
  test('typical session with the CI chip: a long disabled permission entry changes no window width at which a caption is shed or a control moves into the menu', async () => {
    const plain = await sweepOf(1)
    const page = await sharedPage('gateOff1', `${SHAPES[1].query}&gateOff=1`)
    const differing = []
    for (let width = 1900; width >= 700; width -= SWEEP_STEP) {
      const h = await settledRead(page, width)
      const want = summary(plain.entries.get(width))
      if (summary(h) !== want) differing.push(`${width}px: ${summary(h)} (without the entry: ${want})`)
    }
    assert.deepEqual(differing, [], 'a disabled entry moved a caption or a control')
    assert.deepEqual(await collapsePointsOf(page, new Map()), plain.collapsePoints, 'a disabled entry moved a collapse point')
  })

  test('a click on a caption focuses its select', async () => {
    const { found } = await bandsOf()
    assert.ok(found.both, 'the sweep shows both captions with both selects inline')
    const page = await sharedPage('shape0', SHAPES[0].query)
    await settledRead(page, middleOf(found.both))
    for (const kind of ['permission', 'thinking']) {
      await page.locator(`.header-select-fit[data-kind="${kind}"] label`).click()
      assert.equal(await page.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.dataset.kind}`), `SELECT:${kind}`, `${kind}: clicking its caption puts focus in its select`)
      await page.evaluate(() => document.activeElement?.blur())
    }
  })

  test('in a window too narrow for both selects, the pair moves into the overflow menu together, caption included', async () => {
    // The first width, stepping down from the narrowest swept one, at which both selects are in the menu.
    const probe = await sharedPage('shape0', SHAPES[0].query)
    let width = 700
    for (; width >= 300; width -= SWEEP_STEP) {
      const h = await settledRead(probe, width)
      if (['permission', 'thinking'].every(kind => h.controls.find(c => c.kind === kind).collapsed)) break
    }
    assert.ok(width >= 300, 'both selects are in the menu somewhere between 700px and 300px')
    const page = await openShape(SHAPES[0].query, width)
    try {
      await openHeaderSettings(page)
      const viewport = await page.evaluate(() => innerWidth)
      for (const kind of ['permission', 'thinking']) {
        const row = page.locator(`[data-testid="header-settings-controls"] [data-control="${kind}"]`)
        assert.equal(await row.count(), 1, `${kind} is offered by the menu`)
        const caption = row.locator('label')
        const select = row.locator('select')
        assert.equal(await caption.isVisible(), true, `${kind} caption is visible in the menu`)
        assert.equal((await caption.textContent()), MENU_CAPTIONS[kind])
        const c = await caption.boundingBox()
        const sel = await select.boundingBox()
        assert.ok(c.y + c.height <= sel.y + 0.5 || c.x + c.width <= sel.x + 0.5, `${kind}: the caption does not overlap its select`)
        assert.ok(c.x >= 0 && c.x + c.width <= viewport && sel.x >= 0 && sel.x + sel.width <= viewport, `${kind}: both are on screen`)
        await caption.click()
        assert.equal(await page.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.dataset.kind}`), `SELECT:${kind}`, `${kind}: clicking its menu caption focuses its select`)
      }
      // The row keeps one live copy: the inline wrapper of each is hidden and inert, caption with it.
      const hiddenInline = await page.evaluate(() => ['permission', 'thinking'].map(kind => {
        const root = document.querySelector(`.header-center .header-select-fit[data-kind="${kind}"]`)
        return root.dataset.collapsed === 'true' && root.inert && getComputedStyle(root.querySelector('label')).visibility === 'hidden'
      }))
      assert.deepEqual(hiddenInline, [true, true])
    } finally {
      await page.close()
    }
  })

  for (const { query, label } of [{ query: '', label: '' }, { query: ACP_QUERY, label: 'acp ' }]) {
    for (const width of REACH_WIDTHS) {
      test(`${label}${width}px: the dev-preview link, CI chip, bell and More actions are on screen and the page does not scroll sideways`, async () => {
        const page = await openCollapsePage(width, query)
        try {
          const boxes = await page.evaluate(() => {
            const box = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width } }
            return {
              vw: innerWidth,
              scrollWidth: document.documentElement.scrollWidth,
              preview: box('.dev-preview-request > summary'),
              ci: box('[data-testid="session-ci-chip"]'),
              bell: box('[data-testid="notifications-widget-trigger"]'),
              more: box('[data-testid="header-overflow-trigger"]'),
            }
          })
          for (const name of ['preview', 'ci', 'bell', 'more']) {
            const b = boxes[name]
            assert.ok(b.left >= -0.5 && b.right <= boxes.vw + 0.5, `${name} is at ${b.left.toFixed(1)}..${b.right.toFixed(1)} on a ${boxes.vw}px screen`)
          }
          assert.ok(boxes.scrollWidth <= boxes.vw, `the header makes the page ${boxes.scrollWidth}px wide on a ${boxes.vw}px screen`)
          // Reachable, not merely inside the viewport: the trigger really takes a click.
          await page.getByTestId('header-overflow-trigger').click()
          assert.equal(await page.getByTestId('header-overflow-menu').isVisible(), true)
          const menu = await page.getByTestId('header-overflow-popover').boundingBox()
          assert.ok(menu.x >= -0.5 && menu.x + menu.width <= boxes.vw + 0.5, `the open menu spans ${menu.x.toFixed(1)}..${(menu.x + menu.width).toFixed(1)} of ${boxes.vw}`)
        } finally {
          await page.close()
        }
      })
    }
  }

  test('acp 320px with a version badge: the read-only model badge is offered from the menu, whole and readable', async () => {
    const page = await openCollapsePage(320, ACP_QUERY + '&clientVersion=0.11.9')
    try {
      const { inline, menu } = await measureCollapse(page)
      assert.equal(inline.controls.find(c => c.kind === 'model-readonly')?.collapsed, true, 'it does not fit beside the version badge at 320px')
      const badge = menu.controls.find(c => c.kind === 'model-readonly')
      assert.ok(badge, 'and so it must be in the menu')
      const text = await page.locator('[data-testid="header-settings-controls"] [data-control="model-readonly"]').innerText()
      assert.ok(text.includes('Provider default'), `the menu shows the badge's text (${text})`)
    } finally {
      await page.close()
    }
  })

  test('a short window: the menu is bounded and every control in it can be scrolled into view', async () => {
    const page = await openCollapsePage(320, '', 320)
    try {
      await openHeaderSettings(page)
      const popover = page.getByTestId('header-settings-popover')
      const m = await popover.evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY, bottom: el.getBoundingClientRect().bottom, vh: innerHeight }))
      assert.ok(m.bottom <= m.vh + 0.5, `the menu ends at ${m.bottom.toFixed(1)} in a ${m.vh}px window`)
      assert.ok(m.scrollHeight > m.clientHeight, 'the fixture really has more menu than the window can show (the test is not vacuous)')
      assert.equal(m.overflowY, 'auto', 'and the menu scrolls')
      const kinds = await page.locator('[data-testid="header-settings-controls"] [data-control]').evaluateAll(els => els.map(el => el.dataset.control))
      assert.deepEqual(kinds, KINDS, 'all five controls are in the menu at 320px')
      for (const kind of kinds) {
        const row = page.locator(`[data-testid="header-settings-controls"] [data-control="${kind}"]`)
        await row.scrollIntoViewIfNeeded()
        const box = await row.boundingBox()
        const pop = await popover.boundingBox()
        assert.ok(box.y >= pop.y - 0.5 && box.y + box.height <= pop.y + pop.height + 0.5, `${kind} is inside the visible part of the menu after scrolling (${box.y.toFixed(1)}..${(box.y + box.height).toFixed(1)} vs ${pop.y.toFixed(1)}..${(pop.y + pop.height).toFixed(1)})`)
      }
    } finally {
      await page.close()
    }
  })

  // #8222: the permission select in the menu carries a visible note saying why Auto and Plan cannot be
  // picked. The text wraps inside the menu: it is whole, it is inside the popover, it makes the menu no
  // wider than its own box, and the select is described by it. The default configuration's roster
  // (`gateOff=1`) is the one that has both reasons.
  for (const width of [390, 320]) {
    test(`${width}px with Auto gated and Plan unsupported: the permission note in the menu stays inside the menu, whole and tied to its select`, async () => {
      const page = await openCollapsePage(width, '&gateOff=1&clientVersion=0.11.9')
      try {
        await openHeaderSettings(page)
        const row = page.locator('[data-testid="header-settings-controls"] [data-control="permission"]')
        assert.equal(await row.count(), 1, 'the permission select is offered by the menu at this width (the case is not vacuous)')
        await row.scrollIntoViewIfNeeded()
        const m = await page.evaluate(() => {
          const popover = document.querySelector('[data-testid="header-settings-popover"]')
          const group = document.querySelector('[data-testid="header-settings-controls"]')
          const note = group.querySelector('[data-testid="permission-mode-note"]')
          const select = group.querySelector('select[data-kind="permission"]')
          const p = popover.getBoundingClientRect()
          const n = note.getBoundingClientRect()
          const s = select.getBoundingClientRect()
          return {
            text: note.textContent,
            describedBy: select.getAttribute('aria-describedby') === note.id,
            noteLeft: n.left, noteRight: n.right, noteTop: n.top, noteBottom: n.bottom,
            popLeft: p.left, popRight: p.right, popTop: p.top, popBottom: p.bottom,
            selectBottom: s.bottom,
            noteOverflowsX: note.scrollWidth > note.clientWidth + 1,
            groupOverflowsX: group.scrollWidth > group.clientWidth + 1,
            popoverOverflowsX: popover.scrollWidth > popover.clientWidth + 1,
            vw: innerWidth,
          }
        })
        assert.ok(m.text.includes('allowAutoPermissionMode') && m.text.includes('not available for Codex'), `the note says both reasons (${m.text})`)
        assert.equal(m.describedBy, true, 'the select is described by the note')
        assert.ok(m.noteTop >= m.selectBottom - 0.5, 'the note sits under the select')
        assert.ok(m.noteLeft >= m.popLeft - 0.5 && m.noteRight <= m.popRight + 0.5, `the note spans ${m.noteLeft.toFixed(1)}..${m.noteRight.toFixed(1)} inside the menu ${m.popLeft.toFixed(1)}..${m.popRight.toFixed(1)}`)
        assert.ok(m.noteTop >= m.popTop - 0.5 && m.noteBottom <= m.popBottom + 0.5, 'the note is inside the visible part of the menu once scrolled to')
        assert.ok(m.noteLeft >= -0.5 && m.noteRight <= m.vw + 0.5, 'the note is on screen')
        assert.equal(m.noteOverflowsX, false, 'the note wraps instead of overflowing its own box')
        assert.equal(m.groupOverflowsX || m.popoverOverflowsX, false, 'the menu does not scroll sideways')
      } finally {
        await page.close()
      }
    })
  }

  // #8222: a session can be on a mode its provider cannot honour (the daemon accepts every mode on every
  // provider, and the header keeps a selected mode listed), and the selected option's label is the longest
  // one the select ever shows: "Plan (not available for Claude Code (TUI))". At every width the select
  // shows that label whole wherever it is (in the row, or in the menu once it no longer fits), the
  // right-hand group stays on the page and the page does not scroll sideways. Every bound is a measurement
  // of the page (a clone holding only the selected option, in the same stylesheet), not a constant; the
  // widths only have to take in both places the select can be, which the case checks.
  test('Plan selected on a provider with no plan mode: the select shows its whole label in the row or in the menu, and the header stays on the page', async () => {
    const query = '&gateOff=1&mode=plan&provider=claude-tui'
    const places = new Set()
    const measured = []
    for (const width of [1900, 1660, 1200, 900, 640, 390, 320]) {
      const page = await openCollapsePage(width, query)
      try {
        const root = await page.evaluate(() => {
          const r = document.querySelector('.header-center .header-select-fit[data-kind="permission"]')
          return { collapsed: r.dataset.collapsed === 'true' }
        })
        const where = root.collapsed ? 'menu' : 'row'
        places.add(where)
        if (root.collapsed) await openHeaderSettings(page)
        const m = await page.evaluate(({ inMenu }) => {
          const scope = inMenu ? document.querySelector('[data-testid="header-settings-controls"]') : document.querySelector('.header-center')
          const select = scope.querySelector('select[data-kind="permission"]')
          const clone = select.cloneNode(false)
          const only = document.createElement('option')
          only.textContent = select.selectedOptions[0].textContent
          clone.appendChild(only)
          clone.style.cssText = 'width:auto;min-width:0;max-width:none;flex:none;position:absolute;visibility:hidden'
          select.parentElement.appendChild(clone)
          const needed = clone.getBoundingClientRect().width
          clone.remove()
          const box = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right } }
          const s = select.getBoundingClientRect()
          // In the menu the room the page gives the select is the cap its sizer is held to (the viewport less
          // the menu's own padding, border and air): read from the page, as the browser resolved it.
          const sizer = scope.querySelector('.header-overflow-control-sizer')
          const room = sizer ? parseFloat(getComputedStyle(sizer).maxWidth) : Infinity
          const p = inMenu ? document.querySelector('[data-testid="header-settings-popover"]').getBoundingClientRect() : null
          return {
            selected: select.selectedOptions[0].textContent,
            width: s.width, left: s.left, right: s.right, needed, room,
            popLeft: p?.left ?? 0, popRight: p?.right ?? 0,
            vw: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            ci: box('[data-testid="session-ci-chip"]'),
            bell: box('[data-testid="notifications-widget-trigger"]'),
            more: box('[data-testid="header-overflow-trigger"]'),
          }
        }, { inMenu: root.collapsed })
        const at = `${width}px (${where})`
        assert.equal(m.selected, 'Plan (not available for Claude Code (TUI))', `${at}: the select shows the selected unsupported mode by its option's label`)
        // As wide as its label needs, or, where the window cannot give that much, as wide as the page allows
        // (a label longer than the room is cut there by design).
        if (root.collapsed) {
          // The cap is read from the rule under test, so pin it against the viewport (no fonts involved): a cap
          // much smaller than the window less the menu's padding, border and air would cut a label the window
          // can show.
          assert.ok(Number.isFinite(m.room), `${at}: the menu sizer has no usable max-width (computed ${m.room}): the select's room cannot be read`)
          assert.ok(m.room >= m.vw - 56 - 0.5, `${at}: the menu sizer is capped at ${m.room}px, under the ${m.vw - 56}px (viewport less 56px) the menu can give a label`)
        }
        const wanted = Math.min(m.needed, m.room)
        measured.push(`${at}: select ${m.width.toFixed(1)}px, label needs ${m.needed.toFixed(1)}px, room ${m.room}, menu ${m.popLeft.toFixed(1)}..${m.popRight.toFixed(1)}`)
        assert.ok(m.width + 0.5 >= wanted, `${at}: the select is ${m.width.toFixed(1)}px but its selected label needs ${m.needed.toFixed(1)}px and the page gives it ${m.room}`)
        if (root.collapsed) assert.ok(m.popLeft >= -0.5 && m.popRight <= m.vw + 0.5, `${at}: the menu spans ${m.popLeft.toFixed(1)}..${m.popRight.toFixed(1)} of ${m.vw}`)
        assert.ok(m.left >= -0.5 && m.right <= m.vw + 0.5, `${at}: the select is on screen (${m.left.toFixed(1)}..${m.right.toFixed(1)} of ${m.vw})`)
        for (const name of ['ci', 'bell', 'more']) {
          assert.ok(m[name].left >= -0.5 && m[name].right <= m.vw + 0.5, `${at}: ${name} is on screen (${m[name].left.toFixed(1)}..${m[name].right.toFixed(1)} of ${m.vw})`)
        }
        assert.ok(m.scrollWidth <= m.vw, `${at}: the header makes the page ${m.scrollWidth}px wide on a ${m.vw}px screen`)
      } finally {
        await page.close()
      }
    }
    if (process.env.HEADER_LAYOUT_VERBOSE) console.log(measured.join('\n'))
    assert.ok(places.has('row') && places.has('menu'), `the widths took in both places the select can be (saw ${[...places]})`)
  })

  // #9420: the menu is bounded by the room under the trigger, measured, with no floor of its own.
  // 320 is the case the issue names; 280 is short enough that the old 120px floor put the bottom
  // of the menu past the window edge (315 in a 280px window).
  for (const height of [320, 280]) {
    test(`390x${height}: the open menu ends inside the window`, async () => {
      const page = await openCollapsePage(390, '&clientVersion=0.11.9', height)
      try {
        await openHeaderSettings(page)
        const m = await page.getByTestId('header-settings-popover').evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, vh: innerHeight, scrolls: el.scrollHeight > el.clientHeight }))
        assert.ok(m.bottom <= m.vh + 0.5, `the menu ends at ${m.bottom.toFixed(1)} in a ${m.vh}px window`)
        assert.equal(m.scrolls, true, 'and it scrolls inside that bound (the case is not vacuous)')
      } finally {
        await page.close()
      }
    })
  }

  test('the menu is re-fitted when its trigger moves with no window resize', async () => {
    const page = await openCollapsePage(640, '', 340)
    try {
      await openHeaderSettings(page)
      const popover = page.getByTestId('header-settings-popover')
      const before = await popover.evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, scrolls: el.scrollHeight > el.clientHeight }))
      assert.equal(before.scrolls, true, 'the menu fills the room it was given (the case is not vacuous)')
      // Push the trigger down the way a longer CI chip does when the right group takes another row:
      // the header row grows and the trigger sits lower. The window did not resize.
      await page.addStyleTag({ content: '.header-right { padding-top: 60px; }' })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const after = await popover.evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, vh: innerHeight, trigger: document.querySelector('[data-testid="header-settings-trigger"]').getBoundingClientRect().bottom }))
      assert.ok(after.trigger > 0 && Math.abs(after.top - (after.trigger + 6)) < 1, `the trigger moved and the menu followed it (trigger bottom ${after.trigger.toFixed(1)}, menu top ${after.top.toFixed(1)})`)
      assert.ok(after.bottom <= after.vh + 0.5, `the menu ends at ${after.bottom.toFixed(1)} in a ${after.vh}px window after the trigger moved (it ended at ${before.bottom.toFixed(1)} before)`)
    } finally {
      await page.close()
    }
  })

  // #9420: pinned at 640 as well as 390. The CI chip cannot force the row wider on its own (its reason wraps
  // anywhere and the chip shrinks by design), so a "CI unavailable" chip with a wordy reason is paired with
  // the other width the left zone really takes: the "app v0.11.9" badge of a server and a dashboard that
  // differ (#8268). Without `flex-wrap: wrap` the group stays on one row and crushes the chip.
  test('640px: a wide CI chip with a version badge: the right-hand group wraps rather than crushing the chip', async () => {
    const reason = Array.from({ length: 10 }, () => 'word').join('+')
    const page = await openCollapsePage(640, `&clientVersion=0.11.9&ciReason=${reason}`)
    try {
      const m = await page.evaluate(() => {
        const group = document.querySelector('.header-right')
        const kids = [...group.children].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, width: r.width } })
        const chip = document.querySelector('[data-testid="session-ci-chip"]').getBoundingClientRect()
        return { vw: innerWidth, scrollWidth: document.documentElement.scrollWidth, rows: new Set(kids.map(k => Math.round(k.top / 4))).size, chipWidth: chip.width, offscreen: kids.filter(k => k.left < -0.5 || k.right > innerWidth + 0.5).length }
      })
      assert.ok(m.rows >= 2, `the group is on ${m.rows} row(s) (a state that needs a wrap must wrap)`)
      assert.ok(m.chipWidth >= 200, `the CI chip is ${m.chipWidth.toFixed(1)}px wide (crushed to share a row)`)
      assert.equal(m.offscreen, 0, 'every control of the group is on screen')
      assert.ok(m.scrollWidth <= m.vw, `the page is ${m.scrollWidth}px wide on a ${m.vw}px screen`)
    } finally {
      await page.close()
    }
  })

  test('390px: the model button in the menu closes the menu and opens the picker with focus inside it', async () => {
    const page = await openCollapsePage(390)
    try {
      await openHeaderSettings(page)
      await page.locator('[data-testid="header-settings-controls"] [data-testid="chat-settings-trigger"]').click()
      await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 3000 })
      assert.equal(await page.getByTestId('header-settings-popover').count(), 0, 'the menu closed')
      // The menu's focus restore runs as it closes; opening the dialog in the same tick would let it
      // pull focus back to the trigger, out of the dialog.
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)))
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true, 'focus is inside the dialog')
    } finally {
      await page.close()
    }
  })

  // #9707 / #9708: the REAL app (shell, reconnect banner, header, chat pane, composer) on the real store
  // with a turn running, in each connection phase the banner appears in, at a desktop width and at the
  // narrowest window the dashboard supports (320x568). Every banner button must be at least 44x44 and
  // reachable, the banner must leave the header under it, and the whole composer (textarea, Stop, and the
  // lines under it) must be inside the window and on top: at 1280x800 with nothing on the page scrolling
  // (the message area gives up the height), at 320x568 with the page scrolled to its end (#9739, #9745).
  // The second run of each case adds 0.6px of letter spacing, standing in for a font that sets
  // the same text wider (CI's Linux fonts). Nothing depends on a text width.
  const FLOOR = 44
  const APP_STATES = [
    // [name, query, banner buttons]
    ['reconnecting', 'phase=reconnecting', 1],
    ['server restarting', 'phase=server_restarting', 1],
    ['server down', 'phase=server_down', 1],
    ['disconnected', 'phase=disconnected', 1],
    ['server down in the desktop app', 'phase=server_down&tauri=1', 2],
  ]
  const APP_WINDOWS = [['desktop', 1280, 800], ['narrow', 320, 568]]

  async function measureApp(page) {
    return page.evaluate(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } }
      const banner = document.querySelector('[data-testid="reconnect-banner"]')
      const bar = document.querySelector('[data-testid="input-bar"]')
      const pieces = {}
      for (const [name, sel] of [
        ['textarea', '[data-testid="input-bar"] textarea'],
        ['stop', '[data-testid="interrupt-button"]'],
        ['connection line', '[data-testid="input-bar-send-status"]'],
        ['stop line', '[data-testid="input-bar-stop-status"]'],
      ]) {
        const el = document.querySelector(sel)
        if (el) {
          // `topmost`: the element at the piece's own centre is the piece (or inside it), so a
          // rectangle inside the window is also visible, not covered or clipped by a neighbour (#9739).
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          pieces[name] = { ...box(el), topmost: hit !== null && el.contains(hit) }
        }
      }
      // Anything between the composer and the page that scrolls.
      const scrolling = []
      for (let el = bar; el && el !== document.documentElement; el = el.parentElement) {
        const oy = getComputedStyle(el).overflowY
        if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1 && el.scrollTop !== undefined) {
          scrolling.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}.${[...el.classList].join('.')} scrolls ${el.scrollHeight}>${el.clientHeight}`)
        }
      }
      const header = document.querySelector('header#header')
      const main = document.querySelector('.main-wrapper')
      return {
        vw: innerWidth,
        vh: innerHeight,
        pageH: document.documentElement.scrollHeight,
        pageW: document.documentElement.scrollWidth,
        bodyScrolls: document.body.scrollHeight > innerHeight + 1,
        banner: banner ? box(banner) : null,
        header: header ? box(header) : null,
        main: main ? box(main) : null,
        bar: bar ? box(bar) : null,
        pieces,
        scrolling,
        buttons: banner ? [...banner.querySelectorAll('button')].map(el => {
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return { label: el.textContent.trim(), ...box(el), topmost: hit !== null && el.contains(hit), overflowX: el.scrollWidth - el.clientWidth }
        }) : [],
      }
    })
  }

  function isDevServerOwnSocket(raw) {
    const u = new URL(raw)
    const ports = new Set([new URL(appShellUrl).port, '0', '5173'])
    return u.hostname === new URL(appShellUrl).hostname && ports.has(u.port) && u.pathname === '/' && /^\?token=[A-Za-z0-9_-]+$/.test(u.search)
  }

  async function openApp(width, height, query, spaced) {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', e => { errors.push(String(e)) })
    // Nothing leaves the fixture's origin, and no socket opens.
    const blocked = []
    await context.route(/.*/, (route) => {
      if (new URL(route.request().url()).origin === new URL(appShellUrl).origin) return route.continue()
      blocked.push(route.request().url())
      return route.abort('blockedbyclient')
    })
    // Every socket is refused. The only one ignored is the dev server's own client socket (hmr is off, and
    // vite's client still tries its fallback): this host, the root path and nothing but `?token=<id>`, on the
    // dev server's port, the port this file configures for it ('0') or vite's default ('5173'). Any other socket, whatever it carries, is a failure.
    await context.routeWebSocket(/.*/, (ws) => { if (!isDevServerOwnSocket(ws.url())) blocked.push(`websocket ${ws.url()}`); return ws.close() })
    await page.goto(`${appShellUrl}?${query}`)
    if (spaced) await page.addStyleTag({ content: ':root { letter-spacing: 0.6px; }' })
    await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.fonts.status === 'loaded')
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return { context, page, errors, blocked }
  }

  // The whole composer (every line and button) is inside the window and is what is on top at each piece's own
  // centre. At 1280x800 it is there as the page lays out; in a short phone-width window (320x568, #9745) the
  // page is taller than the window and scrolls (the view keeps its own floor), so the same check is made with
  // the page scrolled to its end, the way a person reaches the composer. Nothing else may scroll.
  function composerProblems(m, name, scrollingPage) {
    const bad = []
    const inside = (b) => b.top >= -0.5 && b.bottom <= m.vh + 0.5 && b.left >= -0.5 && b.right <= m.vw + 0.5
    for (const [piece, b] of Object.entries(m.pieces)) {
      // A line kept out of sight (the connection line, while Stop's own line says the same, #9739) has no box.
      if (b.width === 0 && b.height === 0) continue
      if (!inside(b)) bad.push(`${name}: the ${piece} is at ${b.top.toFixed(0)}-${b.bottom.toFixed(0)} in a ${m.vh}px window`)
      else if (!b.topmost) bad.push(`${name}: the ${piece} is covered at its centre`)
    }
    if (!m.bar || !inside(m.bar)) bad.push(`${name}: the composer is outside the window`)
    if (m.scrolling.length > 0) bad.push(`${name}: scrolls: ${m.scrolling.join('; ')}`)
    if (m.pageW > m.vw + 0.5) bad.push(`${name}: the page is ${m.pageW} wide in a ${m.vw}px window`)
    if (!scrollingPage && (m.pageH > m.vh + 0.5 || m.bodyScrolls)) bad.push(`${name}: the page is ${m.pageW}x${m.pageH} in ${m.vw}x${m.vh}`)
    return bad
  }

  // A short window's page scrolls; the document is the only thing scrolled (its columns are overflow:hidden).
  async function scrollPageToEnd(page) {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  }

  for (const [state, query, buttons] of APP_STATES) {
    for (const [windowName, width, height] of APP_WINDOWS) {
      for (const spaced of [false, true]) {
        test(`app "${state}" at ${windowName}${spaced ? ' with letter spacing' : ''}: ${buttons} banner button(s) of ${FLOOR}x${FLOOR}, the header under the banner, the banner at most 40% of the window, the whole composer inside the window`, async () => {
          const { context, page, errors, blocked } = await openApp(width, height, query, spaced)
          try {
            await page.locator('[data-testid="reconnect-banner"]').waitFor({ state: 'visible' })
            await page.locator('[data-testid="interrupt-button"]').waitFor({ state: 'visible' })
            const m = await measureApp(page)
            if (process.env.HEADER_LAYOUT_VERBOSE) console.log(`# app ${state} ${windowName}${spaced ? ' spaced' : ''}: ${JSON.stringify({ banner: m.banner, main: m.main, header: m.header, bar: m.bar, pieces: m.pieces, scrolling: m.scrolling, page: [m.pageW, m.pageH] })}`)
            assert.deepEqual(errors, [], 'the page raised no error')
            assert.deepEqual(blocked, [], 'nothing left the fixture origin')
            assert.equal(m.buttons.length, buttons, `the banner rendered ${buttons} button(s): ${m.buttons.map(x => x.label).join(', ')}`)
            const bad = []
            for (const x of m.buttons) {
              if (x.width < FLOOR - 0.5 || x.height < FLOOR - 0.5) bad.push(`${x.label}: ${x.width.toFixed(1)}x${x.height.toFixed(1)} is under ${FLOOR}x${FLOOR}`)
              if (x.left < m.banner.left - 0.5 || x.right > m.banner.right + 0.5 || x.top < m.banner.top - 0.5 || x.bottom > m.banner.bottom + 0.5) bad.push(`${x.label}: outside the banner`)
              if (x.left < -0.5 || x.right > m.vw + 0.5 || x.top < -0.5 || x.bottom > m.vh + 0.5) bad.push(`${x.label}: outside the screen`)
              if (!x.topmost) bad.push(`${x.label}: covered at its centre`)
              if (x.overflowX > 1) bad.push(`${x.label}: its label overflows by ${x.overflowX}px`)
            }
            assert.deepEqual(bad, [])
            assert.ok(m.header.top >= m.banner.bottom - 0.5, `the header starts at ${m.header.top.toFixed(1)}, under the banner's bottom ${m.banner.bottom.toFixed(1)}`)
            // The banner is bounded by the window it sits in.
            assert.ok(m.banner.height <= m.vh * 0.4, `the banner is ${m.banner.height.toFixed(1)}px of a ${m.vh}px window (over 40%)`)
            const narrow = width < 800
            if (narrow) await scrollPageToEnd(page)
            const end = narrow ? await measureApp(page) : m
            // The main column ends inside the window (at the end of the page, in a short window).
            assert.ok(end.main !== null && end.main.bottom <= end.vh + 0.5, `the main column ends at ${end.main && end.main.bottom.toFixed(1)} in a ${end.vh}px window`)
            assert.deepEqual(composerProblems(end, state, narrow), [])
          } finally {
            await context.close()
          }
        })
      }
    }
  }

  // The same page connected, with the same turn running: the baseline the not-connected cases are held to.
  for (const [windowName, width, height] of APP_WINDOWS) {
    test(`app connected at ${windowName}: no banner, the whole composer inside the window`, async () => {
      const { context, page, errors, blocked } = await openApp(width, height, 'phase=connected', false)
      try {
        await page.locator('[data-testid="interrupt-button"]').waitFor({ state: 'visible' })
        const m = await measureApp(page)
        assert.deepEqual(errors, [], 'the page raised no error')
        assert.deepEqual(blocked, [], 'nothing left the fixture origin')
        assert.equal(m.banner, null, 'no banner while connected')
        const narrow = width < 800
        if (narrow) await scrollPageToEnd(page)
        assert.deepEqual(composerProblems(narrow ? await measureApp(page) : m, 'connected', narrow), [])
      } finally {
        await context.close()
      }
    })
  }
  })
})
