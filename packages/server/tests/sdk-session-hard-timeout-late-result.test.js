import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'

/**
 * #10075 — a claude-sdk turn A that hard-timed out while its query still lives
 * emitted no result (`_handleHardTimeout`), so a newer turn B could start. When
 * A's query later delivered its delayed provider result, that result reached
 * clients as the session's live `result` while B was still running: on the phone
 * it consumed B's live-turn notification mark, and it borrowed B's Stop flags
 * (`endedByStop`, `_stopMarkerArmed`, `_stopRequestedThisTurn`). A late result of
 * a turn that is no longer the session's current turn now reports only its spend
 * (`late_turn_cost`); with no successor it is still the turn's one result.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-hard-timeout-late-test-'))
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

const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }
const delta = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } }
const completed = (cost) => ({
  type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, stop_reason: 'end_turn',
  duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 },
})
const aborted = (cost) => ({
  type: 'result', subtype: 'error_during_execution', session_id: 'sdk-1', is_error: true,
  terminal_reason: 'aborted_streaming', duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 7, output_tokens: 3 },
})

/** Each query yields init and one text delta, waits on its gate, then yields its result. */
function harness(session, results) {
  const h = { calls: 0, gates: [] }
  session._callQuery = () => {
    const index = h.calls++
    let release
    h.gates[index] = new Promise((r) => { release = r })
    h.gates[index].release = release
    const gen = (async function* () {
      yield init
      yield delta
      await h.gates[index]
      yield results[index]
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {}, stopTask: async () => {} }
  }
  return h
}

function capture(session) {
  const events = []
  for (const name of ['stream_start', 'stream_end', 'result', 'error', 'stopped', 'late_turn_cost']) {
    session.on(name, (d) => events.push({ name, ...d }))
  }
  return events
}

const count = (events, name) => events.filter((e) => e.name === name).length
const tick = () => new Promise((r) => setTimeout(r, 30))

describe("a hard-timed-out turn's late result (#10075)", () => {
  let session
  beforeEach(() => {
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => { session.destroy() })

  /** A starts streaming and hard-times out; returns A's id and its sendMessage promise. */
  async function hardTimeOutA(h, events) {
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    const aId = session._currentMessageId
    session._handleHardTimeout(aId, true)
    assert.equal(session._isBusy, false, 'precondition: the hard timeout cleared busy')
    assert.equal(count(events, 'result'), 0, 'precondition: a hard timeout emits no result')
    return { aId, aDone }
  }

  it('while the successor is being Stopped: A emits no result and leaves B\'s Stop flags; B\'s result alone says the Stop ended it', async () => {
    const h = harness(session, [aborted(0.03), aborted(0.04)])
    const events = capture(session)
    const { aId, aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
    const bId = session._currentMessageId
    assert.notEqual(bId, aId)
    // The user's Stop on B (the `interrupt` message: mark, then interrupt()).
    session.markStopRequested()
    await session.interrupt()
    assert.equal(session._stopMarkerArmed, true)
    assert.equal(session._stopRequestedThisTurn, true)

    const streamEndsBefore = count(events, 'stream_end')
    h.gates[0].release() // A's delayed provider result arrives during B
    await aDone
    await tick()
    assert.equal(count(events, 'result'), 0, "A's late result is not a live result for the session")
    assert.equal(count(events, 'stream_end'), streamEndsBefore, "A's late result does not end B's stream")
    assert.equal(session._isBusy, true, 'B is still running')
    assert.equal(session._currentMessageId, bId)
    assert.equal(session._stopMarkerArmed, true, "B's Stop marker is untouched")
    assert.equal(session._stopRequestedThisTurn, true, "B's Stop request is untouched")
    assert.equal(session._turnResultEmitted, false, "A's late result does not count as B's terminal result")
    const late = events.filter((e) => e.name === 'late_turn_cost')
    assert.equal(late.length, 1, "A's billed spend is still reported, outside any turn end")
    assert.equal(late[0].cost, 0.03)
    assert.equal(late[0].declarationTurnId, aId)

    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy)
    const results = events.filter((e) => e.name === 'result')
    assert.equal(results.length, 1, 'exactly one result for the turn period, from B')
    assert.equal(results[0].declarationTurnId, bId)
    assert.equal(results[0].endedByStop, true, "B's result carries B's Stop")
    assert.equal(results[0].cost, 0.04)
  })

  it('while the successor runs unstopped: no premature result, and B\'s own result is normal', async () => {
    const h = harness(session, [aborted(0.03), completed(0.05)])
    const events = capture(session)
    const { aId, aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
    const bId = session._currentMessageId

    h.gates[0].release()
    await aDone
    await tick()
    assert.equal(count(events, 'result'), 0, 'no premature result while B runs')
    assert.equal(session._isBusy, true)
    assert.equal(events.filter((e) => e.name === 'late_turn_cost' && e.declarationTurnId === aId).length, 1)

    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy)
    const results = events.filter((e) => e.name === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].declarationTurnId, bId)
    assert.equal(results[0].cost, 0.05)
    assert.equal(results[0].turnOutcome, 'completed')
    assert.notEqual(results[0].endedByStop, true)
    assert.notEqual(results[0].interrupted, true)
  })

  it('after the successor has already ended: A\'s late result still adds no result', async () => {
    const h = harness(session, [aborted(0.03), completed(0.05)])
    const events = capture(session)
    const { aId, aDone } = await hardTimeOutA(h, events)

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2)
    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy && count(events, 'result') === 1)

    h.gates[0].release()
    await aDone
    await tick()
    assert.equal(count(events, 'result'), 1, "only B's result")
    assert.equal(events.filter((e) => e.name === 'late_turn_cost' && e.declarationTurnId === aId).length, 1)
  })

  it('with no successor: the late result is the turn\'s only result and reaches clients exactly once', async () => {
    const h = harness(session, [aborted(0.03)])
    const events = capture(session)
    const { aId, aDone } = await hardTimeOutA(h, events)

    h.gates[0].release()
    await aDone
    await until(() => count(events, 'result') === 1)
    await tick()
    const results = events.filter((e) => e.name === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].declarationTurnId, aId)
    assert.equal(results[0].cost, 0.03)
    assert.equal(count(events, 'late_turn_cost'), 0, 'its spend rides the result itself')
  })
})
