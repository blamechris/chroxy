import { it, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAppServerSession, TURN_START_ADMISSION_DEADLINE_MS } from '../src/codex-app-server-session.js'
import { SessionManager } from '../src/session-manager.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { nsCtx } from './test-helpers.js'
import { outcomeRecorder, assertSeedInvariant, assertSeedOutcome } from './helpers/continuation-seed-assertions.js'

const root = mkdtempSync(join(tmpdir(), 'seed-codex-lifecycle-'))
const harnesses = []
const tick = async () => { for (let i = 0; i < 6; i++) { await Promise.all(harnesses.map((h) => h.mgr._persistence.whenIdle())); await new Promise((r) => setImmediate(r)) } }
after(() => rmSync(root, { recursive: true, force: true }))
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.session.destroy()
    for (const rpc of h.rpcs) rpc.resolve({ turn: { id: 'cleanup' } })
    await tick()
    h.mgr._persistence.cancelPersist()
  }
})
function boot() {
  const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(root, `state-${harnesses.length}.json`) })
  const session = new CodexAppServerSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
  session.on('error', () => {})
  const recorder = outcomeRecorder(session)
  const rpcs = []
  const client = { kill() {}, request(method, params) {
    if (method !== 'turn/start') return Promise.resolve({})
    recorder.write(params.input.map((i) => i.text ?? '').join(''))
    const rpc = Promise.withResolvers()
    rpcs.push(rpc)
    return rpc.promise
  } }
  session._client = client
  session._processReady = true
  session._threadId = 'thread-10093'
  session._buildCombinedSkillsPrefix = () => 'Runtime skills'
  mgr._sessions.set('s1', { session, name: 'S', cwd: root })
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content: 'The entire archived question' },
    { type: 'message', messageType: 'response', content: 'The entire archived answer' },
  ])
  mgr._continuationSeeds.set('s1', { seed, claimed: false, claimedAt: 0, token: null })
  const admissions = []
  const h = { mgr, session, recorder, rpcs, admissions, client, seedText: seed.text,
    async send(text, id = text, callback) {
      const out = await sendWithContinuationSeed({ sessionManager: mgr, sessionId: 's1', session, text,
        sendOptions: { clientMessageId: id, onInputAdmission(a) {
          admissions.push({ id, ...a })
          callback?.(a) 
        } },
      })
      assert.equal(out.refused, undefined, 'next input is not refused by a seed claim')
      return out.result
    },
  }
  harnesses.push(h)
  return h
}
async function queuedFirst(h) {
  h.session._isBusy = true
  await h.send('first')
  assertSeedInvariant(h)
  h.session._isBusy = false
  h.session.dequeueNextOutgoing()
  await tick()
  assert.equal(h.rpcs.length, 1, 'flush dispatched')
  assert.equal(h.mgr.continuationSeedClaimPending('s1'), true, 'flush holds claim until admission')
  return h.session._activeTurn
}
async function nextPlain(h, kind = 'uncertain') {
  if (h.session._destroying) {
    // A replacement transport on the same test object, with the manager's seed state intact.
    h.session._destroying = false
    h.session._client = h.client
    h.session._processReady = true
    h.session.on('error', () => {})
  }
  if (h.session._activeTurn) h.session._finishTurn({ status: 'completed' })
  const p = h.send('next')
  await tick()
  h.rpcs.at(-1).resolve({ turn: { id: 'next-turn' } })
  await p
  assertSeedOutcome(h, { kind, seedText: h.seedText, acknowledgements: h.admissions.filter((a) => a.id === 'next') })
  assert.ok(!h.recorder.writes.at(-1).text.includes(h.seedText), 'next input is plain')
}

for (const ending of ['Stop alone', 'Stop then terminal error', 'destroy', 'deadline', 'notification failure']) {
  it(`F1 ${ending} settles the flush immediately and the next input is plain`, async (tc) => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot()
    await queuedFirst(h)
    if (ending.startsWith('Stop')) {
      const stop = h.session.interrupt()
      assert.equal(h.mgr.continuationSeedClaimPending('s1'), false, 'Stop settles before any await or terminal error')
      await stop
      if (ending === 'Stop then terminal error') {
        h.session._onNotification({ method: 'error', params: { threadId: h.session._threadId,
          turnId: 'stopped-first', willRetry: false, error: { message: 'terminal error' } } })
      } else {
        // #10361: the local turn ended, but the unknown native identity holds
        // the next dispatch for one bounded admission window after Stop.
        tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
      }
    } else if (ending === 'destroy') await h.session.destroy()
    else if (ending === 'notification failure') h.session._failTurn('terminal error')
    else {
      tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS - 1)
      assert.equal(h.mgr.continuationSeedClaimPending('s1'), true, 'deadline has not passed')
      tc.mock.timers.tick(1)
      assert.ok(h.session._activeTurn, 'deadline only settles admission')
    }
    assert.equal(h.mgr.continuationSeedClaimPending('s1'), false, 'end or deadline settles admission immediately')
    assert.deepEqual(h.admissions.filter((a) => a.id === 'first').map((a) => a.status), ['queued', 'uncertain'])
    assert.equal(h.session._skillsPrepended, false, 'uncertainty does not consume the skills prefix')
    await nextPlain(h)
  })
}

it('F1 explicit refusal before settlement returns the seed to the admitted resend', async () => {
  const h = boot()
  await queuedFirst(h)
  h.rpcs[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
  await tick()
  assert.equal(h.session._isBusy, false)
  assert.equal(h.mgr._continuationSeeds.get('s1')?.claimed, false)
  const p = h.send('resend')
  await tick()
  h.rpcs[1].resolve({ turn: { id: 'resend-turn' } })
  await p
  h.session._finishTurn({ status: 'completed' })
  await nextPlain(h, 'definite')
})

for (const late of ['refusal', 'transport error']) {
  it(`F1 deadline then late ${late} fails the old turn and drains the queued plain input`, async (tc) => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot()
    await queuedFirst(h)
    tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
    await h.send('next')
    assertSeedInvariant(h)
    h.rpcs[0].reject(Object.assign(new Error(late), late === 'refusal' ? { jsonRpcCode: -32600 } : {}))
    await tick()
    assert.equal(h.rpcs.length, 2, 'late failure clears busy and drains the queue')
    h.rpcs[1].resolve({ turn: { id: 'next-turn' } })
    await tick()
    assert.deepEqual(h.admissions.filter((a) => a.id === 'first').map((a) => a.status), ['queued', 'uncertain'], 'late failure never changes admission')
    assertSeedOutcome(h, { kind: 'uncertain', seedText: h.seedText })
  })
}

it('F1 deadline then late success records the old turn id without a second admission', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] })
  const h = boot()
  const old = await queuedFirst(h)
  tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
  h.rpcs[0].resolve({ turn: { id: 'late-id' } })
  await tick()
  assert.equal(old.turnId, 'late-id')
  assert.deepEqual(h.admissions.map((a) => a.status), ['queued', 'uncertain'])
  assert.equal(h.session._skillsPrepended, false)
  await nextPlain(h)
})

it('F1 notification failure before refusal consumes the seed (documented trade-off)', async () => {
  const h = boot()
  await queuedFirst(h)
  h.session._failTurn('notification failure')
  h.rpcs[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
  await tick()
  assert.deepEqual(h.admissions.map((a) => a.status), ['queued', 'uncertain'], 'notification failure consumes before late refusal')
  await nextPlain(h)
})

for (const late of ['success', 'refusal']) {
  it(`F1 completion before reply admits once and a late ${late} leaves the newer turn intact`, async () => {
    const h = boot()
    const old = await queuedFirst(h)
    h.session._finishTurn({ status: 'completed' })
    assert.deepEqual(h.admissions.map((a) => a.status), ['queued', 'accepted'], 'completion proves admission before reply')
    const p = h.send('next')
    await tick()
    const newer = h.session._activeTurn
    if (late === 'success') h.rpcs[0].resolve({ turn: { id: 'old-id' } })
    else h.rpcs[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
    await tick()
    assert.equal(h.session._activeTurn, newer, 'late reply cannot fail the newer turn')
    if (late === 'success') assert.equal(old.turnId, 'old-id')
    h.rpcs[1].resolve({ turn: { id: 'new-id' } })
    await p
    assertSeedOutcome(h, { seedText: h.seedText })
  })
}

it('F1 clears the deadline timer on a normal reply', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] })
  const h = boot()
  const turn = await queuedFirst(h)
  h.rpcs[0].resolve({ turn: { id: 'normal-id' } })
  await tick()
  let timerCalls = 0
  const settle = turn.settleAdmission
  turn.settleAdmission = (...args) => {
    timerCalls++
    settle(...args) 
  }
  tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
  assert.equal(timerCalls, 0, 'normal reply clears the admission deadline timer')
  await nextPlain(h, 'definite')
})

for (const ending of ['failure', 'completion', 'Stop', 'destroy', 'reply', 'deadline', 'refusal']) {
  it(`F1 throwing admission callback cannot break ${ending}`, async (tc) => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot()
    const p = h.send('first', 'first', () => { throw new Error('caller callback') })
    await tick()
    const old = h.session._activeTurn
    if (ending === 'failure') assert.doesNotThrow(() => h.session._failTurn('failed'))
    if (ending === 'completion') assert.doesNotThrow(() => h.session._finishTurn({ status: 'completed' }))
    if (ending === 'Stop') await assert.doesNotReject(h.session.interrupt())
    if (ending === 'destroy') await assert.doesNotReject(h.session.destroy())
    if (ending === 'deadline') assert.doesNotThrow(() => tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS))
    if (ending === 'refusal') h.rpcs[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32600 }))
    else h.rpcs[0].resolve({ turn: { id: 'first-id' } })
    await assert.doesNotReject(p)
    if (ending === 'reply') assert.equal(h.session._activeTurn, old, 'callback throw after a real reply does not fail the turn')
    if (['failure', 'completion', 'destroy', 'refusal'].includes(ending)) assert.equal(h.session._activeTurn, null, 'teardown still completes')
    assert.equal(h.admissions.length, 1, 'admission reported once despite throwing callback')
    assert.equal(h.mgr.continuationSeedClaimPending('s1'), false)
    assertSeedInvariant(h)
  })
}

for (const event of ['stopped', 'error', 'result']) {
  it(`F1 settles before a re-entrant ${event} listener sends input`, async () => {
    const h = boot()
    await queuedFirst(h)
    let observed = false
    h.session.once(event, () => {
      assert.equal(h.mgr.continuationSeedClaimPending('s1'), false, 'terminal listener observes settled admission')
      observed = true
      h.send('next')
    })
    if (event === 'stopped') h.session.markIntentionalStop()
    if (event === 'result') h.session._finishTurn({ status: 'completed' })
    else h.session._failTurn('failed')
    await tick()
    assert.equal(observed, true)
    assert.equal(h.rpcs.length, 2, 're-entrant input drains')
    h.rpcs[1].resolve({ turn: { id: 'next-id' } })
    await tick()
    assertSeedOutcome(h, { kind: event === 'result' ? 'definite' : 'uncertain', seedText: h.seedText })
  })
}

it('F1 native turns have no admission hook and end normally', async () => {
  const h = boot()
  h.session._openTurn('native')
  assert.equal(h.session._activeTurn.settleAdmission, undefined)
  await h.session.interrupt()
  h.session._finishTurn({ status: 'completed' })
  assert.equal(h.mgr._continuationSeeds.get('s1')?.claimed, false)
  assertSeedInvariant(h)
})

for (const ending of ['deadline, then success and completion', 'Stop before the reply', 'reply lost in transport', 'refusal']) {
  it(`an input that may have run stays in history and reaches other devices (${ending})`, async (tc) => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot()
    const acks = []
    const peers = []
    const noop = () => {}
    const ctx = nsCtx({
      sessionManager: h.mgr, send: (_ws, m) => acks.push(m), broadcast: (m) => peers.push(m), broadcastToSession: (_sid, m) => peers.push(m),
      updatePrimary: noop, getPrimary: noop, checkpointManager: { createCheckpoint: async () => {} },
      permissionSessionMap: new Map(), questionSessionMap: new Map(), pendingPermissions: new Map(), clients: new Map(),
    })
    const client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
    await handleSessionMessage({}, client, { type: 'input', data: 'my question', clientMessageId: 'u1' }, ctx)
    await tick()
    assert.equal(h.rpcs.length, 1, 'the input was dispatched')
    if (ending.startsWith('deadline')) {
      tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
      h.rpcs[0].resolve({ turn: { id: 'late-id' } })
      await tick()
      h.session._finishTurn({ status: 'completed' })
    } else if (ending.startsWith('Stop')) {
      await h.session.interrupt()
      h.session._failTurn('stopped')
      h.rpcs[0].resolve({ turn: { id: 'late-id' } })
    } else h.rpcs[0].reject(Object.assign(new Error(ending), ending === 'refusal' ? { jsonRpcCode: -32600 } : {}))
    await tick()
    const recorded = h.mgr._history.getHistory('s1').filter((e) => e.messageType === 'user_input').map((e) => e.content)
    const expected = ending === 'refusal' ? [] : ['my question'] // a definite refusal never ran
    assert.deepEqual(recorded, expected, 'history holds the input exactly when it may have run')
    assert.deepEqual(peers.filter((m) => m.type === 'user_input').map((m) => m.text), expected, 'other devices are shown the same')
    const final = acks.filter((m) => m.type === 'input_ack' && m.clientMessageId === 'u1').at(-1)
    assert.equal(final.status, ending === 'refusal' ? 'rejected' : 'uncertain')
    if (ending !== 'refusal') assert.equal(final.reason, ending.startsWith('Stop') ? 'stopped_before_ack' : 'turn_start_uncertain')
    assert.equal(final.retrySafe, ending === 'refusal', 'an input that may have run is never offered as safe to resend')
  })
}


for (const expired of [false, true]) {
  it(`Stop ends locally and holds dispatch until the abandoned turn is named (deadline expired=${expired})`, async tc => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot()
    const pendingA = h.send('A')
    await tick()
    const turnA = h.session._activeTurn
    if (expired) tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
    const stopped = []
    h.session.on('stopped', e => stopped.push(e))
    await h.session.interrupt()
    assert.equal(h.session._activeTurn, null, 'Stop ends the local turn immediately')
    assert.equal(h.session._abandonedNativeTurn, turnA, 'the native turn may still run')
    assert.equal(stopped.length, 1)
    assert.equal(h.admissions.length, 1)
    assert.equal(h.admissions[0].reason, expired ? 'turn_start_uncertain' : 'stopped_before_ack')
    await h.send('B')
    await h.send('C')
    assert.equal(h.rpcs.length, 1, 'B and C wait behind A')
    h.session._onNotification({ method: 'turn/started', params: { threadId: h.session._threadId, turn: { id: 'turn-A' } } })
    assert.equal(h.session._activeTurn, null, 'a late start must not reopen A')
    await tick()
    assert.equal(h.rpcs.length, 2, 'naming A releases B after the interrupt is written')
    h.session._onNotification({ method: 'turn/completed', params: { threadId: h.session._threadId, turn: { id: 'turn-A', status: 'interrupted' } } })
    await tick()
    assert.equal(h.rpcs.length, 2, 'A ending cannot end B or dispatch C')
    assert.equal(stopped.length, 1, 'no second Stop from A')
    const turnB = h.session._activeTurn
    h.rpcs[0].resolve({ turn: { id: 'turn-A' } })
    await pendingA
    assert.equal(h.session._activeTurn, turnB, 'A reply cannot reopen A or complete B')
    h.rpcs[1].resolve({ turn: { id: 'turn-B' } })
    await tick()
  })
}

it('Codex response starts retain the input id of each dispatched turn', async () => {
  const h = boot()
  const starts = []
  h.session.on('stream_start', e => starts.push(e))
  const pendingA = h.send('A', 'client-A')
  await tick()
  assert.equal(h.session._activeTurn.clientMessageId, 'client-A')
  h.session._onNotification({ method: 'item/agentMessage/delta', params: { threadId: h.session._threadId, delta: 'A reply' } })
  assert.equal(starts[0].clientMessageId, undefined, 'output without native identity cannot prove delivery')
  h.rpcs[0].resolve({ turn: { id: 'native-A' } })
  await pendingA
  await h.send('B', 'client-B')
  h.session._finishTurn({ status: 'completed' })
  await tick()
  h.rpcs[1].resolve({ turn: { id: 'native-B' } })
  await tick()
  h.session._onNotification({ method: 'item/agentMessage/delta', params: { threadId: h.session._threadId, turnId: 'native-B', delta: 'B reply' } })
  assert.equal(starts[1].clientMessageId, 'client-B')
})
