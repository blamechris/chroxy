import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleOutgoingQueueSnapshot } from './outgoing-queue'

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
