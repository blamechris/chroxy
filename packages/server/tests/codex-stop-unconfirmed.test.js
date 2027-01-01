import { it } from 'node:test'
import assert from 'node:assert/strict'
import { CodexAppServerSession, TURN_START_ADMISSION_DEADLINE_MS as DEADLINE } from '../src/codex-app-server-session.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
function boot(tc) {
  tc.mock.timers.enable({ apis: ['setTimeout'] })
  const s = new CodexAppServerSession({ cwd: '/tmp', skillsDir: '/tmp', repoSkillsDir: null })
  const requests = [], replies = [], events = [], admissions = []
  s._client = { kill() {}, request(method, params) {
    requests.push({ method, params })
    if (method !== 'turn/start') return Promise.resolve({})
    const reply = Promise.withResolvers()
    replies.push(reply)
    return reply.promise
  } }
  s._processReady = true
  s._threadId = 'thread'
  s._buildCombinedSkillsPrefix = () => ''
  s._observeNativeSettings = () => {}
  for (const event of ['stream_start', 'stream_delta', 'stream_end', 'result', 'error', 'stopped']) s.on(event, data => events.push({ event, data }))
  const send = text => s.sendMessage(text, undefined, { clientMessageId: text, onInputAdmission: a => admissions.push([text, a]) })
  const note = (method, id, extra = {}) => s._onNotification({ method, params: { threadId: 'thread', turnId: id, ...extra } })
  tc.after(async () => {
    await s.destroy()
    replies.forEach((r, i) => r.resolve({ turn: { id: `cleanup-${i}` } }))
    await tick()
  })
  return { s, requests, replies, events, admissions, send, note,
    interrupts: () => requests.filter(r => r.method === 'turn/interrupt'),
    ended: id => note('turn/completed', id, { turn: { id, status: 'interrupted' } }),
  }
}

for (const expired of [false, true]) {
  for (const identity of ['reply', 'started', 'delta']) {
    it(`Stop without id ends immediately and interrupts late ${identity} once (deadline expired=${expired})`, async tc => {
      const h = boot(tc)
      const first = h.send('A')
      if (expired) tc.mock.timers.tick(DEADLINE)
      await h.s.interrupt()
      assert.equal(h.s._activeTurn, null)
      assert.equal(h.s.isRunning, false)
      assert.equal(h.events.filter(e => e.event === 'stopped').length, 1)
      assert.equal(h.events.filter(e => e.event === 'error').length, 0)
      assert.equal(h.interrupts().length, 0)
      assert.equal(h.admissions[0][1].reason, expired ? 'turn_start_uncertain' : 'stopped_before_ack')
      assert.equal(h.s._abandonedNativeTurns[0].stopRequested, true)
      const before = h.events.length
      await h.send('B')
      assert.equal(h.requests.filter(r => r.method === 'turn/start').length, 1)
      assert.equal(h.admissions.at(-1)[1].status, 'queued')
      if (identity === 'reply') { h.replies[0].resolve({ turn: { id: 'native-A' } }); await first }
      else h.note(identity === 'started' ? 'turn/started' : 'item/agentMessage/delta', 'native-A', { delta: 'discard' })
      assert.deepEqual(h.interrupts().map(r => r.params), [{ threadId: 'thread', turnId: 'native-A' }])
      h.note('item/agentMessage/delta', 'native-A', { delta: 'late text' })
      assert.equal(h.s._activeTurn, null, 'stopped activity must not open a follow turn')
      assert.equal(h.events.length, before, 'no late output from the stopped turn')
      await tick()
      assert.equal(h.requests.filter(r => r.method === 'turn/start').length, 2, 'naming releases the hold')
      h.ended('native-A')
      assert.equal(h.s._activeTurn.clientMessageId, 'B', 'late completion cannot end unacknowledged B')
      assert.equal(h.events.length, before)
      h.replies[1].resolve({ turn: { id: 'native-B' } })
      await tick()
      h.ended('native-A')
      assert.equal(h.s._activeTurn.turnId, 'native-B')
      assert.equal(h.events.length, before, 'late completion must not finish the next turn')
      h.replies[0].resolve({ turn: { id: 'native-A' } })
      await first
      assert.equal(h.interrupts().length, 1)
      h.ended('native-B')
      assert.equal(h.s._activeTurn, null)
    })
  }
}

for (const ending of ['completed', 'error']) {
  it(`a named stopped turn's late output and terminal ${ending} stay quiet with no daemon turn`, async tc => {
    const h = boot(tc)
    let reads = 0
    h.s._observeNativeSettings = () => { reads++ }
    const pending = h.send('A')
    await h.s.interrupt()
    h.replies[0].resolve({ turn: { id: 'native-A' } })
    await pending
    const before = h.events.length
    assert.equal(reads, 0, 'local Stop does not prove native settings settled')
    h.note('turn/started', 'native-A')
    h.note('item/agentMessage/delta', 'native-A', { delta: 'late output' })
    h.note('item/completed', 'native-A', { item: { type: 'agentMessage', id: 'late', text: 'late final' } })
    if (ending === 'completed') h.ended('native-A')
    else h.note('error', 'native-A', { willRetry: false, error: { message: 'late failure' } })
    h.ended('native-A')
    assert.equal(h.s._activeTurn, null)
    assert.equal(h.events.length, before)
    assert.equal(h.interrupts().length, 1)
    assert.equal(h.s._abandonedNativeTurns.length, 0)
    assert.equal(reads, 1, 'only native end permits observing settled settings')
  })

  it(`an unnamed stopped turn's terminal ${ending} is quiet and releases dispatch`, async tc => {
    const h = boot(tc)
    h.send('A')
    await h.s.interrupt()
    const before = h.events.length
    await h.send('B')
    if (ending === 'completed') h.ended('native-A')
    else h.note('error', 'native-A', { willRetry: false, error: { message: 'late failure' } })
    assert.equal(h.s._abandonedNativeTurns.length, 0)
    assert.equal(h.events.length, before)
    assert.equal(h.interrupts().length, 0, 'an ended native turn needs no interrupt')
    h.note('item/agentMessage/delta', 'native-A', { delta: 'straggler' })
    assert.equal(h.s._activeTurn, null)
    await tick()
    assert.equal(h.replies.length, 2)
  })
}

it('a late refusal removes the stopped turn and releases queued input', async tc => {
  const h = boot(tc)
  const first = h.send('A')
  await h.s.interrupt()
  await h.send('B')
  h.replies[0].reject(Object.assign(new Error('refused'), { jsonRpcCode: -32602 }))
  await first
  await tick()
  assert.equal(h.s._abandonedNativeTurns.length, 0)
  assert.equal(h.replies.length, 2)
  assert.equal(h.interrupts().length, 0)
  assert.equal(h.events.filter(e => e.event === 'error').length, 0)
})

it('the hold expires one admission deadline after Stop, then uses normal dequeue', async tc => {
  const h = boot(tc)
  h.send('A')
  tc.mock.timers.tick(DEADLINE)
  await h.s.interrupt()
  await h.send('B')
  tc.mock.timers.tick(DEADLINE - 1)
  await tick()
  assert.equal(h.replies.length, 1)
  tc.mock.timers.tick(1)
  await tick()
  assert.equal(h.replies.length, 2)
  assert.equal(h.s._activeTurn.clientMessageId, 'B')
  // With a daemon turn open, an unfamiliar start must never be adopted by A.
  h.note('turn/started', 'native-unknown')
  assert.equal(h.interrupts().length, 0)
  assert.equal(h.s._activeTurn.clientMessageId, 'B')
})

for (const release of ['transport loss', 'exit', 'destroy']) {
  it(`${release} clears the stopped identity hold`, async tc => {
    const h = boot(tc)
    const first = h.send('A')
    await h.s.interrupt()
    await h.send('B')
    if (release === 'transport loss') { h.replies[0].reject(new Error('socket closed')); await first }
    else if (release === 'exit') h.s._onClientExit({ code: 1 })
    else await h.s.destroy()
    assert.equal(h.s._stopIdHolds?.size ?? 0, 0)
    await tick()
    assert.equal(h.replies.length, release === 'transport loss' ? 2 : 1)
  })
}

it('known-id Stop keeps the native turn open until its interrupted completion', async tc => {
  const h = boot(tc)
  const first = h.send('A')
  h.replies[0].resolve({ turn: { id: 'native-A' } })
  await first
  await h.s.interrupt()
  assert.equal(h.s._activeTurn.turnId, 'native-A')
  assert.equal(h.interrupts().length, 1)
  assert.equal(h.events.filter(e => e.event === 'stopped').length, 0)
  h.ended('native-A')
  assert.equal(h.events.filter(e => e.event === 'stopped').length, 1)
  assert.equal(h.s._activeTurn, null)
})

it('an ambiguous unnamed abandoned turn prevents identity adoption', async tc => {
  const h = boot(tc)
  h.send('older')
  h.s._failTurn('result timeout')
  h.send('A')
  await h.s.interrupt()
  h.note('turn/started', 'unknown')
  assert.equal(h.interrupts().length, 0, 'the start might belong to the older abandoned turn')
  assert.equal(h.s._abandonedNativeTurns.every(t => !t.turnId), true)
})

const usage = {
  total: { totalTokens: 110, inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
  last: { totalTokens: 110, inputTokens: 100, outputTokens: 10 },
  modelContextWindow: 258400,
}

for (const method of ['thread/tokenUsage/updated', 'model/rerouted']) {
  for (const identity of ['ended', 'arbitrary']) {
    it(`${method} with ${identity} identity never adopts or interrupts a stopped turn`, async tc => {
      const h = boot(tc)
      const prior = h.send('prior')
      h.replies[0].resolve({ turn: { id: 'prior' } })
      await prior
      h.ended('prior')
      h.send('A')
      await h.s.interrupt()
      h.note(method, identity === 'ended' ? 'prior' : 'zzz', { tokenUsage: usage })
      assert.equal(h.s._abandonedNativeTurns[0].turnId, null)
      assert.equal(h.interrupts().length, 0)
      const before = h.events.length
      h.note('turn/started', 'native-A')
      h.note('item/agentMessage/delta', 'native-A', { delta: 'stopped text' })
      assert.equal(h.s._activeTurn, null)
      assert.equal(h.events.length, before)
      assert.deepEqual(h.interrupts().map(r => r.params.turnId), ['native-A'])
    })
  }
}

it('session usage for the stopped id updates totals, occupancy and the next result', async tc => {
  const h = boot(tc)
  const pending = h.send('A')
  await h.s.interrupt()
  h.replies[0].resolve({ turn: { id: 'native-A' } })
  await pending
  h.note('thread/tokenUsage/updated', 'native-A', { tokenUsage: usage })
  assert.equal(h.s._threadTotals?.inputTokens, 100)
  assert.deepEqual(h.s._lastOccupancy, { totalTokens: 110, maxTokens: 258400 })
  h.ended('native-A')
  const b = h.send('B')
  h.replies[1].resolve({ turn: { id: 'native-B' } })
  await b
  h.ended('native-B')
  assert.equal(h.events.filter(e => e.event === 'result').at(-1).data.usage.input_tokens, 100)
})

it('the stopped dispatch reply overrides a previously adopted notification identity', async tc => {
  const h = boot(tc)
  const pending = h.send('A')
  await h.s.interrupt()
  h.note('turn/started', 'guess')
  h.replies[0].resolve({ turn: { id: 'native-A' } })
  await pending
  assert.equal(h.s._abandonedNativeTurns[0].turnId, 'native-A')
  assert.deepEqual(h.interrupts().map(r => r.params.turnId), ['guess', 'native-A'])
  h.note('item/agentMessage/delta', 'native-A', { delta: 'late' })
  assert.equal(h.interrupts().length, 2)
  assert.equal(h.s._activeTurn, null)
})

it('ambiguous timed-out and stopped turns stay quiet until the Stop hold releases', async tc => {
  const h = boot(tc)
  h.send('older')
  h.s._failTurn('result timeout')
  h.send('A')
  await h.s.interrupt()
  const before = h.events.length
  for (const id of ['native-A', 'native-older']) {
    h.note('turn/started', id)
    h.note('item/agentMessage/delta', id, { delta: 'ambiguous text' })
    assert.equal(h.s._activeTurn, null, 'neither ambiguous turn may be followed during the hold')
    assert.equal(h.events.length, before)
  }
  assert.equal(h.interrupts().length, 0)
  assert.equal(h.s._stopIdHolds.size, 1)
})

it('a native id interrupted through B is not interrupted again by the late stopped A reply', async tc => {
  const h = boot(tc)
  const a = h.send('A')
  await h.s.interrupt()
  await h.send('B')
  tc.mock.timers.tick(DEADLINE)
  await tick()
  h.note('turn/started', 'native-A')
  await h.s.interrupt()
  h.replies[0].resolve({ turn: { id: 'native-A' } })
  await a
  assert.deepEqual(h.interrupts().map(r => r.params.turnId), ['native-A'])
})

it('an active Stop hold prevents dequeue and message_dequeued churn until release', async tc => {
  const h = boot(tc)
  h.send('A')
  await h.s.interrupt()
  await h.send('B')
  const dequeued = []
  h.s.on('message_dequeued', data => dequeued.push(data))
  for (let i = 0; i < 3; i++) {
    h.s._maybeDequeue()
    await tick()
    assert.equal(h.s._outgoingQueue.length, 1)
    assert.equal(h.replies.length, 1)
    assert.equal(dequeued.length, 0)
  }
  h.note('turn/started', 'native-A')
  await tick()
  assert.equal(h.s._outgoingQueue.length, 0)
  assert.equal(h.replies.length, 2)
  assert.equal(dequeued.length, 1)
  h.s._maybeDequeue()
  await tick()
  assert.equal(dequeued.length, 1)
})
