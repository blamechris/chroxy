/**
 * Scripted-turn section of the dashboard smoke (#8243).
 *
 * `tests/smoke-test.mjs` used to stop at "the dashboard renders": nothing in CI sent a
 * prompt and looked at the result, so a regression in a tool card, a permission card,
 * Stop or a reply that has to survive a reconnect passed CI and was found by hand.
 * This section drives those through the REAL daemon and the REAL dashboard in
 * Chromium, with the scripted ACP agent (tests/fixtures/fake-acp-agent.js) standing in
 * for a model: no credentials, no network, the same replies every run.
 *
 * The daemon has to register that agent as provider `smoke-acp`: CI seeds it into its
 * config, and `scripts/preview-daemon.sh start --stub-acp` writes the same entry
 * locally. A daemon that does not register it does not offer it, and then this section
 * SKIPS, unless the run requires it (SMOKE_REQUIRE_SCRIPTED, see harness-floor.mjs),
 * in which case a missing provider is a FAILURE: a graceful skip in CI would hide the
 * regression this section exists to catch.
 *
 * Playwright-free on purpose (the browser is handed in), so the label list below can be
 * checked against the verdict floor in the ordinary server suite.
 *
 * Every wait is on a condition (an element, a state) and is bounded; a timeout names
 * what it was waiting for. The section runs in its OWN browser context, with the
 * dashboard's WebSocket proxied through Playwright so the reconnect step can close it
 * from the browser side the way a dropped connection looks to the daemon.
 */

import { EventEmitter, once } from 'node:events'

export const SCRIPTED_PROVIDER = 'smoke-acp'

// The prompts. Each trigger is a substring the fixture matches (see the header of
// tests/fixtures/fake-acp-agent.js); the words around it only make the turns distinct.
export const PROMPTS = {
  plain: 'Smoke plain turn',
  tool: 'Smoke tool turn WITH_TOOL',
  approve: 'Smoke approve turn WITH_PERMISSION',
  deny: 'Smoke deny turn WITH_PERMISSION',
  hold: 'Smoke held turn HANG_UNTIL_CANCEL',
  stream: 'Smoke stream turn STREAM_SLOWLY',
}

// What STREAM_SLOWLY sends: CHUNK-01 .. CHUNK-10. Mirrors the constants in the fixture.
export const STREAM_CHUNKS = 10

/**
 * The check labels this section records, in order. harness-floor.mjs's
 * SCRIPTED_MIN_CASES must equal this list's length (pinned by smoke-test-floor.test.js),
 * so a check that is deleted lowers nothing silently.
 */
export const SCRIPTED_CHECK_LABELS = [
  'Scripted provider offered',
  'Scripted session created',
  'Scripted plain turn',
  'Scripted tool card',
  'Scripted permission Approve',
  'Scripted permission Deny',
  'Scripted Stop',
  'Scripted reply across a reconnect',
]

const STEP_TIMEOUT_MS = 10_000
// Ten chunks 500 ms apart is about five seconds; the rest is reconnect and replay.
const STREAM_TIMEOUT_MS = 30_000
const RECONNECT_TIMEOUT_MS = 20_000

/** Wait for a locator state and, on a timeout, say WHAT was awaited. */
async function until(description, locator, state = 'visible', timeout = STEP_TIMEOUT_MS) {
  try {
    await locator.waitFor({ state, timeout })
  } catch {
    throw new Error(`timed out after ${timeout}ms waiting for ${description}`)
  }
}

/**
 * Run the section.
 * @param {object} o
 * @param {import('playwright').Browser} o.browser
 * @param {string} o.origin  daemon origin, e.g. http://127.0.0.1:9123
 * @param {string} o.token   API token (goes in the dashboard URL only)
 * @param {boolean} o.requireScripted  a missing scripted provider is a failure, not a skip
 * @param {(name: string, detail?: string) => void} o.pass
 * @param {(name: string, detail?: string) => void} o.fail
 * @param {(msg: string) => void} o.log
 * @param {(page: object, name: string) => Promise<string>} [o.screenshot]
 * @returns {Promise<{ran: number, skipped: boolean}>}
 */
export async function runScriptedTurns({ browser, origin, token, requireScripted, pass, fail, log, screenshot }) {
  const started = Date.now()
  let ran = 0
  const record = (name, detail) => { ran++; pass(name, detail) }
  const recordFail = (name, detail) => { ran++; fail(name, detail) }

  // One step = one check. An exception is that check's failure, with its message.
  async function step(name, fn) {
    try {
      const detail = await fn()
      record(name, typeof detail === 'string' ? detail : undefined)
      return true
    } catch (e) {
      recordFail(name, e.message)
      return false
    }
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  context.setDefaultTimeout(STEP_TIMEOUT_MS)
  const wsOrigin = origin.replace(/^http/, 'ws')
  const sockets = new EventEmitter()
  let connection = null
  await context.routeWebSocket('**/*', socket => {
    // Frames flow to and from the real daemon untouched; the route exists so the
    // reconnect step can close this leg and observe the dashboard opening a new one.
    const daemon = socket.connectToServer()
    if (new URL(socket.url()).origin !== wsOrigin) return
    connection = { client: socket, daemon }
    sockets.emit('socket', connection)
  })

  try {
    const page = await context.newPage()
    const url = new URL('/dashboard/', origin)
    url.searchParams.set('token', token)
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS })
    // Connected = the status text no longer says Disconnected / Connecting (the check the
    // core section uses). The New Session dialog is opened with Ctrl+N, which works with
    // or without a Default session (a daemon without a `claude` binary boots with none).
    try {
      await page.waitForFunction(() => {
        const body = document.body.textContent || ''
        return body.length > 0 && !body.includes('Disconnected') && !body.includes('Connecting...')
      }, undefined, { timeout: STEP_TIMEOUT_MS })
    } catch {
      throw new Error(`timed out after ${STEP_TIMEOUT_MS}ms waiting for the dashboard to connect (no Disconnected / Connecting text)`)
    }

    const conversation = page.getByRole('region', { name: 'Conversation' })
    const assistant = conversation.locator('.msg.assistant')
    const sendButton = page.getByRole('button', { name: 'Send message', exact: true })
    const stopButton = page.getByRole('button', { name: 'Stop generation' })
    const input = page.getByRole('textbox', { name: 'Message input' })

    async function send(text) {
      await input.fill(text)
      await sendButton.click()
    }
    // Idle = the composer offers Send again (not Stop). Busy = Stop is offered.
    const untilIdle = (what, timeout) => until(`${what} and the session to return to idle (Send button)`, sendButton, 'visible', timeout)

    // ---- Check 1: the daemon offers the scripted provider ----
    await page.keyboard.press('Control+n')
    const dialog = page.getByRole('dialog', { name: 'New Session' })
    await until('the New Session dialog', dialog)
    const providerSelect = dialog.getByLabel('Select provider')
    await until('the provider picker', providerSelect)
    const offered = await providerSelect.locator(`option[value="${SCRIPTED_PROVIDER}"]`).count()
    if (offered === 0) {
      if (requireScripted) {
        recordFail('Scripted provider offered',
          `${SCRIPTED_PROVIDER} expected (SMOKE_REQUIRE_SCRIPTED) but the New Session dialog does not offer it`)
        return { ran, skipped: false }
      }
      log(`  (provider ${SCRIPTED_PROVIDER} not offered — daemon was not started with the scripted agent; skipping scripted turns)`)
      return { ran, skipped: true }
    }
    record('Scripted provider offered', SCRIPTED_PROVIDER)

    // ---- Check 2: a session created with it from the dialog ----
    const sessionName = 'Smoke scripted turns'
    const created = await step('Scripted session created', async () => {
      await dialog.getByLabel('Session name').fill(sessionName)
      await providerSelect.selectOption(SCRIPTED_PROVIDER)
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      const tab = page.getByRole('tab', { selected: true }).filter({ hasText: sessionName })
      // Creating the tab and finishing the agent handshake are separate events.
      await until('the new session tab to be ready (idle)', tab.getByLabel('Session idle — ready for input'))
      await until('the message input', input)
      return sessionName
    })
    if (!created) {
      if (screenshot) await screenshot(page, '20-scripted-session-not-created').catch(() => {})
      return { ran, skipped: false }
    }

    // ---- Check 3: a plain prompt streams a reply and the session returns to idle ----
    await step('Scripted plain turn', async () => {
      const before = await assistant.getByText('Hello world', { exact: true }).count()
      await send(PROMPTS.plain)
      await until('the reply "Hello world"', assistant.getByText('Hello world', { exact: true }).nth(before))
      await untilIdle('the reply arrived')
      const after = await assistant.getByText('Hello world', { exact: true }).count()
      if (after !== before + 1) throw new Error(`expected one new "Hello world" reply, saw ${after - before}`)
      return 'reply streamed, session idle'
    })

    // ---- Check 4: a tool call shows a tool card whose result is there when expanded ----
    await step('Scripted tool card', async () => {
      const bubbles = conversation.locator('[data-testid^="tool-bubble-"]')
      const before = await bubbles.count()
      await send(PROMPTS.tool)
      const bubble = bubbles.nth(before)
      await until('a new tool card', bubble)
      const name = (await bubble.locator('.tool-name').innerText()).trim()
      // The ACP provider names a tool by its `kind` ("read"), which the card capitalises.
      if (!/^read$/i.test(name)) throw new Error(`tool card is named "${name}", expected the tool's name "Read"`)
      await bubble.click()
      await until('the expanded tool result "file contents"', bubble.locator('.tool-result', { hasText: 'file contents' }))
      await until('the closing reply "Done."', assistant.getByText('Done.', { exact: true }))
      await untilIdle('the tool turn ended')
      return `card "${name}", result shown when expanded`
    })

    // ---- Check 5: a permission prompt; Approve lets the turn finish ----
    const permission = page.getByTestId('permission-prompt')
    await step('Scripted permission Approve', async () => {
      if (await permission.count() !== 0) throw new Error('a permission card was already on screen before the prompt')
      await send(PROMPTS.approve)
      await until('the permission card', permission.first())
      await permission.first().locator('.btn-allow').click()
      await until('the approved turn\'s result "PERMISSION_RESULT:allow-once"', assistant.getByText('PERMISSION_RESULT:allow-once', { exact: true }))
      await untilIdle('the approved turn ended')
      return 'card shown, Approve finished the turn'
    })

    // ---- Check 6: a second prompt; Deny ends the turn with the denial shown ----
    await step('Scripted permission Deny', async () => {
      const before = await permission.count()
      await send(PROMPTS.deny)
      await until('the second permission card', permission.nth(before))
      await permission.nth(before).locator('.btn-deny').click()
      await until('the denied turn\'s result "PERMISSION_RESULT:reject-once"', assistant.getByText('PERMISSION_RESULT:reject-once', { exact: true }))
      await untilIdle('the denied turn ended')
      return 'Deny ended the turn with the denial shown'
    })

    // ---- Check 7: a held turn shows busy; Stop ends it; the session is usable again ----
    await step('Scripted Stop', async () => {
      await send(PROMPTS.hold)
      // WAITING comes from the fixture once it has the prompt and waits for the cancel,
      // so Stop cannot race the agent's start-up (a cancel sent earlier is ignored).
      await until('the held turn to be under way (the agent\'s WAITING reply)', assistant.getByText('WAITING', { exact: true }))
      await until('the Stop button while the turn is held', stopButton)
      await stopButton.click()
      await until('Stop to end the held turn (Stop button gone)', stopButton, 'hidden')
      await untilIdle('Stop ended the turn')
      const before = await assistant.getByText('Hello world', { exact: true }).count()
      await send(PROMPTS.plain)
      await until('a reply after Stop', assistant.getByText('Hello world', { exact: true }).nth(before))
      await untilIdle('the post-Stop reply arrived')
      return 'Stop ended the held turn, next prompt answered'
    })

    // ---- Check 8: a reply that streams across a dropped connection ----
    await step('Scripted reply across a reconnect', async () => {
      const chunks = conversation.locator('.msg.assistant', { hasText: 'CHUNK-' })
      if (await chunks.count() !== 0) throw new Error('a CHUNK- reply was already on screen before the prompt')
      await send(PROMPTS.stream)
      await until('the stream to be under way (CHUNK-03 on screen)', conversation.locator('.msg.assistant', { hasText: 'CHUNK-03' }).first(), 'visible', STREAM_TIMEOUT_MS)
      await until('the turn to be busy mid-stream (Stop button)', stopButton)
      // Drop the dashboard's connection while the reply is still arriving. Closing both
      // legs of the proxied socket is what the daemon sees as a closed WebSocket.
      if (!connection) throw new Error('no proxied daemon socket was recorded to drop')
      const dropped = connection
      const close = { code: 4000, reason: 'smoke reconnect' }
      const replacement = once(sockets, 'socket', { signal: AbortSignal.timeout(RECONNECT_TIMEOUT_MS) })
        .then(([c]) => c, () => { throw new Error(`the dashboard did not open a new connection within ${RECONNECT_TIMEOUT_MS}ms of the drop`) })
      dropped.client.close(close)
      dropped.daemon.close(close)
      const next = await replacement
      if (next === dropped) throw new Error('the dashboard reused the dropped connection')
      await until(`the last chunk (CHUNK-${STREAM_CHUNKS}) after the reconnect`,
        conversation.locator('.msg.assistant', { hasText: `CHUNK-${STREAM_CHUNKS}` }).first(), 'visible', STREAM_TIMEOUT_MS)
      await untilIdle('the stream ended', STREAM_TIMEOUT_MS)
      const text = (await chunks.allInnerTexts()).join('\n')
      const seen = [...text.matchAll(/CHUNK-(\d+)/g)].map(m => Number(m[1]))
      const expected = Array.from({ length: STREAM_CHUNKS }, (_, i) => i + 1)
      if (JSON.stringify(seen) !== JSON.stringify(expected)) {
        throw new Error(`expected chunks ${expected.join(',')} exactly once and in order, saw ${seen.join(',') || 'none'}`)
      }
      return `reconnected, all ${STREAM_CHUNKS} chunks once and in order, session idle`
    })

    if (screenshot) await screenshot(page, '21-scripted-turns-end').catch(() => {})
    return { ran, skipped: false }
  } catch (e) {
    recordFail('Scripted turns', e.message)
    return { ran, skipped: false }
  } finally {
    await context.close().catch(() => {})
    log(`  (scripted turns: ${ran} check(s) in ${((Date.now() - started) / 1000).toFixed(1)}s)`)
  }
}
