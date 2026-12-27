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
// null: the folder needs a verification (held in `verifications`); a boolean: decided at once.
let decideNow = null
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => decideNow,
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
  decideNow = null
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

    it(`a claim ${how} before the older turn ends does not pass that turn's Stop flag to the queued turn after it`, async () => {
      const { session, h } = setup()
      await aliveAThenBVerifying(session, h)
      session._intentionalStop = true // A's Stop raced A's result
      if (how === 'refused') {
        const admit = session._admitPreparedSend.bind(session)
        let refusedOnce = false
        session._admitPreparedSend = (o) => { if (refusedOnce) return admit(o); refusedOnce = true; return false }
      } else {
        await session.interrupt() // a Stop during B's verification
      }
      session.sendMessage('C') // queues behind B
      assert.equal(session._outgoingQueue.length, 1, 'premise: C is queued')
      verifications[1](true) // B ends without a turn; C claims and verifies
      await until(() => verifications.length === 3)
      h.endA() // A ends while C holds the session
      await until(() => session._liveTurnIds.size === 0)
      const errors = []
      const stopped = []
      session.on('error', (e) => errors.push(e))
      session.on('stopped', (e) => stopped.push(e))
      session._callQuery = () => {
        h.calls++
        const gen = (async function* () { yield init; throw new Error('C provider connection failed') })()
        return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
      }
      verifications[2](true)
      await until(() => errors.length + stopped.length > 0)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(stopped.length, 0, "C's failure is not reported as a Stop")
      assert.ok(errors.some((e) => String(e?.message).includes('C provider connection failed')), "C's provider error is reported")
      session.destroy()
    })
  }

  it('a turn admitted after a later claim was refused still owns the session', async () => {
    const { session, h } = setup()
    await aliveAThenBVerifying(session, h) // B1 holds claim 2 and verifies
    // An older turn's teardown (a stall) lets busy go while B1 verifies, so a second send claims too.
    session._isBusy = false
    // B2's folder is decided at once (its trust record changed meanwhile), and B2 is refused.
    const admit = session._admitPreparedSend.bind(session)
    let refusedOnce = false
    session._admitPreparedSend = (o) => { if (refusedOnce) return admit(o); refusedOnce = true; return false }
    decideNow = true
    await session.sendMessage('B2')
    decideNow = null
    assert.equal(refusedOnce, true, 'premise: B2 claimed and was refused while B1 verifies')
    let endB1
    const gateB1 = new Promise((r) => { endB1 = r })
    session._callQuery = () => {
      h.calls++
      const gen = (async function* () { yield init; await gateB1 })()
      return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
    }
    verifications[1](true) // then B1 is admitted
    await until(() => h.calls === 2)
    assert.equal(session._isTurnSuperseded(session._turnSeq), false, 'the admitted turn is the live one')
    endB1()
    h.endA()
    session.destroy()
  })
})
