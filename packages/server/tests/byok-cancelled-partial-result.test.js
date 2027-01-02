import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import { ClaudeByokSession } from '../src/byok-session.js'

const PARTIAL = 'Work so far, still unfinished.'
const USAGE = { input_tokens: 10, output_tokens: 5 }

function stream(phase, cut = () => {}) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } }
      if (phase !== 'tools') await cut()
      if (phase === 'stream') throw new APIUserAbortError()
    },
    async finalMessage() {
      return {
        stop_reason: phase === 'tools' ? 'tool_use' : 'end_turn',
        content: [{ type: 'text', text: PARTIAL }, ...(phase === 'tools' ? [
          { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/example.txt' } },
        ] : [])],
        usage: USAGE,
      }
    },
  }
}

function sessionFor(t) {
  const session = new ClaudeByokSession({ cwd: '/tmp', mcpConfigPath: null })
  session.setPermissionMode('auto')
  t.after(() => session.destroy())
  return session
}

function cancel(session, reason) {
  if (reason === 'session_teardown') return session.destroy()
  session.interrupt({ cascaded: reason === 'parent_stop' })
}

// Observe emissions even after destroy removes listeners. The separate Task
// listener-removal hang is #10250/#10257, outside this regression's scope.
function capture(session) {
  const events = []
  const emit = session.emit.bind(session)
  session.emit = (name, payload) => {
    events.push({ name, payload })
    // An error emitted after teardown has no EventEmitter listener left.
    if (name === 'error' && session.listenerCount('error') === 0) return false
    return emit(name, payload)
  }
  return events
}

for (const phase of ['stream', 'tools', 'final message']) {
  for (const reason of ['user_stop', 'parent_stop', 'session_teardown']) {
    it(`${phase}: cancelled partial reply carries ${reason}`, { timeout: 2000 }, async (t) => {
      const session = sessionFor(t)
      const events = capture(session)
      const cut = () => cancel(session, reason)
      session._client = { messages: { stream: () => stream(phase, cut) } }
      session._dispatchBuiltinTool = async () => {
        await cut()
        return { content: 'Tool output before cancellation', isError: true }
      }
      await session.start()
      await session.sendMessage('work')
      assert.equal(events.filter((e) => e.name === 'stream_delta').map((e) => e.payload.delta).join(''), PARTIAL)
      const terminal = events.filter((e) => e.name === 'result' || e.name === 'error')
      assert.equal(terminal.length, 1, 'one terminal outcome')
      const outcome = terminal[0].payload
      assert.equal(outcome.terminatedReason, reason)
      if (terminal[0].name === 'result') {
        assert.equal(outcome.interrupted, true)
        assert.notEqual(outcome.turnOutcome, 'completed')
      } else {
        assert.equal(outcome.code, 'ABORT')
      }
    })
  }
}

describe('Task never promotes a cancelled child\'s partial reply to success (#10251)', () => {
  for (const phase of ['stream', 'tools', 'final message']) {
    for (const reason of ['user_stop', 'parent_stop']) {
      it(`${phase}: child ${reason} reaches parent event and model history`, { timeout: 2000 }, async (t) => {
        const parent = sessionFor(t)
        const events = capture(parent)
        let child
        const register = parent._subagentSessions.set.bind(parent._subagentSessions)
        parent._subagentSessions.set = (id, value) => {
          child = value
          child._dispatchBuiltinTool = async () => {
            cancel(child, reason)
            return { content: 'Interrupted tool', isError: true }
          }
          return register(id, value)
        }
        parent._client = { messages: { stream: () => stream(phase, () => cancel(child, reason)) } }
        const history = await parent._executeToolBlock({
          block: { type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'work' } },
          messageId: 'parent', decision: { behavior: 'allow' },
        })
        const results = events.filter((e) => e.name === 'tool_result' && e.payload.toolUseId === 'task')
        assert.equal(results.length, 1)
        assert.equal(history.is_error, true, 'a partial reply is not a successful Task')
        assert.equal(results[0].payload.isError, true)
        assert.equal(results[0].payload.terminatedReason, reason)
        assert.equal(history.content, results[0].payload.result)
        assert.ok(history.content.includes(PARTIAL), 'partial assistant text is kept')
        assert.ok(/partial/i.test(history.content), 'the parent model is told the text is partial')
        assert.equal('terminatedReason' in history, false, 'event metadata stays out of API blocks')
        assert.equal(parent._subagentSessions.size, 0)
        assert.equal(parent._activeAgents.size, 0)
        if (phase !== 'stream') assert.deepEqual(parent._subagentUsageThisTurn, { ...USAGE, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
      })
    }
  }

  it('a provider failure racing parent Stop retains its diagnostic', { timeout: 2000 }, async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    parent._isBusy = true
    parent._abortController = new AbortController()
    parent._client = { messages: { stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } }
        parent.interrupt()
        throw Object.assign(new Error('provider temporarily unavailable'), { status: 500 })
      },
      async finalMessage() { throw new Error('failed stream must not finish') },
    }) } }
    const result = await parent._executeToolBlock({
      block: { type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'work' } },
      messageId: 'parent', decision: { behavior: 'allow' },
    })
    assert.equal(result.is_error, true)
    assert.ok(result.content.includes('provider temporarily unavailable'), 'the upstream failure is still reported')
    assert.equal(events.find((e) => e.name === 'tool_result' && e.payload.toolUseId === 'task').payload.terminatedReason, 'user_stop')
  })

  // Runs a Task whose child streams PARTIAL, is cut by `cut(parent, child)`, then
  // hits `failure` from the pending stream.
  async function runCutThenFail(t, { cut, failure }) {
    const parent = sessionFor(t)
    const events = capture(parent)
    parent._isBusy = true
    parent._abortController = new AbortController()
    let release
    const gate = new Promise((r) => { release = r })
    parent._client = { messages: { stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } }
        await gate
        if (failure) throw failure
        throw new APIUserAbortError()
      },
      async finalMessage() { throw new Error('cancelled stream must not finish') },
    }) } }
    const task = parent._executeToolBlock({
      block: { type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'work' } },
      messageId: 'parent', decision: { behavior: 'allow' },
    })
    await new Promise((r) => setTimeout(r, 20))
    const child = parent._subagentSessions.get('task')
    const pending = cut(parent, child)
    release()
    const result = await task
    await pending
    const emitted = events.filter((e) => e.name === 'tool_result' && e.payload.toolUseId === 'task')
    assert.equal(emitted.length, 1, 'exactly one tool_result')
    return { result, event: emitted[0].payload }
  }
  const http500 = () => Object.assign(new Error('provider temporarily unavailable'), { status: 500 })

  it('a provider error is kept when an early destroy wins the race', { timeout: 3000 }, async (t) => {
    const { result, event } = await runCutThenFail(t, {
      failure: http500(),
      cut: (parent, child) => { parent.interrupt(); return child.destroy() },
    })
    assert.equal(result.is_error, true)
    assert.ok(result.content.includes('provider temporarily unavailable'), 'provider diagnostic survives destroy')
    assert.ok(result.content.includes(PARTIAL))
    assert.equal(event.terminatedReason, 'user_stop')
  })

  it('an abort after a provider error keeps the provider error', { timeout: 3000 }, async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    parent._isBusy = true
    parent._abortController = new AbortController()
    parent._client = { messages: { stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } }
        throw http500()
      },
      async finalMessage() { throw new Error('failed stream must not finish') },
    }) } }
    const register = parent._subagentSessions.set.bind(parent._subagentSessions)
    parent._subagentSessions.set = (id, child) => {
      const emit = child.emit.bind(child)
      child.emit = (name, payload) => {
        const r = emit(name, payload)
        // The provider error has been reported; an ABORT error follows it.
        if (name === 'error' && payload?.code !== 'ABORT') {
          emit('error', { message: 'Interrupted by user', code: 'ABORT', terminatedReason: 'user_stop' })
        }
        return r
      }
      return register(id, child)
    }
    const result = await parent._executeToolBlock({
      block: { type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'work' } },
      messageId: 'parent', decision: { behavior: 'allow' },
    })
    assert.equal(result.is_error, true)
    assert.ok(result.content.includes('provider temporarily unavailable'), 'earlier provider error is kept')
    assert.equal(events.filter((e) => e.name === 'tool_result' && e.payload.toolUseId === 'task').length, 1)
  })

  it('the same parent Stop reads identically with and without an early destroy', { timeout: 3000 }, async (t) => {
    const plain = await runCutThenFail(t, { cut: (parent) => { parent.interrupt() } })
    const early = await runCutThenFail(t, { cut: (parent, child) => { parent.interrupt(); return child.destroy() } })
    assert.equal(early.event.terminatedReason, plain.event.terminatedReason)
    assert.equal(early.result.content, plain.result.content)
    assert.match(plain.result.content, /^Subagent terminated \(user_stop\)\./)
  })

  it('a non-fatal warning does not hide the real provider failure', { timeout: 3000 }, async (t) => {
    const { result } = await runCutThenFail(t, {
      failure: http500(),
      cut: (parent, child) => {
        child.emit('error', { message: 'Max tool rounds reached', code: 'MAX_TOOL_ROUNDS_REACHED', fatal: false })
        parent.interrupt()
      },
    })
    assert.ok(result.content.includes('provider temporarily unavailable'), 'real failure reported')
    assert.ok(!result.content.includes('Max tool rounds reached'), 'warning not reported as the failure')
  })

  it('Stop plus HTTP 500 reads identically with and without an early destroy', { timeout: 3000 }, async (t) => {
    const plain = await runCutThenFail(t, { failure: http500(), cut: (parent) => { parent.interrupt() } })
    const early = await runCutThenFail(t, { failure: http500(), cut: (parent, child) => { parent.interrupt(); return child.destroy() } })
    assert.equal(early.result.content, plain.result.content)
    assert.equal(early.event.terminatedReason, plain.event.terminatedReason)
    assert.match(plain.result.content, /^Subagent terminated \(user_stop\)\./)
    assert.ok(plain.result.content.includes(PARTIAL))
    assert.ok(plain.result.content.includes('Provider error: provider temporarily unavailable'))
  })

  it('a completed child still returns its text as success', async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    parent._client = { messages: { stream: () => stream('completed') } }
    const result = await parent._executeToolBlock({
      block: { type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'work' } },
      messageId: 'parent', decision: { behavior: 'allow' },
    })
    assert.equal(result.is_error, false)
    assert.equal(result.content, PARTIAL)
    assert.equal(events.find((e) => e.name === 'tool_result').payload.terminatedReason, undefined)
  })
})


// Exercise the real child turn; only the provider stream and tool IO are fake.
function configureTask(parent, configureChild = () => {}) {
  const register = parent._subagentSessions.set.bind(parent._subagentSessions)
  parent._subagentSessions.set = (id, child) => {
    configureChild(child)
    return register(id, child)
  }
}

function executeTask(parent, id = 'task') {
  return parent._executeToolBlock({
    block: { type: 'tool_use', id, name: 'Task', input: { prompt: 'work' } },
    messageId: 'parent', decision: { behavior: 'allow' },
  })
}

function taskResults(events) {
  return events.filter((e) => e.name === 'tool_result' && e.payload.toolUseId === 'task')
}

describe('A: Task non-fatal warnings (#10267)', () => {
  it('returns the summary after the real tool-round cap warning', { timeout: 3000 }, async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    const childEvents = []
    configureTask(parent, (child) => {
      child.on('error', (e) => childEvents.push(e))
      child._dispatchBuiltinTool = async () => ({ content: 'tool completed', isError: false })
    })
    let calls = 0
    parent._client = { messages: { stream: ({ tools }) => {
      calls++
      const summary = !tools?.length
      const content = summary ? [{ type: 'text', text: 'Completed summary.' }]
        : [{ type: 'tool_use', id: `read-${calls}`, name: 'Read', input: { file_path: '/tmp/example.txt' } }]
      return {
        async *[Symbol.asyncIterator]() {
          if (summary) yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Completed summary.' } }
        },
        async finalMessage() { return { stop_reason: summary ? 'end_turn' : 'tool_use', content, usage: USAGE } },
      }
    } } }
    const result = await executeTask(parent)
    assert.equal(calls, 26, '25 tool rounds and one summary round')
    assert.equal(childEvents.length, 1)
    assert.equal(childEvents[0].code, 'MAX_TOOL_ROUNDS_REACHED')
    assert.equal(childEvents[0].fatal, false)
    assert.equal(taskResults(events).length, 1)
    assert.equal(result.is_error, false)
    assert.equal(taskResults(events)[0].payload.isError, false)
    await t.test('the parent model and UI receive the summary plus warning note', () => {
      const expected = `Completed summary.\n\nNote: ${childEvents[0].message}`
      assert.equal(result.content, expected)
      assert.equal(taskResults(events)[0].payload.result, expected)
    })
    await t.test('the parent receives the non-fatal warning through its Task event', () => {
      const warnings = events.filter((e) => e.name === 'agent_event' && e.payload.type === 'warning')
      assert.equal(warnings.length, 1)
      assert.equal(warnings[0].payload.parentToolUseId, 'task')
      assert.deepEqual(warnings[0].payload.payload, childEvents[0])
      assert.ok(events.indexOf(warnings[0]) < events.indexOf(taskResults(events)[0]), 'warning arrives before the Task result')
    })
  })

  for (const [label, inputs, expected] of [
    ['an empty message uses the same fallback live and in the note', [
      { message: '', messageId: 'child' },
      { message: '   ' },
      {},
    ], ['subagent warning']],
    ['codes cannot hide matching text and empty codes deduplicate by message', [
      { code: 'LIMIT', message: 'Coded warning.' },
      { message: 'LIMIT' },
      { code: '', message: 'First.' },
      { code: '', message: 'Second.' },
      { message: 'First.' },
    ], ['Coded warning.', 'LIMIT', 'First.', 'Second.']],
  ]) {
    it(`${label} (#10405)`, { timeout: 2000 }, async (t) => {
      const parent = sessionFor(t)
      const events = capture(parent)
      configureTask(parent, (child) => {
        child.once('stream_delta', () => {
          for (const input of inputs) child.emit('error', Object.freeze({ fatal: false, ...input }))
        })
      })
      parent._client = { messages: { stream: () => stream('completed') } }
      const result = await executeTask(parent)
      const live = events.filter((e) => e.name === 'agent_event' && e.payload.type === 'warning')
      assert.deepEqual(live.map((e) => e.payload.payload.message), expected)
      assert.deepEqual(live[0].payload.payload, { fatal: false, ...inputs[0], message: expected[0] })
      const summary = [PARTIAL, ...expected.map((message) => `Note: ${message}`)].join('\n\n')
      assert.equal(result.is_error, false)
      assert.equal(result.content, summary)
      assert.deepEqual(taskResults(events).map((e) => e.payload.result), [summary])
    })
  }

  it('records and forwards each warning code once per Task', { timeout: 2000 }, async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    const warnings = [
      { message: 'First warning.', code: 'MAX_TOOL_ROUNDS_REACHED', fatal: false },
      { message: 'Repeated warning with different text.', code: 'MAX_TOOL_ROUNDS_REACHED', fatal: false },
      { message: 'Another warning.', code: 'OTHER_WARNING', fatal: false },
    ]
    configureTask(parent, (child) => {
      child.on('stream_delta', () => {
        for (const warning of warnings) child.emit('error', warning)
      })
    })
    parent._client = { messages: { stream: () => stream('completed') } }
    const result = await executeTask(parent)
    assert.equal(result.is_error, false)
    assert.equal(taskResults(events)[0].payload.isError, false)
    await t.test('the summary includes one note per distinct code', () => {
      const expected = `${PARTIAL}\n\nNote: First warning.\n\nNote: Another warning.`
      assert.equal(result.content, expected)
      assert.equal(taskResults(events)[0].payload.result, expected)
    })
    await t.test('forwarded warnings retain their payload and Task identity', () => {
      const forwarded = events.filter((e) => e.name === 'agent_event' && e.payload.type === 'warning')
      assert.deepEqual(forwarded.map((e) => e.payload), [warnings[0], warnings[2]].map((warning) => ({
        parentToolUseId: 'task', type: 'warning', payload: warning,
      })))
      assert.equal(events.some((e) => e.name === 'error'), false, 'warnings do not become parent failures')
    })
  })

  it('deduplicates uncoded warnings by message independently for sibling Tasks (#10274)', async (t) => {
    const parent = sessionFor(t)
    const events = capture(parent)
    configureTask(parent, (child) => {
      child.on('stream_delta', () => {
        for (const message of ['First warning.', 'Second warning.', 'First warning.']) {
          child.emit('error', { fatal: false, message })
        }
      })
    })
    parent._client = { messages: { stream: () => stream('completed') } }
    const ids = ['task-a', 'task-b']
    const results = await Promise.all(ids.map((id) => executeTask(parent, id)))
    for (const [index, id] of ids.entries()) {
      const warnings = events.filter((e) => e.name === 'agent_event' &&
        e.payload.parentToolUseId === id && e.payload.type === 'warning')
      assert.deepEqual(warnings.map((e) => e.payload.payload.message), ['First warning.', 'Second warning.'])
      const expected = `${PARTIAL}\n\nNote: First warning.\n\nNote: Second warning.`
      assert.equal(results[index].is_error, false)
      assert.equal(results[index].content, expected)
      const emitted = events.filter((e) => e.name === 'tool_result' && e.payload.toolUseId === id)
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0].payload.result, expected)
    }
  })

  it('a non-fatal warning does not mask a subsequent fatal error', { timeout: 2000 }, async (t) => {
    const parent = sessionFor(t)
    configureTask(parent, (child) => {
      child.on('stream_delta', () => child.emit('error', {
        message: 'tool-round warning', code: 'MAX_TOOL_ROUNDS_REACHED', fatal: false,
      }))
    })
    parent._client = { messages: { stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } }
        throw Object.assign(new Error('provider temporarily unavailable'), { status: 500 })
      },
      async finalMessage() { throw new Error('failed stream must not finish') },
    }) } }
    const result = await executeTask(parent)
    assert.equal(result.is_error, true)
    assert.equal(result.content, 'Subagent failed: provider temporarily unavailable')
  })
})

describe('B: Task summaries exclude thinking', () => {
  for (const interrupted of [true, false]) {
    for (const answer of [PARTIAL, '']) {
      it(`${interrupted ? 'interrupted' : 'completed'} child with ${answer ? 'thinking and text' : 'only thinking'}`, { timeout: 2000 }, async (t) => {
        const parent = sessionFor(t)
        const events = capture(parent)
        let child
        configureTask(parent, (value) => { child = value })
        const thought = 'thinking-only fixture'
        parent._client = { messages: { stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }
            yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thought } }
            yield { type: 'content_block_stop', index: 0 }
            if (answer) yield { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: answer } }
            if (interrupted) { child.interrupt(); throw new APIUserAbortError() }
          },
          async finalMessage() {
            return { stop_reason: 'end_turn', content: [
              { type: 'thinking', thinking: thought, signature: 'fixture' },
              ...(answer ? [{ type: 'text', text: answer }] : []),
            ], usage: USAGE }
          },
        }) } }
        const result = await executeTask(parent)
        assert.equal(taskResults(events).length, 1)
        assert.ok(events.some((e) => e.name === 'agent_event' && e.payload.type === 'stream_delta'
          && e.payload.payload.thinking === true && e.payload.payload.delta === thought), 'thinking still reaches its own UI stream')
        const expected = interrupted
          ? `Subagent terminated (user_stop).${answer ? `\n\nPartial assistant output:\n${answer}` : ''}`
          : answer || 'Subagent finished without producing any output text.'
        assert.equal(result.content, expected, 'only assistant answer text enters the Task result')
        assert.equal(result.is_error, interrupted || !answer)
        assert.equal(taskResults(events)[0].payload.result, expected)
      })
    }
  }
})

describe('C: Task cancellation during a tool unwinds normally', () => {
  for (const path of ['parent Stop', 'per-Task cancelActivity', 'child Stop']) {
    it(path, { timeout: 2000 }, async (t) => {
      const parent = sessionFor(t)
      const events = capture(parent)
      parent._isBusy = true
      parent._abortController = new AbortController()
      const childResults = []
      configureTask(parent, (child) => {
        let destroyed = false
        const destroy = child.destroy.bind(child)
        child.destroy = async () => { destroyed = true; return destroy() }
        child.on('result', (e) => {
          assert.equal(destroyed, false, 'child emits its result before cleanup destroys it')
          childResults.push(e)
        })
        child._dispatchBuiltinTool = async () => {
          if (path === 'parent Stop') parent.interrupt()
          else if (path === 'per-Task cancelActivity') assert.deepEqual(await parent.cancelActivity('task'), { ok: true })
          else child.interrupt()
          return { content: 'Tool unwound normally', isError: false }
        }
      })
      parent._client = { messages: { stream: () => stream('tools') } }
      const result = await executeTask(parent)
      assert.equal(childResults.length, 1, 'normal sendMessage return with one result event')
      assert.equal(childResults[0].interrupted, true)
      const reason = path === 'per-Task cancelActivity' ? 'parent_stop' : 'user_stop'
      assert.equal(taskResults(events).length, 1, 'exactly one Task result')
      assert.equal(taskResults(events)[0].payload.terminatedReason, reason)
      assert.equal(taskResults(events)[0].payload.isError, true)
      assert.equal(result.is_error, true)
      assert.equal(result.content, `Subagent terminated (${reason}).\n\nPartial assistant output:\n${PARTIAL}`)
      assert.equal(parent._subagentSessions.size, 0)
      assert.equal(parent._activeAgents.size, 0)
    })
  }
})
