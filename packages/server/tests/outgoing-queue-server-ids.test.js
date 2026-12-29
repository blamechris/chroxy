import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession, NOT_ADMITTED_ADMISSION, reportInputAdmission } from '../src/base-session.js'
import { ServerMessageQueuedSchema, ServerMessageDequeuedSchema, ServerOutgoingQueueSnapshotSchema } from '@chroxy/protocol'

const tick = () => new Promise((resolve) => process.nextTick(resolve))

class QueueSession extends BaseSession {
  constructor() {
    super({ cwd: '/tmp' })
    this.sent = []
  }

  sendMessage(prompt, attachments, sendOptions) {
    if (this.requeue) this._requeueDequeuedFirst({ prompt, attachments, sendOptions })
    else {
      this.sent.push({ prompt, sendOptions })
      if (this.refuse) reportInputAdmission(sendOptions, NOT_ADMITTED_ADMISSION)
    }
  }
}

describe('server identities for outgoing items (#10138)', () => {
  it('assigns distinct bounded ids without changing the caller options or a client-supplied id', () => {
    const s = new QueueSession()
    const options = Object.freeze({ admitAtFlush: () => true })
    for (const sendOptions of [undefined, options, { clientMessageId: '' }, { clientMessageId: 'uin-d' }]) {
      s.enqueueOutgoingMessage({ prompt: 'follow-up', sendOptions })
    }
    const ids = s._outgoingQueue.map((m) => m.sendOptions.clientMessageId)
    assert.ok(ids.slice(0, 3).every((id) => /^srv-[a-f0-9]{32}$/.test(id)))
    assert.equal(new Set(ids).size, 4)
    assert.equal(ids[3], 'uin-d')
    assert.equal(options.clientMessageId, undefined)
    assert.equal(s._outgoingQueue[1].sendOptions.admitAtFlush, options.admitAtFlush)
    assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, ids)
    assert.deepEqual(s.getQueuedFollowUps().map((m) => m.id), ids)
  })

  it('assigns an id on a direct front insertion too', () => {
    const s = new QueueSession()
    s._requeueDequeuedFirst({ prompt: 'B' })
    assert.ok(/^srv-[a-f0-9]{32}$/.test(s._outgoingQueue[0].sendOptions.clientMessageId))
  })

  it('keeps the same id through repeated dispatch, front requeue, frames and snapshots', async () => {
    const s = new QueueSession()
    const frames = []
    s.on('message_queued', (m) => frames.push({ type: 'message_queued', sessionId: 's', ...m }))
    s.on('message_dequeued', (m) => frames.push({ type: 'message_dequeued', sessionId: 's', ...m }))
    s.enqueueOutgoingMessage({ prompt: 'B' })
    const id = frames[0].clientMessageId
    assert.ok(id)
    s.requeue = true
    for (let i = 0; i < 2; i++) {
      s.dequeueNextOutgoing()
      await tick()
      assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, [id])
    }
    s.requeue = false
    s.dequeueNextOutgoing()
    await tick()
    assert.equal(s.sent[0].sendOptions.clientMessageId, id)
    assert.ok(frames.every((frame) => frame.clientMessageId === id))
    for (const frame of frames) {
      const schema = frame.type === 'message_queued' ? ServerMessageQueuedSchema : ServerMessageDequeuedSchema
      assert.equal(schema.safeParse(frame).success, true)
    }
    const snapshot = s.getOutgoingQueueSnapshot()
    assert.deepEqual(snapshot.recentlyDequeued, Array(3).fill({ clientMessageId: id, reason: 'flush', origin: 'daemon' }))
    assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse({ type: 'outgoing_queue_snapshot', sessionId: 's', ...snapshot }).success, true)
  })

  for (const exit of ['cancel', 'interrupt', 'refuse-at-flush', 'refuse-after-flush']) {
    it(`carries the assigned id on ${exit}`, async () => {
      const s = new QueueSession()
      const frames = []
      s.on('message_dequeued', (m) => frames.push(m))
      s.enqueueOutgoingMessage({ prompt: 'B', sendOptions: exit === 'refuse-at-flush' ? { admitAtFlush: () => false } : undefined })
      const id = s.getOutgoingQueueSnapshot().queuedClientMessageIds[0]
      assert.ok(id)
      if (exit === 'cancel') assert.equal(s.cancelQueuedMessage(id), true)
      else if (exit === 'interrupt') s.clearOutgoingQueue()
      else {
        s.refuse = exit === 'refuse-after-flush'
        s.dequeueNextOutgoing()
        await tick()
      }
      const reasons = exit === 'refuse-after-flush' ? ['flush', 'cancelled'] : [exit === 'interrupt' ? 'interrupted' : 'cancelled']
      assert.deepEqual(frames.map((m) => [m.clientMessageId, m.reason]), reasons.map((reason) => [id, reason]))
      assert.deepEqual(s.getOutgoingQueueSnapshot().recentlyDequeued, reasons.map((reason) => ({ clientMessageId: id, reason, origin: 'daemon' })))
    })
  }
})
