import { describe, it, expect } from 'vitest'
import {
  handleMessageDequeued,
  handleOutgoingQueueSnapshot,
  settleReplayedDiscardNotices,
  isDiscardNotice,
  isNotSentWithoutStop,
  NOT_SENT_DAEMON_RESTARTED,
} from './outgoing-queue'
import type { ChatMessage } from '../types'
import { handleMessage, applyMessageReconcile } from './stream'

/**
 * #10063 — a follow-up still queued when the daemon restarted is marked `daemon_restarted`
 * (not `start_failed`) and the "Not sent" notice says the daemon restarted. The wording is
 * built here once, so the dashboard and the app both show it. A reason the client does not
 * know (an older client meeting this one, or the reverse) still reads "not sent".
 */

const bubble = (id: string, content = `text ${id}`, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, type: 'user_input', content, timestamp: 2, ...extra,
})

describe('a daemon_restarted mark (#10063)', () => {
  it('is a dropped reason: no Stop notice names it', () => {
    expect(NOT_SENT_DAEMON_RESTARTED).toBe('daemon_restarted')
    expect(isNotSentWithoutStop('daemon_restarted')).toBe(true)
  })

  it('gets one notice of its own saying the daemon restarted, apart from a start_failed one', () => {
    const out = settleReplayedDiscardNotices([
      bubble('u'),
      bubble('a', 'a', { notSent: 'daemon_restarted' }),
      bubble('b', 'b', { notSent: 'daemon_restarted' }),
      bubble('c', 'c', { notSent: 'start_failed' }),
    ])!
    const notices = out.filter(isDiscardNotice)
    expect(notices.map((n) => n.content)).toEqual([
      'Not sent — the daemon restarted before 2 queued messages could be sent: “a”, “b”',
      'Not sent — the session could not send 1 queued message: “c”',
    ])
    expect(notices[0]!.discardedCause).toBe('daemon_restarted')
    expect(settleReplayedDiscardNotices(out)).toBeNull()
  })

  it('reads in the singular and never mentions Stop', () => {
    const out = settleReplayedDiscardNotices([bubble('u'), bubble('a', 'a', { notSent: 'daemon_restarted' })])!
    const text = out.find(isDiscardNotice)!.content
    expect(text).toBe('Not sent — the daemon restarted before 1 queued message could be sent: “a”')
    expect(text).not.toMatch(/stop/i)
  })

  it('a replayed history entry carrying it is rebuilt as a "Not sent" bubble', () => {
    const entry = { messageType: 'user_input', messageId: 'a', content: 'text a', timestamp: 2, historySeq: 1, notSentReason: 'daemon_restarted' }
    const held = [bubble('u'), bubble('a')]
    const replay = handleMessage(entry, 's', true, held)
    if (replay.shouldDispatch) throw new Error('replay must reconcile the held bubble')
    const out = applyMessageReconcile(held, replay.reconcile!)
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('daemon_restarted')
  })

  it('the snapshot names it: marked daemon_restarted, noticed once, and a repeat adds nothing', () => {
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
        droppedClientMessageIds: ['a'], droppedNotSent: [{ clientMessageId: 'a', reason: 'daemon_restarted' }] },
      's',
    )!
    const out = snap.reconcileMessages!([bubble('u'), bubble('a')])
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('daemon_restarted')
    expect(out.find((m) => m.id === 'a')!.notSentUnattributed).toBeUndefined()
    const notices = out.filter(isDiscardNotice)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toContain('the daemon restarted')
    expect(snap.reconcileMessages!(out).filter(isDiscardNotice)).toHaveLength(1)
  })
})

describe('compatibility (#10063)', () => {
  it('an old start_failed history entry still renders as before', () => {
    const out = settleReplayedDiscardNotices([bubble('u'), bubble('a', 'a', { notSent: 'start_failed' })])!
    expect(out.find(isDiscardNotice)!.content).toBe('Not sent — the session could not send 1 queued message: “a”')
  })

  it('a newer daemon\'s snapshot meeting a client that lists only the old reasons: the id list alone still marks the bubble', () => {
    // What an older client sees: the unknown reason in droppedNotSent is skipped, the id list marks.
    const snap = handleOutgoingQueueSnapshot(
      { sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
        droppedClientMessageIds: ['a'], droppedNotSent: [{ clientMessageId: 'a', reason: 'some_future_reason' }] },
      's',
    )!
    const out = snap.reconcileMessages!([bubble('u'), bubble('a')])
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('start_failed')
    expect(out.find((m) => m.id === 'a')!.notSentUnattributed).toBe(true)
  })

  it('an unrecognised reason on a replayed entry still reads "not sent" and does not throw', () => {
    const entry = { messageType: 'user_input', messageId: 'a', content: 'text a', timestamp: 2, historySeq: 1, notSentReason: 'some_future_reason' }
    const held = [bubble('u'), bubble('a')]
    const replay = handleMessage(entry, 's', true, held)
    if (replay.shouldDispatch) throw new Error('replay must reconcile the held bubble')
    expect(applyMessageReconcile(held, replay.reconcile!).find((m) => m.id === 'a')!.notSent).toBe('some_future_reason')
  })

  it('a live cancelled dequeue carrying daemon_restarted marks the bubble and removes nothing', () => {
    const h = handleMessageDequeued(
      { sessionId: 's', clientMessageId: 'a', queueLength: 0, reason: 'cancelled', notSentReason: 'daemon_restarted' },
      's',
    )
    const out = h.reconcileMessages!([bubble('u'), bubble('a')])
    expect(out.find((m) => m.id === 'a')!.notSent).toBe('daemon_restarted')
  })
})
