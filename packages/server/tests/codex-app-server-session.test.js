import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, utimesSync, symlinkSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname, basename } from 'path'
import { EventEmitter } from 'node:events'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { OWNER_PID_FILE } from '../src/utils/stale-session-dirs.js'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'
import { CodexAppServerClient } from '../src/codex-app-server-client.js'
import { CodexSession, CODEX_DEFAULT_SANDBOX } from '../src/codex-session.js'
import {
  applyCodexCatalog,
  parseModelListResult,
  stampContextWindows,
  _resetCodexCatalogForTests,
} from '../src/codex-model-catalog.js'
// #7729 — importing providers.js REGISTERS the codex models registry. Without
// it `getRegistryForProvider('codex')` falls through to the default Claude
// registry and the context-window assertions below would be testing the wrong
// registry (and passing for the wrong reason).
import '../src/providers.js'
import { getRegistryForProvider, DEFAULT_CONTEXT_WINDOW } from '../src/models.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'

// #7766 — a trimmed `model/list` answer, enough to put the catalog module in
// its POPULATED state. Not one id is in the hand-maintained seed, so an
// allowlist that came from anywhere but the catalog is visibly wrong.
const DELEGATION_MODEL_LIST = Object.freeze({
  data: [{ id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', isDefault: true }],
  nextCursor: null,
})

{
  // Control for the comment above (#7766), mirroring the sibling in
  // codex-model-validation.test.js. Without it, adding `gpt-6-astra` to the
  // hand-maintained seed would make "came from the catalog" and "came from the
  // seed" indistinguishable here while the comment still claimed otherwise.
  const seedIds = CodexSession.getFallbackModels().map((m) => m.id)
  assert.ok(seedIds.length > 0, 'the seed must be non-empty, or the disjointness control asserts nothing')
  const fixtureIds = DELEGATION_MODEL_LIST.data.map((m) => m.id)
  assert.deepEqual(seedIds.filter((id) => fixtureIds.includes(id)), [],
    'the fixture must share no id with the seed, or "came from the catalog" is untestable')
}

// #6605 Phase 1 — the codex app-server DRIVING layer. These pin the JSON-RPC
// transport routing and the app-server-notification → Chroxy-event mapping
// WITHOUT spawning a real `codex app-server` (the live end-to-end round-trip is
// validated separately).

function mkSession(extraOpts = {}) {
  const sk = mkdtempSync(join(tmpdir(), 'chroxy-cas-'))
  const s = new CodexAppServerSession({ cwd: '/tmp', skillsDir: sk, repoSkillsDir: null, ...extraOpts })
  return { s, cleanup: () => rmSync(sk, { recursive: true, force: true }) }
}
function capture(s, events) {
  const out = []
  events.forEach((e) => s.on(e, (p) => out.push([e, p])))
  return out
}

describe('CodexAppServerClient (JSON-RPC transport)', () => {
  it('resolves a pending request when its response arrives', async () => {
    const c = new CodexAppServerClient({})
    c._child = { stdin: { write: () => {} } } // stub the writer, no real child
    const p = c.request('initialize', {})
    c._dispatch({ jsonrpc: '2.0', id: 1, result: { ok: true } })
    assert.deepEqual(await p, { ok: true })
  })

  it('rejects a pending request on an error response', async () => {
    const c = new CodexAppServerClient({})
    c._child = { stdin: { write: () => {} } }
    const p = c.request('x', {})
    c._dispatch({ jsonrpc: '2.0', id: 1, error: { message: 'boom' } })
    await assert.rejects(p, /boom/)
  })

  it('emits serverRequest for a server→client request (approval)', () => {
    const c = new CodexAppServerClient({})
    let got = null
    c.on('serverRequest', (r) => (got = r))
    c._dispatch({ jsonrpc: '2.0', id: 7, method: 'item/commandExecution/requestApproval', params: { reason: 'x' } })
    assert.equal(got.id, 7)
    assert.match(got.method, /requestApproval/)
  })

  it('emits notification for a server notification (no id)', () => {
    const c = new CodexAppServerClient({})
    let got = null
    c.on('notification', (n) => (got = n))
    c._dispatch({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: 't' } } })
    assert.equal(got.method, 'turn/started')
  })

  it('buffers newline-delimited JSON split across stdout chunks', () => {
    const c = new CodexAppServerClient({})
    const notes = []
    c.on('notification', (n) => notes.push(n.method))
    c._onData('{"jsonrpc":"2.0","method":"a"}\n{"jsonrpc":"2.0","meth')
    c._onData('od":"b"}\n')
    assert.deepEqual(notes, ['a', 'b'])
  })

  it('parses CRLF-framed lines (a trailing \\r does not break JSON.parse) (#6606)', () => {
    const c = new CodexAppServerClient({})
    const notes = []
    c.on('notification', (n) => notes.push(n.method))
    c._onData('{"jsonrpc":"2.0","method":"crlf"}\r\n')
    assert.deepEqual(notes, ['crlf'])
  })

  it('rejects all in-flight requests on kill()', async () => {
    const c = new CodexAppServerClient({})
    c._child = { stdin: { write: () => {} } }
    const p = c.request('x', {})
    c.kill()
    await assert.rejects(p, /killed/)
  })
})

describe('CodexAppServerSession — app-server → Chroxy event mapping', () => {
  it('maps agentMessage deltas to a single stream_start + stream_delta stream', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_delta'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/agentMessage/delta', params: { delta: 'Hi' } })
    s._onNotification({ method: 'item/agentMessage/delta', params: { delta: '!' } })
    assert.deepEqual(ev.map(([e]) => e), ['stream_start', 'stream_delta', 'stream_delta'])
    assert.equal(ev[1][1].delta, 'Hi')
    assert.equal(ev[1][1].messageId, 'm1')
    cleanup()
  })

  it('maps a commandExecution item to tool_start / tool_result', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_start', 'tool_result'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'c1', command: 'echo hi', cwd: '/tmp' } } })
    s._onNotification({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c1', aggregatedOutput: 'hi\n' } } })
    assert.equal(ev[0][0], 'tool_start')
    assert.equal(ev[0][1].tool, 'shell')
    assert.equal(ev[0][1].input.command, 'echo hi')
    assert.equal(ev[1][0], 'tool_result')
    assert.equal(ev[1][1].result, 'hi\n')
    assert.equal(ev[1][1].toolUseId, 'c1')
    cleanup()
  })

  // #6684 part 4 — connector tool EXECUTIONS (mcpToolCall items) surface in the
  // transcript as tool_start/tool_result, like commandExecution/fileChange.
  it('maps an mcpToolCall item to tool_start / tool_result (server/tool label + content)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_start', 'tool_result'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({
      method: 'item/started',
      params: { item: { type: 'mcpToolCall', id: 't1', server: 'github', tool: 'create_issue', arguments: { title: 'x' } } },
    })
    s._onNotification({
      method: 'item/completed',
      params: {
        item: {
          type: 'mcpToolCall',
          id: 't1',
          status: 'completed',
          result: { content: [{ type: 'text', text: 'issue #42 created' }] },
        },
      },
    })
    assert.equal(ev[0][0], 'tool_start')
    assert.equal(ev[0][1].tool, 'github/create_issue')
    assert.equal(ev[0][1].toolUseId, 't1')
    assert.equal(ev[0][1].input.server, 'github')
    assert.equal(ev[0][1].input.tool, 'create_issue')
    assert.deepEqual(ev[0][1].input.arguments, { title: 'x' })
    assert.equal(ev[1][0], 'tool_result')
    assert.equal(ev[1][1].toolUseId, 't1')
    assert.equal(ev[1][1].result, 'issue #42 created')
    assert.equal(ev[1][1].truncated, false)
    cleanup()
  })

  it('a failed mcpToolCall surfaces the error message as the result text AND flags isError (#6712)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_result'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/started', params: { item: { type: 'mcpToolCall', id: 't2', server: 'db', tool: 'query' } } })
    s._onNotification({
      method: 'item/completed',
      params: { item: { type: 'mcpToolCall', id: 't2', status: 'failed', error: { message: 'connection refused' } } },
    })
    // #6712: isError now round-trips the wire so clients can style the failure.
    assert.equal(ev[0][1].result, 'connection refused')
    assert.equal(ev[0][1].isError, true)
    cleanup()
  })

  it('a successful mcpToolCall flags isError false', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_result'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/started', params: { item: { type: 'mcpToolCall', id: 't3', server: 'db', tool: 'query' } } })
    s._onNotification({
      method: 'item/completed',
      params: { item: { type: 'mcpToolCall', id: 't3', status: 'completed', result: { content: [{ type: 'text', text: 'ok' }] } } },
    })
    assert.equal(ev[0][1].isError, false)
    cleanup()
  })

  it('mcpToolCall label degrades gracefully (tool-only, then generic mcp)', () => {
    const { s, cleanup } = mkSession()
    assert.equal(s._mcpToolLabel({ tool: 'lonely_tool' }), 'lonely_tool')
    assert.equal(s._mcpToolLabel({ server: 'srv' }), 'srv')
    assert.equal(s._mcpToolLabel({}), 'mcp')
    assert.equal(s._mcpToolLabel({ server: ' gh ', tool: ' t ' }), 'gh/t')
    cleanup()
  })

  it('mcpToolCall result joins multiple content parts and marks non-text parts', () => {
    const { s, cleanup } = mkSession()
    const { result, truncated } = s._summarizeMcpResult({
      status: 'completed',
      result: { content: [{ type: 'text', text: 'line one' }, { type: 'image', data: '…' }, { type: 'text', text: 'line two' }] },
    })
    assert.equal(result, 'line one\n[image]\nline two')
    assert.equal(truncated, false)
    cleanup()
  })

  it('mcpToolCall falls back to structuredContent, then status, and caps huge output via the truncated flag', () => {
    const { s, cleanup } = mkSession()
    // structuredContent fallback when there is no content array
    const structured = s._summarizeMcpResult({ status: 'completed', result: { structuredContent: { ok: true } } })
    assert.equal(structured.result, '{"ok":true}')
    assert.equal(structured.truncated, false)
    // status fallback when there is nothing renderable (result {} or null)
    assert.equal(s._summarizeMcpResult({ status: 'completed', result: {} }).result, 'completed')
    assert.equal(s._summarizeMcpResult({ status: 'completed', result: null }).result, 'completed')
    // cap: a >10k text result is sliced to the cap and flagged truncated (no
    // in-band marker — the wire `truncated` field carries the signal, #6684).
    const huge = 'x'.repeat(20_000)
    const capped = s._summarizeMcpResult({ status: 'completed', result: { content: [{ type: 'text', text: huge }] } })
    assert.equal(capped.result.length, 10_000, 'sliced to MAX_MCP_RESULT_CHARS')
    assert.equal(capped.truncated, true, 'truncated flag set')
    cleanup()
  })

  it('an orphan mcpToolCall tool_start is swept with a synthetic tool_result at turn end', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'item/started', params: { item: { type: 'mcpToolCall', id: 'orphan-mcp', server: 'x', tool: 'y' } } })
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 1 } } })
    assert.ok(ev.some(([, p]) => p.toolUseId === 'orphan-mcp'), 'orphan mcpToolCall got a synthetic tool_result')
    cleanup()
  })

  it('turn/completed emits stream_end + result and clears busy', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_end', 'result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 42 } } })
    assert.deepEqual(ev.map(([e]) => e), ['stream_end', 'result'])
    assert.equal(ev[1][1].duration, 42)
    assert.equal(s._isBusy, false, 'busy cleared after turn')
    assert.equal(s._activeTurn, null, 'active turn cleared')
    cleanup()
  })

  it('a short agentMessage with no prior deltas still emits its text (fallback)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_delta'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'short' } } })
    assert.deepEqual(ev.map(([e, p]) => [e, p.delta]), [['stream_start', undefined], ['stream_delta', 'short']])
    cleanup()
  })

  it('ignores the userMessage echo item (no spurious events)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_delta', 'tool_start', 'tool_result'])
    s._activeTurn = { messageId: 'm1', turnId: null, didStreamStart: false }
    s._onNotification({ method: 'item/started', params: { item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] } } })
    s._onNotification({ method: 'item/completed', params: { item: { type: 'userMessage', id: 'u1' } } })
    assert.equal(ev.length, 0, 'the input echo produces no Chroxy events')
    cleanup()
  })
})

describe('CodexAppServerSession — lifecycle guards', () => {
  it('sendMessage while busy enqueues instead of starting a turn', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      let queued = null
      s.on('message_queued', (p) => (queued = p))
      s._isBusy = true
      await s.sendMessage('hello')
      assert.ok(queued, 'busy send on a ready session was queued')
      assert.equal(calls.some(([method]) => method === 'turn/start'), false)
    } finally { await s.destroy(); cleanup() }
  })

  it('sendMessage before start() emits a not-started error', async () => {
    const { s, cleanup } = mkSession()
    let err = null
    s.on('error', (e) => (err = e))
    await s.sendMessage('hello')
    assert.match(err.message, /not started/)
    cleanup()
  })

  it('prepends the skills prefix on the FIRST turn only, and the current model (#6606)', async () => {
    const { s, cleanup } = mkSession()
    s._processReady = true
    s._threadId = 't'
    s.model = 'gpt-5-codex'
    const captured = []
    s._client = { request: async (_m, p) => { captured.push(p); return { turn: { id: 'tt' } } } }
    s._buildCombinedSkillsPrefix = () => 'SKILLZ'
    await s.sendMessage('hello')
    s._isBusy = false // simulate turn completion so the next send isn't queued
    s._activeTurn = null
    await s.sendMessage('again')
    assert.match(captured[0].input[0].text, /SKILLZ[\s\S]*hello/, 'first turn carries the skills prefix')
    assert.equal(captured[0].model, 'gpt-5-codex', 'turn/start carries the current model')
    assert.equal(captured[1].input[0].text, 'again', 'second turn has no skills prefix')
    cleanup()
  })

  it('capabilities: streaming + modelSwitch on, approvals surfaced (Phase 2)', () => {
    const c = CodexAppServerSession.capabilities
    assert.equal(c.permissions, true)
    assert.equal(c.inProcessPermissions, true)
    assert.equal(c.streaming, true)
    assert.equal(c.modelSwitch, true)
  })

  it('delegates codex provider identity to CodexSession statics', () => {
    assert.equal(CodexAppServerSession.providerName, 'codex')
    assert.equal(CodexAppServerSession.apiKeyEnv, 'OPENAI_API_KEY')
    assert.ok(CodexAppServerSession.resolvedBinary, 'resolvedBinary delegates')
    // #7727 — getAllowedModels is TRI-STATE (catalog ids, else null =
    // unrestricted), so `Array.isArray` is no longer the invariant; the
    // DELEGATION is.
    //
    // #7766 — and the delegation has to be asserted in a state where the two
    // sides are DISTINGUISHABLE. This file applies no catalog, so both answers
    // were `null` and `deepEqual(null, null)` stayed green even with the
    // delegation replaced by `return null` — strictly WEAKER than the
    // `Array.isArray` check it replaced, under a comment claiming it caught
    // that failure "in BOTH catalog states" (docs/false-safety-guards.md: a
    // check satisfied for the wrong reason). Both states are now actually
    // driven, populated first.
    try {
      const applied = applyCodexCatalog(
        stampContextWindows(parseModelListResult(DELEGATION_MODEL_LIST), new Map()))
      assert.equal(applied, true, 'the fixture must land, or the populated case proves nothing')
      const ids = CodexSession.getAllowedModels()
      assert.ok(Array.isArray(ids) && ids.length > 0,
        'control: with a catalog in hand the answer must be a non-empty array, not null')
      assert.deepEqual(CodexAppServerSession.getAllowedModels(), ids)
    } finally {
      _resetCodexCatalogForTests()
    }
    // ...and the unrestricted state, where both sides are null by contract.
    assert.equal(CodexSession.getAllowedModels(), null, 'control: the catalog reset must have taken')
    assert.deepEqual(CodexAppServerSession.getAllowedModels(), CodexSession.getAllowedModels())
  })
})

describe('CodexAppServerSession — crash / stop paths (#6607)', () => {
  it('a NORMAL completion disarms intentional-stop so a LATER failure reports as error (#6606 C1)', () => {
    const { s, cleanup } = mkSession()
    // interrupt() armed the intentional-stop flag, but the turn then finished cleanly.
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s.markIntentionalStop()
    s._onNotification({ method: 'turn/completed', params: { turn: {} } })
    // A subsequent GENUINE failure must surface as `error`, not a stale `stopped`.
    const ev = capture(s, ['error', 'stopped'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm2', turnId: 't2', didStreamStart: false }
    s._failTurn('genuine failure')
    assert.deepEqual(ev.map(([e]) => e), ['error'], 'later failure is error, not a stale stopped')
    cleanup()
  })

  it('client exit during a turn fails the turn and clears busy', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s._onClientExit({ code: 1, signal: null })
    assert.equal(ev[0][0], 'error')
    assert.match(ev[0][1].message, /exited/)
    assert.equal(s._isBusy, false, 'busy cleared after client exit mid-turn')
    assert.equal(s._processReady, false, 'session marked not-ready')
    cleanup()
  })

  it('an error notification during a turn fails the turn', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s._onNotification({ method: 'error', params: { message: 'boom' } })
    assert.equal(ev[0][0], 'error')
    assert.equal(s._isBusy, false, 'busy cleared on error')
    cleanup()
  })

  it('an intentional interrupt that then fails reports stopped (not error)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error', 'stopped'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s.markIntentionalStop()
    s._failTurn('interrupted')
    assert.deepEqual(ev.map(([e]) => e), ['stopped'], 'intentional stop surfaces as stopped')
    cleanup()
  })

  it('orphan tool_start is swept with a synthetic tool_result at turn end', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    // a tool starts but never completes before the turn ends
    s._onNotification({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'orphan', command: 'sleep 999', cwd: '/tmp' } } })
    s._onNotification({ method: 'turn/completed', params: { turn: {} } })
    assert.ok(ev.some(([, p]) => p.toolUseId === 'orphan'), 'orphan tool_start got a synthetic tool_result')
    cleanup()
  })
})

describe('CodexAppServerSession — transient stream reconnect (#6623)', () => {
  // The `error` notification codex emits WHILE its OWN retry loop re-establishes a
  // dropped response stream — commonly right after a permission / escalation
  // round-trip stalls a shell turn. params.error.message is `Reconnecting... N/5`
  // and codexErrorInfo carries responseStreamDisconnected (the exact shape from the
  // #6623 report). This is a retry-in-progress, NOT a terminal failure.
  const reconnectParams = (attempt = 2, max = 5) => ({
    error: {
      message: `Reconnecting... ${attempt}/${max}`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      additionalDetails: 'stream disconnected before completion: failed to send websocket frame',
    },
  })

  it('a Reconnecting responseStreamDisconnected error keeps the turn open (does NOT fail it)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error', 'stopped', 'stream_end', 'result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
    // OLD behavior: case 'error' → _failTurn → emits 'error' + clears the turn.
    // NEW: a reconnect-in-progress is suppressed and the in-flight turn is preserved.
    assert.deepEqual(ev.map(([e]) => e), [], 'no error/stopped/stream_end/result for a reconnect-in-progress')
    assert.equal(s._isBusy, true, 'session stays busy while codex reconnects')
    assert.ok(s._activeTurn, 'the in-flight turn is preserved across the reconnect')
    s._clearResultTimeout() // release the re-armed backstop timer
    s._clearReconnectWatchdog() // #6629 — release the reconnect watchdog armed alongside it
    cleanup()
  })

  it('recovers cleanly: after reconnect notifications the turn still completes normally', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error', 'stream_end', 'result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'error', params: reconnectParams(1, 5) })
    s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
    // codex re-establishes the stream and finishes the turn
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 5 } } })
    assert.deepEqual(ev.map(([e]) => e), ['stream_end', 'result'], 'turn completed cleanly, no error surfaced')
    assert.equal(s._isBusy, false, 'busy cleared after recovery')
    assert.equal(s._activeTurn, null, 'turn cleared after recovery')
    cleanup()
  })

  it('a terminal responseStreamDisconnected (no Reconnecting message) still fails the turn', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    // codex gave up: the disconnect surfaces WITHOUT a retry message → terminal.
    s._onNotification({
      method: 'error',
      params: { error: { message: 'stream disconnected before completion', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } },
    })
    assert.equal(ev[0]?.[0], 'error', 'a terminal disconnect fails the turn')
    assert.equal(s._isBusy, false, 'busy cleared on a terminal failure')
    assert.equal(s._activeTurn, null, 'turn cleared on a terminal failure')
    cleanup()
  })

  it('a Reconnecting message WITHOUT responseStreamDisconnected still fails (conservative gate)', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['error'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    // Only a responseStreamDisconnected reconnect is suppressed; a bare reconnect
    // string with no disconnect info is not something we trust as recoverable.
    s._onNotification({ method: 'error', params: { error: { message: 'Reconnecting... 1/5' } } })
    assert.equal(ev[0]?.[0], 'error', 'no codexErrorInfo → not suppressed')
    cleanup()
  })

  it('_isTransientReconnect / _errorPayload tolerate both wrapped and bare shapes', () => {
    const { s, cleanup } = mkSession()
    // wrapped { error: {...} } (the shape in the wild)
    assert.equal(s._isTransientReconnect(s._errorPayload(reconnectParams(3, 5))), true)
    // bare { message, codexErrorInfo } (no wrapper)
    assert.equal(
      s._isTransientReconnect(s._errorPayload({ message: 'Reconnecting... 3/5', codexErrorInfo: { responseStreamDisconnected: {} } })),
      true,
    )
    // terminal disconnect (no reconnect text) and plain errors are NOT transient
    assert.equal(s._isTransientReconnect(s._errorPayload({ message: 'boom', codexErrorInfo: { responseStreamDisconnected: {} } })), false)
    assert.equal(s._isTransientReconnect(s._errorPayload({ message: 'boom' })), false)
    assert.equal(s._isTransientReconnect(s._errorPayload(undefined)), false)
    cleanup()
  })
})

describe('CodexAppServerSession — reconnect watchdog / stale-state reconciliation (#6629)', () => {
  // #6623 keeps the turn OPEN on a transient reconnect so codex can recover; the
  // ONLY pre-existing backstop was the 30-min result timeout — and a pending
  // permission PAUSES that timer. #6629: a codex whose response stream wedges
  // mid-reconnect (never recovers, never emits its terminal give-up) left the
  // session stuck "Working..." (and any orphan in-flight tool_start unresolved)
  // for up to 30 min, or indefinitely if a permission had paused the timer. The
  // watchdog reconciles that stale state on a bounded window, independent of the
  // permission pause, surfacing error{code:'stream_stall'} (the existing retry chip).
  const RECONNECT_WATCHDOG_MS = 2 * 60 * 1000
  const reconnectParams = (attempt = 2, max = 5) => ({
    error: {
      message: `Reconnecting... ${attempt}/${max}`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      additionalDetails: 'stream disconnected before completion: failed to send websocket frame',
    },
  })

  // A turn mid-shell-task: an in-flight commandExecution tool_start with no
  // matching tool_result yet (the exact stale in-flight tool the issue describes).
  function armBusyTurnWithInflightShell(s) {
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'shell-1', command: 'npm run desktop:build', cwd: '/tmp' } } })
  }

  it('fires after a non-recovering reconnect: clears busy + sweeps the orphan tool_start with error{code:stream_stall}', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { s, cleanup } = mkSession()
    try {
      const ev = capture(s, ['error', 'stopped', 'tool_result', 'stream_end'])
      armBusyTurnWithInflightShell(s)
      // Stream drops → codex is reconnecting → #6623 keeps the turn open + arms the watchdog.
      s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
      assert.ok(s._reconnectWatchdog, 'watchdog armed on a transient reconnect')
      assert.equal(s._isBusy, true, 'still busy while codex reconnects')

      // codex never recovers and never emits its terminal give-up.
      mock.timers.tick(RECONNECT_WATCHDOG_MS - 1)
      assert.equal(ev.length, 0, 'watchdog must not fire 1ms before the window')
      mock.timers.tick(1)

      const err = ev.find(([e]) => e === 'error')
      assert.ok(err, 'watchdog fails the turn with an error')
      assert.equal(err[1].code, 'stream_stall', 'error carries stream_stall so the client shows a retry chip')
      assert.ok(ev.some(([e, p]) => e === 'tool_result' && p.toolUseId === 'shell-1'), 'the orphan in-flight shell tool_start is swept with a synthetic tool_result')
      assert.equal(s._isBusy, false, 'stale working state cleared')
      assert.equal(s._activeTurn, null, 'turn cleared')
      assert.equal(s._reconnectWatchdog, null, 'watchdog handle cleared after firing')
    } finally {
      s.destroy()
      mock.timers.reset()
      cleanup()
    }
  })

  it('recovery disarms the watchdog: a forward-progress notification prevents a premature fail', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { s, cleanup } = mkSession()
    try {
      const ev = capture(s, ['error', 'stream_end', 'result'])
      s._isBusy = true
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
      s._onNotification({ method: 'error', params: reconnectParams(1, 5) })
      assert.ok(s._reconnectWatchdog, 'watchdog armed')
      // codex re-establishes the stream and streams a delta → recovery.
      s._onNotification({ method: 'item/agentMessage/delta', params: { delta: 'back online' } })
      assert.equal(s._reconnectWatchdog, null, 'watchdog disarmed on genuine forward progress')

      // Ticking past the window must NOT fail the turn.
      mock.timers.tick(RECONNECT_WATCHDOG_MS * 2)
      assert.ok(!ev.some(([e, p]) => e === 'error' && p?.code === 'stream_stall'), 'no stall error after recovery')

      // …and the turn still completes normally.
      s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 5 } } })
      assert.equal(s._isBusy, false, 'busy cleared on clean completion')
      assert.equal(s._activeTurn, null, 'turn cleared on clean completion')
    } finally {
      s.destroy()
      mock.timers.reset()
      cleanup()
    }
  })

  it('is the sole backstop when a pending permission cleared the result timeout with no re-arm (the #6629 gap)', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { s, cleanup } = mkSession()
    try {
      const ev = capture(s, ['error', 'tool_result'])
      armBusyTurnWithInflightShell(s)
      // Stream drops mid-shell → the reconnect arms the watchdog AND, via
      // _resetResultTimeout at the top of _onNotification, re-arms the result timeout.
      s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
      assert.ok(s._reconnectWatchdog, 'watchdog armed on the reconnect')
      assert.ok(s._resultTimeout, 'the reconnect notification re-armed the result timeout')

      // THEN codex's shell-escalation approval lands. That is a server→client
      // REQUEST, not a notification, so it does NOT re-arm the result timeout — it
      // CLEARS it (_pauseResultTimeoutForPermission → _clearResultTimeout). With the
      // stream now wedged (no further notifications), nothing re-arms it: there is
      // NO active result timeout left. Without the watchdog this hangs forever.
      s._pauseResultTimeoutForPermission()
      assert.equal(s._resultTimeout, null, 'result timeout cleared by the pending permission and NOT re-armed (no further notifications)')
      assert.ok(s._reconnectWatchdog, 'watchdog survives the pause — it is independent of the result timeout')

      // The watchdog alone reconciles the stale state.
      mock.timers.tick(RECONNECT_WATCHDOG_MS)
      const err = ev.find(([e]) => e === 'error')
      assert.ok(err && err[1].code === 'stream_stall', 'the watchdog alone reconciles the stale state as the sole backstop')
      assert.equal(s._isBusy, false, 'no longer stuck Working with a pending permission')
      assert.ok(ev.some(([e, p]) => e === 'tool_result' && p.toolUseId === 'shell-1'), 'orphan shell tool_start swept')
    } finally {
      s.destroy()
      mock.timers.reset()
      cleanup()
    }
  })

  it('a reconnect burst re-arms the watchdog so legit N/5 retries do not trip it early', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { s, cleanup } = mkSession()
    try {
      const ev = capture(s, ['error'])
      s._isBusy = true
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }

      s._onNotification({ method: 'error', params: reconnectParams(1, 5) })
      mock.timers.tick(RECONNECT_WATCHDOG_MS - 1_000) // almost expired…
      s._onNotification({ method: 'error', params: reconnectParams(2, 5) }) // …then a new retry re-arms it
      mock.timers.tick(RECONNECT_WATCHDOG_MS - 1_000)
      assert.equal(ev.length, 0, 'no fire: each retry within the window re-armed the watchdog')

      // Silence past a full window after the LAST retry → fires.
      mock.timers.tick(1_000)
      assert.ok(ev.some(([e, p]) => e === 'error' && p?.code === 'stream_stall'), 'fires a full window after the last reconnect tick')
      assert.equal(s._isBusy, false, 'busy cleared')
    } finally {
      s.destroy()
      mock.timers.reset()
      cleanup()
    }
  })

  it('a terminal give-up clears the watchdog on its way to _failTurn (no double fail)', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { s, cleanup } = mkSession()
    try {
      const ev = capture(s, ['error'])
      s._isBusy = true
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
      s._onNotification({ method: 'error', params: reconnectParams(2, 5) }) // arms watchdog
      assert.ok(s._reconnectWatchdog, 'watchdog armed')
      // codex gives up: a disconnect WITHOUT a Reconnecting message → terminal.
      s._onNotification({ method: 'error', params: { error: { message: 'stream disconnected before completion', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } } })
      assert.equal(ev.length, 1, 'exactly one failure surfaced')
      assert.equal(s._reconnectWatchdog, null, 'watchdog cleared by the terminal failure')
      // Ticking must not produce a second (stale) failure.
      mock.timers.tick(RECONNECT_WATCHDOG_MS * 2)
      assert.equal(ev.length, 1, 'no second fail from a stale watchdog after teardown')
    } finally {
      s.destroy()
      mock.timers.reset()
      cleanup()
    }
  })
})

describe('CodexAppServerSession — reconnect suppression deadline (#6856)', () => {
  // #6854 keeps a codex turn OPEN on a transient `responseStreamDisconnected` +
  // `Reconnecting... N/M` error so codex can recover. The #6629 SILENCE watchdog
  // is re-armed on every tick, so a codex that emits reconnect notifications
  // FOREVER (never recovering, never silent) keeps pushing BOTH the 30-min result
  // timeout and the silence watchdog out — the turn stays "Working..." far too
  // long. This deadline is armed ONCE on entering suppression, is NOT re-armed on
  // later ticks, and fails the turn on a fixed bound. It routes through an
  // injectable timer seam so it is exercised with zero wall-clock (and without
  // mock.timers, so the #6629 watchdog's real unref'd global timer never fires
  // inside these synchronous tests).
  const reconnectParams = (attempt = 2, max = 5) => ({
    error: {
      message: `Reconnecting... ${attempt}/${max}`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      additionalDetails: 'stream disconnected before completion: failed to send websocket frame',
    },
  })

  // Minimal deterministic double for the deadline timer: records each scheduled
  // timer and lets a test fire the pending one by hand.
  function fakeReconnectTimers() {
    const scheduled = []
    const setTimer = (fn, ms) => {
      const entry = { fn, ms, cleared: false, unref() { return this } }
      scheduled.push(entry)
      return entry
    }
    const clearTimer = (handle) => { if (handle) handle.cleared = true }
    // Fire the still-pending deadline (no-op if none / already cleared).
    const fire = () => {
      const entry = scheduled.find((e) => !e.cleared)
      if (entry) { entry.cleared = true; entry.fn() }
      return entry
    }
    return { scheduled, setTimer, clearTimer, fire }
  }

  function mkDeadlineSession(extraOpts = {}) {
    const timers = fakeReconnectTimers()
    const { s, cleanup } = mkSession({
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      // #6967: 3 min — a NON-default value (so these still prove the opt is what
      // arms the timer) that sits inside the supported window (above the 2-min
      // silence watchdog, below the 30-min result timeout). The previous 60_000
      // is now clamped away to the default and would silently stop testing the
      // override.
      reconnectDeadlineMs: 180_000,
      ...extraOpts,
    })
    return { s, cleanup, timers }
  }

  // A busy turn with an in-flight commandExecution tool_start (no matching result
  // yet) — the stale in-flight tool the deadline must sweep when it fires.
  function armBusyTurnWithInflightShell(s) {
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'shell-1', command: 'npm run build', cwd: '/tmp' } } })
  }

  it('arms the deadline on entering the reconnect-suppressed state', () => {
    const { s, cleanup, timers } = mkDeadlineSession()
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
    assert.ok(s._reconnectDeadline, 'deadline armed on the first transient reconnect')
    assert.equal(timers.scheduled.length, 1, 'exactly one deadline timer scheduled')
    assert.equal(timers.scheduled[0].ms, 180_000, 'armed with the configured deadline ms')
    assert.equal(timers.scheduled[0].cleared, false, 'the deadline is pending')
    s.destroy()
    cleanup()
  })

  it('a flurry of reconnect notifications does NOT push the deadline out (the #6854 gap)', () => {
    const { s, cleanup, timers } = mkDeadlineSession()
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    // The exact bug: many reconnect ticks, none of which may re-arm the deadline.
    s._onNotification({ method: 'error', params: reconnectParams(1, 5) })
    const armed = s._reconnectDeadline
    s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
    s._onNotification({ method: 'error', params: reconnectParams(3, 5) })
    s._onNotification({ method: 'error', params: reconnectParams(4, 5) })
    assert.equal(timers.scheduled.length, 1, 'the deadline was armed exactly once across the whole flurry')
    assert.equal(timers.scheduled[0].cleared, false, 'the single deadline was never cleared/re-armed')
    assert.equal(s._reconnectDeadline, armed, 'still the SAME deadline handle — not extended by later ticks')
    s.destroy()
    cleanup()
  })

  it('genuine recovery before the deadline clears it (no fail)', () => {
    const { s, cleanup, timers } = mkDeadlineSession()
    const ev = capture(s, ['error', 'stream_end', 'result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'error', params: reconnectParams(1, 5) })
    assert.ok(s._reconnectDeadline, 'deadline armed')
    // codex re-establishes the stream and streams a delta → genuine forward progress.
    s._onNotification({ method: 'item/agentMessage/delta', params: { delta: 'back online' } })
    assert.equal(s._reconnectDeadline, null, 'deadline cleared on forward progress')
    assert.equal(timers.scheduled[0].cleared, true, 'the scheduled deadline timer was cleared')
    // Firing whatever the fake still holds must be a no-op — nothing pending.
    timers.fire()
    assert.ok(!ev.some(([e]) => e === 'error'), 'no stall error after recovery')
    // …and the turn still completes cleanly.
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 5 } } })
    assert.equal(s._isBusy, false, 'busy cleared on clean completion')
    assert.equal(s._activeTurn, null, 'turn cleared on clean completion')
    s.destroy()
    cleanup()
  })

  it('the deadline firing while still suppressed fails the turn with the reconnect error + sweeps the orphan tool_start', () => {
    const { s, cleanup, timers } = mkDeadlineSession()
    const ev = capture(s, ['error', 'stopped', 'tool_result', 'stream_end'])
    armBusyTurnWithInflightShell(s)
    s._onNotification({ method: 'error', params: reconnectParams(2, 5) })
    assert.ok(s._reconnectDeadline, 'deadline armed while suppressed')
    // codex never recovers, never goes silent, never emits a terminal give-up —
    // the deadline is the backstop.
    timers.fire()
    const err = ev.find(([e]) => e === 'error')
    assert.ok(err, 'the deadline fails the turn')
    assert.match(err[1].message, /reconnect exceeded 180s/i, 'a clear "codex reconnect exceeded Ns" error')
    assert.equal(err[1].code, 'stream_stall', 'carries stream_stall so the client shows its retry chip')
    assert.ok(ev.some(([e, p]) => e === 'tool_result' && p.toolUseId === 'shell-1'), 'the orphan in-flight shell tool_start is swept')
    assert.equal(s._isBusy, false, 'stale working state cleared')
    assert.equal(s._activeTurn, null, 'turn cleared')
    assert.equal(s._reconnectDeadline, null, 'deadline handle cleared after firing')
    s.destroy()
    cleanup()
  })

  it('non-reconnect turns are unaffected (no deadline ever armed)', () => {
    const { s, cleanup, timers } = mkDeadlineSession()
    const ev = capture(s, ['error', 'result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
    s._onNotification({ method: 'item/agentMessage/delta', params: { delta: 'hello' } })
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 5 } } })
    assert.equal(timers.scheduled.length, 0, 'no reconnect deadline armed for a normal turn')
    assert.equal(s._reconnectDeadline, null, 'deadline never armed')
    assert.ok(!ev.some(([e]) => e === 'error'), 'no error surfaced for a clean turn')
    assert.equal(s._isBusy, false, 'turn completed normally')
    s.destroy()
    cleanup()
  })

  it('the deadline is configurable via the opt (with a sensible default)', () => {
    const custom = mkSession({ reconnectDeadlineMs: 240_000 })
    assert.equal(custom.s._reconnectDeadlineMs, 240_000, 'opt overrides the default')
    custom.s.destroy(); custom.cleanup()

    const def = mkSession()
    assert.equal(def.s._reconnectDeadlineMs, 5 * 60 * 1000, 'default is 5 min')
    def.s.destroy(); def.cleanup()

    // A bogus opt (non-positive / non-finite) falls back to the default.
    const bogus = mkSession({ reconnectDeadlineMs: 0 })
    assert.equal(bogus.s._reconnectDeadlineMs, 5 * 60 * 1000, 'a non-positive opt falls back to the default')
    bogus.s.destroy(); bogus.cleanup()
  })

  it('the deadline is configurable via CHROXY_CODEX_RECONNECT_DEADLINE_MS', () => {
    const prev = process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS
    process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS = '180000'
    try {
      const { s, cleanup } = mkSession()
      assert.equal(s._reconnectDeadlineMs, 180_000, 'env var sets the deadline')
      s.destroy(); cleanup()
    } finally {
      if (prev === undefined) delete process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS
      else process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS = prev
    }
  })

  // #6967 — the operator override is CLAMPED, not merely finite/positive. The
  // whole #6856 design leans on the deadline sitting ABOVE the 2-min #6629
  // silence watchdog (so the faster silence path still wins its own case) and
  // BELOW the 30-min default result timeout (so it stays a strictly-shorter
  // bound). A bespoke `> 0` check let an operator set 1000ms and fire it almost
  // immediately, defeating both invariants.
  describe('operator override clamping (#6967)', () => {
    const DEFAULT = 5 * 60 * 1000
    const WATCHDOG = 2 * 60 * 1000
    const RESULT_TIMEOUT = 30 * 60 * 1000

    const withEnv = (value, fn) => {
      const prev = process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS
      if (value === undefined) delete process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS
      else process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS = value
      try { fn() } finally {
        if (prev === undefined) delete process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS
        else process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS = prev
      }
    }

    it('an opt at or below the 2-min silence watchdog falls back to the default', () => {
      for (const tooSmall of [1000, 60_000, WATCHDOG]) {
        const { s, cleanup } = mkSession({ reconnectDeadlineMs: tooSmall })
        assert.equal(s._reconnectDeadlineMs, DEFAULT, `${tooSmall}ms is not above the watchdog — falls back`)
        s.destroy(); cleanup()
      }
    })

    it('an opt at or above the 30-min result timeout falls back to the default', () => {
      for (const tooBig of [RESULT_TIMEOUT, 60 * 60 * 1000, 25 * 60 * 60 * 1000]) {
        const { s, cleanup } = mkSession({ reconnectDeadlineMs: tooBig })
        assert.equal(s._reconnectDeadlineMs, DEFAULT, `${tooBig}ms is not below the result timeout — falls back`)
        s.destroy(); cleanup()
      }
    })

    it('CHROXY_CODEX_RECONNECT_DEADLINE_MS below the floor falls back to the default', () => {
      withEnv('1000', () => {
        const { s, cleanup } = mkSession()
        assert.equal(s._reconnectDeadlineMs, DEFAULT, 'a near-instant env deadline is rejected')
        s.destroy(); cleanup()
      })
    })

    it('CHROXY_CODEX_RECONNECT_DEADLINE_MS above the ceiling falls back to the default', () => {
      withEnv(String(2 * 60 * 60 * 1000), () => {
        const { s, cleanup } = mkSession()
        assert.equal(s._reconnectDeadlineMs, DEFAULT, 'an env deadline past the result timeout is rejected')
        s.destroy(); cleanup()
      })
    })

    it('an out-of-range opt does NOT shadow an in-range env value', () => {
      // The opt is only preferred when it is itself VALID — an operator's
      // in-range env var must still win over a bogus programmatic opt rather
      // than both collapsing to the default.
      withEnv('180000', () => {
        const { s, cleanup } = mkSession({ reconnectDeadlineMs: 1000 })
        assert.equal(s._reconnectDeadlineMs, 180_000, 'the in-range env value is used')
        s.destroy(); cleanup()
      })
    })

    it('in-range values on both edges of the window are honoured', () => {
      for (const ok of [WATCHDOG + 1, 3 * 60 * 1000, RESULT_TIMEOUT - 1]) {
        const { s, cleanup } = mkSession({ reconnectDeadlineMs: ok })
        assert.equal(s._reconnectDeadlineMs, ok, `${ok}ms sits inside the window and is honoured`)
        s.destroy(); cleanup()
      }
    })
  })
})

describe('CodexAppServerSession — approval surfacing (#6605 Phase 2)', () => {
  const tick = () => new Promise((r) => setImmediate(r))
  function mkApprovalSession(mode = 'approve') {
    const { s, cleanup } = mkSession()
    const responded = []
    s._processReady = true
    s.permissionMode = mode
    s._turnAbort = new AbortController()
    s._client = {
      respond: (id, r) => responded.push([id, r]),
      respondError: (id, code, message) => responded.push([id, { error: { code, message } }]),
    }
    return { s, cleanup, responded }
  }

  it('capabilities advertise permissions + inProcessPermissions + permissionModeSwitch', () => {
    const c = CodexAppServerSession.capabilities
    assert.equal(c.permissions, true)
    assert.equal(c.inProcessPermissions, true)
    assert.equal(c.permissionFloor, false, 'native approval RPCs do not intercept every tool')
    // #8619: Auto keeps approvalPolicy 'on-request', so every native approval
    // still reaches the PermissionManager and its floor — the adapter CAN run
    // unattended without losing the pre-execution seam #7825 required.
    assert.equal(c.autoPermissionMode, true)
    assert.equal(c.nativeSandbox, true)
    assert.equal(c.permissionModeSwitch, true)
  })

  it('exposes the in-process permission responders', () => {
    const { s, cleanup } = mkSession()
    assert.equal(typeof s.respondToPermission, 'function')
    assert.equal(typeof s.respondToQuestion, 'function')
    cleanup()
  })

  it('approvalPolicy: every mode → on-request, Auto included (#8619: never is never emitted)', () => {
    const { s, cleanup } = mkSession()
    s.permissionMode = 'auto'; assert.equal(s._approvalPolicy(), 'on-request')
    s.permissionMode = 'approve'; assert.equal(s._approvalPolicy(), 'on-request')
    s.permissionMode = 'acceptEdits'; assert.equal(s._approvalPolicy(), 'on-request')
    cleanup()
  })

  it('stores a per-session codexSandbox opt for start() to apply (#6638)', () => {
    const withOverride = mkSession({ codexSandbox: 'read-only' })
    assert.equal(withOverride.s._codexSandbox, 'read-only', 'the per-session sandbox override is captured')
    withOverride.cleanup()
    const without = mkSession()
    assert.equal(without.s._codexSandbox, null, 'no opt → null (start() falls back to env/default)')
    without.cleanup()
  })

  it('commandExecution approval → permission_request; allow → {decision:accept}', async () => {
    const { s, cleanup, responded } = mkApprovalSession()
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 5, method: 'item/commandExecution/requestApproval', params: { command: 'rm x', cwd: '/tmp', reason: 'Delete x?' } })
    assert.equal(reqs.length, 1, 'emitted a permission_request')
    assert.equal(reqs[0][1].tool, 'shell')
    s.respondToPermission(reqs[0][1].requestId, 'allow')
    await tick()
    assert.deepEqual(responded, [[5, { decision: 'accept' }]])
    cleanup()
  })

  it('commandExecution deny → {decision:decline}', async () => {
    const { s, cleanup, responded } = mkApprovalSession()
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 6, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /', reason: 'nope' } })
    s.respondToPermission(reqs[0][1].requestId, 'deny')
    await tick()
    assert.deepEqual(responded, [[6, { decision: 'decline' }]])
    cleanup()
  })

  it('commandExecution allowAlways → {decision:acceptForSession}', async () => {
    const { s, cleanup, responded } = mkApprovalSession()
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'ls', reason: 'list' } })
    s.respondToPermission(reqs[0][1].requestId, 'allowAlways')
    await tick()
    assert.deepEqual(responded, [[7, { decision: 'acceptForSession' }]])
    cleanup()
  })

  it('fileChange approval uses ReviewDecision (allow→approved, deny→denied, session→approved_for_session)', async () => {
    for (const [decision, expected] of [['allow', 'approved'], ['deny', 'denied'], ['allowAlways', 'approved_for_session']]) {
      const { s, cleanup, responded } = mkApprovalSession()
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 9, method: 'item/fileChange/requestApproval', params: { grantRoot: '/repo', reason: 'edit files' } })
      assert.equal(reqs[0][1].tool, 'apply_patch')
      s.respondToPermission(reqs[0][1].requestId, decision)
      await tick()
      assert.deepEqual(responded, [[9, { decision: expected }]], `fileChange ${decision} → ${expected}`)
      cleanup()
    }
  })

  describe('fileChange result marks a refused or failed patch as an error (#7314)', () => {
    const complete = (status) => {
      const { s, cleanup } = mkApprovalSession('approve')
      s._activeTurn = { messageId: 'm1', didStreamStart: true }
      const out = capture(s, ['tool_result'])
      s._onItemCompleted({ type: 'fileChange', id: 'fc-9', status })
      cleanup()
      assert.equal(out.length, 1)
      return out[0][1]
    }

    it('declined: isError true, result stays the status', () => {
      const r = complete('declined')
      assert.equal(r.isError, true)
      assert.equal(r.result, 'declined')
      assert.equal(r.toolUseId, 'fc-9')
    })

    it('failed: isError true', () => {
      assert.equal(complete('failed').isError, true)
    })

    it('completed: not an error', () => {
      const r = complete('completed')
      assert.notEqual(r.isError, true)
      assert.equal(r.result, 'completed')
    })
  })

  describe('apply_patch diff preview (#6638)', () => {
    const fcItem = () => ({
      type: 'fileChange',
      id: 'fc-1',
      changes: [
        { path: 'src/a.js', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' },
        { path: 'src/b.js', kind: 'add', diff: '+new' },
      ],
    })

    it('correlates the fileChange item changes into the approval (paths summary + raw changes)', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: true }
      const reqs = capture(s, ['permission_request'])
      const item = fcItem()
      s._onItemStarted(item) // caches changes keyed by itemId 'fc-1'
      s._onServerRequest({ id: 40, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1', grantRoot: '/repo', reason: 'edit' } })
      const req = reqs[0][1]
      assert.equal(req.tool, 'apply_patch')
      assert.match(req.description, /2 files: src\/a\.js, src\/b\.js/, 'description names the files being changed')
      assert.deepEqual(req.input.changes, item.changes, 'raw diff passed through for client rendering')
      s.respondToPermission(req.requestId, 'deny')
      cleanup()
    })

    it('gracefully omits the diff when no matching item was seen (no regression)', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 41, method: 'item/fileChange/requestApproval', params: { itemId: 'unseen', grantRoot: '/repo', reason: 'edit files' } })
      const req = reqs[0][1]
      assert.equal(req.description, 'edit files', 'falls back to the reason')
      assert.equal(req.input.changes, null)
      s.respondToPermission(req.requestId, 'deny')
      cleanup()
    })

    it('releases the cached diff on item completion', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      s._activeTurn = { messageId: 'm1', didStreamStart: true }
      const reqs = capture(s, ['permission_request'])
      s._onItemStarted(fcItem())
      s._onItemCompleted({ type: 'fileChange', id: 'fc-1', status: 'ok' })
      s._onServerRequest({ id: 42, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1', grantRoot: '/repo', reason: 'edit' } })
      assert.equal(reqs[0][1].input.changes, null, 'a completed item is no longer cached')
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      cleanup()
    })

    it('_summarizeFileChanges caps the path list with a +N more tail', () => {
      const { s, cleanup } = mkApprovalSession()
      const many = Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.js`, kind: 'update', diff: 'd' }))
      assert.match(s._summarizeFileChanges(many), /6 files: f0\.js, f1\.js, f2\.js, \+3 more/)
      assert.equal(s._summarizeFileChanges([]), null)
      assert.equal(s._summarizeFileChanges(null), null)
      cleanup()
    })

    it('clears the cached diffs when the turn ends (leak prevention)', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      s.on('error', () => {}) // _failTurn emits 'error'; swallow so EventEmitter doesn't throw
      s._activeTurn = { messageId: 'm1', didStreamStart: false }
      s._onItemStarted(fcItem())
      assert.equal(s._pendingFileChanges.size, 1, 'cached during the turn')
      s._failTurn('boom') // a turn-teardown path → _clearMessageState → clears the cache
      assert.equal(s._pendingFileChanges.size, 0, 'released at turn end')
      cleanup()
    })

    it('_summarizeFileChanges tolerates a string patch and path-less entries', () => {
      const { s, cleanup } = mkApprovalSession()
      // #6638: item.changes ?? item.patch — patch can be a unified-diff STRING.
      assert.equal(s._summarizeFileChanges('a-unified-diff-string'), null, 'a string patch → null, no throw')
      assert.match(s._summarizeFileChanges([{ kind: 'update', diff: 'd' }, null]), /file change\(s\)/, 'entries without a path → count only')
      cleanup()
    })
  })

  it('acceptEdits auto-approves a codex file edit (fileChange) without a prompt', async () => {
    const { s, cleanup, responded } = mkApprovalSession('acceptEdits')
    const reqs = capture(s, ['permission_request'])
    s._pendingFileChanges.set('fc-accept', [{ path: 'src/a.js', kind: 'update', diff: '+x' }])
    // grantRoot is the session cwd (/tmp): acceptEdits prompts for a root outside it.
    s._onServerRequest({ id: 30, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-accept', grantRoot: '/tmp', reason: 'edit' } })
    await tick()
    assert.equal(reqs.length, 0, 'acceptEdits does not prompt for a codex edit')
    assert.deepEqual(responded, [[30, { decision: 'approved' }]])
    cleanup()
  })

  it('acceptEdits PROMPTS for a codex file edit whose grant root is outside the session cwd', async () => {
    const { s, cleanup, responded } = mkApprovalSession('acceptEdits')
    const reqs = capture(s, ['permission_request'])
    s._pendingFileChanges.set('fc-outside', [{ path: 'src/a.js', kind: 'update', diff: '+x' }])
    s._onServerRequest({ id: 31, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-outside', grantRoot: '/repo', reason: 'edit' } })
    await tick()
    assert.equal(reqs.length, 1, 'a grant root outside the session cwd prompts')
    assert.equal(responded.length, 0)
    s.respondToPermission(reqs[0][1].requestId, 'deny')
    await tick()
    cleanup()
  })

  it('acceptEdits PROMPTS for a codex file edit that carries no change list', async () => {
    const { s, cleanup, responded } = mkApprovalSession('acceptEdits')
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 29, method: 'item/fileChange/requestApproval', params: { grantRoot: '/repo', reason: 'edit' } })
    await tick()
    assert.equal(reqs.length, 1, 'no change list, so the paths cannot be judged')
    assert.equal(responded.length, 0)
    s.respondToPermission(reqs[0][1].requestId, 'deny')
    await tick()
    cleanup()
  })

  it('acceptEdits still PROMPTS for a codex shell command (not an edit)', async () => {
    const { s, cleanup, responded } = mkApprovalSession('acceptEdits')
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 31, method: 'item/commandExecution/requestApproval', params: { command: 'rm x' } })
    assert.equal(reqs.length, 1, 'acceptEdits prompts for a shell command')
    assert.equal(responded.length, 0, 'no decision until the user answers')
    s.respondToPermission(reqs[0][1].requestId, 'deny')
    await tick()
    assert.deepEqual(responded, [[31, { decision: 'decline' }]])
    cleanup()
  })

  it('auto mode auto-allows without emitting a prompt (accept)', async () => {
    const { s, cleanup, responded } = mkApprovalSession('auto')
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 10, method: 'item/commandExecution/requestApproval', params: { command: 'echo hi' } })
    await tick()
    assert.equal(reqs.length, 0, 'auto mode does not prompt')
    assert.deepEqual(responded, [[10, { decision: 'accept' }]])
    cleanup()
  })

  // #8619 — unattended codex. Auto keeps `approvalPolicy: 'on-request'`, so
  // every native approval still reaches the PermissionManager; its auto-mode
  // path resolves whatever passes the protected-path / secret-read floor and a
  // floor hit still prompts. These go through the REAL entry points (the
  // constructor and setPermissionMode) rather than poking `permissionMode`
  // the way mkApprovalSession does, so an adapter that refuses Auto — the
  // pre-#8619 state — fails on the first assertion instead of passing by
  // accident.
  describe('unattended Auto (#8619)', () => {
    function mkAutoSession() {
      const { s, cleanup: rmTmp } = mkSession({ permissionMode: 'auto' })
      const responded = []
      s._processReady = true
      s._turnAbort = new AbortController()
      s._client = {
        respond: (id, r) => responded.push([id, r]),
        respondError: (id, code, message) => responded.push([id, { error: { code, message } }]),
      }
      // destroy() first: a prompt left pending by a failing assertion carries a
      // 5-minute timer, and a red test that then hangs reads as flake (#7340).
      const cleanup = () => { s.destroy(); rmTmp() }
      return { s, cleanup, responded }
    }

    it('constructs in Auto and resolves a shell-command requestApproval as accept with no client response', async () => {
      const { s, cleanup, responded } = mkAutoSession()
      assert.equal(s.permissionMode, 'auto')
      assert.equal(s._approvalPolicy(), 'on-request', 'Auto never maps to approvalPolicy never')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 40, method: 'item/commandExecution/requestApproval', params: { command: 'gh pr list', cwd: '/tmp', reason: 'List PRs' } })
      await tick()
      assert.equal(reqs.length, 0, 'no permission_request reached any client')
      assert.deepEqual(responded, [[40, { decision: 'accept' }]])
      cleanup()
    })

    it('setPermissionMode(auto) is accepted and a later shell-command requestApproval resolves accept', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      assert.equal(s.setPermissionMode('auto'), true, 'the switch is accepted')
      assert.equal(s.permissionMode, 'auto')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 41, method: 'item/commandExecution/requestApproval', params: { command: 'npm test', cwd: '/tmp' } })
      await tick()
      assert.equal(reqs.length, 0, 'Auto does not prompt for a shell command')
      assert.deepEqual(responded, [[41, { decision: 'accept' }]])
      cleanup()
    })

    it('a protected-path edit in Auto still waits for a decision (the floor forces a prompt)', async () => {
      const { s, cleanup, responded } = mkAutoSession()
      const reqs = capture(s, ['permission_request'])
      // The fileChange approval carries no diff; the floor reads the cached
      // item's `changes[].path` (#6805/#6828) against the session cwd (/tmp).
      s._pendingFileChanges.set('fc-floor', [{ path: '.git/config', kind: 'update', diff: '+[core]' }])
      s._onServerRequest({ id: 42, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-floor', grantRoot: '/tmp', reason: 'edit git config' } })
      await tick()
      assert.equal(reqs.length, 1, 'the floor forced a real prompt under Auto')
      assert.deepEqual(responded, [], 'codex is not answered until a human decides')
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      await tick()
      assert.deepEqual(responded, [[42, { decision: 'denied' }]])
      cleanup()
    })

    it('a benign edit in Auto resolves approved without a prompt (positive control for the floor test)', async () => {
      const { s, cleanup, responded } = mkAutoSession()
      const reqs = capture(s, ['permission_request'])
      s._pendingFileChanges.set('fc-ok', [{ path: 'src/a.js', kind: 'update', diff: '+x' }])
      s._onServerRequest({ id: 43, method: 'item/fileChange/requestApproval', params: { itemId: 'fc-ok', grantRoot: '/tmp', reason: 'edit' } })
      await tick()
      assert.equal(reqs.length, 0, 'an ordinary project file does not prompt')
      assert.deepEqual(responded, [[43, { decision: 'approved' }]])
      cleanup()
    })

    it('a sandbox-scope escalation (request_permissions) in Auto still waits for a decision (#7975 posture)', async () => {
      const { s, cleanup, responded } = mkAutoSession()
      const reqs = capture(s, ['permission_request'])
      // No path field for the floor to see, yet a turn-scoped grant would
      // authorize later writes without any fileChange RPC — so the grant is a
      // human's to give, fresh here exactly as autoAllowPending leaves it pending.
      s._onServerRequest({ id: 44, method: 'item/permissions/requestApproval', params: {
        cwd: '/tmp', itemId: 'i-esc', threadId: 't1', turnId: 'turn1', startedAtMs: 0, reason: 'write hooks',
        permissions: { fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: '/tmp/.git' } }] }, network: { enabled: true } },
      } })
      await tick()
      assert.equal(reqs.length, 1, 'Auto does not auto-grant a sandbox-scope escalation')
      assert.equal(reqs[0][1].tool, 'request_permissions')
      assert.deepEqual(responded, [], 'codex is not answered until a human decides')
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      await tick()
      assert.equal(responded.length, 1)
      assert.deepEqual(responded[0][1].permissions, {}, 'deny grants nothing')
      cleanup()
    })
  })

  describe('permissions-escalation surfacing (#6610)', () => {
    // A real PermissionsRequestApprovalParams (codex asks to broaden its sandbox).
    const escalationParams = {
      cwd: '/repo', itemId: 'i1', threadId: 't1', turnId: 'turn1', startedAtMs: 0,
      reason: 'install deps',
      permissions: {
        fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: '/repo/node_modules' } }] },
        network: { enabled: true },
      },
    }

    it('surfaces the escalation as a distinctly-worded prompt describing the requested scope', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 11, method: 'item/permissions/requestApproval', params: escalationParams })
      assert.equal(reqs.length, 1, 'escalation is surfaced (no longer safe-denied silently)')
      const req = reqs[0][1]
      assert.match(req.description, /broaden its sandbox permissions/)
      assert.match(req.description, /install deps/)
      assert.match(req.description, /filesystem write/)
      assert.match(req.description, /network access/)
      // structured detail passed through for any client that wants to render it
      assert.deepEqual(req.input.requestedPermissions, escalationParams.permissions)
      s.respondToPermission(req.requestId, 'deny') // resolve so no pending timeout timer leaks past cleanup
      cleanup()
    })

    it('approve → grants EXACTLY the requested permissions for this turn', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 12, method: 'item/permissions/requestApproval', params: escalationParams })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(responded, [[12, { permissions: escalationParams.permissions, scope: 'turn' }]])
      cleanup()
    })

    it('approve-always → grants the requested permissions for the SESSION', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 13, method: 'item/permissions/requestApproval', params: escalationParams })
      s.respondToPermission(reqs[0][1].requestId, 'allowAlways')
      await tick()
      assert.deepEqual(responded, [[13, { permissions: escalationParams.permissions, scope: 'session' }]])
      cleanup()
    })

    it('deny → grants NOTHING (empty permissions, scope omitted per #6612)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 14, method: 'item/permissions/requestApproval', params: escalationParams })
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      await tick()
      assert.deepEqual(responded, [[14, { permissions: {} }]])
      cleanup()
    })

    it('the grant response conforms to PermissionsRequestApprovalResponse (schema shape)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 15, method: 'item/permissions/requestApproval', params: escalationParams })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      const resp = responded[0][1]
      assert.equal(typeof resp.permissions, 'object', 'permissions is the required GrantedPermissionProfile object')
      assert.ok(['turn', 'session'].includes(resp.scope), 'scope is a valid PermissionGrantScope enum')
      assert.deepEqual(
        Object.keys(resp).filter((k) => !['permissions', 'scope', 'strictAutoReview'].includes(k)),
        [],
        'no fields outside the schema',
      )
      cleanup()
    })

    it('abort mid-escalation → responds { permissions: {} } (answers codex, no turn wedge #6612)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 16, method: 'item/permissions/requestApproval', params: escalationParams })
      assert.equal(reqs.length, 1, 'escalation prompted')
      s._endTurnAbort() // Stop / turn-end aborts the pending escalation
      await tick()
      assert.deepEqual(responded, [[16, { permissions: {} }]], 'abort grants nothing but still answers codex')
      cleanup()
    })

    it('malformed permissions (an array) is coerced to an empty grant, never echoed (no wedge)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      // typeof [] === 'object': a naive echo would put an array on the wire where codex
      // expects a {fileSystem?, network?} object → deserialize failure → wedged turn (#6612).
      s._onServerRequest({ id: 17, method: 'item/permissions/requestApproval', params: { ...escalationParams, permissions: [] } })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(responded, [[17, { permissions: {}, scope: 'turn' }]], 'array dropped, grants an empty (valid) profile')
      cleanup()
    })

    it('grants ONLY fileSystem/network — an unexpected requested field never reaches the wire', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      const params = { ...escalationParams, permissions: { ...escalationParams.permissions, bogus: 'x' } }
      s._onServerRequest({ id: 18, method: 'item/permissions/requestApproval', params })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(
        responded[0][1],
        { permissions: { fileSystem: escalationParams.permissions.fileSystem, network: escalationParams.permissions.network }, scope: 'turn' },
        'only the two GrantedPermissionProfile fields are granted; a request-only key is dropped',
      )
      cleanup()
    })

    it('describes the legacy read/write filesystem shape (not just entries)', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      const params = { ...escalationParams, reason: null, permissions: { fileSystem: { read: ['/etc/hosts'], write: ['/var/log'] } } }
      s._onServerRequest({ id: 19, method: 'item/permissions/requestApproval', params })
      assert.match(reqs[0][1].description, /filesystem read: \/etc\/hosts/)
      assert.match(reqs[0][1].description, /filesystem write: \/var\/log/)
      s.respondToPermission(reqs[0][1].requestId, 'deny') // resolve so no pending timeout timer leaks past cleanup
      cleanup()
    })

    it('caps a huge filesystem scope with a "+N more" tail so the prompt stays bounded and keeps network access', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      const entries = Array.from({ length: 10 }, (_, i) => ({ access: 'write', path: { type: 'path', path: `/p/${i}` } }))
      const params = { ...escalationParams, reason: null, permissions: { fileSystem: { entries }, network: { enabled: true } } }
      s._onServerRequest({ id: 22, method: 'item/permissions/requestApproval', params })
      const desc = reqs[0][1].description
      assert.match(desc, /\+7 more/, 'summarizes the tail instead of listing all 10 entries')
      assert.match(desc, /network access/, 'the trailing network scope survives the cap')
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      cleanup()
    })
  })

  describe('requestUserInput becomes a question card (#9533)', () => {
    const pick = { threadId: 't1', turnId: 'u1', itemId: 'item-q', isBlocking: true, questions: [
      { id: 'word', header: 'Word', question: 'Which single word should I write?', isOther: true, isSecret: false,
        options: [{ label: 'Teal', description: 'a colour' }, { label: 'Amber', description: '' }] },
    ] }
    // A failed assertion before the answer would leave the question's timeout
    // running and stall the file instead of failing it. Clear whatever is
    // still pending after every case.
    let live = null
    const open = (mode) => { live = mkApprovalSession(mode); return live }
    afterEach(() => {
      if (!live) return
      live.s._permissions.clearAll()
      live.cleanup()
      live = null
    })

    it('emits a user_question with the codex question and options (was -32601 declined)', () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      s._onServerRequest({ id: 40, method: 'item/tool/requestUserInput', params: pick })
      assert.equal(responded.length, 0, 'not declined, waiting for the user')
      assert.equal(qs.length, 1)
      const q = qs[0][1].questions[0]
      assert.equal(q.question, 'Which single word should I write?')
      assert.equal(q.header, 'Word')
      assert.deepEqual(q.options, [{ label: 'Teal', description: 'a colour' }, { label: 'Amber' }])
      assert.equal(qs[0][1].sourceToolUseId, 'item-q')
      s.respondToQuestion('Teal', undefined, qs[0][1].toolUseId)
    })

    it('answers the RPC with the picked option keyed by question id', async () => {
      const { s, responded } = open('auto')
      const qs = capture(s, ['user_question'])
      s._onServerRequest({ id: 41, method: 'item/tool/requestUserInput', params: pick })
      s.respondToQuestion('Amber', undefined, qs[0][1].toolUseId)
      await tick()
      assert.deepEqual(responded, [[41, { answers: { word: { answers: ['Amber'] } } }]])
    })

    it('sends the typed text of an Other answer, not the Other label', async () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      s._onServerRequest({ id: 42, method: 'item/tool/requestUserInput', params: pick })
      s.respondToQuestion('Other', undefined, qs[0][1].toolUseId, { freeformText: 'Saffron' })
      await tick()
      assert.deepEqual(responded, [[42, { answers: { word: { answers: ['Saffron'] } } }]])
    })

    // The clients' multi-question form takes neither free text nor Other text,
    // so each codex question is its own single-question card, asked in turn.
    it('asks several questions one card at a time and maps each answer to its id', async () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      const params = { ...pick, questions: [
        { id: 'a', header: 'A', question: 'Same?', isOther: true, isSecret: false, options: [{ label: 'x', description: '' }] },
        { id: 'b', header: 'B', question: 'Same?', isOther: false, isSecret: false, options: null },
      ] }
      s._onServerRequest({ id: 43, method: 'item/tool/requestUserInput', params })
      assert.equal(qs.length, 1, 'only the first question is shown')
      assert.equal(qs[0][1].questions.length, 1)
      s.respondToQuestion('Other', undefined, qs[0][1].toolUseId, { freeformText: 'typed a' })
      await tick()
      assert.equal(qs.length, 2, 'the second question follows the first answer')
      assert.deepEqual(qs[1][1].questions[0].options, [], 'a free-text question has no options')
      assert.equal(responded.length, 0, 'codex is answered once, after the last question')
      s.respondToQuestion('typed b', undefined, qs[1][1].toolUseId)
      await tick()
      assert.deepEqual(responded, [[43, { answers: { a: { answers: ['typed a'] }, b: { answers: ['typed b'] } } }]])
    })

    // A Stop landing between two questions finds nothing pending to deny. The
    // next question must not open on the stopped turn, and codex must get an
    // answer (an error), not wait for the question timeout.
    it('a Stop between two questions opens no second card and answers codex with an error', async () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      const params = { ...pick, questions: [
        { id: 'a', header: 'A', question: 'First?', isOther: false, isSecret: false, options: [{ label: 'x', description: '' }] },
        { id: 'b', header: 'B', question: 'Second?', isOther: false, isSecret: false, options: [{ label: 'y', description: '' }] },
      ] }
      s._onServerRequest({ id: 48, method: 'item/tool/requestUserInput', params })
      s.respondToQuestion('x', undefined, qs[0][1].toolUseId)
      s._endTurnAbort() // Stop, synchronously after the answer, before the loop resumes
      await tick()
      assert.equal(qs.length, 1, 'no second card on a stopped turn')
      assert.equal(s._permissions.hasPendingPrompt(), false, 'nothing left pending')
      assert.equal(responded.length, 1)
      assert.equal(responded[0][0], 48)
      assert.ok(responded[0][1].error)
    })

    it('a question that times out answers codex with an error', async () => {
      const { s, responded } = open('approve')
      s._permissions._timeoutMs = 20
      capture(s, ['user_question'])
      s._onServerRequest({ id: 49, method: 'item/tool/requestUserInput', params: pick })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(responded[0][0], 49)
      assert.ok(responded[0][1].error)
    })

    it('an unresolved Other sentinel is not passed to codex as the answer', async () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      s._onServerRequest({ id: 47, method: 'item/tool/requestUserInput', params: pick })
      s.respondToQuestion('__chroxy_other__', undefined, qs[0][1].toolUseId)
      await tick()
      assert.equal(responded[0][0], 47)
      assert.ok(responded[0][1].error, 'answered with an error, not the sentinel')
    })

    it('refuses a secret question without showing it', () => {
      const { s, responded } = open('approve')
      const qs = capture(s, ['user_question'])
      const params = { ...pick, questions: [{ ...pick.questions[0], isSecret: true }] }
      s._onServerRequest({ id: 44, method: 'item/tool/requestUserInput', params })
      assert.equal(qs.length, 0, 'a secret question is never put on a card')
      assert.equal(responded[0][0], 44)
      assert.ok(responded[0][1].error, 'answered with an error')
    })

    it('a stopped turn answers codex with an error, not an empty answer', async () => {
      const { s, responded } = open('approve')
      capture(s, ['user_question'])
      s._onServerRequest({ id: 45, method: 'item/tool/requestUserInput', params: pick })
      s._turnAbort.abort()
      await tick()
      assert.equal(responded[0][0], 45)
      assert.ok(responded[0][1].error)
    })

    it('a request with no questions is an error', () => {
      const { s, responded } = open('approve')
      s._onServerRequest({ id: 46, method: 'item/tool/requestUserInput', params: { ...pick, questions: [] } })
      assert.ok(responded[0][1].error)
    })
  })

  describe('MCP connector elicitation surfacing (#6635)', () => {
    const elicitParams = { serverName: 'github', threadId: 't1', mode: 'form', message: 'Allow writing a comment to issue #42?', requestedSchema: {} }

    it('surfaces the elicitation as a prompt naming the connector + message (was -32601 declined)', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 30, method: 'mcpServer/elicitation/request', params: elicitParams })
      assert.equal(reqs.length, 1, 'connector elicitation is surfaced, not silently declined')
      assert.equal(reqs[0][1].tool, 'mcp_elicitation')
      assert.match(reqs[0][1].description, /github/)
      assert.match(reqs[0][1].description, /issue #42/)
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      cleanup()
    })

    it('accept → { action: accept }', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 31, method: 'mcpServer/elicitation/request', params: elicitParams })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(responded, [[31, { action: 'accept' }]])
      cleanup()
    })

    it('deny → { action: decline } (a missed connector approval is now an explicit decline)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 32, method: 'mcpServer/elicitation/request', params: elicitParams })
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      await tick()
      assert.deepEqual(responded, [[32, { action: 'decline' }]])
      cleanup()
    })

    it('abort mid-elicitation → { action: decline } (answers codex, no wedge)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 33, method: 'mcpServer/elicitation/request', params: elicitParams })
      assert.equal(reqs.length, 1)
      s._endTurnAbort()
      await tick()
      assert.deepEqual(responded, [[33, { action: 'decline' }]])
      cleanup()
    })

    it('url-mode surfaces the link in the prompt', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 34, method: 'mcpServer/elicitation/request', params: { serverName: 'github', threadId: 't1', mode: 'url', elicitationId: 'e1', message: 'Authorize access', url: 'https://example.com/oauth' } })
      assert.match(reqs[0][1].description, /https:\/\/example\.com\/oauth/)
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      cleanup()
    })

    it('a REQUIRED-field form is declined even on allow (no incomplete accept until #6684)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      // form-mode with a required property → we can't collect content yet, so an
      // action-only accept could write empty/default params → decline instead.
      s._onServerRequest({ id: 35, method: 'mcpServer/elicitation/request', params: { serverName: 'github', threadId: 't1', mode: 'form', message: 'Fill the release notes', requestedSchema: { required: ['notes'] } } })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(responded, [[35, { action: 'decline' }]], 'required-field form → decline even on allow')
      cleanup()
    })

    it('openai/form is declined even on allow (freeform content not yet collectable)', async () => {
      const { s, cleanup, responded } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 36, method: 'mcpServer/elicitation/request', params: { serverName: 'x', threadId: 't1', mode: 'openai/form', message: 'give feedback', requestedSchema: true } })
      s.respondToPermission(reqs[0][1].requestId, 'allow')
      await tick()
      assert.deepEqual(responded, [[36, { action: 'decline' }]])
      cleanup()
    })

    it('auto mode auto-accepts a connector elicitation (bypass) without prompting', async () => {
      const { s, cleanup, responded } = mkApprovalSession('auto')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 37, method: 'mcpServer/elicitation/request', params: elicitParams })
      await tick()
      assert.equal(reqs.length, 0, 'auto mode does not prompt')
      assert.deepEqual(responded, [[37, { action: 'accept' }]])
      cleanup()
    })

    it('a missing serverName falls back to a generic connector label', () => {
      const { s, cleanup } = mkApprovalSession('approve')
      const reqs = capture(s, ['permission_request'])
      s._onServerRequest({ id: 38, method: 'mcpServer/elicitation/request', params: { threadId: 't1', mode: 'form', message: 'proceed?', requestedSchema: {} } })
      assert.match(reqs[0][1].description, /an MCP connector/)
      s.respondToPermission(reqs[0][1].requestId, 'deny')
      cleanup()
    })
  })

  it('interrupt() aborts a pending approval → Stop unblocks the turn (decline)', async () => {
    const { s, cleanup, responded } = mkApprovalSession()
    capture(s, ['permission_request'])
    s._onServerRequest({ id: 20, method: 'item/commandExecution/requestApproval', params: { command: 'x' } })
    await s.interrupt()
    await tick()
    assert.deepEqual(responded, [[20, { decision: 'decline' }]], 'Stop declined the pending approval')
    cleanup()
  })

  it('switching to Auto drains a pending shell approval as accept (#3729 panic button, #8619)', async () => {
    const { s, cleanup, responded } = mkApprovalSession('approve')
    const requests = capture(s, ['permission_request'])
    s._onServerRequest({ id: 21, method: 'item/commandExecution/requestApproval', params: { command: 'x' } })
    assert.equal(requests.length, 1, 'Approve prompts for the command')
    assert.equal(s.setPermissionMode('auto'), true, 'the switch is accepted')
    await tick()
    assert.equal(s.permissionMode, 'auto')
    assert.deepEqual(responded, [[21, { decision: 'accept' }]], 'the pending prompt is drained as accept')
    s.destroy() // a prompt left pending by a failing switch would otherwise hang the run on its timer
    cleanup()
  })

  it('destroy() clears a pending approval without hanging (no leak)', async () => {
    const { s, cleanup } = mkApprovalSession()
    capture(s, ['permission_request'])
    s._onServerRequest({ id: 14, method: 'item/commandExecution/requestApproval', params: { command: 'x' } })
    assert.equal(s._permissions._pendingPermissions.size, 1, 'one pending approval before destroy')
    await s.destroy()
    assert.equal(s._permissions._pendingPermissions.size, 0, 'destroy cleared the pending approval (no hang/leak)')
    cleanup()
  })

  it('an unsupported serverRequest is declined with a JSON-RPC error', () => {
    const { s, cleanup, responded } = mkApprovalSession()
    s._onServerRequest({ id: 12, method: 'some/futureRequest', params: {} })
    assert.equal(responded[0][0], 12)
    assert.ok(responded[0][1].error, 'answered with an error')
    cleanup()
  })

  // #8374: only a USER Stop is "stopped". `_failTurn()` (a dead app-server, the
  // reconnect watchdog) aborts the same turn controller, and must stay "aborted"
  // so the card and the durable outcome say the prompt expired, not that someone
  // pressed Stop.
  describe('what ended a pending approval (#8374)', () => {
    const resolvedReasons = (s) => {
      const out = []
      s.on('permission_resolved', (d) => out.push(d.reason))
      return out
    }
    const raise = (s) => {
      capture(s, ['permission_request'])
      s._onServerRequest({ id: 61, method: 'item/commandExecution/requestApproval', params: { command: 'x' } })
    }

    it('a user Stop (marked, then interrupt()) resolves it as "stopped"', async () => {
      const { s, cleanup } = mkApprovalSession()
      const reasons = resolvedReasons(s)
      raise(s)
      s._isBusy = true // a prompt is only ever pending inside a running turn
      s.markUserStopInFlight() // what the user-Stop entry point does
      await s.interrupt()
      await tick()
      assert.deepEqual(reasons, ['stopped'])
      cleanup()
    })

    it('a new turn starts with no user Stop in flight, whatever an earlier one left (#8430)', async () => {
      const { s, cleanup } = mkApprovalSession()
      s._isBusy = true
      s.markUserStopInFlight()
      assert.equal(s._permissions.isUserStopInFlight(), true)
      s._isBusy = false
      s._client.request = async () => ({ turn: { id: 't1' } })
      await s.sendMessage('next turn')
      assert.equal(s._permissions.isUserStopInFlight(), false)
      cleanup()
    })

    it('interrupt() alone (scheduler, teardown) is not a user Stop: "aborted"', async () => {
      const { s, cleanup } = mkApprovalSession()
      const reasons = resolvedReasons(s)
      raise(s)
      await s.interrupt()
      await tick()
      assert.deepEqual(reasons, ['aborted'])
      cleanup()
    })

    it('_failTurn() (a dead app-server) resolves it as "aborted", never "stopped"', async () => {
      const { s, cleanup } = mkApprovalSession()
      s.on('error', () => {})
      const reasons = resolvedReasons(s)
      raise(s)
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
      s._failTurn('app-server exited')
      await tick()
      assert.deepEqual(reasons, ['aborted'])
      cleanup()
    })

    it('the reconnect watchdog expiring resolves it as "aborted", never "stopped"', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      const { s, cleanup } = mkApprovalSession()
      try {
        s.on('error', () => {})
        const reasons = resolvedReasons(s)
        raise(s)
        s._isBusy = true
        s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
        s._armReconnectWatchdog()
        mock.timers.tick(2 * 60 * 1000) // the watchdog window (RECONNECT_WATCHDOG_MS)
        assert.deepEqual(reasons, ['aborted'])
      } finally {
        s.destroy()
        mock.timers.reset()
        cleanup()
      }
    })

    it('destroy() resolves it as "aborted", never "stopped"', async () => {
      const { s, cleanup } = mkApprovalSession()
      const reasons = resolvedReasons(s)
      raise(s)
      await s.destroy()
      assert.ok(reasons.every((r) => r !== 'stopped'), 'a teardown is not a Stop')
      cleanup()
    })
  })

  it('an aborted turn scope resolves a pending approval as deny (decline)', async () => {
    const { s, cleanup, responded } = mkApprovalSession()
    const reqs = capture(s, ['permission_request'])
    s._onServerRequest({ id: 13, method: 'item/commandExecution/requestApproval', params: { command: 'sleep 999' } })
    assert.equal(reqs.length, 1)
    s._endTurnAbort() // interrupt()/turn-end aborts the scope
    await tick()
    assert.deepEqual(responded, [[13, { decision: 'decline' }]], 'abort → decline')
    cleanup()
  })
})

describe('CodexAppServerSession — attachments (#6609)', () => {
  const PNG_B64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')

  // #8047 review N8 — every test here that materializes a binary attachment
  // creates a real owner.pid-stamped dir under ATTACH_BASE. Left pointed at
  // the real system tmpdir, a run leaves the empty `chroxy-codex-attach`
  // base behind (harmless, but uncontained — unlike docker-byok's
  // equivalent base after #8047 review N4). Pin it to a per-test sandbox,
  // mirroring docker-byok-session.test.js's file-level beforeEach/afterEach.
  let attachSandbox
  let origAttachBase

  beforeEach(() => {
    attachSandbox = mkdtempSync(join(tmpdir(), 'chroxy-cas-attach-sandbox-'))
    origAttachBase = Object.getOwnPropertyDescriptor(CodexAppServerSession, 'ATTACH_BASE')
    Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', {
      get: () => join(attachSandbox, 'chroxy-codex-attach'),
      configurable: true,
    })
  })

  afterEach(() => {
    if (origAttachBase) Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', origAttachBase)
    rmSync(attachSandbox, { recursive: true, force: true })
  })

  it('text-only input when there are no attachments', () => {
    const { s, cleanup } = mkSession()
    assert.deepEqual(s._buildTurnInput('hi', undefined, 'm1'), [{ type: 'text', text: 'hi' }])
    cleanup()
  })

  it('a binary image becomes a localImage item (codex vision), prompt text unchanged', async () => {
    const { s, cleanup } = mkSession()
    const input = s._buildTurnInput('look at this', [{ type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'shot.png' }], 'm2')
    assert.equal(input[0].type, 'text')
    assert.equal(input[0].text, 'look at this', 'prompt text is not suffixed for an image')
    const img = input.find((i) => i.type === 'localImage')
    assert.ok(img && img.path.endsWith('.png'), 'a localImage item points at the materialized file')
    assert.ok(existsSync(img.path), 'the image bytes were written to disk')
    await s.destroy()
    cleanup()
  })

  it('a document is named in a text suffix, not a localImage', async () => {
    const { s, cleanup } = mkSession()
    const input = s._buildTurnInput('read this', [{ type: 'document', mediaType: 'text/plain', data: Buffer.from('hello').toString('base64'), name: 'notes.txt' }], 'm3')
    assert.equal(input.filter((i) => i.type === 'localImage').length, 0, 'documents are not localImage items')
    assert.match(input[0].text, /notes\.txt|att-1/, 'document referenced in the text suffix')
    await s.destroy()
    cleanup()
  })

  it('a relative file_ref image path is used directly (no copy) as a localImage', () => {
    const { s, cleanup } = mkSession()
    const input = s._buildTurnInput('see', [{ type: 'file_ref', path: 'pics/shot.jpg', name: 'shot.jpg' }], 'm4')
    const img = input.find((i) => i.type === 'localImage')
    assert.equal(img?.path, 'pics/shot.jpg', 'relative file_ref path passed straight through, no temp copy')
    assert.equal(s._attachDir, null, 'no temp dir created when there are no binary attachments')
    cleanup()
  })

  it('destroy() removes the materialized-attachment temp dir', async () => {
    const { s, cleanup } = mkSession()
    s._buildTurnInput('x', [{ type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'a.png' }], 'm5')
    const dir = s._attachDir
    assert.ok(dir && existsSync(dir), 'temp dir created for a binary attachment')
    await s.destroy()
    assert.ok(!existsSync(dir), 'temp dir removed on destroy')
    cleanup()
  })

  it('the attach dir is an owner.pid-stamped session dir under ATTACH_BASE, not a bare mkdtemp (#7373)', async () => {
    const { s, cleanup } = mkSession()
    s._buildTurnInput('x', [{ type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'a.png' }], 'm5')
    const dir = s._attachDir
    // #7373 — a bare `mkdtempSync(join(tmpdir(), 'chroxy-codex-attach-'))` left
    // no liveness signal at all, so a crash-orphaned dir could never be told
    // apart from a live session's. It now lives directly under the dedicated,
    // owned ATTACH_BASE with an owner.pid stamp, the same shape ClaudeTuiSession
    // and CliSession use for their own crash-leaked dirs.
    assert.equal(dirname(dir), CodexAppServerSession.ATTACH_BASE, 'attach dir lives directly under ATTACH_BASE')
    assert.match(basename(dir), /^s-/, 'attach dir is s-prefixed')
    const pidFile = join(dir, OWNER_PID_FILE)
    assert.ok(existsSync(pidFile), 'owner.pid stamped in the attach dir')
    assert.equal(readFileSync(pidFile, 'utf8').trim(), String(process.pid))
    await s.destroy()
    cleanup()
  })

  // #8047 review C1 — the PR's headline security claim ("refuses a
  // symlinked/foreign-uid base, same protection the tui/cli sites have")
  // had no test at either new site. Swapping `ensureOwnedBaseDir(ATTACH_BASE)`
  // for a plain `mkdirSync(base, {recursive:true})` left the whole suite
  // green. Mirrors the pattern in claude-tui-session.test.js's "untrusted
  // sink base dir" describe: plant the base as a symlink to a victim dir,
  // and assert nothing was written THROUGH the link.
  it(
    'refuses a symlinked ATTACH_BASE — no attachment written through the link, turn degrades to text-only (#8047 review C1)',
    { skip: SKIP_NO_SYMLINK },
    () => {
      const baseTmp = mkdtempSync(join(tmpdir(), 'chroxy-cas-basedir-'))
      const origBase = Object.getOwnPropertyDescriptor(CodexAppServerSession, 'ATTACH_BASE')
      try {
        const victim = join(baseTmp, 'victim')
        const squatted = join(baseTmp, 'squatted-attach-base')
        mkdirSync(victim, { recursive: true })
        symlinkSync(victim, squatted)
        Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', { get: () => squatted, configurable: true })

        const { s, cleanup } = mkSession()
        try {
          const input = s._buildTurnInput(
            'look at this',
            [{ type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'shot.png' }],
            'm-symlink',
          )

          assert.equal(s._attachDir, null, 'no attach dir adopted through the symlinked base')
          assert.equal(input.filter((i) => i.type === 'localImage').length, 0,
            'no localImage item — the attachment could not be materialized')
          assert.deepEqual(input, [{ type: 'text', text: 'look at this' }], 'turn degrades to text-only')
          // The whole point: nothing was written THROUGH the link.
          assert.deepEqual(readdirSync(victim), [],
            'a plain mkdirSync would have created the session dir (owner.pid + the attachment) inside the attacker-controlled target')
        } finally {
          cleanup()
        }
      } finally {
        if (origBase) Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', origBase)
        rmSync(baseTmp, { recursive: true, force: true })
      }
    },
  )

  it('skips an absolute / parent-traversing file_ref path (defence-in-depth, #6614)', () => {
    const { s, cleanup } = mkSession()
    for (const bad of ['/etc/passwd.jpg', '../secrets/key.png']) {
      const input = s._buildTurnInput('see', [{ type: 'file_ref', path: bad, name: 'x.png' }], 'm6')
      assert.equal(input.filter((i) => i.type === 'localImage').length, 0, `unconfined file_ref not turned into a localImage: ${bad}`)
      assert.deepEqual(input, [{ type: 'text', text: 'see' }])
    }
    cleanup()
  })

  it('does not silently drop an unattachable attachment (no data, not a file_ref)', () => {
    const { s, cleanup } = mkSession()
    // No throw, prompt still sent; the malformed entry is omitted (and warn-logged).
    const input = s._buildTurnInput('hi', [{ type: 'image', mediaType: 'image/png', name: 'nodata.png' }], 'm7')
    assert.deepEqual(input, [{ type: 'text', text: 'hi' }], 'malformed attachment omitted, prompt preserved')
    cleanup()
  })
})

// ─────────────────────────────────────────────────────────────────────
// #7373 — boot-time sweep of materialized-attachment dirs orphaned by a
// crash. Same ownership rule and test shape as
// ClaudeTuiSession.sweepStaleSinkDirs / CliSession.sweepStaleSidecarDirs.
// ─────────────────────────────────────────────────────────────────────

describe('CodexAppServerSession.sweepStaleAttachDirs (#7373)', () => {
  const DEAD_PID = 999999
  let created = []
  let realKill
  // #8047 review N8 — same containment as the attachments describe above:
  // pin ATTACH_BASE to a per-test sandbox so this describe's own
  // makeAttachDir fixtures don't leave the empty base behind in the real
  // system tmpdir either.
  let attachSandbox
  let origAttachBase

  beforeEach(() => {
    created = []
    // Deterministic dead-pid stub, matching the sibling sink-dir/sidecar-dir
    // sweep suites: don't rely on 999999 being unused, delegate everything
    // else to the real probe so our own live pid still reads alive.
    realKill = process.kill.bind(process)
    mock.method(process, 'kill', (pid, sig) => {
      if (pid === DEAD_PID) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e }
      return realKill(pid, sig)
    })
    attachSandbox = mkdtempSync(join(tmpdir(), 'chroxy-cas-sweep-sandbox-'))
    origAttachBase = Object.getOwnPropertyDescriptor(CodexAppServerSession, 'ATTACH_BASE')
    Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', {
      get: () => join(attachSandbox, 'chroxy-codex-attach'),
      configurable: true,
    })
  })

  afterEach(() => {
    mock.restoreAll()
    for (const d of created) rmSync(d, { recursive: true, force: true })
    if (origAttachBase) Object.defineProperty(CodexAppServerSession, 'ATTACH_BASE', origAttachBase)
    rmSync(attachSandbox, { recursive: true, force: true })
  })

  function makeAttachDir(suffix, pidContent) {
    const base = CodexAppServerSession.ATTACH_BASE
    mkdirSync(base, { recursive: true })
    const dir = join(base, `s-test-${suffix}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dir, { recursive: true })
    if (pidContent !== undefined) writeFileSync(join(dir, OWNER_PID_FILE), pidContent)
    created.push(dir)
    return dir
  }

  it('sweeps a DEAD-owner attach dir', () => {
    const dir = makeAttachDir('dead', String(DEAD_PID))
    const result = CodexAppServerSession.sweepStaleAttachDirs({ info() {}, warn() {} })
    assert.ok(!existsSync(dir), 'dead-owner attach dir swept')
    assert.ok(result.swept >= 1)
  })

  it('keeps a LIVE-owner attach dir', () => {
    const dir = makeAttachDir('live', String(process.pid))
    const result = CodexAppServerSession.sweepStaleAttachDirs({ info() {}, warn() {} })
    assert.ok(existsSync(dir), 'live-owner attach dir kept')
    assert.ok(result.kept >= 1)
  })

  it('sweeps a pidfile-less orphan once past the grace window', () => {
    const dir = makeAttachDir('orphan', undefined)
    const past = new Date(Date.now() - 120_000)
    utimesSync(dir, past, past)
    CodexAppServerSession.sweepStaleAttachDirs({ info() {}, warn() {} })
    assert.ok(!existsSync(dir), 'aged pidfile-less attach dir swept')
  })
})

// #6692 — codex reports cached input as a SUBSET of inputTokens (OpenAI
// convention). Chroxy's accounting keys are additive, so _mapUsage must split
// into uncached input + cache_read (previously the cache count lived only
// under `cached_input_tokens`, a key _trackUsage never reads — dropped).
describe('usage mapping (#6692)', () => {
  it('splits subset-cached input into uncached input + cache_read and synthesizes modelUsage', () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5.1-codex' })
    const ev = capture(s, ['result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s._onNotification({
      method: 'thread/tokenUsage/updated',
      params: { usage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 42 } },
    })
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 7 } } })
    assert.equal(ev.length, 1)
    const r = ev[0][1]
    assert.deepEqual(r.usage, {
      input_tokens: 400,
      output_tokens: 42,
      cache_read_input_tokens: 600,
      cached_input_tokens: 600, // deprecated duplicate, one release
    })
    assert.deepEqual(r.modelUsage, {
      'gpt-5.1-codex': {
        input_tokens: 400,
        output_tokens: 42,
        cache_read_input_tokens: 600,
        cache_creation_input_tokens: 0,
        web_search_requests: 0,
        cost_usd: null,
      },
    })
    cleanup()
  })

  it('a turn with no tokenUsage notification emits usage null and no fabricated modelUsage', () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5.1-codex' })
    const ev = capture(s, ['result'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
    s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 7 } } })
    assert.equal(ev[0][1].usage, null)
    assert.equal(ev[0][1].modelUsage, null)
    cleanup()
  })

  it('clamps an additive-reporting future build instead of going negative', () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5.1-codex' })
    // cached > input: impossible under subset semantics; the split clamps to 0
    const mapped = s._mapUsage({ usage: { inputTokens: 100, cachedInputTokens: 600, outputTokens: 1 } })
    assert.equal(mapped.input_tokens, 0)
    assert.equal(mapped.cache_read_input_tokens, 600)
    cleanup()
  })
})

// #6829 — the permission-rule accessors that #6826 gave SdkSession/ByokSession
// but left off CodexAppServerSession, so a codex session's rules never broadcast
// (permission_rules_updated) or replayed on reconnect (ws-history gates on the
// getters). Mirrors the SdkSession seeding test in
// settings-handlers-permission-rules.test.js.
describe('CodexAppServerSession — permission rule accessors (#6829)', () => {
  it('getPermissionRules / getPersistentPermissionRules / setPersistentPermissionRules delegate to the PermissionManager', () => {
    const { s, cleanup } = mkSession()
    try {
      // Session rules — codex keeps setPermissionRules OFF (sessionRules:false in
      // the picker), so seed the manager directly to prove the getter delegates.
      s._permissions.setRules([{ tool: 'Read', decision: 'allow' }])
      assert.deepEqual(s.getPermissionRules(), [{ tool: 'Read', decision: 'allow' }])

      // Persistent (project) rules — the setter re-seeds the in-memory set, the
      // getter tags each `persist:'project'` (the shape the wire broadcast carries).
      s.setPersistentPermissionRules([{ tool: 'Write', decision: 'allow' }])
      assert.deepEqual(s.getPersistentPermissionRules(), [
        { tool: 'Write', decision: 'allow', persist: 'project' },
      ])
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('seeds persistent rules from the injected rule store for its cwd', async () => {
    const { PermissionRuleStore } = await import('../src/permission-rule-store.js')
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-codex-seed-'))
    try {
      const store = new PermissionRuleStore({
        filePath: join(dir, 'permission-rules.json'),
        logger: { info() {}, warn() {}, error() {} },
      })
      store.addRule('/proj/codex-seed', { tool: 'apply_patch', decision: 'allow' })

      const { s, cleanup } = mkSession({ cwd: '/proj/codex-seed', permissionRuleStore: store })
      assert.deepEqual(s.getPersistentPermissionRules(), [
        { tool: 'apply_patch', decision: 'allow', persist: 'project' },
      ])
      s.destroy()
      cleanup()

      // A codex session in a DIFFERENT cwd does not inherit the rule.
      const other = mkSession({ cwd: '/proj/other', permissionRuleStore: store })
      assert.deepEqual(other.s.getPersistentPermissionRules(), [])
      other.s.destroy()
      other.cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getPermissionRules / getPersistentPermissionRules return [] when the delegate is absent', () => {
    const { s, cleanup } = mkSession()
    try {
      delete s._permissions.getRules
      delete s._permissions.getPersistentRules
      assert.deepEqual(s.getPermissionRules(), [])
      assert.deepEqual(s.getPersistentPermissionRules(), [])
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
// #7729 — start() under test for the FIRST time.
//
// Until now `start()` had no unit coverage at all: it builds a real
// CodexAppServerClient (which spawns `codex app-server`), so the suite could
// only reach around it. `session-manager-codex-sandbox.test.js` said so in a
// comment and REPRODUCED start()'s sandbox line instead of calling it — a test
// that reimplements its subject cannot go red for the subject's bugs. The
// `clientFactory` seam replaces that: the stub below answers JSON-RPC with the
// shapes the live binary answers (codex-cli 0.154.0, recorded on the epic:
// github.com/blamechris/chroxy/issues/7721#issuecomment-5644101381), and the
// real start() runs over it. No test spawns a binary.
// ---------------------------------------------------------------------------

// A stub CodexAppServerClient: an EventEmitter with initialize/request/kill.
// `calls` records every (method, params) pair so a test can assert the EXACT
// wire params start() and sendMessage() send.
function stubClient(responses = {}) {
  const calls = []
  const c = new EventEmitter()
  c.initialize = async (params) => {
    calls.push(['initialize', params])
    return responses.initialize ?? { userAgent: 'codex_cli_rs/0.154.0 (x) chroxy' }
  }
  c.request = async (method, params) => {
    calls.push([method, params])
    if (Object.hasOwn(responses, method)) return responses[method]
    // Anything unstubbed (e.g. the fire-and-forget model/list catalog probe)
    // answers an empty object — a cannot-parse, which leaves the catalog UNSET.
    return {}
  }
  c.kill = () => {}
  return { client: c, calls }
}

// The live `thread/start` result, trimmed to the fields this session reads.
//
// Provenance is the UNTRIMMED codex-cli 0.154.0 capture,
// https://github.com/blamechris/chroxy/issues/7721#issuecomment-5646200933 —
// which carries the nested `thread` object (`id`, `model`, `reasoningEffort`,
// `cliVersion`, …) alongside the top-level fields, with `thread.model` /
// `thread.reasoningEffort` MIRRORING the top-level `model` /
// `reasoningEffort`. `thread` is in `ThreadStartResponse.required`. Nothing
// here is synthetic: the nested object is what exercises `start()`'s
// `started?.thread?.id` read (the sole source of `_threadId`) and
// `_captureBootedModel`'s `thread.model` branch, so do not trim it away on the
// belief that it was invented.
const THREAD_START_ECHO = Object.freeze({
  model: 'gpt-5.5',
  reasoningEffort: 'xhigh',
  modelProvider: 'openai',
  approvalPolicy: 'on-request',
  thread: { id: 'th-1', model: 'gpt-5.5', reasoningEffort: 'xhigh', cliVersion: '0.154.0' },
})
const FIRST_PARTY_CONFIG = Object.freeze({ config: { model_provider: 'openai' }, origins: {} })

function mkStartedSession(extraOpts = {}, responses = {}) {
  const stub = stubClient(responses)
  const { s, cleanup } = mkSession({ clientFactory: () => stub.client, ...extraOpts })
  return { s, cleanup, ...stub }
}

// Codex offers its question tool outside Plan mode only behind an experimental
// feature, so every thread asks for it. The feature must never cost a session:
// a Codex that refuses the override starts without it, and one that ignores it
// is caught by the check after start. Each case logs exactly one line.
describe('CodexAppServerSession — Codex question tool feature', () => {
  const FLAG = 'features.default_mode_request_user_input'
  const configError = () => Object.assign(new Error('failed to load configuration: unknown variant\nin `features`\n'), { jsonRpcCode: -32600 })
  let lines = []
  const listen = (entry) => { if (entry.component === 'codex-app-server' || entry.component?.startsWith('codex-app-server')) lines.push(entry) }
  beforeEach(() => { lines = []; addLogListener(listen) })
  afterEach(() => removeLogListener(listen))
  const featureLines = () => lines.filter((e) => e.message.includes('default_mode_request_user_input'))
  // The check is fire-and-forget; let its stub promise chain settle.
  const settle = async (s) => { for (let i = 0; i < 50 && ['requested', null].includes(s._questionToolState); i++) await new Promise((r) => setImmediate(r)) }

  // A stub whose thread/start and experimentalFeature/list are scripted.
  function scripted({ start, list }) {
    const stub = stubClient({})
    const plain = stub.client.request
    stub.client.request = async (method, params) => {
      if (method === 'thread/start') { stub.calls.push([method, params]); return start(params) }
      if (method === 'experimentalFeature/list') { stub.calls.push([method, params]); return list(params) }
      return plain(method, params)
    }
    const { s, cleanup } = mkSession({ clientFactory: () => stub.client })
    return { s, cleanup, calls: stub.calls }
  }
  const starts = (calls) => calls.filter(([m]) => m === 'thread/start').map(([, p]) => p)
  const featureList = (enabled) => async () => ({ data: [{ name: 'other_feature', enabled: true, defaultEnabled: false, stage: 'beta' }, ...(enabled === undefined ? [] : [{ name: 'default_mode_request_user_input', enabled, defaultEnabled: false, stage: 'underDevelopment' }])], nextCursor: null })

  it('asks for the feature on thread/start, alongside any other config override', async () => {
    const { s, cleanup, calls } = scripted({ start: async () => THREAD_START_ECHO, list: featureList(true) })
    try {
      await s.start()
      const [params] = starts(calls)
      assert.equal(params.config[FLAG], true)
      await settle(s)
      assert.equal(s._questionToolState, 'on')
      const list = calls.find(([m]) => m === 'experimentalFeature/list')
      assert.equal(list[1].threadId, THREAD_START_ECHO.thread.id, 'the check reads THIS thread\'s feature state')
      assert.equal(featureLines().length, 1)
      assert.equal(featureLines()[0].level, 'info')
    } finally { s.destroy(); cleanup() }
  })

  it('keeps the operator\'s effort override when it adds the feature', async () => {
    const { s, cleanup, calls } = scripted({ start: async () => THREAD_START_ECHO, list: featureList(true) })
    try {
      s._reasoningEffortOverride = 'xhigh'
      await s.start()
      assert.deepEqual(starts(calls)[0].config, { model_reasoning_effort: 'xhigh', [FLAG]: true })
    } finally { s.destroy(); cleanup() }
  })

  it('a Codex that refuses the feature still starts the thread, without it, and logs one line', async () => {
    const { s, cleanup, calls } = scripted({
      start: async (params) => { if (params.config?.[FLAG]) throw configError(); return THREAD_START_ECHO },
      list: featureList(true),
    })
    const ready = []
    s.on('ready', (p) => ready.push(p))
    try {
      await s.start()
      const sent = starts(calls)
      assert.equal(sent.length, 2, 'one retry')
      assert.equal(sent[0].config[FLAG], true)
      assert.equal(sent[1].config, undefined, 'the retry carries exactly the params it would have without the feature')
      assert.deepEqual({ ...sent[0], config: undefined }, { ...sent[1], config: undefined })
      assert.equal(ready.length, 1)
      assert.equal(s._threadId, THREAD_START_ECHO.thread.id)
      assert.equal(s._questionToolState, 'refused')
      await settle(s)
      assert.equal(calls.some(([m]) => m === 'experimentalFeature/list'), false, 'nothing to check once refused')
      assert.equal(featureLines().length, 1)
      assert.equal(featureLines()[0].level, 'warn')
      assert.ok(featureLines()[0].message.includes('plain chat'), 'the line says what the user will see')
    } finally { s.destroy(); cleanup() }
  })

  for (const [name, err] of [
    ['an error without a JSON-RPC code', new Error('failed to load configuration: bad')],
    ['an internal error that mentions config', Object.assign(new Error('config store locked'), { jsonRpcCode: -32603 })],
  ]) {
    it(`does not retry ${name}`, async () => {
      const { s, cleanup, calls } = scripted({ start: async () => { throw err }, list: featureList(true) })
      s.on('error', () => {})
      try {
        await assert.rejects(s.start())
        assert.equal(starts(calls).length, 1)
      } finally { s.destroy(); cleanup() }
    })
  }

  it('logs nothing about the feature once the session is destroyed', async () => {
    let answer
    const { s, cleanup } = scripted({ start: async () => THREAD_START_ECHO, list: () => new Promise((resolve, reject) => { answer = reject }) })
    try {
      await s.start()
      s.destroy()
      answer(Object.assign(new Error('codex app-server is closed'), { jsonRpcCode: -32603 }))
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
      assert.equal(featureLines().length, 0)
    } finally { cleanup() }
  })

  it('does not retry an error that is not a configuration rejection', async () => {
    const { s, cleanup, calls } = scripted({
      start: async () => { throw Object.assign(new Error('thread store unavailable'), { jsonRpcCode: -32603 }) },
      list: featureList(true),
    })
    s.on('error', () => {})
    try {
      await assert.rejects(s.start(), /thread store unavailable/)
      assert.equal(starts(calls).length, 1)
      assert.equal(featureLines().length, 0)
    } finally { s.destroy(); cleanup() }
  })

  it('a retry that fails too throws its own error and blames nothing on the feature', async () => {
    const { s, cleanup, calls } = scripted({
      start: async (params) => { if (params.config?.[FLAG]) throw configError(); throw Object.assign(new Error('failed to load configuration: bad config.toml'), { jsonRpcCode: -32600 }) },
      list: featureList(true),
    })
    s.on('error', () => {})
    try {
      await assert.rejects(s.start(), /bad config\.toml/)
      assert.equal(starts(calls).length, 2)
      assert.equal(featureLines().length, 0)
    } finally { s.destroy(); cleanup() }
  })

  for (const [name, list, state] of [
    ['does not know the feature', featureList(undefined), 'off'],
    ['reports it off', featureList(false), 'off'],
    ['cannot list features', async () => { throw Object.assign(new Error('method not found'), { jsonRpcCode: -32601 }) }, 'unconfirmed'],
  ]) {
    it(`a Codex that ${name} still starts, and logs one warning`, async () => {
      const { s, cleanup } = scripted({ start: async () => THREAD_START_ECHO, list })
      try {
        await s.start()
        assert.equal(s._threadId, THREAD_START_ECHO.thread.id)
        await settle(s)
        assert.equal(s._questionToolState, state)
        assert.equal(featureLines().length, 1)
        assert.equal(featureLines()[0].level, 'warn')
        assert.ok(featureLines()[0].message.includes('plain chat'))
      } finally { s.destroy(); cleanup() }
    })
  }

  it('follows the feature list across pages', async () => {
    const pages = [
      { data: [{ name: 'a', enabled: true, defaultEnabled: true, stage: 'stable' }], nextCursor: 'p2' },
      { data: [{ name: 'default_mode_request_user_input', enabled: true, defaultEnabled: false, stage: 'underDevelopment' }], nextCursor: null },
    ]
    const { s, cleanup, calls } = scripted({ start: async () => THREAD_START_ECHO, list: async (p) => (p.cursor === 'p2' ? pages[1] : pages[0]) })
    try {
      await s.start()
      await settle(s)
      assert.equal(s._questionToolState, 'on')
      assert.deepEqual(calls.filter(([m]) => m === 'experimentalFeature/list').map(([, p]) => p.cursor ?? null), [null, 'p2'])
    } finally { s.destroy(); cleanup() }
  })

  it('a feature check that never answers does not hold up the session', async () => {
    const { s, cleanup } = scripted({ start: async () => THREAD_START_ECHO, list: () => new Promise(() => {}) })
    const ready = []
    s.on('ready', (p) => ready.push(p))
    try {
      await s.start()
      assert.equal(ready.length, 1)
      assert.equal(s._questionToolState, 'requested')
    } finally { s.destroy(); cleanup() }
  })
})

describe('CodexAppServerSession — start() over a stub client (#7729)', () => {
  for (const kind of ['restore', 'takeover']) {
    for (const phase of ['initialize', 'thread/resume']) {
      it(`#9781 refuses input during ${phase} for a ${kind} and never replays it at ready`, async () => {
        const dir = mkdtempSync(join(tmpdir(), 'chroxy-cas-resume-'))
        const opts = {
          cwd: dir, codexSandbox: 'read-only',
          nativeHostResolver: () => 'fixture-host', nativeOwnerResolver: () => 'fixture-owner',
          nativeResumePersist: () => true,
        }
        const initialize = { userAgent: 'codex_cli_rs/0.154.0 (x) chroxy', codexHome: dir }
        const echo = {
          ...THREAD_START_ECHO, cwd: dir, approvalsReviewer: 'user',
          thread: { ...THREAD_START_ECHO.thread, cwd: dir, ephemeral: false, modelProvider: 'openai' },
          sandbox: { type: 'readOnly', networkAccess: false },
        }
        const fresh = mkStartedSession(opts, { initialize, 'thread/start': echo })
        let resumed
        try {
          await fresh.s.start()
          const locator = fresh.s.nativeResumeState
          assert.ok(locator, 'the fixture must provide a verified native thread')
          await fresh.s.destroy()
          let release
          const gate = new Promise(resolve => { release = resolve })
          resumed = mkStartedSession({
            ...opts,
            ...(kind === 'restore' ? { nativeResume: locator, isRestore: true } : { takeoverThreadId: locator.threadId }),
          }, { initialize, 'thread/resume': echo, [phase]: gate })
          const { s, calls } = resumed
          const events = capture(s, ['message_queued', 'message_dequeued', 'error'])
          const admissions = []
          const starting = s.start()
          await new Promise(resolve => setImmediate(resolve))
          assert.ok(calls.some(([method]) => method === phase), 'startup reached the controlled response')
          assert.equal(s.providerRuntimeCapabilities.inputReady, false)
          await s.sendMessage('too soon', [], { onInputAdmission: value => admissions.push(value) })
          release(phase === 'initialize' ? initialize : echo)
          await starting
          await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(admissions, [{
            status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
            reason: 'not_runnable', message: 'The provider session is not started.',
          }])
          assert.equal(events.filter(([event]) => event === 'error').length, 1)
          assert.equal(events.some(([event]) => event === 'message_queued' || event === 'message_dequeued'), false)
          assert.equal(calls.some(([method]) => method === 'turn/start' || method === 'thread/start'), false)
          assert.equal(s.providerRuntimeCapabilities.inputReady, true)
          await s.sendMessage('new input once')
          assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['new input once'])
        } finally {
          await fresh.s.destroy(); fresh.cleanup()
          if (resumed) { await resumed.s.destroy(); resumed.cleanup() }
          rmSync(dir, { recursive: true, force: true })
        }
      })
    }
  }

  it('#9781 holds input during initialize and delivers it once after ready', async () => {
    let resolveInitialize
    const { s, cleanup, client, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    client.initialize = (params) => {
      calls.push(['initialize', params])
      return new Promise(resolve => { resolveInitialize = resolve })
    }
    const admissions = []
    const events = capture(s, ['ready', 'message_queued', 'message_dequeued', 'error'])
    try {
      const starting = s.start()
      assert.equal(s.providerRuntimeCapabilities.inputReady, false)
      await s.sendMessage('first prompt', undefined, { clientMessageId: 'early', onInputAdmission: value => admissions.push(value) })
      assert.deepEqual(admissions, [{ status: 'queued', delivery: 'queued' }])
      assert.equal(calls.some(([method]) => method === 'turn/start'), false)

      resolveInitialize({ userAgent: 'codex_cli_rs/0.154.0 (x) chroxy' })
      await starting
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(s.providerRuntimeCapabilities.inputReady, true)
      const turns = calls.filter(([method]) => method === 'turn/start')
      assert.equal(turns.length, 1)
      assert.equal(turns[0][1].input[0].text, 'first prompt')
      assert.deepEqual(admissions, [
        { status: 'queued', delivery: 'queued' },
        { status: 'accepted', delivery: 'dispatch_started' },
      ])
      assert.deepEqual(events.map(([event]) => event), ['message_queued', 'ready', 'message_dequeued'])
      assert.deepEqual(events[2][1], { clientMessageId: 'early', queueLength: 0, reason: 'flush', origin: 'user' })
      assert.equal(s.providerRuntimeCapabilities.inputReady, true,
        'busy established sessions remain input-admissible for follow-up queuing')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('#9781 holds through thread/start and keeps early sends ahead of input sent at ready', async () => {
    let resolveThread
    const thread = new Promise(resolve => { resolveThread = resolve })
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': thread })
    const events = capture(s, ['message_queued', 'message_dequeued', 'error'])
    s.on('ready', () => { void s.sendMessage('third', [], { clientMessageId: 'c' }) })
    try {
      const starting = s.start()
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(calls.some(([method]) => method === 'thread/start'), 'thread/start is waiting on the controlled response')
      assert.equal(s.providerRuntimeCapabilities.inputReady, false)
      await s.sendMessage('first', [], { clientMessageId: 'a' })
      await s.sendMessage('second', [], { clientMessageId: 'b' })
      assert.equal(calls.some(([method]) => method === 'turn/start'), false)
      resolveThread(THREAD_START_ECHO)
      await starting
      await new Promise(resolve => setImmediate(resolve))
      for (let completed = 0; completed < 3; completed++) {
        const turns = calls.filter(([method]) => method === 'turn/start')
        assert.equal(turns.length, completed + 1, 'only one queued turn runs at a time')
        s._onNotification({ method: 'turn/completed', params: { turn: {} } })
        await new Promise(resolve => setImmediate(resolve))
      }
      assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['first', 'second', 'third'])
      assert.deepEqual(events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason]), [['a', 'flush'], ['b', 'flush'], ['c', 'flush']])
      assert.equal(events.filter(([event]) => event === 'error').length, 0)
    } finally { await s.destroy(); cleanup() }
  })

  for (const busyAt of ['before readiness', 'during deferred drain']) {
    it(`#9781 keeps held input FIFO when a native turn starts ${busyAt}`, async () => {
      let resolveThread
      const thread = new Promise(resolve => { resolveThread = resolve })
      const { s, cleanup, client, calls } = mkStartedSession({}, { 'thread/start': thread })
      const events = capture(s, ['message_queued', 'message_dequeued'])
      const nativeStarted = () => client.emit('notification', { method: 'turn/started', params: { turn: { id: 'native-live' } } })
      if (busyAt === 'during deferred drain') s.on('ready', nativeStarted)
      try {
        const starting = s.start()
        await new Promise(resolve => setImmediate(resolve))
        await s.sendMessage('A', [], { clientMessageId: 'a' })
        await s.sendMessage('B', [], { clientMessageId: 'b' })
        if (busyAt === 'before readiness') nativeStarted()
        resolveThread(THREAD_START_ECHO)
        await starting
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(calls.some(([method]) => method === 'turn/start'), false, 'the native turn owns dispatch until completion')
        assert.deepEqual(s._outgoingQueue.map(item => item.prompt), ['A', 'B'], 'the drain must not rotate the busy queue')
        if (busyAt === 'before readiness') {
          assert.equal(events.filter(([event]) => event === 'message_dequeued').length, 0, 'busy readiness must not shift held input')
        }
        for (const id of ['native-live', 'queued-a', 'queued-b']) {
          client.emit('notification', { method: 'turn/completed', params: { turn: { id, status: 'completed' } } })
          await new Promise(resolve => setImmediate(resolve))
        }
        assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['A', 'B'])
        assert.deepEqual(events.filter(([event, payload]) => event === 'message_dequeued' && payload.reason === 'flush').slice(-2).map(([, payload]) => payload.clientMessageId), ['a', 'b'])
      } finally { await s.destroy(); cleanup() }
    })
  }

  it('#9781 cancels held follow-ups after an unexpected client exit without later dispatch', async () => {
    const { s, cleanup, client, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    const events = capture(s, ['error', 'message_dequeued'])
    const dequeues = () => events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason, p.queueLength])
    try {
      await s.start()
      assert.equal(s.providerRuntimeCapabilities.inputReady, true)
      await s.sendMessage('busy turn')
      assert.equal(s._isBusy, true)
      await s.sendMessage('first held', [], { clientMessageId: 'a' })
      await s.sendMessage('second held', [], { clientMessageId: 'b' })
      assert.deepEqual(s._outgoingQueue.map(item => item.prompt), ['first held', 'second held'])

      client.emit('exit', { code: 1, signal: null })
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(events.map(([event]) => event), ['error', 'message_dequeued', 'message_dequeued'],
        'the failed turn must be reported before cancelling its follow-ups')
      assert.match(events[0][1].message, /Codex app-server exited/)
      const cancelled = [
        ['a', 'cancelled', 'start_failed', 1],
        ['b', 'cancelled', 'start_failed', 0],
      ]
      assert.deepEqual(dequeues(), cancelled)
      assert.equal(s._outgoingQueue.length, 0)
      assert.equal(s.providerRuntimeCapabilities.inputReady, false)
      assert.equal(s._isBusy, false)

      for (const notification of [
        { method: 'turn/completed', params: { turn: { id: 'late-busy', status: 'completed' } } },
        { method: 'turn/started', params: { turn: { id: 'late-native' } } },
        { method: 'turn/completed', params: { turn: { id: 'late-native', status: 'completed' } } },
        { method: 'error', params: { error: { message: 'late failure' } } },
      ]) {
        client.emit('notification', notification)
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(dequeues(), cancelled, 'later events must not change or repeat the cancelled outcomes')
        assert.equal(s._outgoingQueue.length, 0)
      }
      assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['busy turn'],
        'held messages must never be dispatched')
    } finally { await s.destroy(); cleanup() }
  })

  for (const destroyImmediately of [false, true]) {
    for (const [held, shifted] of [[1, 1], [2, 1], [3, 2]]) {
      it(`#10187 settles ${shifted} shifted and ${held - shifted} held follow-ups on exit${destroyImmediately ? ' then immediate destroy' : ''}`, async () => {
        const { s, cleanup, client, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
        const events = capture(s, ['error', 'message_dequeued'])
        const ids = ['a', 'b', 'c'].slice(0, held)
        const expected = ids.map((id, i) => [id, 'cancelled', 'start_failed', held - i - 1])
        const dequeues = () => events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason, p.queueLength])
        try {
          await s.start()
          await s.sendMessage('busy turn')
          for (const id of ids) await s.sendMessage(`follow-up ${id}`, [], { clientMessageId: id })
          // The terminal error shifts a follow-up; exit and destroy land before its next-tick send.
          client.emit('notification', { method: 'error', params: { error: { message: 'terminal turn failure' } } })
          for (let i = 1; i < shifted; i++) s.dequeueNextOutgoing()
          assert.equal(s._dequeuesInFlight, shifted)
          assert.deepEqual(dequeues(), [])
          client.emit('exit', { code: 1, signal: null })
          assert.equal(s._dequeuesInFlight, 0)
          assert.equal(s._deferredDequeues.size, 0)
          const destroying = destroyImmediately ? s.destroy() : null
          await destroying
          await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(dequeues(), expected, 'each undispatched item gets exactly one outcome with a descending remaining count')
          assert.equal(s._dequeuesInFlight, 0)
          assert.equal(s._deferredDequeues.size, 0)
          assert.deepEqual(s.getQueuedFollowUps(), [])
          assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, [])
          assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['busy turn'])
          client.emit('exit', { code: 1, signal: null })
          client.emit('notification', { method: 'turn/completed', params: { turn: { status: 'completed' } } })
          await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(dequeues(), expected, 'late events and deferred callbacks cannot settle an item twice')
          assert.equal(s._dequeuesInFlight, 0)
          assert.equal(s._deferredDequeues.size, 0)
        } finally { await s.destroy(); cleanup() }
      })
    }
  }

  for (const destroyImmediately of [false, true]) {
    it(`#10187 preserves Stop for a shifted follow-up on exit${destroyImmediately ? ' then immediate destroy' : ''}`, async () => {
      const { s, cleanup, client, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
      const events = capture(s, ['error', 'message_dequeued'])
      const dequeues = () => events.filter(([event]) => event === 'message_dequeued').map(([, p]) => p)
      try {
        await s.start()
        await s.sendMessage('busy turn')
        await s.sendMessage('first held', [], { clientMessageId: 'a', attempt: 2 })
        await s.sendMessage('second held', [], { clientMessageId: 'b' })
        client.emit('notification', { method: 'error', params: { error: { message: 'terminal turn failure' } } })
        assert.equal(s._dequeuesInFlight, 1)
        const stopping = s.interrupt()
        client.emit('exit', { code: 1, signal: null })
        assert.equal(s._dequeuesInFlight, 0)
        assert.equal(s._deferredDequeues.size, 0)
        const destroying = destroyImmediately ? s.destroy() : null
        await stopping
        await destroying
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(dequeues().map(p => [p.clientMessageId, p.reason, p.notSentReason, p.queueLength]), [
          ['b', 'interrupted', undefined, 1],
          ['a', 'interrupted', undefined, 0],
        ], 'Stop must retain the interrupted outcome that cancels client delivery retries')
        const wire = new EventNormalizer().normalize('message_dequeued', dequeues()[1], { sessionId: 's1' }).messages[0].msg
        assert.equal(wire.reason, 'interrupted')
        assert.equal(wire.clientMessageId, 'a')
        assert.equal(wire.attempt, 2)
        assert.equal(s._dequeuesInFlight, 0)
        assert.equal(s._deferredDequeues.size, 0)
        assert.deepEqual(s.getQueuedFollowUps(), [])
        assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, [])
        assert.deepEqual(calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['busy turn'])
      } finally { await s.destroy(); cleanup() }
    })
  }

  for (const phase of ['initialize', 'thread/start']) {
    for (const destroyImmediately of [false, true]) {
      it(`#10187 refuses reentrant input from startup exit errors during ${phase}${destroyImmediately ? ' then immediate destroy' : ''}`, async () => {
        let failStart
        const waiting = new Promise((_, reject) => { failStart = reject })
        const { s, cleanup, client, calls } = mkStartedSession(
          { binaryFailureLabeler: () => null },
          { 'thread/start': THREAD_START_ECHO, [phase]: waiting },
        )
        const events = capture(s, ['message_queued', 'message_dequeued', 'error'])
        const sends = []
        const admissions = []
        const attempted = new Set()
        s.on('error', ({ message }) => {
          const id = message.startsWith('Message not sent:') ? 'notice-listener' : message.startsWith('Codex app-server exited') ? 'exit-listener' : null
          if (!id || attempted.has(id)) return
          attempted.add(id)
          sends.push(s.sendMessage(`reentrant ${id}`, [], { clientMessageId: id, onInputAdmission: a => admissions.push([id, a]) }))
        })
        try {
          const starting = s.start()
          const rejected = assert.rejects(starting, /fixture client exit/)
          await new Promise(resolve => setImmediate(resolve))
          assert.ok(calls.some(([method]) => method === phase))
          await s.sendMessage('held input', [], { clientMessageId: 'held' })
          failStart(new Error('fixture client exit'))
          client.emit('exit', { code: 1, signal: null })
          const destroying = destroyImmediately ? s.destroy() : null
          await rejected
          await destroying
          await Promise.all(sends)
          await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(admissions.map(([id, a]) => [id, a.status, a.delivery, a.reason]), [
            ['exit-listener', 'rejected', 'not_dispatched', 'not_runnable'],
            ['notice-listener', 'rejected', 'not_dispatched', 'not_runnable'],
          ], 'terminal exit events must not admit reentrant input into a dead startup queue')
          assert.deepEqual(events.filter(([event]) => event === 'message_queued').map(([, p]) => p.clientMessageId), ['held'])
          assert.deepEqual(events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason]), [
            ['held', 'cancelled', 'start_failed'],
          ])
          assert.equal(events.filter(([event, p]) => event === 'error' && p.message.startsWith('Message not sent:')).length, 1)
          assert.equal(s._starting, false)
          assert.equal(s._outgoingQueue.length, 0)
          assert.equal(s._dequeuesInFlight, 0)
          assert.equal(s._deferredDequeues.size, 0)
          assert.deepEqual(s.getQueuedFollowUps(), [])
          assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, [])
          assert.equal(calls.some(([method]) => method === 'turn/start'), false)
        } finally { failStart(new Error('fixture client exit')); await s.destroy(); cleanup() }
      })
    }
  }

  for (const phase of ['initialize', 'thread/start']) {
    for (const destroyImmediately of [false, true]) {
      it(`#10187 exit during ${phase}${destroyImmediately ? ' then immediate destroy' : ''} reports the failed-to-start notice once`, async () => {
        let failStart
        const waiting = new Promise((_, reject) => { failStart = reject })
        const { s, cleanup, client, calls } = mkStartedSession(
          { binaryFailureLabeler: () => null },
          { 'thread/start': THREAD_START_ECHO, [phase]: waiting },
        )
        const events = capture(s, ['message_dequeued', 'error', 'ready'])
        try {
          const starting = s.start()
          const rejected = assert.rejects(starting, /fixture client exit/)
          await new Promise(resolve => setImmediate(resolve))
          assert.ok(calls.some(([method]) => method === phase), 'the startup request is pending')
          await s.sendMessage('first', [], { clientMessageId: 'a' })
          await s.sendMessage('second', [], { clientMessageId: 'b' })
          // The transport rejects pending requests before emitting exit. The
          // start catch runs later, after a possible synchronous destroy.
          failStart(new Error('fixture client exit'))
          client.emit('exit', { code: 1, signal: null })
          const destroying = destroyImmediately ? s.destroy() : null
          await rejected
          await destroying
          await new Promise(resolve => setImmediate(resolve))
          assert.deepEqual(events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason, p.queueLength]), [
            ['a', 'cancelled', 'start_failed', 1],
            ['b', 'cancelled', 'start_failed', 0],
          ])
          const errors = events.filter(([event]) => event === 'error').map(([, p]) => p)
          assert.ok(errors.some(p => /Codex app-server exited/.test(p.message)))
          const notices = errors.filter(p => /Message not sent:.*Codex app-server failed to start/.test(p.message))
          assert.equal(notices.length, 1, 'exit must not swallow or duplicate the held-input notice')
          assert.equal(notices[0].recoverable, false)
          assert.equal(s.providerRuntimeCapabilities.inputReady, false)
          assert.deepEqual(s.getQueuedFollowUps(), [])
          assert.equal(s._outgoingQueue.length, 0)
          assert.equal(calls.some(([method]) => method === 'turn/start'), false)
          assert.equal(events.some(([event]) => event === 'ready'), false)
        } finally { failStart(new Error('fixture client exit')); await s.destroy(); cleanup() }
      })
    }
  }

  for (const phase of ['initialize', 'thread/start']) {
    it(`#9781 destroy after the ${phase} reply resolves cannot restore readiness`, async () => {
      let resolveReply
      const reply = new Promise(resolve => { resolveReply = resolve })
      const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, [phase]: reply })
      // destroy() removes listeners, so count emissions at the method boundary too.
      const emit = mock.method(s, 'emit')
      try {
        const starting = s.start()
        await new Promise(resolve => setImmediate(resolve))
        assert.ok(calls.some(([method]) => method === phase))
        await s.sendMessage('held', [], { clientMessageId: 'held' })
        resolveReply(phase === 'initialize' ? { userAgent: 'codex_cli_rs/0.154.0 (x) chroxy' } : THREAD_START_ECHO)
        await s.destroy()
        await starting
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(s._processReady, false)
        assert.equal(s.providerRuntimeCapabilities.inputReady, false)
        assert.equal(emit.mock.calls.some(call => call.arguments[0] === 'ready'), false)
        assert.equal(calls.some(([method]) => method === 'turn/start'), false)
        assert.equal(s._outgoingQueue.length, 0)
      } finally { emit.mock.restore(); await s.destroy(); cleanup() }
    })
  }

  for (const phase of ['initialize', 'thread/start']) {
    it(`#9781 marks held messages not sent when ${phase} fails`, async () => {
      let failStart
      const waiting = new Promise((_, reject) => { failStart = reject })
      const { s, cleanup, calls } = mkStartedSession(
        { binaryFailureLabeler: () => null },
        { 'thread/start': THREAD_START_ECHO, [phase]: waiting },
      )
      const events = capture(s, ['message_queued', 'message_dequeued', 'error', 'ready'])
      try {
        const starting = s.start()
        const rejected = assert.rejects(starting, /fixture startup failure/)
        await s.sendMessage('first', [], { clientMessageId: 'a' })
        await s.sendMessage('second', [], { clientMessageId: 'b' })
        failStart(new Error('fixture startup failure'))
        await rejected
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason, p.queueLength]), [
          ['a', 'cancelled', 'start_failed', 1],
          ['b', 'cancelled', 'start_failed', 0],
        ])
        const errors = events.filter(([event]) => event === 'error').map(([, p]) => p)
        assert.equal(errors.length, 1)
        assert.match(errors[0].message, /Message not sent:.*failed to start.*fixture startup failure/)
        assert.equal(errors[0].recoverable, false)
        assert.equal(s._outgoingQueue.length, 0)
        assert.equal(s.providerRuntimeCapabilities.inputReady, false)
        assert.equal(calls.some(([method]) => method === 'turn/start'), false)
        assert.equal(events.some(([event]) => event === 'ready'), false)
      } finally { await s.destroy(); cleanup() }
    })
  }

  for (const action of ['interrupt', 'destroy']) {
    it(`#9781 ${action} during startup prevents delivery of held input`, async () => {
      let resolveInitialize
      const initialize = new Promise(resolve => { resolveInitialize = resolve })
      const { s, cleanup, calls } = mkStartedSession({}, { initialize, 'thread/start': THREAD_START_ECHO })
      const events = capture(s, ['message_queued', 'message_dequeued', 'error'])
      try {
        const starting = s.start()
        await s.sendMessage('held', [], { clientMessageId: 'held' })
        await s[action]()
        resolveInitialize({})
        // Destroy clears the client, so the unfinished start may reject.
        await starting.catch(err => { if (action !== 'destroy') throw err })
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(events.filter(([event]) => event === 'message_queued').length, 1)
        assert.equal(events.filter(([event]) => event === 'error').length, 0)
        assert.equal(s._outgoingQueue.length, 0)
        assert.equal(calls.some(([method]) => method === 'turn/start'), false)
        assert.deepEqual(events.filter(([event]) => event === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason]), action === 'interrupt' ? [['held', 'interrupted']] : [])
      } finally { await s.destroy(); cleanup() }
    })
  }

  it('verifies a native connection through account/read before thread/start', async () => {
    const { s, cleanup, calls } = mkStartedSession(
      { connectionAuthRoute: 'native', connectionChildEnv: { PATH: '/native' } },
      { 'config/read': FIRST_PARTY_CONFIG, 'account/read': { account: { type: 'chatgpt', email: null, planType: 'unknown' }, requiresOpenaiAuth: true }, 'thread/start': THREAD_START_ECHO },
    )
    s.agentConnection = {
      authentication: { requested: 'native', observed: 'unknown' },
      entitlement: { route: 'subscription', status: 'unknown' },
      model: { requested: null, resolved: null },
      provenance: { observedAt: '2026-09-13T00:00:00.000Z' },
      readiness: {},
    }
    try {
      await s.start()
      assert.deepEqual(calls.map(([method]) => method).slice(0, 4), ['initialize', 'config/read', 'account/read', 'thread/start'])
      assert.equal(s.agentConnection.authentication.observed, 'native')
      assert.deepEqual(s.agentConnection.entitlement, { route: 'subscription', status: 'unknown' })
      assert.equal(s.agentConnection.model.resolved, 'gpt-5.5')
      assert.deepEqual(s._buildChildEnv(), { PATH: '/native' })
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('blocks a mismatched native route before any thread or turn is sent', async () => {
    const { s, cleanup, calls } = mkStartedSession(
      { connectionAuthRoute: 'native', connectionChildEnv: { PATH: '/native' } },
      { 'config/read': FIRST_PARTY_CONFIG, 'account/read': { account: { type: 'apiKey' }, requiresOpenaiAuth: true }, 'thread/start': THREAD_START_ECHO },
    )
    try {
      await assert.rejects(s.start(), (err) => err.code === 'NATIVE_LOGIN_REQUIRED')
      assert.equal(calls.some(([method]) => method === 'thread/start'), false)
      assert.equal(calls.some(([method]) => method === 'turn/start'), false)
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('blocks an API connection when Codex reports native auth instead of substituting it', async () => {
    const { s, cleanup, calls } = mkStartedSession(
      { connectionAuthRoute: 'api', connectionChildEnv: { PATH: '/api', OPENAI_API_KEY: 'fixture-key' } },
      { 'config/read': FIRST_PARTY_CONFIG, 'account/read': { account: { type: 'chatgpt', email: null, planType: 'unknown' }, requiresOpenaiAuth: true }, 'thread/start': THREAD_START_ECHO },
    )
    try {
      await assert.rejects(s.start(), (err) => err.code === 'API_AUTH_ROUTE_UNAVAILABLE')
      assert.equal(calls.some(([method]) => method === 'thread/start'), false)
      assert.equal(calls.some(([method]) => method === 'turn/start'), false)
    } finally {
      s.destroy()
      cleanup()
    }
  })

  for (const { route, accountType, expectedBaseUrl } of [
    { route: 'native', accountType: 'chatgpt', expectedBaseUrl: 'https://chatgpt.com/backend-api/codex' },
    { route: 'api', accountType: 'apiKey', expectedBaseUrl: 'https://api.openai.com/v1' },
  ]) {
    it(`pins the ${route} connection's inference endpoint to the matching authentication backend (#7852)`, async () => {
      const stub = stubClient({
        'config/read': FIRST_PARTY_CONFIG,
        'account/read': { account: { type: accountType } },
        'thread/start': THREAD_START_ECHO,
      })
      let clientConfig = null
      const { s, cleanup } = mkSession({
        connectionAuthRoute: route,
        connectionChildEnv: { PATH: '/isolated' },
        clientFactory: (config) => { clientConfig = config; return stub.client },
      })
      try {
        await s.start()
        const args = clientConfig.args
        assert.equal(args[0], 'app-server')
        const overrides = new Map()
        for (let i = 1; i < args.length; i += 2) {
          assert.equal(args[i], '-c')
          const separator = args[i + 1].indexOf('=')
          const key = args[i + 1].slice(0, separator)
          assert.equal(overrides.has(key), false, `duplicate ${key} override`)
          overrides.set(key, JSON.parse(args[i + 1].slice(separator + 1)))
        }
        assert.equal(overrides.get('model_provider'), 'openai')
        assert.equal(overrides.get('openai_base_url'), expectedBaseUrl,
          'the explicit inference URL must match the verified account, not merely the OpenAI provider name')
        assert.equal(overrides.get('chatgpt_base_url'), 'https://chatgpt.com/backend-api/')
        assert.equal(new URL('responses', `${overrides.get('openai_base_url')}/`).href,
          route === 'native'
            ? 'https://chatgpt.com/backend-api/codex/responses'
            : 'https://api.openai.com/v1/responses')
        assert.equal(s.isReady, true)
      } finally {
        s.destroy()
        cleanup()
      }
    })
  }

  it('leaves implicit connection endpoint selection with the Codex runtime (#7852)', () => {
    const { s, cleanup } = mkSession()
    try {
      assert.deepEqual(s._buildClientArgs(), ['app-server'])
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('rejects an unsupported explicit authentication route before creating a client (#7852)', async () => {
    let clientCreations = 0
    const stub = stubClient({
      'config/read': FIRST_PARTY_CONFIG,
      'account/read': { account: { type: 'apiKey' } },
      'thread/start': THREAD_START_ECHO,
    })
    const { s, cleanup } = mkSession({
      connectionAuthRoute: 'imported',
      clientFactory: () => { clientCreations++; return stub.client },
    })
    try {
      await assert.rejects(s.start(), (err) => err.code === 'CODEX_AUTH_ROUTE_UNSUPPORTED')
      assert.equal(clientCreations, 0, 'unsupported routes must not start a subprocess or select an endpoint')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('blocks an effective custom provider before account or thread creation', async () => {
    let binaryRelabelChecks = 0
    const { s, cleanup, calls } = mkStartedSession(
      {
        connectionAuthRoute: 'native',
        connectionChildEnv: { PATH: '/native' },
        binaryFailureLabeler: () => { binaryRelabelChecks++; return 'incorrect binary relabel' },
      },
      { 'config/read': { config: { model_provider: 'custom-openai-gateway' }, origins: {} } },
    )
    try {
      await assert.rejects(s.start(), (err) => err.code === 'CODEX_PROVIDER_ROUTE_UNAVAILABLE')
      assert.equal(binaryRelabelChecks, 0, 'semantic route failures must bypass spawn/install relabeling')
      assert.equal(calls.some(([method]) => method === 'account/read'), false)
      assert.equal(calls.some(([method]) => method === 'thread/start'), false)
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('blocks a custom gateway echoed by thread/start even when it uses ChatGPT auth', async () => {
    const { s, cleanup, calls } = mkStartedSession(
      { connectionAuthRoute: 'native', connectionChildEnv: { PATH: '/native' } },
      {
        'config/read': FIRST_PARTY_CONFIG,
        'account/read': { account: { type: 'chatgpt' } },
        'thread/start': { ...THREAD_START_ECHO, modelProvider: 'custom-gateway' },
      },
    )
    try {
      await assert.rejects(s.start(), (err) => err.code === 'CODEX_PROVIDER_ROUTE_MISMATCH')
      assert.equal(s.isReady, false)
      assert.equal(calls.some(([method]) => method === 'model/list'), false)
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('sends thread/start the EXACT param shape the inline object used to build', async () => {
    const prev = process.env.CHROXY_CODEX_SANDBOX
    delete process.env.CHROXY_CODEX_SANDBOX
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      const threadCall = calls.find(([m]) => m === 'thread/start')
      assert.ok(threadCall, 'thread/start was sent')
      assert.deepEqual(threadCall[1], {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        cwd: '/tmp',
        sandbox: CODEX_DEFAULT_SANDBOX,
        config: { 'features.default_mode_request_user_input': true },
      }, 'no `model` key when the operator set none — codex falls back to ~/.codex/config.toml')
      assert.deepEqual(Object.keys(threadCall[1]), ['approvalPolicy', 'approvalsReviewer', 'cwd', 'sandbox', 'config'])
    } finally {
      s.destroy()
      cleanup()
      if (prev === undefined) delete process.env.CHROXY_CODEX_SANDBOX
      else process.env.CHROXY_CODEX_SANDBOX = prev
    }
  })

  it('an operator model override rides thread/start', async () => {
    const { s, cleanup, calls } = mkStartedSession({ model: 'gpt-5-codex' }, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      const params = calls.find(([m]) => m === 'thread/start')[1]
      assert.equal(params.model, 'gpt-5-codex')
      assert.deepEqual(Object.keys(params), ['approvalPolicy', 'approvalsReviewer', 'cwd', 'sandbox', 'model', 'config'])
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('the thread/start echo sets bootedModel and `ready` names the resolved model', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    const ready = []
    s.on('ready', (p) => ready.push(p))
    try {
      await s.start()
      assert.equal(s.bootedModel, 'gpt-5.5', 'bootedModel comes from the thread/start echo')
      assert.deepEqual(ready, [{ model: 'gpt-5.5' }],
        'ready names the model codex actually resolved, not the null this session was constructed with')
      assert.equal(s._effectiveModelId(), 'gpt-5.5')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('falls back to thread.model when the top-level echo is absent', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-2', model: 'gpt-5.4' } } })
    try {
      await s.start()
      assert.equal(s.bootedModel, 'gpt-5.4')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a response with NO model field leaves bootedModel null — never undefined-coerced', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-3' } } })
    const ready = []
    s.on('ready', (p) => ready.push(p))
    try {
      await s.start()
      assert.equal(s.bootedModel, null)
      assert.equal(s.bootedModel === undefined, false, 'null, not undefined — a cannot-check must stay readable')
      assert.deepEqual(ready, [{ model: null }], 'ready reports null rather than fabricating a model')
      assert.equal(s._threadId, 'th-3', 'the thread still started')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('an empty-string / non-string echo is NOT a model id', async () => {
    for (const bad of ['', 42, null, {}]) {
      const { s, cleanup } = mkStartedSession({}, { 'thread/start': { model: bad, thread: { id: 'th' } } })
      try {
        await s.start()
        assert.equal(s.bootedModel, null, `echo ${JSON.stringify(bad)} must not become a model id`)
      } finally {
        s.destroy()
        cleanup()
      }
    }
  })

  it('#7770 — a pre-seeded bootedModel (restored from the session snapshot) survives an absent thread/start echo', async () => {
    // SessionManager.createSession() pre-seeds session.bootedModel from the
    // persisted restore snapshot BEFORE calling session.start() — mirroring
    // that ordering here. A thread/start response with no model field is a
    // cannot-read, not a "codex cleared the model", so the restored value must
    // survive it exactly the way `_onModelRerouted` already preserves it on an
    // unusable `toModel`.
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-restored' } } })
    s.bootedModel = 'gpt-5-restored'
    try {
      await s.start()
      assert.equal(s.bootedModel, 'gpt-5-restored', 'an absent echo must not blank a value restored before start()')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('#7770 — a PRESENT echo is authoritative and REPLACES a pre-seeded bootedModel', async () => {
    // The OTHER direction of the same coalescing rule, and the reason the
    // preservation test above is not self-arming without it. `echoed ??
    // this.bootedModel ?? null` makes two claims; reordering it to
    // `this.bootedModel ?? echoed ?? null` — the exact shape a later "prefer
    // the id we already know" edit would take — leaves every other test in
    // this file green, because they all start from `bootedModel === null`.
    // Production would then report the model the session is NOT running
    // (operator edits ~/.codex/config.toml between daemon runs; the restored
    // snapshot wins forever, since no `model/rerouted` arrives to correct it)
    // on the badge, in `_effectiveModelId()`, in `ready`, in the per-model
    // usage split and as the `_applyContextWindow` key.
    //
    // This also arms the sibling: deleting `_captureBootedModel(started)` from
    // start() leaves an untouched pre-seed, which the preservation test cannot
    // distinguish from a correctly-preserved one — but this one goes red.
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    s.bootedModel = 'gpt-5-restored'
    try {
      await s.start()
      assert.equal(s.bootedModel, 'gpt-5.5',
        'a real echo names the model codex actually booted — it must WIN over a restored value, not defer to it')
      assert.equal(s._effectiveModelId(), 'gpt-5.5')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  // Only `_captureBootedModel`'s three branches — not the sibling reasoning-effort
  // line, which carries the same `(thread/start echo)` suffix on the same response.
  const MODEL_BOOT_LOG = /resolved model=|no model echo/

  it('the boot log names PROVENANCE: a carried-over value is not reported as an echo', async () => {
    // Post-#7770 `this.bootedModel` is truthy in both branches, so a log that
    // switches on truthiness claims "(thread/start echo)" over a value codex
    // never sent — pointing an operator at codex's config resolution instead
    // of at chroxy's restore snapshot — and silently retires the cannot-read
    // warn in exactly the case #7770 added.
    const carried = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-log' } } })
    const lines = []
    carried.s._log = { info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]), debug: () => {}, error: () => {} }
    carried.s.bootedModel = 'gpt-5-restored'
    try {
      await carried.s.start()
      // Narrowed to the MODEL capture — `_captureBootedReasoningEffort` logs its
      // own `(thread/start echo)` line on the same response and is not this
      // test's subject.
      assert.deepEqual(lines.filter(([, m]) => MODEL_BOOT_LOG.test(m)), [
        ['warn', 'codex native thread carried no model echo; keeping gpt-5-restored (restored before start)'],
      ], 'a cannot-read over a carried value still warns, and names what it kept')
    } finally {
      carried.s.destroy()
      carried.cleanup()
    }

    const echoed = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    const echoLines = []
    echoed.s._log = { info: (m) => echoLines.push(['info', m]), warn: (m) => echoLines.push(['warn', m]), debug: () => {}, error: () => {} }
    echoed.s.bootedModel = 'gpt-5-restored'
    try {
      await echoed.s.start()
      assert.deepEqual(echoLines.filter(([, m]) => MODEL_BOOT_LOG.test(m)), [
        ['info', 'codex resolved model=gpt-5.5 (native thread echo)'],
      ], 'a real echo is the only thing that may be logged as one')
    } finally {
      echoed.s.destroy()
      echoed.cleanup()
    }
  })

  it('the operator override WINS over the echo for the effective model', async () => {
    const { s, cleanup } = mkStartedSession({ model: 'gpt-5-codex' }, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      assert.equal(s.bootedModel, 'gpt-5.5', 'what codex resolved is still recorded')
      assert.equal(s._effectiveModelId(), 'gpt-5-codex', 'the explicit override is what the session is described by')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('start() stores the resolved sandbox and getCodexSandbox() does not drift with a later env change', async () => {
    const prev = process.env.CHROXY_CODEX_SANDBOX
    process.env.CHROXY_CODEX_SANDBOX = 'read-only'
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      assert.equal(calls.find(([m]) => m === 'thread/start')[1].sandbox, 'read-only')
      assert.equal(s.getCodexSandbox(), 'read-only')
      process.env.CHROXY_CODEX_SANDBOX = 'danger-full-access'
      assert.equal(s.getCodexSandbox(), 'read-only', 'captured at start — must not follow the env')
    } finally {
      s.destroy()
      cleanup()
      if (prev === undefined) delete process.env.CHROXY_CODEX_SANDBOX
      else process.env.CHROXY_CODEX_SANDBOX = prev
    }
  })
})

// #8038 — app-server's one spawn (at start()) now goes through the same
// `_gatedSpawnBinary` seam every other provider's (re)spawn uses, instead of a
// bare `CodexAppServerSession.resolvedBinary` read. `_gatedSpawnBinary` is a
// BaseSession method that calls `this._spawnPreflight()` when a gate is wired
// (the `spawnPreflight` ctor opt, exactly like SessionManager wires it via
// `_verifyPinnedSpawn`) and falls back to the plain static read otherwise — so
// these tests drive it directly via the ctor opt, mirroring how
// session-manager-preflight.test.js's TestGeminiSpawnGate/TestCodexSpawnGate/
// TestCliSpawnGate fixtures exercise the SAME method for the other providers.
describe('CodexAppServerSession — start() spawn gate (#8038)', () => {
  it('a refusing gate rejects start() with the gate\'s own code and never creates a client', async () => {
    let clientCreations = 0
    const gateErr = new Error('pinned codex binary hash changed since it was pinned')
    gateErr.code = 'PROVIDER_BINARY_PROVENANCE'
    const { s, cleanup } = mkSession({
      spawnPreflight: () => { throw gateErr },
      clientFactory: () => { clientCreations++; return stubClient({ 'thread/start': THREAD_START_ECHO }).client },
    })
    try {
      await assert.rejects(s.start(), (err) => err === gateErr && err.code === 'PROVIDER_BINARY_PROVENANCE')
      assert.equal(clientCreations, 0, 'a gate refusal must throw BEFORE _createClient — no subprocess is spawned')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a passing gate hands the client factory the GATED (pinned) path, not a fresh resolvedBinary read', async () => {
    const pinnedPath = '/fixture/pinned/codex'
    let receivedBin = null
    const stub = stubClient({ 'thread/start': THREAD_START_ECHO })
    const { s, cleanup } = mkSession({
      spawnPreflight: () => pinnedPath,
      clientFactory: (config) => { receivedBin = config.bin; return stub.client },
    })
    try {
      await s.start()
      assert.equal(receivedBin, pinnedPath, 'the client was built with the gate-returned path')
      assert.equal(s._spawnedBinary, pinnedPath, 'the #6708 spawn-failure backstop also verifies the gated path')
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

describe('CodexAppServerSession — param builders (#7729)', () => {
  it('_buildThreadParams matches the inline shape, and omits `model` when there is none', () => {
    const { s, cleanup } = mkSession()
    try {
      assert.deepEqual(s._buildThreadParams('workspace-write'), {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        cwd: '/tmp',
        sandbox: 'workspace-write',
      })
      s.model = 'gpt-5.5'
      assert.deepEqual(s._buildThreadParams('read-only'), {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        cwd: '/tmp',
        sandbox: 'read-only',
        model: 'gpt-5.5',
      })
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('_buildTurnParams matches the inline shape, and omits `model` when there is none', () => {
    const { s, cleanup } = mkSession()
    try {
      s._threadId = 'th-9'
      const input = [{ type: 'text', text: 'hi' }]
      assert.deepEqual(s._buildTurnParams(input), {
        threadId: 'th-9',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        input,
      })
      s.model = 'gpt-5.5'
      assert.deepEqual(s._buildTurnParams(input), {
        threadId: 'th-9',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        input,
        model: 'gpt-5.5',
      })
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('the approvalPolicy tracks the permission mode on BOTH builders', () => {
    const { s, cleanup } = mkSession()
    try {
      // #8619: Auto no longer maps to `never` — the builders carry the SAME
      // on-request policy for every mode, so a session switched to Auto keeps
      // routing approvals through the PermissionManager's floor.
      s.permissionMode = 'auto'
      assert.equal(s._buildThreadParams('read-only').approvalPolicy, 'on-request')
      assert.equal(s._buildTurnParams([]).approvalPolicy, 'on-request')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  // #9532: a user's ~/.codex/config.toml can set approvals_reviewer =
  // "auto_review", which routes every escalation to codex's own reviewer and
  // never to Chroxy. Both builders pin `user` in every mode, Auto included.
  it('approvalsReviewer is `user` on BOTH builders in every permission mode (#9532)', () => {
    const { s, cleanup } = mkSession()
    try {
      for (const mode of ['approve', 'acceptEdits', 'plan', 'auto']) {
        s.permissionMode = mode
        assert.equal(s._buildThreadParams('read-only').approvalsReviewer, 'user', `thread/start in ${mode}`)
        assert.equal(s._buildTurnParams([]).approvalsReviewer, 'user', `turn/start in ${mode}`)
      }
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('turn/start is SENT the builder output (the builder is wired, not merely correct)', async () => {
    const { s, cleanup, calls } = mkStartedSession({ model: 'gpt-5-codex' }, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      await s.sendMessage('hello')
      const turnCall = calls.find(([m]) => m === 'turn/start')
      assert.ok(turnCall, 'turn/start was sent')
      assert.deepEqual(Object.keys(turnCall[1]), ['threadId', 'approvalPolicy', 'approvalsReviewer', 'input', 'model'])
      assert.equal(turnCall[1].threadId, 'th-1')
      assert.equal(turnCall[1].model, 'gpt-5-codex')
      assert.equal(turnCall[1].input[0].text, 'hello')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a re-routed thread does NOT pin turn/start back to the model codex moved away from', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      s._onModelRerouted({ fromModel: 'gpt-5.5', toModel: 'gpt-5.4-mini', reason: 'capacity' })
      await s.sendMessage('hello')
      const params = calls.find(([m]) => m === 'turn/start')[1]
      assert.equal('model' in params, false,
        'no operator override → no model on the turn; echoing the resolved model back would pin a re-routed thread')
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

describe('CodexAppServerSession — reasoning effort (#7730)', () => {
  it('advertises thinkingLevel and NOT thinkingKeywords', () => {
    const caps = CodexAppServerSession.capabilities
    assert.equal(caps.thinkingLevel, true, 'codex has a real reasoning control and this driver can reach it')
    assert.equal(caps.thinkingKeywords, false,
      'the Claude magic keywords are not scanned on any codex path — #7735 split these so this flip cannot drag the highlight along')
  })

  it('thinkingLevel is null (never undefined) before anything is known', () => {
    const { s, cleanup } = mkSession()
    try {
      assert.equal(s.thinkingLevel, null,
        'undefined is BaseSession\'s "this provider has no thinking level" — which suppresses the ws-history replay entirely')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('the thread/start echo becomes the session thinkingLevel when nobody chose one', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      assert.equal(s.thinkingLevel, 'xhigh',
        "the control must show codex's real effort (from ~/.codex/config.toml), not a default this repo invented")
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('falls back to thread.reasoningEffort when the top-level echo is absent', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-e', reasoningEffort: 'medium' } } })
    try {
      await s.start()
      assert.equal(s.thinkingLevel, 'medium')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('an echo carrying NO effort leaves thinkingLevel null rather than guessing', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': { thread: { id: 'th-n' } } })
    try {
      await s.start()
      assert.equal(s.thinkingLevel, null)
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('the operator override WINS over the echo', async () => {
    const { s, cleanup } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      s.setThinkingLevel('low')
      assert.equal(s.thinkingLevel, 'low')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('setThinkingLevel VALIDATES NOTHING — the per-model gate lives in the handler', () => {
    const { s, cleanup } = mkSession()
    try {
      // `zzz` is in no list anywhere in this repo. A roster here would be a
      // second one to drift, and this layer cannot see the active model's row.
      s.setThinkingLevel('zzz')
      assert.equal(s.thinkingLevel, 'zzz')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  // #7786 — the setter's clear branch IS reachable from the wire now: a client
  // sends `set_thinking_level` with `level: null` and the handler passes exactly
  // that null here (driven end to end, with a real session, in
  // tests/handlers/settings-handlers.test.js "clearing the override"). This
  // unit test pins the setter's half of that contract. The empty string is
  // defence in depth only — the schema and the handler both refuse it first.
  it('level:null — the exact value the wire clear delivers — clears the override rather than storing a falsy string', () => {
    const { s, cleanup } = mkSession()
    try {
      s.setThinkingLevel('xhigh')
      s.setThinkingLevel(null)
      assert.equal(s.thinkingLevel, null)
      assert.equal('effort' in s._buildTurnParams([]), false, 'a cleared effort sends no key')
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

describe('CodexAppServerSession — the effort reaches the wire (#7730)', () => {
  it('thread/start seeds the effort through `config.model_reasoning_effort`, NOT a top-level field', async () => {
    const prev = process.env.CHROXY_CODEX_SANDBOX
    delete process.env.CHROXY_CODEX_SANDBOX
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      s.setThinkingLevel('xhigh')
      await s.start()
      const params = calls.find(([m]) => m === 'thread/start')[1]
      // The asymmetry is the whole trap: thread/start has NO top-level effort
      // field (verified live on codex-cli 0.154.0), so a symmetrical
      // `effort: 'xhigh'` here is accepted and silently ignored.
      assert.equal('effort' in params, false, 'thread/start takes no top-level effort field')
      assert.deepEqual(params.config, { model_reasoning_effort: 'xhigh', 'features.default_mode_request_user_input': true })
    } finally {
      s.destroy()
      cleanup()
      if (prev === undefined) delete process.env.CHROXY_CODEX_SANDBOX
      else process.env.CHROXY_CODEX_SANDBOX = prev
    }
  })

  it('thread/start carries no effort override when the operator chose nothing', async () => {
    const prev = process.env.CHROXY_CODEX_SANDBOX
    delete process.env.CHROXY_CODEX_SANDBOX
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO })
    try {
      await s.start()
      const params = calls.find(([m]) => m === 'thread/start')[1]
      assert.deepEqual(params.config, { 'features.default_mode_request_user_input': true },
        'codex must be left to resolve its own effort from ~/.codex/config.toml; only the question-tool feature rides along')
    } finally {
      s.destroy()
      cleanup()
      if (prev === undefined) delete process.env.CHROXY_CODEX_SANDBOX
      else process.env.CHROXY_CODEX_SANDBOX = prev
    }
  })

  it('a set_thinking_level lands in the NEXT turn/start params as a first-class `effort`', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      s.setThinkingLevel('zzz')
      await s.sendMessage('hello')
      const params = calls.find(([m]) => m === 'turn/start')[1]
      assert.equal(params.effort, 'zzz',
        'turn/start takes `effort` as a first-class per-turn field — an invented level rides it unchanged')
      assert.equal('config' in params, false, 'the config map is the thread/start half only')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  // #9532: the reviewer pin reaches the wire on thread/start and on every turn,
  // including the turns after a permission-mode switch.
  it('approvalsReviewer `user` is sent on thread/start and on every turn across mode switches (#9532)', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      assert.equal(calls.find(([m]) => m === 'thread/start')[1].approvalsReviewer, 'user')
      // The session starts in approve: one turn there, then one after each switch.
      const modes = ['approve', 'acceptEdits', 'plan', 'auto', 'approve']
      for (const [i, mode] of modes.entries()) {
        if (i > 0) assert.equal(s.setPermissionMode(mode), true, `switch to ${mode} accepted`)
        assert.equal(s.permissionMode, mode)
        await s.sendMessage(`turn ${i}`)
        s._isBusy = false
        s._activeTurn = null
      }
      const turns = calls.filter(([m]) => m === 'turn/start')
      assert.equal(turns.length, modes.length)
      assert.deepEqual(turns.map(([, p]) => p.approvalsReviewer), modes.map(() => 'user'))
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('the effort rides EVERY subsequent turn, not just the one after the change', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      s.setThinkingLevel('low')
      await s.sendMessage('one')
      // End the turn the way a real `result` would, so the second send is not
      // queued behind the busy flag.
      s._isBusy = false
      s._activeTurn = null
      await s.sendMessage('two')
      const turns = calls.filter(([m]) => m === 'turn/start')
      assert.equal(turns.length, 2, 'two turns were sent')
      assert.deepEqual(turns.map(([, p]) => p.effort), ['low', 'low'],
        'a thread must not silently drift back to the binary default on a later turn')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('turn/start carries NO effort key when nobody chose one — the echo is display-only', async () => {
    const { s, cleanup, calls } = mkStartedSession({}, { 'thread/start': THREAD_START_ECHO, 'turn/start': { turn: { id: 'tu-1' } } })
    try {
      await s.start()
      assert.equal(s.thinkingLevel, 'xhigh', 'the echo IS known')
      await s.sendMessage('hello')
      const params = calls.find(([m]) => m === 'turn/start')[1]
      assert.equal('effort' in params, false,
        "echoing codex's own resolved effort back at it would pin a value the binary is free to re-resolve")
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('_buildThreadParams / _buildTurnParams keep their existing shape when no effort is set', () => {
    const { s, cleanup } = mkSession()
    try {
      s._threadId = 'th-9'
      assert.deepEqual(Object.keys(s._buildThreadParams('read-only')), ['approvalPolicy', 'approvalsReviewer', 'cwd', 'sandbox'])
      assert.deepEqual(Object.keys(s._buildTurnParams([])), ['threadId', 'approvalPolicy', 'approvalsReviewer', 'input'])
      s.setThinkingLevel('xhigh')
      assert.deepEqual(Object.keys(s._buildThreadParams('read-only')), ['approvalPolicy', 'approvalsReviewer', 'cwd', 'sandbox', 'config'])
      assert.deepEqual(Object.keys(s._buildTurnParams([])), ['threadId', 'approvalPolicy', 'approvalsReviewer', 'input', 'effort'])
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

describe('CodexAppServerSession — model/rerouted (#7729)', () => {
  it('an accepted model change updates requested and clears resolved until observation', () => {
    const { s, cleanup } = mkSession()
    try {
      s.model = null
      s.bootedModel = 'gpt-5.5'
      s.agentConnection = { model: { requested: null, resolved: 'gpt-5.5' } }
      assert.equal(s.setModel('gpt-5.4'), true)
      assert.deepEqual(s.agentConnection.model, { requested: 'gpt-5.4', resolved: null })
      s._captureBootedModel({ model: 'gpt-5.4-mini' })
      assert.deepEqual(s.agentConnection.model, { requested: 'gpt-5.4', resolved: 'gpt-5.4-mini' })
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a mid-turn reroute moves bootedModel and the per-model usage split', () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['result'])
    try {
      s.agentConnection = { model: { requested: 'gpt-5.5', resolved: 'gpt-5.5' } }
      s.bootedModel = 'gpt-5.5'
      s._isBusy = true
      s._activeTurn = { messageId: 'm1', turnId: 't1', didStreamStart: false }
      s._onNotification({ method: 'model/rerouted', params: { threadId: 'th', turnId: 't1', fromModel: 'gpt-5.5', toModel: 'gpt-5.4-mini', reason: 'capacity' } })
      assert.equal(s.bootedModel, 'gpt-5.4-mini')
      assert.deepEqual(s.agentConnection.model, { requested: 'gpt-5.5', resolved: 'gpt-5.4-mini' })
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { usage: { inputTokens: 10, outputTokens: 2 } } })
      s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 1 } } })
      assert.notEqual(ev[0][1].modelUsage, null,
        'a session with no operator override must still produce a per-model usage split')
      assert.deepEqual(Object.keys(ev[0][1].modelUsage), ['gpt-5.4-mini'],
        'usage is keyed on the model the turn actually ran on')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a reroute BETWEEN turns is still consumed (no active turn)', () => {
    const { s, cleanup } = mkSession()
    try {
      s.agentConnection = { model: { requested: null, resolved: 'gpt-5.5' } }
      s.bootedModel = 'gpt-5.5'
      assert.equal(s._activeTurn, null)
      s._onNotification({ method: 'model/rerouted', params: { toModel: 'gpt-5.4' } })
      assert.equal(s.bootedModel, 'gpt-5.4')
      assert.equal(s.agentConnection.model.resolved, 'gpt-5.4')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a reroute with no usable toModel leaves the known model ALONE', () => {
    const { s, cleanup } = mkSession()
    try {
      s.bootedModel = 'gpt-5.5'
      for (const params of [{}, { toModel: '' }, { toModel: null }, { fromModel: 'gpt-5.5' }]) {
        assert.equal(s._onModelRerouted(params), false)
        assert.equal(s.bootedModel, 'gpt-5.5', 'a cannot-read must never blank a model id we already know')
      }
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
// #7729 — the context window comes from codex itself.
//
// `model/list` carries NO context window, so `thread/tokenUsage/updated`'s
// `modelContextWindow` is the ONLY authoritative source that exists. It is
// written straight to the codex registry; the observed-tokens ratchet
// (utils/context-window-learn.js) stays as the fallback for a build that does
// not report one. Neither path emits `models_updated`, so neither pushes the
// whole roster over the tunnel once per turn.
// ---------------------------------------------------------------------------

// The live notification shape, verified against codex-cli 0.154.0 (epic record
// github.com/blamechris/chroxy/issues/7721#issuecomment-5644101381):
//   { threadId, turnId, tokenUsage: { total, last, modelContextWindow } }
// #7773 — `total` DEFAULTS TO `last` when a caller names only `last`, because
// that is the live turn-1 invariant: `total` is the thread-cumulative sum of
// every response, so on the first response of a fresh thread the two are
// identical (probed: turn 1 reported total.totalTokens == last.totalTokens ==
// 14962). Defaulting it to all-zeros instead would make every one of these
// fixtures describe a payload codex cannot emit, and the per-turn delta
// (#7773) would read 0 for a turn the fixture says spent 500k.
function tokenUsageParams({ last, total, modelContextWindow } = {}) {
  const breakdown = (o) => ({
    totalTokens: 0, inputTokens: 0, cachedInputTokens: 0,
    outputTokens: 0, reasoningOutputTokens: 0, cacheWriteInputTokens: 0,
    ...o,
  })
  const tokenUsage = { total: breakdown(total ?? last), last: breakdown(last) }
  if (modelContextWindow !== undefined) tokenUsage.modelContextWindow = modelContextWindow
  return { threadId: 'th-1', turnId: 'tu-1', tokenUsage }
}

describe('CodexAppServerSession — authoritative context window (#7729)', () => {
  const registry = getRegistryForProvider('codex')
  const windowOf = (id) => registry.getModels().find((m) => m.id === id)?.contextWindow

  function withCodexSession(fn, opts = {}) {
    const { s, cleanup } = mkSession(opts)
    // The registry is a process-global; put it back however the test ends.
    try {
      return fn(s)
    } finally {
      registry.resetModels()
      s.destroy()
      cleanup()
    }
  }

  it('the seed window this suite ratchets against is the one the registry really holds', () => {
    assert.equal(windowOf('gpt-5-codex'), 400_000,
      'if this changes, the 272000 / 550000 expectations below need re-deriving')
  })

  it('modelContextWindow is written to the registry — including DOWNWARD (authoritative, not a ratchet)', () => {
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5-codex'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 42 }, modelContextWindow: 272_000 }),
      })
      assert.equal(windowOf('gpt-5-codex'), 272_000,
        'codex is the authority on its own window — a smaller reported window must win over the static 400k')
    })
  })

  // #7773 — this test used to assert the breakdown was read straight off
  // `last`, on the theory that `last` IS the turn. It is not: `last` is one
  // model RESPONSE. The turn is the DELTA of the cumulative `total` since turn
  // start, which is what the suite below pins.
  //
  // This MUST be a two-turn test, driven through the real `sendMessage()`
  // path so `_turnBaselineTotals` actually freezes at a non-zero value
  // (review finding #2 on #7798): a single-turn fixture pokes `_activeTurn`
  // directly, leaves the baseline null, and falls through to raw `total` —
  // so it passed under `last`, under raw `total`, AND under the delta, and
  // discriminated none of the three readings its own name claims to.
  it('the token breakdown is neither the raw cumulative `total` nor one response (#7773)', async () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex' })
    s._processReady = true
    s._threadId = 'th-1'
    s._client = { request: async () => ({ turn: { id: 'tu-1' } }) }
    try {
      // Turn 1: nothing accumulated yet, so the baseline freezes at zero.
      await s.sendMessage('one')
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({
          last: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 42 },
          total: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 42 },
        }),
      })
      s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 1 } } })

      // Turn 2: a tool round-trip inside the turn, so `last` (this turn's
      // final response alone) and `total` (the whole THREAD's cumulative sum,
      // including turn 1) are both wrong, and both a different number from
      // the correct turn-2-only delta.
      await s.sendMessage('two')
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({
          last: { inputTokens: 300, cachedInputTokens: 50, outputTokens: 10 },
          total: { inputTokens: 1500, cachedInputTokens: 900, outputTokens: 90 },
        }),
      })
      assert.deepEqual(s._lastUsage, {
        input_tokens: 200, // (1500-900) - (1000-600)
        output_tokens: 48, // 90 - 42
        cache_read_input_tokens: 300, // 900 - 600
        cached_input_tokens: 300,
      }, 'turn 2 reports only turn 2 — a running total here would compound every turn')
      assert.notEqual(s._lastUsage.input_tokens, 250,
        'control: raw `last` alone (this turn\'s final response) maps to a DIFFERENT input_tokens, so reverting to `last` would be caught')
      assert.notEqual(s._lastUsage.output_tokens, 10,
        'control: raw `last` alone maps to a DIFFERENT output_tokens too')
      assert.notEqual(s._lastUsage.input_tokens, 600,
        'control: the raw cumulative `total` (ignoring the baseline) maps to a DIFFERENT input_tokens, so reverting to `total` would be caught')
      assert.notEqual(s._lastUsage.cache_read_input_tokens, 900,
        'control: the raw cumulative `total`\'s cache figure is different too')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a payload WITHOUT modelContextWindow leaves the entry unchanged and falls through to the ratchet', () => {
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5-codex'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 42 } }),
      })
      assert.equal(windowOf('gpt-5-codex'), 400_000,
        'no reported window is a CANNOT-CHECK: the entry keeps its value and nothing is substituted for it')
      assert.notEqual(windowOf('gpt-5-codex'), DEFAULT_CONTEXT_WINDOW,
        '"no meter" and "wrong meter" must not be the same green')
    })
  })

  it('the ratchet still runs when codex reports no window (a prompt past the entry bumps it UP)', () => {
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5-codex'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 500_000, cachedInputTokens: 0, outputTokens: 1 } }),
      })
      assert.equal(windowOf('gpt-5-codex'), 550_000, '500000 * 1.1, rounded up to the nearest 1k')
    })
  })

  it('the ratchet is fed the WHOLE prompt, not the disjoint uncached half the accounting split emits', () => {
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5-codex'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      // A cache-heavy turn: 500k prompt of which 450k was cached. The emitted
      // accounting usage is the 50k uncached remainder — but the model still
      // held 500k of context, so that is what the window must be learned from.
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 500_000, cachedInputTokens: 450_000, outputTokens: 1 } }),
      })
      assert.equal(s._lastUsage.input_tokens, 50_000, 'accounting still reports the disjoint split')
      assert.equal(windowOf('gpt-5-codex'), 550_000, 'the window is learned from the FULL prompt')
    })
  })

  it('0 / negative / NaN / null / non-number windows leave the entry unchanged', () => {
    for (const bad of [0, -1, Number.NaN, null, '272000', Infinity]) {
      withCodexSession((s) => {
        s.bootedModel = 'gpt-5-codex'
        s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
        s._onNotification({
          method: 'thread/tokenUsage/updated',
          // A tiny prompt, so the ratchet fallback is itself a no-op and this
          // assertion is about the reported window alone.
          params: tokenUsageParams({ last: { inputTokens: 10, outputTokens: 1 }, modelContextWindow: bad }),
        })
        assert.equal(windowOf('gpt-5-codex'), 400_000, `modelContextWindow ${String(bad)} must not be written`)
      })
    }
  })

  it('a session with NO model id writes nothing — a brand-new meter stays dashed, never fabricated', () => {
    withCodexSession((s) => {
      assert.equal(s._effectiveModelId(), null, 'no override, no thread/start echo yet')
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      const before = registry.getModels().map((m) => [m.id, m.contextWindow])
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 1000, outputTokens: 1 }, modelContextWindow: 272_000 }),
      })
      assert.deepEqual(registry.getModels().map((m) => [m.id, m.contextWindow]), before,
        'nothing to key a window on — and nothing invented to stand in for it')
    })
  })

  it('an operator override is what the window is keyed on when there is one', () => {
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5.5' // what codex resolved; not in the registry
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 10, outputTokens: 1 }, modelContextWindow: 272_000 }),
      })
      assert.equal(windowOf('gpt-5-codex'), 272_000, 'the OVERRIDE is the id the window is keyed on')
      assert.equal(windowOf('gpt-5'), 400_000, 'and no near-miss id was touched')
    }, { model: 'gpt-5-codex' })
  })

  it('an override SURVIVES a mid-turn reroute: the window stays keyed on the override, and the re-routed-to model is untouched', () => {
    // Review of #7767: override + reroute was the one combination neither the
    // reroute describe nor the window describe covered. It is pinned here
    // rather than changed — `_effectiveModelId()` is override → booted → null
    // on purpose, and session_info renders `model || bootedModel` in the SAME
    // precedence (session-manager.js:1998), so label and measurement agree.
    // Splitting them (a separate `_runningModelId()` for the registry key)
    // would make this test red, which is the point of having it.
    withCodexSession((s) => {
      s.bootedModel = 'gpt-5.5'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      // Codex re-routes the thread onto a model the registry DOES carry, so
      // "untouched" below is an assertion about a real entry, not about undefined.
      s._onNotification({
        method: 'model/rerouted',
        params: { threadId: 'th-1', turnId: 'tu-1', fromModel: 'gpt-5.5', toModel: 'gpt-5', reason: 'capacity' },
      })
      assert.equal(s.bootedModel, 'gpt-5', 'precondition: the reroute did move bootedModel')
      assert.equal(s._effectiveModelId(), 'gpt-5-codex', 'precondition: the override still wins over the re-routed model')

      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 10, outputTokens: 1 }, modelContextWindow: 272_000 }),
      })
      assert.equal(windowOf('gpt-5-codex'), 272_000,
        'the override is still what the window is keyed on after a reroute')
      assert.equal(windowOf('gpt-5'), 400_000,
        'the re-routed-to model keeps its own window — this path never writes to it')
    }, { model: 'gpt-5-codex' })
  })

  it('a codex tokenUsage update produces ZERO global available_models broadcasts', () => {
    const broadcasts = []
    const sm = new EventEmitter()
    sm.getSession = () => ({ provider: 'codex' })
    sm.listSessions = () => []
    sm.getSessionContext = async () => null
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = () => {}
    devPreview.closeSession = () => {}
    setupForwarding({
      normalizer: new EventNormalizer(),
      sessionManager: sm,
      cliSession: null,
      devPreview,
      checkpointManager: new EventEmitter(),
      pushManager: null,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: (m) => broadcasts.push(m),
      broadcastToSession: () => {},
    })

    withCodexSession((s) => {
      // The ONE line session-manager.js:3928-3929 uses to forward this event.
      s.on('models_updated', (data) => sm.emit('session_event', { sessionId: 'sess-1', event: 'models_updated', data }))
      s.bootedModel = 'gpt-5-codex'
      s._activeTurn = { messageId: 'm1', turnId: 'tu-1', didStreamStart: false }
      // Both paths: the authoritative write, then the ratchet fallback.
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 1000, outputTokens: 1 }, modelContextWindow: 272_000 }),
      })
      s._onNotification({
        method: 'thread/tokenUsage/updated',
        params: tokenUsageParams({ last: { inputTokens: 900_000, outputTokens: 1 } }),
      })
      // 900000 * 1.1 is 990000.0000000001 in IEEE754, so the 1k round-up lands on 991k.
      assert.equal(windowOf('gpt-5-codex'), 991_000, 'both paths actually did write — this is not vacuous')
      assert.deepEqual(broadcasts.filter((m) => m.type === 'available_models'), [],
        'a per-turn global roster push is waste over a tunnel; the write reaches clients on the next roster refresh')

      // Positive control: the harness DOES broadcast when a models_updated is
      // emitted, so the assertion above is armed rather than vacuously green.
      s.emit('models_updated', { models: registry.getModels() })
      assert.equal(broadcasts.filter((m) => m.type === 'available_models').length, 1,
        'control: this wiring broadcasts available_models when models_updated fires')
    })
  })
})

// ---------------------------------------------------------------------------
// #7762 — the live catalog refresh must push a changed roster, not just cache
// it. `_refreshModelCatalog` claims the shared 'codex' discovery slot
// (model-discovery.js), so the LATER scheduled `scheduleProviderModelsRefresh`
// call sees an unchanged change key / hits the TTL and pushes nothing — this
// call is the only place a change discovered here can ever reach a connected
// client. Same `models_updated` shape as ollama-session.js / anthropic-
// compatible-session.js: a non-empty resolved roster emits it, everything
// else (null, empty array, a rejected probe) emits nothing.
// ---------------------------------------------------------------------------
describe('CodexAppServerSession — _refreshModelCatalog pushes models_updated (#7762)', () => {
  async function withMockedRefresh(resolution, fn) {
    const restore = mock.method(CodexAppServerSession, 'refreshModels', () => {
      if (resolution instanceof Error) return Promise.reject(resolution)
      return Promise.resolve(resolution)
    })
    try {
      // _refreshModelCatalog's call to the mocked static method happens on a
      // later microtask (Promise.resolve().then(...)), not synchronously — the
      // mock must still be installed when that tick runs, so this AWAITS fn()
      // before restoring rather than restoring in the same synchronous pass.
      return await fn()
    } finally {
      restore.mock.restore()
    }
  }

  it('a non-empty resolved roster emits models_updated with the discovered rows', async () => {
    const rows = [{ id: 'gpt-6-astra', label: 'GPT-6-Astra' }]
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const events = capture(s, ['models_updated'])
    try {
      // A truthy _client is what lets the refresh path RUN: _refreshModelCatalog
      // bails out early when there is no client, which would make this test vacuous.
      s._client = {}
      await withMockedRefresh(rows, () => s._refreshModelCatalog())
      assert.deepEqual(events, [['models_updated', { models: rows }]],
        'the refreshed roster must reach listeners — this is the ONLY path that can push it once the live client has claimed the discovery slot')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a null resolution (TTL-cached / no change) emits nothing', async () => {
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const events = capture(s, ['models_updated'])
    try {
      s._client = {}
      await withMockedRefresh(null, () => s._refreshModelCatalog())
      assert.deepEqual(events, [], 'no change / TTL-cached must not push anything')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('an empty array resolution emits nothing — a failed probe must not blank an existing picker', async () => {
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const events = capture(s, ['models_updated'])
    try {
      s._client = {}
      await withMockedRefresh([], () => s._refreshModelCatalog())
      assert.deepEqual(events, [], 'an empty roster must not overwrite a picker a client already has')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a rejected probe emits nothing and resolves null, same as before #7762', async () => {
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const events = capture(s, ['models_updated'])
    try {
      s._client = {}
      const result = await withMockedRefresh(new Error('probe failed'), () => s._refreshModelCatalog())
      assert.equal(result, null)
      assert.deepEqual(events, [])
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('a THROWING models_updated listener is not misreported as a probe failure, and does not flip the resolution to null', async () => {
    // EventEmitter.emit rethrows a synchronous listener throw. With the emit
    // inside the chain the probe's `.catch()` guards, that throw is logged as
    // `codex model catalog refresh failed: <listener error>` — blaming the
    // codex probe for a downstream forwarding bug — and returns null even
    // though the probe and the registry write both succeeded.
    const rows = [{ id: 'gpt-6-astra', label: 'GPT-6-Astra' }]
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const debugLines = []
    s._log = { info: () => {}, warn: () => {}, error: () => {}, debug: (m) => debugLines.push(m) }
    const seen = []
    s.on('models_updated', (p) => seen.push(p))
    s.on('models_updated', () => { throw new Error('listener boom') })
    try {
      s._client = {}
      const result = await withMockedRefresh(rows, () => s._refreshModelCatalog())
      assert.deepEqual(result, rows, 'the probe succeeded — a listener throw must not rewrite its result as null')
      assert.deepEqual(seen, [{ models: rows }], 'the listeners registered before the thrower still ran')
      assert.deepEqual(debugLines.filter((m) => m.includes('catalog refresh failed')), [],
        'a listener throw must never be attributed to the codex probe')
      assert.ok(debugLines.some((m) => m.includes('models_updated listener threw')),
        'it is reported as what it is')
    } finally {
      s.destroy()
      cleanup()
    }
  })

  it('no client at all short-circuits before the refresh call and emits nothing', async () => {
    const { s, cleanup } = mkSession({ clientFactory: () => ({}) })
    const events = capture(s, ['models_updated'])
    try {
      s._client = null
      const result = await withMockedRefresh([{ id: 'unreachable' }], () => s._refreshModelCatalog())
      assert.equal(result, null)
      assert.deepEqual(events, [], 'no client means no probe means no emit')
    } finally {
      s.destroy()
      cleanup()
    }
  })
})

// #7773 / #7769 / #7794 — usage accounting on `thread/tokenUsage/updated`.
//
// THE LIVE FACT this suite rests on, probed against codex-cli 0.154.0 on
// 2026-09-12 (gpt-5.5, thread 01a09778-0c52-7c41-8d24-e4f4ff68b708, two
// one-word turns, every `thread/tokenUsage/updated` logged verbatim):
//
//   turn 1  total.totalTokens=14962  last.totalTokens=14962
//   turn 2  total.totalTokens=31920  last.totalTokens=16958   (= 14962+16958)
//
// So `total` is the thread-CUMULATIVE sum of every response's usage and `last`
// is the most recent response. Three consequences, one per issue:
//
//   #7773  NEITHER field is the turn. `total` compounds (session-manager ADDS
//          result.usage into cumulativeUsage once per turn), `last` drops every
//          response but the final one of a tool-heavy turn. The turn is
//          total_now - total_at_turn_start.
//   #7769  `_lastUsage` must be cleared per TURN, or a `turn/completed` with no
//          intervening notification re-reports — and re-accumulates — the
//          previous turn's numbers.
//   #7794  occupancy is `last.totalTokens`, NOT the `total.total_tokens` the
//          issue body specifies: metered as occupancy, `total` grows without
//          bound and can never step down after a compaction, which is the
//          failure that issue's own second acceptance criterion forbids.
// ---------------------------------------------------------------------------
describe('CodexAppServerSession — usage accounting (#7773 / #7769 / #7794)', () => {
  // Breakdown factory: every one of TokenUsageBreakdown's six fields, zero by
  // default, so a test only names the ones it is reasoning about.
  const bd = (o = {}) => ({
    totalTokens: 0, inputTokens: 0, cachedInputTokens: 0,
    cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
    ...o,
  })
  const notif = ({ total, last, modelContextWindow }) => {
    const tokenUsage = { total: bd(total), last: bd(last) }
    if (modelContextWindow !== undefined) tokenUsage.modelContextWindow = modelContextWindow
    return { threadId: 'th-1', turnId: 'tu-1', tokenUsage }
  }

  // A session that runs turns through the REAL sendMessage path, so the
  // per-turn reset (#7769) and the baseline freeze (#7773) are exercised where
  // they live instead of being poked directly.
  function mkTurnRunner(opts = {}) {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex', ...opts })
    s._processReady = true
    s._threadId = 'th-1'
    s._client = { request: async () => ({ turn: { id: 'tu-1' } }) }
    const results = capture(s, ['result'])
    return {
      s,
      results,
      send: (text = 'hi') => s.sendMessage(text),
      tokenUsage: (p) => s._onNotification({ method: 'thread/tokenUsage/updated', params: notif(p) }),
      // _finishTurn's _clearMessageState clears _isBusy, so the next send is
      // not queued — no manual flag poking.
      finish: () => s._onNotification({ method: 'turn/completed', params: { turn: { durationMs: 7 } } }),
      // The codex models registry is a process-global (several tests below
      // feed a `modelContextWindow`, which writes into it) — put it back the
      // same way `withCodexSession` above does, or a test appended after this
      // suite inherits whatever window the last test here left behind
      // (review finding #4 on #7798).
      cleanup: () => { s.destroy(); cleanup(); getRegistryForProvider('codex').resetModels() },
    }
  }

  it('sums a turn\'s responses instead of dropping all but the last (#7773)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('do a tool-heavy thing')
    // Two model responses inside ONE turn, as any tool round-trip produces.
    // `total` climbs cumulatively; `last` is only ever the newest response.
    tokenUsage({ total: { inputTokens: 1000, outputTokens: 10 }, last: { inputTokens: 1000, outputTokens: 10 } })
    tokenUsage({ total: { inputTokens: 3000, outputTokens: 30 }, last: { inputTokens: 2000, outputTokens: 20 } })
    finish()
    assert.equal(results.length, 1)
    assert.equal(results[0][1].usage.input_tokens, 3000,
      'both responses of the turn are counted — reading `last` would report 2000 and silently drop the first request')
    assert.equal(results[0][1].usage.output_tokens, 30,
      'output is summed across the turn too — `last` alone would report 20')
    cleanup()
  })

  it('measures turn 2 from turn 1\'s cumulative baseline, so the total never compounds (#7773)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    // The live capture's own numbers.
    await send('one')
    tokenUsage({ total: { totalTokens: 14962, inputTokens: 14935, cachedInputTokens: 5504, outputTokens: 27, reasoningOutputTokens: 20 },
      last: { totalTokens: 14962, inputTokens: 14935, cachedInputTokens: 5504, outputTokens: 27, reasoningOutputTokens: 20 } })
    finish()
    await send('two')
    tokenUsage({ total: { totalTokens: 31920, inputTokens: 31872, cachedInputTokens: 20224, outputTokens: 48, reasoningOutputTokens: 34 },
      last: { totalTokens: 16958, inputTokens: 16937, cachedInputTokens: 14720, outputTokens: 21, reasoningOutputTokens: 14 } })
    finish()
    assert.equal(results.length, 2)
    // turn 2's delta: input 31872-14935=16937, cached 20224-5504=14720,
    // output 48-27=21 — which is exactly `last`, because turn 2 was a
    // single-response turn. That equality is the arithmetic PROOF that `total`
    // is the cumulative sum, and it is why a single-turn capture cannot tell
    // the two readings apart.
    assert.deepEqual(results[1][1].usage, {
      input_tokens: 16937 - 14720,
      output_tokens: 21,
      cache_read_input_tokens: 14720,
      cached_input_tokens: 14720,
    }, 'turn 2 reports only turn 2 — reporting the raw cumulative total would re-count turn 1')
    assert.notEqual(results[1][1].usage.cache_read_input_tokens, 20224,
      'control: the raw cumulative cached figure is a DIFFERENT number, so the assertion above is armed')
    cleanup()
  })

  it('clamps a cumulative total that moved BACKWARDS rather than emitting a negative (#7773)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { inputTokens: 5000, outputTokens: 50 }, last: { inputTokens: 5000, outputTokens: 50 } })
    finish()
    await send('two')
    // A resumed thread, or a future build that resets its counters after
    // compacting, can report a SMALLER total. An accumulator must never be fed
    // a negative.
    tokenUsage({ total: { inputTokens: 1000, outputTokens: 5 }, last: { inputTokens: 1000, outputTokens: 5 } })
    finish()
    assert.equal(results[1][1].usage.input_tokens, 0)
    assert.equal(results[1][1].usage.output_tokens, 0)
    cleanup()
  })

  it('a turn with NO tokenUsage notification reports null, not the previous turn\'s numbers (#7769)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { inputTokens: 1000, outputTokens: 10 }, last: { inputTokens: 1000, outputTokens: 10 } })
    finish()
    assert.equal(results[0][1].usage.input_tokens, 1000, 'precondition: turn 1 really did report usage')
    // Turn 2 completes without codex ever sending a usage update.
    await send('two')
    finish()
    assert.equal(results.length, 2)
    assert.equal(results[1][1].usage, null,
      'session-manager ADDS result.usage per turn — re-reporting turn 1 here double counts real tokens and cost')
    assert.equal(results[1][1].modelUsage, null,
      'and the per-model split must not be fabricated from stale numbers either')
    cleanup()
  })

  it('does not carry the previous turn\'s occupancy snapshot into a turn that had none (#7769/#7794)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { totalTokens: 500 }, last: { totalTokens: 500 }, modelContextWindow: 258_400 })
    finish()
    assert.ok(results[0][1].contextOccupancy, 'precondition: turn 1 emitted a snapshot')
    await send('two')
    finish()
    assert.equal('contextOccupancy' in results[1][1], false,
      'the field is OMITTED so clients keep their own last snapshot, rather than being re-told a stale one as fresh')
    cleanup()
  })

  it('emits a contextOccupancy snapshot from codex\'s own numbers (#7794)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { totalTokens: 14962 }, last: { totalTokens: 14962 }, modelContextWindow: 258_400 })
    finish()
    await send('two')
    tokenUsage({ total: { totalTokens: 31920 }, last: { totalTokens: 16958 }, modelContextWindow: 258_400 })
    finish()
    assert.deepEqual(results[1][1].contextOccupancy, { totalTokens: 16958, maxTokens: 258_400 },
      'occupancy is the last response (prompt + reply = the size the next turn starts from), never the cumulative total')
    assert.notEqual(results[1][1].contextOccupancy.totalTokens, 31920,
      'control: asserting the cumulative figure here would pin the unbounded-growth bug as correct')
    // The window must come from the live snapshot, not the roster: the same
    // probe read modelContextWindow=258400 for gpt-5.5 while
    // ~/.codex/models_cache.json said 272000.
    assert.equal(results[1][1].contextOccupancy.maxTokens, 258_400)
    cleanup()
  })

  it('the occupancy snapshot steps DOWN after a compaction (#7794 AC2)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { totalTokens: 200_000 }, last: { totalTokens: 200_000 }, modelContextWindow: 258_400 })
    finish()
    await send('two')
    // codex compacted: the cumulative total keeps climbing, the next response's
    // prompt is much smaller. Nothing here may pin the meter as monotonic.
    tokenUsage({ total: { totalTokens: 230_000 }, last: { totalTokens: 30_000 }, modelContextWindow: 258_400 })
    finish()
    assert.equal(results[0][1].contextOccupancy.totalTokens, 200_000)
    assert.equal(results[1][1].contextOccupancy.totalTokens, 30_000,
      'a post-compaction snapshot is SMALLER; sourcing it from the cumulative total would have reported 230000')
    cleanup()
  })

  it('emits no snapshot for the flat legacy shape or a zero total (#7794)', async () => {
    const { s, results, send, finish, cleanup } = mkTurnRunner()
    await send('one')
    // The pre-#7767 flat shape carries no totalTokens at all.
    s._onNotification({ method: 'thread/tokenUsage/updated', params: { usage: { inputTokens: 10, outputTokens: 2 } } })
    finish()
    assert.equal('contextOccupancy' in results[0][1], false, 'no fabricated meter from a shape that carries no occupancy')
    await send('two')
    s._onNotification({ method: 'thread/tokenUsage/updated', params: notif({ total: {}, last: {}, modelContextWindow: 258_400 }) })
    finish()
    assert.equal('contextOccupancy' in results[1][1], false, 'a zero-token snapshot is a cannot-check, not a 0% meter')
    cleanup()
  })

  it('omits maxTokens when codex reported no window, rather than sending null (#7794)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    tokenUsage({ total: { totalTokens: 900 }, last: { totalTokens: 900 } })
    finish()
    assert.deepEqual(results[0][1].contextOccupancy, { totalTokens: 900 })
    cleanup()
  })

  it('leaves cache_creation_input_tokens unmapped ON PURPOSE (#7773)', async () => {
    const { results, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    await send('one')
    // cacheWriteInputTokens is non-zero AND reasoningOutputTokens is a subset
    // of outputTokens (the live capture's arithmetic: totalTokens 14962 =
    // inputTokens 14935 + outputTokens 27, with reasoningOutputTokens 20).
    tokenUsage({
      total: { totalTokens: 1100, inputTokens: 1000, outputTokens: 100, cacheWriteInputTokens: 700, reasoningOutputTokens: 60 },
      last: { totalTokens: 1100, inputTokens: 1000, outputTokens: 100, cacheWriteInputTokens: 700, reasoningOutputTokens: 60 },
    })
    finish()
    const r = results[0][1]
    assert.equal('cache_creation_input_tokens' in r.usage, false,
      'codex cacheWriteInputTokens is plausibly another SUBSET of inputTokens; mapping it additively would double count')
    assert.equal(r.modelUsage['gpt-5-codex'].cache_creation_input_tokens, 0,
      'so it stays 0 downstream — deliberately, and this test is why it is not just an omission nobody noticed')
    assert.equal(r.usage.output_tokens, 100,
      'reasoningOutputTokens is inside outputTokens already — adding it would double count reasoning')
    cleanup()
  })

  it('forwards the codex snapshot onto the wire as contextOccupancy (#7794)', async () => {
    const { s, send, tokenUsage, finish, cleanup } = mkTurnRunner()
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    const ctx = {
      sessionId: 'sess-1',
      mode: 'multi',
      getSessionEntry: () => ({ session: { model: 'gpt-5-codex', permissionMode: 'approve' }, name: 'Codex', cwd: '/tmp' }),
    }
    const frames = []
    // The same hop session-manager uses to forward a session result.
    s.on('result', (data) => frames.push(...normalizer.normalize('result', data, ctx).messages))
    await send('one')
    tokenUsage({ total: { totalTokens: 16958 }, last: { totalTokens: 16958 }, modelContextWindow: 258_400 })
    finish()
    const resultMsg = frames.find((m) => m.msg.type === 'result')
    assert.ok(resultMsg, 'precondition: the result reached the normalizer')
    assert.deepEqual(resultMsg.msg.contextOccupancy, { totalTokens: 16958, maxTokens: 258_400 },
      'the snapshot has to survive the normalizer hop, or the meter still never renders')
    normalizer.destroy?.()
    cleanup()
  })
})

describe('CodexAppServerSession — every turn reports its tokens once, however it ends (#7804)', () => {
  // THE INVARIANT: summed over every event that carries usage (`result`, and the
  // `error` / `stopped` that end a turn without one), what is reported equals the
  // thread's final cumulative total. A turn that ends abnormally reports its
  // delta on its own terminal event; a token update that lands after a turn
  // ended is counted with the next turn; nothing is reported twice.
  //
  // `thread/tokenUsage/updated` carries a CUMULATIVE `total` (#7773), so the
  // table below writes the cumulative input-token count a notification reports.
  // Notification shapes are codex-cli 0.163.0's (see the #8710 block): a usage
  // limit is a non-retrying `error` followed by a `turn/completed` `failed`, and
  // a Stop is answered by `turn/completed` `interrupted`.
  const THREAD = 'th-7804'
  const bd = (n) => (typeof n === 'object'
    ? { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...n }
    : { totalTokens: n, inputTokens: n, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 })

  // Ops: 'start' | ['tok', n] (n is a cumulative input count, or a breakdown
  // object) | ['late', n] (an update naming the ended turn) | 'retry' (an
  // `error` with willRetry true) |
  // 'error' | 'ok' | 'failed' | 'interrupted' | 'stop' (interrupt()).
  // `turns` are numbered from 1 by 'start'; every op acts on the newest one.
  async function run(ops) {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex' })
    s._processReady = true
    s._threadId = THREAD
    let n = 0
    s._client = { request: async () => ({ turn: { id: `tu-${n}` } }) }
    const reported = []
    for (const e of ['result', 'error', 'stopped']) {
      s.on(e, (data) => { if (data?.usage) reported.push({ event: e, input: data.usage.input_tokens, usage: data.usage }) })
    }
    const turnId = () => `tu-${n}`
    const cumulative = (id, total) => ({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: id, tokenUsage: { total: bd(total), last: bd(total) } } })
    const completed = (status) => ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId(), items: [], status, error: null, durationMs: 1 } } })
    try {
      for (const op of ops) {
        const [name, arg] = Array.isArray(op) ? op : [op]
        if (name === 'start') { n += 1; await s.sendMessage('go') }
        else if (name === 'tok' || name === 'late') s._onNotification(cumulative(turnId(), arg))
        else if (name === 'retry') s._onNotification({ method: 'error', params: { threadId: THREAD, turnId: turnId(), willRetry: true, error: { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: {} } } } })
        else if (name === 'error') s._onNotification({ method: 'error', params: { threadId: THREAD, turnId: turnId(), willRetry: false, error: { message: 'usage limit', codexErrorInfo: 'usageLimitExceeded' } } })
        else if (name === 'ok') s._onNotification(completed('completed'))
        else if (name === 'failed') s._onNotification(completed('failed'))
        else if (name === 'interrupted') s._onNotification(completed('interrupted'))
        else if (name === 'stop') await s.interrupt()
        else throw new Error(`unknown op ${name}`)
      }
      return { reported, sum: reported.reduce((a, r) => a + r.input, 0) }
    } finally {
      s.destroy(); cleanup()
    }
  }

  // [name, ops, expected sum]. Expected sums are written by hand: each is the
  // highest cumulative figure any op in the row names.
  const TABLE = [
    ['normal completion', ['start', ['tok', 100], ['tok', 300], 'ok'], 300],
    ['error, no turn/completed', ['start', ['tok', 100], 'error'], 100],
    ['error then turn/completed failed (the B2b usage-limit order)', ['start', ['tok', 100], 'error', 'failed'], 100],
    ['turn/completed failed with no prior error', ['start', ['tok', 100], 'failed'], 100],
    ['Stop answered by turn/completed interrupted', ['start', ['tok', 100], 'stop', 'interrupted'], 100],
    ['Stop that ends through an error', ['start', ['tok', 100], 'stop', 'error'], 100],
    ['Stop pressed twice, then an error', ['start', ['tok', 100], 'stop', 'stop', 'error'], 100],
    ['Stop then error then the failed completion', ['start', ['tok', 100], 'stop', 'error', 'failed'], 100],
    ['error with no usage at all, then a normal turn', ['start', 'error', 'start', ['tok', 50], 'ok'], 50],
    ['a duplicate turn/completed', ['start', ['tok', 100], 'ok', 'ok'], 100],
    ['two normal turns', ['start', ['tok', 100], 'ok', 'start', ['tok', 250], 'ok'], 250],
    ['an errored turn between two normal ones', ['start', ['tok', 100], 'ok', 'start', ['tok', 250], 'error', 'start', ['tok', 400], 'ok'], 400],
    ['late update after an error, next turn has its own', ['start', ['tok', 100], 'error', ['late', 150], 'start', ['tok', 200], 'ok'], 200],
    ['late update after an error and its failed completion', ['start', ['tok', 100], 'error', 'failed', ['late', 120], 'start', ['tok', 200], 'failed'], 200],
    ['late update after a normal turn, next turn reports no update', ['start', ['tok', 100], 'ok', ['late', 130], 'start', 'ok'], 130],
    ['late update after a Stop, next turn has its own', ['start', ['tok', 100], 'stop', 'error', ['late', 160], 'start', ['tok', 220], 'ok'], 220],
  ]
  for (const [name, ops, expected] of TABLE) {
    it(`reported total equals the thread total: ${name}`, async () => {
      const { sum, reported } = await run(ops)
      assert.equal(sum, expected, `reported ${JSON.stringify(reported)}`)
    })
  }

  // Not only input: output and cache-read tokens are reported by every ending.
  // Hand-written: turn 1 total {input 1000, cached 600, output 40}; turn 2 total
  // {input 1500, cached 800, output 55}. Codex's input includes the cached part,
  // chroxy's input_tokens excludes it (#6692).
  it('output and cache-read tokens are reported too, for a normal turn and for an errored one', async () => {
    const r = await run(['start', ['tok', { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 40 }], 'ok',
      'start', ['tok', { inputTokens: 1500, cachedInputTokens: 800, outputTokens: 55 }], 'error'])
    assert.deepEqual(r.reported.map((x) => x.event), ['result', 'error'])
    assert.deepEqual(r.reported[0].usage, { input_tokens: 400, output_tokens: 40, cache_read_input_tokens: 600, cached_input_tokens: 600 })
    assert.deepEqual(r.reported[1].usage, { input_tokens: 300, output_tokens: 15, cache_read_input_tokens: 200, cached_input_tokens: 200 })
  })

  // Passes on the unfixed source too: a retried error never ended the turn.
  it('an error with willRetry true followed by a completion reports once, with the final total', async () => {
    const r = await run(['start', ['tok', 100], 'retry', ['tok', 300], 'ok'])
    assert.deepEqual(r.reported.map((x) => [x.event, x.input]), [['result', 300]])
  })

  // Fails on the unfixed source: the timeout ends the turn through _failTurn.
  it('a turn ended by the result timeout reports its usage once', async () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex', resultTimeoutMs: 20 })
    s._processReady = true
    s._threadId = THREAD
    s._client = { request: async () => ({ turn: { id: 'tu-1' } }) }
    const reported = []
    for (const e of ['result', 'error', 'stopped']) s.on(e, (data) => { if (data?.usage) reported.push([e, data.usage.input_tokens]) })
    const ended = new Promise((resolve) => s.once('error', resolve))
    // The session's result timer is unref'd, so on its own it cannot keep the event
    // loop open: this referenced guard does, and fails fast if the timer never fires.
    let guard
    const guardTimeout = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the result timeout never fired')), 5000) })
    try {
      await s.sendMessage('go')
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: 'tu-1', tokenUsage: { total: bd(100), last: bd(100) } } })
      const err = await Promise.race([ended, guardTimeout])
      assert.equal(err.message, 'Codex turn timed out with no result')
      assert.deepEqual(reported, [['error', 100]])
    } finally {
      clearTimeout(guard)
      s.destroy(); cleanup()
    }
  })

  it('_takeTurnUsage hands a turn\'s usage out once', () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex' })
    try {
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: 'tu-1', tokenUsage: { total: bd(100), last: bd(100) } } })
      assert.equal(s._takeTurnUsage().input_tokens, 100)
      assert.equal(s._takeTurnUsage(), null, 'a second call returns nothing')
    } finally {
      s.destroy(); cleanup()
    }
  })

  it('the abnormal ends carry the usage on their own event, not on a result', async () => {
    const stopped = await run(['start', ['tok', 100], 'stop', 'error'])
    assert.deepEqual(stopped.reported.map((r) => r.event), ['stopped'], 'a stopped turn reports through `stopped`, so it never looks completed')
    const failed = await run(['start', ['tok', 100], 'error', 'failed'])
    assert.deepEqual(failed.reported.map((r) => r.event), ['error'], 'the failed completion that follows reports nothing again')
    const hasResult = (await run(['start', ['tok', 100], 'error'])).reported.some((r) => r.event === 'result')
    assert.equal(hasResult, false)
  })

  it('a turn that spent nothing reports no usage on its terminal event', async () => {
    const r = await run(['start', 'error'])
    assert.deepEqual(r.reported, [])
  })

  it('what a client sees of a stopped or failed turn is unchanged: the wire frames name no usage', async () => {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex' })
    s._processReady = true
    s._threadId = THREAD
    let n = 0
    // Only `turn/start` mints a turn id: the `turn/interrupt` reply must not skip one.
    s._client = { request: async (m) => (m === 'turn/start' ? { turn: { id: `tu-${++n}` } } : {}) }
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    const ctx = { sessionId: 'sess-1', mode: 'multi', getSessionEntry: () => ({ session: { model: 'gpt-5-codex', permissionMode: 'approve' }, name: 'Codex', cwd: '/tmp' }) }
    const frames = []
    for (const e of ['error', 'stopped']) s.on(e, (data) => frames.push(...normalizer.normalize(e, data, ctx).messages.map((m) => m.msg)))
    try {
      await s.sendMessage('go')
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: 'tu-1', tokenUsage: { total: bd(100), last: bd(100) } } })
      await s.interrupt()
      s._onNotification({ method: 'error', params: { threadId: THREAD, turnId: 'tu-1', willRetry: false, error: { message: 'x' } } })
      assert.deepEqual(frames.map((f) => f.type), ['session_stopped'])
      assert.ok(!JSON.stringify(frames).includes('usage'), 'usage never reaches a client frame')
      await s.sendMessage('again')
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: 'tu-2', tokenUsage: { total: bd(200), last: bd(100) } } })
      s._onNotification({ method: 'error', params: { threadId: THREAD, turnId: 'tu-2', willRetry: false, error: { message: 'x' } } })
      assert.equal(frames[frames.length - 1].messageType, 'error')
      assert.ok(!JSON.stringify(frames).includes('input_tokens'))
    } finally {
      normalizer.destroy?.()
      s.destroy(); cleanup()
    }
  })
})

describe('CodexAppServerSession — a sub-agent\'s tokens count toward the session (#8752)', () => {
  // `thread/tokenUsage/updated` for a sub-agent's thread carries that thread's
  // own cumulative `total`. Expected figures are hand-written. Codex's input
  // includes its cached part; chroxy's input_tokens excludes it (#6692).
  const PARENT = 'th-8752'
  const bd = (o) => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...o })
  const tok = (threadId, total, last, turnId = 'tu-1') => ({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: bd(total), last: bd(last ?? total) } } })
  const completed = (status = 'completed') => ({ method: 'turn/completed', params: { threadId: PARENT, turn: { id: 'tu-1', items: [], status, error: null, durationMs: 1 } } })

  async function open() {
    const { s, cleanup } = mkSession({ model: 'gpt-5-codex' })
    s._processReady = true
    s._threadId = PARENT
    let n = 0
    s._client = { request: async () => ({ turn: { id: `tu-${++n}` } }) }
    const reported = []
    for (const e of ['result', 'error', 'stopped']) s.on(e, (data) => { if (data?.usage) reported.push({ event: e, usage: data.usage, occupancy: data.contextOccupancy }) })
    return { s, cleanup, reported }
  }
  const u = (input, output, cache) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: cache, cached_input_tokens: cache })

  it('interleaved parent and child updates: the hand-out is the parent delta plus the child delta, once', async () => {
    const { s, cleanup, reported } = await open()
    try {
      await s.sendMessage('go')
      s._onNotification(tok(PARENT, { inputTokens: 100, outputTokens: 10 }))
      s._onNotification(tok('child-a', { inputTokens: 40, outputTokens: 4 }))
      s._onNotification(tok(PARENT, { inputTokens: 250, outputTokens: 25 }))
      s._onNotification(tok('child-a', { inputTokens: 90, outputTokens: 9 }, { inputTokens: 50, outputTokens: 5 }))
      s._onNotification(completed())
      assert.equal(reported.length, 1)
      // parent 250/25, child 90/9
      assert.deepEqual(reported[0].usage, u(340, 34, 0))
      s._onNotification(completed())
      assert.equal(reported.length, 1, 'a duplicate completion hands nothing out again')
    } finally { s.destroy(); cleanup() }
  })

  it('two children plus the parent, with cache and output kinds', async () => {
    const { s, cleanup, reported } = await open()
    try {
      await s.sendMessage('go')
      s._onNotification(tok(PARENT, { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 40 }))
      s._onNotification(tok('child-a', { inputTokens: 200, cachedInputTokens: 100, outputTokens: 20 }))
      s._onNotification(tok('child-b', { inputTokens: 300, cachedInputTokens: 50, outputTokens: 30 }))
      s._onNotification(tok('child-a', { inputTokens: 500, cachedInputTokens: 300, outputTokens: 50 }, { inputTokens: 300, cachedInputTokens: 200, outputTokens: 30 }))
      s._onNotification(completed())
      // parent: input 1000-600=400, out 40, cache 600; children: input 800, cache 350, out 80 -> uncached 450
      assert.deepEqual(reported[0].usage, u(400 + 450, 40 + 80, 600 + 350))
    } finally { s.destroy(); cleanup() }
  })

  it('a child whose first total is inherited counts only its last response', async () => {
    const { s, cleanup, reported } = await open()
    try {
      await s.sendMessage('go')
      s._onNotification(tok('child-a', { inputTokens: 5000 }, { inputTokens: 300 }))
      s._onNotification(tok('child-a', { inputTokens: 5200 }, { inputTokens: 200 }))
      s._onNotification(completed())
      assert.deepEqual(reported[0].usage, u(500, 0, 0))
    } finally { s.destroy(); cleanup() }
  })

  it('a child first seen with no usable last counts nothing for it, then its deltas', async () => {
    const { s, cleanup, reported } = await open()
    try {
      await s.sendMessage('go')
      const noLast = tok('child-a', { inputTokens: 700 })
      delete noLast.params.tokenUsage.last
      s._onNotification(noLast)
      s._onNotification(tok('child-a', { inputTokens: 750 }, { inputTokens: 50 }))
      s._onNotification(completed())
      assert.deepEqual(reported[0].usage, u(50, 0, 0))
    } finally { s.destroy(); cleanup() }
  })

  it('a child never changes the occupancy snapshot or the parent totals', async () => {
    const { s, cleanup } = await open()
    try {
      await s.sendMessage('go')
      s._onNotification(tok(PARENT, { totalTokens: 120, inputTokens: 100, outputTokens: 20 }, { totalTokens: 120, inputTokens: 100, outputTokens: 20 }))
      const occ = JSON.stringify(s._lastOccupancy)
      const totals = JSON.stringify(s._threadTotals)
      const lastUsage = JSON.stringify(s._lastUsage)
      assert.ok(occ && occ !== 'null', 'the parent produced a snapshot')
      s._onNotification(tok('child-a', { totalTokens: 90000, inputTokens: 80000, outputTokens: 10000 }, { totalTokens: 90000, inputTokens: 80000, outputTokens: 10000 }))
      assert.equal(JSON.stringify(s._lastOccupancy), occ)
      assert.equal(JSON.stringify(s._threadTotals), totals)
      assert.equal(JSON.stringify(s._lastUsage), lastUsage, 'the parent figure is not touched; the child rides the hand-out')
      assert.equal(JSON.stringify(s.nativeResumeState ?? null).includes('child-a'), false)
    } finally { s.destroy(); cleanup() }
  })

  it('child tokens arriving with no turn open ride the next hand-out, once', async () => {
    const { s, cleanup, reported } = await open()
    try {
      await s.sendMessage('go')
      s._onNotification(tok(PARENT, { inputTokens: 100 }))
      s._onNotification(completed())
      s._onNotification(tok('child-a', { inputTokens: 70 }))
      s._onNotification(tok('child-a', { inputTokens: 90 }, { inputTokens: 20 }))
      assert.equal(reported.length, 1)
      await s.sendMessage('again')
      s._onNotification(tok(PARENT, { inputTokens: 160 }, { inputTokens: 60 }, 'tu-2'))
      s._onNotification({ method: 'turn/completed', params: { threadId: PARENT, turn: { id: 'tu-2', items: [], status: 'completed', error: null, durationMs: 1 } } })
      assert.equal(reported.length, 2)
      // parent delta 60, child 90 (first seen: 70-70=0 baseline... first has last=total so baseline 0)
      assert.deepEqual(reported[1].usage, u(60 + 90, 0, 0))
      await s.sendMessage('third')
      s._onNotification({ method: 'turn/completed', params: { threadId: PARENT, turn: { id: 'tu-3', items: [], status: 'completed', error: null, durationMs: 1 } } })
      assert.equal(reported.length, 2, 'nothing left to hand out')
    } finally { s.destroy(); cleanup() }
  })

  it('a turn ending in an error, a Stop or a failure still carries the child tokens once', async () => {
    for (const ending of ['error', 'stop', 'failed']) {
      const { s, cleanup, reported } = await open()
      try {
        await s.sendMessage('go')
        s._onNotification(tok(PARENT, { inputTokens: 100 }))
        s._onNotification(tok('child-a', { inputTokens: 30 }))
        if (ending === 'stop') { await s.interrupt(); s._onNotification(completed('interrupted')) }
        else if (ending === 'error') s._onNotification({ method: 'error', params: { threadId: PARENT, turnId: 'tu-1', willRetry: false, error: { message: 'usage limit', codexErrorInfo: 'usageLimitExceeded' } } })
        else s._onNotification(completed('failed'))
        s._onNotification(completed('failed'))
        assert.equal(reported.length, 1, ending)
        assert.equal(reported[0].usage.input_tokens, 130, ending)
      } finally { s.destroy(); cleanup() }
    }
  })

  it('the child baseline map stays bounded, evicting the oldest', async () => {
    const { s, cleanup } = await open()
    try {
      for (let i = 0; i < 200; i += 1) s._onNotification(tok(`child-${i}`, { inputTokens: 10 }))
      assert.ok(s._childBaselines.size <= 64, `size ${s._childBaselines.size}`)
      assert.ok(s._childBaselines.has('child-199'))
      assert.equal(s._childBaselines.has('child-0'), false)
    } finally { s.destroy(); cleanup() }
  })
})

describe('CodexAppServerSession — the turn follows codex\'s own turn (#8710)', () => {
  // Trial run B2b-cy-codex: the daemon logged `[result]` 11 minutes into a
  // turn codex kept running for 1 h 50 min more. The rollouts show why: a worker
  // sub-agent the turn had spawned finished ITS turn at 04:26:36.755Z, and the
  // app-server relays a sub-agent's thread on the parent's connection — every
  // turn-scoped notification names its thread in `threadId`, which nothing
  // read. From then on the between-turns early return dropped everything,
  // including the usage-limit stop that ended the real turn.
  //
  // Notification shapes are codex-cli 0.163.0's (the version the trial ran),
  // from `codex app-server generate-json-schema` and the app-server's event
  // mapping: a usage limit arrives as a non-retrying `error`, then a
  // `turn/completed` whose status is `failed`.
  const PARENT = 'th-parent'
  const PARENT_TURN = 'turn-parent'
  const CHILD = 'th-worker'
  const CHILD_TURN = 'turn-worker'
  const LIMIT_MESSAGE = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Oct 24th, 2026 5:08 PM.'
  const limitError = () => ({ message: LIMIT_MESSAGE, codexErrorInfo: 'usageLimitExceeded', additionalDetails: null })

  const turnStarted = (threadId, id) => ({ method: 'turn/started', params: { threadId, turn: { id, items: [], status: 'inProgress' } } })
  const turnCompleted = (threadId, id, status = 'completed', error = null) =>
    ({ method: 'turn/completed', params: { threadId, turn: { id, items: [], status, error, durationMs: 1 } } })
  const delta = (threadId, turnId, itemId, text) =>
    ({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId, delta: text } })
  const itemStarted = (threadId, turnId, item) => ({ method: 'item/started', params: { threadId, turnId, item, startedAtMs: 0 } })
  const itemCompleted = (threadId, turnId, item) => ({ method: 'item/completed', params: { threadId, turnId, item, completedAtMs: 0 } })
  const errorNote = (threadId, turnId, error, willRetry = false) => ({ method: 'error', params: { threadId, turnId, error, willRetry } })

  const EVENTS = ['stream_start', 'stream_delta', 'stream_end', 'tool_start', 'tool_result', 'result', 'error', 'stopped']

  // A session on thread PARENT whose turns run through the real sendMessage path.
  function mkThreadRunner(opts = {}) {
    const { s, cleanup } = mkSession(opts)
    s._processReady = true
    s._threadId = PARENT
    s._client = { request: async () => ({ turn: { id: PARENT_TURN } }) }
    const ev = capture(s, EVENTS)
    return {
      s,
      ev,
      note: (n) => s._onNotification(n),
      names: () => ev.map(([e]) => e),
      cleanup: () => { s.destroy(); cleanup() },
    }
  }

  it('B2b: a worker finishing its turn does not end the parent turn; the usage-limit stop does, as an error', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('/prompts:prime-directive')
      r.note(turnStarted(PARENT, PARENT_TURN))
      // The agent's first status line, the last thing the dashboard showed.
      r.note(delta(PARENT, PARENT_TURN, 'msg-1', 'Next: RUNNING — coordinator to resume this same worker attempt after the other server suite settles'))
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'agentMessage', id: 'msg-1', text: 'Next: RUNNING' }))
      // A worker sub-agent the turn spawned runs and ends its own turn on the
      // same connection — what the daemon took as completion at 04:26:37Z.
      r.note(turnStarted(CHILD, CHILD_TURN))
      r.note(itemStarted(CHILD, CHILD_TURN, { type: 'commandExecution', id: 'worker-cmd', command: 'npm test', cwd: '/trial' }))
      r.note(delta(CHILD, CHILD_TURN, 'worker-msg', 'worker report'))
      r.note(itemCompleted(CHILD, CHILD_TURN, { type: 'commandExecution', id: 'worker-cmd', aggregatedOutput: 'ok', status: 'completed' }))
      r.note(turnCompleted(CHILD, CHILD_TURN, 'completed'))

      assert.ok(!r.names().includes('result'), 'a sub-agent\'s turn/completed must not end the parent\'s turn')
      assert.equal(r.s.turnActive, true, 'the session stays busy while codex\'s own turn runs')

      // The parent keeps working inside the same codex turn: it merges a PR.
      r.note(itemStarted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'merge-1', command: 'gh pr merge 8692 --squash', cwd: '/trial' }))
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'merge-1', aggregatedOutput: 'merged', status: 'completed' }))
      r.note(delta(PARENT, PARENT_TURN, 'msg-2', ' Merged 8692.'))

      const toolIds = r.ev.filter(([e]) => e === 'tool_start').map(([, p]) => p.toolUseId)
      assert.deepEqual(toolIds, ['merge-1'], 'the parent\'s work is shown, and only the parent\'s')
      const text = r.ev.filter(([e]) => e === 'stream_delta').map(([, p]) => p.delta).join('')
      assert.ok(!text.includes('worker report'), 'a sub-agent\'s message is not streamed into the parent\'s reply')
      assert.ok(text.includes('Merged 8692.'), 'work after the worker finished still reaches the client')

      // 06:16:45Z: the account's usage limit ends codex's turn.
      r.note(errorNote(PARENT, PARENT_TURN, limitError()))
      r.note(turnCompleted(PARENT, PARENT_TURN, 'failed', limitError()))

      const errors = r.ev.filter(([e]) => e === 'error').map(([, p]) => p)
      assert.deepEqual(errors, [{ message: LIMIT_MESSAGE, code: 'usage_limit' }],
        'the usage-limit stop reaches the client once, in codex\'s words, with the code the clients render as a limit')
      assert.equal(r.s.turnActive, false, 'the stop ends the turn')

      // 06:24:38Z: a background exec the turn started reports after the turn ended.
      const before = r.ev.length
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'bg-suite', aggregatedOutput: '', status: 'failed' }))
      assert.equal(r.ev.length, before, 'a straggler from a turn codex already ended emits nothing')
      assert.equal(r.s.turnActive, false, 'and does not reopen that turn')
    } finally {
      r.cleanup()
    }
  })

  it('a sub-agent\'s terminal error does not fail the parent turn', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(errorNote(CHILD, CHILD_TURN, { message: 'worker blew up', codexErrorInfo: 'other' }))
      assert.ok(!r.names().includes('error'), 'the worker\'s error belongs to the worker\'s thread')
      assert.equal(r.s.turnActive, true)
      r.note(turnCompleted(PARENT, PARENT_TURN))
      assert.equal(r.names().filter((e) => e === 'result').length, 1, 'the parent\'s own completion still ends it')
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('a notification with no threadId is still read as this thread\'s', async () => {
    // Control for the thread filter: absent is not "someone else's".
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note({ method: 'turn/completed', params: { turn: { id: PARENT_TURN, status: 'completed' } } })
      assert.equal(r.names().filter((e) => e === 'result').length, 1)
    } finally {
      r.cleanup()
    }
  })

  it('a sub-agent\'s activity keeps the parent turn from timing out while it waits on the worker', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const r = mkThreadRunner({ resultTimeoutMs: 60_000 })
    try {
      await r.s.sendMessage('go')
      r.note(turnStarted(PARENT, PARENT_TURN))
      // The parent is blocked on the worker; only the worker's thread speaks.
      for (let i = 0; i < 5; i += 1) {
        mock.timers.tick(50_000)
        r.note(delta(CHILD, CHILD_TURN, 'w', '.'))
      }
      assert.ok(!r.names().includes('error'), 'a turn whose worker is still busy is not a stalled turn')
      assert.equal(r.s.turnActive, true)
      // Silence from every thread is still a stall.
      mock.timers.tick(60_000)
      assert.ok(r.names().includes('error'), 'control: the result timeout is armed and fires on real silence')
    } finally {
      r.cleanup()
      mock.timers.reset()
    }
  })

  it('codex activity after the daemon ended the turn early reopens it instead of being dropped', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(turnStarted(PARENT, PARENT_TURN))
      // The daemon gives up on its own (the result timeout's path) while codex
      // is still working on the turn.
      r.s._failTurn('Codex turn timed out with no result')
      assert.equal(r.s.turnActive, false, 'precondition: the daemon ended its turn')
      const before = r.ev.length

      r.note(itemStarted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'late-1', command: 'gh pr merge 8694', cwd: '/trial' }))
      assert.equal(r.s.turnActive, true, 'codex reporting work for a turn it has not ended makes the session busy again')
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'late-1', aggregatedOutput: 'merged', status: 'completed' }))
      r.note(delta(PARENT, PARENT_TURN, 'msg-3', 'Merged 8694.'))
      r.note(turnCompleted(PARENT, PARENT_TURN))

      const after = r.ev.slice(before).map(([e]) => e)
      assert.deepEqual(after, ['stream_start', 'tool_start', 'tool_result', 'stream_delta', 'stream_end', 'result'],
        'the rest of the turn reaches the client, opened with stream_start so clients show it busy')
      assert.equal(r.s.turnActive, false, 'and ends on codex\'s own completion')
    } finally {
      r.cleanup()
    }
  })

  it('a turn codex starts while the daemon has none open makes the session busy', () => {
    const r = mkThreadRunner()
    try {
      assert.equal(r.s.turnActive, false)
      r.note(turnStarted(PARENT, 'turn-continued'))
      assert.equal(r.s.turnActive, true, 'turn/started with no daemon turn open is acted on, not discarded')
      assert.equal(r.s._activeTurn.turnId, 'turn-continued', 'and adopted under codex\'s turn id, so Stop can interrupt it')
      assert.ok(r.names().includes('stream_start'), 'clients are told the session is busy')
      r.note(turnCompleted(PARENT, 'turn-continued'))
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('an error with no daemon turn open is surfaced, not discarded', () => {
    const r = mkThreadRunner()
    try {
      r.note(errorNote(PARENT, 'turn-untracked', limitError()))
      assert.deepEqual(r.ev.filter(([e]) => e === 'error').map(([, p]) => p),
        [{ message: LIMIT_MESSAGE, code: 'usage_limit' }])
      assert.equal(r.s.turnActive, false, 'an error ends work; it does not start a turn')
    } finally {
      r.cleanup()
    }
  })

  it('a failed turn/completed with no daemon turn open is surfaced as an error', () => {
    const r = mkThreadRunner()
    try {
      r.note(turnCompleted(PARENT, 'turn-untracked', 'failed', limitError()))
      assert.deepEqual(r.ev.filter(([e]) => e === 'error').map(([, p]) => p),
        [{ message: LIMIT_MESSAGE, code: 'usage_limit' }])
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('a turn codex completes as failed is reported as an error, after its usage', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      // No preceding `error` notification: the status alone must carry the failure.
      r.note(turnCompleted(PARENT, PARENT_TURN, 'failed', limitError()))
      assert.deepEqual(r.names(), ['result', 'error'], 'the result keeps the turn\'s usage accounted; the error says why it ended')
      assert.deepEqual(r.ev[1][1], { message: LIMIT_MESSAGE, code: 'usage_limit' })
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('a non-limit failure keeps the generic error shape (no usage_limit code)', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(turnCompleted(PARENT, PARENT_TURN, 'failed', { message: 'model overloaded', codexErrorInfo: 'serverOverloaded' }))
      const err = r.ev.find(([e]) => e === 'error')
      assert.ok(err, 'a failed turn is an error')
      assert.equal(err[1].code, undefined, 'only a usage limit is labelled as one')
      assert.ok(err[1].message.includes('model overloaded'))
    } finally {
      r.cleanup()
    }
  })

  it('a straggler after a normal completion does not reopen the turn', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(turnCompleted(PARENT, PARENT_TURN))
      const before = r.ev.length
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'commandExecution', id: 'bg', aggregatedOutput: '', status: 'failed' }))
      r.note(delta(PARENT, PARENT_TURN, 'late', 'late text'))
      assert.equal(r.ev.length, before, 'codex ended this turn; what still names it is not a live turn')
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('usage for an ended turn is still consumed (it describes the thread)', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(turnCompleted(PARENT, PARENT_TURN))
      const total = { totalTokens: 10, inputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 }
      r.note({ method: 'thread/tokenUsage/updated', params: { threadId: PARENT, turnId: PARENT_TURN, tokenUsage: { total, last: total } } })
      assert.deepEqual(r.s._threadTotals, total, 'the next turn\'s baseline must include it')
      assert.equal(r.s.turnActive, false)
    } finally {
      r.cleanup()
    }
  })

  it('a notification naming no turn, with none open, does not open one', () => {
    const r = mkThreadRunner()
    try {
      r.note({ method: 'thread/status/changed', params: { threadId: PARENT, status: { type: 'active', activeFlags: [] } } })
      r.note({ method: 'account/rateLimits/updated', params: { rateLimits: {} } })
      r.note({ method: 'item/agentMessage/delta', params: { delta: 'no ids' } })
      assert.equal(r.s.turnActive, false, 'nothing here says a turn is live, so nothing would ever close it')
      assert.deepEqual(r.names(), [])
    } finally {
      r.cleanup()
    }
  })

  it('a destroyed session maps nothing and never throws', async () => {
    const r = mkThreadRunner()
    await r.s.destroy()
    // Lines already read from the killed child can still be dispatched.
    for (const n of [
      errorNote(PARENT, 'turn-late', limitError()),
      turnCompleted(PARENT, 'turn-late-2', 'failed', limitError()),
      turnStarted(PARENT, 'turn-late-3'),
      itemStarted(PARENT, 'turn-late-4', { type: 'commandExecution', id: 'x', command: 'ls', cwd: '/' }),
    ]) {
      assert.doesNotThrow(() => r.note(n), `${n.method} after destroy`)
    }
    assert.equal(r.s.turnActive, false)
    assert.equal(r.s._resultTimeout, null, 'no timer armed on a torn-down session')
    r.cleanup()
  })

  it('a reconnect tick with no turn open is not an end (older payload: no willRetry)', () => {
    const r = mkThreadRunner()
    try {
      r.note({ method: 'error', params: { threadId: PARENT, turnId: 'turn-retrying', error: {
        message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      } } })
      assert.ok(!r.names().includes('error'), 'codex is retrying, not stopping')
      r.note(itemStarted(PARENT, 'turn-retrying', { type: 'commandExecution', id: 'c', command: 'ls', cwd: '/' }))
      assert.equal(r.s.turnActive, true, 'and the turn it is retrying is still live')
    } finally {
      r.cleanup()
    }
  })

  it('an error codex says it will retry, with no turn open, is not an end', () => {
    const r = mkThreadRunner()
    try {
      // A StreamError the reconnect heuristic does not recognise; willRetry does.
      r.note(errorNote(PARENT, 'turn-retrying', { message: 'connection refused', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }, true))
      assert.ok(!r.names().includes('error'))
      r.note(itemStarted(PARENT, 'turn-retrying', { type: 'commandExecution', id: 'c', command: 'ls', cwd: '/' }))
      assert.equal(r.s.turnActive, true)
    } finally {
      r.cleanup()
    }
  })

  it('a sub-agent does not revive a result timeout a permission prompt has paused', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const r = mkThreadRunner({ resultTimeoutMs: 60_000 })
    try {
      await r.s.sendMessage('go')
      r.s._pauseResultTimeoutForPermission() // a prompt is waiting on a human
      for (let i = 0; i < 4; i += 1) {
        r.note(delta(CHILD, CHILD_TURN, 'w', '.'))
        mock.timers.tick(50_000)
      }
      // A full window past the worker's last word, still waiting on the human.
      mock.timers.tick(60_000)
      assert.ok(!r.names().includes('error'), 'a human taking their time is not a stall')
      r.s._resumeResultTimeoutForPermission()
      mock.timers.tick(60_000)
      assert.ok(r.names().includes('error'), 'control: once answered, the timeout runs again')
    } finally {
      r.cleanup()
      mock.timers.reset()
    }
  })

  it('a straggler after a turn ended with none open does not reopen it', () => {
    const r = mkThreadRunner()
    try {
      r.note(turnCompleted(PARENT, 'turn-untracked'))
      r.note(itemCompleted(PARENT, 'turn-untracked', { type: 'commandExecution', id: 'bg', aggregatedOutput: '', status: 'failed' }))
      assert.equal(r.s.turnActive, false)
      assert.deepEqual(r.names(), [])
    } finally {
      r.cleanup()
    }
  })

  it('an error then the failed completion, with no turn open, is one error', () => {
    const r = mkThreadRunner()
    try {
      r.note(errorNote(PARENT, 'turn-untracked', limitError()))
      r.note(turnCompleted(PARENT, 'turn-untracked', 'failed', limitError()))
      assert.equal(r.names().filter((e) => e === 'error').length, 1, 'one stop, one chip')
    } finally {
      r.cleanup()
    }
  })

  it('a failed turn that names no error still says it failed', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('go')
      r.note(turnCompleted(PARENT, PARENT_TURN, 'failed', null))
      assert.deepEqual(r.ev.find(([e]) => e === 'error')[1], { message: 'Codex turn failed' })
    } finally {
      r.cleanup()
    }
  })

  it('the record of ended turns stays bounded', () => {
    const r = mkThreadRunner()
    try {
      for (let i = 0; i < 40; i += 1) r.note(turnCompleted(PARENT, `turn-${i}`))
      assert.equal(r.s._endedNativeTurnIds.size, 32)
      assert.ok(r.s._endedNativeTurnIds.has('turn-39') && !r.s._endedNativeTurnIds.has('turn-0'), 'the oldest go first')
    } finally {
      r.cleanup()
    }
  })

  it('a late completion of the previous turn does not end the next one', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('one')
      r.note(errorNote(PARENT, PARENT_TURN, { message: 'stream failed', codexErrorInfo: 'other' }))
      assert.equal(r.s.turnActive, false, 'precondition: the terminal error ended turn one')
      // The next send (or a queued one, dequeued on the next tick) opens turn
      // two before codex's turn/completed for turn one has arrived.
      r.s._client = { request: async () => ({ turn: { id: 'turn-two' } }) }
      await r.s.sendMessage('two')
      r.note(turnCompleted(PARENT, PARENT_TURN, 'failed', { message: 'stream failed', codexErrorInfo: 'other' }))
      assert.equal(r.s.turnActive, true, 'turn one\'s completion is not turn two\'s')
      assert.ok(!r.names().includes('result'))
      r.note(turnCompleted(PARENT, 'turn-two'))
      assert.equal(r.s.turnActive, false)
      assert.equal(r.names().filter((e) => e === 'result').length, 1)
    } finally {
      r.cleanup()
    }
  })

  it('#10352 another turn cannot supply tools or consume the final-text fallback', async () => {
    const r = mkThreadRunner()
    try {
      const responses = capture(r.s, ['assistant_response'])
      await r.s.sendMessage('current')
      assert.equal(r.s._activeTurn.turnId, PARENT_TURN)
      r.note(delta(PARENT, 'other', 'old', 'other text'))
      r.note(itemStarted(PARENT, 'other', { type: 'commandExecution', id: 'old-tool' }))
      r.note(itemCompleted(PARENT, 'other', { type: 'commandExecution', id: 'old-tool', aggregatedOutput: 'old' }))
      r.note(itemCompleted(PARENT, 'other', { type: 'agentMessage', id: 'old', text: 'other text' }))
      r.note(itemCompleted(PARENT, PARENT_TURN, { type: 'agentMessage', id: 'current', text: 'only this reply' }))
      r.note(turnCompleted(PARENT, PARENT_TURN))
      assert.deepEqual(r.ev.filter(([e]) => e === 'stream_delta').map(([, p]) => p.delta), ['only this reply'])
      assert.deepEqual(responses.map(([, p]) => p.responseId), ['current'])
      assert.deepEqual(r.names(), ['stream_start', 'stream_delta', 'stream_end', 'result'])
    } finally { r.cleanup() }
  })

  it('#10352 a different turn cannot start or clear the current reconnect timers', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('current')
      const timeout = r.s._resultTimeout
      const retry = { message: 'Reconnecting... 1/5' }
      r.note(errorNote(PARENT, 'other', retry, true))
      assert.equal(r.s._reconnectWatchdog, null)
      assert.equal(r.s._reconnectDeadline, null)
      assert.equal(r.s._resultTimeout, timeout)
      assert.ok(!r.s._endedNativeTurnIds.has('other'), 'a retry is not a terminal error')

      r.note(errorNote(PARENT, PARENT_TURN, retry, true))
      const watchdog = r.s._reconnectWatchdog
      const deadline = r.s._reconnectDeadline
      assert.ok(watchdog && deadline)
      r.note(delta(PARENT, 'other', 'old', 'unrelated'))
      assert.equal(r.s._reconnectWatchdog, watchdog)
      assert.equal(r.s._reconnectDeadline, deadline)
      r.note(delta(PARENT, PARENT_TURN, 'current', 'recovered'))
      assert.equal(r.s._reconnectWatchdog, null)
      assert.equal(r.s._reconnectDeadline, null)
      r.note(turnCompleted(PARENT, PARENT_TURN))
      assert.deepEqual(r.names(), ['stream_start', 'stream_delta', 'stream_end', 'result'])
    } finally { r.cleanup() }
  })

  it('#10352 thread updates with another turn id and untagged text are still handled', async () => {
    const r = mkThreadRunner()
    try {
      await r.s.sendMessage('current')
      const total = { totalTokens: 10, inputTokens: 8, outputTokens: 2 }
      r.note({ method: 'thread/tokenUsage/updated', params: { threadId: PARENT, turnId: 'other', tokenUsage: { total, last: total } } })
      r.note({ method: 'model/rerouted', params: { threadId: PARENT, turnId: 'other', toModel: 'rerouted' } })
      assert.deepEqual(r.s._threadTotals, total)
      assert.equal(r.s.bootedModel, 'rerouted')
      r.note(delta(PARENT, undefined, 'untagged', 'still visible'))
      r.note(turnCompleted(PARENT, PARENT_TURN))
      assert.deepEqual(r.ev.filter(([e]) => e === 'stream_delta').map(([, p]) => p.delta), ['still visible'])
    } finally { r.cleanup() }
  })

  // #10325 — the daemon gave up on turn A (result timeout) while codex kept
  // running it, and opened turn B. A's own `turn/completed` must not end B.
  describe('a late turn/completed from an abandoned turn (#10325)', () => {
    // A runner whose `turn/start` replies are held until the test resolves them.
    function mkHeldRunner(opts) {
      const r = mkThreadRunner(opts)
      const replies = []
      r.s._client = { request: (m) => new Promise((resolve, reject) => { replies.push({ m, resolve, reject }) }) }
      return { ...r, replies }
    }
    const results = (r) => r.ev.filter(([e]) => e === 'result')

    it('an abandoned turn whose id was known does not end the next turn, which still ends on its own completion', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('first')
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('second') // turn/start for B stays unanswered
        await new Promise((res) => setImmediate(res))
        assert.equal(r.s.turnActive, true)
        assert.equal(r.s._activeTurn.turnId, null, 'precondition: B has no id yet')

        r.note(turnCompleted(PARENT, 'turn-A'))
        assert.equal(r.s.turnActive, true, 'A\'s completion does not end B')
        assert.equal(results(r).length, 0, 'and emits no result for B')
        assert.equal(r.s._abandonedNativeTurn, null, 'A is no longer tracked as running')
        assert.ok(r.s._endedNativeTurnIds.has('turn-A'))

        r.replies[1].resolve({ turn: { id: 'turn-B' } })
        await new Promise((res) => setImmediate(res))
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(r.s.turnActive, false)
        assert.equal(results(r).length, 1, 'B ends normally with one result')
      } finally { r.cleanup() }
    })

    it('an abandoned turn whose id arrives after it failed is still recognised', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('first') // A's turn/start reply is still pending
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('second')
        await new Promise((res) => setImmediate(res))
        // Only now does A's reply land, naming A.
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await new Promise((res) => setImmediate(res))

        r.note(turnCompleted(PARENT, 'turn-A'))
        assert.equal(r.s.turnActive, true, 'A\'s late completion does not end B')
        assert.equal(results(r).length, 0)
        r.replies[1].resolve({ turn: { id: 'turn-B' } })
        await new Promise((res) => setImmediate(res))
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(results(r).length, 1)
      } finally { r.cleanup() }
    })

    it('other notifications naming the abandoned turn stay off the open turn', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('first')
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('second')
        await new Promise((res) => setImmediate(res))
        const before = r.ev.length
        r.note(delta(PARENT, 'turn-A', 'm', 'stale text'))
        r.note(errorNote(PARENT, 'turn-A', limitError()))
        assert.equal(r.ev.length, before, 'nothing from A reaches B')
        assert.equal(r.s.turnActive, true, 'A\'s terminal error does not fail B')
        assert.ok(r.s._endedNativeTurnIds.has('turn-A'), 'a terminal error ends A for good')
        assert.equal(r.s._abandonedNativeTurn, null)
        r.note(turnCompleted(PARENT, 'turn-A', 'failed', limitError()))
        assert.equal(r.s.turnActive, true)
        assert.equal(r.ev.length, before)
      } finally { r.cleanup() }
    })

    it('older abandoned turns are still recognised after a later one is abandoned too', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a')
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b') // reply never arrives
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('c')
        await new Promise((res) => setImmediate(res))
        assert.equal(r.s._activeTurn.turnId, null)

        r.note(turnCompleted(PARENT, 'turn-A'))
        assert.equal(r.s.turnActive, true, 'A\'s completion does not end C')
        assert.equal(results(r).length, 0)
        r.replies[2].resolve({ turn: { id: 'turn-C' } })
        await new Promise((res) => setImmediate(res))
        r.note(turnCompleted(PARENT, 'turn-C'))
        assert.equal(r.s.turnActive, false)
        assert.equal(results(r).length, 1, 'C ends once, on its own completion')
      } finally { r.cleanup() }
    })

    it('a turn/started while an abandoned turn has no id is not adopted by the open turn', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a') // reply pending: A has no id
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b')
        await new Promise((res) => setImmediate(res))
        r.note(turnStarted(PARENT, 'turn-A')) // A's start, not B's
        assert.equal(r.s._activeTurn.turnId, null)
        r.replies[1].resolve({ turn: { id: 'turn-B' } })
        await new Promise((res) => setImmediate(res))
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(r.s.turnActive, false, 'B ends on its own completion instead of hanging')
        assert.equal(results(r).length, 1)
      } finally { r.cleanup() }
    })

    it('the open turn\'s result timeout still fires after a straggler error was dropped', async () => {
      const r = mkHeldRunner({ resultTimeoutMs: 40 })
      let guard
      const guardTimeout = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the result timeout never fired')), 5000) })
      try {
        void r.s.sendMessage('a')
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b')
        await new Promise((res) => setImmediate(res))
        const ended = new Promise((resolve) => r.s.once('error', resolve))
        const reset = mock.method(r.s, '_resetResultTimeout')
        r.note(errorNote(PARENT, 'turn-A', limitError()))
        assert.equal(r.s.turnActive, true)
        assert.equal(reset.mock.callCount(), 0, 'a dropped straggler does not touch the open turn\'s timeout')
        r.note(delta(PARENT, null, 'm', 'x'))
        assert.equal(reset.mock.callCount(), 1, 'control: a notification for the open turn does')
        reset.mock.restore()
        const err = await Promise.race([ended, guardTimeout])
        assert.equal(err.message, 'Codex turn timed out with no result')
        assert.equal(r.s.turnActive, false)
      } finally {
        clearTimeout(guard)
        r.cleanup()
      }
    })

    const tick = () => new Promise((res) => setImmediate(res))
    const spyObserve = (r) => mock.method(r.s, '_observeNativeSettings', () => {})

    it('an abandoned turn evicted past the cap is still rejected', async () => {
      const r = mkHeldRunner()
      try {
        const n = 33 // one more than the cap
        for (let i = 1; i <= n; i += 1) {
          void r.s.sendMessage(`t${i}`)
          r.replies[i - 1].resolve({ turn: { id: `turn-A${i}` } })
          await tick()
          r.s._failTurn('Codex turn timed out with no result')
        }
        assert.equal(r.s._abandonedNativeTurns.length, 32, 'the list is capped')
        void r.s.sendMessage('c')
        await tick()
        r.note(turnCompleted(PARENT, 'turn-A1')) // the evicted one
        assert.equal(r.s.turnActive, true)
        assert.equal(results(r).length, 0)
      } finally { r.cleanup() }
    })

    it('a turn abandoned twice is listed once, and settings are read after the next terminal error', async () => {
      const r = mkHeldRunner()
      try {
        const observe = spyObserve(r)
        for (const [i, id] of ['turn-A', 'turn-B'].entries()) {
          void r.s.sendMessage(id)
          r.replies[i].resolve({ turn: { id } })
          await tick()
          r.s._failTurn('Codex turn timed out with no result')
        }
        // Codex's activity for A, with no turn open, makes the session follow A again.
        r.note(delta(PARENT, 'turn-A', 'm', 'more'))
        assert.equal(r.s.turnActive, true)
        r.s._failTurn('Codex turn timed out with no result') // abandoned again: A twice
        assert.deepEqual(r.s._abandonedNativeTurns.map((a) => a.turnId), ['turn-B', 'turn-A'].filter((x) => x), 'no duplicate of A')
        r.note(turnCompleted(PARENT, 'turn-A'))
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(r.s._abandonedNativeTurn, null, 'both ended: nothing is still running')
        void r.s.sendMessage('c')
        r.replies[2].resolve({ turn: { id: 'turn-C' } })
        await tick()
        observe.mock.resetCalls()
        r.note(errorNote(PARENT, 'turn-C', limitError()))
        assert.equal(observe.mock.callCount(), 1, 'settings are read once the last turn has ended')
      } finally { r.cleanup() }
    })

    it('an abandoned turn whose turn/start is later refused is forgotten', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a') // reply pending
        await tick()
        r.s._failTurn('Codex turn timed out with no result')
        assert.equal(r.s._abandonedNativeTurns.length, 1)
        void r.s.sendMessage('b')
        await tick()
        r.replies[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
        await tick()
        assert.equal(r.s._abandonedNativeTurns.length, 0, 'it never ran')
        assert.equal(r.s._abandonedNativeTurn, null)
        assert.equal(r.s.turnActive, true, 'and the open turn is untouched')
      } finally { r.cleanup() }
    })

    it('a native end of the open turn clears the turns abandoned before it, and settings are read', async () => {
      const r = mkHeldRunner()
      try {
        const observe = spyObserve(r)
        void r.s.sendMessage('a')
        await tick()
        r.s._failTurn('Codex turn timed out with no result') // A: id never known
        void r.s.sendMessage('b')
        r.replies[1].resolve({ turn: { id: 'turn-B' } })
        await tick()
        observe.mock.resetCalls()
        r.note(errorNote(PARENT, 'turn-B', limitError()))
        assert.equal(r.s._abandonedNativeTurns.length, 0)
        assert.equal(r.s._abandonedNativeTurn, null)
        assert.equal(observe.mock.callCount(), 1)
      } finally { r.cleanup() }
    })

    it('a refused open turn says nothing about the turns abandoned before it', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a')
        r.replies[0].resolve({ turn: { id: 'turn-A' } })
        await tick()
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b')
        await tick()
        r.replies[1].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
        await tick()
        assert.deepEqual(r.s._abandonedNativeTurns.map((a) => a.turnId), ['turn-A'])
      } finally { r.cleanup() }
    })

    it('a turn completing normally clears the abandoned list', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a')
        await tick()
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b')
        await tick()
        assert.equal(r.s._abandonedNativeTurns.length, 1)
        r.note({ method: 'turn/completed', params: { threadId: PARENT, turn: { status: 'completed' } } })
        assert.equal(r.s._abandonedNativeTurns.length, 0)
        assert.equal(r.s._abandonedNativeTurn, null)
      } finally { r.cleanup() }
    })

    // A turn the daemon follows for an older abandoned id (#8710) ending proves
    // only the turns older than it ended.
    async function abandonAB(r) {
      void r.s.sendMessage('a'); r.replies[0].resolve({ turn: { id: 'turn-A' } }); await tick()
      r.s._failTurn('Codex turn timed out with no result')
      void r.s.sendMessage('b'); r.replies[1].resolve({ turn: { id: 'turn-B' } }); await tick()
      r.s._failTurn('Codex turn timed out with no result')
    }

    it('a followed older abandoned turn ending leaves the newer one tracked, and settings unread', async () => {
      const r = mkHeldRunner()
      try {
        const observe = spyObserve(r)
        await abandonAB(r)
        r.note(delta(PARENT, 'turn-A', 'm', 'more')) // follow A
        assert.equal(r.s._activeTurn.turnId, 'turn-A')
        observe.mock.resetCalls()
        r.note(turnCompleted(PARENT, 'turn-A'))
        assert.deepEqual(r.s._abandonedNativeTurns.map((a) => a.turnId), ['turn-B'])
        assert.equal(observe.mock.callCount(), 0, 'B may still change the settings')
        void r.s.sendMessage('c') // reply held
        await tick()
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(r.s.turnActive, true, 'B\'s completion does not end C')
        assert.equal(results(r).filter((x) => x).length, 1, 'only the followed A produced a result')
      } finally { r.cleanup() }
    })

    it('a followed older abandoned turn failing natively leaves the newer one tracked', async () => {
      const r = mkHeldRunner()
      try {
        const observe = spyObserve(r)
        await abandonAB(r)
        r.note(delta(PARENT, 'turn-A', 'm', 'more'))
        observe.mock.resetCalls()
        r.note(errorNote(PARENT, 'turn-A', limitError()))
        assert.deepEqual(r.s._abandonedNativeTurns.map((a) => a.turnId), ['turn-B'])
        assert.equal(r.s._endedNativeTurnIds.has('turn-B'), false, 'B is not noted ended while it runs')
        assert.equal(observe.mock.callCount(), 0)
        const before = r.ev.length
        r.note(delta(PARENT, 'turn-B', 'm2', 'B works')) // B's activity is followed, not dropped
        assert.ok(r.ev.length > before)
      } finally { r.cleanup() }
    })

    it('abandoned turns ended by a newer turn completing are noted ended', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a'); r.replies[0].resolve({ turn: { id: 'turn-A' } }); await tick()
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('b'); r.replies[1].resolve({ turn: { id: 'turn-B' } }); await tick()
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(r.s._endedNativeTurnIds.has('turn-A'), true)
        r.note(itemCompleted(PARENT, 'turn-A', { type: 'commandExecution', id: 'bg', aggregatedOutput: '', status: 'failed' }))
        assert.equal(r.s.turnActive, false, 'A\'s background item does not open a phantom turn')
      } finally { r.cleanup() }
    })

    it('Stop interrupts the turn codex started even when its id was not adopted', async () => {
      const r = mkHeldRunner()
      try {
        const reqs = []
        const held = r.s._client.request
        r.s._client = { request: (m, p) => { reqs.push([m, p]); return m === 'turn/start' ? held(m, p) : Promise.resolve({}) } }
        void r.s.sendMessage('a'); await tick()
        r.replies[0].reject(new Error('socket closed')) // A abandoned, id never known
        await tick()
        void r.s.sendMessage('b'); await tick()
        r.note(turnStarted(PARENT, 'turn-B'))
        assert.equal(r.s._activeTurn.turnId, null, 'not adopted')
        await r.s.interrupt()
        assert.ok(reqs.some(([m, p]) => m === 'turn/interrupt' && p.turnId === 'turn-B'))
      } finally { r.cleanup() }
    })

    it('a terminal error naming an unlisted turn does not fail an open turn whose id is known', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('a'); await tick()
        r.replies[0].reject(new Error('socket closed')) // transport loss: A abandoned, id never known
        await tick()
        void r.s.sendMessage('b'); r.replies[1].resolve({ turn: { id: 'turn-B' } }); await tick()
        const before = r.ev.length
        r.note(errorNote(PARENT, 'turn-A', limitError()))
        assert.equal(r.s.turnActive, true, 'A\'s error does not fail B')
        assert.equal(r.ev.length, before)
        assert.equal(r.s._endedNativeTurnIds.has('turn-A'), true, 'and A\'s completion that follows is a straggler')
        r.note(turnCompleted(PARENT, 'turn-A', 'failed', limitError()))
        assert.equal(r.s.turnActive, true)
        // Its own error, and a transient one naming another id, still behave as before.
        r.note(errorNote(PARENT, 'turn-other', limitError(), true))
        assert.equal(r.s.turnActive, true)
        r.note(errorNote(PARENT, 'turn-B', limitError()))
        assert.equal(r.s.turnActive, false, 'B\'s own terminal error still fails it')
      } finally { r.cleanup() }
    })

    it('a notification with no turn id still ends the open turn', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('first')
        await new Promise((res) => setImmediate(res))
        r.s._failTurn('Codex turn timed out with no result')
        void r.s.sendMessage('second')
        await new Promise((res) => setImmediate(res))
        r.note({ method: 'turn/completed', params: { threadId: PARENT, turn: { status: 'completed' } } })
        assert.equal(r.s.turnActive, false)
        assert.equal(results(r).length, 1)
      } finally { r.cleanup() }
    })

    it('an open turn with a known id is not ended by a different, untracked turn', async () => {
      const r = mkHeldRunner()
      try {
        void r.s.sendMessage('go')
        r.replies[0].resolve({ turn: { id: 'turn-B' } })
        await new Promise((res) => setImmediate(res))
        r.note(turnCompleted(PARENT, 'turn-other'))
        assert.equal(r.s.turnActive, true)
        assert.equal(results(r).length, 0)
        r.note(turnCompleted(PARENT, 'turn-B'))
        assert.equal(results(r).length, 1)
      } finally { r.cleanup() }
    })
  })
})
