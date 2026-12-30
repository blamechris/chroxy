import assert from 'node:assert/strict'
import { before, after, describe, test } from 'node:test'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../', import.meta.url))
let browser
let vite
let url

describe('tool card layout', () => {
  before(async () => {
    vite = await createServer({
      root,
      base: '/',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [{
        name: 'tool-layout-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== '/__tool-layout') return next()
            try {
              const html = await server.transformIndexHtml(req.url, '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/scripts/tool-layout.fixture.tsx"></script></body></html>')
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
    url = `http://127.0.0.1:${vite.httpServer.address().port}/__tool-layout`
    browser = await chromium.launch({ headless: true })
    const probe = await browser.newPage()
    try {
      await probe.goto(url)
      await probe.locator('[data-case="short-result"] pre').waitFor({ state: 'visible', timeout: 10000 })
    } finally {
      await probe.close()
    }
  })

  after(async () => {
    try { await browser?.close() } finally { await vite?.close() }
  })

  test('stopped output expands below its note while cancellation placeholders stay hidden (#9783)', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 1000 } })
    try {
      await page.goto(url)
      const bubble = page.getByTestId('tool-bubble-stopped')
      const note = page.getByTestId('tool-bubble-terminated-stopped')
      await note.waitFor({ state: 'visible', timeout: 10000 })
      assert.equal(await note.innerText(), '⊘ Stopped. Check whether it took effect before retrying.')
      // The expand registry seeds these fixtures open. Verify both toggle states.
      assert.equal(await bubble.locator('pre').innerText(), 'stdout: line-one\n[aborted, exit=killed, signal=SIGTERM, ~2600ms]')
      const noteBox = await note.boundingBox()
      const outputBox = await bubble.locator('pre').boundingBox()
      assert.ok(noteBox && outputBox && noteBox.y + noteBox.height <= outputBox.y, 'stopped note must appear above output')
      await bubble.click()
      assert.equal(await bubble.locator('pre').count(), 0)
      assert.equal(await note.isVisible(), true)
      await bubble.click()
      assert.equal(await bubble.locator('pre').isVisible(), true)
      const placeholder = page.getByTestId('tool-bubble-cancelled')
      assert.equal(await placeholder.locator('.tool-bubble-terminated-note').isVisible(), true)
      assert.equal(await placeholder.locator('pre').count(), 0)
      assert.equal((await placeholder.innerText()).includes('Request cancelled'), false)
      if (process.env.TOOL_LAYOUT_SCREENSHOTS) {
        await mkdir(process.env.TOOL_LAYOUT_SCREENSHOTS, { recursive: true })
        await page.locator('[data-case="stopped-output"]').screenshot({ path: join(process.env.TOOL_LAYOUT_SCREENSHOTS, 'stopped-output.png') })
      }
    } finally {
      await page.close()
    }
  })

  for (const width of [320, 390, 800, 1280, 1440]) {
    for (const scenario of ['short-result', 'long-preview', 'long-expanded', 'running-input', 'grouped-control', 'failed-result', 'failed-collapsed']) {
      test(`${scenario} keeps all text inside its tool card at ${width}px`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 1000 } })
        try {
          page.setDefaultTimeout(10000)
          await page.goto(url)
          const fixtureCase = scenario === 'long-expanded' ? 'long-preview' : scenario === 'failed-collapsed' ? 'failed-result' : scenario
          const section = page.locator(`[data-case="${fixtureCase}"]`)
          await section.waitFor({ state: 'visible' })
          await section.locator('pre').first().waitFor({ state: 'visible' })
          if (scenario === 'long-expanded') await page.getByTestId('tool-result-expand-long').click()
          if (fixtureCase === 'failed-result') {
            assert.equal(await section.locator('.tool-bubble').getAttribute('data-error'), 'true', 'Fixture must exercise a failed tool')
            const marker = section.getByTestId('tool-bubble-error-failed')
            assert.equal(await marker.innerText(), '✕', 'Failed header must carry its non-colour mark')
            if (scenario === 'failed-collapsed') {
              await section.getByTestId('tool-bubble-failed').press('Enter')
              assert.equal(await section.locator('.tool-bubble').getAttribute('aria-expanded'), 'false')
            }
          }
          const measurements = await section.evaluate(section => {
            const card = section.querySelector('.tool-bubble, .tool-group')
            if (!card) throw new Error('Fixture must render a tool card (.tool-bubble or .tool-group)')
            const bounds = card.getBoundingClientRect()
            const content = [...section.querySelectorAll('.tool-bubble pre, .tool-input, .tool-name, .tool-bubble-error-marker, .tool-group-entry-detail-content')]
            return {
              cardRight: bounds.right,
              pageWidth: document.documentElement.clientWidth,
              content: content.map(element => {
                const range = document.createRange()
                range.selectNodeContents(element)
                return {
                  textLength: element.textContent.length,
                  // A clipping-only fix still fails: Range measures the text's
                  // actual geometry, even when an ancestor hides its overflow.
                  textOutside: [...range.getClientRects()].some(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1),
                  scrollWidth: element.scrollWidth,
                  clientWidth: element.clientWidth,
                  block: element.tagName === 'PRE',
                  // Compare against each header element's own box too: an
                  // overflow:hidden/ellipsis-only fix must not pass as wrapping.
                  headerClipped: element.matches('.tool-name, .tool-bubble-error-marker')
                    && [...range.getClientRects()].some(rect => {
                      const ownBounds = element.getBoundingClientRect()
                      return rect.left < ownBounds.left - 1 || rect.right > ownBounds.right + 1
                        || rect.top < ownBounds.top - 1 || rect.bottom > ownBounds.bottom + 1
                    }),
                }
              }),
            }
          })
          assert.ok(measurements.content.length > 0, 'Fixture must render tool content')
          assert.ok(measurements.content.some(item => item.textLength >= 300), 'Fixture must exercise long output')
          assert.ok(measurements.cardRight <= measurements.pageWidth + 1, 'Card exceeds the viewport')
          assert.ok(measurements.content.every(item => !item.textOutside), 'Text escapes the card boundary')
          assert.ok(measurements.content.every(item => !item.headerClipped), 'Tool name or failure mark is clipped')
          assert.ok(measurements.content.every(item => !item.block || item.scrollWidth <= item.clientWidth + 1), 'Preformatted output must wrap inside its own box')
          if (process.env.TOOL_LAYOUT_SCREENSHOTS && width === 800) {
            await mkdir(process.env.TOOL_LAYOUT_SCREENSHOTS, { recursive: true })
            await section.screenshot({ path: join(process.env.TOOL_LAYOUT_SCREENSHOTS, `${scenario}.png`) })
          }
        } finally {
          await page.close()
        }
      })
    }
  }
})
