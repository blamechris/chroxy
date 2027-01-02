import { it } from 'node:test'
import assert from 'node:assert/strict'
import { CodexAppServerSession, TURN_START_ADMISSION_DEADLINE_MS } from '../src/codex-app-server-session.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
function boot(tc) {
  const session = new CodexAppServerSession({ cwd: '/tmp', skillsDir: '/tmp', repoSkillsDir: null })
  const rpcs = [], starts = [], results = [], errors = [], stopped = [], interrupts = []
  session._client = { kill() {}, request(method, params) {
    if (method === 'turn/interrupt') interrupts.push(params.turnId)
    if (method !== 'turn/start') return Promise.resolve({})
    const rpc = Promise.withResolvers()
    rpcs.push(rpc)
    return rpc.promise
  } }
  session._processReady = true
  session._threadId = 'thread'
  session._buildCombinedSkillsPrefix = () => ''
  session._observeNativeSettings = () => {}
  session.on('stream_start', e => starts.push(e))
  session.on('result', e => results.push(e))
  session.on('error', e => errors.push(e))
  session.on('stopped', e => stopped.push(e))
  tc.after(async () => {
    await session.destroy()
    rpcs.forEach((rpc, i) => rpc.resolve({ turn: { id: `cleanup-${i}` } }))
    await tick()
  })
  return { session, rpcs, starts, results, errors, stopped, interrupts,
    send: (id, attempt) => session.sendMessage(id, undefined, { clientMessageId: id, attempt }),
    note: (method, turnId, extra = {}) => session._onNotification({ method, params: { threadId: 'thread', turnId, ...extra } }),
  }
}

for (const knownB of [false, true]) {
  it(`a null-id abandoned A straggler cannot stamp B's id (B known=${knownB})`, async tc => {
    const h = boot(tc)
    h.send('A')
    h.session._failTurn('result timeout')
    const b = h.send('B')
    if (knownB) { h.rpcs[1].resolve({ turn: { id: 'native-B' } }); await b }
    h.note('item/agentMessage/delta', 'native-A', { delta: 'late A' })
    if (knownB) assert.equal(h.starts.length, 0, 'a different native id cannot open B’s stream')
    else assert.equal(h.starts[0].clientMessageId, undefined)
  })
}
for (const source of ['delta', 'final text']) {
  for (const evidence of ['reply', 'unambiguous start', 'ambiguous start', 'unknown', 'missing notification id']) {
    it(`${source} stamps only proven native identity (${evidence})`, async tc => {
      const h = boot(tc)
      if (evidence === 'ambiguous start') { h.send('A'); h.session._failTurn('result timeout') }
      const pending = h.send('B')
      if (evidence === 'reply' || evidence === 'missing notification id') {
        h.rpcs.at(-1).resolve({ turn: { id: 'native-B' } }); await pending
      }
      if (evidence.includes('start')) h.note('turn/started', 'native-B', { turn: { id: 'native-B' } })
      const nativeId = evidence === 'missing notification id' ? undefined : 'native-B'
      if (source === 'delta') h.note('item/agentMessage/delta', nativeId, { delta: 'reply' })
      else h.note('item/completed', nativeId, { item: { id: 'item-B', type: 'agentMessage', text: 'reply' } })
      assert.equal(h.starts[0].clientMessageId, ['reply', 'unambiguous start'].includes(evidence) ? 'B' : undefined)
    })
  }
}
for (const evidence of ['reply', 'unambiguous start', 'ambiguous start', 'unknown', 'missing notification id']) {
  it(`native completion stamps result only with proven identity (${evidence})`, async tc => {
    const h = boot(tc)
    if (evidence === 'ambiguous start') { h.send('A'); h.session._failTurn('result timeout') }
    const pending = h.send('B')
    if (evidence === 'reply' || evidence === 'missing notification id') {
      h.rpcs.at(-1).resolve({ turn: { id: 'native-B' } }); await pending
    }
    if (evidence.includes('start')) h.note('turn/started', 'native-B', { turn: { id: 'native-B' } })
    h.note('turn/completed', undefined, { turn: { ...(evidence === 'missing notification id' ? {} : { id: 'native-B' }), status: 'completed' } })
    assert.equal(h.results.length, 1)
    assert.equal(h.results[0].clientMessageId, ['reply', 'unambiguous start'].includes(evidence) ? 'B' : undefined)
  })
}
it('following an abandoned native turn never borrows the next send id', async tc => {
  const h = boot(tc)
  const pending = h.send('A')
  h.rpcs[0].resolve({ turn: { id: 'native-A' } }); await pending
  h.session._failTurn('result timeout')
  h.note('item/agentMessage/delta', 'native-A', { delta: 'resumed A' })
  assert.equal(h.starts[0].clientMessageId, undefined)
})
for (const ending of ['failure', 'timeout', 'Stop', 'destroy']) {
  it(`local ${ending} never emits correlated completion evidence`, async tc => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot(tc)
    const admissions = []
    h.session.sendMessage('B', undefined, { clientMessageId: 'B', onInputAdmission: a => admissions.push(a) })
    tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
    h.rpcs[0].resolve({ turn: { id: 'native-B' } }); await tick()
    if (ending === 'Stop') await h.session.interrupt()
    else if (ending === 'destroy') await h.session.destroy()
    else if (ending === 'timeout') { h.session._resultTimeoutMs = 100; h.session._resetResultTimeout(); tc.mock.timers.tick(101) }
    else h.session._failTurn('failed')
    assert.equal(admissions[0].reason, 'turn_start_uncertain')
    assert.equal(h.session._activeTurn === null, ending !== 'Stop', 'only local teardown ends the tracked turn')
    assert.equal(h.results.length, 0)
    assert.equal([...h.errors, ...h.stopped].some(e => e.clientMessageId !== undefined), false)
  })
}

for (const seeded of [false, true]) {
  it(`queued B cannot inherit abandoned A's output identity (continuation seed=${seeded})`, async tc => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const { sendWithContinuationSeed } = await import('../src/continuation-seed-send.js')
    const h = boot(tc)
    h.send('A')
    let owed = seeded
    const manager = {
      claimContinuationSeed: () => owed ? { token: 'seed', item: { text: 'history' } } : null,
      settleContinuationSeed: (_id, _token, consumed) => { if (consumed) owed = false },
    }
    const outcome = await sendWithContinuationSeed({ sessionManager: manager, sessionId: 's1', session: h.session,
      text: 'B', buildText: item => item ? 'history\n\nB' : 'B', sendOptions: { clientMessageId: 'B' } })
    await outcome.result
    h.session._failTurn('local timeout')
    await tick()
    assert.equal(h.session._activeTurn.clientMessageId, 'B')
    assert.equal(h.rpcs.length, 2)
    tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
    h.note('item/agentMessage/delta', 'native-A', { delta: 'A straggler' })
    assert.equal(h.starts[0].clientMessageId, undefined)
  })
}

for (const barrier of ['unnamed', 'Stop hold expired', 'owned', 'ended', 'different id']) {
  it(`does not adopt startedTurnId while ${barrier}`, async tc => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const h = boot(tc)
    const a = h.send('A')
    if (barrier === 'Stop hold expired') {
      await h.session.interrupt()
      await h.send('B')
      assert.equal(h.rpcs.length, 1, 'Stop hold still gates B')
      h.note('turn/started', 'native-A')
      assert.equal(h.starts.length, 0, 'Stop-held work must stay quiet')
      // Use another stopped, unnamed turn to exercise the expired hold ambiguity.
      h.rpcs[0].resolve({ turn: { id: 'native-A' } }); await a; await tick()
      await h.session.interrupt()
      tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
      h.send('C')
    } else {
      h.session._failTurn('result timeout')
      h.send('B')
    }
    h.note('turn/started', 'candidate')
    if (barrier === 'owned' || barrier === 'ended' || barrier === 'different id') {
      const abandoned = h.session._abandonedNativeTurns.at(-1)
      const nativeId = barrier === 'different id' ? 'native-A' : 'candidate'
      // A late native reply identifies the abandoned dispatch, never B's reply.
      h.rpcs[0].resolve({ turn: { id: nativeId } }); await a
      assert.equal(abandoned.turnId, nativeId)
      if (barrier === 'ended') h.note('turn/completed', 'candidate', { turn: { id: 'candidate', status: 'completed' } })
    }
    h.note('item/agentMessage/delta', barrier === 'different id' ? 'other' : 'candidate', { delta: 'unproven' })
    assert.equal(h.starts.some(e => e.clientMessageId !== undefined), false)
    assert.equal(h.session._activeTurn.turnId, null)
    const completionId = barrier === 'different id' ? 'other' : 'candidate'
    h.note('turn/completed', completionId, { turn: { id: completionId, status: 'completed' } })
    assert.equal(h.results.some(e => e.clientMessageId !== undefined), false)
  })
}

for (const removal of ['forgotten', 'evicted', 'refused']) {
  it(`retains unnamed ambiguity after A is ${removal}, then trusts B's own reply`, async tc => {
    const h = boot(tc)
    const a = h.send('A')
    h.session._failTurn('result timeout')
    const middle = h.send('C')
    h.rpcs[1].resolve({ turn: { id: 'native-C' } }); await middle
    h.session._failTurn('result timeout')
    const b = h.send('B')
    h.note('turn/started', 'native-A')
    if (removal === 'forgotten') {
      h.note('turn/completed', 'native-C', { turn: { id: 'native-C', status: 'completed' } })
    } else if (removal === 'evicted') {
      // Exercise the real bounded-list eviction path without abandoning B.
      const activeB = h.session._activeTurn
      const cap = 32
      for (let i = 0; i < cap; i++) {
        h.session._activeTurn = { turnId: `filler-${i}` }
        h.session._failTurn('result timeout')
      }
      h.session._activeTurn = activeB
      h.session._isBusy = true
    } else {
      h.rpcs[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -1 })); await a
      h.note('turn/completed', 'native-C', { turn: { id: 'native-C', status: 'completed' } })
    }
    assert.equal(h.session._abandonedNativeTurns.some(t => !t.turnId), false)
    h.note('item/agentMessage/delta', 'native-A', { delta: 'late A' })
    assert.equal(h.starts.at(-1).clientMessageId, undefined, 'absence must not prove delivery')
    assert.equal(h.session._activeTurn.turnId, null)
    h.rpcs[2].resolve({ turn: { id: 'native-B' } }); await b
    assert.equal(h.session._activeTurn.turnId, 'native-B')
    await h.session.interrupt()
    assert.equal(h.interrupts.at(-1), 'native-B')
    h.note('turn/completed', 'native-B', { turn: { id: 'native-B', status: 'completed' } })
    assert.equal(h.session._activeTurn, null)
    assert.equal(h.results.at(-1).clientMessageId, 'B')
  })
}

// #10362: a result carries the dispatch attempt beside its proven client id, so a
// replayed result cannot clear a later attempt that reuses the id.
for (const attempt of [undefined, 2]) {
  it(`a correlated result carries the dispatch attempt (${attempt ?? 'none'})`, async tc => {
    const h = boot(tc)
    const b = h.send('B', attempt)
    h.rpcs[0].resolve({ turn: { id: 'native-B' } }); await b
    h.note('turn/completed', 'native-B', { turn: { id: 'native-B', status: 'completed' } })
    assert.equal(h.results.at(-1).clientMessageId, 'B')
    assert.equal(h.results.at(-1).attempt, attempt)
  })
}

// #10362: an unnamed abandoned turn evicted past the cap may still be running, so a
// later turn/started cannot name the open send until a native end proves it ended.
function abandonUnnamed(h, n) {
  for (let i = 0; i < n; i += 1) { h.send(`old-${i}`); h.session._failTurn('result timeout') }
}
it('after an unnamed abandoned turn is evicted, turn/started does not name the open send', async tc => {
  const h = boot(tc)
  abandonUnnamed(h, 33) // MAX_ABANDONED_NATIVE_TURNS (32) + 1: old-0 is evicted with no id
  assert.equal(h.session._unnamedAbandonedEvicted, true)
  for (let i = 1; i < 33; i += 1) h.rpcs[i].resolve({ turn: { id: `native-old-${i}` } }) // listed ones get named
  await tick()
  assert.equal(h.session._abandonedNativeTurns.some(a => !a.turnId), false, 'every listed turn is named; only evicted old-0 is unknown')
  const b = h.send('B', 1)
  h.note('turn/started', 'maybe-old-0')
  assert.equal(h.session._activeTurn.turnId, null)
  assert.equal(h.session._activeTurn.startedTurnId, 'maybe-old-0')
  h.note('item/agentMessage/delta', 'maybe-old-0', { delta: 'whose?' })
  assert.equal(h.starts.at(-1).clientMessageId, undefined, 'ambiguous output is never stamped')
  h.rpcs.at(-1).resolve({ turn: { id: 'native-B' } }); await b
  h.note('turn/completed', 'native-B', { turn: { id: 'native-B', status: 'completed' } })
  assert.equal(h.results.at(-1).clientMessageId, 'B', "B's own reply still proves B")
  assert.equal(h.results.at(-1).attempt, 1)
})
it('the eviction barrier outlives later native ends; replies still correlate', async tc => {
  const h = boot(tc)
  abandonUnnamed(h, 33)
  for (let i = 1; i < 33; i += 1) h.rpcs[i].resolve({ turn: { id: `native-old-${i}` } })
  await tick()
  const c = h.send('C', 1)
  h.rpcs.at(-1).resolve({ turn: { id: 'native-C' } }); await c
  h.note('turn/completed', 'native-C', { turn: { id: 'native-C', status: 'completed' } })
  assert.equal(h.results.at(-1).clientMessageId, 'C')
  assert.equal(h.session._unnamedAbandonedEvicted, true, 'nothing can prove evicted old-0 ended')
  h.send('D') // its reply is lost
  h.note('turn/started', 'native-D')
  assert.equal(h.session._activeTurn.turnId, null)
  assert.equal(h.session._activeTurn.startedTurnId, 'native-D')
  h.note('turn/completed', 'native-D', { turn: { id: 'native-D', status: 'completed' } })
  assert.equal(h.results.at(-1).clientMessageId, undefined, 'the note stays rather than guess')
})
it("the evicted turn's own end, matched only by an ambiguous start, keeps the barrier", async tc => {
  const h = boot(tc)
  abandonUnnamed(h, 33) // old-0 evicted unnamed; old-1..old-32 still listed, unnamed
  h.send('B') // no reply
  h.note('turn/started', 'native-old-0')
  h.note('turn/completed', 'native-old-0', { turn: { id: 'native-old-0', status: 'completed' } })
  assert.equal(h.session._unnamedAbandonedEvicted, true, 'an ambiguous end proves nothing about later turns')
  h.send('C', 1) // no reply either
  h.note('turn/started', 'native-old-1')
  h.note('item/agentMessage/delta', 'native-old-1', { delta: 'old-1 output' })
  h.note('turn/completed', 'native-old-1', { turn: { id: 'native-old-1', status: 'completed' } })
  assert.equal(h.starts.some(s => s.clientMessageId === 'C'), false)
  assert.equal(h.results.some(r => r.clientMessageId === 'C'), false)
})
it('the end of a listed, named abandoned turn keeps the barrier', async tc => {
  const h = boot(tc)
  abandonUnnamed(h, 33)
  for (let i = 1; i < 33; i += 1) h.rpcs[i].resolve({ turn: { id: `native-old-${i}` } })
  await tick()
  h.note('turn/completed', 'native-old-1', { turn: { id: 'native-old-1', status: 'completed' } })
  assert.equal(h.session._unnamedAbandonedEvicted, true)
})
for (const end of ['completed', 'error']) {
  it(`with no send open, following evicted old-0 to its ${end} keeps the barrier`, async tc => {
    const h = boot(tc)
    abandonUnnamed(h, 33)
    h.note('turn/started', 'native-old-0') // no send open: Chroxy follows codex's turn (#8710)
    if (end === 'completed') h.note('turn/completed', 'native-old-0', { turn: { id: 'native-old-0', status: 'completed' } })
    else h.note('error', 'native-old-0', { error: { message: 'boom' }, willRetry: false })
    assert.equal(h.session._unnamedAbandonedEvicted, true, 'a followed turn never proves an evicted one ended')
    h.send('C', 1) // no reply
    h.note('turn/started', 'native-old-1')
    h.note('item/agentMessage/delta', 'native-old-1', { delta: 'old-1 output' })
    h.note('turn/completed', 'native-old-1', { turn: { id: 'native-old-1', status: 'completed' } })
    assert.equal(h.starts.some(s => s.clientMessageId === 'C'), false)
    assert.equal(h.results.some(r => r.clientMessageId === 'C'), false)
  })
}
it("a terminal error matched only by the open send's ambiguous start keeps the barrier", async tc => {
  const h = boot(tc)
  abandonUnnamed(h, 33)
  h.send('B') // no reply
  h.note('turn/started', 'native-old-0')
  h.note('error', 'native-old-0', { error: { message: 'boom' }, willRetry: false })
  assert.equal(h.session._unnamedAbandonedEvicted, true)
})
