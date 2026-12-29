import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued, handleOutgoingQueueSnapshot } from './outgoing-queue'

describe('queue origins (#10147)', () => {
  for (const origin of ['daemon', 'user']) {
    it(`stores ${origin} on enqueue and reconciliation`, () => {
      const frame = { sessionId: 's', clientMessageId: 'id', text: 'wake', origin }
      const first = handleMessageQueued(frame, 's')!.applyTo([]).queuedMessages
      expect(first[0]).toMatchObject({ origin })
      const updated = handleMessageQueued(frame, 's')!.applyTo([{ ...first[0]!, origin: undefined }]).queuedMessages
      expect(updated[0]).toMatchObject({ origin })
    })
  }
  it('restores a daemon entry from a snapshot without a user bubble and corrects a held entry', () => {
    const builder = handleOutgoingQueueSnapshot({ queuedClientMessageIds: ['srv-wake'], daemonClientMessageIds: ['srv-wake'], queueLength: 1 }, 's')!
    const restored = builder.restoreQueued!([], [])
    expect(restored).toEqual([expect.objectContaining({ clientMessageId: 'srv-wake', origin: 'daemon', status: 'confirmed' })])
    expect(builder.applyTo([{ clientMessageId: 'srv-wake', text: 'wake', queuedAt: 1, status: 'confirmed' }]).queuedMessages[0]?.origin).toBe('daemon')
  })
})

describe('daemon departures', () => {
  for (const source of ['event', 'stored', 'prefix']) {
    for (const [reason, notSentReason] of [['interrupted', undefined], ['cancelled', 'start_failed'], ['cancelled', 'refused'], ['cancelled', undefined], ['flush', undefined], ['other', undefined]]) {
      it(`removes ${source} daemon quietly for ${reason}/${notSentReason}`, () => {
        const id = source === 'prefix' ? 'srv-wake' : 'wake'
        const queue = [{ clientMessageId: id, text: 'internal', queuedAt: 1, status: 'confirmed' as const, ...(source === 'stored' ? { origin: 'daemon' as const } : {}) }]
        const messages = [{ id, type: 'user_input' as const, content: 'legacy wake', timestamp: 1 }]
        const builder = handleMessageDequeued({ clientMessageId: id, reason, notSentReason, ...(source === 'event' ? { origin: 'daemon' } : {}) }, 's')
        expect(builder.discardNotice?.({ queuedMessages: queue, interruptedQueued: [], messages }, 1) ?? null).toBeNull()
        expect(builder.reconcileMessages?.(messages, queue) ?? messages).toEqual(messages)
        expect(builder.applyTo(queue).queuedMessages).toEqual([])
      })
    }
  }
  it('still gives the user in a mixed queue its Stop notice', () => {
    const queuedMessages = [
      { clientMessageId: 'srv-wake', text: 'internal', queuedAt: 1, status: 'confirmed' as const },
      { clientMessageId: 'user', text: 'mine', queuedAt: 2, status: 'confirmed' as const },
    ]
    const patch = handleMessageDequeued({ clientMessageId: 'user', reason: 'interrupted' }, 's').discardNotice!({ queuedMessages, interruptedQueued: [], messages: [] }, 1)!
    expect(patch.messages).toHaveLength(1)
    expect(patch.messages[0]!.content).toContain('mine')
    expect(patch.messages[0]!.content).not.toContain('internal')
  })
  it('ignores daemon ids in snapshot not-sent and dropped lists', () => {
    const builder = handleOutgoingQueueSnapshot({ queuedClientMessageIds: [], daemonClientMessageIds: ['named'], notSentClientMessageIds: ['srv-stop', 'named'], droppedNotSent: [{ clientMessageId: 'srv-failed', reason: 'start_failed' }, { clientMessageId: 'srv-refused', reason: 'refused' }] }, 's')!
    const messages = ['srv-stop', 'named', 'srv-failed', 'srv-refused'].map((id) => ({ id, type: 'user_input' as const, content: id, timestamp: 1 }))
    expect(builder.reconcileMessages?.(messages) ?? messages).toEqual(messages.filter((m) => m.id === 'named'))
  })
  it('preserves srv origin with a truncated daemon list and snapshot/live replay dedupes', () => {
    const snapshot = handleOutgoingQueueSnapshot({ queuedClientMessageIds: ['srv-wake'], daemonClientMessageIds: [], queueLength: 1 }, 's')!
    const held = [{ clientMessageId: 'srv-wake', origin: 'daemon' as const, text: 'wake', queuedAt: 1, status: 'confirmed' as const }]
    expect(snapshot.applyTo(held).queuedMessages[0]!.origin).toBe('daemon')
    const restored = snapshot.restoreQueued!([], [])
    expect(restored).toHaveLength(1)
    const live = handleMessageQueued({ clientMessageId: 'srv-wake', text: 'wake', origin: 'user', queueLength: 1 }, 's')!.applyTo(restored).queuedMessages
    expect(live).toHaveLength(1)
    expect(live[0]!.origin).toBe('daemon')
    const replayed = snapshot.restoreQueued!(snapshot.applyTo(live).queuedMessages, [])
    expect(replayed).toHaveLength(1)
    expect(replayed[0]!.origin).toBe('daemon')
    const dequeue = handleMessageDequeued({ clientMessageId: 'srv-wake', reason: 'interrupted' }, 's')
    expect(dequeue.discardNotice!({ queuedMessages: replayed, interruptedQueued: [], messages: [] }, 2)).toBeNull()
    expect(dequeue.applyTo(replayed).queuedMessages).toEqual([])
  })
})

describe('daemon origin fallbacks', () => {
  it('suppresses a local Stop stash notice and an idless daemon head notice', () => {
    const entry = { clientMessageId: 'wake', origin: 'daemon' as const, text: 'internal', queuedAt: 1, status: 'confirmed' as const }
    const builder = handleMessageDequeued({ clientMessageId: 'wake', reason: 'interrupted' }, 's')
    expect(builder.discardNotice!({ queuedMessages: [], interruptedQueued: [entry], messages: [] }, 1)).toBeNull()
    expect(handleMessageDequeued({ reason: 'interrupted' }, 's').discardNotice!({ queuedMessages: [entry], interruptedQueued: [], messages: [] }, 1)).toBeNull()
  })
  it('honors server origin in snapshot records even for a non-srv id', () => {
    const builder = handleOutgoingQueueSnapshot({ queuedClientMessageIds: [], daemonClientMessageIds: [], droppedNotSent: [{ clientMessageId: 'named', reason: 'start_failed', origin: 'daemon' }] }, 's')!
    const messages = [{ id: 'named', type: 'user_input' as const, content: 'legacy', timestamp: 1 }]
    expect(builder.reconcileMessages!(messages)).toBe(messages)
  })
})


describe('live server confirmation order', () => {
  it('places daemon A before optimistic B even when A arrives after the local send', () => {
    const pending = [{ clientMessageId: 'b', text: 'B', queuedAt: 1, status: 'pending' as const }]
    const a = handleMessageQueued({ clientMessageId: 'srv-a', text: 'A', queueLength: 1 }, 's')!.applyTo(pending).queuedMessages
    expect(a.map((entry) => entry.clientMessageId)).toEqual(['srv-a', 'b'])
    const b = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2 }, 's')!.applyTo(a).queuedMessages
    expect(b.map((entry) => entry.clientMessageId)).toEqual(['srv-a', 'b'])
  })

  it('moves a pending confirmation after the confirmed block and before remaining pending sends', () => {
    const queue = [
      { clientMessageId: 'b', text: 'B', queuedAt: 1, status: 'pending' as const },
      { clientMessageId: 'srv-a', text: 'A', queuedAt: 2, status: 'confirmed' as const },
      { clientMessageId: 'c', text: 'C', queuedAt: 3, status: 'pending' as const },
    ]
    const confirmed = handleMessageQueued({ clientMessageId: 'b', text: 'B', queueLength: 2 }, 's')!.applyTo(queue).queuedMessages
    expect(confirmed.map((entry) => entry.clientMessageId)).toEqual(['srv-a', 'b', 'c'])
    const front = handleMessageQueued({ clientMessageId: 'b', text: 'B', position: 'front', queueLength: 2 }, 's')!.applyTo(confirmed).queuedMessages
    expect(front.map((entry) => entry.clientMessageId)).toEqual(['b', 'srv-a', 'c'])
  })

  it('prefers an explicit server index over confirmation arrival order', () => {
    const a = handleMessageQueued({ clientMessageId: 'a', text: 'A' }, 's')!.applyTo([]).queuedMessages
    const b = handleMessageQueued({ clientMessageId: 'b', text: 'B', index: 0 }, 's')!.applyTo(a).queuedMessages
    expect(b.map((entry) => entry.clientMessageId)).toEqual(['b', 'a'])
  })
})
