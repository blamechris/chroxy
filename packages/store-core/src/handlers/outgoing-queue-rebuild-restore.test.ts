import { describe, it, expect, afterEach } from 'vitest'
import { handleMessage } from './stream'
import {
  handleMessageDequeued,
  handleOutgoingQueueSnapshot,
  settleReplayedDiscardNotices,
} from './outgoing-queue'
import {
  reconcileReplayStart,
  reconcileReplayEnd,
  replayDedupCache,
  resetReplayReconcile,
} from '../replay-reconcile'
import type { ChatMessage, QueuedSessionMessage } from '../types'

/**
 * #9825 / #9824 -- after a rebuild a follow-up the daemon still holds is a queue entry
 * again, the turn's waiting row sits above the queued follow-ups as it does live, and a
 * follow-up that left the queue without reaching the provider (cancelled by hand, its
 * start failed) is removed or rebuilt as "Not sent" while one that ran carries no mark.
 */

const user = (id: string, content = id, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  type: 'user_input',
  content,
  timestamp: 10,
  ...extra,
})
const entry = (id: string, text = id): QueuedSessionMessage => ({
  clientMessageId: id,
  text,
  queuedAt: 1,
  status: 'confirmed',
})
const snap = (extra: Record<string, unknown>) =>
  handleOutgoingQueueSnapshot(
    { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], ...extra },
    's',
  )!

describe('the snapshot restores the queue entry of a replayed follow-up (#9825)', () => {
  it('a listed id whose bubble the page holds becomes a confirmed entry with the bubble text', () => {
    const b = snap({ queuedClientMessageIds: ['q1'], queueLength: 1 })
    const out = b.restoreQueued!([], [user('u'), user('q1', 'the follow-up text')])
    expect(out).toEqual([{ clientMessageId: 'q1', text: 'the follow-up text', queuedAt: 10, status: 'confirmed' }])
  })

  it('restores several in the snapshot order and keeps entries the page already holds', () => {
    const b = snap({ queuedClientMessageIds: ['a', 'b', 'c'], queueLength: 3 })
    const held = entry('b', 'held text')
    const out = b.restoreQueued!([held], [user('u'), user('a'), user('b'), user('c')])
    expect(out.map((q) => q.clientMessageId)).toEqual(['a', 'b', 'c'])
    expect(out[1]).toBe(held)
  })

  it('does nothing for an id the page holds no bubble for, or a bubble already marked Not sent', () => {
    const b = snap({ queuedClientMessageIds: ['ghost', 'marked'], queueLength: 2 })
    const queue = [entry('other')]
    const out = b.restoreQueued!(queue, [user('marked', 'x', { notSent: 'interrupted' })])
    expect(out).toBe(queue)
  })

  it('a second snapshot changes nothing (same array back)', () => {
    const b = snap({ queuedClientMessageIds: ['q1'], queueLength: 1 })
    const once = b.restoreQueued!([], [user('q1')])
    expect(b.restoreQueued!(once, [user('q1')])).toBe(once)
  })

  it('an empty snapshot offers no restore', () => {
    expect(snap({}).restoreQueued).toBeUndefined()
  })
})

describe('a follow-up cancelled by hand is removed, one the daemon dropped reads Not sent (#9824)', () => {
  const replayed = (id: string, reason?: string) =>
    handleMessage(
      {
        type: 'message',
        messageType: 'user_input',
        messageId: id,
        content: 'text',
        timestamp: 100,
        historySeq: 5,
        ...(reason ? { notSentReason: reason } : {}),
      },
      's1',
      true,
      [],
    )

  it('a replayed entry marked start_failed or refused is a marked bubble', () => {
    for (const reason of ['start_failed', 'refused']) {
      const r = replayed('q1', reason)
      if (!r.shouldDispatch) throw new Error('unreachable')
      expect(r.chatMessage.notSent).toBe(reason)
    }
  })

  it('a follow-up that ran carries no mark', () => {
    const r = replayed('q1')
    if (!r.shouldDispatch) throw new Error('unreachable')
    expect('notSent' in r.chatMessage).toBe(false)
  })

  it('no Stop notice names a start_failed or refused bubble, and it does not split a Stop group; a start_failed one has its own notice (#9793)', () => {
    const msgs = [
      user('u'),
      user('a', 'a', { notSent: 'interrupted' }),
      user('f', 'f', { notSent: 'start_failed' }),
      user('r', 'r', { notSent: 'refused' }),
      user('b', 'b', { notSent: 'interrupted' }),
    ]
    const out = settleReplayedDiscardNotices(msgs)!
    const notices = out.filter((m) => m.discardedFollowUps)
    expect(notices.map((n) => n.discardedFollowUps!.map((i) => i.id))).toEqual([['f'], ['a', 'b']])
    expect(notices[0]!.content).not.toContain('Stop')
    expect(notices[1]!.content).toContain('Stop discarded')
    // A refused follow-up alone is marked on its bubble only.
    expect(settleReplayedDiscardNotices([user('u'), user('r', 'r', { notSent: 'refused' })])).toBeNull()
  })

  it('the live cancelled frame REMOVES the held bubble on every page; start_failed marks it; flush and an unknown id change nothing', () => {
    const held = [user('u'), user('q1', 'text')]
    const hand = handleMessageDequeued({ sessionId: 's', clientMessageId: 'q1', queueLength: 0, reason: 'cancelled' }, 's')
    const out = hand.reconcileMessages!(held)
    expect(out.map((m) => m.id)).toEqual(['u'])
    expect(hand.discardNotice).toBeUndefined()
    expect(hand.cancelDeliveryFor).toBe('q1') // #10088: the record settles, so a queued snapshot releases
    expect(hand.reconcileMessages!(out)).toBe(out)
    expect(hand.reconcileMessages!([user('u')]).length).toBe(1)
    // A bubble a Stop already marked is not removed.
    const marked = [user('q1', 'text', { notSent: 'interrupted' })]
    expect(hand.reconcileMessages!(marked)).toBe(marked)

    for (const reason of ['start_failed', 'refused']) {
      const dropped = handleMessageDequeued(
        { sessionId: 's', clientMessageId: 'q1', queueLength: 0, reason: 'cancelled', notSentReason: reason },
        's',
      )
      const marks = dropped.reconcileMessages!(held)
      expect(marks.map((m) => m.id)).toEqual(['u', 'q1'])
      expect(marks.find((m) => m.id === 'q1')!.notSent).toBe(reason)
    }
    // A reason the client does not know on a cancelled frame is a plain cancel.
    const odd = handleMessageDequeued({ sessionId: 's', clientMessageId: 'q1', queueLength: 0, reason: 'cancelled', notSentReason: 'something' }, 's')
    expect(odd.reconcileMessages!(held).map((m) => m.id)).toEqual(['u'])
    const flush = handleMessageDequeued({ sessionId: 's', clientMessageId: 'q1', queueLength: 0, reason: 'flush' }, 's')
    expect(flush.reconcileMessages).toBeUndefined()
  })

  it('the snapshot removes a held bubble for a cancelled departure and for cancelledClientMessageIds; dropped ids are marked, with no notice because the snapshot cannot say why (#9793)', () => {
    const viaRecord = snap({ recentlyDequeued: [{ clientMessageId: 'q1', reason: 'cancelled' }] })
    expect(viaRecord.reconcileMessages!([user('u'), user('q1')]).map((m) => m.id)).toEqual(['u'])

    const viaHistory = snap({ cancelledClientMessageIds: ['q2', 'ghost', ''] })
    const out2 = viaHistory.reconcileMessages!([user('u'), user('q2')])
    expect(out2.map((m) => m.id)).toEqual(['u'])
    expect(viaHistory.reconcileMessages!(out2)).toBe(out2)

    // The daemon's record says `cancelled` for a dropped follow-up too: the history list decides.
    const dropped = snap({ recentlyDequeued: [{ clientMessageId: 'd', reason: 'cancelled' }], droppedClientMessageIds: ['d'] })
    const out3 = dropped.reconcileMessages!([user('u'), user('d')])
    expect(out3.map((m) => m.id)).toEqual(['u', 'd'])
    expect(out3[1]!.notSent).toBe('start_failed')
    expect(out3.filter((m) => m.discardedFollowUps)).toHaveLength(0)
  })

  it('departed entries leave the queue, a Stop id in the same snapshot still gets its notice, a removed bubble is not restored', () => {
    const b = snap({
      queuedClientMessageIds: [],
      cancelledClientMessageIds: ['c'],
      droppedClientMessageIds: ['d'],
      notSentClientMessageIds: ['s1'],
    })
    expect(b.applyTo([entry('c'), entry('d'), entry('s1')]).queuedMessages).toEqual([])
    const out = b.reconcileMessages!([user('u'), user('c'), user('d'), user('s1')])
    expect(out.find((m) => m.id === 'c')).toBeUndefined()
    expect(out.find((m) => m.id === 'd')!.notSent).toBe('start_failed')
    expect(out.find((m) => m.id === 's1')!.notSent).toBe('interrupted')
    // Only the Stop's follow-up is named; the snapshot's dropped id is marked without a notice.
    expect(out.filter((m) => m.discardedFollowUps).map((m) => m.discardedCause ?? 'stop')).toEqual(['stop'])
  })

  it('an older daemon (no lists, no cancelled record) gives no reconcile', () => {
    expect(snap({}).reconcileMessages).toBeUndefined()
    expect(snap({ cancelledClientMessageIds: 'a' }).reconcileMessages).toBeUndefined()
    expect(snap({ droppedClientMessageIds: [] }).reconcileMessages).toBeUndefined()
  })
})

describe('the waiting row stays above the queued follow-ups across a rebuild (#9825)', () => {
  afterEach(() => resetReplayReconcile({ clearCursors: true }))
  const SID = 's1'

  /** A full replay delivering `replayed`; the live thinking row survives the swap. */
  function rebuild(before: ChatMessage[], replayed: ChatMessage[], queuedMessageIds: string[]): ChatMessage[] {
    reconcileReplayStart(SID, true, before, undefined, { turnInFlight: true })
    let current = before
    for (const m of replayed) {
      const cache = replayDedupCache(SID, current) as ChatMessage[]
      if (!cache.some((c) => c.id === m.id)) current = [...current, m]
    }
    const { swappedMessages } = reconcileReplayEnd(SID, current, undefined, {
      streamingMessageId: null,
      turnInFlight: true,
      queuedMessageIds,
    })
    return (swappedMessages as ChatMessage[] | null) ?? current
  }

  const waiting: ChatMessage = {
    id: 'think-1',
    type: 'thinking',
    content: 'working',
    timestamp: 11,
    thinkingStreaming: true,
  }

  it('the live waiting row goes ahead of the queued bubbles the replay brought back', () => {
    const before = [user('u'), waiting, user('q1'), user('q2')]
    const out = rebuild(before, [user('u'), user('q1'), user('q2')], ['q1', 'q2'])
    expect(out.map((m) => m.id)).toEqual(['u', 'think-1', 'q1', 'q2'])
  })

  it('a follow-up that is not queued (it ran) stays where the replay put it, before the row', () => {
    const before = [user('u'), waiting, user('ran')]
    const out = rebuild(before, [user('u'), user('ran')], [])
    expect(out.map((m) => m.id)).toEqual(['u', 'ran', 'think-1'])
  })

  it('a queued bubble marked Not sent is not treated as queued', () => {
    const before = [user('u'), waiting]
    const out = rebuild(before, [user('u'), user('q1', 'q1', { notSent: 'interrupted' })], ['q1'])
    expect(out.map((m) => m.id)).toEqual(['u', 'q1', 'think-1'])
  })
})
