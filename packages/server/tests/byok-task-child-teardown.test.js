import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeByokSession } from '../src/byok-session.js'

// #10250: a parent Task must settle, with exactly one result carrying the right
// termination reason, when the parent is torn down while the child's turn is
// still in flight (the child's destroy() removes its listeners before the
// interrupted turn settles).
const HANG = Symbol('hang')
const withTimeout = (p, ms) => Promise.race([
  p, new Promise((r) => setTimeout(() => r(HANG), ms)),
])

function blockedChildStream(gate) {
  return {
    async *[Symbol.asyncIterator]() { await gate.promise },
    async finalMessage() {
      await gate.promise
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'late' }], usage: { input_tokens: 1, output_tokens: 1 } }
    },
  }
}

describe('Task child torn down mid-turn (#10250)', () => {
  for (const cause of ['destroy', 'cascade']) {
    it(`parent Task settles once with the right reason when ${cause} lands while the child turn ends`, async (t) => {
      const session = new ClaudeByokSession({ cwd: '/tmp' })
      t.after(() => session.destroy())
      session.setPermissionMode('auto')
      let release
      const gate = { promise: new Promise((r) => { release = r }) }
      session._client = { messages: { stream: () => blockedChildStream(gate) } }
      session._processReady = true
      session._isBusy = true
      session._abortController = new AbortController()
      const events = []
      const emit = session._emitToolResult.bind(session)
      session._emitToolResult = (event) => { events.push(event); emit(event) }
      const task = session._executeToolBlock({
        block: { type: 'tool_use', id: 'tu_task_1', name: 'Task', input: { prompt: 'delegate' } },
        messageId: 'm', decision: { behavior: 'allow' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(session._subagentSessions.size, 1)
      const child = session._subagentSessions.get('tu_task_1')
      let teardown
      if (cause === 'destroy') teardown = session.destroy()
      else { session.interrupt({ cascaded: true }); child.destroy() }
      release()
      const result = await withTimeout(task, 1000)
      await teardown
      assert.notEqual(result, HANG, 'parent Task must settle within bounded time')
      assert.equal(events.length, 1, 'exactly one Task result')
      assert.equal(events[0].isError, true)
      assert.equal(events[0].terminatedReason, cause === 'destroy' ? 'session_teardown' : 'parent_stop')
      assert.equal(child.listenerCount('result'), 0, 'no listener leaks on the child')
      assert.equal(session._subagentSessions.size, 0)
      assert.equal(session._activeAgents.size, 0)
    })
  }
})
