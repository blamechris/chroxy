import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued } from './outgoing-queue'
import type { ChatMessage, QueuedSessionMessage } from '../types'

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
      { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 2 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'flush' },
    ], start)
    expect(queue.map((m) => m.clientMessageId)).toEqual(['c'])
    expect(queue[0]?.status).toBe('confirmed')
  })

  it('a stale count taken at the shift (0) would have dropped C', () => {
    const start: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' }]
    const queue = replay([
      { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 2 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 0, reason: 'flush' },
    ], start)
    expect(queue).toEqual([])
  })

  it('an admitAtFlush callback that sends C synchronously: both the flush and the refusal keep C', () => {
    for (const reason of ['flush', 'cancelled']) {
      const start: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' }]
      const queue = replay([
        { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 2 },
        { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason },
      ], start)
      expect(queue.map((m) => m.clientMessageId)).toEqual(['c'])
    }
  })
})

/**
 * #10104 — a Stop that lands after B was shifted for dispatch and before B's deferred send.
 * The server cancels C at the Stop and B at its tick; the frames are the exact sequence pinned
 * by packages/server/tests/stop-during-dequeue-window.test.js ("wire frames"). Replayed here as
 * a page that did NOT press Stop (it still holds both entries) sees them.
 */
describe('a Stop inside the dequeue window (#10104)', () => {
  type State = { queuedMessages: QueuedSessionMessage[]; interruptedQueued: QueuedSessionMessage[]; messages: ChatMessage[] }
  function replayWithNotices(frames: Array<Record<string, unknown>>, start: State): State {
    let state = start
    for (const frame of frames) {
      const b = handleMessageDequeued(frame, 's1')
      const notice = b.discardNotice?.(state, 1000)
      state = {
        ...state,
        ...(notice ?? {}),
        queuedMessages: b.applyTo(state.queuedMessages).queuedMessages,
      }
    }
    return state
  }
  const held = (): State => ({
    queuedMessages: [
      { clientMessageId: 'b', text: 'B', queuedAt: 0, status: 'confirmed' },
      { clientMessageId: 'c', text: 'C', queuedAt: 0, status: 'confirmed' },
    ],
    interruptedQueued: [],
    messages: [],
  })

  it('both entries leave, and the one notice names both by their text', () => {
    const state = replayWithNotices([
      { type: 'message_dequeued', clientMessageId: 'c', queueLength: 1, reason: 'interrupted' },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 0, reason: 'interrupted' },
    ], held())
    expect(state.queuedMessages).toEqual([])
    const notices = state.messages.filter((m) => m.discardedFollowUps !== undefined)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.discardedFollowUps).toEqual([
      { id: 'c', preview: 'C' },
      { id: 'b', preview: 'B' },
    ])
  })

  it('a count on C\'s frame that left B out (0) would have trimmed B before its own frame, losing its text', () => {
    const state = replayWithNotices([
      { type: 'message_dequeued', clientMessageId: 'c', queueLength: 0, reason: 'interrupted' },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 0, reason: 'interrupted' },
    ], held())
    const notice = state.messages.find((m) => m.discardedFollowUps !== undefined)
    expect(notice?.discardedFollowUps?.find((i) => i.id === 'b')?.preview).toBe('(text unavailable)')
  })

  it('the B frame cancels B\'s delivery record, like C\'s, so a retry cannot resend it', () => {
    expect(handleMessageDequeued({ type: 'message_dequeued', clientMessageId: 'b', queueLength: 0, reason: 'interrupted' }, 's1').cancelDeliveryFor).toBe('b')
  })

  it('input typed after the Stop (#10108): D\'s queued frame counts B, so B keeps its text for the notice', () => {
    let state = held()
    for (const frame of [
      { type: 'message_dequeued', clientMessageId: 'c', queueLength: 1, reason: 'interrupted' },
      { type: 'message_queued', clientMessageId: 'd', text: 'D', queueLength: 2 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'interrupted' },
      { type: 'message_dequeued', clientMessageId: 'd', queueLength: 0, reason: 'flush' },
    ]) {
      if (frame.type === 'message_queued') {
        const b = handleMessageQueued(frame, 's1')
        if (b) state = { ...state, queuedMessages: b.applyTo(state.queuedMessages).queuedMessages }
      } else {
        state = replayWithNotices([frame], state)
      }
    }
    expect(state.queuedMessages).toEqual([])
    const previews = state.messages.flatMap((m) => m.discardedFollowUps ?? [])
    expect(previews.find((i) => i.id === 'b')?.preview).toBe('B')
  })
})
