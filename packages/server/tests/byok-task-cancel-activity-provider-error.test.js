import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeByokSession } from '../src/byok-session.js'

const PARTIAL = 'Work so far, still unfinished.'
const DIAGNOSTIC = 'provider temporarily unavailable'

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

it('per-Task cancel followed by HTTP 500 keeps partial output without stopping parent or sibling', { timeout: 3000 }, async (t) => {
  const parent = new ClaudeByokSession({ cwd: '/tmp', mcpConfigPath: null })
  parent.setPermissionMode('auto')
  parent._processReady = true
  parent._isBusy = true
  const parentController = parent._abortController = new AbortController()
  const gates = { cancelled: deferred(), sibling: deferred() }
  const streamed = { cancelled: deferred(), sibling: deferred() }
  t.after(async () => {
    for (const gate of Object.values(gates)) gate.resolve()
    await parent.destroy()
  })
  const results = []
  const completed = []
  const errors = []
  parent.on('tool_result', (e) => results.push(e))
  parent.on('agent_completed', (e) => completed.push(e))
  parent.on('error', (e) => errors.push(e))
  parent._client = { messages: { stream: ({ messages }) => {
    const id = messages.at(-1).content
    assert.ok(id === 'cancelled' || id === 'sibling')
    const text = id === 'cancelled' ? PARTIAL : 'Sibling completed.'
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
        streamed[id].resolve()
        await gates[id].promise
        if (id === 'cancelled') throw Object.assign(new Error(DIAGNOSTIC), { status: 500 })
      },
      async finalMessage() {
        assert.equal(id, 'sibling', 'failed stream must not finish')
        return { stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }
      },
    }
  } } }
  const execute = (id) => parent._executeToolBlock({
    block: { type: 'tool_use', id, name: 'Task', input: { prompt: id } },
    messageId: 'parent', decision: { behavior: 'allow' },
  })
  const cancelledTask = execute('cancelled')
  const siblingTask = execute('sibling')
  await Promise.all(Object.values(streamed).map((ready) => ready.promise))
  const child = parent._subagentSessions.get('cancelled')
  const sibling = parent._subagentSessions.get('sibling')
  assert.equal(child._isBusy, true)
  assert.equal(sibling._isBusy, true)
  assert.deepEqual(await parent.cancelActivity('cancelled'), { ok: true })
  assert.equal(child._abortController.signal.aborted, true)
  assert.equal(sibling._abortController.signal.aborted, false)
  assert.equal(parentController.signal.aborted, false)
  gates.cancelled.resolve()
  const result = await cancelledTask
  const emitted = results.filter((e) => e.toolUseId === 'cancelled')
  t.diagnostic(`Cancelled Task: ${JSON.stringify({ history: result, events: emitted })}`)
  assert.equal(parent._subagentSessions.get('sibling'), sibling, 'sibling remains registered')
  assert.equal(parent._activeAgents.has('sibling'), true, 'sibling remains active')
  assert.equal(sibling._abortController.signal.aborted, false)
  assert.equal(sibling._isBusy, true)
  gates.sibling.resolve()
  const siblingResult = await siblingTask
  assert.equal(siblingResult.is_error, false)
  assert.equal(siblingResult.content, 'Sibling completed.')
  const siblingEvents = results.filter((e) => e.toolUseId === 'sibling')
  assert.equal(siblingEvents.length, 1)
  assert.equal(siblingEvents[0].isError, false)
  assert.equal(siblingEvents[0].terminatedReason, undefined)
  assert.equal(parent._abortController, parentController)
  assert.equal(parentController.signal.aborted, false)
  assert.equal(parent._isBusy, true)
  assert.equal(errors.length, 0, 'child failure does not become a parent error')
  assert.equal(parent._subagentSessions.size, 0)
  assert.equal(parent._activeAgents.size, 0)
  for (const id of ['cancelled', 'sibling']) {
    assert.equal(completed.filter((e) => e.toolUseId === id).length, 1, 'each agent completes once')
  }
  t.diagnostic('Parent remains busy with its original un-aborted controller; sibling completes successfully.')
  assert.equal(emitted.length, 1, 'exactly one interrupted Task result')
  assert.equal(result.is_error, true)
  assert.equal(emitted[0].isError, true)
  assert.equal(emitted[0].terminatedReason, 'parent_stop')
  const expected = `Subagent terminated (parent_stop).\n\nPartial assistant output:\n${PARTIAL}\n\nProvider error: ${DIAGNOSTIC}`
  assert.equal(result.content, expected)
  assert.equal(emitted[0].result, expected)
  assert.equal('terminatedReason' in result, false, 'event metadata stays out of provider API blocks')
})
