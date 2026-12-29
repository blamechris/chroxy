import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleOutgoingQueueSnapshot, markFollowUpNotSent } from './outgoing-queue'
import type { ChatMessage, QueuedSessionMessage } from '../types'

const entry = (text: string, status: 'confirmed' | 'pending' = 'confirmed'): QueuedSessionMessage => ({
  ...(text === 'X' ? {} : { clientMessageId: text.toLowerCase() }),
  text,
  queuedAt: 0,
  status,
})
const bubble = (text: string): ChatMessage => ({
  id: text.toLowerCase(), type: 'user_input', content: text, timestamp: 10,
})
const snapshot = (listed: string[], queueLength: number) => handleOutgoingQueueSnapshot({
  queuedClientMessageIds: listed, queueLength,
}, 's1')!

describe('snapshot ordering anchors unlisted entries to the next held listed entry (#10149)', () => {
  it.each([
    { current: ['X', 'B'], applied: ['X', 'B'], expected: ['X', 'B', 'C'] },
    { current: ['X', 'B', 'C'], applied: ['X', 'B', 'C'], expected: ['X', 'B', 'C'] },
    { current: ['X', 'C', 'B'], applied: ['B', 'X', 'C'], expected: ['B', 'X', 'C'] },
    { current: ['B', 'X'], applied: ['B', 'X'], expected: ['B', 'C', 'X'] },
  ])('$current with listed [B, C] becomes $expected through applyTo then restoreQueued', ({ current, applied, expected }) => {
    const start = current.map((text) => entry(text))
    const b = snapshot(['b', 'c'], 3)
    const transcript = [bubble('C')]
    const afterApply = b.applyTo(start).queuedMessages
    expect(afterApply.map((m) => m.text)).toEqual(applied)
    const queue = b.restoreQueued!(afterApply, transcript)
    expect(queue.map((m) => m.text)).toEqual(expected)
    for (const held of start) expect(queue.find((m) => m.text === held.text)).toBe(held)
    if (!current.includes('C')) {
      expect(queue.find((m) => m.clientMessageId === 'c')).toEqual({
        clientMessageId: 'c', text: 'C', queuedAt: 10, status: 'confirmed',
      })
    }
    expect(start.map((m) => m.text)).toEqual(current)
    expect(b.restoreQueued!(b.applyTo(queue).queuedMessages, transcript)).toBe(queue)
  })

  it('restores C behind [X, B], then trims X after its disconnected flush when D arrives', () => {
    const x = entry('X')
    const b = entry('B')
    const reconcile = snapshot(['b', 'c'], 3)
    const queue = reconcile.restoreQueued!(reconcile.applyTo([x, b]).queuedMessages, [bubble('C')])
    // X flushes while disconnected; D's enqueue is the next frame the page receives.
    const afterEnqueue = handleMessageQueued({ clientMessageId: 'd', text: 'D', queueLength: 3 }, 's1')!
      .applyTo(queue).queuedMessages
    expect(afterEnqueue.map((m) => m.text)).toEqual(['B', 'C', 'D'])
    expect(afterEnqueue[0]).toBe(b)
    expect(afterEnqueue[1]).toBe(queue.find((m) => m.clientMessageId === 'c'))
    expect(afterEnqueue.every((m) => m.status === 'confirmed')).toBe(true)
  })

  it('restores C with pending sends after all confirmed entries in their original relative order', () => {
    const p = entry('P', 'pending')
    const q = entry('Q', 'pending')
    const x = entry('X')
    const b = entry('B')
    const start = [p, x, q, b]
    const reconcile = snapshot(['b', 'c'], 3)
    const applied = reconcile.applyTo(start).queuedMessages
    expect(applied).toEqual([x, b, p, q])
    const queue = reconcile.restoreQueued!(applied, [bubble('C')])
    expect(queue.map((m) => m.text)).toEqual(['X', 'B', 'C', 'P', 'Q'])
    expect(queue.slice(3)).toEqual([p, q])
    expect(queue[3]).toBe(p)
    expect(queue[4]).toBe(q)
    expect(reconcile.restoreQueued!(reconcile.applyTo(queue).queuedMessages, [bubble('C')])).toBe(queue)
  })

  it('returns the original array at both stages when the complete result is unchanged', () => {
    const start = [entry('X'), entry('B'), entry('C'), entry('P', 'pending'), entry('Q', 'pending')]
    const reconcile = snapshot(['b', 'c'], 3)
    const applied = reconcile.applyTo(start).queuedMessages
    expect(applied).toBe(start)
    expect(reconcile.restoreQueued!(applied, [bubble('C')])).toBe(start)
  })

  it('keeps multiple unlisted entries in original order at each anchor and at the tail', () => {
    const idless = (text: string): QueuedSessionMessage => ({ text, queuedAt: 0, status: 'confirmed' })
    const start = [idless('X'), idless('Y'), entry('C'), idless('Z'), entry('B'), idless('T'), idless('U')]
    const reconcile = snapshot(['b', 'c', 'd'], 8)
    const applied = reconcile.applyTo(start).queuedMessages
    expect(applied.map((m) => m.text)).toEqual(['Z', 'B', 'X', 'Y', 'C', 'T', 'U'])
    const queue = reconcile.restoreQueued!(applied, [bubble('D')])
    expect(queue.map((m) => m.text)).toEqual(['Z', 'B', 'X', 'Y', 'C', 'D', 'T', 'U'])
    expect(reconcile.restoreQueued!(reconcile.applyTo(queue).queuedMessages, [bubble('D')])).toBe(queue)
  })

  it.each([false, true])('restoreQueued anchors unlisted ids and orders pending sends when restoring = %s', (restore) => {
    const p = entry('P', 'pending')
    const q = entry('Q', 'pending')
    const start = [p, entry('A'), entry('C'), q, entry('B'), entry('Z')]
    const reconcile = snapshot(['b', 'c', 'd'], 5)
    const transcript = restore ? [bubble('D')] : []
    const queue = reconcile.restoreQueued!(start, transcript)
    expect(queue.map((m) => m.text)).toEqual(restore
      ? ['B', 'A', 'C', 'D', 'Z', 'P', 'Q']
      : ['B', 'A', 'C', 'Z', 'P', 'Q'])
    for (const held of start) expect(queue.find((m) => m.text === held.text)).toBe(held)
    expect(reconcile.restoreQueued!(queue, transcript)).toBe(queue)
  })
})

it.each([1, undefined])('an evicted dequeue at attempt %s cannot remove an accepted resend', (attempt) => {
  const messages = [{ ...bubble('Retry'), attempt: 2 }]
  const reconcile = handleOutgoingQueueSnapshot({
    sessionId: 's1', queuedClientMessageIds: [], queueLength: 0,
    recentlyDequeued: [{ clientMessageId: 'retry', reason: 'cancelled', attempt }],
  }, 's1')!
  expect(reconcile.reconcileMessages!(messages)).toEqual(messages)
})

it('a dequeue uses its own attempt even when the history map names a newer attempt', () => {
  const messages = [{ ...bubble('Retry'), attempt: 2 }]
  const reconcile = handleOutgoingQueueSnapshot({
    sessionId: 's1', queuedClientMessageIds: [], queueLength: 0, attempts: { retry: 2 },
    recentlyDequeued: [{ clientMessageId: 'retry', reason: 'cancelled', attempt: 1 }],
  }, 's1')!
  expect(reconcile.reconcileMessages!(messages)).toEqual(messages)
})


it('preserves an attributed not-sent mark on an attempt-less bubble', () => {
  const messages = [{ ...bubble('Retry'), notSent: 'interrupted' }]
  expect(markFollowUpNotSent(messages, 'retry', 'refused', 2)).toBe(messages)
})
