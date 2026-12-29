import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued } from './outgoing-queue'
import type { QueuedSessionMessage } from '../types'

/**
 * #10105 — an already-dequeued item the server puts back at the FRONT of its queue
 * (`BaseSession._requeueDequeuedFirst`) arrives as `message_queued` with `position: 'front'`.
 * The frames are the real server order: B and C queued, B flushed (`message_dequeued`), the
 * child is gone, B is re-queued at the front.
 */
function replay(frames: Array<Record<string, unknown>>, start: QueuedSessionMessage[]): QueuedSessionMessage[] {
  let queue = start
  for (const frame of frames) {
    const b = frame.type === 'message_queued' ? handleMessageQueued(frame, 's1') : handleMessageDequeued(frame, 's1')
    if (b) queue = b.applyTo(queue).queuedMessages
  }
  return queue
}
const entry = (id: string, extra: Partial<QueuedSessionMessage> = {}): QueuedSessionMessage =>
  ({ clientMessageId: id, text: id.toUpperCase(), queuedAt: 0, status: 'confirmed', ...extra })
const ids = (q: QueuedSessionMessage[]) => q.map((m) => m.clientMessageId)

describe('re-queue at the front (#10105)', () => {
  it('B dequeued then re-queued at the front shows [B, C]', () => {
    const queue = replay([
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'flush' },
      { type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' },
    ], [entry('b'), entry('c')])
    expect(ids(queue)).toEqual(['b', 'c'])
  })

  it('without position (an old server) the item goes to the back, as before', () => {
    const queue = replay([
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'flush' },
      { type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 2 },
    ], [entry('b'), entry('c')])
    expect(ids(queue)).toEqual(['c', 'b'])
  })

  it('an entry the client still holds moves to the front', () => {
    const queue = replay([
      { type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' },
    ], [entry('c'), entry('b')])
    expect(ids(queue)).toEqual(['b', 'c'])
  })

  it('a duplicate front frame for an entry already at the front is a referential no-op', () => {
    const start = [entry('b'), entry('c')]
    const b = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' }, 's1')
    expect(b?.applyTo(start).queuedMessages).toBe(start)
  })

  it('a re-queued item with no id is placed at the front', () => {
    const queue = replay([{ type: 'message_queued', text: 'X', queueLength: 2, position: 'front' }], [entry('c')])
    expect(queue.map((m) => m.text)).toEqual(['X', 'C'])
  })

  it('indicator behaviour is unchanged: the requeue echo does not drop awaitingTurnStart, and a flush still re-arms', () => {
    // B was marked awaitingTurnStart by the Stop result; the restart's requeue echo is a
    // plain confirm of an entry the dequeue removed, so the new entry carries no mark.
    const marked = [entry('b', { awaitingTurnStart: true }), entry('c')]
    const kept = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' }, 's1')!.applyTo(marked).queuedMessages
    expect(kept[0]?.awaitingTurnStart).toBe(true)
    const withoutPos = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2 }, 's1')!.applyTo(marked).queuedMessages
    expect(withoutPos.find((m) => m.clientMessageId === 'b')?.awaitingTurnStart).toBe(true)
    // the pending-turn builder is the same whether or not the frame carries a position
    const f = (extra: object) => handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 1, ...extra }, 's1')!
    const state = { streamingMessageId: 'pending', pendingClientMessageId: 'b', messages: [{ id: 'thinking', type: 'thinking', content: '', timestamp: 0 }] } as never
    expect(f({ position: 'front' }).reconcileFakedFreshTurn?.(state)).toEqual(f({}).reconcileFakedFreshTurn?.(state))
  })
})
