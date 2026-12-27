import { describe, it, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// The folder verification a new turn awaits after claiming the session, held open
// on request (`holdVerification`) so a test can act inside that window; otherwise
// the real module decides.
const realSources = await import('../src/claude-setting-sources.js')
let holdVerification = false
let verifications = []
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: (cwd) => holdVerification ? null : realSources.projectSettingsDecidedWithoutScan(cwd),
    projectSettingsAllowedAsync: (cwd) => holdVerification
      ? new Promise((resolve) => { verifications.push(resolve) })
      : realSources.projectSettingsAllowedAsync(cwd),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')

/**
 * #10082 — the traffic counterpart of #10075 (late result) and #10083 (late
 * throw). A claude-sdk turn A that hard-timed out while its query still lives
 * lets a newer turn B start. A's query keeps delivering buffered traffic (stream
 * deltas, tool events, assistant messages, system notices), its lingering query
 * can still ask for permission, and its background-work cleanup reports
 * `background_task_ended_with_turn`. None of that may reach clients as the
 * session's live events while B holds the session, or mutate B's state: A's
 * output would set B's `_turnOutputSeen` and cost B its stop-before-output
 * marker. A's spend (`late_turn_cost`) still reaches the accounting.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-hard-timeout-traffic-test-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => {
  if (_tmp) rmSync(_tmp, { recursive: true, force: true })
})

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }
const textDelta = (text) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
const completed = (cost) => ({
  type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, stop_reason: 'end_turn',
  duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 },
})
const aborted = (cost) => ({
  type: 'result', subtype: 'error_during_execution', session_id: 'sdk-1', is_error: true,
  terminal_reason: 'aborted_streaming', duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 7, output_tokens: 3 },
})

// A's own background work, started before its hard timeout: a backgrounded
// subagent (rostered by `task_started`) and a background shell its tool_result
// announced (tracked by the shell tracker). At A's late result both are stopped
// with the turn, which is what reports `background_task_ended_with_turn`.
const aTaskStarted = {
  type: 'system', subtype: 'task_started', task_id: 'task-a', tool_use_id: 'tu-a-agent',
  task_type: 'local_agent', description: 'A subagent', is_backgrounded: true,
}
const aShellAnnounced = {
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-a-bash', content: 'Command running in background with ID: shella1' }] },
}

// What A's query still had buffered when it hard-timed out.
const aBufferedTraffic = [
  textDelta('A-late text'),
  { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'A-late thought' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu-a-late', name: 'Read', input: {} } } },
  {
    type: 'assistant', uuid: 'a-late-msg',
    message: { id: 'msg_a_late', role: 'assistant', content: [{ type: 'text', text: 'A-late reply' }, { type: 'tool_use', id: 'tu-a-late', name: 'Read', input: { file_path: '/tmp/x' } }] },
  },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-a-late', content: 'A-late file contents' }] } },
  { type: 'system', subtype: 'status', status: 'compacting' },
  { type: 'system', subtype: 'some_notice', message: 'A-late system notice' },
]

/**
 * Each query runs its script: a message is yielded; `{ gate: n }` parks the
 * generator until the test releases gate n of that query. Each call's query
 * arguments are kept so a test can drive the turn's permission callbacks.
 */
function harness(session, scripts) {
  const h = { calls: 0, gates: [], args: [] }
  session._callQuery = (queryArgs) => {
    const index = h.calls++
    h.args[index] = queryArgs
    const gates = (h.gates[index] = [])
    const gate = (n) => {
      if (!gates[n]) {
        let release
        gates[n] = new Promise((r) => { release = r })
        gates[n].release = release
      }
      return gates[n]
    }
    for (const step of scripts[index]) if (step && typeof step.gate === 'number') gate(step.gate)
    const gen = (async function* () {
      for (const step of scripts[index]) {
        if (step && typeof step.gate === 'number') await gate(step.gate)
        else yield step
      }
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {}, stopTask: async () => {} }
  }
  return h
}

/** Every event the session emits through its own `emit`, in order (payloads as handed to `emit`). */
function record(session) {
  const events = []
  session.on('error', () => {}) // an `error` with no listener throws
  const original = session.emit.bind(session)
  session.emit = (event, ...args) => {
    events.push({ name: event, data: args[0] })
    return original(event, ...args)
  }
  return events
}

// Bookkeeping a superseded turn may still produce: its spend, its billing
// identity, and the release of its own background shell (roster housekeeping,
// quiet for the turn-output rule).
const ACCOUNTING_OR_HOUSEKEEPING = new Set(['late_turn_cost', 'sdk_billing_identity', 'background_work_changed', 'activity_delta', 'activity_snapshot'])

const describeEvent = (e) => `${e.name}${e.data?.code ? `/${e.data.code}` : ''}${e.data?.type ? `/${e.data.type}` : ''}`

describe("a hard-timed-out turn's late traffic during the next turn (#10082)", () => {
  let session
  beforeEach(() => {
    holdVerification = false
    verifications = []
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => {
    holdVerification = false
    session.destroy()
  })

  /** A starts its background work, streams, and hard-times out with traffic still buffered. */
  async function hardTimeOutA(h, events) {
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && events.some((e) => e.name === 'stream_start'))
    await until(() => session._pendingBackgroundShells?.has('shella1'))
    const aId = session._currentMessageId
    session._handleHardTimeout(aId, true)
    assert.equal(session._isBusy, false, 'precondition: the hard timeout cleared busy')
    return { aId, aDone }
  }

  const aScript = () => [init, aTaskStarted, aShellAnnounced, textDelta('A-early'), { gate: 0 }, ...aBufferedTraffic, { gate: 1 }, completed(0.03)]

  it("A's buffered deltas, tool events and cleanup errors reach no client during B, and B keeps its stop-before-output marker", async () => {
    const h = harness(session, [aScript(), [init, { gate: 0 }, aborted(0.04)]])
    const events = record(session)
    // As clients receive it: BaseSession's emit words the result (the recorder sees it before).
    const results = []
    session.on('result', (d) => results.push(d))
    const { aId, aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && session._isBusy)
    await tick()
    const bId = session._currentMessageId
    assert.notEqual(bId, aId)
    assert.equal(session._turnOutputSeen, false, 'precondition: B has produced no output')
    const windowStart = events.length

    h.gates[0][0].release() // A's buffered traffic arrives while B runs
    await tick()
    h.gates[0][1].release() // then A's late result, whose cleanup stops A's background work
    await aDone
    await tick()

    const leaked = events.slice(windowStart).filter((e) => !ACCOUNTING_OR_HOUSEKEEPING.has(e.name))
    assert.deepEqual(leaked.map(describeEvent), [], "none of A's traffic reaches clients while B holds the session")
    const late = events.slice(windowStart).filter((e) => e.name === 'late_turn_cost')
    assert.equal(late.length, 1, "A's billed spend is still reported")
    assert.equal(late[0].data.declarationTurnId, aId)
    assert.equal(late[0].data.cost, 0.03)

    assert.equal(session._turnOutputSeen, false, "A's traffic does not count as B's output")
    assert.equal(session._isBusy, true, 'B is still running')
    assert.equal(session._currentMessageId, bId)
    assert.equal(session._inFlightToolStarts.has('tu-a-late'), false, "A's late tool_start is not tracked as B's in-flight tool")
    assert.equal(session._liveBackgroundTasks.has('task-a'), false, "A's own background task left the roster at A's end")
    assert.equal(session._pendingBackgroundShells.has('shella1'), false, "A's own background shell was released at A's end")

    // The user's Stop on B before B said anything.
    session.markStopRequested()
    await session.interrupt()
    h.gates[1][0].release()
    await bDone
    await until(() => !session._isBusy)
    assert.equal(results.length, 1, 'exactly one result, from B')
    assert.equal(results[0].declarationTurnId, bId)
    assert.equal(results[0].turnOutcome, 'stopped_before_output', "B's Stop before output is still marked as such")
  })

  it("A's lingering query asking for permission during B is refused, not raised in B's turn", async () => {
    const h = harness(session, [aScript(), [init, { gate: 0 }, completed(0.04)]])
    const events = record(session)
    const { aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && session._isBusy)
    await tick()
    const windowStart = events.length

    const ask = h.args[0].options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, suggestions: [], toolUseID: 'tu-a-perm' })
    const answer = await Promise.race([ask, tick(100).then(() => 'still pending')])
    assert.equal(answer?.behavior, 'deny', "A's permission request is refused")
    assert.equal(events.slice(windowStart).filter((e) => e.name === 'permission_request').length, 0, 'no prompt reaches clients')
    assert.equal(session.getPendingPermissionCount(), 0, "no prompt is pending in B's turn")
    assert.equal(session._turnOutputSeen, false)

    h.gates[0][0].release()
    h.gates[0][1].release()
    await aDone
    h.gates[1][0].release()
    await bDone
  })

  it("auto mode: A's lingering query's PreToolUse during B is refused, not raised in B's turn", async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), permissionMode: 'auto' })
    session._fetchSupportedModels = () => {}
    const h = harness(session, [aScript(), [init, { gate: 0 }, completed(0.04)]])
    const events = record(session)
    const { aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && session._isBusy)
    await tick()
    const windowStart = events.length

    const hook = h.args[0].options.hooks.PreToolUse[0].hooks[0]
    const answer = await Promise.race([
      hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } }, 'tu-a-auto', { signal: new AbortController().signal }),
      tick(100).then(() => 'still pending'),
    ])
    assert.equal(answer?.hookSpecificOutput?.permissionDecision, 'deny', "A's tool call is refused")
    assert.equal(events.slice(windowStart).filter((e) => e.name === 'permission_request').length, 0, 'no prompt reaches clients')
    assert.equal(session.getPendingPermissionCount(), 0)

    h.gates[0][0].release()
    h.gates[0][1].release()
    await aDone
    h.gates[1][0].release()
    await bDone
  })

  it("after B has already ended: A's late traffic still reaches no client", async () => {
    const h = harness(session, [aScript(), [init, completed(0.04)]])
    const events = record(session)
    const { aId, aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await bDone
    await until(() => !session._isBusy && events.some((e) => e.name === 'result'))
    const windowStart = events.length

    h.gates[0][0].release()
    await tick()
    h.gates[0][1].release()
    await aDone
    await tick()
    const leaked = events.slice(windowStart).filter((e) => !ACCOUNTING_OR_HOUSEKEEPING.has(e.name))
    assert.deepEqual(leaked.map(describeEvent), [])
    assert.equal(events.filter((e) => e.name === 'late_turn_cost' && e.data.declarationTurnId === aId).length, 1)
  })

  it('with no successor: A\'s late traffic, cleanup errors and result still reach clients as before', async () => {
    const h = harness(session, [aScript()])
    const events = record(session)
    const { aId, aDone } = await hardTimeOutA(h, events)
    const windowStart = events.length

    h.gates[0][0].release()
    await tick()
    h.gates[0][1].release()
    await aDone
    await tick()
    const after = events.slice(windowStart)
    assert.ok(after.some((e) => e.name === 'stream_delta' && e.data.messageId === aId && e.data.delta === 'A-late text'),
      "with no newer turn, A's late text still streams under A's id")
    assert.ok(after.some((e) => e.name === 'tool_start' && e.data.toolUseId === 'tu-a-late'))
    assert.ok(after.some((e) => e.name === 'tool_result' && e.data.toolUseId === 'tu-a-late'))
    const cleanup = after.filter((e) => e.name === 'error' && e.data.code === 'background_task_ended_with_turn')
    assert.equal(cleanup.length, 2, "A's stopped subagent and shell are both reported")
    assert.ok(cleanup.every((e) => e.data.declarationTurnId === aId))
    const results = after.filter((e) => e.name === 'result')
    assert.equal(results.length, 1, "A's late result is its one result")
    assert.equal(results[0].data.declarationTurnId, aId)
    assert.equal(after.filter((e) => e.name === 'late_turn_cost').length, 0)
  })

  /**
   * B claims the session and is parked in its folder verification; it is then
   * refused, so it never becomes a turn and hands the session back to A. A claim
   * that can still be released is not a successor: nothing A does in that window
   * may be refused or dropped for good (on main it is not).
   */
  async function bClaimsThenWaits(h, events) {
    const { aId, aDone } = await hardTimeOutA(h, events)
    holdVerification = true
    const bDone = session.sendMessage('B')
    await until(() => verifications.length === 1)
    assert.equal(session._isBusy, true, 'premise: B has claimed the session')
    assert.equal(h.calls, 1, 'premise: B has not started a query')
    return { aId, aDone, bDone }
  }

  async function refuseB(bDone) {
    session._admitPreparedSend = () => false
    verifications[0](true)
    await bDone
    assert.equal(session._isBusy, false, 'B was refused and released the session')
    assert.equal(session._claimOwner, session._turnSeq, 'the claim went back to A')
  }

  it("a claim still in its folder check: A's permission request is decided as usual, and its traffic is not dropped", async () => {
    const h = harness(session, [aScript()])
    const events = record(session)
    const { aId, aDone, bDone } = await bClaimsThenWaits(h, events)
    const windowStart = events.length

    const ask = h.args[0].options.canUseTool('Read', { file_path: '/tmp/x' }, { signal: new AbortController().signal, suggestions: [], toolUseID: 'tu-a-perm' })
    await until(() => events.some((e) => e.name === 'permission_request'), 500).catch(() => {})
    const request = events.slice(windowStart).find((e) => e.name === 'permission_request')
    assert.ok(request, "A's request went to the permission manager")
    session.respondToPermission(request.data.requestId, 'allow')
    const answer = await Promise.race([ask, tick(200).then(() => 'still pending')])
    assert.equal(answer?.behavior, 'allow', "the user's decision answers A's request")

    h.gates[0][0].release() // A's buffered traffic, inside B's folder check
    await tick()
    await refuseB(bDone)

    const during = events.slice(windowStart)
    assert.ok(during.some((e) => e.name === 'stream_delta' && e.data.messageId === aId && e.data.delta === 'A-late text'),
      "A's late text was not dropped")
    assert.ok(during.some((e) => e.name === 'tool_start' && e.data.toolUseId === 'tu-a-late'))
    assert.ok(during.some((e) => e.name === 'tool_result' && e.data.toolUseId === 'tu-a-late'))

    // No successor was ever admitted: A ends as a turn with no successor does.
    h.gates[0][1].release()
    await aDone
    await tick()
    const after = events.slice(windowStart)
    assert.equal(after.filter((e) => e.name === 'error' && e.data.code === 'background_task_ended_with_turn').length, 2,
      "A's stopped work is reported")
    const results = after.filter((e) => e.name === 'result')
    assert.equal(results.length, 1, "A's late result is its one result")
    assert.equal(results[0].data.declarationTurnId, aId)
    assert.equal(after.filter((e) => e.name === 'late_turn_cost').length, 0)
  })

  it("auto mode, a claim still in its folder check: A's PreToolUse is decided as usual", async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), permissionMode: 'auto' })
    session._fetchSupportedModels = () => {}
    const h = harness(session, [aScript()])
    const events = record(session)
    const { aDone, bDone } = await bClaimsThenWaits(h, events)

    const hook = h.args[0].options.hooks.PreToolUse[0].hooks[0]
    const answer = await Promise.race([
      hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } }, 'tu-a-auto', { signal: new AbortController().signal }),
      tick(200).then(() => 'still pending'),
    ])
    assert.notEqual(answer?.hookSpecificOutput?.permissionDecisionReason, 'The turn ended (a newer turn started).')
    assert.equal(answer?.hookSpecificOutput?.permissionDecision, 'allow', 'decided by the auto policy, as with no claim')

    await refuseB(bDone)
    h.gates[0][0].release()
    h.gates[0][1].release()
    await aDone
  })
})
