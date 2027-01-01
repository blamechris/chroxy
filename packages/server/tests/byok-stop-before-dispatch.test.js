import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeByokSession } from '../src/byok-session.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const stoppedAdmission = {
  status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
  reason: 'stopped_before_dispatch', message: 'The turn was stopped before it was sent.',
}

function harness(tc) {
  const session = new ClaudeByokSession({ cwd: '/tmp' })
  session._processReady = true
  const calls = []
  session._client = { messages: { stream: ({ messages }, { signal }) => {
    calls.push(messages.map(message => ({ ...message })))
    return {
      async *[Symbol.asyncIterator]() {
        if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      },
      async finalMessage() {
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: {} }
      },
    }
  } } }
  let release, reject
  const expansion = new Promise((resolve, fail) => { release = resolve; reject = fail })
  let gets = 0
  session._mcpFleet = {
    prompts: [{ name: 'mcp__stub__slow' }],
    getPrompt: () => { gets++; return expansion },
    anthropicTools: [],
    destroy: async () => {},
  }
  const events = []
  for (const name of ['stopped', 'error', 'result', 'message', 'stream_start']) {
    session.on(name, data => events.push({ name, data }))
  }
  tc.after(() => session.destroy())
  return { session, calls, events, reject, gets: () => gets,
    release: () => release({ messages: [{ role: 'user', content: { type: 'text', text: 'expanded' } }] }),
  }
}

function stop(session, cascaded) {
  if (!cascaded) {
    session.markStopRequested()
    session._permissions.markUserStopInFlight()
  }
  session.interrupt({ cascaded })
}

for (const cascaded of [false, true]) {
  it(`Stop during prompts/get prevents dispatch (cascaded=${cascaded})`, async tc => {
    const h = harness(tc)
    const admissions = []
    let checks = 0
    const pending = h.session.sendMessage('/mcp__stub__slow', [], {
      onInputAdmission: a => admissions.push(a),
      isAuthorized: () => { checks++; return true },
      admitAtFlush: () => { checks++; return true },
    })
    assert.equal(h.gets(), 1, 'premise: real prompts/get is pending')
    assert.equal(h.session.isRunning, true)
    stop(h.session, cascaded)
    // Other terminal paths can consume this flag. The per-turn record must survive.
    h.session._consumeIntentionalStop()
    h.release()
    await pending
    assert.equal(h.calls.length, 0, 'a stopped expansion must never call the API')
    assert.equal(checks, 2, 'authorization and admission are rechecked after preparation')
    assert.deepEqual(admissions, [stoppedAdmission])
    assert.deepEqual(h.events.map(e => e.name), ['stopped'], 'one quiet Stop; no marker, history result, error or stream')
    assert.deepEqual(h.session._history, [])
    assert.equal(h.session.isRunning, false)
    assert.equal(h.session._permissions.isUserStopInFlight(), false)
    assert.equal(h.session._consumeIntentionalStop(), false)
    assert.equal(h.session._stopRequestedThisTurn, false)
    await h.session.sendMessage('next')
    assert.equal(h.calls.length, 1, 'the following turn still dispatches')
    assert.equal(h.events.filter(e => e.name === 'stopped').length, 1)
  })
}

it('a stopped dequeued MCP expansion releases the next queued input', async tc => {
  const h = harness(tc)
  const admissions = []
  h.session.enqueueOutgoingMessage({ prompt: '/mcp__stub__slow', sendOptions: {
    clientMessageId: 'slow', onInputAdmission: a => admissions.push(a),
  } })
  h.session.enqueueOutgoingMessage({ prompt: 'follow-up', sendOptions: { clientMessageId: 'next' } })
  h.session.dequeueNextOutgoing()
  await tick()
  assert.equal(h.gets(), 1)
  stop(h.session, false)
  h.release()
  await tick()
  await tick()
  assert.deepEqual(admissions, [stoppedAdmission])
  assert.deepEqual(h.calls.map(messages => messages[0].content), ['follow-up'])
  assert.equal(h.session._outgoingQueue.length, 0)
  assert.equal(h.session.isRunning, false)
  assert.equal(h.events.filter(e => e.name === 'stopped').length, 1)
})

it('Stop also wins when the pending MCP expansion fails', async tc => {
  const h = harness(tc)
  const admissions = []
  const pending = h.session.sendMessage('/mcp__stub__slow', [], { onInputAdmission: a => admissions.push(a) })
  stop(h.session, false)
  h.reject(new Error('expansion failed after Stop'))
  await pending
  assert.deepEqual(admissions, [stoppedAdmission])
  assert.deepEqual(h.events.map(e => e.name), ['stopped'])
  assert.equal(h.calls.length, 0)
  assert.equal(h.session.isRunning, false)
})

it('Stop without a pre-dispatch await still aborts the dispatched stream', async tc => {
  const h = harness(tc)
  const admissions = []
  h.session.once('stream_start', () => stop(h.session, false))
  await h.session.sendMessage('plain text', [], { onInputAdmission: a => admissions.push(a) })
  assert.equal(h.gets(), 0)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(admissions, [{ status: 'accepted', delivery: 'dispatch_started' }])
  assert.equal(h.events.filter(e => e.name === 'stopped').length, 1)
  assert.equal(h.events.filter(e => e.name === 'error').length, 0)
  assert.equal(h.session.isRunning, false)
  assert.equal(h.session._permissions.isUserStopInFlight(), false)
})
