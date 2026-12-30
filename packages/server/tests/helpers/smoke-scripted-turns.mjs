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
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSmokeErrors } from './smoke-errors.mjs'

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

// The agent streams "Partial answer" and then waits for this file to exist before it exits
// with the prompt unanswered (#9793): the harness creates it once it has seen the queue
// it needs, so the exit never races the browser. The fixture's own 60 s cap is only a safety net.
export const exitPrompt = (file) => `Smoke exit turn EXIT_WHEN_FILE:${Buffer.from(file, 'utf8').toString('base64url')}`

// The follow-ups the exit check queues behind the dying turn; the middle one is cancelled by hand.
export const EXIT_FOLLOW_UPS = ['Smoke queued one', 'Smoke queued two (cancelled by hand)', 'Smoke queued three']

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
  'Scripted agent exit with queued follow-ups',
]

const STEP_TIMEOUT_MS = 10_000
// Ten chunks 500 ms apart is about five seconds; the rest is reconnect and replay.
const STREAM_TIMEOUT_MS = 30_000
const RECONNECT_TIMEOUT_MS = 20_000

/**
 * Wait for a locator state. A timeout says WHAT was awaited; any other failure (a locator
 * that matched two elements, a detached element) keeps the first line of its own error.
 */
async function until(description, locator, state = 'visible', timeout = STEP_TIMEOUT_MS) {
  try {
    await locator.waitFor({ state, timeout })
  } catch (e) {
    if (e && e.name === 'TimeoutError') throw new Error(`timed out after ${timeout}ms waiting for ${description}`)
    throw new Error(`while waiting for ${description}: ${String(e && e.message).split('\n')[0]}`)
  }
}

// What the New Session dialog offers before the daemon's provider list reaches the
// dashboard (CreateSessionModal's fallback branch). Any other option means the list
// the daemon sent in `auth_bootstrap` has arrived.
// (smoke-test-floor.test.js pins this list to the options in CreateSessionModal.tsx.)
export const FALLBACK_PROVIDERS = ['claude-sdk', 'claude-cli']
const PROVIDER_LIST_TIMEOUT_MS = 10_000
const PROVIDER_LIST_POLL_MS = 100
const DIALOG_ATTEMPT_MS = 3_000

/**
 * Has the daemon's own provider list reached the dialog? True when the scripted provider
 * is listed, or when anything other than the built-in fallback options is. An empty list,
 * or a subset of the fallback, means the list has not arrived (or holds nothing more).
 * Pure so it can be unit-tested without a browser.
 * @param {string[]} values option values of the provider picker
 * @param {string[]} fallback the options the dialog shows before the list arrives
 * @param {string} scripted the scripted provider's id
 */
export function providerListArrived(values, fallback, scripted) {
  return values.includes(scripted) || values.some(v => v && !fallback.includes(v))
}

/**
 * Poll `read` (the picker's option values) until providerListArrived or the bound.
 * Returns the last values read and whether the list arrived. The clock and the sleep
 * are injectable so a test never waits in real time.
 */
export async function waitForProviderList(read, { fallback, scripted, timeoutMs, intervalMs = PROVIDER_LIST_POLL_MS, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const deadline = now() + timeoutMs
  for (;;) {
    const values = (await read()).filter(Boolean)
    if (providerListArrived(values, fallback, scripted)) return { values, arrived: true }
    if (now() >= deadline) return { values, arrived: false }
    await sleep(intervalMs)
  }
}

/**
 * Run the section.
 * @param {object} o
 * @param {import('playwright').Browser} o.browser
 * @param {Array<{channel: string, message: string}>} [o.browserErrors] shared smoke error log
 * @param {string} o.origin  daemon origin, e.g. http://127.0.0.1:9123
 * @param {string} o.token   API token (goes in the dashboard URL only)
 * @param {boolean} o.requireScripted  a missing scripted provider is a failure, not a skip
 * @param {(name: string, detail?: string) => void} o.pass
 * @param {(name: string, detail?: string) => void} o.fail
 * @param {(msg: string) => void} o.log
 * @param {(page: object, name: string) => Promise<string>} [o.screenshot]
 * @param {number} [o.providerListTimeoutMs] bound of the provider-list wait (tests shorten it)
 * @returns {Promise<{ran: number, skipped: boolean}>}
 */
export async function runScriptedTurns({ browser, browserErrors = [], origin, token, requireScripted, pass, fail, log, screenshot, providerListTimeoutMs = PROVIDER_LIST_TIMEOUT_MS }) {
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

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', colorScheme: 'dark' })
  collectSmokeErrors(context, browserErrors)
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
    // Connected = the footer's status dot carries its `connected` class. That element exists
    // only once the app has rendered AND the socket is authenticated (a bare "no
    // Disconnected text" wait is satisfied by the page's whitespace before React renders).
    await until('the dashboard to connect (footer status dot "connected")', page.locator('.footer-status-dot.connected'), 'attached')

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
    // Ctrl+N works with or without a Default session (the "Create new session" button
    // exists only with one). The dashboard is up (above), but a keypress is still only a
    // request: press again until the dialog is there, so a lost press cannot decide anything.
    const dialog = page.getByRole('dialog', { name: 'New Session' })
    for (let attempt = 1; ; attempt++) {
      await page.keyboard.press('Control+n')
      try {
        await dialog.waitFor({ state: 'visible', timeout: DIALOG_ATTEMPT_MS })
        break
      } catch {
        if (attempt >= 3) throw new Error(`the New Session dialog did not open after ${attempt} Ctrl+N presses`)
      }
    }
    const providerSelect = dialog.getByLabel('Select provider')
    await until('the provider picker', providerSelect)
    // The daemon's provider list arrives in `auth_bootstrap`, after the post-auth burst.
    // Until it does the picker shows only its fallback options, so "smoke-acp is missing"
    // means nothing yet. Wait, bounded, for the daemon's own list (or the scripted option).
    // Required and lenient modes wait the same, so a slow daemon is never a silent skip.
    const { values: listed } = await waitForProviderList(
      () => providerSelect.locator('option').evaluateAll(opts => opts.map(o => o.value)),
      { fallback: FALLBACK_PROVIDERS, scripted: SCRIPTED_PROVIDER, timeoutMs: providerListTimeoutMs })
    if (!listed.includes(SCRIPTED_PROVIDER)) {
      if (requireScripted) {
        recordFail('Scripted provider offered',
          `${SCRIPTED_PROVIDER} expected (SMOKE_REQUIRE_SCRIPTED) but the New Session dialog lists only: ${listed.join(', ') || 'nothing'}` +
          (listed.every(v => FALLBACK_PROVIDERS.includes(v)) ? ` (the dialog still lists only its built-in options after ${providerListTimeoutMs}ms, so either the daemon's provider list did not arrive or the daemon registers nothing else)` : ''))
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
      // The page must come back to THIS session. With another session first (CI's Default
      // session is on a different provider) that only happens through the per-device
      // active-session preference, so assert it before reading anything.
      await until(`the scripted session "${sessionName}" to be the selected tab after the reconnect`,
        page.getByRole('tab', { selected: true }).filter({ hasText: sessionName }), 'visible', RECONNECT_TIMEOUT_MS)
      await until(`the last chunk (CHUNK-${STREAM_CHUNKS}) after the reconnect`,
        conversation.locator('.msg.assistant', { hasText: `CHUNK-${STREAM_CHUNKS}` }).first(), 'visible', STREAM_TIMEOUT_MS)
      await untilIdle('the stream ended', STREAM_TIMEOUT_MS)
      const expected = Array.from({ length: STREAM_CHUNKS }, (_, i) => i + 1)
      const readChunks = async () => {
        const text = (await chunks.allInnerTexts()).join('\n')
        return [...text.matchAll(/CHUNK-(\d+)/g)].map(m => Number(m[1]))
      }
      const scriptedTab = page.getByRole('tab', { selected: true }).filter({ hasText: sessionName })
      const verify = async when => {
        if (await scriptedTab.count() !== 1) throw new Error(`${when}: the scripted session is not the selected tab`)
        const seen = await readChunks()
        if (JSON.stringify(seen) !== JSON.stringify(expected)) {
          throw new Error(`${when}: expected chunks ${expected.join(',')} exactly once and in order, saw ${seen.join(',') || 'none'}`)
        }
      }
      await verify('when the stream ended')
      // A replay that lands after the stream looks finished would be missed above. A later
      // turn's reply is a condition that proves earlier frames were processed: look again.
      const helloBefore = await assistant.getByText('Hello world', { exact: true }).count()
      await send(PROMPTS.plain)
      await until('a reply to a later turn', assistant.getByText('Hello world', { exact: true }).nth(helloBefore))
      await untilIdle('the later turn ended')
      await verify('after a later turn')
      return `reconnected to the same session, all ${STREAM_CHUNKS} chunks once and in order, again after a later turn`
    })

    // ---- Check 9: the agent exits mid-turn with follow-ups queued (#9793) ----
    // LAST: the session's agent is gone afterwards. Two follow-ups stay queued and one is
    // cancelled by hand (it just disappears). When the agent exits the daemon drops the
    // other two: the transcript must keep a "Not sent" notice naming both, on this page
    // and on a second page viewing the same session, and none of it may name the cancelled one.
    await step('Scripted agent exit with queued follow-ups', async () => {
      const second = await context.newPage()
      const exitDir = mkdtempSync(join(tmpdir(), 'chroxy-smoke-exit with space-'))
      try {
        const url2 = new URL('/dashboard/', origin)
        url2.searchParams.set('token', token)
        await second.goto(url2.href, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS })
        await until('the second page to connect', second.locator('.footer-status-dot.connected'), 'attached')
        await until('the second page to show the scripted session', second.getByRole('tab', { selected: true }).filter({ hasText: sessionName }), 'visible', RECONNECT_TIMEOUT_MS)
        const secondConversation = second.getByRole('region', { name: 'Conversation' })

        const exitFile = join(exitDir, 'exit-now')
        await send(exitPrompt(exitFile))
        await until('the dying turn to be under way ("Partial answer")', assistant.getByText('Partial answer').last())
        await until('the Stop button while the turn is under way', stopButton)
        const [one, two, three] = EXIT_FOLLOW_UPS
        for (const text of EXIT_FOLLOW_UPS) {
          await input.fill(text)
          await page.getByRole('button', { name: 'Send follow-up', exact: true }).click()
          await until(`"${text}" to show as queued`, conversation.locator('.msg.user', { hasText: text }).locator('[data-testid^="msg-queued-"]').first())
        }
        // The owner cancels the middle one: its bubble goes, with no notice.
        const middle = conversation.locator('.msg.user', { hasText: two })
        await middle.locator('.msg-queued-cancel').click()
        await until('the hand-cancelled follow-up to disappear', middle, 'detached')
        // The daemon must have processed the cancel too: the other two are still queued and the
        // cancelled one is gone, so the agent is told to exit only now.
        const queuedLabels = (where) => where.locator('.msg-queued-label', { hasText: /^Queued$/ })
        await until('the first and third follow-ups to still show as queued', queuedLabels(conversation).nth(1))
        if (await queuedLabels(conversation).count() !== 2) throw new Error('expected exactly 2 follow-ups still queued before the agent exits')
        await until('the hand-cancelled follow-up to disappear on the second page', secondConversation.locator('.msg.user', { hasText: two }), 'detached')
        await until('the second page to show the two remaining follow-ups as queued', queuedLabels(secondConversation).nth(1))
        if (await queuedLabels(secondConversation).count() !== 2) throw new Error('expected exactly 2 follow-ups still queued on the second page before the agent exits')
        writeFileSync(exitFile, 'exit')
        // The agent exits as soon as it sees the file.
        const verifyTranscript = async (where, label) => {
          const n = where.getByText(/^Not sent .* the session could not send 2 queued messages/)
          await until(`${label} to show the "Not sent" notice for 2 messages`, n.first(), 'visible', 40_000)
          const text = (await n.first().innerText()).trim()
          if (!text.includes(`\u201c${one}\u201d`) || !text.includes(`\u201c${three}\u201d`)) throw new Error(`${label}: the notice does not name both follow-ups: ${text}`)
          if (text.includes('cancelled by hand')) throw new Error(`${label}: the notice names the follow-up the owner cancelled: ${text}`)
          if (/stop/i.test(text)) throw new Error(`${label}: the notice talks about Stop: ${text}`)
          if (await n.count() !== 1) throw new Error(`${label}: expected exactly one notice`)
          const marked = await where.locator('[data-testid^="msg-not-sent-"]').count()
          if (marked !== 2) throw new Error(`${label}: expected 2 bubbles marked "Not sent", saw ${marked}`)
          if (await where.locator('[data-testid^="msg-queued-"]').count() !== 0) throw new Error(`${label}: a follow-up still shows as queued`)
          if (await where.locator('.msg.user', { hasText: two }).count() !== 0) throw new Error(`${label}: the hand-cancelled follow-up is back`)
          return text
        }
        const text = await verifyTranscript(conversation, 'this page')
        await verifyTranscript(secondConversation, 'the second page')
        if (screenshot) {
          await screenshot(page, '22-agent-exit-not-sent-notice').catch(() => {})
          await screenshot(second, '23-agent-exit-not-sent-notice-second-page').catch(() => {})
        }
        return text
      } finally {
        await second.close().catch(() => {})
        rmSync(exitDir, { recursive: true, force: true })
      }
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
