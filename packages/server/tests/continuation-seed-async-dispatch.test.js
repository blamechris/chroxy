import { after, afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BaseSession, reportInputAdmission } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'
import { TurnDriver } from '../src/orchestration/turn-driver.js'
import { wakeSession } from '../src/session-wake.js'

const root = mkdtempSync(join(tmpdir(), 'chroxy-seed-async-'))
const fixtures = []
after(() => rmSync(root, { recursive: true, force: true }))
afterEach(async () => {
  for (const h of fixtures.splice(0)) {
    h.release?.()
    h.driver?.dispose()
    await h.manager.destroyAll()
    await h.manager._persistence.whenIdle()
  }
})

class DispatchSession extends BaseSession {
  static get capabilities() { return { daemonTurnInput: true } }
  constructor() {
    super({ cwd: root })
    this._processReady = true
    this.writes = []
    this.on('error', () => {})
  }
  sendMessage(prompt, attachments, options = {}) {
    const own = this._takeDequeueDispatch()
    if (this._isBusy || this._mustWaitForDequeue(own)) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions: options })
      reportInputAdmission(options, { status: 'queued', delivery: 'queued' })
      return
    }
    this.writes.push(prompt)
    this._isBusy = true
    reportInputAdmission(options, { status: 'accepted', delivery: 'dispatch_started' })
  }
  interrupt() { this.clearOutgoingQueue() }
  destroy() {
    this._destroying = true
    this.clearOutgoingQueue({ emit: false, includeDeferred: true })
  }
}

async function fixture() {
  const manager = new SessionManager({ skipPreflight: true, stateFilePath: join(root, `${fixtures.length}-${Math.random()}.json`) })
  const session = new DispatchSession()
  manager._sessions.set('s1', { session, name: 'S', cwd: root })
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content: 'Archived question' },
    { type: 'message', messageType: 'response', content: 'Archived answer' },
  ])
  manager._continuationSeeds.set('s1', { seed, claimed: false, claimedAt: 0, token: null })
  const h = { manager, session, seed, admissions: [], dequeues: [] }
  fixtures.push(h)
  session.on('message_dequeued', (event) => h.dequeues.push(event))
  h.send = (text, extra = {}) => sendWithContinuationSeed({
    sessionManager: manager, sessionId: 's1', session, text,
    sendOptions: { clientMessageId: text, onInputAdmission: (event) => h.admissions.push(event), ...extra },
  })
  h.holdClaim = () => {
    const started = Promise.withResolvers()
    const barrier = Promise.withResolvers()
    const writer = manager._persistence._writer
    let held = false
    manager._persistence._writer = (request) => {
      if (!request.durable || held) return writer(request)
      held = true
      started.resolve()
      return barrier.promise.then(() => h.claimAck ?? writer(request))
    }
    h.release = barrier.resolve
    return started.promise
  }
  h.idle = async () => {
    await manager._persistence.whenIdle()
    await new Promise((resolve) => setImmediate(resolve))
    await manager._persistence.whenIdle()
  }
  return h
}

for (const ending of ['Stop', 'destroy']) {
  it(`direct ${ending} during seed acknowledgement sends nothing and returns the claim`, { timeout: 5000 }, async () => {
    const h = await fixture()
    const started = h.holdClaim()
    const sent = h.send('first')
    await started
    assert.equal(h.session.hasDequeueInFlight, true, 'dispatch is reserved before provider entry')
    if (ending === 'Stop') h.session.interrupt()
    else h.session.destroy()
    h.release()
    const result = await sent
    assert.equal(result.refused?.delivery, 'not_dispatched')
    assert.deepEqual(h.session.writes, [])
    assert.equal(h.manager._continuationSeeds.get('s1').claimed, false)
    assert.equal(h.session.hasDequeueInFlight, false)
  })
}

it('a wake during a held direct claim waits behind the first dispatch', { timeout: 5000 }, async () => {
  const h = await fixture()
  const started = h.holdClaim()
  const first = h.send('first')
  await started
  const second = wakeSession(h.session, 'second', { turnInput: true, seedSource: { sessionManager: h.manager, sessionId: 's1' } })
  assert.deepEqual(h.session.writes, [])
  h.release()
  await first
  assert.equal(await second, 'queued')
  assert.equal(h.session.writes.length, 1)
  assert.ok(h.session.writes[0].endsWith('User request:\nfirst'))
  h.session._isBusy = false
  h.session.dequeueNextOutgoing()
  await h.idle()
  assert.equal(h.session.writes[1], 'second')
})

it('a second direct input waits for preparation then enters normal provider queueing', { timeout: 5000 }, async () => {
  const h = await fixture()
  const started = h.holdClaim()
  const first = h.send('first')
  await started
  const second = h.send('second')
  assert.deepEqual(h.session.writes, [])
  h.release()
  await first
  assert.equal((await second).refused, undefined)
  assert.equal(h.session.writes.length, 1)
  assert.ok(h.session.writes[0].endsWith('User request:\nfirst'))
  assert.equal(h.session._outgoingQueue[0].prompt, 'second')
  h.session._isBusy = false
  h.session.dequeueNextOutgoing()
  await h.idle()
  assert.equal(h.session.writes[1], 'second')
})

it('a consumption acknowledgement does not delay normal admission of the next input', { timeout: 5000 }, async () => {
  const h = await fixture()
  const started = Promise.withResolvers()
  const barrier = Promise.withResolvers()
  const writer = h.manager._persistence._writer
  let durableWrites = 0
  h.manager._persistence._writer = request => {
    const ack = writer(request)
    if (!request.durable || ++durableWrites !== 2) return ack
    started.resolve()
    return barrier.promise.then(() => ack)
  }
  h.release = barrier.resolve
  const first = h.send('first')
  await started.promise
  let second
  try {
    second = h.send('second')
    assert.equal(h.session._outgoingQueue[0]?.prompt, 'second')
    assert.equal(h.session.writes.length, 1)
  } finally { barrier.resolve() }
  await first
  assert.equal((await second).refused, undefined)
})

for (const ending of ['Stop', 'destroy', 'admission revoked', 'claim replaced', 'unconfirmed', 'failed']) {
  it(`queued ${ending} during seed attachment settles once without dispatch`, { timeout: 5000 }, async () => {
    const h = await fixture()
    h.session._isBusy = true
    let admitted = true
    await h.send('first', { admitAtFlush: () => admitted })
    h.session._isBusy = false
    const started = h.holdClaim()
    h.session.dequeueNextOutgoing()
    await started
    assert.equal(h.session._deferredDequeues.size, 1, 'shifted entry remains owned by cancellation')
    if (ending === 'Stop') h.session.interrupt()
    else if (ending === 'destroy') h.session.destroy()
    else if (ending === 'admission revoked') admitted = false
    else if (ending === 'claim replaced') h.manager._continuationSeeds.get('s1').token = 'replacement'
    else h.claimAck = ending === 'unconfirmed'
      ? { result: 'published', durabilityUnconfirmed: 'unconfirmed test write' }
      : { result: 'failed', error: new Error('test write failed') }
    h.release()
    await h.idle()
    assert.deepEqual(h.session.writes, [])
    assert.equal(h.session.hasDequeueInFlight, false)
    const terminal = h.dequeues.filter((e) => e.clientMessageId === 'first')
    assert.equal(terminal.length, ending === 'destroy' ? 0 : 1, 'one settlement per queue item')
    if (terminal.length) assert.equal(terminal[0].reason, ending === 'Stop' ? 'interrupted' : 'cancelled')
  })
}

it('TurnDriver timeout while the seed write is held cannot dispatch after acknowledgement', { timeout: 5000 }, async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await fixture()
  h.driver = new TurnDriver({ sessionManager: h.manager })
  const started = h.holdClaim()
  const outcome = h.driver.driveTurn('s1', 'timed out', { timeoutMs: 10 }).then(() => null, (error) => error)
  await started
  tc.mock.timers.tick(10)
  assert.equal((await outcome).code, 'TURN_TIMEOUT')
  h.release()
  await h.idle()
  assert.deepEqual(h.session.writes, [])
  assert.equal(h.manager._continuationSeeds.get('s1').claimed, false)
})
