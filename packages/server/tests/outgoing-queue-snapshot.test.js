import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession, OUTGOING_QUEUE_MAX, RECENT_DEQUEUES_MAX } from '../src/base-session.js'
import { sendSessionInfo } from '../src/ws-history.js'
import { frameForBoundClient } from '../src/outgoing-policy.js'
import { PRINCIPAL_OUTGOING_DENIED, PRINCIPAL_OUTGOING_ALLOWED } from '../src/principal-policy.js'
import { ServerOutgoingQueueSnapshotSchema } from '@chroxy/protocol'

/**
 * #9734: a subscribing client is told what the session's outgoing queue holds and
 * how recent entries left it, because `message_queued` / `message_dequeued` are
 * live deltas a reconnecting client never sees.
 */

class FakeSession extends BaseSession {
  constructor(opts = {}) {
    super({ cwd: '/tmp', ...opts })
    this.sent = []
  }

  sendMessage(prompt, attachments, sendOptions) {
    if (this._isBusy) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      return
    }
    this._isBusy = true
    this.sent.push({ prompt, sendOptions })
  }

  completeTurn() {
    this._isBusy = false
    this.dequeueNextOutgoing()
  }
}

const tick = () => new Promise((resolve) => process.nextTick(resolve))

function managerFor(sessions) {
  return {
    getSession: (id) => (sessions[id] ? { session: sessions[id], provider: 'claude-sdk' } : undefined),
  }
}

function subscribe(sessions, sessionId) {
  const frames = []
  sendSessionInfo(
    { sessionManager: managerFor(sessions), send: (_ws, msg) => frames.push(msg), clients: new Map() },
    {},
    sessionId,
    { skipModels: true },
  )
  return frames.filter((f) => f.type === 'outgoing_queue_snapshot')
}

function busyWithQueue(...ids) {
  const s = new FakeSession()
  s.sendMessage('first')
  for (const id of ids) s.sendMessage(`text ${id}`, undefined, { clientMessageId: id })
  return s
}

describe('outgoing_queue_snapshot (#9734)', () => {
  it('lists the queued ids in queue order, with the queue length', () => {
    const s = busyWithQueue('m1', 'm2')
    const [frame, ...rest] = subscribe({ s1: s }, 's1')
    assert.equal(rest.length, 0, 'exactly one frame per subscribe')
    assert.deepEqual(frame.queuedClientMessageIds, ['m1', 'm2'])
    assert.equal(frame.queueLength, 2)
    assert.equal(frame.sessionId, 's1')
    assert.deepEqual(frame.recentlyDequeued, [])
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, 'the schema accepts what the server builds')
  })

  it('counts an entry with no id in queueLength but does not list it', () => {
    const s = busyWithQueue('m1')
    s.sendMessage('anonymous')
    const [frame] = subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.queuedClientMessageIds, ['m1'])
    assert.equal(frame.queueLength, 2)
  })

  it('after an interrupt clears the queue, the ids are in the record as interrupted', () => {
    const s = busyWithQueue('m1', 'm2')
    const live = []
    s.on('message_dequeued', (e) => live.push(e))
    s.clearOutgoingQueue()
    const [frame] = subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.queuedClientMessageIds, [])
    assert.equal(frame.queueLength, 0)
    assert.deepEqual(frame.recentlyDequeued, [
      { clientMessageId: 'm1', reason: 'interrupted' },
      { clientMessageId: 'm2', reason: 'interrupted' },
    ])
    // The record and the live event are written from the same values.
    assert.deepEqual(live.map((e) => [e.clientMessageId, e.reason]), frame.recentlyDequeued.map((d) => [d.clientMessageId, d.reason]))
  })

  it('records a flush', async () => {
    const s = busyWithQueue('m1', 'm2')
    s.completeTurn()
    await tick()
    const [frame] = subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'flush' }])
    assert.deepEqual(frame.queuedClientMessageIds, ['m2'])
  })

  it('records a per-item cancel', () => {
    const s = busyWithQueue('m1', 'm2')
    s.cancelQueuedMessage('m1')
    const [frame] = subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'cancelled' }])
    assert.deepEqual(frame.queuedClientMessageIds, ['m2'])
  })

  it('records a flush the admission check refused as cancelled, like the live event', async () => {
    const s = new FakeSession()
    s.sendMessage('first')
    s.sendMessage('later', undefined, { clientMessageId: 'm1', admitAtFlush: () => false })
    s.completeTurn()
    await tick()
    const [frame] = subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'cancelled' }])
  })

  it('never keeps more than the newest 50 outcomes, oldest dropped', () => {
    const s = new FakeSession()
    const total = RECENT_DEQUEUES_MAX + 7
    for (let i = 0; i < total; i++) {
      s._outgoingQueue.push({ prompt: 'p', attachments: undefined, sendOptions: { clientMessageId: `id-${i}` } })
      s.cancelQueuedMessage(`id-${i}`)
    }
    const [frame] = subscribe({ s1: s }, 's1')
    assert.equal(frame.recentlyDequeued.length, RECENT_DEQUEUES_MAX)
    assert.equal(frame.recentlyDequeued[0].clientMessageId, 'id-7')
    assert.equal(frame.recentlyDequeued[RECENT_DEQUEUES_MAX - 1].clientMessageId, `id-${total - 1}`)
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('a subscribe to another session never carries these ids', () => {
    const s1 = busyWithQueue('only-in-s1')
    s1.clearOutgoingQueue()
    s1.sendMessage('again', undefined, { clientMessageId: 'still-s1' })
    const s2 = new FakeSession()
    const [frame] = subscribe({ s1, s2 }, 's2')
    assert.equal(frame.sessionId, 's2')
    assert.deepEqual(frame.queuedClientMessageIds, [])
    assert.deepEqual(frame.recentlyDequeued, [])
    assert.ok(!JSON.stringify(frame).includes('s1'), 'no trace of the other session')
  })

  it('the queue cap in the schema covers what the session can hold', () => {
    const s = new FakeSession()
    s.sendMessage('first')
    for (let i = 0; i < OUTGOING_QUEUE_MAX; i++) s.sendMessage('x', undefined, { clientMessageId: `q-${i}` })
    const [frame] = subscribe({ s1: s }, 's1')
    assert.equal(frame.queuedClientMessageIds.length, OUTGOING_QUEUE_MAX)
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, 'a full queue still fits the schema')
  })

  describe('delivery follows message_queued', () => {
    const frame = { type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] }

    it('a session-scoped connection receives it exactly when it receives message_queued', () => {
      const queued = { type: 'message_queued', sessionId: 's1', text: 'x', queueLength: 1 }
      assert.ok(frameForBoundClient(queued), 'precondition: message_queued is delivered to a bound client')
      assert.ok(frameForBoundClient(frame))
    })

    it('a principal is treated as for message_queued', () => {
      const inDenied = (t) => PRINCIPAL_OUTGOING_DENIED.includes(t)
      const inAllowed = (t) => Object.hasOwn(PRINCIPAL_OUTGOING_ALLOWED, t)
      assert.equal(inDenied('outgoing_queue_snapshot'), inDenied('message_queued'))
      assert.equal(inAllowed('outgoing_queue_snapshot'), inAllowed('message_queued'))
    })
  })
})
