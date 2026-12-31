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
  async function runCutThenFail(t, { cut, failure, early }) {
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
