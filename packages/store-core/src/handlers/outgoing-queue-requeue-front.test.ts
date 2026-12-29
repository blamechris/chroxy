import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued, handleOutgoingQueueSnapshot } from './outgoing-queue'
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

  it('a re-queued item with no id keeps the old behaviour: appended at the back', () => {
    const queue = replay([{ type: 'message_queued', text: 'X', queueLength: 2, position: 'front' }], [entry('c')])
    expect(queue.map((m) => m.text)).toEqual(['C', 'X'])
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

describe('front re-queue, round 2 (#10105)', () => {
  // Idless front frames append (identity over order), so with C idless the display order is
  // [B, D, C]: B moved to the front, C was removed by its idless dequeue and re-appended. The
  // server holds [C, B, D]; every item appears exactly once, which is what Edit/Cancel need.
  it('idless C between id-bearing B and D: B at the front, C appended, nothing lost or duplicated', () => {
    const queue = replay([
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 2, reason: 'flush' },
      { type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 3, position: 'front' },
      { type: 'message_dequeued', queueLength: 2, reason: 'flush' },
      { type: 'message_queued', text: 'C', queueLength: 3, position: 'front' },
    ], [entry('b'), { text: 'C', queuedAt: 0, status: 'confirmed' }, entry('d')])
    expect(queue.map((m) => m.clientMessageId ?? 'C')).toEqual(['b', 'd', 'C'])
  })

  it('both B and C idless: each of B, C, D appears exactly once (appended order)', () => {
    const idless = (t: string): QueuedSessionMessage => ({ text: t, queuedAt: 0, status: 'confirmed' })
    const queue = replay([
      { type: 'message_dequeued', queueLength: 2, reason: 'flush' },
      { type: 'message_queued', text: 'B', queueLength: 3, position: 'front' },
      { type: 'message_dequeued', queueLength: 2, reason: 'flush' },
      { type: 'message_queued', text: 'C', queueLength: 3, position: 'front' },
    ], [idless('B'), idless('C'), entry('d')])
    expect(queue.map((m) => m.text).sort()).toEqual(['B', 'C', 'D'])
    expect(queue.map((m) => m.text)).toEqual(['D', 'B', 'C'])
  })

  it('a front frame for an already-confirmed head entry still protects it from the count trim', () => {
    const queue = replay([{ type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' }], [entry('b'), entry('x'), entry('c')])
    expect(ids(queue)).toEqual(['b', 'c'])
  })

  it('an idless dequeue with no idless entry still removes the head', () => {
    const queue = replay([{ type: 'message_dequeued', queueLength: 1, reason: 'flush' }], [entry('b'), entry('c')])
    expect(ids(queue)).toEqual(['c'])
  })

  it('a snapshot reorders entries the page already holds (offline while B then C were put back)', () => {
    const start = [entry('b'), entry('c'), entry('d')]
    const b = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['c', 'b', 'd'], queueLength: 3 }, 's1')!
    expect(ids(b.restoreQueued!(b.applyTo(start).queuedMessages, []))).toEqual(['c', 'b', 'd'])
  })

  it('a snapshot in the order the page already has leaves the array untouched', () => {
    const start = [entry('b'), entry('c')]
    const b = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['b', 'c'], queueLength: 2 }, 's1')!
    expect(b.restoreQueued!(b.applyTo(start).queuedMessages, [])).toBe(start)
  })

  it('a snapshot reorder keeps a pending entry and an idless entry in place', () => {
    const pending = entry('p', { status: 'pending' })
    const idless: QueuedSessionMessage = { text: 'X', queuedAt: 0, status: 'confirmed' }
    const start = [entry('b'), idless, entry('c'), pending]
    const b = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['c', 'b'], queueLength: 2 }, 's1')!
    const out = b.restoreQueued!(b.applyTo(start).queuedMessages, [])
    expect(out.map((m) => m.clientMessageId ?? 'X')).toEqual(['c', 'X', 'b', 'p'])
  })

  it('a snapshot keeps an idless confirmed head in FIFO order without replacing the array', () => {
    const idless: QueuedSessionMessage = { text: 'X', queuedAt: 0, status: 'confirmed' }
    const start = [idless, entry('b'), entry('c')]
    const snapshot = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['b', 'c'], queueLength: 3 }, 's1')!
    const queue = snapshot.restoreQueued!(snapshot.applyTo(start).queuedMessages, [])
    expect(queue.map((m) => m.text)).toEqual(['X', 'B', 'C'])
    expect(queue).toBe(start)
  })

  it('a snapshot reorders listed entries around an idless confirmed head', () => {
    const idless: QueuedSessionMessage = { text: 'X', queuedAt: 0, status: 'confirmed' }
    const start = [idless, entry('c'), entry('b')]
    const snapshot = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['b', 'c'], queueLength: 3 }, 's1')!
    const queue = snapshot.restoreQueued!(snapshot.applyTo(start).queuedMessages, [])
    expect(queue).toEqual([idless, start[2], start[1]])
    expect(snapshot.restoreQueued!(snapshot.applyTo(queue).queuedMessages, [])).toBe(queue)
  })

  it('after a snapshot, a count trim removes an idless orphan whose flush frame was missed', () => {
    const idless: QueuedSessionMessage = { text: 'X', queuedAt: 0, status: 'confirmed' }
    const b = entry('b')
    const c = entry('c')
    const snapshot = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['b', 'c'], queueLength: 3 }, 's1')!
    const reconciled = snapshot.restoreQueued!(snapshot.applyTo([idless, b, c]).queuedMessages, [])
    // X flushes while disconnected; only D's subsequent enqueue reaches this page.
    const queue = replay([{ type: 'message_queued', clientMessageId: 'd', text: 'D', queueLength: 3 }], reconciled)
    expect(queue.map((m) => m.text)).toEqual(['B', 'C', 'D'])
    expect(queue.slice(0, 2)).toEqual([b, c])
    expect(queue[0]).toBe(b)
    expect(queue[1]).toBe(c)
    expect(queue.every((m) => m.status === 'confirmed')).toBe(true)
  })

  it('a snapshot keeps idless slots within the confirmed block and pending sends in relative order', () => {
    const p = entry('p', { status: 'pending' })
    const q = entry('q', { status: 'pending' })
    const idless: QueuedSessionMessage = { text: 'X', queuedAt: 0, status: 'confirmed' }
    const start = [p, entry('c'), q, idless, entry('b')]
    const snapshot = handleOutgoingQueueSnapshot({ sessionId: 's1', queuedClientMessageIds: ['b', 'c'], queueLength: 3 }, 's1')!
    const queue = snapshot.restoreQueued!(snapshot.applyTo(start).queuedMessages, [])
    expect(queue).toEqual([start[4], idless, start[1], p, q])
    expect(snapshot.restoreQueued!(snapshot.applyTo(queue).queuedMessages, [])).toBe(queue)
  })

  it('a count trim does not drop the item just put back at the front', () => {
    // [x, c] holds a stale orphan x; B comes back at the front and the server holds 2.
    const queue = replay([{ type: 'message_queued', clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' }], [entry('x'), entry('c')])
    expect(ids(queue)).toEqual(['b', 'c'])
  })

  it('indicator unchanged in the real order: the dequeue removes b before the front frame creates a fresh entry', () => {
    const marked = [entry('b', { awaitingTurnStart: true }), entry('c')]
    const afterDequeue = handleMessageDequeued({ clientMessageId: 'b', queueLength: 1, reason: 'flush' }, 's1').applyTo(marked).queuedMessages
    const front = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2, position: 'front' }, 's1')!.applyTo(afterDequeue).queuedMessages
    const back = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2 }, 's1')!.applyTo(afterDequeue).queuedMessages
    const strip = (q: QueuedSessionMessage[]) => q.find((m) => m.clientMessageId === 'b')
    expect({ ...strip(front), queuedAt: 0 }).toEqual({ ...strip(back), queuedAt: 0 })
    expect(ids(front)).toEqual(['b', 'c'])
  })
})
