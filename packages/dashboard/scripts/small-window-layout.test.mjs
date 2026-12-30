import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium, webkit } from 'playwright'

// #9745 / #9739 / #9710 / #9767: the dashboard in a short and narrow window (320x568).
// The real <App /> on the real store (app-shell.fixture.tsx) is measured in a real browser.
// SMALL_WINDOW_ENGINE=webkit runs the same cases in WebKit; CI runs Chromium.

const root = fileURLToPath(new URL('../', import.meta.url))
const ENGINES = { '': chromium, chromium, webkit }
const engineName = process.env.SMALL_WINDOW_ENGINE ?? ''
if (!Object.prototype.hasOwnProperty.call(ENGINES, engineName)) {
  throw new Error(`SMALL_WINDOW_ENGINE must be empty, "chromium" or "webkit" (got "${engineName}")`)
}
const engine = ENGINES[engineName]
let browser
let vite
let appShellUrl

describe('small window layout (#9745)', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'small-window-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url.startsWith('/__app-shell')) return next()
            try {
              const meta = '<meta name="chroxy-config" content=\'{"authRequired":false}\'>'
              const html = await server.transformIndexHtml(req.url, `<!doctype html><html><head>${meta}</head><body><div id="root"></div><script type="module" src="/scripts/app-shell.fixture.tsx"></script></body></html>`)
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
    appShellUrl = `http://127.0.0.1:${vite.httpServer.address().port}/__app-shell`
    browser = await engine.launch({ headless: true })
  })

  after(async () => {
    await browser?.close()
    await vite?.close()
  })

  function isDevServerOwnSocket(raw) {
    const u = new URL(raw)
    const ports = new Set([new URL(appShellUrl).port, '0', '5173'])
    return u.hostname === new URL(appShellUrl).hostname && ports.has(u.port) && u.pathname === '/' && /^\?token=[A-Za-z0-9_-]+$/.test(u.search)
  }

  async function openApp(width, height, query, contextOptions = {}) {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', ...contextOptions })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', e => { errors.push(String(e)) })
    const blocked = []
    await context.route(/.*/, (route) => {
      if (new URL(route.request().url()).origin === new URL(appShellUrl).origin) return route.continue()
      blocked.push(route.request().url())
      return route.abort('blockedbyclient')
    })
    await context.routeWebSocket(/.*/, (ws) => { if (!isDevServerOwnSocket(ws.url())) blocked.push(`websocket ${ws.url()}`); return ws.close() })
    await page.goto(`${appShellUrl}?${query}`)
    await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.fonts.status === 'loaded')
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return { context, page, errors, blocked }
  }

  // Scroll the DOCUMENT (the only thing a person can scroll here: the page's own columns are
  // overflow:hidden, which a wheel or a finger does not scroll) so that `selector` sits inside the
  // window, bottom edge first; returns where it ended up. Scrolling an element into view with the
  // browser's own call would also move hidden containers, which hides exactly the fault under test.
  async function reveal(page, selector) {
    return page.evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const docTop = r.top + window.scrollY
      const max = document.documentElement.scrollHeight - window.innerHeight
      const want = Math.min(Math.max(docTop + r.height - window.innerHeight + 8, 0), Math.max(max, 0))
      window.scrollTo(0, want)
      return { scrollY: window.scrollY, max }
    }, selector)
  }

  // Where `selector` is now, whether it lies inside the window, and whether the element at each of
  // its centre and four inset corners is the element itself (or inside it).
  async function probe(page, selector) {
    return page.evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const points = [[0.5, 0.5], [0.1, 0.15], [0.9, 0.15], [0.1, 0.85], [0.9, 0.85]]
      const hits = points.map(([fx, fy]) => {
        const x = r.left + r.width * fx
        const y = r.top + r.height * fy
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return 'outside the window'
        const hit = document.elementFromPoint(x, y)
        if (hit && el.contains(hit)) return 'self'
        return hit ? `${hit.tagName.toLowerCase()}.${[...hit.classList].join('.')}` : 'nothing'
      })
      return {
        top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
        vw: window.innerWidth, vh: window.innerHeight,
        inside: r.top >= -0.5 && r.bottom <= window.innerHeight + 0.5 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5,
        hits,
      }
    }, selector)
  }

  const fmt = (name, p) => `${name}: ${p.top.toFixed(0)}-${p.bottom.toFixed(0)} of ${p.vh} (hits ${p.hits.join(', ')})`

  async function revealed(page, selector, name) {
    const where = await reveal(page, selector)
    assert.ok(where !== null, `${name} is on the page`)
    const p = await probe(page, selector)
    return { p, where, name }
  }

  function assertReachable({ p, name }) {
    assert.ok(p.inside, `${fmt(name, p)}: not inside the window after scrolling the page`)
    assert.deepEqual(p.hits, ['self', 'self', 'self', 'self', 'self'], `${fmt(name, p)}: something else is on top of it`)
  }

  const rootRem = (page) => page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize))

  const BANNER_STATES = [
    ['reconnecting', 'phase=reconnecting'],
    ['server restarting', 'phase=server_restarting'],
    ['server down', 'phase=server_down'],
    ['disconnected', 'phase=disconnected'],
    ['server down in the desktop app', 'phase=server_down&tauri=1'],
  ]
  const VIEWS = [
    ['chat', '[data-testid="chat-pane"] [data-testid="chat-view"]'],
    ['files', '[data-testid="file-browser-panel"]'],
    ['terminal', '[data-testid="multi-terminal-container"]'],
  ]
  const SMALL = [320, 568]

  async function run(width, height, query, body, contextOptions = {}) {
    const { context, page, errors, blocked } = await openApp(width, height, query, contextOptions)
    try {
      await body(page)
      assert.deepEqual(errors, [], 'the page raised no error')
      assert.deepEqual(blocked, [], 'nothing left the fixture origin')
    } finally {
      await context.close()
    }
  }

  for (const [width, hasTouch] of [[390, true], [390, false], [1280, false]]) {
    test(`#9697: ${width}px ${hasTouch ? 'touch' : 'mouse'} image removal is visible without hover, sized and keyboard reachable`, () => run(width, 844, 'turn=0', async (page) => {
      const image = {
        mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=', 'base64'),
      }
      await page.getByTestId('attach-file-input').setInputFiles([
        { ...image, name: 'shot\u202e.png' },
        { ...image, name: 'keep.png' },
      ])
      const remove = page.getByRole('button', { name: 'Remove shot.png', exact: true })
      // Locate by class first so the original hover/size regression is checked independently
      // of the cleaned-name assertion. The pointer has never visited the thumbnail.
      const first = page.locator('.thumbnail-remove').first()
      await first.waitFor({ state: 'visible' })
      const style = await first.evaluate(el => {
        const css = getComputedStyle(el)
        return { opacity: css.opacity, pointerEvents: css.pointerEvents, hovered: el.closest('.image-thumbnail').matches(':hover') }
      })
      assert.equal(style.hovered, false, 'no thumbnail hover is needed')
      assert.equal(style.opacity, '1', 'remove is fully visible before hover or focus')
      assert.notEqual(style.pointerEvents, 'none', 'remove accepts pointer input')
      const box = await first.boundingBox()
      assert.ok(box && box.width >= 44 && box.height >= 44, `remove target is ${box?.width}x${box?.height}, minimum 44x44`)
      assertReachable(await revealed(page, '.thumbnail-remove', 'the image remove button'))
      assert.equal(await remove.count(), 1, 'accessible name includes the cleaned filename')
      await page.evaluate(() => document.activeElement?.blur())
      let reached = false
      for (let i = 0; i < 80 && !reached; i++) {
        await page.keyboard.press('Tab')
        reached = await remove.evaluate(el => el === document.activeElement)
      }
      assert.ok(reached, 'Tab reaches the image remove button')
      assert.equal(await remove.evaluate(el => el.matches(':focus-visible')), true, 'keyboard focus is visible')
      await page.keyboard.press('Enter')
      assert.equal(await page.getByRole('img', { name: 'shot.png', exact: true }).count(), 0, 'keyboard activation removes the selected image')
      const remaining = page.getByRole('button', { name: 'Remove keep.png', exact: true })
      assert.equal(await remaining.count(), 1, 'the other image remains')
      if (hasTouch) await remaining.tap()
      else await remaining.click()
      assert.equal(await page.getByTestId('image-thumbnail').count(), 0, 'pointer activation removes the remaining image')
    }, { hasTouch }))
  }

  for (const sessions of [0, 1]) {
    test(`#9715: invalidated credential names pairing and token entry with ${sessions} sessions`, () => run(900, 640, `invalidated=1&turn=0&sessions=${sessions}`, async (page) => {
      const recovery = page.getByTestId(sessions ? 'reconnect-banner' : 'startup-error-screen')
      await recovery.waitFor({ state: 'visible' })
      const text = await recovery.textContent()
      assert.ok(text.includes('Have a code?'), 'guidance names the existing pairing entry')
      assert.ok(text.includes('Add server'), 'guidance names the existing server entry')
      assert.ok(text.includes('Auth token'), 'guidance names the token field')
      assert.ok(text.indexOf('Auth token') < text.indexOf('Reconnect'), 'recovery guidance comes ahead of Reconnect')
      await recovery.getByRole('button', { name: sessions ? 'Reconnect' : 'Retry' }).click()
      await page.waitForFunction(() => window.__credentialRetryTokens?.length === 1)
      await recovery.waitFor({ state: 'visible' })
      const afterRetry = await recovery.textContent()
      assert.ok(afterRetry.includes('Have a code?') && afterRetry.includes('Add server') && afterRetry.includes('Auth token'), 'failed retry retains recovery guidance')
      assert.deepEqual(await page.evaluate(() => window.__credentialRetryTokens), [''], 'retry sends no forgotten token')
      if (!sessions) {
        await recovery.getByRole('heading', { name: 'Saved Credential No Longer Accepted' }).waitFor({ state: 'visible' })
        assert.equal(await recovery.getByRole('status').getAttribute('aria-live'), 'polite')
      }
      await page.getByRole('button', { name: 'Have a code?' }).waitFor({ state: 'visible' })
      await page.getByRole('button', { name: 'Add server' }).click()
      await page.getByPlaceholder('Auth token').waitFor({ state: 'visible' })
    }))
  }

  // #9831: exercise real wheel input, including a control after closing the overlay:
  // a wheel that never reached the page must not be mistaken for a working lock.
  async function wheel(page, x, y, delta) {
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, delta)
    await page.waitForTimeout(250)
  }

  async function scrollToEnd(page) {
    const y = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight)
      return window.scrollY
    })
    assert.ok(y > 0, 'the document actually scrolls before the overlay opens')
    return y
  }

  const scrollY = page => page.evaluate(() => window.scrollY)
  const OVERLAY_KEYS = [['dialog', 'n'], ['palette', 'k'], ['shortcuts', '?']]

  async function openOverlay(page, key) {
    // Leave the composer out of text-input focus so '?' is a shortcut.
    await page.evaluate(() => document.activeElement?.blur())
    await page.keyboard.press(key === '?' ? '?' : `ControlOrMeta+${key}`)
    await page.locator('[data-modal-overlay]').last().waitFor({ state: 'visible' })
  }

  for (const [width, height] of [SMALL, [480, 600], [340, 640], [360, 640]]) {
    for (const [name, key] of OVERLAY_KEYS) {
      test(`#9831: ${name} locks backdrop scrolling at ${width}x${height} and closes without a jump`, () => run(width, height, 'ci=1&turn=0', async (page) => {
        const before = await scrollToEnd(page)
        const box = await page.locator('[data-testid="input-bar"]').boundingBox()
        await openOverlay(page, key)
        assert.equal(await scrollY(page), before, 'opening preserves the document scroll position')
        const lockedBox = await page.locator('[data-testid="input-bar"]').boundingBox()
        assert.deepEqual(lockedBox, box, 'opening does not shift the page layout')
        // The top-left corner is backdrop for all three overlays, including a tall form.
        await wheel(page, 2, 2, -240)
        assert.equal(await scrollY(page), before, 'a wheel over the backdrop cannot move the document')
        await page.keyboard.press('Escape')
        await page.locator('[data-modal-overlay]').waitFor({ state: 'hidden' })
        assert.equal(await scrollY(page), before, 'closing preserves the document scroll position')
        assert.deepEqual(await page.locator('[data-testid="input-bar"]').boundingBox(), box, 'closing does not shift the page layout')
        await wheel(page, 2, 2, -240)
        assert.ok(await scrollY(page) < before, 'the document responds to the same wheel after close')
      }))
    }
  }

  for (const [name, key] of OVERLAY_KEYS) {
    test(`#9831: ${name} restores an offscreen opener without scrolling the page`, () => run(...SMALL, 'ci=1&turn=0', async (page) => {
      const opener = page.getByTestId('header-overflow-trigger')
      await opener.focus()
      const before = await scrollToEnd(page)
      const box = await opener.boundingBox()
      assert.ok(box.y + box.height <= 0, 'the focused opener is above the viewport')
      await page.keyboard.press(key === '?' ? '?' : `ControlOrMeta+${key}`)
      await page.locator('[data-modal-overlay]').last().waitFor({ state: 'visible' })
      assert.equal(await scrollY(page), before, 'opening preserves the position with an offscreen opener')
      await page.keyboard.press('Escape')
      await page.locator('[data-modal-overlay]').waitFor({ state: 'hidden' })
      assert.equal(await opener.evaluate(el => el === document.activeElement), true, 'focus returns to the opener')
      assert.equal(await scrollY(page), before, 'focus restoration cannot jump the document to the offscreen opener')
    }))
  }

  test('#9831: a tall dialog scrolls inside itself; the palette above it keeps the document locked until both close', () => run(...SMALL, 'ci=1&turn=0&codex=1', async (page) => {
    const before = await scrollToEnd(page)
    await openOverlay(page, 'n')
    const content = page.getByRole('dialog', { name: 'New Session' })
    await content.getByRole('button', { name: /Advanced/ }).click()
    await page.getByTestId('advanced-section').waitFor({ state: 'visible' })
    const metrics = await content.evaluate(el => ({ client: el.clientHeight, scroll: el.scrollHeight }))
    assert.ok(metrics.scroll > metrics.client, `the real New Session form is taller than its scrollport (${metrics.scroll}/${metrics.client})`)
    const box = await content.boundingBox()
    assert.ok(box.y >= 0 && box.y + box.height <= SMALL[1], 'the form stays inside the viewport')
    await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 240)
    assert.ok(await content.evaluate(el => el.scrollTop) > 0, 'wheel input scrolls the form content')
    assert.equal(await scrollY(page), before, 'scrolling the form leaves the document in place')
    await content.evaluate(el => { el.scrollTop = 0 })
    await wheel(page, box.x + box.width / 2, box.y + box.height / 2, -240)
    assert.equal(await scrollY(page), before, 'scrolling past the form boundary cannot chain to the document')
    await openOverlay(page, 'k')
    assert.equal(await page.locator('[data-modal-overlay]').count(), 2)
    await wheel(page, 2, 2, -240)
    assert.equal(await scrollY(page), before, 'the palette above a dialog keeps the document locked')
    await page.keyboard.press('Escape')
    await page.getByTestId('command-palette').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('[data-modal-overlay]').count(), 1)
    await wheel(page, 2, 2, -240)
    assert.equal(await scrollY(page), before, 'closing the palette leaves the dialog lock in place')
    await page.keyboard.press('Escape')
    await content.waitFor({ state: 'hidden' })
    assert.equal(await scrollY(page), before, 'closing the last overlay restores the same position')
    await wheel(page, 2, 2, -240)
    assert.ok(await scrollY(page) < before, 'the last overlay releases the lock')
  }))

  // Outside both bounds, compare computed document/layout properties before and during an
  // overlay, and on resize with it still open: no scroll-lock styles may escape the media query.
  for (const [width, height] of [[481, 600], [480, 601], [361, 640], [360, 641], [390, 844], [1280, 800]]) {
    test(`#9831: overlays leave document styles unchanged outside the bound at ${width}x${height}`, () => run(width, height, 'ci=1&turn=0', async (page) => {
      const styles = () => page.evaluate(() => {
        const s = getComputedStyle(document.documentElement)
        return { overflow: s.overflow, overscroll: s.overscrollBehavior, gutter: s.scrollbarGutter, width: document.documentElement.clientWidth }
      })
      const before = await styles()
      await openOverlay(page, 'k')
      assert.deepEqual(await styles(), before, 'opening outside the bound leaves document styles unchanged')
      await page.setViewportSize({ width: SMALL[0], height: SMALL[1] })
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY), 'hidden', 'an open overlay locks on resize into the bound')
      await page.setViewportSize({ width, height })
      assert.deepEqual(await styles(), before, 'resizing back releases all small-window styles')
    }))
  }

  for (const accepted of [0, 1]) {
    for (const refusalFirst of [true, false]) {
      test(`#9737: two cycle presses, accepted=${accepted}, refusalFirst=${refusalFirst}`, () => run(840, 700, 'turn=0&codex=1', async (page) => {
        await page.evaluate(() => document.activeElement?.blur())
        await page.keyboard.press('Alt+Shift+p')
        page.once('dialog', dialog => dialog.accept())
        await page.keyboard.press('Alt+Shift+p')
        const frames = await page.evaluate(() => window.__codexSmoke.sent.filter(frame => frame.type === 'set_permission_mode'))
        assert.equal(frames.length, 2, 'both presses sent before either reply')
        assert.deepEqual(frames.map(f => f.mode), ['acceptEdits', 'auto'])
        assert.ok(frames.every(f => f.requestAck === true), 'each press requests its own acknowledgment')
        await page.evaluate(({ frames, accepted, refusalFirst }) => {
          const { receive } = window.__codexSmoke
          const ok = frames[accepted]
          const refused = frames[1 - accepted]
          const refuse = () => receive({ type: 'error', requestId: refused.requestId,
            code: refused.mode === 'auto' ? 'AUTO_MODE_DISABLED_BY_CONFIG' : 'PERMISSION_MODE_NOT_APPLIED', message: 'Mode refused' })
          if (refusalFirst) refuse()
          receive({ type: 'permission_mode_changed', sessionId: 's1', mode: ok.mode })
          receive({ type: 'session_action_ack', sessionId: 's1', requestId: ok.requestId })
          if (!refusalFirst) refuse()
        }, { frames, accepted, refusalFirst })
        const notices = page.getByText(/^Permission mode: /)
        await notices.first().waitFor({ state: 'visible' })
        assert.deepEqual(await notices.allTextContents(), [accepted === 0 ? 'Permission mode: Accept Edits' : 'Permission mode: Auto'])
      }))
    }
  }

  // The compact header can fit Approve beside the existing tab's short model name.
  // The new tab's longer default model should give way so Approve stays reachable.
  test('#9857: a new Codex tab keeps its own reachable permission selector in a narrow window', () => run(840, 700, 'turn=0&codex=1', async (page) => {
    const selector = '#header .header-center select[data-kind="permission"]'
    const mode = page.locator(selector)
    assertReachable(await revealed(page, selector, 'the existing Codex permission selector'))
    assert.equal(await mode.inputValue(), 'approve')

    await page.getByTestId('new-session-btn').click()
    const modal = page.getByRole('dialog', { name: 'New Session' })
    await modal.getByLabel('Session name').fill('New Codex')
    await modal.getByRole('combobox', { name: 'Select provider' }).selectOption('codex')
    await modal.getByRole('button', { name: 'Create', exact: true }).click()

    const created = await page.evaluate(() => window.__codexSmoke.sent.find(frame => frame.type === 'create_session'))
    assert.ok(created?.requestId, 'New Session sent a correlated create request')
    assert.equal(created.provider, 'codex')
    assert.equal(created.name, 'New Codex')
    assert.equal(created.permissionMode, undefined, 'the modal leaves permission mode at the default')
    await page.evaluate(({ name, requestId }) => {
      const { receive, session, defaultModel } = window.__codexSmoke
      const sessionId = 's2'
      const newSession = { ...session, sessionId, name, model: defaultModel, createdAt: 2 }
      receive({ type: 'session_switched', sessionId, requestId, name, cwd: newSession.cwd })
      receive({ type: 'model_changed', sessionId, model: newSession.model })
      receive({ type: 'permission_mode_changed', sessionId, mode: newSession.permissionMode })
      receive({ type: 'session_list', sessions: [session, newSession] })
    }, created)
    await modal.waitFor({ state: 'hidden' })

    const existing = page.getByTestId('session-tab-s1')
    const added = page.getByTestId('session-tab-s2')
    await page.getByRole('tab', { selected: true }).and(added).waitFor({ state: 'visible' })
    const newSelector = await revealed(page, selector, 'the new Codex permission selector')
    assertReachable(newSelector)
    const { width, height } = newSelector.p
    assert.ok(width >= 44 && height >= 44, `the permission tap target is ${width} × ${height} px, under 44 × 44 px`)
    assert.equal(await page.getByTestId('chat-settings-trigger').getAttribute('data-collapsed'), 'true', 'the longer model moved into More actions')
    assert.equal(await mode.inputValue(), 'approve')

    await existing.click()
    assert.equal(await mode.inputValue(), 'approve')
    await added.click()
    assert.equal(await mode.inputValue(), 'approve')

    const accept = async (dialog) => {
      const confirmation = { type: dialog.type(), message: dialog.message() }
      await dialog.accept()
      return confirmation
    }
    const [confirmation] = await Promise.all([
      page.waitForEvent('dialog').then(accept),
      mode.selectOption('auto'),
    ])
    assert.equal(confirmation.type, 'confirm')
    assert.ok(confirmation.message.includes('Auto'), 'the confirmation describes Auto mode')
    const changes = await page.evaluate(() => window.__codexSmoke.sent.filter(frame => frame.type === 'set_permission_mode'))
    assert.equal(changes.length, 1)
    const { requestId, ...change } = changes[0]
    assert.ok(requestId)
    assert.deepEqual(change, { type: 'set_permission_mode', mode: 'auto', confirmed: true, sessionId: 's2', requestAck: true })
    await page.evaluate(() => window.__codexSmoke.receive({
      type: 'permission_mode_changed', sessionId: 's2', mode: 'auto',
    }))
    assert.equal(await mode.inputValue(), 'auto')
    await existing.click()
    assert.equal(await mode.inputValue(), 'approve')
    await added.click()
    assert.equal(await mode.inputValue(), 'auto')
  }))

  // #9745: the active view keeps a usable height. With the "CI unavailable" card up, with and without a
  // connection banner, in each of the three views. The floor is read off the page (14 root font sizes, the value the page declares),
  // and the view must be the element the person sees: its own box, not only the column around it.
  for (const [view, selector] of VIEWS) {
    for (const [state, query] of [['connected', ''], ['reconnecting banner', 'phase=reconnecting'], ['server down banner', 'phase=server_down']]) {
      test(`${view} view at 320x568, ${state}, with the CI card: the view keeps at least 14rem of height and the page does not scroll sideways`, () => run(...SMALL, `view=${view}&ci=1&${query}`, async (page) => {
        await page.locator(selector).waitFor({ state: 'attached' })
        const m = await page.evaluate((sel) => {
          const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, width: r.width } }
          return {
            rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
            view: box(document.querySelector(sel)),
            content: box(document.querySelector('.main-content')),
            pageW: document.documentElement.scrollWidth,
            vw: window.innerWidth,
            declared: getComputedStyle(document.documentElement).getPropertyValue('--small-window-view-min').trim(),
          }
        }, selector)
        const floor = m.rem * 14
        assert.equal(m.declared, '14rem', 'the page declares the floor this case asserts')
        assert.ok(m.content.height >= floor - 0.5, `the main content is ${m.content.height.toFixed(0)}px, under ${floor}px (14rem)`)
        assert.ok(m.view.height >= floor - 0.5, `the ${view} view is ${m.view.height.toFixed(0)}px, under ${floor}px (14rem)`)
        assert.ok(m.view.width > 0, `the ${view} view has a width`)
        assert.ok(m.pageW <= m.vw + 0.5, `the page is ${m.pageW}px wide in a ${m.vw}px window`)
      }))
    }
  }

  // #9739: in every banner state with a turn running, Stop and the reason it is disabled can be brought
  // inside the window by scrolling the page, and nothing else is on top of either; the composer holds
  // one of the two status lines, not both.
  for (const [state, query] of BANNER_STATES) {
    test(`${state} at 320x568 with a turn running: Stop and its reason can be scrolled into the window and are on top; the composer has one status line`, () => run(...SMALL, `${query}&ci=1`, async (page) => {
      await page.locator('[data-testid="interrupt-button"]').waitFor({ state: 'visible' })
      assertReachable(await revealed(page, '[data-testid="interrupt-button"]', 'Stop'))
      assertReachable(await revealed(page, '[data-testid="input-bar-stop-status"]', 'the Stop reason'))
      const lines = await page.evaluate(() => ['[data-testid="input-bar-send-status"]', '[data-testid="input-bar-stop-status"]']
        .map(sel => document.querySelector(sel))
        .filter(el => el !== null && el.getBoundingClientRect().height > 0)
        .map(el => el.textContent))
      assert.equal(lines.length, 1, `the composer shows ${lines.length} status lines: ${JSON.stringify(lines)}`)
      // Both stay in the page for assistive technology: the textarea and Stop still point at lines that exist.
      const described = await page.evaluate(() => ['[data-testid="input-bar"] textarea', '[data-testid="interrupt-button"]'].map(sel => {
        const ids = (document.querySelector(sel).getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
        return ids.map(id => document.getElementById(id) !== null)
      }))
      for (const found of described) assert.ok(found.length > 0 && found.every(Boolean), 'a control points at a line that is not in the page')
    }))
  }

  // #9739: the textarea is on top at its own centre, not only inside the window by its rectangle.
  for (const [state, query] of [['connected', ''], ...BANNER_STATES]) {
    test(`${state} at 320x568: the composer's textarea can be scrolled into the window and is the element at its centre`, () => run(...SMALL, `${query}&ci=1`, async (page) => {
      await page.locator('[data-testid="input-bar"] textarea').waitFor({ state: 'visible' })
      assertReachable(await revealed(page, '[data-testid="input-bar"] textarea', 'the textarea'))
    }))
  }

  // The hit test is not vacuous: with something laid over the textarea, `probe` names what is on top.
  test('control: a box laid over the textarea is reported as what is on top of it', () => run(...SMALL, 'ci=1', async (page) => {
    await page.locator('[data-testid="input-bar"] textarea').waitFor({ state: 'visible' })
    await reveal(page, '[data-testid="input-bar"] textarea')
    await page.evaluate(() => {
      const r = document.querySelector('[data-testid="input-bar"] textarea').getBoundingClientRect()
      const cover = document.createElement('div')
      cover.id = 'cover'
      cover.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;z-index:99`
      document.body.appendChild(cover)
    })
    const p = await probe(page, '[data-testid="input-bar"] textarea')
    assert.ok(p.inside, 'the textarea is inside the window')
    assert.ok(p.hits.every(h => h !== 'self'), `the covered textarea still reads as on top: ${p.hits.join(', ')}`)
  }))

  // #9710: Send is fully inside the window and is the element at its centre and corners, at 320x568 (no row)
  // and at 320x640 with the Restore draft row up and a draft typed. Send is only drawn while there is a draft.
  test('320x568, a draft typed: Send can be scrolled into the window and is the element at its centre and corners', () => run(...SMALL, 'turn=0&ci=1', async (page) => {
    await page.locator('[data-testid="input-bar"] textarea').fill('a draft to send')
    await page.locator('[data-testid="send-button"]').waitFor({ state: 'visible' })
    assertReachable(await revealed(page, '[data-testid="send-button"]', 'Send'))
  }))

  test('320x568, a draft typed while a turn runs: Send and Stop can be scrolled into the window and are on top', () => run(...SMALL, 'ci=1', async (page) => {
    await page.locator('[data-testid="input-bar"] textarea').fill('a follow-up')
    await page.locator('[data-testid="send-button"]').waitFor({ state: 'visible' })
    assertReachable(await revealed(page, '[data-testid="send-button"]', 'Send'))
    assertReachable(await revealed(page, '[data-testid="interrupt-button"]', 'Stop'))
  }))

  async function offerRestoreRow(page) {
    const box = page.locator('[data-testid="input-bar"] textarea')
    await box.fill('the first message')
    // A DOM click: this step is set-up, and the layout under test must not decide whether it works.
    await page.evaluate(() => document.querySelector('[data-testid="send-button"]').click())
    await page.waitForFunction(() => document.querySelector('[data-testid="input-bar"] textarea').value === '')
    await box.fill('a draft typed after the first one was refused')
    await page.evaluate(() => window.__rejectLast())
    await page.locator('[data-testid="composer-recovery"]').waitFor({ state: 'visible' })
  }

  for (const [width, height] of [[320, 640], [320, 568]]) {
    test(`${width}x${height} with the Restore draft row up and a draft typed: Send can be scrolled into the window and is the element at its centre and corners`, () => run(width, height, 'turn=0&recovery=1&ci=1', async (page) => {
      await offerRestoreRow(page)
      await page.locator('[data-testid="send-button"]').waitFor({ state: 'visible' })
      assertReachable(await revealed(page, '[data-testid="send-button"]', 'Send'))
      assertReachable(await revealed(page, '[data-testid="composer-recovery"] button', 'Restore draft'))
    }))
  }

  // #9767: the sidebar does not scroll sideways at its narrowest, with the status label shown and whole.
  for (const [state, query] of [['connected', ''], ['reconnecting', 'phase=reconnecting'], ['disconnected', 'phase=disconnected']]) {
    test(`the sidebar at 320x568, ${state}: its scroll width equals its client width, and the status label is inside it`, () => run(...SMALL, `${query}&ci=1`, async (page) => {
      await page.locator('.sidebar-projects-status-label').waitFor({ state: 'visible' })
      const m = await page.evaluate(() => {
        const sidebar = document.querySelector('.sidebar')
        const scroll = document.querySelector('[data-testid="sidebar-scroll"]')
        const label = document.querySelector('.sidebar-projects-status-label')
        const s = sidebar.getBoundingClientRect()
        const l = label.getBoundingClientRect()
        return {
          sidebar: [sidebar.scrollWidth, sidebar.clientWidth],
          scroll: [scroll.scrollWidth, scroll.clientWidth],
          label: { left: l.left, right: l.right, width: l.width, scrollWidth: label.scrollWidth, clientWidth: label.clientWidth, text: label.textContent },
          sidebarBox: { left: s.left, right: s.right },
        }
      })
      assert.equal(m.sidebar[0], m.sidebar[1], `the sidebar scrolls ${m.sidebar[0]} against ${m.sidebar[1]}`)
      assert.equal(m.scroll[0], m.scroll[1], `the sidebar's scroll column scrolls ${m.scroll[0]} against ${m.scroll[1]}`)
      assert.ok(m.label.text.length > 0 && m.label.width > 0, 'the status label is shown')
      assert.ok(m.label.left >= m.sidebarBox.left - 0.5 && m.label.right <= m.sidebarBox.right + 0.5, `the status label is at ${m.label.left.toFixed(0)}-${m.label.right.toFixed(0)}, outside the sidebar ${m.sidebarBox.left.toFixed(0)}-${m.sidebarBox.right.toFixed(0)}`)
      assert.ok(m.label.scrollWidth <= m.label.clientWidth + 1, 'the status label is not cut')
    }))
  }

  // Nothing changes at a 390x844 phone or a 1280x800 desktop window: the page fits the window to the pixel
  // as before (no document scroll, the footer ends at the window's bottom, the column ends at the footer),
  // the view fills what the rows leave it, and none of the short-window rules is in force.
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    for (const [state, query] of [['connected', ''], ['reconnecting banner', 'phase=reconnecting']]) {
      test(`${width}x${height}, ${state}: the page still fits the window, the view fills the column and the short-window rules are off`, () => run(width, height, `ci=1&${query}`, async (page) => {
        await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
        const m = await page.evaluate(() => {
          const r = sel => document.querySelector(sel).getBoundingClientRect()
          const view = document.querySelector('.main-content')
          const c = getComputedStyle(view)
          return {
            vw: innerWidth, vh: innerHeight,
            pageW: document.documentElement.scrollWidth, pageH: document.documentElement.scrollHeight,
            footer: r('[data-testid="footer-bar"]'), wrapper: r('.main-wrapper'), view: r('.main-content'), bar: r('[data-testid="input-bar"]'),
            flexBasis: c.flexBasis, declared: getComputedStyle(document.documentElement).getPropertyValue('--small-window-view-min').trim(),
          }
        })
        assert.equal(m.declared, '', 'the short-window rules are not in force')
        assert.equal(m.flexBasis, '0%', 'the view keeps its original flex basis')
        assert.ok(m.pageH <= m.vh + 0.5 && m.pageW <= m.vw + 0.5, `the page is ${m.pageW}x${m.pageH} in ${m.vw}x${m.vh}`)
        assert.ok(Math.abs(m.footer.bottom - m.vh) <= 0.5, `the footer ends at ${m.footer.bottom} of ${m.vh}`)
        assert.ok(Math.abs(m.wrapper.bottom - m.footer.top) <= 0.5, 'the main column ends where the footer starts')
        assert.ok(Math.abs(m.bar.bottom - m.wrapper.bottom) <= 0.5, `the composer ends at ${m.bar.bottom.toFixed(0)}, the column at ${m.wrapper.bottom.toFixed(0)}`)
        assert.ok(m.view.bottom <= m.bar.top + 0.5, 'the view ends above the composer')
        assert.ok(m.view.height > 0, 'the view has a height')
      }))
    }
  }

  // The bound is 480x600, and 360x640 for narrow phones (#9745, #9832): phones whose page fits at a larger height keep it as it was, and the windows
  // inside it keep the view's floor. Both in the worst state (a turn running, the "CI unavailable" chip up) and plain.
  const PHONE_STATES = [['turn running, CI chip up', 'ci=1'], ['plain, idle', 'turn=0']]
  async function bound(page) {
    return page.evaluate(() => ({
      vw: innerWidth, vh: innerHeight,
      pageH: document.documentElement.scrollHeight,
      pageW: document.documentElement.scrollWidth,
      chat: document.querySelector('[data-testid="chat-view"]').getBoundingClientRect().height,
      declared: getComputedStyle(document.documentElement).getPropertyValue('--small-window-view-min').trim(),
      flexBasis: getComputedStyle(document.querySelector('.main-content')).flexBasis,
      appH: document.querySelector('#app').getBoundingClientRect().height,
      view: document.querySelector('.main-content').getBoundingClientRect().height,
      barBottom: document.querySelector('[data-testid="input-bar"]').getBoundingClientRect().bottom,
    }))
  }
  // [width, height, the page fitted the window before this change]
  const OUTSIDE = [[320, 660, true], [390, 664, true], [375, 667, true], [390, 720, true], [480, 720, true], [480, 601, false], [481, 600, false], [361, 640, true], [360, 641, true]]
  for (const [width, height, fitted] of OUTSIDE) {
    for (const [state, query] of PHONE_STATES) {
      test(`${width}x${height}, ${state}: outside the short-window bound, so the rules are off${fitted ? ' and the page still fits the window' : ''}`, () => run(width, height, query, async (page) => {
        await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
        const m = await bound(page)
        assert.equal(m.declared, '', 'the short-window rules are not in force')
        assert.equal(m.flexBasis, '0%', 'the view keeps its original flex basis')
        assert.ok(Math.abs(m.appH - m.vh) <= 0.5, `the app is ${m.appH}px high in a ${m.vh}px window`)
        if (fitted) {
          assert.ok(m.pageH <= m.vh + 0.5, `the page is ${m.pageH}px in a ${m.vh}px window`)
          assert.ok(m.barBottom <= m.vh + 0.5, `the composer ends at ${m.barBottom} of ${m.vh}`)
        }
      }))
    }
  }
  for (const [width, height] of [[480, 600], [375, 553], [320, 640], [341, 640], [360, 640]]) {
    for (const [state, query] of PHONE_STATES) {
      test(`${width}x${height}, ${state}: inside the bound, the view keeps the floor the page declares and the page scrolls`, () => run(width, height, query, async (page) => {
        await page.locator('[data-testid="input-bar"]').waitFor({ state: 'visible' })
        const m = await bound(page)
        assert.equal(m.declared, '14rem', 'the short-window rules are in force')
        const floor = await rootRem(page) * 14
        assert.ok(m.view >= floor - 0.5, `the view is ${m.view.toFixed(0)}px, under 14rem`)
        assert.ok(m.chat >= floor - 0.5, `the rendered chat view is ${m.chat.toFixed(0)}px, under 14rem`)
        assert.ok(m.pageH > m.vh + 0.5, `the page is ${m.pageH}px in a ${m.vh}px window and does not scroll`)
        assert.ok(m.pageW <= m.vw + 0.5, 'the page does not scroll sideways')
        assertReachable(await revealed(page, '[data-testid="input-bar"] textarea', 'the textarea'))
        if (query === 'ci=1') {
          assertReachable(await revealed(page, '[data-testid="interrupt-button"]', 'Stop'))
        } else {
          await page.locator('[data-testid="input-bar"] textarea').fill('a draft to send')
          assertReachable(await revealed(page, '[data-testid="send-button"]', 'Send'))
        }
      }))
    }
  }

  // At 320x568 the composer starts below the fold. Focusing it brings it into view: by Tab from the top of the
  // page, and by the app's own focusComposer (a plain `.focus()` on `.input-bar textarea`, utils/focus-composer.ts;
  // no path focuses the composer with preventScroll).
  test('320x568: Tab from the top of the page to the textarea brings it inside the window', () => run(...SMALL, 'ci=1', async (page) => {
    await page.locator('[data-testid="input-bar"] textarea').waitFor({ state: 'visible' })
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur() })
    assert.equal((await probe(page, '[data-testid="input-bar"] textarea')).inside, false, 'the composer starts below the fold')
    let reached = false
    for (let i = 0; i < 200 && !reached; i++) {
      await page.keyboard.press('Tab')
      reached = await page.evaluate(() => document.activeElement === document.querySelector('.input-bar textarea'))
    }
    assert.ok(reached, 'Tab reached the textarea')
    const p = await probe(page, '[data-testid="input-bar"] textarea')
    assert.ok(p.inside, `the focused textarea is at ${p.top.toFixed(0)}-${p.bottom.toFixed(0)} of ${p.vh}`)
  }))

  test('320x568: the focus-composer call brings the textarea inside the window', () => run(...SMALL, 'ci=1', async (page) => {
    await page.locator('[data-testid="input-bar"] textarea').waitFor({ state: 'visible' })
    await page.evaluate(() => window.scrollTo(0, 0))
    assert.equal((await probe(page, '[data-testid="input-bar"] textarea')).inside, false, 'the composer starts below the fold')
    await page.evaluate(() => document.querySelector('.input-bar textarea')?.focus())
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const p = await probe(page, '[data-testid="input-bar"] textarea')
    assert.ok(p.inside, `the focused textarea is at ${p.top.toFixed(0)}-${p.bottom.toFixed(0)} of ${p.vh}`)
  }))

  // Measurements for a before/after table; printed, never asserted.
  if (process.env.SMALL_WINDOW_VERBOSE) {
    const ROWS = [
      ['header', 'header#header'], ['ci', '[data-testid="session-ci-chip"]'], ['sessionBar', '[data-testid="session-bar"]'],
      ['viewSwitch', '.view-switch-wrapper'], ['view', '.main-content'], ['inputBar', '[data-testid="input-bar"]'],
      ['textarea', '[data-testid="input-bar"] textarea'], ['stop', '[data-testid="interrupt-button"]'], ['footer', '[data-testid="footer-bar"]'],
      ['sidebar', '.sidebar'], ['label', '.sidebar-projects-status-label'],
    ]
    for (const view of ['chat', 'files', 'terminal']) {
      for (const [w, h] of [[320, 568], [390, 844], [1280, 800]]) {
        for (const [state, query] of [['connected', ''], ['banner', 'phase=reconnecting']]) {
          test(`measure ${view} ${w}x${h} ${state}`, () => run(w, h, `view=${view}&ci=1&${query}`, async (page) => {
            const d = await page.evaluate((rows) => {
              const out = {}
              for (const [name, sel] of rows) {
                const el = document.querySelector(sel)
                if (!el) { out[name] = null; continue }
                const r = el.getBoundingClientRect()
                out[name] = `${Math.round(r.top)}/${Math.round(r.height)}/${Math.round(r.width)}`
              }
              const sb = document.querySelector('.sidebar')
              out.sidebarScroll = `${sb.scrollWidth}/${sb.clientWidth}`
              out.doc = `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`
              return out
            }, ROWS)
            console.log('# MEASURE', view, w, h, state, JSON.stringify(d))
          }))
        }
      }
    }
  }
})
