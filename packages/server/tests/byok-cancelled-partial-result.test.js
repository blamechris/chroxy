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
