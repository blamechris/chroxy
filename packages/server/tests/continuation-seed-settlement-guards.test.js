import { it, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BaseSession, reportInputAdmission } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { outcomeRecorder, assertSeedInvariant, assertSeedOutcome } from './helpers/continuation-seed-assertions.js'

const dir = mkdtempSync(join(tmpdir(), 'seed-settlement-guards-'))
const managers = []
const tick = async () => { for (let i = 0; i < 6; i++) { await Promise.all(managers.map((m) => m._persistence.whenIdle())); await new Promise((r) => setImmediate(r)) } }
after(() => rmSync(dir, { recursive: true, force: true }))
afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.destroyAll()
    await mgr._persistence.whenIdle()
  }
})
class PreparingSession extends BaseSession {
  static get providerName() { return 'seed-guards-10093' }
  start() { this._processReady = true }
  _hasTurnInFlight() { return this.holdQueue || super._hasTurnInFlight() }
  destroy() {
    this._destroying = true
    this.removeAllListeners() 
  }
  interrupt() { this.clearOutgoingQueue() }
  async sendMessage(prompt, attachments, opts = {}) {
    this._takeDequeueDispatch()
    if (this.holdQueue) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions: opts })
      reportInputAdmission(opts, { status: 'queued', delivery: 'queued' })
      return
    }
    if (this.preparation) {
      await this.preparation.promise
      return 
    }
    this.recorder.write(prompt)
    reportInputAdmission(opts, { status: 'accepted', delivery: 'dispatch_started' })
  }
}
declareUnknownCustomization(PreparingSession)
registerProvider('seed-guards-10093', PreparingSession)
function manager(path = join(dir, `state-${Math.random()}.json`)) {
  const mgr = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath: path })
  managers.push(mgr)
  return mgr
}
function boot() {
  const mgr = manager()
  const sid = mgr.createSession({ cwd: dir, provider: 'seed-guards-10093' })
  const session = mgr._sessions.get(sid).session
  const recorder = outcomeRecorder(session)
  session.recorder = recorder
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content: 'Archived question, all of it' },
    { type: 'message', messageType: 'response', content: 'Archived answer, all of it' },
  ])
  mgr._continuationSeeds.set(sid, { seed, claimed: false, claimedAt: 0, token: null })
  const admissions = []
  return { mgr, sid, session, recorder, seedText: seed.text, admissions,
    async send(text) {
      const out = await sendWithContinuationSeed({ sessionManager: mgr, sessionId: sid, session, text,
        sendOptions: { clientMessageId: text, onInputAdmission(a) { admissions.push({ id: text, ...a }) } },
      })
      assert.equal(out.refused, undefined, 'input is not refused by a pending seed claim')
      return out.result
    },
  }
}
for (const end of ['Stop', 'destroy']) {
  it(`step 3 ${end} during flush preparation returns the unreported claim`, async () => {
    const h = boot()
    h.session.holdQueue = true
    await h.send('first')
    assertSeedInvariant(h)
    h.session.holdQueue = false
    h.session.preparation = Promise.withResolvers()
    h.session.dequeueNextOutgoing()
    await tick()
    assert.equal(h.recorder.pending, true, 'fake provider is still preparing')
    assert.equal(h.mgr.continuationSeedClaimPending(h.sid), true, 'preparation holds the flush claim')
    if (end === 'Stop') h.session.interrupt()
    else h.session.destroy()
    h.session.preparation.resolve()
    await tick()
    assert.equal(h.mgr._continuationSeeds.get(h.sid)?.claimed, false, 'unreported stopped preparation returns its claim')
    assert.deepEqual(h.admissions.map((a) => a.status), ['queued'], 'Stop does not manufacture a provider admission')
    h.session.preparation = null
    h.session._destroying = false
    await h.send('resend')
    await h.send('later')
    assertSeedOutcome(h, { seedText: h.seedText, acknowledgements: h.admissions.filter((a) => a.id === 'resend') })
  })
}
for (const throwsOnCancel of [false, true]) {
  it(`F4 throwing flush listener reports not admitted and drains (throws on cancel: ${throwsOnCancel})`, async (tc) => {
    const h = boot()
    h.session.holdQueue = true
    await h.send('first')
    await h.send('resend')
    assertSeedInvariant(h)
    h.session.holdQueue = false
    const events = []
    const lengths = []
    h.session.on('message_dequeued', (event) => {
      lengths.push(event.queueLength)
      events.push(`${event.clientMessageId}:${event.reason}`)
      if (event.clientMessageId === 'first' && (event.reason === 'flush' || throwsOnCancel)) throw new Error('flush listener failed')
    })
    // Capture just this deferred dispatch so reverting the guard fails the intended
    // doesNotThrow assertion, rather than crashing the test runner on nextTick.
    let dispatch
    const nextTick = tc.mock.method(process, 'nextTick', (fn) => { dispatch = fn })
    h.session.dequeueNextOutgoing()
    nextTick.mock.restore()
    assert.equal(typeof dispatch, 'function')
    await assert.doesNotReject(dispatch, 'flush listener throw must not escape the dispatch tick')
    await tick()
    assert.deepEqual(events, ['first:flush', 'first:cancelled', 'resend:flush'])
    assert.deepEqual(lengths, [1, 1, 0], 'the item being dispatched is never counted as waiting')
    assert.deepEqual(h.admissions.filter((a) => a.id === 'first').map((a) => a.status), ['queued', 'rejected'])
    assert.equal(h.admissions.find((a) => a.status === 'rejected').reason, 'not_admitted')
    assert.equal(h.session.hasDequeueInFlight, false, 'dequeue window is closed')
    await h.send('later')
    assertSeedOutcome(h, { seedText: h.seedText })
  })

}

it('F4 a flush listener that presses Stop and then throws still returns the claim', async () => {
  const h = boot()
  h.session.holdQueue = true
  await h.send('first')
  h.session.holdQueue = false
  h.session.once('message_dequeued', () => {
    h.session.interrupt()
    throw new Error('flush listener failed')
  })
  h.session.dequeueNextOutgoing()
  await tick()
  assert.equal(h.mgr._continuationSeeds.get(h.sid)?.claimed, false, 'the claim is returned although Stop left nothing to report')
  assert.equal(h.session.hasDequeueInFlight, false, 'dequeue window is closed')
  await h.send('resend')
  await h.send('later')
  assertSeedOutcome(h, { seedText: h.seedText })
})

it('F4 a listener that throws on a refusal gets one dequeue, and the sender gets the real reason', async () => {
  const h = boot()
  // A failed claim write refuses this item at its flush. Busy claims wait.
  h.session.holdQueue = true
  await h.send('first')
  h.session.holdQueue = false
  const claim = h.mgr.claimContinuationSeed
  h.mgr.claimContinuationSeed = () => ({ unpersisted: true })
  const events = []
  h.session.on('message_dequeued', (event) => {
    events.push(`${event.clientMessageId}:${event.reason}:${event.queueLength}`)
    throw new Error('refusal listener failed')
  })
  h.session.dequeueNextOutgoing()
  await tick()
  assert.deepEqual(events, ['first:cancelled:0'], 'one cancellation, with nothing left waiting')
  assert.deepEqual(h.admissions.map((a) => a.reason ?? a.status), ['queued', 'continuation_seed_unpersisted'], 'the real refusal, once')
  assert.equal(h.session.hasDequeueInFlight, false, 'dequeue window is closed')
  h.session.removeAllListeners('message_dequeued')
  h.mgr.claimContinuationSeed = claim
  await h.send('resend')
  assertSeedOutcome(h, { seedText: h.seedText })
})

for (const path of ['release', 'claim back-out']) {
  for (const failure of ['write failed', 'durability unconfirmed']) {
    it(`F3 ${path}: ${failure} schedules its own retry and restores the owed seed`, async (tc) => {
      tc.mock.timers.enable({ apis: ['setTimeout'] })
      const h = boot()
      const p = h.mgr._persistence
      p.cancelPersist()
      assert.equal(p._trailingFn, null, 'no other persistence activity can arrange a retry')
      const serialize = p.serializeState.bind(p)
      let claim
      if (path === 'release') claim = await h.mgr.claimContinuationSeed(h.sid)
      let calls = 0
      p.serializeState = (state, opts) => {
        calls++
        if (path === 'claim back-out' && calls === 1) {
          const result = serialize(state, opts)
          Object.defineProperty(result, 'done', { value: result.done.then((ack) => ({ ...ack, durabilityUnconfirmed: 'directory fsync failed on claim' })), configurable: true })
          return result
        }
        if (calls === (path === 'release' ? 1 : 2)) {
          if (failure === 'write failed') throw new Error('ENOSPC test failure')
          const result = serialize(state, opts)
          Object.defineProperty(result, 'done', { value: result.done.then((ack) => ({ ...ack, durabilityUnconfirmed: 'directory fsync failed on release' })), configurable: true })
          return result
        }
        return serialize(state, opts)
      }
      if (path === 'release') await h.mgr.settleContinuationSeed(h.sid, claim.token, false)
      else assert.deepEqual(await h.mgr.claimContinuationSeed(h.sid), { unpersisted: true })
      assert.equal(h.mgr._continuationSeeds.get(h.sid)?.claimed, false)
      const retryScheduled = !!p._persistTimer
      tc.mock.timers.tick(2000)
      await p.whenIdle()
      const restored = manager(h.mgr._stateFilePath)
      const sid = restored.restoreState()
      assert.ok(sid, 'session restored from disk')
      assert.equal(restored._continuationSeeds.get(sid)?.claimed, false, `${path} retry restores the seed still owed`)
      assert.ok(retryScheduled, `${path} schedules a retry after an unconfirmed write`)
      assertSeedInvariant(h)
      await h.send('resend')
      await h.send('later')
      assertSeedOutcome(h, { seedText: h.seedText })
    })
  }
}
