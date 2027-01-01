import { it } from 'node:test'
import assert from 'node:assert/strict'
import { CodexAppServerSession, TURN_START_ADMISSION_DEADLINE_MS } from '../src/codex-app-server-session.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
function boot(tc) {
  const session = new CodexAppServerSession({ cwd: '/tmp', skillsDir: '/tmp', repoSkillsDir: null })
  const rpcs = [], starts = [], results = [], errors = [], stopped = []
  session._client = { kill() {}, request(method) {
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
  return { session, rpcs, starts, results, errors, stopped,
    send: id => session.sendMessage(id, undefined, { clientMessageId: id }),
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
    const outcome = sendWithContinuationSeed({ sessionManager: manager, sessionId: 's1', session: h.session,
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
