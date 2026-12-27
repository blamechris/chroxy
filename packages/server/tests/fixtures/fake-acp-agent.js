#!/usr/bin/env node
// Scripted ND-JSON ACP agent fixture (#7319). Speaks the agent-facing half of
// the Agent Client Protocol (https://agentclientprotocol.com) well enough to
// drive AcpSession's real translation + persistence code through a REAL
// spawned child process — no live third-party agent required, no network.
//
// Also consumed by `scripts/preview-daemon.sh --stub-acp` (#9345), which registers
// this file as the keyless ACP stub of an isolated preview daemon. That recipe
// relies on the `HANG_UNTIL_CANCEL` substring marker, on the `cancelled` reply to
// session/cancel, and on one process serving many prompts. The preview-daemon
// harness (scripts/__tests__/preview-daemon.test.sh) pins all three.
//
// Scenario is selected by the PROMPT TEXT the test sends (substring match),
// so ONE process instance can serve every scenario across a sequence of
// prompts — needed by the interrupt/persistence test, which sends two
// different prompts to the SAME child and asserts the pid never changes.
//
// Supported prompt markers:
//   WITH_TOOL                    — stream a thought chunk, a tool_call
//                                  (open, no status), a completed
//                                  tool_call_update carrying content, then a
//                                  closing message chunk, then end_turn.
//   THINK_SLOWLY                 — stream twelve numbered lines of reasoning text
//                                  (agent_thought_chunk, 400 ms apart), then a
//                                  one-line reply and end_turn. For watching the
//                                  live thinking window (#8514); cancel ends it.
//   WITH_TOOL_IMMEDIATE_COMPLETE — send a SINGLE tool_call whose initial
//                                  message already carries status:'completed'
//                                  + content (schema-legal: status is
//                                  optional on ToolCall, only toolCallId +
//                                  title are required) — no separate update
//                                  ever follows.
//   WITH_TOOL_BARE_COMPLETE      — tool_call (pending, no content) ->
//                                  tool_call_update (in_progress, WITH
//                                  content) -> tool_call_update (completed,
//                                  NO content — a legal "nothing changed"
//                                  terminal tick per ToolCallUpdate's
//                                  all-fields-optional contract).
//   WITH_PERMISSION               — send a session/request_permission request
//                                  mid-turn; whatever the client answers
//                                  (optionId, or 'cancelled') is echoed back
//                                  as an agent_message_chunk
//                                  "PERMISSION_RESULT:<value>" so a test can
//                                  assert on the decision without any
//                                  protocol extension. Then respond end_turn.
//   STOP_REASON:<value>           — stream "Partial answer", then respond with
//                                  { stopReason: '<value>' } (end_turn |
//                                  max_tokens | max_turn_requests | refusal |
//                                  cancelled — the five ACP StopReason values,
//                                  #7326). `cancelled` here is the AGENT's own
//                                  cancel, not an answer to a session/cancel.
//   HANG_UNTIL_CANCEL              — do NOT respond to this session/prompt
//                                  until a session/cancel notification
//                                  arrives for the same session id; then
//                                  respond { stopReason: 'cancelled' }.
//   EXIT_MID_TURN[:<code>[:<ms>]] — stream "Partial answer", then exit the process
//                                  with <code> (default 3) without answering the
//                                  prompt: the agent dying part-way through a reply
//                                  (#9780). With <ms> (at most 60000) the exit comes
//                                  that long after the chunk, so a person can queue
//                                  messages behind the turn first. Stdout ends and
//                                  the process exits together, so which of the two
//                                  the client sees first is not predictable.
//   EXIT_WHEN_FILE:<base64url-path>[:<code>] — stream "Partial answer", then exit with <code>
//                                  (default 3) as soon as the decoded UTF-8 path exists (polled
//                                  every 50 ms): the harness decides WHEN the agent dies,
//                                  after it has seen what it needs to see (#9793). The
//                                  encoded marker has no whitespace or colon. If the file never appears the
//                                  agent exits after 60 s, a safety net and never the
//                                  intended trigger.
//   CLOSE_STDOUT_ALIVE            — stream "Partial answer", close stdout and stay
//                                  alive without answering: the connection closes
//                                  and NO exit event follows (#9780).
//                                  Windows: a Node child cannot end its stdout pipe while
//                                  it stays alive, so there the parent sees nothing until
//                                  the process exits; tests that need the close without
//                                  the exit are skipped on win32.
//   CLOSE_STDOUT_THEN_EXIT:<code>:<ms> — stream "Partial answer", close stdout, and
//                                  exit with <code> <ms> later: the connection closes
//                                  first, the exit comes after (#9780).
//                                  Windows: the pipe ends only when the process exits, so
//                                  the two signals arrive together, not one after the
//                                  other (the test that uses this asserts only what holds
//                                  in either order).
//   EXIT_AFTER_TURN:<code>:<ms>   — answer the prompt normally, then exit with
//                                  <code> <ms> later: an exit while idle (#9780).
//   STREAM_SLOWLY                  — stream STREAM_SLOWLY_CHUNKS numbered chunks
//                                  ("CHUNK-01 " .. "CHUNK-10 ", one agent_message_chunk
//                                  each) STREAM_SLOWLY_INTERVAL_MS apart, then end_turn
//                                  (#8243); a session/cancel ends it early with
//                                  stopReason 'cancelled'. A turn long enough that a browser can drop
//                                  its connection while the reply is still arriving, and
//                                  the numbering makes a lost, repeated or reordered
//                                  chunk visible in the final text.
//   REPORT_ENV:<NAME>             — respond with a single agent_message_chunk
//                                  "ENV:<NAME>=<value>" (or "ENV:<NAME>=(unset)"
//                                  when absent from this process's own env),
//                                  so a test can prove what the CHILD actually
//                                  received without any extra plumbing.
//   CHECK_PREFIX                  — echo the ENTIRE received prompt text back
//                                  verbatim as "RAW:<text>", so a test can
//                                  assert on whatever the client prepended
//                                  (session preamble / chroxy hint / skills)
//                                  ahead of the trigger phrase.
//   (anything else)               — stream "Hello " + "world", respond
//                                  end_turn.
//
// Env-var-driven fixture behaviour (set at spawn time, not per-prompt):
//   ACP_FIXTURE_IGNORE_SIGTERM=1       — install a no-op SIGTERM handler, so
//                                        a test can prove destroy() escalates
//                                        to SIGKILL instead of hanging.
//   ACP_FIXTURE_PROTOCOL_VERSION=<n>   — report this protocolVersion from
//                                        initialize instead of 1, so a test
//                                        can prove a version mismatch is
//                                        rejected rather than silently used.
import { createInterface } from 'node:readline'
import { closeSync, existsSync } from 'node:fs'

if (process.env.ACP_FIXTURE_IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {})
}

// STREAM_SLOWLY shape. The smoke (tests/helpers/smoke-scripted-turns.mjs) names the
// same numbers: 10 chunks 500 ms apart keep the turn open about five seconds.
const STREAM_SLOWLY_CHUNKS = 10
const STREAM_SLOWLY_INTERVAL_MS = 500

const REPORTED_PROTOCOL_VERSION = process.env.ACP_FIXTURE_PROTOCOL_VERSION
  ? Number(process.env.ACP_FIXTURE_PROTOCOL_VERSION)
  : 1

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

let nextId = 1
const pendingOurRequests = new Map() // id -> resolve
let pendingCancel = null // { sessionId, resolve } — armed while HANG_UNTIL_CANCEL waits

function requestClient(method, params) {
  const id = `fixture-${nextId++}`
  return new Promise((resolve) => {
    pendingOurRequests.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId
  const text = Array.isArray(params.prompt)
    ? params.prompt.map((b) => (b && b.type === 'text' ? b.text : '')).join('')
    : ''

  const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })

  const stopReasonMatch = text.match(/STOP_REASON:([a-z_]+)/)
  if (stopReasonMatch) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } })
    send({ jsonrpc: '2.0', id, result: { stopReason: stopReasonMatch[1] } })
    return
  }

  const chunk = () => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } })
  const MAX_EXIT_DELAY_MS = 60000
  const delayOf = (v) => Math.min(Number(v), MAX_EXIT_DELAY_MS)

  const exitWhen = text.match(/EXIT_WHEN_FILE:([A-Za-z0-9_-]+)(?::(\d+))?/)
  if (exitWhen) {
    chunk()
    const file = Buffer.from(exitWhen[1], 'base64url').toString('utf8')
    const code = exitWhen[2] ? Number(exitWhen[2]) : 3
    const started = Date.now()
    setInterval(() => {
      if (existsSync(file) || Date.now() - started >= MAX_EXIT_DELAY_MS) process.exit(code)
    }, 50)
    return
  }

  const exitMatch = text.match(/EXIT_MID_TURN(?::(\d+))?(?::(\d+))?/)
  if (exitMatch) {
    chunk()
    const code = exitMatch[1] ? Number(exitMatch[1]) : 3
    if (exitMatch[2]) setTimeout(() => process.exit(code), delayOf(exitMatch[2]))
    // Exit once the chunk is flushed to the pipe.
    else process.stdout.write('', () => process.exit(code))
    return
  }

  if (text.includes('CLOSE_STDOUT_ALIVE')) {
    chunk()
    process.stdout.write('', () => closeSync(1))
    return
  }

  const closeThenExit = text.match(/CLOSE_STDOUT_THEN_EXIT:(\d+):(\d+)/)
  if (closeThenExit) {
    chunk()
    process.stdout.write('', () => closeSync(1))
    setTimeout(() => process.exit(Number(closeThenExit[1])), delayOf(closeThenExit[2]))
    return
  }

  const exitAfter = text.match(/EXIT_AFTER_TURN:(\d+):(\d+)/)
  if (exitAfter) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    setTimeout(() => process.exit(Number(exitAfter[1])), delayOf(exitAfter[2]))
    return
  }

  if (text.includes('THINK_SLOWLY')) {
    let cancelled = false
    for (let n = 1; n <= 12 && !cancelled; n++) {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `reasoning step ${String(n).padStart(2, '0')}\n` } })
      cancelled = await new Promise((resolve) => {
        const timer = setTimeout(() => { pendingCancel = null; resolve(false) }, 400)
        pendingCancel = { sessionId, resolve: () => { clearTimeout(timer); resolve(true) } }
      })
    }
    if (!cancelled) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done thinking.' } })
    send({ jsonrpc: '2.0', id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } })
    return
  }

  if (text.includes('STREAM_SLOWLY')) {
    // A session/cancel ends the stream at once (stopReason cancelled), the way the held
    // turn does, and the wait between chunks never outlives the turn: its timer is cleared.
    let cancelled = false
    for (let n = 1; n <= STREAM_SLOWLY_CHUNKS && !cancelled; n++) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `CHUNK-${String(n).padStart(2, '0')} ` } })
      if (n < STREAM_SLOWLY_CHUNKS) {
        cancelled = await new Promise((resolve) => {
          const timer = setTimeout(() => { pendingCancel = null; resolve(false) }, STREAM_SLOWLY_INTERVAL_MS)
          pendingCancel = { sessionId, resolve: () => { clearTimeout(timer); resolve(true) } }
        })
      }
    }
    send({ jsonrpc: '2.0', id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } })
    return
  }

  if (text.includes('HANG_UNTIL_CANCEL')) {
    // Emit an observable signal the moment we're about to hang, so a test
    // driving the REAL client can deterministically wait for "the fixture
    // has received the prompt and is now waiting on cancel" via the actual
    // production event pipeline, instead of guessing at a timing window
    // across two independently-issued client calls (sendMessage + interrupt).
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WAITING' } })
    await new Promise((resolve) => { pendingCancel = { sessionId, resolve } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    return
  }

  if (text.includes('WITH_TOOL_IMMEDIATE_COMPLETE')) {
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-immediate',
      title: 'Instant tool',
      kind: 'execute',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'instant result' } }],
    })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('WITH_TOOL_BARE_COMPLETE')) {
    update({ sessionUpdate: 'tool_call', toolCallId: 'tc-bare', title: 'Slow tool', kind: 'execute', status: 'pending' })
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-bare',
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'partial output' } }],
    })
    // Bare terminal tick — no `content` at all, matching ToolCallUpdate's
    // "only changed fields need to be included" contract.
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-bare', status: 'completed' })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('WITH_TOOL')) {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking it through' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', kind: 'read', status: 'pending' })
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
    })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('WITH_PROTECTED_PERMISSION')) {
    const response = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tc-perm-protected',
        title: 'Write .env secret file',
        kind: 'edit',
        locations: [{ path: '.env' }],
      },
      options: [
        { optionId: 'allow-always', name: 'Allow Always', kind: 'allow_always' },
        { optionId: 'allow-once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = response && response.outcome
    const label = outcome && outcome.outcome === 'selected' ? outcome.optionId : 'cancelled'
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `PERMISSION_RESULT:${label}` } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('WITH_ALLOW_ALWAYS_PERMISSION')) {
    const response = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tc-perm-edit',
        title: 'Edit README.md',
        kind: 'edit',
        locations: [{ path: 'README.md' }],
      },
      options: [
        { optionId: 'allow-always', name: 'Allow Always', kind: 'allow_always' },
        { optionId: 'allow-once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = response && response.outcome
    const label = outcome && outcome.outcome === 'selected' ? outcome.optionId : 'cancelled'
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `PERMISSION_RESULT:${label}` } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('WITH_PERMISSION')) {
    const response = await requestClient('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'tc-perm', title: 'Run a risky command', kind: 'execute' },
      options: [
        { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = response && response.outcome
    const label = outcome && outcome.outcome === 'selected' ? outcome.optionId : 'cancelled'
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `PERMISSION_RESULT:${label}` } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  const reportEnvMatch = text.match(/REPORT_ENV:(\S+)/)
  if (reportEnvMatch) {
    const name = reportEnvMatch[1]
    const value = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : '(unset)'
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ENV:${name}=${value}` } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  if (text.includes('CHECK_PREFIX')) {
    // Echo the ENTIRE received text back verbatim, so a test can assert on
    // whatever the client prepended (session preamble / chroxy hint /
    // skills) ahead of the trigger phrase, without any protocol extension.
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `RAW:${text}` } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } })
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }

  // A response to one of OUR requests (session/request_permission): carries
  // an id WE generated and no `method`.
  if (m.method === undefined && m.id !== undefined && pendingOurRequests.has(m.id)) {
    const resolve = pendingOurRequests.get(m.id)
    pendingOurRequests.delete(m.id)
    resolve(m.result)
    return
  }

  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: REPORTED_PROTOCOL_VERSION, agentCapabilities: {} } })
    return
  }

  if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'fake-acp-session-1' } })
    return
  }

  if (m.method === 'session/cancel') {
    if (pendingCancel && pendingCancel.sessionId === (m.params && m.params.sessionId)) {
      const { resolve } = pendingCancel
      pendingCancel = null
      resolve()
    }
    return
  }

  if (m.method === 'session/prompt') {
    handlePrompt(m.id, m.params)
  }
})
