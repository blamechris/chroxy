/**
 * #9972 -- `restoreRefusedNotSent`: a refused message is marked again after a history replay,
 * from the delivery record or from the bubble's own mark.
 */
import { describe, it, expect } from 'vitest'
import { restoreRefusedNotSent, NOT_SENT_REFUSED } from './outgoing-queue'
import type { ChatMessage } from '../types'
import type { InputDeliveryMap } from '../input-delivery'

const user = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, type: 'user_input', content: `text ${id}`, timestamp: 1, ...extra }) as ChatMessage
const record = (over: Record<string, unknown> = {}) => ({
  clientMessageId: 'bad', sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: false,
  pendingContextItemIds: [], updatedAt: 1, ...over,
}) as InputDeliveryMap[string]

describe('restoreRefusedNotSent (#9972)', () => {
  it('marks a replayed unmarked bubble the delivery record says was refused', () => {
    const out = restoreRefusedNotSent([user('bad')], [user('bad')], { bad: record() })
    expect(out[0]!.notSent).toBe(NOT_SENT_REFUSED)
  })

  it('carries a refused bubble the replay dropped, marked, after the replayed rows', () => {
    const out = restoreRefusedNotSent([user('a')], [user('a'), user('bad')], { bad: record() })
    expect(out.map((m) => m.id)).toEqual(['a', 'bad'])
    expect(out[1]!.notSent).toBe(NOT_SENT_REFUSED)
    expect(out[1]!.content).toBe('text bad')
  })

  it('carries a bubble that is already marked refused when no delivery record is left', () => {
    const out = restoreRefusedNotSent([user('a')], [user('bad', { notSent: NOT_SENT_REFUSED })], undefined)
    expect(out.map((m) => m.id)).toEqual(['a', 'bad'])
  })

  it('leaves alone a message that was not refused, a retry-safe refusal, a payload mismatch and an admitted id', () => {
    const msgs = [user('bad')]
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record({ status: 'accepted', delivery: 'dispatch_started' }) })).toBe(msgs)
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record({ retrySafe: true }) })).toBe(msgs)
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record({ reason: 'payload_mismatch' }) })).toBe(msgs)
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record({ admitted: true }) })).toBe(msgs)
  })

  it('keeps another mark and never duplicates; returns the same array when nothing changes', () => {
    const msgs = [user('bad', { notSent: 'interrupted' })]
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record() })).toBe(msgs)
    const marked = [user('bad', { notSent: NOT_SENT_REFUSED })]
    expect(restoreRefusedNotSent(marked, marked, { bad: record() })).toBe(marked)
  })

  it('does not invent a bubble for a record whose text it never had', () => {
    const msgs = [user('a')]
    expect(restoreRefusedNotSent(msgs, msgs, { bad: record() })).toBe(msgs)
  })
})
