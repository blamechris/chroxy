import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'

/**
 * #10059 — a stalled claude-sdk turn ends exactly once. `_handleStreamStall`
 * ends the turn with a synthetic result and aborts the query best-effort; if the
 * provider's own result wins that race, the turn must not end a second time.
 * A hard timeout emits no synthetic result, so a late result there still ends
 * the turn.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-stall-late-test-'))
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
const textStart = { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
const textDelta = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } } }
const toolStart = { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_late', name: 'Bash', input: {} } } }
const providerResult = (cost) => ({ type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 } })

/** Each query yields init, optionally streams text, waits on its gate, then yields its result. */
function harness(session, plans) {
  const h = { calls: 0, gates: [] }
  session._callQuery = () => {
    const plan = plans[h.calls] || {}
    const index = h.calls++
    let release
    h.gates[index] = new Promise((r) => { release = r })
    h.gates[index].release = release
    const gen = (async function* () {
      yield init
      if (plan.stream) {
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } }
      }
      if (plan.hang) await h.gates[index]
      for (const m of plan.afterGate || []) yield m
      yield providerResult(plan.cost ?? 0.01)
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
  }
  return h
}

function capture(session) {
  const events = []
  for (const name of ['stream_start', 'stream_delta', 'tool_start', 'stream_end', 'result', 'error', 'agent_idle', 'late_turn_cost']) {
    session.on(name, (d) => events.push({ name, ...d }))
  }
  return events
}

const count = (events, name) => events.filter((e) => e.name === name).length

describe('a late provider result after a stalled turn (#10059)', () => {
  let session
  beforeEach(() => {
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => { session.destroy() })

  it('ends the turn once: no second stream_end or result, and the real cost is reported separately', async () => {
    const h = harness(session, [{ stream: true, hang: true, cost: 0.42 }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId && count(events, 'stream_start') === 1)
    session._handleStreamStall(session._currentMessageId, true)
    assert.equal(count(events, 'result'), 1, 'the synthetic stall result')
    assert.equal(count(events, 'stream_end'), 1)
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    assert.equal(count(events, 'result'), 1, 'no second result for the same turn')
    assert.equal(count(events, 'stream_end'), 1, 'no second stream_end for the same turn')
    assert.equal(events.find((e) => e.name === 'result').interrupted, true)
    const late = events.filter((e) => e.name === 'late_turn_cost')
    assert.equal(late.length, 1, 'the billed spend is still reported, outside the turn end')
    assert.equal(late[0].cost, 0.42)
  })

  it('a new turn after the stall still gets its own result', async () => {
    const h = harness(session, [{ stream: true, hang: true }, { cost: 0.05 }])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    session._handleStreamStall(session._currentMessageId, true)
    const resultsAfterStall = count(events, 'result')
    await session.sendMessage('B')
    await until(() => !session._isBusy && count(events, 'result') === resultsAfterStall + 1)
    const real = events.filter((e) => e.name === 'result').at(-1)
    assert.equal(real.cost, 0.05)
    assert.notEqual(real.interrupted, true)
    h.gates[0].release()
    await aDone
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(count(events, 'result'), resultsAfterStall + 1, "A's late result adds no turn end beside B's")
  })

  it('a hard timeout emits no synthetic result, so the late result still ends the turn once', async () => {
    const h = harness(session, [{ stream: true, hang: true }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    session._handleHardTimeout(session._currentMessageId, true)
    assert.equal(count(events, 'result'), 0, 'a hard timeout emits no result of its own')
    h.gates[0].release()
    await done
    await until(() => count(events, 'result') === 1)
    assert.equal(count(events, 'result'), 1)
    assert.equal(count(events, 'late_turn_cost'), 0)
  })

  const lateBuffered = [textStart, textDelta, toolStart]

  it('drops buffered output from the stalled query: no frame, no open stream, no orphan tool, not busy', async () => {
    const h = harness(session, [{ hang: true, afterGate: lateBuffered }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    const before = events.length
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    const after = events.slice(before).map((e) => e.name)
    assert.deepEqual(after.filter((n) => n !== 'late_turn_cost'), [], 'nothing from the stalled query reaches a client')
    assert.equal(count(events, 'result'), 1)
    assert.equal(session._inFlightToolStarts.size, 0)
    assert.equal(session._isBusy, false)
  })

  it("drops the stalled query's buffered output while a newer turn runs, leaving that turn untouched", async () => {
    const h = harness(session, [{ hang: true, afterGate: lateBuffered }, { stream: true, hang: true, cost: 0.07 }])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    const aId = session._currentMessageId
    session._handleStreamStall(aId, false)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 1)
    const bId = session._currentMessageId
    const before = events.length
    h.gates[0].release()
    await aDone
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(events.slice(before).filter((e) => e.name !== 'late_turn_cost'), [], "no frame from A's query")
    assert.equal(session._isBusy, true, "B is still busy")
    assert.equal(session._currentMessageId, bId)
    assert.equal(session._inFlightToolStarts.size, 0)
    const resultsBefore = count(events, 'result')
    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy)
    assert.equal(count(events, 'result'), resultsBefore + 1, "B's own result")
    assert.equal(events.at(-1).messageId === aId, false)
  })

  it("keeps the marker for as long as the query lives: 17 later stalls do not evict the first turn's", async () => {
    const plans = Array.from({ length: 18 }, () => ({ stream: true, hang: true }))
    const h = harness(session, plans)
    const events = capture(session)
    const dones = []
    for (let i = 0; i < 17; i++) {
      dones.push(session.sendMessage(`T${i}`))
      await until(() => h.calls === i + 1 && session._currentMessageId)
      session._handleStreamStall(session._currentMessageId, true)
    }
    dones.push(session.sendMessage('C'))
    await until(() => h.calls === 18)
    const results = count(events, 'result')
    h.gates[0].release()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(count(events, 'result'), results, "the first turn's late result ends nothing during C")
    assert.equal(session._isBusy, true)
    for (const g of h.gates) g.release()
    await Promise.all(dones)
  })

  it('leaves no timer pending after a stall and a late result on an idle session', async () => {
    capture(session)
    const h = harness(session, [{ hang: true }])
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    assert.equal(session._resultTimeout, null)
    assert.equal(session._hardTimeout, null)
    assert.equal(session._streamStallTimeout, null)
  })
})
