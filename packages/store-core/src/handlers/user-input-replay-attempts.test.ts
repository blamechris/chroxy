import { describe, it, expect } from 'vitest'
import { handleMessage, applyMessageReconcile } from './stream'
import { restoreRefusedNotSent } from './outgoing-queue'
import type { ChatMessage } from '../types'

const row = (seq: number | undefined, notSentReason?: string) => ({
  type: 'message', messageType: 'user_input', messageId: 'bad', content: 'second',
  timestamp: 1, historySeq: seq, notSentReason,
})
const apply = (messages: ChatMessage[], frame: Record<string, unknown>) => {
  const result = handleMessage(frame, 's1', true, messages)
  return result.shouldDispatch ? [...messages, result.chatMessage]
    : result.reconcile ? applyMessageReconcile(messages, result.reconcile) : messages
}

describe('newest history row for a user id wins', () => {
  it.each(['refused', 'interrupted', 'start_failed', 'daemon_restarted', 'future_reason'])(
    'clears older daemon reason %s when the next attempt is unmarked', (reason) => {
      const messages = apply(apply([], row(2, reason)), row(3))
      expect(messages).toHaveLength(1)
      expect(messages[0]!.notSent).toBeUndefined()
      expect(messages[0]!.notSentUnattributed).not.toBe(true)
    },
  )

  it.each(['refused', 'interrupted', 'start_failed', 'daemon_restarted', 'future_reason'])(
    'sets the newer daemon reason %s after an admitted resend', (reason) => {
      let messages = apply(apply([], row(2, 'refused')), row(3))
      messages = apply(messages, row(4, reason))
      expect(messages).toHaveLength(1)
      expect(messages[0]!.notSent).toBe(reason)
    },
  )

  it('an older row delivered by an overlapping replay cannot override the newer one', () => {
    const messages = apply(apply(apply([], row(2, 'refused')), row(4)), row(3, 'refused'))
    expect(messages[0]!.notSent).toBeUndefined()
  })

  it('seq-less history uses history delivery order', () => {
    const messages = apply(apply([], row(undefined, 'refused')), row(undefined))
    expect(messages[0]!.notSent).toBeUndefined()
  })

  it('one replayed unmarked queued row does not disprove a client refusal', () => {
    const previous: ChatMessage[] = [{ id: 'bad', type: 'user_input', content: 'second', timestamp: 1, notSent: 'refused' }]
    const messages = apply(previous, row(2))
    expect(restoreRefusedNotSent(messages, previous, undefined)[0]!.notSent).toBe('refused')
  })

  it('a newer admitted history attempt overrides a persisted client refusal at settlement', () => {
    const previous: ChatMessage[] = [{ id: 'bad', type: 'user_input', content: 'second', timestamp: 1, notSent: 'refused' }]
    const messages = apply(apply([], row(2, 'refused')), row(3))
    expect(restoreRefusedNotSent(messages, previous, undefined)[0]!.notSent).toBeUndefined()
  })
})


it('a newer unmarked row delivered first still supersedes an older client refusal', () => {
  const previous: ChatMessage[] = [{ id: 'bad', type: 'user_input', content: 'second', timestamp: 1, notSent: 'refused' }]
  const messages = apply(apply(previous, row(3)), row(2, 'refused'))
  expect(restoreRefusedNotSent(messages, previous, undefined)[0]!.notSent).toBeUndefined()
})


it('a refusal written onto the same history seq stays authoritative over older rows', () => {
  const previous: ChatMessage[] = [{ id: 'bad', type: 'user_input', content: 'second', timestamp: 1, notSent: 'refused' }]
  const messages = apply(apply(apply(previous, row(3)), row(3, 'refused')), row(2))
  expect(messages[0]!.notSent).toBe('refused')
})


it('a lone unmarked queued row keeps a snapshot-only mark unattributed', () => {
  const held: ChatMessage[] = [{ id: 'bad', type: 'user_input', content: 'second', timestamp: 1,
    notSent: 'interrupted', notSentUnattributed: true }]
  const messages = apply(held, row(2))
  expect(messages[0]!.notSent).toBe('interrupted')
  expect(messages[0]!.notSentUnattributed).toBe(true)
})
