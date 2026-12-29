/**
 * #9972 -- `restoreRefusedNotSent`: a refused message is marked again after a history replay,
 * from the delivery record or from the bubble's own mark.
 */
import { describe, it, expect } from 'vitest'
import { restoreRefusedNotSent, NOT_SENT_REFUSED } from './outgoing-queue'
import type { ChatMessage } from '../types'
import { applyInputAcknowledgement, type InputDeliveryMap } from '../input-delivery'
import { reconcileReplayStart, reconcileReplayEnd } from '../replay-reconcile'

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

describe('refused carry-over ordering and replay authority (#10004)', () => {
  const refused = (id: string) => user(id, { notSent: NOT_SENT_REFUSED })
  const reply = (id: string): ChatMessage => ({ id, type: 'response', content: id, timestamp: 1 })

  it('keeps a middle bubble immediately after its nearest surviving earlier id, despite changed text, clocks and replay order', () => {
    const previous = [user('a'), reply('anchor'), reply('gone'), refused('bad'), reply('later')]
    const rebuilt = [reply('later'), reply('anchor'), user('a')].map((m) => ({ ...m, content: 'new text', timestamp: 900 }))
    const out = restoreRefusedNotSent(rebuilt, previous, undefined)
    expect(out.map((m) => m.id)).toEqual(['later', 'anchor', 'bad', 'a'])
    expect(out[2]).toEqual(refused('bad'))
    expect(previous.map((m) => m.id)).toEqual(['a', 'anchor', 'gone', 'bad', 'later'])
    expect(rebuilt.map((m) => m.id)).toEqual(['later', 'anchor', 'a'])
  })

  it('keeps several bubbles on the same anchor in their original order', () => {
    const out = restoreRefusedNotSent(
      [user('a'), reply('later')],
      [user('a'), refused('bad'), reply('gone'), refused('bad2'), reply('later')], undefined,
    )
    expect(out.map((m) => m.id)).toEqual(['a', 'bad', 'bad2', 'later'])
    expect(restoreRefusedNotSent(out, out, undefined)).toBe(out)
  })

  it('uses the first later surviving id when no earlier entry survives, keeping shared fallback order', () => {
    const out = restoreRefusedNotSent(
      [reply('new'), reply('later'), reply('last')],
      [user('gone'), refused('bad'), refused('bad2'), reply('later'), reply('last')], undefined,
    )
    expect(out.map((m) => m.id)).toEqual(['new', 'bad', 'bad2', 'later', 'last'])
  })

  it('appends in original order when no old entry survives, even if new replay rows exist', () => {
    const out = restoreRefusedNotSent(
      [reply('new')], [user('gone'), refused('bad'), refused('bad2')], undefined,
    )
    expect(out.map((m) => m.id)).toEqual(['new', 'bad', 'bad2'])
  })

  it('handles an empty rebuilt history', () => {
    expect(restoreRefusedNotSent([], [user('gone'), refused('bad')], undefined)).toEqual([refused('bad')])
  })

  it('keeps client refusal evidence on an unmarked row rejected after it was queued', () => {
    const out = restoreRefusedNotSent([user('bad')], [], {
      bad: record({ admitted: true, wasQueued: true, rejectedAfterQueued: true }),
    })
    expect(out).toEqual([refused('bad')])
  })

  it.each(['refused', 'interrupted', 'cancelled', 'start_failed', 'daemon_restarted', 'future_drop_reason'])(
    'the explicit daemon state %s wins over the client refusal', (notSent) => {
      const rebuilt = [user('bad', { notSent })]
      expect(restoreRefusedNotSent(rebuilt, [refused('bad')], { bad: record() })).toBe(rebuilt)
    },
  )
})

it('supplies only the pre-rebuild prefix for anchoring, excluding newly replayed rows (#10004)', () => {
  const previous = [user('gone'), user('bad', { notSent: NOT_SENT_REFUSED })]
  const rebuilt = [user('new')]
  reconcileReplayStart('carry-over-prefix', true, previous)
  const result = reconcileReplayEnd('carry-over-prefix', [...previous, ...rebuilt])
  expect(result).toHaveProperty('previousMessages', previous)
  expect(result.swappedMessages).toEqual(rebuilt)
})

describe('newest client evidence overrides a stale refusal (#10004)', () => {
  it.each([
    ['accepted', 'dispatch_started'], ['queued', 'queued'], ['duplicate', 'unknown'],
    ['rejected', 'dispatch_started'], ['rejected', 'queued'],
  ])('ignores an old bubble mark after %s / %s, without carrying a missing bubble', (status, delivery) => {
    const previous = [user('bad', { notSent: NOT_SENT_REFUSED })]
    const deliveries = { bad: record({ status, delivery, admitted: true, wasQueued: true }) }
    const rebuilt = [user('bad')]
    expect(restoreRefusedNotSent(rebuilt, previous, deliveries)).toBe(rebuilt)
    const empty: ChatMessage[] = []
    expect(restoreRefusedNotSent(empty, previous, deliveries)).toBe(empty)
    expect(previous[0]!.notSent).toBe(NOT_SENT_REFUSED)
  })

  it('refusal, then positive ack, then refusal again uses the last record', () => {
    const previous = [user('bad', { notSent: NOT_SENT_REFUSED })]
    const ack = (status: string, delivery: string, extra = {}) => ({
      type: 'input_ack', sessionId: 's1', clientMessageId: 'bad', status, delivery,
      retrySafe: false, dedupScope: 'process', ...extra,
    })
    let deliveries = applyInputAcknowledgement({}, ack('queued', 'queued'))
    deliveries = applyInputAcknowledgement(deliveries, ack('rejected', 'not_dispatched', { afterQueued: true, retrySafe: true }))
    expect(restoreRefusedNotSent([user('bad')], previous, deliveries)[0]!.notSent).toBe(NOT_SENT_REFUSED)
    deliveries = applyInputAcknowledgement(deliveries, ack('accepted', 'dispatch_started'))
    expect(restoreRefusedNotSent([user('bad')], previous, deliveries)[0]!.notSent).toBeUndefined()
    deliveries = applyInputAcknowledgement(deliveries, ack('rejected', 'not_dispatched', { afterQueued: true, retrySafe: true }))
    expect(restoreRefusedNotSent([user('bad')], previous, deliveries)[0]!.notSent).toBe(NOT_SENT_REFUSED)
  })
})


it.each([
  ['accepted', 'dispatch_started'], ['queued', 'queued'], ['duplicate', 'unknown'],
  ['rejected', 'dispatch_started'], ['rejected', 'queued'],
])('clears an already replay-marked refusal with newer positive evidence %s / %s', (status, delivery) => {
  const messages = [user('bad', { notSent: NOT_SENT_REFUSED })]
  const deliveries = { bad: record({ status, delivery, updatedAt: 2 }) }
  const out = restoreRefusedNotSent(messages, messages, deliveries)
  expect(out[0]!.notSent).toBeUndefined()
  expect(messages[0]!.notSent).toBe(NOT_SENT_REFUSED)
})
