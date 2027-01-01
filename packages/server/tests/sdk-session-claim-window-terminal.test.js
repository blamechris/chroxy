import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'

// Park B at the real send precondition, after its busy claim but before admission.
const realSources = await import('../src/claude-setting-sources.js')
let verify
let rejectVerification
let verifications = []
let holdVerification = false
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => holdVerification ? null : false,
    projectSettingsAllowedAsync: () => new Promise((resolve, reject) => {
      verify = resolve
      rejectVerification = reject
      verifications.push(resolve)
    }),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')

function gate() {
  let release
  const promise = new Promise((resolve) => { release = resolve })
  return { promise, release }
}

async function until(condition) {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('fixture did not reach its checkpoint')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// Let a released generator reach its terminal handling without requiring its
// send promise to finish: a fix may hold that handling for B's verdict.
const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}
const init = { type: 'system', subtype: 'init', session_id: 'sdk-claim', model: 'claude-x', tools: [] }
const delta = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'A traffic' } } }
const lateTool = {
  type: 'stream_event',
  event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a-late-tool', name: 'Read', input: {} } },
}
const result = (cost, stopped = false) => ({
  type: 'result', subtype: stopped ? 'error_during_execution' : 'success',
  session_id: 'sdk-claim', is_error: stopped, num_turns: 1, duration_ms: 5,
  ...(stopped ? { terminal_reason: 'aborted_streaming' } : { stop_reason: 'end_turn' }),
  total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 },
})

function lateTerminalFixture(t, terminal = 'result') {
  holdVerification = false
  verify = null
  rejectVerification = null
  verifications = []
  const session = new SdkSession({ cwd: '/tmp' })
  session._fetchSupportedModels = () => {}
  const endA = gate()
  const endB = gate()
  const classification = gate()
  let classifying = false
  let calls = 0
  const sends = []
  const events = []
  session._classifyContainerFailure = async () => {
    classifying = true
    await classification.promise
    return null
  }
  session._callQuery = () => {
    const index = calls++
    return (async function* () {
      yield init
      if (index === 0) {
        yield delta
        await endA.promise
        if (terminal === 'throw') throw new Error('A classification-window failure')
        yield result(0.03)
      } else {
        await endB.promise
        yield result(0.04)
      }
    })()
  }
  for (const name of ['result', 'late_turn_cost', 'error', 'stopped', 'stream_end']) {
    session.on(name, (data) => events.push({ name, ...data }))
  }
  const send = (prompt, sendOptions) => {
    const done = session.sendMessage(prompt, [], sendOptions)
    sends.push(done)
    return done
  }
  t.after(async () => {
    session.destroy()
    verify?.(false)
    for (const resolve of verifications) resolve(false)
    endA.release()
    endB.release()
    classification.release()
    await Promise.allSettled(sends)
  })
  return {
    session, events, send, endA, endB, classification,
    get calls() { return calls },
    get classifying() { return classifying },
  }
}

it('a claim starting during A\'s error classification keeps busy and admits before C', async (t) => {
  const f = lateTerminalFixture(t, 'throw')
  const aDone = f.send('A')
  await until(() => f.session._turnOutputSeen)
  f.session._handleHardTimeout(f.session._currentMessageId, true)
  f.events.length = 0
  f.endA.release()
  await until(() => f.classifying)
  assert.equal(f.session._pendingDecisions.size, 0, 'classification starts before B claims')

  holdVerification = true
  const admissions = []
  const bDone = f.send('B', { onInputAdmission: (a) => admissions.push(a) })
  await until(() => verify !== null)
  assert.equal(f.session._pendingDecisions.size, 1)
  assert.equal(f.session._pendingTurnTerminals.size, 0, 'A is still classifying')
  assert.equal(f.session._isBusy, true)
  f.classification.release()
  await settle()
  assert.equal(f.session._isBusy, true, 'A classification must not clear B\'s provisional busy claim')
  assert.equal(f.session._pendingTurnTerminals.size, 1, 'A waits again after classification')
  assert.equal(f.events.length, 0, 'A cannot emit a terminal while B is undecided')

  holdVerification = false
  await f.send('C')
  assert.equal(f.calls, 1, 'C cannot jump ahead of B')
  assert.equal(f.session._outgoingQueue.length, 1)
  verify(false)
  await until(() => f.calls === 2)
  await aDone
  assert.equal(admissions.at(-1).status, 'accepted', 'B stays eligible for admission')
  assert.equal(f.session._isBusy, true)
  assert.equal(f.session._outgoingQueue.length, 1, 'C stays queued behind admitted B')
  assert.equal(f.events.filter((e) => e.name === 'error').length, 0, 'A is superseded after B admits')
  f.session.clearOutgoingQueue()
  f.endB.release()
  await bDone
})

it('flushing A\'s held result preserves B\'s stopped-before-output result', async (t) => {
  const f = lateTerminalFixture(t)
  const aDone = f.send('A')
  await until(() => f.session._turnOutputSeen)
  const aId = f.session._currentMessageId
  f.session._handleHardTimeout(aId, true)
  f.events.length = 0
  holdVerification = true
  const bDone = f.send('B')
  await until(() => verify !== null)
  f.endA.release()
  await until(() => f.session._pendingTurnTerminals.size === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  assert.equal([...f.session._pendingDecisions][0].stopped, true)
  assert.equal(f.session._turnOutputSeen, false)
  assert.equal(f.session._stopMarkerArmed, true)
  assert.equal(f.session._stopMarkerMinted, false)
  assert.equal(f.session._turnResultEmitted, false)
  verify(false)
  await Promise.all([aDone, bDone])

  const results = f.events.filter((e) => e.name === 'result')
  assert.equal(results.length, 2, 'A and the stopped provisional B each get a result')
  assert.equal(results[0].declarationTurnId, aId)
  assert.equal(results[0].turnOutcome, 'completed')
  assert.equal(results[0].cost, 0.03)
  assert.equal(results[1].turnOutcome, 'stopped_before_output')
  assert.equal(results[1].cost, null)
  assert.equal(results[1].endedByStop, undefined)
  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(f.events.filter((e) => e.cost === 0.03).length, 1, 'A spend is delivered once')
  assert.equal(f.calls, 1, 'stopped B never starts a query')
  assert.equal(f.session._isBusy, false)
})

it('an older stopped claim resolving last preserves its result after a newer claim ended', async (t) => {
  const f = lateTerminalFixture(t)
  const aDone = f.send('A')
  await until(() => f.session._turnOutputSeen)
  const aId = f.session._currentMessageId
  f.session._handleHardTimeout(aId, true)
  f.events.length = 0
  holdVerification = true
  const b1Done = f.send('B1')
  await until(() => verifications.length === 1)
  f.session._isBusy = false // An older turn's timeout/teardown lets B2 claim too.
  const b2Done = f.send('B2')
  await until(() => verifications.length === 2)
  f.endA.release()
  await until(() => f.session._pendingTurnTerminals.size === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  assert.ok([...f.session._pendingDecisions].every((decision) => decision.stopped))

  verifications[1](false)
  await b2Done
  assert.equal(f.session._pendingDecisions.size, 1, 'B1 is still verifying after B2 ends')
  assert.equal(f.events.filter((e) => e.name === 'result').length, 0, 'A remains held for B1')
  const stopKeys = [
    '_stopMarkerArmed', '_stopMarkerMinted', '_stopMarkerEmitted', '_turnResultEmitted',
    '_turnOutputSeen', '_stopRequestedThisTurn', '_stopAckedByResult', '_stoppedSinceStopRequest',
  ]
  const snapshot = stopKeys.map((key) => f.session[key])
  let restored
  const emit = f.session.emit
  mock.method(f.session, 'emit', function (name, ...args) {
    if (name === 'stopped') restored = stopKeys.map((key) => this[key])
    return emit.call(this, name, ...args)
  })
  verifications[0](false)
  await Promise.all([aDone, b1Done])

  assert.deepEqual(restored, snapshot, 'B1 restores its Stop snapshot before delivery')
  const results = f.events.filter((e) => e.name === 'result')
  assert.equal(results.length, 2, 'A and the stopped provisional sends each get a result')
  assert.equal(results[0].declarationTurnId, aId)
  assert.equal(results[0].turnOutcome, 'completed')
  assert.equal(results[0].cost, 0.03)
  assert.equal(results[1].turnOutcome, 'stopped_before_output')
  assert.equal(results[1].cost, null)
  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(f.calls, 1, 'neither stopped send starts a query')
  assert.equal(f.session._isBusy, false)
})

it('a throwing turn_state listener finishes stopped-claim cleanup', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const bDone = f.send('B')
  const rejected = assert.rejects(bDone, { message: 'turn_state listener failed' })
  await until(() => verifications.length === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  const clearStop = mock.method(f.session._permissions, 'clearUserStopInFlight')
  f.session.once('turn_state', ({ active }) => {
    assert.equal(active, false)
    throw new Error('turn_state listener failed')
  })
  verify(false)
  await rejected

  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(f.session._isBusy, false)
  assert.equal(clearStop.mock.callCount(), 1, 'cleanup continues past the throwing busy release')
  assert.equal(f.session._pendingTurnTerminals.size, 0)
  assert.equal(f.session._owedStopNotice, false)
})

it('a throwing refused-admission callback still delivers the owed stopped notice', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const bDone = f.send('B', {
    admitAtFlush: () => false,
    onInputAdmission: () => { throw new Error('admission callback failed') },
  })
  const rejected = assert.rejects(bDone, { message: 'admission callback failed' })
  await until(() => verifications.length === 1)
  f.session._owedStopNotice = true
  const clearStop = mock.method(f.session._permissions, 'clearUserStopInFlight')
  verify(false)
  await rejected

  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(f.session._owedStopNotice, false)
  assert.equal(f.session._isBusy, false)
  assert.equal(clearStop.mock.callCount(), 1, 'completed cleanup is not repeated')
})

it('a throwing result listener during a held-terminal flush releases busy and delivers the owed stop', async (t) => {
  const f = lateTerminalFixture(t)
  const aDone = f.send('A')
  await until(() => f.session._turnOutputSeen)
  f.session._handleHardTimeout(f.session._currentMessageId, true)
  f.events.length = 0
  holdVerification = true
  const bDone = f.send('B')
  await until(() => verifications.length === 1)
  f.endA.release()
  await until(() => f.session._pendingTurnTerminals.size === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  f.session.once('result', () => { throw new Error('result listener failed') })
  f.classification.release()
  verify(false)
  await Promise.all([aDone, bDone])

  assert.equal(f.session._isBusy, false)
  assert.equal(f.session._pendingTurnTerminals.size, 0)
  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(f.session._owedStopNotice, false)
})

it('a throwing dequeue is attempted only once after stopped-claim cleanup', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const bDone = f.send('B')
  const rejected = assert.rejects(bDone, { message: 'dequeue failed' })
  await until(() => verifications.length === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  await f.send('C')
  assert.equal(f.session._outgoingQueue.length, 1)
  const clearStop = mock.method(f.session._permissions, 'clearUserStopInFlight')
  const dequeue = mock.method(f.session, 'dequeueNextOutgoing', () => { throw new Error('dequeue failed') })
  verify(false)
  await rejected

  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1)
  assert.equal(dequeue.mock.callCount(), 1)
  assert.equal(clearStop.mock.callCount(), 1)
  assert.equal(f.session._isBusy, false)
})

it('cleanup retry preserves a newer claim started by the throwing busy-release listener', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const bDone = f.send('B')
  const rejected = assert.rejects(bDone, { message: 'turn_state listener failed' })
  await until(() => verifications.length === 1)
  f.session.markStopRequested()
  await f.session.interrupt()
  const clearStop = mock.method(f.session._permissions, 'clearUserStopInFlight')
  let cDone
  let stopSnapshot
  f.session.once('turn_state', () => {
    cDone = f.send('C', { admitAtFlush: () => false })
    stopSnapshot = [f.session._stopMarkerArmed, f.session._turnResultEmitted, f.session._stopRequestedThisTurn]
    f.send('D')
    throw new Error('turn_state listener failed')
  })
  verifications[0](false)
  await rejected
  await until(() => verifications.length === 2)

  assert.equal(f.session._isBusy, true, 'C retains busy after B retries cleanup')
  assert.equal(f.session._claimOwner, f.session._claimSeq, 'C retains claim ownership')
  assert.equal(clearStop.mock.callCount(), 0, 'B cannot clear C\'s Stop label')
  assert.deepEqual([f.session._stopMarkerArmed, f.session._turnResultEmitted, f.session._stopRequestedThisTurn], stopSnapshot)
  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 0, 'B cannot end C with a stopped notice')
  assert.equal(f.session._outgoingQueue.length, 1, 'C retains its queue')
  f.session.clearOutgoingQueue()
  verifications[1](false)
  await cDone
  assert.equal(f.session._isBusy, false)
  assert.deepEqual(f.events.map(e => e.name), ['stopped'], 'C refused, so B is still owed one notice')
  assert.equal(f.session._owedStopNotice, false)

  const refused = f.send('D', { admitAtFlush: () => false })
  verifications[2](false)
  await refused
  assert.deepEqual(f.events.map(e => e.name), ['stopped'], 'later refusals do not repeat the notice')
  assert.equal(f.calls, 0)
})

it('an admitted successor retires the Stop owed by a throwing busy release (#10312)', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const failure = new Error('busy release failed')
  const rejected = assert.rejects(f.send('B'), err => err === failure)
  f.session.markStopRequested()
  await f.session.interrupt()
  let cDone
  f.session.once('turn_state', ({ active }) => {
    assert.equal(active, false)
    cDone = f.send('C')
    throw failure
  })
  verifications[0](false)
  await rejected
  assert.equal(f.session._isBusy, true)
  assert.deepEqual(f.events, [])
  assert.equal(f.session._owedStopNotice, true, 'the notice stays pending until C is admitted')
  verifications[1](false)
  await until(() => f.calls === 1)
  assert.equal(f.session._owedStopNotice, false, 'C now owns the turn')
  assert.equal(f.session._isBusy, true)
  f.endA.release() // C is the first query in this fixture.
  await cDone
  assert.equal(f.session._isBusy, false)
  assert.deepEqual(f.events.filter(e => e.name === 'result').map(e => e.turnOutcome), ['completed'])
  assert.equal(f.events.some(e => e.name === 'stopped'), false)
})

it('a throwing synthetic result listener still allows stopped to dispatch once per Stop (#10312)', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  for (const label of ['B', 'C']) {
    const failure = new Error('synthetic result failed')
    const rejected = assert.rejects(f.send(label), err => err === failure)
    f.session.markStopRequested()
    await f.session.interrupt()
    f.session.once('result', () => { throw failure })
    verify(false)
    await rejected
    assert.deepEqual(f.events.map(e => e.name), ['result', 'stopped'])
    assert.equal(f.events[0].turnOutcome, 'stopped_before_output')
    assert.equal(f.session._isBusy, false)
    assert.equal(f.session._owedStopNotice, false)
    f.events.length = 0
  }
  assert.equal(f.calls, 0)
})

it('a throwing stopped listener during recovery cannot hide the original result failure (#10312)', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const resultFailure = new Error('synthetic result failed')
  const stoppedFailure = new Error('stopped failed')
  const rejected = assert.rejects(f.send('B'), err => {
    assert.equal(err.cause, resultFailure)
    assert.deepEqual(err.errors, [resultFailure, stoppedFailure])
    return true
  })
  f.session.markStopRequested()
  await f.session.interrupt()
  f.session.once('result', () => { throw resultFailure })
  f.session.once('stopped', () => { throw stoppedFailure })
  verify(false)
  await rejected
  assert.deepEqual(f.events.map(e => e.name), ['result', 'stopped'])
  assert.equal(f.session._owedStopNotice, false)
  assert.equal(f.session._isBusy, false)
})

for (const [first, second] of [['turn_state', 'result'], ['result', 'stopped']]) {
  it(`finishes Stop and flushes once when ${first} then ${second} listeners throw (#10312)`, async (t) => {
    const f = lateTerminalFixture(t)
    holdVerification = true
    const failure = new Error(first)
    const recoveryFailure = new Error(second)
    const rejected = assert.rejects(f.send('B'), err => {
      assert.equal(err.cause, failure)
      assert.deepEqual(err.errors, [failure, recoveryFailure])
      return true
    })
    f.session.markStopRequested()
    await f.session.interrupt()
    const admissions = []
    const send = id => f.send(id, {
      clientMessageId: id,
      onInputAdmission: ({ status }) => admissions.push([id, status]),
    })
    await send('C')
    const dequeue = mock.method(f.session, 'dequeueNextOutgoing')
    const flushed = []
    f.session.on('message_dequeued', ({ clientMessageId, reason }) => {
      flushed.push([clientMessageId, reason])
      if (clientMessageId === 'C') send('D') // reentrant input waits behind C
    })
    f.session.once(first, () => { throw failure })
    f.session.once(second, () => { throw recoveryFailure })
    holdVerification = false
    verify(false)
    await rejected

    assert.deepEqual(f.events.map(e => e.name), ['result', 'stopped'])
    assert.equal(f.events[0].turnOutcome, 'stopped_before_output')
    assert.equal(f.session._owedStopNotice, false)
    assert.equal(dequeue.mock.callCount(), 1, 'cleanup flushes C once')
    await until(() => f.calls === 1)
    assert.deepEqual(flushed, [['C', 'flush']])
    assert.deepEqual(admissions, [['C', 'queued'], ['D', 'queued'], ['C', 'accepted']])
    f.endA.release() // C owns the first query, D the second.
    await until(() => f.calls === 2)
    f.endB.release()
    await until(() => f.session._liveTurnIds.size === 0)
    assert.deepEqual(flushed, [['C', 'flush'], ['D', 'flush']])
    assert.deepEqual(admissions.filter(([, status]) => status === 'accepted'), [['C', 'accepted'], ['D', 'accepted']])
    assert.equal(f.calls, 2)
    assert.equal(f.session._isBusy, false)
    assert.equal(f.events.filter(e => e.name === 'stopped').length, 1)
  })
}

for (const admitted of [false, true]) {
  it(`leaves a successor started by a throwing recovery listener in charge (admitted=${admitted})`, async (t) => {
    const f = lateTerminalFixture(t)
    holdVerification = true
    const failure = new Error('busy release failed')
    const recoveryFailure = new Error('result failed')
    const rejected = assert.rejects(f.send('B'), err => {
      assert.equal(err.cause, failure)
      assert.deepEqual(err.errors, [failure, recoveryFailure])
      return true
    })
    f.session.markStopRequested()
    await f.session.interrupt()
    let cDone
    f.session.once('turn_state', () => { throw failure })
    f.session.once('result', () => {
      cDone = f.send('C', { admitAtFlush: () => admitted })
      throw recoveryFailure
    })
    verify(false)
    await rejected
    assert.equal(f.session._isBusy, true)
    assert.equal(f.session._claimOwner, f.session._claimSeq)
    assert.equal(f.session._owedStopNotice, true)
    assert.deepEqual(f.events.map(e => e.name), ['result'])

    verifications[1](false)
    f.endA.release()
    await cDone
    assert.equal(f.calls, admitted ? 1 : 0)
    assert.equal(f.events.filter(e => e.name === 'stopped').length, admitted ? 0 : 1)
    assert.equal(f.events.filter(e => e.turnOutcome === 'stopped_before_output').length, 1)
    assert.equal(f.session._owedStopNotice, false)
    assert.equal(f.session._isBusy, false)
  })
}

it('a throwing stopped listener ends the claim only once', async (t) => {
  const f = lateTerminalFixture(t)
  holdVerification = true
  const bDone = f.send('B')
  const rejected = assert.rejects(bDone, { message: 'stopped listener failed' })
  await until(() => verifications.length === 1)
  const clearStop = mock.method(f.session._permissions, 'clearUserStopInFlight')
  f.session.on('stopped', () => { throw new Error('stopped listener failed') })
  f.session.markStopRequested()
  await f.session.interrupt()
  const clearsBeforeEnd = clearStop.mock.callCount()
  verify(false)
  await rejected

  assert.equal(f.events.filter((e) => e.name === 'stopped').length, 1, 'a thrown listener must not re-emit stopped')
  assert.deepEqual(f.events.map(e => e.name), ['result', 'stopped'])
  assert.equal(f.session._owedStopNotice, false)
  assert.equal(clearStop.mock.callCount() - clearsBeforeEnd, 1, 'claim cleanup runs once')
  assert.equal(f.session._pendingDecisions.size, 0)
  assert.equal(f.session._isBusy, false)
  assert.equal(f.calls, 0)
})

it('a newer claim taking ownership during the flush keeps its Stop bookkeeping', async (t) => {
  const f = lateTerminalFixture(t)
  const aDone = f.send('A')
  await until(() => f.session._turnOutputSeen)
  const aId = f.session._currentMessageId
  f.session._handleHardTimeout(aId, true)
  f.events.length = 0
  holdVerification = true
  const bDone = f.send('B')
  await until(() => verifications.length === 1)
  f.endA.release()
  await until(() => f.session._pendingTurnTerminals.size === 1)
  f.session.markStopRequested()
  await f.session.interrupt()

  let cDone
  f.session.on('result', (event) => {
    if (event.declarationTurnId !== aId) return
    f.session._isBusy = false // The terminal listener starts a new provisional claim.
    cDone = f.send('C')
  })
  verifications[0](false)
  await Promise.all([aDone, bDone])
  assert.equal(verifications.length, 2, 'C claimed during A\'s flush')
  assert.equal(f.session._pendingDecisions.size, 1)
  assert.equal(f.session._turnResultEmitted, false, 'C reset terminal tracking')
  assert.equal(f.session._stopMarkerMinted, false)
  assert.equal(f.session._stopMarkerArmed, false, 'B\'s Stop marker must not leak into C')
  assert.equal(f.session._isBusy, true)
  f.session.markStopRequested()
  await f.session.interrupt()
  verifications[1](false)
  await cDone
  assert.equal(f.calls, 1, 'C was stopped before starting a query')
})

for (const failure of ['verification', 'admission']) {
  it(`${failure} throwing releases the claim and delivers A's held terminal`, async (t) => {
    const f = lateTerminalFixture(t)
    const aDone = f.send('A')
    await until(() => f.session._turnOutputSeen)
    const aId = f.session._currentMessageId
    f.session._handleHardTimeout(aId, true)
    f.events.length = 0
    holdVerification = true
    const bDone = f.send('B')
    const rejected = assert.rejects(bDone, { message: 'claim failed' })
    await until(() => verify !== null)
    f.endA.release()
    await until(() => f.session._pendingTurnTerminals.size === 1)
    if (failure === 'verification') rejectVerification(new Error('claim failed'))
    else {
      f.session._admitPreparedSend = () => { throw new Error('claim failed') }
      verify(false)
    }
    await rejected
    await settle()
    assert.equal(f.session._pendingDecisions.size, 0)
    assert.equal(f.session._pendingTurnTerminals.size, 0, 'a thrown precondition must settle A without another send')
    assert.equal(f.session._isBusy, false, 'a thrown precondition releases busy')
    await aDone
    const results = f.events.filter((e) => e.name === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].declarationTurnId, aId)
    assert.equal(results[0].cost, 0.03)
  })
}

describe('terminal ownership while a successor verifies its folder (#10086)', () => {
  for (const terminal of ['result', 'throw']) {
    for (const verdict of ['refused', 'admitted']) {
      for (const [order, earlierStop] of [
        ['A first', false], ['A first', true],
        ['verdict first', false], ['verdict first', true],
      ]) {
        it(`${terminal}, B ${verdict}, ${order}, earlier Stop ${earlierStop}`, async (t) => {
          holdVerification = false
          verify = null
          const session = new SdkSession({ cwd: '/tmp' })
          session._fetchSupportedModels = () => {}
          const traffic = gate()
          const endA = gate()
          const endB = gate()
          let calls = 0
          let terminalReached = false
          session._callQuery = () => {
            const index = calls++
            const gen = (async function* () {
              yield init
              if (index === 0) {
                yield delta
                await traffic.promise
                yield delta
                yield lateTool
                await endA.promise
                terminalReached = true
                if (terminal === 'throw') throw new Error('A claim-window failure')
                yield result(0.03)
              } else {
                await endB.promise // B has no output before its Stop.
                yield result(0.04, true)
              }
            })()
            return { [Symbol.asyncIterator]: () => gen, interrupt: async () => {}, close: () => {} }
          }
          const events = []
          for (const name of ['stream_start', 'stream_end', 'result', 'late_turn_cost', 'error', 'stopped', 'tool_start', 'tool_result']) {
            session.on(name, (data) => events.push({ name, ...data }))
          }
          let aDone
          let bDone
          t.after(async () => {
            session.destroy()
            verify?.(false)
            traffic.release()
            endA.release()
            endB.release()
            await Promise.all([aDone, bDone])
          })
          aDone = session.sendMessage('A')
          await until(() => events.some((e) => e.name === 'stream_start'))
          const aId = session._currentMessageId
          if (earlierStop) {
            session.markStopRequested()
            await session.interrupt()
          }
          session._handleHardTimeout(aId, true)
          assert.equal(session._isBusy, false, 'A hard timeout releases busy without a result')
          assert.equal(events.filter((e) => e.name === 'result').length, 0)
          const afterTimeout = events.length

          holdVerification = true
          const admit = session._admitPreparedSend.bind(session)
          session._admitPreparedSend = (options) => verdict === 'admitted' && admit(options)
          bDone = session.sendMessage('B')
          await until(() => verify !== null)
          assert.notEqual(session._claimOwner, session._turnSeq, 'B only holds a provisional claim')
          session.sendMessage('C')
          assert.equal(session._outgoingQueue.length, 1)
          traffic.release()
          await until(() => events.some((e) => e.name === 'tool_start' && e.toolUseId === 'a-late-tool'))
          assert.equal(session._turnOutputSeen, true, 'A traffic reached output tracking during the claim')

          if (order === 'A first') {
            endA.release()
            await until(() => terminalReached)
            await settle()
            assert.equal(events.slice(afterTimeout).filter((e) => ['result', 'late_turn_cost', 'stream_end', 'error'].includes(e.name)).length, 0,
              'terminal disposition waits for the provisional claim to resolve')
          }
          assert.equal(calls, 1, 'no early C or B query during verification')
          assert.equal(session._outgoingQueue.length, 1, 'C stays queued until the verdict')
          // Keep C through refusal cleanup: it must not overtake A's terminal.
          if (verdict === 'admitted') session.clearOutgoingQueue()
          verify(false) // Folder settings are disallowed; admission is decided separately.
          await until(() => verdict === 'admitted' ? calls === 2 : !session._isBusy)

          let bId
          if (verdict === 'admitted') {
            bId = session._currentMessageId
            assert.notEqual(bId, aId)
            const outputAtAdmission = session._turnOutputSeen
            const toolsAtAdmission = [...session._inFlightToolStarts.keys()]
            session.markStopRequested()
            await session.interrupt()
            endA.release()
            await aDone
            const beforeBEnd = events.slice(afterTimeout)
            assert.equal(beforeBEnd.filter((e) => e.name === 'result').length, 0, "A cannot consume B's live notice")
            assert.equal(beforeBEnd.filter((e) => e.name === 'stream_end' || e.name === 'error').length, 0, "A cannot end or report an error into B")
            assert.equal(session._isBusy, true)
            assert.equal(session._currentMessageId, bId)
            assert.equal(session._turnResultEmitted, false)
            assert.equal(session._stopMarkerArmed, true, "A leaves B's Stop marker armed")
            assert.equal(session._stopRequestedThisTurn, true, "A leaves B's Stop request intact")
            assert.equal(outputAtAdmission, false, 'B starts tracking output at admission')
            assert.deepEqual(toolsAtAdmission, [], 'A tool starts do not carry into B')
            endB.release()
            await bDone
            const results = events.filter((e) => e.name === 'result')
            assert.equal(results.length, 1, 'one live notice, from B alone')
            assert.equal(results[0].declarationTurnId, bId)
            assert.equal(results[0].turnOutcome, 'stopped_before_output')
            assert.equal(results[0].endedByStop, undefined, 'A cannot turn B into a Stop after output')
            assert.equal(events.filter((e) => e.name === 'stopped').length, 1)
            assert.equal(results[0].cost, 0.04, 'B spend is reported by its only result')
          } else {
            endA.release()
            await Promise.all([aDone, bDone])
            await until(() => session._outgoingQueue.length === 0 && !session._hasStartingClaim())
            assert.equal(calls, 1, 'refused B and queued C never start a query')
            const ended = events.slice(afterTimeout)
            if (terminal === 'result') {
              const results = ended.filter((e) => e.name === 'result')
              assert.equal(results.length, 1, 'A gets exactly one client-visible result after refusal')
              assert.equal(results[0].declarationTurnId, aId)
              assert.equal(results[0].cost, 0.03)
              assert.equal(ended.filter((e) => e.name === 'late_turn_cost').length, 0)
            } else if (earlierStop) {
              const stopped = ended.filter((e) => e.name === 'stopped')
              assert.equal(stopped.length, 1, 'A acknowledges its earlier Stop once')
              assert.equal(stopped[0].declarationTurnId, aId)
              assert.equal(ended.filter((e) => e.name === 'error' || e.name === 'result').length, 0,
                'the timeout was A\'s error; its stopped query invents no result or error')
            } else {
              const errors = ended.filter((e) => e.name === 'error')
              assert.equal(errors.length, 1, 'A gets exactly one terminal error after refusal')
              assert.equal(errors[0].declarationTurnId, aId)
              assert.ok(errors[0].message.includes('A claim-window failure'))
              assert.equal(ended.filter((e) => e.name === 'result').length, 0)
            }
          }
          const lifecycle = events.filter((e) =>
            ['stream_start', 'stream_end', 'error', 'result', 'late_turn_cost', 'stopped'].includes(e.name))
          const terminalSequence = verdict === 'admitted'
            ? (terminal === 'result' ? ['late_turn_cost'] : [])
            : terminal === 'result' ? ['result'] : [earlierStop ? 'stopped' : 'error']
          assert.deepEqual(lifecycle.map((e) => [e.name, e.messageId || e.declarationTurnId || null]), [
            ...['stream_start', 'stream_end', 'error', ...terminalSequence].map((name) => [name, aId]),
            // B has no streamed output. Its billed result acknowledges its Stop.
            ...(bId ? [['result', bId], ['stopped', null]] : []),
          ], 'complete lifecycle: A ends its stream once; terminal events and spend stay with their turn')
          const billed = events.filter((e) => (e.name === 'result' || e.name === 'late_turn_cost') && e.cost === 0.03)
          assert.equal(billed.length, terminal === 'result' ? 1 : 0, 'A provider spend is counted exactly once; throws invent no spend')
          if (billed.length) assert.equal(billed[0].declarationTurnId, aId, 'spend belongs to A')
        })
      }
    }
  }
})

it('a refused claim waits for A\'s slow error classification before releasing queued C', async (t) => {
  holdVerification = false
  verify = null
  const session = new SdkSession({ cwd: '/tmp' })
  session._fetchSupportedModels = () => {}
  const endA = gate()
  const classification = gate()
  const endC = gate()
  let calls = 0
  let threw = false
  let classifying = false
  const trace = []
  session._classifyContainerFailure = async () => {
    classifying = true
    await classification.promise
    return null
  }
  session._callQuery = () => {
    const index = calls++
    trace.push(index === 0 ? 'A query' : 'C query')
    return (async function* () {
      yield init
      if (index === 0) {
        yield delta
        await endA.promise
        threw = true
        throw new Error('A slow-classified failure')
      }
      await endC.promise
      yield result(0.04)
    })()
  }
  session.on('error', (e) => trace.push(e.message))
  let aDone
  let bDone
  t.after(async () => {
    session.destroy()
    verify?.(false)
    endA.release()
    classification.release()
    endC.release()
    await Promise.all([aDone, bDone])
  })
  aDone = session.sendMessage('A')
  await until(() => session._turnOutputSeen)
  session._handleHardTimeout(session._currentMessageId, true)
  holdVerification = true
  const admit = session._admitPreparedSend.bind(session)
  let refuseB = true
  session._admitPreparedSend = (options) => {
    if (!refuseB) return admit(options)
    refuseB = false
    return false
  }
  bDone = session.sendMessage('B')
  await until(() => verify !== null)
  session.sendMessage('C')
  endA.release()
  await until(() => threw)
  await settle()
  holdVerification = false // C can admit immediately once it leaves the queue.
  verify(false)
  await until(() => classifying || calls === 2)
  await settle()
  assert.equal(calls, 1, 'C cannot overtake A\'s pending terminal classification after B refuses')
  assert.equal(session._isBusy, true, 'busy protects the terminal disposition until classification completes')
  classification.release()
  await Promise.all([aDone, bDone])
  await until(() => calls === 2)
  assert.ok(trace.indexOf('A slow-classified failure') < trace.indexOf('C query'), 'A reports its failure before C starts')
  assert.equal(trace.filter((e) => e === 'A slow-classified failure').length, 1)
  endC.release()
  await until(() => session._liveTurnIds.size === 0)
})
