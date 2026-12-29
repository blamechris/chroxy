import { describe, it, expect } from 'vitest'
import { handleMessage, applyMessageReconcile } from './stream'
import { handleMessageDequeued, handleOutgoingQueueSnapshot, settleReplayedDiscardNotices, markFollowUpNotSent, lastSentUserInput, settleReplayedDiscardNoticesAtReplayEnd } from './outgoing-queue'
import { reconcileReplayStart, reconcileReplayEnd } from '../replay-reconcile'
import type { ChatMessage } from '../types'

/**
 * #9795 -- a replayed user message the daemon's history marks as discarded by a Stop
 * is rebuilt as the ordinary bubble with its whole text, marked `notSent`; the one
 * notice per Stop is made once the replay is over.
 */

const marked = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
  type: 'message', messageType: 'user_input', messageId: id, content, timestamp: 100, historySeq: 5,
  notSentReason: 'interrupted', ...extra,
})

describe('handleMessage: a replayed follow-up marked not sent (#9795)', () => {
  it('becomes the ordinary bubble with the whole text and the mark', () => {
    const long = 'x'.repeat(300)
    const r = handleMessage(marked('q1', long), 's1', true, [])
    expect(r.shouldDispatch).toBe(true)
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect(r.chatMessage.type).toBe('user_input')
    expect(r.chatMessage.id).toBe('q1')
    expect(r.chatMessage.content === long).toBe(true)
    expect(r.chatMessage.notSent).toBe('interrupted')
  })

  it('an unmarked replayed user message has no mark', () => {
    const r = handleMessage(marked('q1', 'hi', { notSentReason: undefined }), 's1', true, [])
    // The bubble IS there, as an ordinary message (a dropped frame would also have no field).
    expect(r.shouldDispatch).toBe(true)
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect(r.chatMessage.type).toBe('user_input')
    expect(r.chatMessage.content).toBe('hi')
    expect('notSent' in r.chatMessage).toBe(false)
  })

  it('a reason this client does not know still marks the bubble not sent (fails towards "not sent")', () => {
    for (const reason of ['something-new', 'unknown']) {
      const r = handleMessage(marked('q1', 'x', { notSentReason: reason }), 's1', true, [])
      expect(r.shouldDispatch).toBe(true)
      if (!r.shouldDispatch) throw new Error('unreachable')
      expect(r.chatMessage.type).toBe('user_input')
      expect(r.chatMessage.content).toBe('x')
      expect(r.chatMessage.notSent).toBe(reason)
    }
  })

  it('an empty reason is not a mark', () => {
    const r = handleMessage(marked('q1', 'x', { notSentReason: '' }), 's1', true, [])
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect('notSent' in r.chatMessage).toBe(false)
  })

  it('an unknown reason also marks a bubble the client already holds', () => {
    const held: ChatMessage = { id: 'q1', type: 'user_input', content: 'x', timestamp: 1 }
    const r = handleMessage(marked('q1', 'x', { notSentReason: 'something-new' }), 's1', true, [held])
    expect(r.shouldDispatch).toBe(false)
    expect(r.shouldDispatch === false && r.reconcile?.patch).toEqual({ notSent: 'something-new', userInputReplay: { seq: 5, notSent: 'something-new', supersedesRefusal: false } })
  })

  it('a bubble the client already holds under that id is marked in place; a marked one is left alone', () => {
    const held: ChatMessage = { id: 'q1', type: 'user_input', content: 'hi', timestamp: 1 }
    const r = handleMessage(marked('q1', 'hi'), 's1', true, [held])
    expect(r.shouldDispatch).toBe(false)
    expect(!r.shouldDispatch && r.reconcile?.target === held).toBe(true)
    expect(!r.shouldDispatch && r.reconcile?.patch).toEqual({ notSent: 'interrupted', userInputReplay: { seq: 5, notSent: 'interrupted', supersedesRefusal: false } })
    if (r.shouldDispatch || !r.reconcile) throw new Error('expected held-message reconciliation')
    const done = handleMessage(marked('q1', 'hi'), 's1', true, applyMessageReconcile([held], r.reconcile))
    expect(done.shouldDispatch).toBe(false)
    expect(!done.shouldDispatch && done.reconcile).toBeUndefined()
  })

  it('outside a replay a marked frame is still dropped', () => {
    expect(handleMessage(marked('q1', 'x'), 's1', false, []).shouldDispatch).toBe(false)
  })
})

describe('settleReplayedDiscardNotices (#9795)', () => {
  const user = (id: string, content = id): ChatMessage => ({ id, type: 'user_input', content, timestamp: 1 })
  const bubble = (id: string, content = id): ChatMessage => ({ id, type: 'user_input', content, timestamp: 10, notSent: 'interrupted' })
  const reply = (id: string): ChatMessage => ({ id, type: 'response', content: 'r', timestamp: 2 })
  const noticeIds = (ms: ChatMessage[] | null) => (ms ?? []).filter((m) => m.discardedFollowUps).map((m) => m.id)

  it('makes one notice per Stop, directly after the last marked bubble, worded like the live one', () => {
    const out = settleReplayedDiscardNotices([user('u'), reply('r'), bubble('a', 'one'), bubble('b', 'two'), reply('r2')])!
    expect(out.map((m) => m.id)).toEqual(['u', 'r', 'a', 'b', 'queue-discarded-replayed-a', 'r2'])
    const n = out[4]!
    expect(n.content).toBe('Not sent — Stop discarded 2 queued messages: “one”, “two”')
    expect(n.discardedFollowUps).toEqual([{ id: 'a', preview: 'one' }, { id: 'b', preview: 'two' }])
  })

  it('keeps the bubble text whole while the notice preview is cut', () => {
    const long = 'y'.repeat(250)
    const out = settleReplayedDiscardNotices([user('u'), bubble('a', long)])!
    expect(out[1]!.content === long).toBe(true)
    expect(out[2]!.content.length < 150).toBe(true)
  })

  it('a reply between two marked bubbles of one turn still gives one notice; an unmarked user message splits Stops', () => {
    expect(noticeIds(settleReplayedDiscardNotices([user('u'), bubble('a'), reply('r'), bubble('b')]))).toHaveLength(1)
    const out = settleReplayedDiscardNotices([user('u'), bubble('a'), user('u2'), bubble('b'), bubble('c')])!
    expect(out.map((m) => m.id)).toEqual(['u', 'a', 'queue-discarded-replayed-a', 'u2', 'b', 'c', 'queue-discarded-replayed-b'])
  })

  it('is idempotent, and null when nothing is marked', () => {
    expect(settleReplayedDiscardNotices([user('u'), reply('r')])).toBeNull()
    const once = settleReplayedDiscardNotices([user('u'), bubble('a'), bubble('b')])!
    expect(settleReplayedDiscardNotices(once)).toBeNull()
  })

  it('adds nothing for a follow-up a live notice already names', () => {
    const live: ChatMessage = {
      id: 'queue-discarded-123', type: 'system', timestamp: 5, content: 'x', discardedFollowUps: [{ id: 'a', preview: 'one' }],
    }
    expect(settleReplayedDiscardNotices([user('u'), bubble('a'), live])).toBeNull()
  })
})

describe('the live notice marks the sender own bubble and keeps it (#9795)', () => {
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

  it('marks the follow-up bubble as the notice names it, one dequeue at a time, and never removes it', () => {
    const first = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 1 }, 's')
      .discardNotice!(state(bubbles), 1000)!
    expect(first.messages.map((m) => m.id)).toEqual(['u', 'a', 'b', 'queue-discarded-1000'])
    expect(first.messages.map((m) => m.notSent)).toEqual([undefined, 'interrupted', undefined, undefined])
    const second = handleMessageDequeued({ sessionId: 's', clientMessageId: 'b', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!({ ...state(first.messages, ['b']), interruptedQueued: first.interruptedQueued }, 1500)!
    expect(second.messages.map((m) => m.id)).toEqual(['u', 'a', 'b', 'queue-discarded-1000'])
    expect(second.messages.filter((m) => m.notSent).map((m) => m.id)).toEqual(['a', 'b'])
    expect(second.messages[3]!.content).toBe('Not sent — Stop discarded 2 queued messages: “text a”, “text b”')
  })

  it('an interrupted dequeue returns the follow-up to cancel the delivery record of; flush and cancelled do not (#9795)', () => {
    const live = (reason: string) => handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason, queueLength: 0 }, 's')
    expect(live('interrupted').cancelDeliveryFor).toBe('a')
    expect(live('flush').cancelDeliveryFor).toBeUndefined()
    expect(live('cancelled').cancelDeliveryFor).toBeUndefined()
  })

  it('a page with no bubble for it changes nothing but the notice', () => {
    const patch = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!(state([bubbles[0]!]), 99)!
    expect(patch.messages.map((m) => m.id)).toEqual(['u', 'queue-discarded-99'])
  })

  it('a notice that already names it is not repeated, but the bubble is marked', () => {
    const named: ChatMessage = {
      id: 'queue-discarded-replayed-a', type: 'system', timestamp: 2, content: 'x', discardedFollowUps: [{ id: 'a', preview: 'text a' }],
    }
    const patch = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!(state([...bubbles, named]), 99999)!
    expect(patch.messages.filter((m) => m.discardedFollowUps)).toHaveLength(1)
    expect(patch.messages.find((m) => m.id === 'a')!.notSent).toBe('interrupted')
    const marked = markFollowUpNotSent([bubbles[0]!, { ...bubbles[1]!, notSent: 'interrupted' }, named], 'a')
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 0 }, 's')
      .discardNotice!(state(marked), 99999)).toBeNull()
  })

  it('a flush or a cancel leaves the bubble alone (no notice is built)', () => {
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'flush', queueLength: 0 }, 's').discardNotice).toBeUndefined()
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'cancelled', queueLength: 0 }, 's').discardNotice).toBeUndefined()
  })
})

describe('one notice per Stop: the cases a rebuild groups differently from the live page (#9795)', () => {
  const user = (id: string): ChatMessage => ({ id, type: 'user_input', content: `text ${id}`, timestamp: 1 })
  const bubble = (id: string): ChatMessage => ({ id, type: 'user_input', content: `text ${id}`, timestamp: 10, notSent: 'interrupted' })
  const named = (ms: ChatMessage[]) => ms.flatMap((m) => m.discardedFollowUps?.map((d) => d.id) ?? [])
  const expectEachNamedOnce = (ms: ChatMessage[], ids: string[]) => {
    expect(named(ms).slice().sort()).toEqual(ids.slice().sort())
    expect(settleReplayedDiscardNotices(ms)).toBeNull()
  }

  it('a follow-up cancelled between two a later Stop discards: two notices, each discarded one named once', () => {
    const out = settleReplayedDiscardNotices([user('u'), bubble('a'), user('b-cancelled'), bubble('c')])!
    expectEachNamedOnce(out, ['a', 'c'])
    expect(out.filter((m) => m.discardedFollowUps)).toHaveLength(2)
  })

  it('two Stops with no ordinary message between them: one notice naming all of them once', () => {
    const out = settleReplayedDiscardNotices([user('u'), bubble('a'), bubble('b')])!
    expectEachNamedOnce(out, ['a', 'b'])
    expect(out.filter((m) => m.discardedFollowUps)).toHaveLength(1)
  })

  it('one Stop whose messages arrive in two replay windows: two notices, none named twice', () => {
    const first = settleReplayedDiscardNotices([user('u'), bubble('a')])!
    const second = settleReplayedDiscardNotices([...first, bubble('b')])!
    expectEachNamedOnce(second, ['a', 'b'])
    expect(second.filter((m) => m.discardedFollowUps)).toHaveLength(2)
  })
})

describe('the snapshot names the follow-ups the daemon history marks not sent (#9795)', () => {
  const user = (id: string, content = id): ChatMessage => ({ id, type: 'user_input', content, timestamp: 1 })
  const snap = (extra: Record<string, unknown>) =>
    handleOutgoingQueueSnapshot({ sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], ...extra }, 's')!

  it('marks an unmarked held bubble and adds the one notice; a second snapshot changes nothing', () => {
    const long = 'w'.repeat(300)
    const b = snap({ notSentClientMessageIds: ['a', 'b'] })
    const once = b.reconcileMessages!([user('u'), user('a', long), user('b')])
    expect(once.map((m) => m.id)).toEqual(['u', 'a', 'b', 'queue-discarded-replayed-a'])
    expect(once.filter((m) => m.notSent).map((m) => m.id)).toEqual(['a', 'b'])
    expect(once[1]!.content === long).toBe(true)
    expect(b.reconcileMessages!(once)).toBe(once)
  })

  it('no second notice for a bubble a notice already names, and no bubble is invented for an id the page does not hold', () => {
    const named: ChatMessage = { id: 'queue-discarded-5', type: 'system', content: 'x', timestamp: 2, discardedFollowUps: [{ id: 'a', preview: 'a' }] }
    const out = snap({ notSentClientMessageIds: ['a', 'ghost'] }).reconcileMessages!([user('a'), named])
    expect(out.filter((m) => m.discardedFollowUps)).toHaveLength(1)
    expect(out.map((m) => m.id)).toEqual(['a', 'queue-discarded-5'])
    expect(out[0]!.notSent).toBe('interrupted')
  })

  it('a follow-up still pending locally, not listed as queued, with no departure record, named only in notSentClientMessageIds: out of the queue, bubble marked, one notice', () => {
    const b = snap({ notSentClientMessageIds: ['p'] })
    const pending = [{ clientMessageId: 'p', text: 'pending text', queuedAt: 1, status: 'pending' as const }]
    expect(b.applyTo(pending).queuedMessages).toEqual([])
    const out = b.reconcileMessages!([user('u'), user('p', 'pending text')])
    expect(out.map((m) => m.id)).toEqual(['u', 'p', 'queue-discarded-replayed-p'])
    expect(out.find((m) => m.id === 'p')!.notSent).toBe('interrupted')
    expect(out.filter((m) => m.discardedFollowUps).length).toBe(1)
  })

  it('honours at most 100 ids, each 1 to 128 characters; the rest is ignored', () => {
    const many = Array.from({ length: 120 }, (_, i) => `id-${i}`)
    const b = snap({ notSentClientMessageIds: many })
    const held = many.map((id) => user(id))
    const out = b.reconcileMessages!(held)
    expect(out.filter((m) => m.notSent).length).toBe(100)
    expect(out.find((m) => m.id === 'id-100')!.notSent).toBeUndefined()
    const long = 'x'.repeat(129)
    const exact = 'y'.repeat(128)
    const out2 = snap({ notSentClientMessageIds: [long, exact, ''] }).reconcileMessages!([user(long), user(exact)])
    expect(out2.find((m) => m.id === long)!.notSent).toBeUndefined()
    expect(out2.find((m) => m.id === exact)!.notSent).toBe('interrupted')
  })

  it('lists at most 10 queued ids; an entry past the tenth counts as departed', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `q${i}`)
    const r = handleOutgoingQueueSnapshot({ sessionId: 's', queuedClientMessageIds: ids, queueLength: 12, recentlyDequeued: [] }, 's')!
    const queue = ids.map((id) => ({ clientMessageId: id, text: id, queuedAt: 1, status: 'confirmed' as const }))
    const after = r.applyTo!(queue).queuedMessages
    expect(after.map((q) => q.clientMessageId)).toEqual(ids.slice(0, 10))
  })

  it('an older daemon (no field) and a malformed one give no reconcile', () => {
    expect(snap({}).reconcileMessages).toBeUndefined()
    expect(snap({ notSentClientMessageIds: 'a' }).reconcileMessages).toBeUndefined()
    expect(snap({ notSentClientMessageIds: [] }).reconcileMessages).toBeUndefined()
  })
})

describe('lastSentUserInput skips a discarded follow-up (#9795)', () => {
  const u = (id: string, notSent?: string): ChatMessage => ({ id, type: 'user_input', content: id, timestamp: 1, ...(notSent ? { notSent } : {}) })
  it('returns the newest user message that was sent', () => {
    expect(lastSentUserInput([u('a'), u('b', 'interrupted'), { id: 'r', type: 'response', content: '', timestamp: 2 }])?.id).toBe('a')
    expect(lastSentUserInput([u('a'), u('b')])?.id).toBe('b')
  })
  it('is undefined when every user message was discarded, or there is none', () => {
    expect(lastSentUserInput([u('a', 'interrupted')])).toBeUndefined()
    expect(lastSentUserInput([])).toBeUndefined()
  })
})


describe('legacy daemon history stays out of the transcript (#10147)', () => {
  for (const notSentReason of ['daemon_restarted', undefined]) {
    it(`replay → settlement → snapshot hides srv-existing with reason ${notSentReason}`, () => {
      let messages: ChatMessage[] = []
      reconcileReplayStart('legacy-history', false, messages)
      for (const id of ['srv-existing', 'client-existing']) {
        const result = handleMessage(marked(id, id, { notSentReason }), 's', true, messages)
        if (result.shouldDispatch) messages.push(result.chatMessage)
      }
      expect(messages.map((m) => m.id)).toEqual(['client-existing'])
      expect(settleReplayedDiscardNoticesAtReplayEnd('legacy-history', messages)).toBeNull()
      const end = reconcileReplayEnd('legacy-history', messages)
      messages = (end.swappedMessages as ChatMessage[] | null) ?? messages
      messages = settleReplayedDiscardNoticesAtReplayEnd('legacy-history', messages) ?? messages
      expect(messages.some((m) => m.id === 'srv-existing' || m.discardedFollowUps?.some((d) => d.id === 'srv-existing'))).toBe(false)
      if (notSentReason) {
        expect(messages.find((m) => m.id === 'client-existing')?.notSent).toBe(notSentReason)
        expect(messages.flatMap((m) => m.discardedFollowUps?.map((d) => d.id) ?? [])).toEqual(['client-existing'])
      }
      const snapshot = handleOutgoingQueueSnapshot({ queuedClientMessageIds: [], droppedNotSent: [
        { clientMessageId: 'srv-existing', reason: 'daemon_restarted' },
        { clientMessageId: 'client-existing', reason: 'daemon_restarted' },
      ] }, 's')!
      messages = snapshot.reconcileMessages!(messages)
      expect(messages.filter((m) => m.type === 'user_input').map((m) => m.id)).toEqual(['client-existing'])
      expect(messages.filter((m) => m.notSent).map((m) => m.id)).toEqual(['client-existing'])
      expect(messages.flatMap((m) => m.discardedFollowUps?.map((d) => d.id) ?? [])).toEqual(['client-existing'])
    })
  }
  it('settles a previously held marked daemon bubble without a notice', () => {
    const held: ChatMessage[] = [{ id: 'srv-existing', type: 'user_input', content: 'wake', timestamp: 1, notSent: 'daemon_restarted' }]
    expect(settleReplayedDiscardNoticesAtReplayEnd('s', held)).toEqual([])
  })
})
