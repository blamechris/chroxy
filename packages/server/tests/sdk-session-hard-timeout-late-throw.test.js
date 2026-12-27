import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'
import { deleteStoredCredential, setStoredCredential } from '../src/credential-store.js'
import { withEnv } from './test-helpers.js'

/**
 * #10083 — the throw-path counterpart of #10075. A turn A that hard-timed out
 * already ended its stream for the client; when its still-live query later
 * throws, the catch path must not emit another `stream_end` (or a turn-ending
 * `error`) while a newer turn B is streaming: the client would end B's stream.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-hard-timeout-throw-test-'))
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

/** Each query yields init and a delta, waits on its gate, then throws (A) or yields its result (B). */
function harness(session, outcomes) {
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
      const outcome = outcomes[index]
      if (outcome.throws) throw new Error(outcome.throws)
      yield outcome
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

describe("a hard-timed-out turn's late throw (#10083)", () => {
  let session
  beforeEach(() => {
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => { session.destroy() })

  async function hardTimeOutA(h, events) {
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    const aId = session._currentMessageId
    session._handleHardTimeout(aId, true)
    assert.equal(session._isBusy, false, 'precondition: the hard timeout cleared busy')
    return { aId, aDone }
  }

  it("with a successor streaming: A's throw emits no stream_end or error and does not end B", async () => {
    const h = harness(session, [{ throws: 'query blew up' }, completed(0.05)])
    const events = capture(session)
    const { aDone } = await hardTimeOutA(h, events)
    const streamEndsAfterTimeout = count(events, 'stream_end')
    const errorsAfterTimeout = count(events, 'error')

    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
    const bId = session._currentMessageId

    h.gates[0].release() // A's query throws while B streams
    await aDone
    await tick()
    assert.equal(count(events, 'stream_end'), streamEndsAfterTimeout, "A's throw does not end B's stream")
    assert.equal(count(events, 'error'), errorsAfterTimeout, "A's throw surfaces no error into B's turn")
    assert.equal(session._isBusy, true, 'B is still running')
    assert.equal(session._currentMessageId, bId)

    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy)
    assert.equal(count(events, 'stream_end'), streamEndsAfterTimeout + 1, "B's own stream_end")
    assert.equal(count(events, 'result'), 1)
  })

  // The second stream_end/error after a hard timeout (which already emitted
  // both) is existing behaviour, pinned here deliberately: with no successor
  // the throw is still the turn's own terminal path.
  it("with no successor: A's throw is still its terminal path (stream_end and error)", async () => {
    const h = harness(session, [{ throws: 'query blew up' }])
    const events = capture(session)
    const { aDone } = await hardTimeOutA(h, events)
    const streamEndsAfterTimeout = count(events, 'stream_end')
    const errorsAfterTimeout = count(events, 'error')

    h.gates[0].release()
    await aDone
    await tick()
    assert.equal(count(events, 'stream_end'), streamEndsAfterTimeout + 1)
    assert.equal(count(events, 'error'), errorsAfterTimeout + 1)
  })

  it("a superseded generic throw never reaches container classification or emits an error", async () => {
    const h = harness(session, [{ throws: 'query blew up' }, completed(0.05)])
    const events = capture(session)
    let classified = 0
    session._classifyContainerFailure = async () => { classified++; return null }
    const { aDone } = await hardTimeOutA(h, events)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
    const errorsBefore = count(events, 'error')
    h.gates[0].release()
    await aDone
    await tick()
    assert.equal(classified, 0, 'the outer gate skips classification for a superseded turn')
    assert.equal(count(events, 'error'), errorsBefore)
    h.gates[1].release()
    await bDone
  })

  it("an API-key route refusal that lands after the hard timeout still rejects A's admission, silently for clients", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdk-throw-key-'))
    try {
      await withEnv({ CHROXY_CONFIG_DIR: join(dir, 'chroxy') }, async () => {
        setStoredCredential('ANTHROPIC_API_KEY', ['sk', 'ant', 'api03', 'x'.repeat(10)].join('-'))
        try {
          session._connectionAuthRoute = 'api'
          const events = capture(session)
          let releaseA
          const aCheck = new Promise((r) => { releaseA = r })
          let calls = 0
          let releaseB
          const bGate = new Promise((r) => { releaseB = r })
          session._callQuery = () => {
            const index = calls++
            const gen = (async function* () {
              yield init
              yield delta
              await bGate
              yield completed(0.05)
            })()
            return {
              [Symbol.asyncIterator]() { return gen },
              interrupt: async () => {}, close: () => {}, stopTask: async () => {},
              // A's credential check is held; B's passes.
              accountInfo: () => (index === 0
                ? aCheck.then(() => ({ apiKeySource: 'none', apiProvider: 'firstParty' }))
                : Promise.resolve({ apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' })),
            }
          }
          const aAdmissions = []
          const bAdmissions = []
          const aDone = session.sendMessage('A', undefined, { onInputAdmission: (a) => aAdmissions.push(a) })
          await until(() => calls === 1)
          session._handleHardTimeout(session._currentMessageId, false)
          assert.equal(session._isBusy, false)
          const bDone = session.sendMessage('B', undefined, { onInputAdmission: (a) => bAdmissions.push(a) })
          await until(() => calls === 2 && count(events, 'stream_start') === 1)
          const errorsBefore = count(events, 'error')
          const endsBefore = count(events, 'stream_end')

          releaseA() // A's check fails after the timeout and B's admission
          await aDone
          await tick()
          const rejected = aAdmissions.filter((a) => a.status === 'rejected')
          assert.equal(rejected.length, 1, "A's admission is rejected exactly once")
          assert.equal(rejected[0].reason, 'API_ROUTE_MISMATCH')
          assert.equal(count(events, 'error'), errorsBefore, 'no client error from A')
          assert.equal(count(events, 'stream_end'), endsBefore, 'no stream_end from A')
          assert.equal(session._isBusy, true, 'B is unaffected')
          assert.equal(bAdmissions.filter((a) => a.status === 'rejected').length, 0)

          releaseB()
          await bDone
          await until(() => !session._isBusy)
          assert.equal(count(events, 'result'), 1)
        } finally {
          deleteStoredCredential('ANTHROPIC_API_KEY')
        }
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
