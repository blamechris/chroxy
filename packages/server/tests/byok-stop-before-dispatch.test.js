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
  for (const name of ['stopped', 'error', 'result', 'message', 'stream_start', 'stream_end']) {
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
    assert.equal(checks, 0, 'Stop takes precedence over authorization and admission after preparation')
    assert.deepEqual(admissions, [stoppedAdmission])
    assert.deepEqual(h.events.map(e => e.name), ['stream_end', 'result', 'stopped'])
    assert.equal(h.events.find(e => e.name === 'result').data.interrupted, true)
    assert.equal(h.events.find(e => e.name === 'result').data.turnOutcome, cascaded ? undefined : 'stopped_before_output')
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
  assert.deepEqual(h.events.map(e => e.name), ['stream_end', 'result', 'stopped'])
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

// D2/D8: a Stop owns the turn even when its sender/admission is revoked during
// prompts/get. Input queued after Stop must still be delivered.
for (const refusal of ['authorization', 'admission']) {
  it(`Stop wins over post-expansion ${refusal} refusal and drains input queued after Stop`, async tc => {
    const h = harness(tc)
    const admissions = []
    const pending = h.session.sendMessage('/mcp__stub__slow', [], {
      isAuthorized: () => refusal !== 'authorization',
      admitAtFlush: () => false,
      onInputAdmission: a => admissions.push(a),
    })
    stop(h.session, false)
    h.session.enqueueOutgoingMessage({ prompt: 'after Stop', sendOptions: { clientMessageId: 'next' } })
    h.release()
    await pending
    await tick()
    await tick()
    assert.deepEqual(admissions, [stoppedAdmission])
    assert.equal(h.events.filter(e => e.name === 'stopped').length, 1)
    assert.equal(h.events.filter(e => e.name === 'error').length, 0)
    assert.equal(h.events.filter(e => e.name === 'message').length, 0, 'no MCP expansion marker')
    assert.deepEqual(h.calls.map(messages => messages[0].content), ['after Stop'])
    assert.equal(h.session._outgoingQueue.length, 0)
    assert.equal(h.session.isRunning, false)
    assert.equal(h.session._intentionalStop, false)
    assert.equal(h.session._stopRequestedThisTurn, false)
    assert.ok(!JSON.stringify(h.session._history).includes('expanded'), 'unsent expansion never enters history')
  })
}

// D7: use the real parent agent loop, not just a detached _executeTaskTool call,
// so the test also proves the parent returns to idle and releases the child.
it('cancelling a Task child during inherited prompts/get settles the parent turn', async tc => {
  const h = harness(tc)
  h.session.setPermissionMode('auto')
  const taskBlock = { type: 'tool_use', id: 'task-slow', name: 'Task', input: { prompt: '/mcp__stub__slow', description: 'slow Task' } }
  let rounds = 0
  h.session._client.messages.stream = () => {
    rounds++
    assert.ok(rounds <= 2, 'the cancelled child never dispatches')
    return {
      async *[Symbol.asyncIterator]() {},
      async finalMessage() {
        return { stop_reason: rounds === 1 ? 'tool_use' : 'end_turn',
          content: rounds === 1 ? [taskBlock] : [{ type: 'text', text: 'finished' }], usage: {} }
      },
    }
  }
  let settled = false
  const turn = h.session.sendMessage('delegate a Task').then(() => { settled = true })
  await tick()
  assert.equal(h.gets(), 1, 'real inherited prompts/get is pending')
  const child = h.session._subagentSessions.get('task-slow')
  assert.ok(child)
  const results = []
  h.session.on('tool_result', data => results.push(data))
  assert.deepEqual(await h.session.cancelActivity('task-slow'), { ok: true })
  h.release()
  await tick()
  await tick()
  assert.equal(settled, true, 'parent Task must settle after early child Stop')
  await turn
  assert.equal(h.session.isRunning, false)
  assert.equal(h.session._subagentSessions.size, 0)
  assert.equal(h.session._activeAgents.size, 0)
  assert.equal(child.listenerCount('result'), 0)
  assert.equal(child.isRunning, false)
  assert.equal(rounds, 2, 'only the parent dispatches')
  assert.equal(results.length, 1)
  assert.equal(results[0].isError, true)
  assert.equal(results[0].terminatedReason, 'parent_stop')
  assert.deepEqual(child._history, [])
})
