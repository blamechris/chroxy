import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { createServer } from 'node:http'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { chromium, webkit } from 'playwright'
import { holdingBlocked } from '../../../scripts/lib/blocked-report.mjs'

// #9766: the shared Modal's focus trap and focus return, driven in a real browser with a real
// keyboard and mouse. jsdom has no engine focus rules, so neither fault shows there:
//   - WebKit (the desktop app's engine) does not Tab to buttons by default, so a trap that acts only
//     on the first and last control lets plain Tab from a middle control land behind the dialog;
//   - WebKit does not focus a button on click, so for a dialog opened with the mouse the page body
//     is the active element and focus cannot be returned to the opener on close.
// One real Modal (see modal-focus.fixture.tsx) holds a text input, a button, a checkbox, a select, a
// scrollable region with tabindex=0 and a Close button, plus a disabled button and a tabindex=-1
// button that Tab must skip. The cases:
//   - from every stop, Tab and Shift+Tab pressed more times than there are stops land on the
//     next/previous stop each time and never leave the dialog (document.activeElement is read after
//     every press);
//   - a dialog opened with a mouse click returns focus to its opener when closed with Escape and with
//     its Close control; the same when opened from the keyboard.
// MODAL_FOCUS_ENGINE=webkit runs the same cases in WebKit; CI runs Chromium (the default), because CI
// installs Chromium only. Chromium focuses a clicked button and Tabs to buttons, so on the old trap
// the Chromium run passes: the WebKit run is the check for the fault, run locally. Anything but empty,
// `chromium` or `webkit` throws: a typo would run the Chromium suite and say nothing.
// Isolation is the same as modal-buttons-layout.test.mjs: a production Vite build in a fresh temp
// directory (MODAL_FOCUS_BUILD_PARENT overrides its parent), an owned static server on 127.0.0.1 with
// a port the OS picks, a fresh context per case with service workers blocked, every request off the
// server's origin aborted and every WebSocket refused; any blocked attempt fails the case. No daemon.

const root = fileURLToPath(new URL('../', import.meta.url))
const FIXTURE = 'scripts/modal-focus.fixture.tsx'
const PAGE = '/__modal-focus'
const BUILD_PREFIX = 'chroxy-modal-focus-build-'
const ENGINES = { '': chromium, chromium, webkit }
const engineName = process.env.MODAL_FOCUS_ENGINE ?? ''
if (!Object.prototype.hasOwnProperty.call(ENGINES, engineName)) {
  throw new Error(`MODAL_FOCUS_ENGINE must be empty, "chromium" or "webkit" (got "${engineName}")`)
}
const engine = ENGINES[engineName]
const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}
let browser
let server
let outDir
let buildParent
let origin

// Every regular file under `dir`, as paths relative to it (the build output is small).
function listFiles(dir, rel = '') {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = rel ? `${rel}/${e.name}` : e.name
    return e.isDirectory() ? listFiles(dir, p) : e.isFile() ? [p] : []
  })
}

// Serve the fixture page and regular files contained in `outDir`; everything else 404/405.
function serveBuild(html) {
  return createServer((req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : body)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'method not allowed')
    let pathname
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname)
    } catch {
      return send(400, 'text/plain', 'bad request')
    }
    if (pathname === PAGE) return send(200, 'text/html; charset=utf-8', html)
    if (pathname.includes('\0')) return send(400, 'text/plain', 'bad request')
    // Lexical containment first, then the real path: a symlink anywhere on the way
    // (the file or an intermediate directory) must still land inside the real outDir.
    const file = resolve(outDir, '.' + pathname)
    const type = MIME[extname(file)]
    if (!file.startsWith(outDir + sep) || !type) return send(404, 'text/plain', 'not found')
    let body
    try {
      const real = realpathSync(file)
      if (!real.startsWith(outDir + sep) || !lstatSync(real).isFile()) return send(404, 'text/plain', 'not found')
      body = readFileSync(real)
    } catch (e) {
      return e && e.code === 'ENOENT' ? send(404, 'text/plain', 'not found') : send(500, 'text/plain', 'read failed')
    }
    send(200, type, body)
  })
}

// A fresh context per case, isolated BEFORE navigation: service workers are
// blocked, every HTTP(S) request to anything but the fixture server is aborted,
// and every WebSocket is refused. Blocked attempts are recorded and fail the case.
async function inCasePage(viewport, body) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
  // Everything after the context exists, setup included, is inside the try, so a
  // failed route/routeWebSocket/newPage still closes the context.
  try {
    const blocked = []
    // Whatever fails in the body (a timeout, an assertion, a setup error) is held and
    // rethrown with the blocked attempts that may have caused it (#9232). A blocked
    // attempt still fails a case that would otherwise pass.
    await holdingBlocked(blocked, async () => {
      await context.route(/.*/, (route) => {
        const u = new URL(route.request().url())
        if (u.origin === origin) return route.continue()
        blocked.push(route.request().url())
        return route.abort('blockedbyclient')
      })
      await context.routeWebSocket(/.*/, (ws) => {
        blocked.push(`websocket ${ws.url()}`)
        return ws.close()
      })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', e => { errors.push(String(e)) })
      page.setDefaultTimeout(10000)
      await page.goto(`${origin}${PAGE}`)
      await body(page, errors)
    })
  } finally {
    await context.close()
  }
}


const VIEWPORT = { width: 1280, height: 800 }
// The dialog's Tab stops in DOM order. The disabled and tabindex=-1 buttons are not stops.
const STOPS = ['stop-name', 'stop-button', 'stop-check', 'stop-select', 'stop-region', 'stop-close']

const activeId = (page) => page.evaluate(() => document.activeElement && document.activeElement.id)
const insideDialog = (page) => page.evaluate(() => {
  const dialog = document.querySelector('[role="dialog"]')
  return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement))
})
const dialogOpen = (page) => page.evaluate(() => document.querySelector('[role="dialog"]') !== null)
const focusById = (page, id) => page.evaluate((i) => document.getElementById(i).focus(), id)

async function openWithMouse(page) {
  await page.locator('#opener').click()
  await page.locator('[role="dialog"]').waitFor({ state: 'visible' })
}

async function openWithKeyboard(page) {
  await focusById(page, 'opener')
  assert.equal(await activeId(page), 'opener', 'the opener took focus from the keyboard')
  await page.keyboard.press('Enter')
  await page.locator('[role="dialog"]').waitFor({ state: 'visible' })
}

async function closed(page) {
  await page.locator('[role="dialog"]').waitFor({ state: 'detached' })
}

describe('modal focus trap and focus return (#9766)', () => {
  before(async () => {
    const pkg = JSON.parse(readFileSync(resolve(root, '../../package.json'), 'utf-8'))
    // A launcher may pass a directory it owns (MODAL_FOCUS_BUILD_PARENT) so it can remove the
    // build even if this process is killed; otherwise the OS temp dir is used.
    buildParent = realpathSync(process.env.MODAL_FOCUS_BUILD_PARENT || tmpdir())
    assert.equal(lstatSync(buildParent).isDirectory(), true, 'the build parent is a directory')
    outDir = mkdtempSync(join(buildParent, BUILD_PREFIX))
    await build({
      configFile: false,
      root,
      base: '/',
      logLevel: 'error',
      // No .env files are loaded from the repo, and no public dir is copied.
      envDir: false,
      publicDir: false,
      define: { __APP_VERSION__: JSON.stringify(pkg.version) },
      resolve: { alias: { '@': resolve(root, 'src') }, dedupe: ['react', 'react-dom'] },
      plugins: [react()],
      build: {
        outDir,
        emptyOutDir: true,
        manifest: true,
        copyPublicDir: false,
        rollupOptions: { input: resolve(root, FIXTURE) },
      },
    })
    const manifest = JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf-8'))
    const entry = manifest[FIXTURE]
    assert.equal(Boolean(entry && entry.isEntry && entry.file), true, `the build manifest has an entry for ${FIXTURE}`)
    // A production bundle carries no dev client; if one ever appears, it would open a socket.
    const files = listFiles(outDir).filter(f => f.endsWith('.js') || f.endsWith('.css'))
    const withClient = files.filter(f => readFileSync(join(outDir, f), 'utf-8').includes('@vite/client'))
    assert.deepEqual(withClient, [], 'no built file references @vite/client')
    const css = (entry.css ?? []).map(f => `<link rel="stylesheet" href="/${f}">`).join('')
    const html = `<!doctype html><html><head><meta charset="utf-8">${css}</head><body><div id="root"></div><script type="module" src="/${entry.file}"></script></body></html>`
    server = serveBuild(html)
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
    origin = `http://127.0.0.1:${server.address().port}`
    browser = await engine.launch({ headless: true })
  })

  after(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        if (server) {
          server.closeAllConnections?.()
          await new Promise(ok => server.close(() => ok()))
        }
      } finally {
        // Remove only the directory this run created.
        if (outDir && basename(outDir).startsWith(BUILD_PREFIX) && dirname(outDir) === buildParent) {
          rmSync(outDir, { recursive: true, force: true })
        }
      }
    }
  })


  test(`the dialog's Tab stops are the six expected controls`, () => inCasePage(VIEWPORT, async (page, errors) => {
    await openWithMouse(page)
    const stops = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] [id]')].map(e => e.id))
    assert.deepEqual(stops.filter(i => i.startsWith('stop-')), STOPS)
    assert.deepEqual(errors, [], 'the fixture page raised no error')
  }))

  for (const [id, opener] of [['agent-detail-body', '#agent-opener'], ['folder-trust-summary-scroll', '[data-testid="folder-trust-review"]']]) {
    test(`${id}: keyboard focus has the shared solid ring, 3:1 contrast and no clipping (#9777)`, () => inCasePage(VIEWPORT, async (page, errors) => {
      await page.locator(opener).focus()
      await page.keyboard.press('Enter')
      const region = page.getByTestId(id)
      await region.waitFor()
      for (let n = 0; n < 12 && !(await region.evaluate(el => el === document.activeElement && el.matches(':focus-visible'))); n++) {
        await page.keyboard.press('Tab')
      }
      assert.equal(await region.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true, 'Tab reaches the scroll region with :focus-visible')
      const themes = await page.evaluate(() => window.__themes)
      assert.ok(themes.includes('default') && themes.length > 1, 'the real theme roster is loaded')
      for (const theme of themes) {
        await page.evaluate(id => window.__setTheme(id), theme)
        const ring = await region.evaluate(el => {
          const cs = getComputedStyle(el)
          const probe = document.createElement('span')
          probe.style.color = 'var(--border-focus)'
          el.append(probe)
          const expectedColor = getComputedStyle(probe).color
          probe.remove()
          const r = el.getBoundingClientRect()
          const extent = parseFloat(cs.outlineOffset) + parseFloat(cs.outlineWidth)
          let bg = el
          while (getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') bg = bg.parentElement
          const lum = css => {
            const rgb = Array.from(css.matchAll(/[\d.]+/g), m => Number(m[0])).slice(0, 3)
            const linear = rgb.map(c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
            return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
          }
          const a = lum(cs.outlineColor), b = lum(getComputedStyle(bg).backgroundColor)
          const clips = []
          for (let parent = el.parentElement; parent; parent = parent.parentElement) {
            const p = parent.getBoundingClientRect(), s = getComputedStyle(parent)
            if ((s.overflowX !== 'visible' && (r.left - extent < p.left || r.right + extent > p.right)) ||
                (s.overflowY !== 'visible' && (r.top - extent < p.top || r.bottom + extent > p.bottom))) clips.push(parent.className)
          }
          return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), extent, clips,
            color: cs.outlineColor, expectedColor,
            contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), scrolls: el.scrollHeight > el.clientHeight }
        })
        assert.ok(ring.scrolls, 'the region really overflows')
        assert.equal(ring.style, 'solid', `${theme}: the shared solid ring (${JSON.stringify(ring)})`)
        assert.ok(ring.width >= 2, `${theme}: at least the shared 2px ring`)
        assert.equal(ring.color, ring.expectedColor, `${theme}: the shared focus colour`)
        assert.ok(ring.contrast >= 3, `${theme}: contrast ${ring.contrast.toFixed(2)}:1`)
        assert.ok(ring.extent <= 0, `${theme}: the ring is inside the scrolling box`)
        assert.deepEqual(ring.clips, [], `${theme}: no clipping ancestor cuts the ring`)
        if (theme === 'default' && process.env.LAYOUT_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.LAYOUT_SCREENSHOT_DIR, `${id}-${engineName || 'chromium'}.png`) })
        }
      }
      assert.deepEqual(errors, [], 'the fixture page raised no error')
    }))
  }

  for (const [name, key, step] of [['Tab', 'Tab', 1], ['Shift+Tab', 'Shift+Tab', -1]]) {
    test(`from every stop, ${name} pressed more times than there are stops never leaves the dialog and walks the stops in order`, () => inCasePage(VIEWPORT, async (page, errors) => {
      await openWithMouse(page)
      const presses = STOPS.length + 3
      for (let start = 0; start < STOPS.length; start++) {
        await focusById(page, STOPS[start])
        let at = start
        for (let n = 1; n <= presses; n++) {
          await page.keyboard.press(key)
          at = (at + step + STOPS.length) % STOPS.length
          assert.equal(await insideDialog(page), true, `${name} press ${n} from ${STOPS[start]} left the dialog (active: ${await activeId(page)})`)
          assert.equal(await activeId(page), STOPS[at], `${name} press ${n} from ${STOPS[start]}`)
        }
      }
      assert.equal(await dialogOpen(page), true, 'the dialog stayed open')
      assert.deepEqual(errors, [], 'the fixture page raised no error')
    }))
  }

  for (const [openName, open] of [['a mouse click', openWithMouse], ['the keyboard', openWithKeyboard]]) {
    test(`opened with ${openName}, Escape returns focus to the opener`, () => inCasePage(VIEWPORT, async (page, errors) => {
      await open(page)
      assert.equal(await insideDialog(page), true, 'focus moved into the dialog')
      await page.keyboard.press('Escape')
      await closed(page)
      assert.equal(await activeId(page), 'opener')
      assert.deepEqual(errors, [], 'the fixture page raised no error')
    }))

    test(`opened with ${openName}, the Close control returns focus to the opener`, () => inCasePage(VIEWPORT, async (page, errors) => {
      await open(page)
      await page.locator('#stop-close').click()
      await closed(page)
      assert.equal(await activeId(page), 'opener')
      assert.deepEqual(errors, [], 'the fixture page raised no error')
    }))
  }
})
