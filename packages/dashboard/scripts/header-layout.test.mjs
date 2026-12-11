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
// Chromium (the default); WebKit is a local check, and the #8618 gate-off cases are known to differ there.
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
    const centerRect = center.getBoundingClientRect()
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
              : null
            if (!fixture) return next()
            try {
              const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/scripts/${fixture}.fixture.tsx"></script></body></html>`)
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
    browser = await engine.launch({ headless: true })
    const probe = await browser.newPage()
    try {
      await probe.goto(url)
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
        await page.goto(url)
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
        assert.ok(permission.width <= widest + 8, `permission select is ${permission.width.toFixed(1)}px for a widest selectable label needing ${widest.toFixed(1)}px — sized by a label it never shows`)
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


// #8629: the real header, every zone, at widths from a roomy desktop down to a
// phone. The center column cannot always hold the model, permission, sandbox,
// thinking and effective controls; the contract is that each one is either fully
// inside the column or offered from the overflow menu (never cut at the column
// edge, which is what `overflow: hidden` used to do), and that the right-hand
// group (CI chip, bell, More actions) is on screen at every width.
const KINDS = ['model', 'permission', 'codex-sandbox', 'thinking', 'thinking-effective']
const COLLAPSE_WIDTHS = [1660, 1200, 900, 760, 640, 520, 390]
// A non-Claude provider (the smoke-acp stub): the read-only model badge instead of selects, the
// widest CI chip state (no GitHub remote), a dev-preview link and a v0.11.10 left zone.
const ACP_QUERY = '&variant=acp'
const ACP_WIDTHS = [1660, 900, 640, 390]
// Widths where the right-hand group and the page width are checked, for both fixtures.
const REACH_WIDTHS = [1660, 900, 640, 520, 390]

async function openCollapsePage(width, query = '', height = 800) {
  const page = await browser.newPage({ viewport: { width, height } })
  page.setDefaultTimeout(10000)
  await page.goto(collapseUrl + query)
  await page.locator('.header-center [data-kind]').first().waitFor({ state: 'attached' })
  // The hook measures in a layout effect and again on the observers' first
  // callback; wait until the row has settled rather than for a fixed time.
  await page.waitForFunction(() => document.fonts.status === 'loaded')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page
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
  await page.getByTestId('header-overflow-trigger').click()
  const menu = await page.evaluate(() => {
    const vw = innerWidth
    const group = document.querySelector('[data-testid="header-overflow-controls"]')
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
    const page = await openCollapsePage(520)
    try {
      const { menu } = await measureCollapse(page)
      const thinking = menu.controls.find(c => c.kind === 'thinking')
      assert.ok(thinking, 'at 520px the thinking level has moved to the menu')
      assert.equal(thinking.tag, 'SELECT', 'as a real select')
      assert.equal(thinking.name, 'Thinking level', 'keeping its accessible name')
      const select = page.locator('[data-testid="header-overflow-controls"] select[aria-label="Thinking level"]')
      assert.equal(await select.isEnabled(), true)
      assert.equal(await page.evaluate(() => !!document.querySelector('[role="menu"] [role="group"], [role="menu"] select'))
        , false, 'an ARIA menu holds only menuitems: the controls sit beside the list, not in it')
      assert.equal(await page.getByRole('group', { name: 'More header controls' }).count(), 1)
      // Playwright only completes this when the select is visible, enabled and
      // not covered; the fixture's handler is a no-op, so the controlled select
      // snaps back and its value is not the thing to assert.
      await select.selectOption('low', { timeout: 3000 })
      // The menu items keep the keyboard pattern: focus starts on the first item.
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'header-overflow-item-new-session')
    } finally {
      await page.close()
    }
  })

  // #9076: the permission-mode and thinking-level selectors carry a visible caption
  // (a real <label> for the select), so `Approve` reads as the selected mode and
  // not as a button. The caption and its select are one unit: on one line, never
  // overlapping a neighbour, and moved into the overflow menu together.
  const CAPTION_QUERY = '&mode=approve&sandbox=none&ci=none'
  const CAPTION_WIDTHS = [1660, 1180, 640]
  const CAPTIONS = { permission: 'Permissions', thinking: 'Thinking' }
  const MENU_CAPTIONS = { permission: 'Permission mode', thinking: 'Thinking level' }

  // For each of the two selects: where it is (inline or collapsed) and the geometry of
  // the caption and select inside the row, plus every inline control's box in order.
  async function measureCaptions(page) {
    return page.evaluate(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
      const center = document.querySelector('.header-center')
      const inline = [...center.children].filter(el => el.dataset.kind && el.dataset.collapsed !== 'true')
      const out = { order: inline.map(el => ({ kind: el.dataset.kind, ...box(el) })), kinds: {} }
      for (const kind of ['permission', 'thinking']) {
        const root = center.querySelector(`.header-select-fit[data-kind="${kind}"]`)
        const caption = root.querySelector('label')
        const select = root.querySelector('select')
        const cs = getComputedStyle(caption)
        out.kinds[kind] = {
          collapsed: root.dataset.collapsed === 'true',
          text: caption.textContent,
          htmlFor: caption.htmlFor,
          selectId: select.id,
          display: cs.display,
          visibility: cs.visibility,
          caption: box(caption),
          select: box(select),
          root: box(root),
          clipped: caption.scrollWidth > caption.clientWidth + 1,
        }
      }
      return out
    })
  }

  for (const width of CAPTION_WIDTHS) {
    test(`${width}px: each caption is on one line with its select, clear of its neighbours, and clipped by nothing`, async () => {
      const page = await openCollapsePage(width, CAPTION_QUERY)
      try {
        const m = await measureCaptions(page)
        const inlineKinds = []
        for (const kind of ['permission', 'thinking']) {
          const k = m.kinds[kind]
          assert.equal(k.text, CAPTIONS[kind], `${kind} caption text`)
          assert.equal(k.htmlFor, k.selectId, `${kind} caption is the label of its select`)
          if (k.collapsed) continue
          inlineKinds.push(kind)
          assert.notEqual(k.display, 'none', `${kind} caption is shown at ${width}px`)
          assert.equal(k.visibility, 'visible', `${kind} caption is visible`)
          const captionMid = (k.caption.top + k.caption.bottom) / 2
          const selectMid = (k.select.top + k.select.bottom) / 2
          assert.ok(Math.abs(captionMid - selectMid) <= 3, `${kind}: caption and select share a line (centres ${captionMid.toFixed(1)} vs ${selectMid.toFixed(1)})`)
          assert.ok(k.caption.right <= k.select.left + 0.5, `${kind}: the caption ends (${k.caption.right.toFixed(1)}) before its select begins (${k.select.left.toFixed(1)})`)
          assert.ok(k.caption.left >= k.root.left - 0.5 && k.select.right <= k.root.right + 0.5, `${kind}: the pair sits inside its own wrapper`)
          assert.ok(!k.clipped, `${kind}: the caption shows all of its text`)
        }
        for (let i = 1; i < m.order.length; i++) {
          assert.ok(m.order[i - 1].right <= m.order[i].left + 0.5, `${m.order[i - 1].kind} ends (${m.order[i - 1].right.toFixed(1)}) before ${m.order[i].kind} begins (${m.order[i].left.toFixed(1)})`)
        }
        if (width === 1660) assert.deepEqual(inlineKinds, ['permission', 'thinking'], 'a roomy window keeps both pairs inline (the sweep is not vacuous)')
        if (width === 640) assert.deepEqual(inlineKinds, [], 'a squeezed window gives both pairs to the menu (the sweep is not vacuous)')
        // Nothing in the header is clipped: no inline control is cut or past the column.
        const { inline } = await measureCollapse(page)
        const cut = inline.controls.filter(c => !c.collapsed && (c.cut || c.left < inline.column.left - 0.5 || c.right > inline.column.right + 0.5)).map(c => c.kind)
        assert.deepEqual(cut, [], 'nothing left in the row is clipped')
      } finally {
        await page.close()
      }
    })
  }

  test('1660px: a click on a caption focuses its select', async () => {
    const page = await openCollapsePage(1660, CAPTION_QUERY)
    try {
      for (const kind of ['permission', 'thinking']) {
        await page.locator(`.header-select-fit[data-kind="${kind}"] label`).click()
        assert.equal(await page.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.dataset.kind}`), `SELECT:${kind}`, `${kind}: clicking its caption puts focus in its select`)
        await page.evaluate(() => document.activeElement?.blur())
      }
    } finally {
      await page.close()
    }
  })

  test('640px: the pair moves into the overflow menu together, caption included', async () => {
    const page = await openCollapsePage(640, CAPTION_QUERY)
    try {
      await page.getByTestId('header-overflow-trigger').click()
      for (const kind of ['permission', 'thinking']) {
        const row = page.locator(`[data-testid="header-overflow-controls"] [data-control="${kind}"]`)
        assert.equal(await row.count(), 1, `${kind} is offered by the menu`)
        const caption = row.locator('label')
        const select = row.locator('select')
        assert.equal(await caption.isVisible(), true, `${kind} caption is visible in the menu`)
        assert.equal((await caption.textContent()), MENU_CAPTIONS[kind])
        const c = await caption.boundingBox()
        const sel = await select.boundingBox()
        assert.ok(c.y + c.height <= sel.y + 0.5 || c.x + c.width <= sel.x + 0.5, `${kind}: the caption does not overlap its select`)
        assert.ok(c.x >= 0 && c.x + c.width <= 640 && sel.x >= 0 && sel.x + sel.width <= 640, `${kind}: both are on screen`)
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

  test('acp 390px: the read-only model badge is offered from the menu, whole and readable', async () => {
    const page = await openCollapsePage(390, ACP_QUERY)
    try {
      const { inline, menu } = await measureCollapse(page)
      assert.equal(inline.controls.find(c => c.kind === 'model-readonly')?.collapsed, true, 'it does not fit the column at 390px')
      const badge = menu.controls.find(c => c.kind === 'model-readonly')
      assert.ok(badge, 'and so it must be in the menu')
      const text = await page.locator('[data-testid="header-overflow-controls"] [data-control="model-readonly"]').innerText()
      assert.ok(text.includes('Provider default'), `the menu shows the badge's text (${text})`)
    } finally {
      await page.close()
    }
  })

  test('a short window: the menu is bounded and every control in it can be scrolled into view', async () => {
    const page = await openCollapsePage(390, '', 500)
    try {
      await page.getByTestId('header-overflow-trigger').click()
      const popover = page.getByTestId('header-overflow-popover')
      const m = await popover.evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY, bottom: el.getBoundingClientRect().bottom, vh: innerHeight }))
      assert.ok(m.bottom <= m.vh + 0.5, `the menu ends at ${m.bottom.toFixed(1)} in a ${m.vh}px window`)
      assert.ok(m.scrollHeight > m.clientHeight, 'the fixture really has more menu than the window can show (the test is not vacuous)')
      assert.equal(m.overflowY, 'auto', 'and the menu scrolls')
      const kinds = await page.locator('[data-testid="header-overflow-controls"] [data-control]').evaluateAll(els => els.map(el => el.dataset.control))
      assert.deepEqual(kinds, KINDS, 'all five controls are in the menu at 390px')
      for (const kind of kinds) {
        const row = page.locator(`[data-testid="header-overflow-controls"] [data-control="${kind}"]`)
        await row.scrollIntoViewIfNeeded()
        const box = await row.boundingBox()
        const pop = await popover.boundingBox()
        assert.ok(box.y >= pop.y - 0.5 && box.y + box.height <= pop.y + pop.height + 0.5, `${kind} is inside the visible part of the menu after scrolling (${box.y.toFixed(1)}..${(box.y + box.height).toFixed(1)} vs ${pop.y.toFixed(1)}..${(pop.y + pop.height).toFixed(1)})`)
      }
    } finally {
      await page.close()
    }
  })

  // #9420: the menu is bounded by the room under the trigger, measured, with no floor of its own.
  // 320 is the case the issue names; 280 is short enough that the old 120px floor put the bottom
  // of the menu past the window edge (315 in a 280px window).
  for (const height of [320, 280]) {
    test(`390x${height}: the open menu ends inside the window`, async () => {
      const page = await openCollapsePage(390, '', height)
      try {
        await page.getByTestId('header-overflow-trigger').click()
        const m = await page.getByTestId('header-overflow-popover').evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, vh: innerHeight, scrolls: el.scrollHeight > el.clientHeight }))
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
      await page.getByTestId('header-overflow-trigger').click()
      const popover = page.getByTestId('header-overflow-popover')
      const before = await popover.evaluate(el => ({ bottom: el.getBoundingClientRect().bottom, scrolls: el.scrollHeight > el.clientHeight }))
      assert.equal(before.scrolls, true, 'the menu fills the room it was given (the case is not vacuous)')
      // Push the trigger down the way a longer CI chip does when the right group takes another row:
      // the header row grows and the trigger sits lower. The window did not resize.
      await page.addStyleTag({ content: '.header-right { padding-top: 60px; }' })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const after = await popover.evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, vh: innerHeight, trigger: document.querySelector('[data-testid="header-overflow-trigger"]').getBoundingClientRect().bottom }))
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
      await page.getByTestId('header-overflow-trigger').click()
      await page.locator('[data-testid="header-overflow-controls"] [data-testid="chat-settings-trigger"]').click()
      await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 3000 })
      assert.equal(await page.getByTestId('header-overflow-menu').count(), 0, 'the menu closed')
      // The menu's focus restore runs as it closes; opening the dialog in the same tick would let it
      // pull focus back to the trigger, out of the dialog.
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)))
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true, 'focus is inside the dialog')
    } finally {
      await page.close()
    }
  })
  })
})
