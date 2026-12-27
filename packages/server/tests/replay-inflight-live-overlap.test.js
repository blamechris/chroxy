import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { SessionManager } from '../src/session-manager.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { WsBroadcaster } from '../src/ws-broadcaster.js'
import { WsServer } from '../src/ws-server.js'
import { holdStreamForSnapshot, settleSnapshotHold, trimCoveredDelta, clearStreamRecords, clearSessionRecords } from '../src/replay-delta-skip.js'
import { WsClientManager } from '../src/ws-client-manager.js'
import { createClientSender } from '../src/ws-client-sender.js'
import { replayHistory, CAPABILITY_HISTORY_INFLIGHT_REPLY } from '../src/ws-history.js'

/**
 * #9892 -- a reconnect replay's open-reply snapshot and the live stream must not
 * send the same text to the reconnecting socket. History records a stream delta when
 * the provider emits it; the live frame leaves the event normalizer 8-25 ms later.
 * A snapshot taken in that gap holds text the live frame then repeats. The replay
 * records how much of the live stream its snapshot covered, and the broadcaster
 * trims that much from the first live frame(s) for THAT client only.
 *
 * What the dashboard does with these frames is pinned by the dashboard's
 * replay-live-overlap test, through the real `handleMessage`. This file pins the
 * daemon's side: which frames each socket is written.
 */

const SID = 's1'
let tmpDir
afterEach(() => { if (tmpDir) { rmSync(tmpDir, { recursive: true, force: true }); tmpDir = null } })
const turns = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const chunk = (n) => `CHUNK-${String(n).padStart(2, '0')}\n`

function harness() {
  tmpDir = mkdtempSync(join(tmpdir(), 'replay-overlap-'))
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: join(tmpDir, 'state.json') })
  const session = Object.assign(new EventEmitter(), { destroy() {} })
  mgr._sessions.set(SID, { session, name: 'Work', cwd: '/tmp', createdAt: Date.now() })
  mgr._wireSessionEvents(SID, session)
  const normalizer = new EventNormalizer({ flushIntervalMs: 60_000 })
  const wires = {}
  const sockets = {}
  const clients = new Map()
  const closes = {}
  const sender = createClientSender({ warn() {}, error() {}, debug() {} })
  /** `real`: frames go through the daemon's real sender, onto a socket whose buffer counts the bytes queued. */
  const add = (name, { real = false } = {}) => {
    wires[name] = []
    closes[name] = []
    sockets[name] = {
      readyState: 1, bufferedAmount: 0,
      send(wire) { if (real) { wires[name].push(JSON.parse(wire)); this.bufferedAmount += Buffer.byteLength(wire) } },
      close(code) { closes[name].push(code); this.readyState = 3 },
    }
    const rec = {
      id: name, authenticated: true, activeSessionId: SID, subscribedSessionIds: new Set([SID]),
      clientCapabilities: new Set([CAPABILITY_HISTORY_INFLIGHT_REPLY]), ...(real ? { _seq: 0, real: true } : {}),
    }
    clients.set(sockets[name], rec)
    return rec
  }
  /** A test's view of every frame written: `hooks.frame(name, frame)`. */
  const hooks = {}
  const deliver = (ws, frame) => {
    hooks.frame?.(nameOf(ws), frame)
    const rec = clients.get(ws)
    if (rec?.real) sender(ws, rec, frame)
    else wires[nameOf(ws)].push(frame)
  }
  const nameOf = (ws) => Object.keys(sockets).find((k) => sockets[k] === ws)
  const broadcaster = new WsBroadcaster({ clients, sendFn: deliver })
  setupForwarding({
    normalizer, sessionManager: mgr,
    devPreview: Object.assign(new EventEmitter(), { closeSession() {} }),
    broadcast: (m) => broadcaster.broadcast(m),
    broadcastToSession: (sid, m, f) => broadcaster._broadcastToSession(sid, m, f),
  })
  const replay = async (name, opts) => {
    replayHistory({
      sessionManager: mgr, clients,
      send: deliver,
      bufferedDeltaLength: (sid, mid) => normalizer.bufferedDeltaLength(sid, mid),
      permissions: null,
    }, sockets[name], SID, opts)
    await turns()
  }
  mgr._recordHistory(SID, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
  session.emit('stream_start', { messageId: 'm1' })
  return {
    mgr, session, normalizer, wires, sockets, closes, hooks, broadcaster, add, replay,
    emit: (n) => session.emit('stream_delta', { messageId: 'm1', delta: chunk(n) }),
    window: () => normalizer._flushDeltas(),
    liveText: (name) => wires[name].filter((f) => f.type === 'stream_delta').map((f) => f.delta).join(''),
    destroy: () => { normalizer.destroy(); mgr.destroyAll() },
  }
}

describe('a replay and the live stream do not both send the reconnecting client the same text (#9892)', () => {
  it('the snapshot carries the windowed chunk and the live frames for that client leave it out', async () => {
    const h = harness()
    try {
      h.add('A'); h.add('B')
      h.emit(1); h.window()
      h.emit(2) // in history, held in the normalizer's window
      await h.replay('A', { forceFull: true })
      const snapshot = h.wires.A.find((f) => f.type === 'message' && f.messageType === 'response')
      assert.equal(snapshot.content, chunk(1) + chunk(2), 'the snapshot holds chunk 2')
      h.window(); h.emit(3); h.window()
      // A's frames: chunk 1 live before the replay, nothing for chunk 2 (the snapshot has it), chunk 3.
      assert.equal(h.liveText('A'), chunk(1) + chunk(3))
      assert.equal(snapshot.content + chunk(3), chunk(1) + chunk(2) + chunk(3))
    } finally { h.destroy() }
  })

  it('a second connected client is sent exactly what it always was', async () => {
    const h = harness()
    try {
      h.add('A'); h.add('B')
      h.emit(1); h.window()
      h.emit(2)
      await h.replay('A', { forceFull: true })
      h.window(); h.emit(3); h.window()
      assert.deepEqual(h.wires.B.filter((f) => f.type === 'stream_delta').map((f) => f.delta), [chunk(1), chunk(2), chunk(3)])
      assert.equal(h.wires.B.some((f) => f.type === 'message'), false, 'B was sent no replay')
    } finally { h.destroy() }
  })

  it('a frame carrying the covered text AND newer text is trimmed, not dropped', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true })
      h.emit(2) // joins the same buffer behind chunk 1
      h.window()
      assert.deepEqual(h.wires.A.filter((f) => f.type === 'stream_delta').map((f) => f.delta), [chunk(2)])
    } finally { h.destroy() }
  })

  it('a stream whose history lost text is left alone (the snapshot is not what the wire carried)', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.mgr._history._truncatedStreams.add(`${SID}:m1`)
      await h.replay('A', { forceFull: true })
      h.window()
      assert.equal(h.liveText('A'), chunk(1))
    } finally { h.destroy() }
  })

  it('a client without the open-reply capability is sent no snapshot and trimmed of nothing', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      rec.clientCapabilities = new Set()
      h.emit(1)
      await h.replay('A', { forceFull: true })
      h.window()
      assert.equal(h.liveText('A'), chunk(1))
      assert.equal(rec._replayDeltaSkip, undefined)
    } finally { h.destroy() }
  })
})

describe('replay delta records (#9892)', () => {
  const frame = (delta, messageId = 'm1') => ({ type: 'stream_delta', sessionId: SID, messageId, delta })
  const written = (client, covered) => {
    holdStreamForSnapshot(client, SID, 'm1')
    return settleSnapshotHold(client, SID, 'm1', 'written', covered)
  }
  it('passes every other frame, stream and client through as the same object', () => {
    const client = {}
    written(client, 4)
    const other = frame('x', 'm2')
    assert.equal(trimCoveredDelta(client, other), other)
    const msg = { type: 'tool_start', sessionId: SID, messageId: 'm1' }
    assert.equal(trimCoveredDelta(client, msg), msg)
    const f = frame('abcd')
    assert.equal(trimCoveredDelta({}, f), f)
  })
  it('spreads a skip over several frames and then stops', () => {
    const client = {}
    written(client, 5)
    assert.equal(trimCoveredDelta(client, frame('abc')), null)
    assert.equal(trimCoveredDelta(client, frame('de')), null)
    const next = frame('fg')
    assert.equal(trimCoveredDelta(client, next), next)
  })
  it('holds live frames while the snapshot is pending: a written snapshot or a covering entry settles quietly', () => {
    const a = {}
    holdStreamForSnapshot(a, SID, 'm1')
    assert.equal(trimCoveredDelta(a, frame('abc')), null)
    assert.equal(settleSnapshotHold(a, SID, 'm1', 'written', 0), false)
    const f = frame('def')
    assert.equal(trimCoveredDelta(a, f), f, 'nothing is held or skipped after a written snapshot with nothing buffered')
    const b = {}
    holdStreamForSnapshot(b, SID, 'm1')
    trimCoveredDelta(b, frame('abc'))
    assert.equal(settleSnapshotHold(b, SID, 'm1', 'covered'), false)
  })
  it('a hold that dropped frames and is settled by nothing that carries them asks for a resync', () => {
    const client = {}
    holdStreamForSnapshot(client, SID, 'm1')
    trimCoveredDelta(client, frame('abc'))
    assert.equal(settleSnapshotHold(client, SID, 'm1', 'uncovered'), true)
    // ...and one that dropped nothing has lost nothing
    holdStreamForSnapshot(client, SID, 'm1')
    assert.equal(settleSnapshotHold(client, SID, 'm1', 'uncovered'), false)
  })
  it('no cap: a backlog of any size is covered by the snapshot, or resynced, never silently lost', () => {
    const client = {}
    holdStreamForSnapshot(client, SID, 'm1')
    for (let i = 0; i < 64; i++) trimCoveredDelta(client, frame('x'.repeat(64 * 1024)))
    trimCoveredDelta(client, frame('MISSING-TAIL'))
    assert.equal(settleSnapshotHold(client, SID, 'm1', 'uncovered'), true)
  })
  it('stream and session clears drop the record, hold included', () => {
    const client = {}
    written(client, 9)
    clearStreamRecords(client, SID, 'm1')
    const f = frame('NEW-TURN-CONTENT')
    assert.equal(trimCoveredDelta(client, f), f)
    written(client, 9)
    clearSessionRecords(client, SID)
    assert.equal(trimCoveredDelta(client, f), f)
  })
})

describe('records follow the stream and the viewer (#9892)', () => {
  it('a client that stopped viewing the session loses its records, so a reused stream id is not trimmed', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true }) // snapshot written, 9 characters covered
      assert.ok(rec._replayDeltaSkip.size > 0)
      const manager = new WsClientManager()
      manager.setActiveSession(rec, SID)
      rec.subscribedSessionIds = new Set()
      manager.setActiveSession(rec, 'other')
      assert.equal(rec._replayDeltaSkip.size, 0, 'switching away cleared it')
    } finally { h.destroy() }
  })

  it('stream_end retires records of clients that never received it', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true })
      rec.activeSessionId = null; rec.subscribedSessionIds = new Set() // left without the manager
      h.window()
      h.session.emit('stream_end', { messageId: 'm1' })
      assert.equal(rec._replayDeltaSkip.size, 0)
    } finally { h.destroy() }
  })

  it('a replay that finds no open stream voids skips an earlier replay left', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true })
      assert.ok(rec._replayDeltaSkip.size > 0)
      h.session.emit('stream_end', { messageId: 'm1' })
      rec._replayDeltaSkip.set(`${SID}:m1`, { holds: 0, skip: 5, held: [], heldChars: 0 }) // a leftover
      await h.replay('A', { forceFull: true })
      assert.equal(rec._replayDeltaSkip.size, 0)
    } finally { h.destroy() }
  })
})

describe('the daemon wires the normalizer into the replay (#9892)', () => {
  it('WsServer\'s replay ctx reports what the normalizer holds for a stream', () => {
    const server = new WsServer({ port: 0, apiToken: 't', authRequired: false, noEncrypt: true })
    try {
      server._normalizer.bufferDelta('s1', 'm1', 'CHUNK-06\n')
      assert.equal(server._historyCtx.bufferedDeltaLength('s1', 'm1'), 9)
      assert.equal(server._historyCtx.bufferedDeltaLength('s1', 'other'), 0)
    } finally { server._normalizer.destroy() }
  })
})

describe('what the second and third review rounds found (#9892)', () => {
  it('a no-op background replay of the active session does not void a snapshot\'s skip', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true }) // the connect replay: chunk 1 is in the snapshot
      await h.replay('A', { background: true }) // the app's first subscribe_sessions: nothing to send
      h.window()
      assert.equal(h.liveText('A'), '', 'the live frame for chunk 1 is still trimmed')
    } finally { h.destroy() }
  })

  it('a recoverable error between the snapshot and the flush does not retire the skip', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true })
      h.session.emit('error', { code: 'queue_full', message: 'full', recoverable: true })
      h.broadcaster._broadcastToSession(SID, { type: 'error', code: 'queue_full', recoverable: true, message: 'full' })
      h.window()
      assert.equal(h.liveText('A'), '')
    } finally { h.destroy() }
  })

  it('a recoverable error while the snapshot is parked does not release the held frames', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      h.window()
      h.broadcaster._broadcastToSession(SID, { type: 'error', code: 'queue_full', recoverable: true, message: 'full' })
      h.emit(2); h.window()
      assert.equal(h.liveText('A'), '', 'frames stay held while the snapshot waits')
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      const snapshot = h.wires.A.find((f) => f.type === 'message' && f.messageType === 'response')
      assert.equal(snapshot.content, chunk(1) + chunk(2))
      h.emit(3); h.window()
      assert.equal(h.liveText('A'), chunk(3))
    } finally { h.destroy() }
  })

  it('held text the snapshot cannot carry resyncs the client; it is not released onto the real sender', async () => {
    const h = harness()
    try {
      const rec = h.add('A', { real: true })
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000 // parks the replay lane
      await h.replay('A', { forceFull: true })
      for (let i = 0; i < 20; i++) { h.session.emit('stream_delta', { messageId: 'm1', delta: 'x'.repeat(64 * 1024) }); h.window() }
      const before = h.wires.A.length
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      assert.deepEqual(h.closes.A, [1013], 'closed to resync, not evicted for backpressure')
      assert.equal(rec._evicted, undefined)
      assert.equal(h.wires.A.slice(before).filter((f) => f.type === 'stream_delta').length, 0, 'no held backlog was released')
    } finally { h.destroy() }
  })

  it('64 x 64 KiB held and then MISSING-TAIL: the client resyncs instead of settling with the tail missing', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      for (let i = 0; i < 64; i++) { h.session.emit('stream_delta', { messageId: 'm1', delta: 'x'.repeat(64 * 1024) }); h.window() }
      h.session.emit('stream_delta', { messageId: 'm1', delta: 'MISSING-TAIL' }); h.window()
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      assert.deepEqual(h.closes.A, [1013])
      assert.equal(h.wires.A.some((f) => f.type === 'stream_delta' && String(f.delta).includes('MISSING-TAIL')), false)
    } finally { h.destroy() }
  })

  it('a reply already too large at the plan is not held: its live tail flows, even when the stream ends meanwhile', async () => {
    const h = harness()
    try {
      h.add('A')
      h.session.emit('stream_delta', { messageId: 'm1', delta: 'P'.repeat(600 * 1024) }); h.window()
      h.emit(1) // buffered
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      h.window() // the tail
      h.session.emit('stream_end', { messageId: 'm1' })
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      assert.equal(h.wires.A.filter((f) => f.type === 'stream_delta').map((f) => f.delta).join(''), 'P'.repeat(600 * 1024) + chunk(1))
      assert.deepEqual(h.closes.A, [])
    } finally { h.destroy() }
  })

  it('a reply that ends while its snapshot waits is not left to catch-up, which reads a ring that can turn over', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      for (let i = 0; i < 100; i++) h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: `later ${i}`, timestamp: 10 + i })
      h.sockets.A.bufferedAmount = 300_000 // parks the replay lane
      await h.replay('A', { forceFull: true })
      h.emit(2); h.window() // held back from A
      h.session.emit('stream_end', { messageId: 'm1' }) // the recorded reply is in the ring now
      // The replay parks again right after it reaches the entries that follow the open reply.
      h.hooks.frame = (name, frame) => { if (name === 'A' && frame.content === 'later 0') h.sockets.A.bufferedAmount = 300_000 }
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      // While it is parked the ring (1000 entries in production) turns over.
      for (let i = 0; i < 1100; i++) h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: `newer ${i}`, timestamp: 1000 + i })
      assert.equal(h.mgr.getHistory(SID).some((e) => e.messageType === 'response' && e.messageId === 'm1'), false, 'precondition: the recorded reply left the ring')
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      assert.deepEqual(h.closes.A, [1013], 'the client resyncs instead of ending the replay with the reply missing')
    } finally { h.destroy() }
  })
})

describe('follow-ups from the #9983 review (#9986)', () => {
  /** What the client ends up showing for reply m1: the last snapshot written, plus every live delta after it. */
  const shown = (h, name) => {
    const frames = h.wires[name]
    const at = frames.map((f) => f.type === 'message' && f.messageType === 'response').lastIndexOf(true)
    return frames.slice(Math.max(at, 0)).map((f) => (f.type === 'stream_delta' ? f.delta : f.type === 'message' && f.messageType === 'response' ? f.content : '')).join('')
  }

  it('a client that unsubscribes and resubscribes while its first replay is parked is neither duplicated nor short', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      const manager = new WsClientManager()
      manager.subscribe(rec, SID)
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000 // parks the replay lane
      await h.replay('A', { forceFull: true }) // replay 1 holds m1
      rec.activeSessionId = null
      manager.unsubscribe(rec, SID) // leaves the session while replay 1 is queued
      assert.equal(rec._replayDeltaSkip?.get(`${SID}:m1`)?.holds, 1, 'replay 1 still owes its hold')
      manager.subscribe(rec, SID)
      rec.activeSessionId = SID
      await h.replay('A', { forceFull: true }) // replay 2, queued behind replay 1
      h.emit(2); h.window()
      h.sockets.A.bufferedAmount = 0
      await sleep(120)
      h.emit(3); h.window()
      assert.equal(shown(h, 'A'), chunk(1) + chunk(2) + chunk(3))
      assert.deepEqual(h.closes.A, [])
    } finally { h.destroy() }
  })

  it('two concurrent holds set no skip until the last snapshot is written, and the last one covers the buffer', () => {
    const client = {}
    holdStreamForSnapshot(client, SID, 'm1')
    holdStreamForSnapshot(client, SID, 'm1')
    const f = (d) => ({ type: 'stream_delta', sessionId: SID, messageId: 'm1', delta: d })
    assert.equal(trimCoveredDelta(client, f('aa')), null, 'held while either snapshot is pending')
    assert.equal(settleSnapshotHold(client, SID, 'm1', 'written', 4), false)
    assert.equal(client._replayDeltaSkip.get(`${SID}:m1`).skip, 0, 'the first write leaves no skip')
    assert.equal(trimCoveredDelta(client, f('bb')), null, 'still held for the second')
    assert.equal(settleSnapshotHold(client, SID, 'm1', 'written', 6), false)
    assert.equal(trimCoveredDelta(client, f('abc')), null)
    const tail = f('defghi')
    assert.deepEqual(trimCoveredDelta(client, tail), f('ghi'), 'the second snapshot is what the client keeps: only its 6 are skipped')
  })

  it('two concurrent replays for one client: the reply is shown once', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      await h.replay('A', { forceFull: true })
      h.emit(2); h.window()
      h.sockets.A.bufferedAmount = 0
      await sleep(150)
      h.emit(3); h.window()
      assert.equal(shown(h, 'A'), chunk(1) + chunk(2) + chunk(3))
    } finally { h.destroy() }
  })

  it('two clients, one reconnecting: the other keeps its live frames whole', async () => {
    const h = harness()
    try {
      h.add('A'); h.add('B')
      h.emit(1)
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      h.emit(2); h.window()
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      h.emit(3); h.window()
      assert.equal(h.liveText('B'), chunk(1) + chunk(2) + chunk(3))
      assert.equal(shown(h, 'A'), chunk(1) + chunk(2) + chunk(3))
    } finally { h.destroy() }
  })

  it('a second replay that cannot hold the stream (oversize) does not duplicate the first snapshot\'s tail', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true }) // snapshot 1 carries chunk 1, skip 9
      h.session.emit('stream_delta', { messageId: 'm1', delta: 'P'.repeat(600 * 1024) })
      await h.replay('A', { forceFull: true }) // replay 2: reply is oversize, not held, placeholder
      h.window()
      h.emit(2); h.window()
      const text = shown(h, 'A')
      // Exactly: the not-replayed placeholder (it carries no reply text), then the one live chunk after it.
      // Chunk 1 was in the first snapshot and trimmed from the live frame, so it appears nowhere twice.
      assert.match(text, /^\[Not replayed: this entry is about \d+ KB[^\]]*\]CHUNK-02\n$/)
    } finally { h.destroy() }
  })

  it('a reply that ends normally while its snapshot waits is delivered once by catch-up, with no resync', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.window() // on the wire before the replay: nothing is buffered, so nothing is dropped
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      h.session.emit('stream_end', { messageId: 'm1' }) // the recorded reply is in the ring
      h.sockets.A.bufferedAmount = 0
      await sleep(150)
      assert.deepEqual(h.closes.A, [], 'no spurious resync')
      const copies = h.wires.A.filter((f) => f.type === 'message' && f.messageType === 'response' && f.content.includes(chunk(1)))
      assert.equal(copies.length, 1, 'the reply is delivered exactly once')
      const afterStart = h.wires.A.slice(h.wires.A.map((f) => f.type).lastIndexOf('history_replay_start'))
      assert.equal(afterStart.some((f) => f.type === 'stream_delta' && f.delta.includes(chunk(1))), false)
    } finally { h.destroy() }
  })

  it('a thinking stream on its own id neither takes nor is trimmed by the reply\'s skip', () => {
    const client = {}
    holdStreamForSnapshot(client, SID, 'm1')
    settleSnapshotHold(client, SID, 'm1', 'written', 9)
    const thinking = { type: 'stream_delta', sessionId: SID, messageId: 'm1-thinking-1', delta: 'hmm', thinking: true }
    assert.equal(trimCoveredDelta(client, thinking), thinking)
    const sameId = { type: 'stream_delta', sessionId: SID, messageId: 'm1', delta: 'hmm', thinking: true }
    assert.equal(trimCoveredDelta(client, sameId), sameId, 'a thinking frame is never trimmed by a reply skip')
    assert.equal(client._replayDeltaSkip.get(`${SID}:m1`).skip, 9)
  })

  it('a reply that ends while its snapshot waits with nothing dropped still resyncs when catch-up cannot carry it', async () => {
    const h = harness()
    try {
      h.add('A')
      h.emit(1)
      h.window() // chunk 1 is on the wire: nothing will be dropped
      for (let i = 0; i < 100; i++) h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: `later ${i}`, timestamp: 10 + i })
      h.sockets.A.bufferedAmount = 300_000
      await h.replay('A', { forceFull: true })
      h.session.emit('stream_end', { messageId: 'm1' }) // nothing was held, so nothing dropped
      h.hooks.frame = (name, frame) => { if (name === 'A' && frame.content === 'later 0') h.sockets.A.bufferedAmount = 300_000 }
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      for (let i = 0; i < 1100; i++) h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: `newer ${i}`, timestamp: 1000 + i })
      assert.equal(h.mgr.getHistory(SID).some((e) => e.messageType === 'response' && e.messageId === 'm1'), false, 'precondition: the recorded reply left the ring')
      h.sockets.A.bufferedAmount = 0
      await sleep(80)
      assert.deepEqual(h.closes.A, [1013])
    } finally { h.destroy() }
  })

  it('a non-terminal error leaves a stale skip that the next stream_start of that id clears', async () => {
    const h = harness()
    try {
      const rec = h.add('A')
      h.emit(1)
      await h.replay('A', { forceFull: true })
      h.broadcaster._broadcastToSession(SID, { type: 'message', messageType: 'error', content: 'boom' })
      assert.equal(rec._replayDeltaSkip.size, 1, 'the error retires nothing')
      h.window()
      h.session.emit('stream_end', { messageId: 'm1' })
      h.session.emit('stream_start', { messageId: 'm1' })
      h.session.emit('stream_delta', { messageId: 'm1', delta: 'NEW' }); h.window()
      assert.equal(h.liveText('A'), 'NEW')
    } finally { h.destroy() }
  })
})
