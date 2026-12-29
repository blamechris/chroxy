import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleOutgoingQueueSnapshot } from './outgoing-queue'
import { buildChatViewMessages } from '../buildChatViewMessages'
import { queuedMessagePositions } from '../queue-positions'
import type { QueuedSessionMessage } from '../types'

const entry = (id: string, status: 'pending' | 'confirmed' = 'confirmed'): QueuedSessionMessage =>
  ({ clientMessageId: id, text: id, queuedAt: 1, status })
const ids = (queue: QueuedSessionMessage[]) => queue.map((m) => m.clientMessageId)

describe('snapshot and mixed-queue races (#10149)', () => {
  it('confirms B behind A in snapshot order, leaving pending sends in their relative order', () => {
    const p = entry('p', 'pending')
    const q = entry('q', 'pending')
    const start = [p, entry('b', 'pending'), q, entry('srv-a')]
    const snapshot = handleOutgoingQueueSnapshot({ queuedClientMessageIds: ['srv-a', 'b'] }, 's')!
    const queue = snapshot.applyTo(start).queuedMessages
    expect(ids(queue)).toEqual(['srv-a', 'b', 'p', 'q'])
    expect(queue.map((m) => m.status)).toEqual(['confirmed', 'confirmed', 'pending', 'pending'])
    expect(queue.slice(2)).toEqual([p, q])
    expect(snapshot.restoreQueued!(queue, [])).toBe(queue)
    expect(snapshot.applyTo(queue).queuedMessages).toBe(queue)
  })

  it('reorders already confirmed entries in applyTo even without a status or origin update', () => {
    const snapshot = handleOutgoingQueueSnapshot({ queuedClientMessageIds: ['a', 'b'] }, 's')!
    const queue = snapshot.applyTo([entry('b'), entry('p', 'pending'), entry('a')]).queuedMessages
    expect(ids(queue)).toEqual(['a', 'b', 'p'])
    expect(snapshot.applyTo(queue).queuedMessages).toBe(queue)
  })

  for (const field of ['index', 'position']) {
    it(`compares numeric ${field} with the confirmed index, not the mixed-array index`, () => {
      const start = [entry('p', 'pending'), entry('b'), entry('a'), entry('q', 'pending')]
      const queued = handleMessageQueued({ clientMessageId: 'b', text: 'b', [field]: 1, queueLength: 2 }, 's')!
      const queue = queued.applyTo(start).queuedMessages
      expect(ids(queue)).toEqual(['a', 'b', 'p', 'q'])
      expect(queued.applyTo(queue).queuedMessages).toBe(queue)
    })

    it(`keeps a duplicate ${field} referentially unchanged when the confirmed index already matches`, () => {
      const start = [entry('p', 'pending'), entry('a'), entry('b')]
      const queued = handleMessageQueued({ clientMessageId: 'b', text: 'b', [field]: 1, queueLength: 2 }, 's')!
      expect(queued.applyTo(start).queuedMessages).toBe(start)
    })
  }

  it('numbers activity and single display rows from a real confirmed queue', () => {
    let queue: QueuedSessionMessage[] = []
    for (const id of ['tool', 'b']) queue = handleMessageQueued({ clientMessageId: id, text: id }, 's')!.applyTo(queue).queuedMessages
    const view = buildChatViewMessages([
      { id: 'tool', type: 'tool_use', tool: 'Read', content: '', timestamp: 1 },
      { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
    ], null)
    expect(view.displayGroups.map((group) => group.type)).toEqual(['activity', 'single'])
    const rows = view.displayGroups.flatMap((group) => group.type === 'single' ? [group.message] : group.messages)
    expect([...queuedMessagePositions(rows, queue)]).toEqual([['tool', 1], ['b', 2]])
    expect([...queuedMessagePositions(view.chatMessages, queue)]).toEqual([['tool', 1], ['b', 2]])
  })

  it('does not fall back to stale ids when the real queue has fewer than two renderable entries', () => {
    const queue = handleMessageQueued({ clientMessageId: 'b', text: 'b' }, 's')!.applyTo([]).queuedMessages
    const rows = ['a', 'b'].map((id) => ({ id, type: 'user_input' as const, content: id, timestamp: 1 }))
    const queuedIds = new Set(['b', 'a'])
    expect(queuedMessagePositions(rows, queue, queuedIds).size).toBe(0)
    expect([...queuedMessagePositions(rows, undefined, queuedIds)]).toEqual([['a', 1], ['b', 2]])
  })
})
