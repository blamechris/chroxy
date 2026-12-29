import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession, OUTGOING_QUEUE_MAX, RECENT_DEQUEUES_MAX } from '../src/base-session.js'
import { sendSessionInfo, sendPostAuthInfo, replayHistory, sendOutgoingQueueSnapshot as sendOutgoingQueueSnapshotFor } from '../src/ws-history.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'
import '../src/providers.js'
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

const HISTORY = [
  { type: 'user_input', content: 'hi', timestamp: 1, _seq: 1 },
  { type: 'response', content: 'hello', timestamp: 2, _seq: 2 },
]

/** A manager whose live sessions are the given ones, with a fixed history. */
function managerFor(sessions, history = HISTORY) {
  const { manager, sessionsMap } = createMockSessionManager(
    Object.keys(sessions).map((id) => ({ id, name: id, cwd: '/w', provider: 'claude-sdk' })),
  )
  for (const [id, session] of Object.entries(sessions)) sessionsMap.get(id).session = session
  manager.getHistory = () => history
  manager.isHistoryTruncated = () => false
  manager.getFullHistoryAsync = async () => ({ entries: history, source: 'ring', truncated: false })
  return manager
}

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)) }
const fakeWs = () => ({ readyState: 1, send: () => {}, close: () => {}, bufferedAmount: 0 })
const typesOf = (frames) => frames.map((f) => f.type)
const snapshotsOf = (frames) => frames.filter((f) => f.type === 'outgoing_queue_snapshot')

/** What a client receives when it re-reads a live session through the real replay. */
function subscribe(sessions, sessionId) {
  const frames = []
  const ctx = { sessionManager: managerFor(sessions), send: (_ws, msg) => frames.push(msg), clients: new Map() }
  replayHistory(ctx, fakeWs(), sessionId)
  return new Promise((resolve) => setImmediate(() => setImmediate(() => resolve(snapshotsOf(frames)))))
}

function busyWithQueue(...ids) {
  const s = new FakeSession()
  s.sendMessage('first')
  for (const id of ids) s.sendMessage(`text ${id}`, undefined, { clientMessageId: id })
  return s
}

describe('outgoing_queue_snapshot (#9734)', () => {
  it('reserves the durable id budget before capping live origin metadata (#10149)', () => {
    const session = new FakeSession()
    const live = Array.from({ length: 400 }, (_, i) => `srv-live-${i}`)
    const reasons = ['interrupted', 'cancelled', 'start_failed']
    const history = reasons.flatMap((reason) => Array.from({ length: 101 }, (_, i) => ({
      type: 'message', messageType: 'user_input', messageId: i === 100 ? `named-${reason}` : `srv-${reason}-${i}`, notSentReason: reason,
    })))
    session.getOutgoingQueueSnapshot = () => ({
      queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
      daemonClientMessageIds: [...live, ...reasons.map((reason) => `named-${reason}`)],
    })
    const frames = []
    sendOutgoingQueueSnapshotFor({ sessionManager: managerFor({ s: session }, history), send: (_ws, msg) => frames.push(msg) }, fakeWs(), 's')
    const [frame] = frames
    const durable = reasons.flatMap((reason) => history.filter((e) => e.notSentReason === reason).slice(-100).map((e) => e.messageId))
    assert.ok(JSON.stringify(frame.daemonClientMessageIds) === JSON.stringify([...live.slice(0, 60), ...durable]), 'live ids leave room for every durable daemon id')
    assert.equal(frame.daemonClientMessageIds.length, 360)
    assert.deepEqual(frame.droppedNotSent.at(-1), { clientMessageId: 'named-start_failed', reason: 'start_failed', origin: 'daemon' })
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('replays daemon origin metadata and keeps daemon cancellation available (#10147)', async () => {
    const session = busyWithQueue('uin-user')
    session.enqueueOutgoingMessage({ prompt: 'mailbox nudge' })
    const [before] = await subscribe({ s1: session }, 's1')
    const id = before.queuedClientMessageIds[1]
    assert.ok(id.startsWith('srv-'))
    assert.deepEqual(before.daemonClientMessageIds, [id])
    const events = []
    session.on('message_dequeued', (event) => events.push(event))
    inputHandlers.cancel_queued(fakeWs(), { id: 'c1', activeSessionId: 's1' }, { type: 'cancel_queued', clientMessageId: id }, nsCtx({ sessionManager: managerFor({ s1: session }) }))
    assert.deepEqual(events.map(({ clientMessageId, reason, origin }) => ({ clientMessageId, reason, origin })), [{ clientMessageId: id, reason: 'cancelled', origin: 'daemon' }])
    const [after] = await subscribe({ s1: session }, 's1')
    assert.deepEqual(after.queuedClientMessageIds, ['uin-user'])
    assert.deepEqual(after.daemonClientMessageIds, [id])
    assert.deepEqual(after.recentlyDequeued, [{ clientMessageId: id, reason: 'cancelled', origin: 'daemon' }])
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(after).success)
  })

  it('carries daemon metadata for durable Stop, cancel and dropped ids', () => {
    const reasons = ['interrupted', 'cancelled', 'start_failed', 'refused', 'daemon_restarted']
    const history = reasons.flatMap((reason) => ['srv', 'user'].map((prefix) => ({
      type: 'message', messageType: 'user_input', messageId: `${prefix}-${reason}`, content: 'held', notSentReason: reason,
    })))
    const frames = []
    sendOutgoingQueueSnapshotFor({ sessionManager: managerFor({ s: new FakeSession() }, history), send: (_ws, msg) => frames.push(msg) }, fakeWs(), 's')
    const [frame] = frames
    assert.deepEqual(frame.notSentClientMessageIds, ['srv-interrupted', 'user-interrupted'])
    assert.deepEqual(frame.cancelledClientMessageIds, ['srv-cancelled', 'user-cancelled'])
    assert.deepEqual(frame.daemonClientMessageIds, reasons.map((reason) => `srv-${reason}`))
    assert.deepEqual(frame.droppedNotSent, reasons.slice(2).flatMap((reason) => ['srv', 'user'].map((prefix) => ({ clientMessageId: `${prefix}-${reason}`, reason, origin: prefix === 'srv' ? 'daemon' : 'user' }))))
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('lists the queued ids in queue order, with the queue length', async () => {
    const s = busyWithQueue('m1', 'm2')
    const [frame, ...rest] = await subscribe({ s1: s }, 's1')
    assert.equal(rest.length, 0, 'exactly one frame per subscribe')
    assert.deepEqual(frame.queuedClientMessageIds, ['m1', 'm2'])
    assert.equal(frame.queueLength, 2)
    assert.equal(frame.sessionId, 's1')
    assert.deepEqual(frame.recentlyDequeued, [])
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, 'the schema accepts what the server builds')
  })

  it('assigns and lists an id for an input that arrived without one', async () => {
    const s = busyWithQueue('m1')
    s.sendMessage('anonymous')
    const [frame] = await subscribe({ s1: s }, 's1')
    const id = s._outgoingQueue[1].sendOptions.clientMessageId
    assert.ok(/^srv-[a-f0-9]{32}$/.test(id))
    assert.deepEqual(frame.queuedClientMessageIds, ['m1', id])
    assert.equal(frame.queueLength, 2)
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('after an interrupt clears the queue, the ids are in the record as interrupted', async () => {
    const s = busyWithQueue('m1', 'm2')
    const live = []
    s.on('message_dequeued', (e) => live.push(e))
    s.clearOutgoingQueue()
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.queuedClientMessageIds, [])
    assert.equal(frame.queueLength, 0)
    assert.deepEqual(frame.recentlyDequeued, [
      { clientMessageId: 'm1', reason: 'interrupted', origin: 'user' },
      { clientMessageId: 'm2', reason: 'interrupted', origin: 'user' },
    ])
    // The record and the live event are written from the same values.
    assert.deepEqual(live.map((e) => [e.clientMessageId, e.reason]), frame.recentlyDequeued.map((d) => [d.clientMessageId, d.reason]))
  })

  it('records a flush', async () => {
    const s = busyWithQueue('m1', 'm2')
    s.completeTurn()
    await tick()
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'flush', origin: 'user' }])
    assert.deepEqual(frame.queuedClientMessageIds, ['m2'])
  })

  it('records a per-item cancel', async () => {
    const s = busyWithQueue('m1', 'm2')
    s.cancelQueuedMessage('m1')
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'cancelled', origin: 'user' }])
    assert.deepEqual(frame.queuedClientMessageIds, ['m2'])
  })

  it('records a flush the admission check refused as cancelled, like the live event', async () => {
    const s = new FakeSession()
    s.sendMessage('first')
    s.sendMessage('later', undefined, { clientMessageId: 'm1', admitAtFlush: () => false })
    s.completeTurn()
    await tick()
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued, [{ clientMessageId: 'm1', reason: 'cancelled', origin: 'user' }])
  })

  it('never keeps more than the newest 50 outcomes, oldest dropped', async () => {
    const s = new FakeSession()
    const total = RECENT_DEQUEUES_MAX + 7
    for (let i = 0; i < total; i++) {
      s._outgoingQueue.push({ prompt: 'p', attachments: undefined, sendOptions: { clientMessageId: `id-${i}` } })
      s.cancelQueuedMessage(`id-${i}`)
    }
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.equal(frame.recentlyDequeued.length, RECENT_DEQUEUES_MAX)
    assert.equal(frame.recentlyDequeued[0].clientMessageId, 'id-7')
    assert.equal(frame.recentlyDequeued[RECENT_DEQUEUES_MAX - 1].clientMessageId, `id-${total - 1}`)
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('a subscribe to another session never carries these ids', async () => {
    const s1 = busyWithQueue('only-in-s1')
    s1.clearOutgoingQueue()
    s1.sendMessage('again', undefined, { clientMessageId: 'still-s1' })
    const s2 = new FakeSession()
    const [frame] = await subscribe({ s1, s2 }, 's2')
    assert.equal(frame.sessionId, 's2')
    assert.deepEqual(frame.queuedClientMessageIds, [])
    assert.deepEqual(frame.recentlyDequeued, [])
    assert.ok(!JSON.stringify(frame).includes('s1'), 'no trace of the other session')
  })

  it('the queue cap in the schema covers what the session can hold', async () => {
    const s = new FakeSession()
    s.sendMessage('first')
    for (let i = 0; i < OUTGOING_QUEUE_MAX; i++) s.sendMessage('x', undefined, { clientMessageId: `q-${i}` })
    const [frame] = await subscribe({ s1: s }, 's1')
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

  it('carries exactly the queue fields and daemon id set, whatever has rolled over', async () => {
    const s = busyWithQueue('m1')
    s.cancelQueuedMessage('m1')
    for (let i = 0; i < RECENT_DEQUEUES_MAX + 3; i++) {
      s._outgoingQueue.push({ prompt: 'p', attachments: undefined, sendOptions: { clientMessageId: `id-${i}` } })
      s.cancelQueuedMessage(`id-${i}`)
    }
    const [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(Object.keys(frame).sort(), ['daemonClientMessageIds', 'queueLength', 'queuedClientMessageIds', 'recentlyDequeued', 'sessionId', 'type'])
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
  })

  it('leaves out of both lists an id the schema would refuse, through the queue API', async () => {
    const s = new FakeSession()
    s.sendMessage('first')
    const tooLong = `orch-${'x'.repeat(200)}`
    s.sendMessage('a', undefined, { clientMessageId: tooLong })
    s.sendMessage('b', undefined, { clientMessageId: 'ok-1' })
    s.sendMessage('c', undefined, { clientMessageId: 'x'.repeat(128) })
    let [frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.queuedClientMessageIds, ['ok-1', 'x'.repeat(128)])
    assert.equal(frame.queueLength, 3, 'it still counts everything queued')
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success)
    s.clearOutgoingQueue()
    ;[frame] = await subscribe({ s1: s }, 's1')
    assert.deepEqual(frame.recentlyDequeued.map((d) => d.clientMessageId), ['ok-1', 'x'.repeat(128)])
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, 'the frame satisfies its own schema')
  })
})

/**
 * Where the frame goes, in the order a real socket receives it. It must follow the
 * replay's `history_replay_end`: a full rebuild swaps the client's message list
 * there, which discards anything written to it earlier.
 */
describe('outgoing_queue_snapshot goes after the replay, once per replay (#9734)', () => {
  const afterEnd = (frames) => {
    const types = typesOf(frames)
    const end = types.lastIndexOf('history_replay_end')
    const at = types.indexOf('outgoing_queue_snapshot')
    assert.ok(end >= 0, `precondition: the replay ended; got ${JSON.stringify(types)}`)
    assert.equal(snapshotsOf(frames).length, 1, `exactly one snapshot; got ${JSON.stringify(types)}`)
    assert.ok(at > end, `the snapshot follows history_replay_end; got ${JSON.stringify(types)}`)
    assert.ok(types.indexOf('history_replay_start') < end)
  }

  function replayCtx(session, history = HISTORY) {
    const frames = []
    const manager = managerFor({ s1: session }, history)
    const clients = new Map()
    const hctx = {
      sessionManager: manager,
      send: (_ws, msg) => frames.push(msg),
      broadcast: () => {},
      clients,
      permissions: { resendPendingPermissions: () => {} },
    }
    return { frames, manager, clients, hctx }
  }

  it('connect (sendPostAuthInfo + replay): once, after the end frame, and not from sendSessionInfo', async () => {
    const s = busyWithQueue('m1')
    s.clearOutgoingQueue()
    const { frames, manager, clients, hctx } = replayCtx(s)
    const ws = fakeWs()
    clients.set(ws, { id: 'c1', activeSessionId: null, subscribedSessionIds: new Set(), encryptionPending: false, postAuthQueue: null, _flushing: false, _flushOverflow: null, socketIp: '127.0.0.1' })
    Object.assign(hctx, {
      defaultSessionId: 's1', serverMode: 'cli', serverVersion: '0.0.0-test', latestVersion: '0.0.0-test',
      gitInfo: { commit: 'test' }, encryptionEnabled: false, localhostBypass: false, keyExchangeTimeoutMs: 5000,
      protocolVersion: 3, minProtocolVersion: 1,
      webTaskManager: { getFeatureStatus: () => ({ available: false, remote: false, teleport: false }) },
      getConnectedClientList: () => [],
    })
    void manager
    sendPostAuthInfo(hctx, ws)
    await flush()
    afterEnd(frames)
    assert.deepEqual(snapshotsOf(frames)[0].recentlyDequeued, [{ clientMessageId: 'm1', reason: 'interrupted', origin: 'user' }])
  })

  it('sendSessionInfo alone sends no snapshot (it runs ahead of the replay)', () => {
    const s = busyWithQueue('m1')
    const { frames, hctx } = replayCtx(s)
    sendSessionInfo(hctx, fakeWs(), 's1', { skipModels: true })
    assert.equal(snapshotsOf(frames).length, 0)
  })

  it('an incremental (cursor) replay: once, after the end frame', async () => {
    const s = busyWithQueue('m1')
    const { frames, clients, hctx } = replayCtx(s)
    const ws = fakeWs()
    clients.set(ws, { id: 'c1', historyCursors: { s1: 1 } })
    replayHistory(hctx, ws, 's1')
    await flush()
    assert.equal(frames.find((f) => f.type === 'history_replay_start').fullHistory, false)
    afterEnd(frames)
  })

  it('an empty history (no replay frames at all): the snapshot is still sent, once', () => {
    const s = busyWithQueue('m1')
    const { frames, hctx } = replayCtx(s, [])
    replayHistory(hctx, fakeWs(), 's1')
    assert.deepEqual(typesOf(frames), ['outgoing_queue_snapshot'])
  })

  it('an empty-history exit whose permission re-send throws still sends the snapshot', () => {
    const s = busyWithQueue('m1')
    const { frames, hctx } = replayCtx(s, [])
    hctx.permissions = { resendPendingPermissions: () => { throw new Error('boom') } }
    assert.throws(() => replayHistory(hctx, fakeWs(), 's1'), /boom/)
    assert.equal(snapshotsOf(frames).length, 1)
  })

  it('a session that cannot produce a snapshot is skipped, never thrown out of the replay', async () => {
    const s = busyWithQueue('m1')
    s.getOutgoingQueueSnapshot = () => { throw new Error('custom provider') }
    const { frames, hctx } = replayCtx(s)
    replayHistory(hctx, fakeWs(), 's1')
    await flush()
    assert.equal(snapshotsOf(frames).length, 0)
    assert.ok(typesOf(frames).includes('history_replay_end'))
  })

  describe('through the real handlers', () => {
    function handlerCtx(session) {
      const { frames, manager, clients, hctx } = replayCtx(session)
      const transport = {
        send: (_ws, msg) => frames.push(msg),
        setActiveSession: (c, id) => { c.activeSessionId = id },
        subscribeClient: (c, id) => { c.subscribedSessionIds.add(id) },
        sendSessionInfo: (ws, id) => sendSessionInfo(hctx, ws, id, { skipModels: true }),
        replayHistory: (ws, id, opts) => replayHistory(hctx, ws, id, opts),
        broadcastSessionList: () => {},
        broadcast: () => {},
        reseedActiveAgents: () => {},
        resendPendingPermissions: () => {},
        resendPendingQuestions: () => {},
        sendOutgoingQueueSnapshot: (ws, id) => sendOutgoingQueueSnapshotFor(hctx, ws, id),
        clients,
      }
      const ctx = nsCtx({ sessionManager: manager, ...transport })
      ctx.transport = { ...ctx.transport, ...transport }
      const client = { id: 'c1', activeSessionId: null, subscribedSessionIds: new Set() }
      return { frames, ctx, client, ws: fakeWs() }
    }

    it('switch_session: once, after the end frame', async () => {
      const s = busyWithQueue('m1')
      const { frames, ctx, client, ws } = handlerCtx(s)
      sessionHandlers.switch_session(ws, client, { sessionId: 's1' }, ctx)
      await flush()
      afterEnd(frames)
    })

    it('subscribe_sessions: once per newly subscribed session, after its end frame', async () => {
      const s = busyWithQueue('m1')
      const { frames, ctx, client, ws } = handlerCtx(s)
      sessionHandlers.subscribe_sessions(ws, client, { sessionIds: ['s1'] }, ctx)
      await flush()
      afterEnd(frames)
    })

    it('request_full_history (a live session): once, after the end frame', async () => {
      const s = busyWithQueue('m1')
      const { frames, ctx, client, ws } = handlerCtx(s)
      client.activeSessionId = 's1'
      await conversationHandlers.request_full_history(ws, client, { type: 'request_full_history' }, ctx)
      await flush()
      afterEnd(frames)
    })
  })
})

/**
 * #9883: a `cancel_queued` for an id the daemon does not hold is answered with
 * the session's snapshot, to the requester only, through the real handler and the
 * real snapshot sender.
 */
describe('cancel_queued for an id the daemon does not hold (#9883)', () => {
  function cancelCtx(sessions, history = HISTORY) {
    const sent = []
    const sessionManager = managerFor(sessions, history)
    const ctx = nsCtx({
      sessionManager,
      send: (_ws, msg) => sent.push(msg),
      sendOutgoingQueueSnapshot: (ws, sid) => sendOutgoingQueueSnapshotFor({ sessionManager, send: (w, m) => sent.push(m) }, ws, sid),
    })
    return { ctx, sent }
  }

  it('replies with a schema-valid snapshot naming the session, and no error', () => {
    const s = busyWithQueue('m1')
    const { ctx, sent } = cancelCtx({ s1: s })
    inputHandlers.cancel_queued(fakeWs(), { id: 'c1', activeSessionId: 's1' }, { type: 'cancel_queued', clientMessageId: 'ghost' }, ctx)
    assert.deepEqual(typesOf(sent), ['outgoing_queue_snapshot'])
    assert.equal(sent[0].sessionId, 's1')
    assert.deepEqual(sent[0].queuedClientMessageIds, ['m1'], 'the entry that IS queued stays queued')
    assert.ok(!sent[0].queuedClientMessageIds.includes('ghost'))
    assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(sent[0]).success)
  })

  it('an id that already flushed is reported as a flush, never as cancelled', async () => {
    const s = busyWithQueue('m1', 'm2')
    s.completeTurn()
    await tick()
    const { ctx, sent } = cancelCtx({ s1: s })
    inputHandlers.cancel_queued(fakeWs(), { id: 'c1', activeSessionId: 's1' }, { type: 'cancel_queued', clientMessageId: 'm1' }, ctx)
    assert.deepEqual(typesOf(sent), ['outgoing_queue_snapshot'])
    assert.deepEqual(sent[0].recentlyDequeued, [{ clientMessageId: 'm1', reason: 'flush', origin: 'user' }])
  })

  it('a successful cancel sends the dequeue through the session, not a snapshot', () => {
    const s = busyWithQueue('m1')
    const live = []
    s.on('message_dequeued', (e) => live.push(e))
    const { ctx, sent } = cancelCtx({ s1: s })
    inputHandlers.cancel_queued(fakeWs(), { id: 'c1', activeSessionId: 's1' }, { type: 'cancel_queued', clientMessageId: 'm1' }, ctx)
    assert.equal(sent.length, 0)
    assert.deepEqual(live.map((e) => [e.clientMessageId, e.reason]), [['m1', 'cancelled']])
  })

  it('a client bound to another session gets no snapshot of this one', () => {
    const { ctx, sent } = cancelCtx({ s1: busyWithQueue('m1'), s2: busyWithQueue('n1') })
    inputHandlers.cancel_queued(fakeWs(), { id: 'c1', boundSessionId: 's2', activeSessionId: 's2' }, { type: 'cancel_queued', clientMessageId: 'm1', sessionId: 's1' }, ctx)
    assert.equal(snapshotsOf(sent).length, 0)
  })
})


it('caps combined daemon ids after merging durable history with live metadata (#10147)', () => {
  const session = new FakeSession()
  const snapshot = session.getOutgoingQueueSnapshot()
  const ids = Array.from({ length: 360 }, (_, i) => `srv-live-${i}`)
  session.getOutgoingQueueSnapshot = () => ({ ...snapshot, daemonClientMessageIds: ids })
  const history = [{ type: 'message', messageType: 'user_input', messageId: 'srv-durable', content: 'wake', notSentReason: 'daemon_restarted' }]
  const frames = []
  sendOutgoingQueueSnapshotFor({ sessionManager: managerFor({ s: session }, history), send: (_ws, frame) => frames.push(frame) }, fakeWs(), 's')
  assert.equal(frames.length, 1)
  assert.equal(frames[0].daemonClientMessageIds.length, 360)
  assert.ok(frames[0].daemonClientMessageIds.every((id, index) => id === (index < 359 ? ids[index] : 'srv-durable')), 'the bounded list retains the durable id after the live ids')
  assert.ok(ServerOutgoingQueueSnapshotSchema.safeParse(frames[0]).success)
  assert.deepEqual(frames[0].droppedNotSent, [{ clientMessageId: 'srv-durable', reason: 'daemon_restarted', origin: 'daemon' }])
})
