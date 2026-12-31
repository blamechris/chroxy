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

// Text streamed before the teardown: destruction must not read as success.
function partialChildStream(gate, { finish = false } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial answer' } }
      await gate.promise
      if (!finish) {
        const err = new Error('aborted'); err.name = 'AbortError'; throw err
      }
    },
    async finalMessage() {
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'partial answer' }], usage: { input_tokens: 1, output_tokens: 1 } }
    },
  }
}

async function runTask(streamFactory) {
  const session = new ClaudeByokSession({ cwd: '/tmp' })
  session.setPermissionMode('auto')
  const gate = {}
  gate.promise = new Promise((r) => { gate.release = r })
  session._client = { messages: { stream: () => streamFactory(gate) } }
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
  const child = session._subagentSessions.get('tu_task_1')
  return { session, gate, events, task, child }
}

describe('Task child torn down after streaming text (#10250)', () => {
  const cases = [
    ['parent destroy', 'session_teardown', (s) => s.destroy()],
    ['cascade plus child destroy', 'parent_stop', (s, c) => { s.interrupt({ cascaded: true }); return c.destroy() }],
    ['user Stop plus child destroy', 'user_stop', (s, c) => { s.interrupt(); return c.destroy() }],
  ]
  for (const [name, reason, teardown] of cases) {
    it(`${name} keeps the partial text and reports an interrupted Task`, async (t) => {
      const { session, gate, events, task, child } = await runTask(partialChildStream)
      t.after(() => session.destroy())
      const td = teardown(session, child)
      gate.release()
      const result = await withTimeout(task, 1000)
      await td
      assert.notEqual(result, HANG)
      assert.equal(events.length, 1, 'exactly one Task result')
      assert.equal(events[0].isError, true, 'destruction is not a success')
      assert.equal(events[0].terminatedReason, reason)
      assert.match(events[0].result, /partial answer/, 'partial text is kept')
    })
  }

  // A thinking block ending is not the turn ending.
  function thinkingThenPartialStream(gate) {
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }
        yield { type: 'content_block_stop', index: 0 }
        yield { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'partial answer' } }
        await gate.promise
        const err = new Error('aborted'); err.name = 'AbortError'; throw err
      },
      async finalMessage() {
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'partial answer' }], usage: { input_tokens: 1, output_tokens: 1 } }
      },
    }
  }
  for (const [name, reason, teardown] of cases) {
    it(`${name} after a finished thinking block is still interrupted`, async (t) => {
      const { session, gate, events, task, child } = await runTask(thinkingThenPartialStream)
      t.after(() => session.destroy())
      const td = teardown(session, child)
      gate.release()
      const result = await withTimeout(task, 1000)
      await td
      assert.notEqual(result, HANG)
      assert.equal(events.length, 1, 'exactly one Task result')
      assert.equal(events[0].isError, true, 'a thinking-block end is not completion')
      assert.equal(events[0].terminatedReason, reason)
      assert.match(events[0].result, /partial answer/)
    })
  }

  it('a direct child destroy reports teardown, not a user interruption', async (t) => {
    const { session, gate, events, task, child } = await runTask(partialChildStream)
    t.after(() => session.destroy())
    const td = child.destroy()
    gate.release()
    const result = await withTimeout(task, 1000)
    await td
    assert.notEqual(result, HANG)
    assert.equal(events.length, 1)
    assert.equal(events[0].isError, true)
    assert.equal(events[0].terminatedReason, 'session_teardown')
    assert.match(events[0].result, /session_teardown/)
    assert.doesNotMatch(events[0].result, /by user/)
    assert.match(events[0].result, /partial answer/)
  })

  it('a normal completion still succeeds when cleanup destroys the child afterwards', async (t) => {
    const { session, gate, events, task } = await runTask((g) => partialChildStream(g, { finish: true }))
    t.after(() => session.destroy())
    gate.release()
    const result = await withTimeout(task, 1000)
    assert.notEqual(result, HANG)
    assert.equal(events.length, 1)
    assert.equal(events[0].isError, false)
    assert.equal(events[0].terminatedReason, undefined)
    assert.match(events[0].result, /partial answer/)
  })

  it('a pre-send abort reports an interrupted Task and settles', async (t) => {
    const session = new ClaudeByokSession({ cwd: '/tmp' })
    t.after(() => session.destroy())
    session.setPermissionMode('auto')
    session._client = { messages: { stream: () => blockedChildStream({ promise: Promise.resolve() }) } }
    session._processReady = true
    session._isBusy = true
    session._abortController = new AbortController()
    session._abortController.abort()
    const events = []
    const emit = session._emitToolResult.bind(session)
    session._emitToolResult = (event) => { events.push(event); emit(event) }
    const result = await withTimeout(session._executeToolBlock({
      block: { type: 'tool_use', id: 'tu_task_2', name: 'Task', input: { prompt: 'delegate' } },
      messageId: 'm', decision: { behavior: 'allow' },
    }), 1000)
    assert.notEqual(result, HANG)
    assert.equal(events.length, 1)
    assert.equal(events[0].isError, true)
    assert.equal(events[0].terminatedReason, 'user_stop')
  })
})
