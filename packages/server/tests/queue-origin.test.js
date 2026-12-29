import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession } from '../src/base-session.js'
import { EVENT_MAP } from '../src/event-normalizer.js'

class QueueSession extends BaseSession {
  constructor() { super({ cwd: '/tmp' }) }
}

describe('queue origins (#10147)', () => {
  for (const origin of ['daemon', 'user']) {
    it(`carries ${origin} through live frames, front requeue, cancellation and snapshots`, () => {
      const session = new QueueSession()
      const frames = []
      for (const type of ['message_queued', 'message_dequeued']) {
        session.on(type, (data) => {
          assert.equal(data.origin, origin)
          frames.push(EVENT_MAP[type](data, { sessionId: 's' }).messages[0].msg)
        })
      }
      session.enqueueOutgoingMessage({ prompt: 'follow-up', sendOptions: origin === 'user' ? { clientMessageId: 'uin-1' } : undefined })
      const snapshot = session.getOutgoingQueueSnapshot()
      const id = snapshot.queuedClientMessageIds[0]
      assert.deepEqual(snapshot.daemonClientMessageIds, origin === 'daemon' ? [id] : [])
      const item = session._outgoingQueue.shift()
      session._emitMessageDequeued({ clientMessageId: id, reason: 'flush', queueLength: 0 })
      session._requeueDequeuedFirst(item)
      assert.equal(session.cancelQueuedMessage(id), true)
      assert.ok(frames.every((frame) => frame.origin === origin))
      assert.deepEqual(session.getOutgoingQueueSnapshot().recentlyDequeued.map((entry) => entry.origin), [origin, origin])
    })
    it(`normalizes ${origin} from the id even if an emitter omits or mislabels origin`, () => {
      for (const type of ['message_queued', 'message_dequeued']) {
        const data = { clientMessageId: origin === 'daemon' ? 'srv-wake' : 'uin-1', origin: origin === 'daemon' ? 'user' : 'daemon' }
        assert.equal(EVENT_MAP[type](data, { sessionId: 's' }).messages[0].msg.origin, origin)
      }
    })
  }
})
