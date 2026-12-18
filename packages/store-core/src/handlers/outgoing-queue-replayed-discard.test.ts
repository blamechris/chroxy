import { describe, it, expect } from 'vitest'
import { handleMessage } from './stream'
import { handleMessageDequeued, settleReplayedDiscardNotices, buildReplayedDiscardNotice, hasDiscardNoticeFor } from './outgoing-queue'
import type { ChatMessage } from '../types'

/**
 * #9795 -- a replayed user message the daemon's history marks as discarded by a
 * Stop is rebuilt as the "Not sent" notice, never as an ordinary bubble.
 */

const marked = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
  type: 'message', messageType: 'user_input', messageId: id, content, timestamp: 100, historySeq: 5,
  notSentReason: 'interrupted', ...extra,
})

describe('handleMessage: a replayed follow-up marked not sent (#9795)', () => {
  it('becomes the Not sent notice, with the message text', () => {
    const r = handleMessage(marked('q1', 'follow-up one'), 's1', true, [])
    expect(r.shouldDispatch).toBe(true)
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect(r.chatMessage.type).toBe('system')
    expect(r.chatMessage.content).toBe('Not sent — Stop discarded 1 queued message: “follow-up one”')
    expect(r.chatMessage.discardedFollowUps).toEqual([{ id: 'q1', preview: 'follow-up one' }])
  })

  it('an unmarked replayed user message is still an ordinary bubble', () => {
    const r = handleMessage(marked('q1', 'follow-up one', { notSentReason: undefined }), 's1', true, [])
    expect(r.shouldDispatch).toBe(true)
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect(r.chatMessage.type).toBe('user_input')
  })

  it('a reason this client does not know is shown as the ordinary message', () => {
    const r = handleMessage(marked('q1', 'x', { notSentReason: 'something-new' }), 's1', true, [])
    expect(r.shouldDispatch && r.chatMessage.type).toBe('user_input')
  })

  it('is not added when a notice already names it (the live one, or an earlier replay)', () => {
    const held: ChatMessage[] = [buildReplayedDiscardNotice('q1', 'follow-up one', 1)]
    expect(handleMessage(marked('q1', 'follow-up one'), 's1', true, held).shouldDispatch).toBe(false)
    const live: ChatMessage[] = [{
      id: 'queue-discarded-9', type: 'system', timestamp: 9, content: 'x',
      discardedFollowUps: [{ id: 'q1', preview: 'follow-up one' }],
    }]
    expect(handleMessage(marked('q1', 'follow-up one'), 's1', true, live).shouldDispatch).toBe(false)
  })

  it('outside a replay a marked frame is still dropped (live echoes are handled elsewhere)', () => {
    expect(handleMessage(marked('q1', 'x'), 's1', false, []).shouldDispatch).toBe(false)
  })
})

describe('settleReplayedDiscardNotices (#9795)', () => {
  const user = (id: string, content = id): ChatMessage => ({ id, type: 'user_input', content, timestamp: 1 })
  const reply = (id: string): ChatMessage => ({ id, type: 'response', content: 'r', timestamp: 2 })
  const n = (id: string, text: string) => buildReplayedDiscardNotice(id, text, 10)

  it('joins the notices of one Stop into one, in order, worded like the live notice', () => {
    const out = settleReplayedDiscardNotices([user('u'), reply('r'), n('a', 'one'), n('b', 'two')])!
    expect(out.map((m) => m.id)).toEqual(['u', 'r', 'queue-discarded-replayed-a'])
    expect(out[2]!.content).toBe('Not sent — Stop discarded 2 queued messages: “one”, “two”')
    expect(out[2]!.discardedFollowUps).toEqual([{ id: 'a', preview: 'one' }, { id: 'b', preview: 'two' }])
  })

  it('joins notices a reply separates (one turn, one Stop)', () => {
    const out = settleReplayedDiscardNotices([user('u'), n('a', 'one'), reply('r'), n('b', 'two')])!
    expect(out.filter((m) => m.discardedFollowUps)).toHaveLength(1)
  })

  it('keeps the notices of two Stops apart: a user message starts the next turn', () => {
    const out = settleReplayedDiscardNotices([user('u'), n('a', 'one'), user('u2'), n('b', 'two'), n('c', 'three')])!
    expect(out.map((m) => m.id)).toEqual(['u', 'queue-discarded-replayed-a', 'u2', 'queue-discarded-replayed-b'])
    expect(out[3]!.discardedFollowUps!.map((i) => i.id)).toEqual(['b', 'c'])
  })

  it('is idempotent and returns null when nothing changes', () => {
    expect(settleReplayedDiscardNotices([user('u'), reply('r')])).toBeNull()
    expect(settleReplayedDiscardNotices([user('u'), n('a', 'one')])).toBeNull()
    const once = settleReplayedDiscardNotices([user('u'), n('a', 'one'), n('b', 'two')])!
    expect(settleReplayedDiscardNotices(once)).toBeNull()
  })

  it('never rewrites a live notice, and a follow-up already named adds nothing', () => {
    const live: ChatMessage = {
      id: 'queue-discarded-123', type: 'system', timestamp: 5, content: 'Not sent — Stop discarded 1 queued message: “one”',
      discardedFollowUps: [{ id: 'a', preview: 'one' }],
    }
    const out = settleReplayedDiscardNotices([user('u'), live, n('a', 'one')])!
    expect(out.map((m) => m.id)).toEqual(['u', 'queue-discarded-123'])
    expect(out[1]).toBe(live)
    // Two live notices of the same turn stay two (only a replayed one is ever merged).
    const live2 = { ...live, id: 'queue-discarded-456', discardedFollowUps: [{ id: 'b', preview: 'two' }] }
    expect(settleReplayedDiscardNotices([live, live2, n('c', 'three')])!.map((m) => m.id)).toEqual(['queue-discarded-123', 'queue-discarded-456'])
  })

  it('hasDiscardNoticeFor finds a notice by the follow-up it names', () => {
    expect(hasDiscardNoticeFor([n('a', 'one')], 'a')).toBe(true)
    expect(hasDiscardNoticeFor([n('a', 'one')], 'b')).toBe(false)
  })
})

describe('the live notice replaces the sender own bubble (#9795)', () => {
  const state = (messages: ChatMessage[], queued = ['a', 'b']) => ({
    queuedMessages: queued.map((id) => ({ clientMessageId: id, text: `text ${id}`, queuedAt: 1, status: 'confirmed' as const })),
    interruptedQueued: [],
    messages,
  })
  const bubbles: ChatMessage[] = [
    { id: 'u', type: 'user_input', content: 'hold', timestamp: 1 },
    { id: 'a', type: 'user_input', content: 'text a', timestamp: 2 },
    { id: 'b', type: 'user_input', content: 'text b', timestamp: 3 },
  ]

  it('removes the follow-up bubble as the notice names it, one dequeue at a time', () => {
    const first = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 1 }, 's')
      .discardNotice!(state(bubbles), 1000)!
    expect(first.messages.map((m) => m.id)).toEqual(['u', 'b', 'queue-discarded-1000'])
    const second = handleMessageDequeued({ sessionId: 's', clientMessageId: 'b', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!({ ...state(first.messages, ['b']), interruptedQueued: first.interruptedQueued }, 1500)!
    expect(second.messages.map((m) => m.id)).toEqual(['u', 'queue-discarded-1000'])
    expect(second.messages[1]!.content).toBe('Not sent — Stop discarded 2 queued messages: “text a”, “text b”')
  })

  it('a follow-up a notice already names is not named again, and its bubble goes', () => {
    const named = buildReplayedDiscardNotice('a', 'text a', 2)
    const patch = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!(state([...bubbles, named]), 99999)!
    expect(patch.messages.map((m) => m.id)).toEqual(['u', 'b', 'queue-discarded-replayed-a'])
    // Nothing left to do at all: no patch.
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!(state([bubbles[0]!, named]), 99999)).toBeNull()
  })

  it('a flush or a cancel leaves the bubble alone (no notice is built)', () => {
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'flush', queueLength: 0 }, 's').discardNotice).toBeUndefined()
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'cancelled', queueLength: 0 }, 's').discardNotice).toBeUndefined()
  })
})
