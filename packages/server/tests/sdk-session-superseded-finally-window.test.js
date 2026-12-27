import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * #10069 -- a claude-sdk turn B claims the session (busy) and then awaits the
 * trusted-folder verification. If the previous turn A's loop ends inside that
 * window, A's cleanup must treat itself as superseded: it must not start a queued
 * follow-up C beside B, and must not clear B's intentional-stop flag.
 *
 * The verification is held open by replacing the one module that decides it.
 */

const realSources = await import('../src/claude-setting-sources.js')
let verifications = []
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => null,
    projectSettingsAllowedAsync: () => new Promise((resolve) => { verifications.push(resolve) }),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')

const tmp = mkdtempSync(join(tmpdir(), 'sdk-superseded-window-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }
const result = { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0.01, usage: {} }

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Query 0 yields its result, then lingers until `endA()`; later queries just answer. */
function setup() {
  verifications = []
  const session = new SdkSession({ cwd: '/tmp', stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
  session._fetchSupportedModels = () => {}
  const h = { calls: 0, started: [] }
  let endA
  const gateA = new Promise((r) => { endA = r })
  h.endA = endA
  session._callQuery = () => {
    const index = h.calls++
    h.started.push(index)
    const gen = (async function* () {
      yield init
      yield result
      if (index === 0) await gateA
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
  }
  return { session, h }
}

/** Turn A answered (not busy) but its loop is still alive; B is in the folder verification. */
async function aliveAThenBVerifying(session, h) {
  const a = session.sendMessage('A')
  await until(() => verifications.length === 1)
  verifications[0](true)
  await until(() => h.calls === 1 && !session._isBusy)
  // B arrives behind A's lingering query; the drain bound abandons the wait, so B
  // starts (and claims the session) while A's loop is still alive.
  SdkSession.DRAIN_WAIT_MS = 10
  SdkSession.DRAIN_FORCE_GRACE_MS = 10
  const b = session.sendMessage('B')
  await until(() => verifications.length === 2)
  assert.ok(session._isBusy, 'premise: B has claimed the session')
  return { a, b }
}

const drainDefaults = { wait: SdkSession.DRAIN_WAIT_MS, grace: SdkSession.DRAIN_FORCE_GRACE_MS }
afterEach(() => {
  SdkSession.DRAIN_WAIT_MS = drainDefaults.wait
  SdkSession.DRAIN_FORCE_GRACE_MS = drainDefaults.grace
})

describe('a superseded turn ending while the next turn checks its folder (#10069)', () => {
  it("does not start a queued follow-up beside the pending turn, and keeps its stop flag", async () => {
    const { session, h } = setup()
    await aliveAThenBVerifying(session, h)
    session.sendMessage('C') // queues behind B
    assert.equal(session._outgoingQueue.length, 1, 'premise: C is queued')
    const flushed = []
    session.on('message_dequeued', (d) => { if (d.reason === 'flush') flushed.push(d) })
    session._intentionalStop = true // B's Stop
    h.endA()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(h.calls, 1, 'no query started while B verifies')
    assert.equal(flushed.length, 0, "A's cleanup flushed nothing while B is pending")
    assert.equal(verifications.length, 2, 'C did not start its own verification')
    assert.equal(session._outgoingQueue.length, 1, 'C is still queued')
    assert.equal(session._intentionalStop, true, "B's stop flag survives A's cleanup")
    session.destroy()
  })

  it("does not strand a queued follow-up when the pending turn's folder check is refused", async () => {
    const { session, h } = setup()
    await aliveAThenBVerifying(session, h)
    session.sendMessage('C')
    h.endA()
    await new Promise((r) => setTimeout(r, 20))
    const admit = session._admitPreparedSend.bind(session)
    let refused = false
    session._admitPreparedSend = (o) => { if (refused) return admit(o); refused = true; return false } // B is refused after the verification
    verifications[1](true)
    await until(() => verifications.length === 3) // C starts its own verification
    assert.equal(session._outgoingQueue.length, 0, 'C left the queue once B was refused')
    assert.equal(session._isBusy, true, 'C is now running')
    session.destroy()
  })

  for (const how of ['refused', 'stopped']) {
    it(`a claim ${how} before the older turn ends hands cleanup back to it, so its Stop flag does not leak`, async () => {
      const { session, h } = setup()
      await aliveAThenBVerifying(session, h)
      session._intentionalStop = true // A's Stop raced A's result
      if (how === 'refused') session._admitPreparedSend = () => false
      else session._pendingDecision = null // what interrupt() does to a Stop during the verification
      verifications[1](true)
      await until(() => !session._isBusy)
      h.endA()
      await until(() => session._liveTurnIds.size === 0)
      assert.equal(session._intentionalStop, false, "A's own cleanup cleared its Stop flag")
      session.destroy()
    })

    it(`a claim ${how} after the older turn ended clears the stale Stop flag itself`, async () => {
      const { session, h } = setup()
      await aliveAThenBVerifying(session, h)
      session._intentionalStop = true
      h.endA()
      await until(() => session._liveTurnIds.size === 0)
      assert.equal(session._intentionalStop, true, 'premise: A left the flag to the pending turn')
      if (how === 'refused') session._admitPreparedSend = () => false
      else session._pendingDecision = null
      verifications[1](true)
      await until(() => !session._isBusy)
      assert.equal(session._intentionalStop, false, 'no turn is left to own the flag, so it is cleared')
      session.destroy()
    })
  }
})
