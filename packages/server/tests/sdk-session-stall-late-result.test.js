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
      yield providerResult(plan.cost ?? 0.01)
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
  }
  return h
}

function capture(session) {
  const events = []
  for (const name of ['stream_start', 'stream_end', 'result', 'error', 'agent_idle', 'late_turn_cost']) {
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
})
