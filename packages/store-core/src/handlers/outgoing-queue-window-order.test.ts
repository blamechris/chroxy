import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued } from './outgoing-queue'
import type { QueuedSessionMessage } from '../types'

/**
 * #10098 — the events a session emits when input C arrives in the tick between B being
 * shifted for dispatch and B's deferred send. The frames below are the exact sequence pinned
 * by packages/server/tests/docker-session-dequeue-in-flight-order.test.js ("message_dequeued
 * carries the queue length at emit time"), replayed through the production handlers.
 */
function replay(frames: Array<Record<string, unknown>>, start: QueuedSessionMessage[]): QueuedSessionMessage[] {
  let queue = start
  for (const frame of frames) {
    const b = frame.type === 'message_queued' ? handleMessageQueued(frame, 's1') : handleMessageDequeued(frame, 's1')
    if (b) queue = b.applyTo(queue).queuedMessages
  }
  return queue
}

describe('window input and an in-flight dequeue (#10098)', () => {
  it('the client keeps C when B\'s dequeue arrives: the queue ends as [C]', () => {
    const start: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' }]
    const queue = replay([
      { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 1 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'flush' },
    ], start)
    expect(queue.map((m) => m.clientMessageId)).toEqual(['c'])
    expect(queue[0]?.status).toBe('confirmed')
  })

  it('a stale count taken at the shift (0) would have dropped C', () => {
    const start: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' }]
    const queue = replay([
      { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 1 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 0, reason: 'flush' },
    ], start)
    expect(queue).toEqual([])
  })

  it('an admitAtFlush callback that sends C synchronously: both the flush and the refusal keep C', () => {
    for (const reason of ['flush', 'cancelled']) {
      const start: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' }]
      const queue = replay([
        { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 1 },
        { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason },
      ], start)
      expect(queue.map((m) => m.clientMessageId)).toEqual(['c'])
    }
  })
})
