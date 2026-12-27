import { describe, it, expect } from 'vitest'
import {
  handleMessageDequeued,
  handleOutgoingQueueSnapshot,
  settleReplayedDiscardNotices,
  isDiscardNotice,
} from './outgoing-queue'
import type { ChatMessage, QueuedSessionMessage } from '../types'
import { handleMessage, applyMessageReconcile } from './stream'

/**
 * #9793 — a follow-up the daemon dropped because the agent exited or failed to start (a
 * `cancelled` dequeue carrying `notSentReason: 'start_failed'`) leaves the same "Not sent"
 * transcript notice a Stop does, built from the client's own queue model, with a reason
 * that is true here. The person's own cancel (no `notSentReason`) still just disappears.
 */

const bubble = (id: string, content = `text ${id}`, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, type: 'user_input', content, timestamp: 2, ...extra,
})
const queued = (id: string): QueuedSessionMessage => ({
  clientMessageId: id, text: `text ${id}`, queuedAt: 1, status: 'confirmed',
})
const state = (messages: ChatMessage[], ids = ['a', 'b']) => ({
  queuedMessages: ids.map(queued),
  interruptedQueued: [] as QueuedSessionMessage[],
  messages,
})
const failed = (id: string, queueLength = 0, extra: Record<string, unknown> = {}) =>
  handleMessageDequeued(
    { sessionId: 's', clientMessageId: id, queueLength, reason: 'cancelled', notSentReason: 'start_failed', ...extra },
    's',
  )
const base: ChatMessage[] = [{ id: 'u', type: 'user_input', content: 'hold', timestamp: 1 }, bubble('a'), bubble('b')]

describe('a start_failed dequeue names the follow-up in a "Not sent" notice (#9793)', () => {
  it('builds one notice naming both messages, from the queue model, and marks each bubble', () => {
    const first = failed('a', 1).discardNotice!(state(base), 1000)!
    expect(first.messages.find((m) => m.id === 'a')!.notSent).toBe('start_failed')
    const second = failed('b', 0).discardNotice!({ ...state(first.messages, ['b']), interruptedQueued: first.interruptedQueued }, 1500)!
    const notices = second.messages.filter(isDiscardNotice)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toBe('Not sent — the session could not send 2 queued messages: “text a”, “text b”')
    expect(notices[0]!.discardedFollowUps!.map((i) => i.id)).toEqual(['a', 'b'])
    expect(second.messages.filter((m) => m.notSent).map((m) => [m.id, m.notSent])).toEqual([['a', 'start_failed'], ['b', 'start_failed']])
  })

  it('says nothing about Stop, and a single message reads in the singular', () => {
    const one = failed('a').discardNotice!(state(base, ['a']), 5)!
    const text = one.messages.find(isDiscardNotice)!.content
    expect(text).toBe('Not sent — the session could not send 1 queued message: “text a”')
    expect(text).not.toMatch(/stop/i)
  })

  it('a client holding the bubble but not the queue entry still names the text', () => {
    const patch = failed('a').discardNotice!(state(base, []), 5)!
    expect(patch.messages.find(isDiscardNotice)!.content).toContain('“text a”')
  })

  it('does not join a Stop notice that is still the tail, and a Stop dequeue does not join it', () => {
    const stop = handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'interrupted', queueLength: 1 }, 's')
      .discardNotice!(state(base), 1000)!
    const after = failed('b').discardNotice!({ ...state(stop.messages, ['b']), interruptedQueued: stop.interruptedQueued }, 1100)!
    const notices = after.messages.filter(isDiscardNotice)
    expect(notices.map((n) => n.discardedFollowUps!.map((i) => i.id))).toEqual([['a'], ['b']])
    expect(notices[0]!.content).toContain('Stop discarded')
    expect(notices[1]!.content).not.toContain('Stop')
  })

  it('a repeated frame, or a notice that already names it, is not named twice', () => {
    const once = failed('a').discardNotice!(state(base, ['a']), 5)!
    expect(failed('a').discardNotice!(state(once.messages, ['a']), 6)).toBeNull()
  })
})

describe('what stays as it was (#9793)', () => {
  it('the person\'s own cancel (no notSentReason) and an unknown reason give no notice and remove the bubble', () => {
    for (const extra of [{ notSentReason: undefined }, { notSentReason: 'something-new' }, { notSentReason: 'cancelled' }]) {
      const h = failed('a', 0, extra)
      expect(h.discardNotice).toBeUndefined()
      expect(h.reconcileMessages!(base).map((m) => m.id)).toEqual(['u', 'b'])
    }
  })
  it('a refused follow-up is marked but gets no notice; flush gets neither', () => {
    expect(failed('a', 0, { notSentReason: 'refused' }).discardNotice).toBeUndefined()
    expect(handleMessageDequeued({ sessionId: 's', clientMessageId: 'a', reason: 'flush', queueLength: 0 }, 's').discardNotice).toBeUndefined()
  })
  it('the notice is a discard notice, so it stays in the chat flow', () => {
    const n = failed('a').discardNotice!(state(base, ['a']), 5)!.messages.find(isDiscardNotice)!
    expect(n.type).toBe('system')
  })
})

describe('a rebuilt transcript and a reconnect snapshot give the same notice (#9793)', () => {
  it('settle makes one notice for the start_failed bubbles of a turn, apart from a Stop\'s, and is idempotent', () => {
    const msgs = [
      bubble('u'),
      bubble('a', 'a', { notSent: 'interrupted' }),
      bubble('f', 'f', { notSent: 'start_failed' }),
      bubble('g', 'g', { notSent: 'start_failed' }),
      bubble('r', 'r', { notSent: 'refused' }),
    ]
    const out = settleReplayedDiscardNotices(msgs)!
    const notices = out.filter(isDiscardNotice)
    expect(notices.map((n) => n.discardedFollowUps!.map((i) => i.id))).toEqual([['a'], ['f', 'g']])
    expect(notices[1]!.content).toBe('Not sent — the session could not send 2 queued messages: “f”, “g”')
    expect(settleReplayedDiscardNotices(out)).toBeNull()
  })

  it('the snapshot\'s dropped ids mix refused and start_failed: the bubble keeps its mark but no notice names it, now or after a later settle', () => {
    // A client reconnects, its cursor passes the input, it disconnects before admission refuses
    // the follow-up: the snapshot lists it as dropped without saying why. A refused follow-up
    // gets no notice live or in a replay, so this one must not either.
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [{ clientMessageId: 'a', reason: 'cancelled' }], droppedClientMessageIds: ['a'] },
      's',
    )!
    const out = snap.reconcileMessages!([bubble('u'), bubble('a')])
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('start_failed')
    expect(out.filter(isDiscardNotice)).toHaveLength(0)
    expect(snap.reconcileMessages!(out)).toBe(out)
    expect(settleReplayedDiscardNotices(out)).toBeNull()
    expect(snap.discardNotice!(state(out, ['a']), 1)).toBeNull()
  })

  it.each(['start_failed', 'refused'])('a snapshot before replay clears the unattributed flag for %s', (reason) => {
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, droppedClientMessageIds: ['a'] },
      's',
    )!
    const held = snap.reconcileMessages!([bubble('u'), bubble('a')])
    expect(held.find((m) => m.id === 'a')!.notSentUnattributed).toBe(true)
    expect(settleReplayedDiscardNotices(held)).toBeNull()

    const entry = { messageType: 'user_input', messageId: 'a', content: 'text a', timestamp: 2, historySeq: 1, notSentReason: reason }
    const replay = handleMessage(entry, 's', true, held)
    expect(replay.shouldDispatch).toBe(false)
    if (replay.shouldDispatch) throw new Error('replay must reconcile the held bubble')
    expect(replay.reconcile).toBeDefined()
    const reconciled = applyMessageReconcile(held, replay.reconcile!)
    expect(reconciled.find((m) => m.id === 'a')!.notSent).toBe(reason)
    expect(reconciled.find((m) => m.id === 'a')!.notSentUnattributed).not.toBe(true)
    const settled = settleReplayedDiscardNotices(reconciled) ?? reconciled
    const notices = settled.filter(isDiscardNotice)
    expect(notices).toHaveLength(reason === 'start_failed' ? 1 : 0)
    if (reason === 'start_failed') {
      expect(notices[0]!.content).toBe('Not sent — the session could not send 1 queued message: “text a”')
      expect(notices[0]!.discardedFollowUps!.map((m) => m.id)).toEqual(['a'])
    }
    expect(settleReplayedDiscardNotices(settled)).toBeNull()
    expect(handleMessage(entry, 's', true, settled)).toEqual({ shouldDispatch: false })
  })

  it('a bubble a replay already marked start_failed still gets its notice from the snapshot', () => {
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], droppedClientMessageIds: ['a'] },
      's',
    )!
    const out = snap.reconcileMessages!([bubble('u'), bubble('a', 'text a', { notSent: 'start_failed' })])
    expect(out.filter(isDiscardNotice)).toHaveLength(1)
  })

  // #9981 — an up-to-date daemon names each dropped id's reason in `droppedNotSent`.
  const snapWith = (droppedNotSent: unknown) =>
    handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], droppedClientMessageIds: ['a', 'r'], droppedNotSent },
      's',
    )!

  it('a snapshot-only refused follow-up is marked refused with no notice; a start_failed one is marked and noticed once (#9981)', () => {
    const snap = snapWith([{ clientMessageId: 'a', reason: 'start_failed' }, { clientMessageId: 'r', reason: 'refused' }])
    const out = snap.reconcileMessages!([bubble('u'), bubble('a'), bubble('r')])
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('start_failed')
    expect(out.find((m) => m.id === 'r')!.notSent).toBe('refused')
    expect(out.find((m) => m.id === 'r')!.notSentUnattributed).toBeUndefined()
    const notices = out.filter(isDiscardNotice)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toBe('Not sent — the session could not send 1 queued message: “text a”')
    expect(notices[0]!.discardedFollowUps!.map((i) => i.id)).toEqual(['a'])
    // a second reconcile (a later snapshot) does not repeat the notice
    expect(snap.reconcileMessages!(out).filter(isDiscardNotice)).toHaveLength(1)
    expect(settleReplayedDiscardNotices(out)).toBeNull()
  })

  it('a droppedNotSent entry alone (no id list) still marks, and malformed or unknown entries are ignored (#9981)', () => {
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
        droppedNotSent: [{ clientMessageId: 'r', reason: 'refused' }, { clientMessageId: 'a', reason: 'weird' }, null, { reason: 'refused' }] },
      's',
    )!
    const out = snap.reconcileMessages!([bubble('u'), bubble('a'), bubble('r')])
    expect(out.find((m) => m.id === 'r')!.notSent).toBe('refused')
    expect(out.find((m) => m.id === 'a')!.notSent).toBeUndefined()
    expect(out.filter(isDiscardNotice)).toHaveLength(0)
  })

  it('an id the list names but droppedNotSent omits keeps the reason-less fallback (#9981)', () => {
    const snap = snapWith([{ clientMessageId: 'r', reason: 'refused' }])
    const out = snap.reconcileMessages!([bubble('u'), bubble('a'), bubble('r')])
    expect(out.find((m) => m.id === 'a')!.notSentUnattributed).toBe(true)
    expect(out.find((m) => m.id === 'r')!.notSent).toBe('refused')
    expect(out.filter(isDiscardNotice)).toHaveLength(0)
  })

  it('a named snapshot corrects the unattributed marks an earlier legacy snapshot left; an attributed mark is never changed (#9981)', () => {
    const legacy = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], droppedClientMessageIds: ['a', 'r'] },
      's',
    )!
    const first = legacy.reconcileMessages!([bubble('u'), bubble('a'), bubble('r')])
    expect(first.find((m) => m.id === 'r')!.notSentUnattributed).toBe(true)
    expect(first.filter(isDiscardNotice)).toHaveLength(0)
    const named = snapWith([{ clientMessageId: 'a', reason: 'start_failed' }, { clientMessageId: 'r', reason: 'refused' }])
    const out = named.reconcileMessages!(first)
    expect(out.find((m) => m.id === 'r')!.notSent).toBe('refused')
    expect(out.find((m) => m.id === 'r')!.notSentUnattributed).toBeUndefined()
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('start_failed')
    expect(out.find((m) => m.id === 'a')!.notSentUnattributed).toBeUndefined()
    const notices = out.filter(isDiscardNotice)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.discardedFollowUps!.map((i) => i.id)).toEqual(['a'])
    expect(named.reconcileMessages!(out).filter(isDiscardNotice)).toHaveLength(1)
    // a later legacy-only snapshot does not downgrade the named marks
    const again = legacy.reconcileMessages!(out)
    expect(again.find((m) => m.id === 'r')!.notSent).toBe('refused')
    expect(again.find((m) => m.id === 'r')!.notSentUnattributed).toBeUndefined()
    expect(again.filter(isDiscardNotice)).toHaveLength(1)
  })

  it('a bubble already marked refused (attributed) is not overridden by a start_failed name (#9981)', () => {
    const named = snapWith([{ clientMessageId: 'r', reason: 'start_failed' }])
    const out = named.reconcileMessages!([bubble('u'), bubble('r', 'text r', { notSent: 'refused' })])
    expect(out.find((m) => m.id === 'r')!.notSent).toBe('refused')
  })
})
