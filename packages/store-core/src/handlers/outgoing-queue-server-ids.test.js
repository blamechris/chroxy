import { describe, it, expect } from 'vitest'
import { BaseSession } from '../../../server/src/base-session.js'
import { handleMessageQueued, handleMessageDequeued, handleOutgoingQueueSnapshot } from './outgoing-queue'

const tick = () => new Promise((resolve) => process.nextTick(resolve))

class QueueSession extends BaseSession {
  constructor() {
    super({ cwd: '/tmp' })
    this.requeue = true
  }

  sendMessage(prompt, attachments, sendOptions) {
    if (this.requeue) this._requeueDequeuedFirst({ prompt, attachments, sendOptions })
  }
}

describe('real server queue frames through store-core (#10138)', () => {
  it('B and C enter idless, both dequeue and requeue, then C flushes: both sides hold [B, D]', async () => {
    const s = new QueueSession()
    let queue = []
    const frames = []
    for (const type of ['message_queued', 'message_dequeued']) {
      s.on(type, (payload) => {
        const frame = { type, sessionId: 's1', ...payload }
        frames.push(frame)
        const builder = type === 'message_queued' ? handleMessageQueued(frame, 's1') : handleMessageDequeued(frame, 's1')
        queue = builder.applyTo(queue).queuedMessages
      })
    }
    s.enqueueOutgoingMessage({ prompt: 'B' })
    s.enqueueOutgoingMessage({ prompt: 'C' })
    s.enqueueOutgoingMessage({ prompt: 'D', sendOptions: { clientMessageId: 'uin-d' } })

    // Both shifts happen before either deferred dispatch: B goes back first, then C.
    s.dequeueNextOutgoing()
    s.dequeueNextOutgoing()
    await tick()
    s.requeue = false
    s.dequeueNextOutgoing()
    await tick()

    expect(frames.slice(3).map((f) => [f.type, f.text ?? f.reason])).toEqual([
      ['message_dequeued', 'flush'], ['message_queued', 'B'],
      ['message_dequeued', 'flush'], ['message_queued', 'C'],
      ['message_dequeued', 'flush'],
    ])
    expect(s._outgoingQueue.map((m) => m.prompt)).toEqual(['B', 'D'])
    expect(queue.map((m) => m.text)).toEqual(['B', 'D'])
    expect(queue.map((m) => m.clientMessageId)).toEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds)
    expect(queue[1].clientMessageId).toBe('uin-d') // D keeps its Edit/Cancel key.
    const [b, c] = frames.slice(0, 2).map((f) => f.clientMessageId)
    expect(b).toMatch(/^srv-[a-f0-9]{32}$/)
    expect(c).toMatch(/^srv-[a-f0-9]{32}$/)
    expect(frames.slice(3).map((f) => f.clientMessageId)).toEqual([b, b, c, c, c])
    const snapshot = handleOutgoingQueueSnapshot({ sessionId: 's1', ...s.getOutgoingQueueSnapshot() }, 's1')
    expect(snapshot.applyTo(queue).queuedMessages).toEqual(queue)
  })

  it('a generated id is a peer entry and cannot retire or claim the local pending send', () => {
    const s = new QueueSession()
    let frame
    s.on('message_queued', (payload) => { frame = payload })
    s.enqueueOutgoingMessage({ prompt: 'server follow-up' })
    expect(frame.clientMessageId).toMatch(/^srv-[a-f0-9]{32}$/)
    const pending = { clientMessageId: 'uin-own', text: 'mine', queuedAt: 0, status: 'pending' }
    const builder = handleMessageQueued(frame, 's1')
    expect(builder.reconcileFakedFreshTurn({
      streamingMessageId: 'pending', pendingClientMessageId: 'uin-own',
      messages: [{ id: 'thinking', type: 'thinking', content: '', timestamp: 0 }],
    })).toBeNull()
    const queue = builder.applyTo([pending]).queuedMessages
    expect(queue.map((entry) => entry.clientMessageId)).toEqual([frame.clientMessageId, pending.clientMessageId])
    expect(queue[1]).toBe(pending)
    expect(queue[0]).toMatchObject({ clientMessageId: frame.clientMessageId, status: 'confirmed' })
    expect(queue[0].awaitingTurnStart).toBeUndefined()
    expect(queue[0].busyReasonSetToTurn).toBeUndefined()
  })
})
