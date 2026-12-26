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
import { noteSnapshotCoveredDelta, trimCoveredDelta } from '../src/replay-delta-skip.js'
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
  const add = (name) => {
    wires[name] = []
    sockets[name] = { readyState: 1, bufferedAmount: 0, send() {}, close() {} }
    const rec = {
      id: name, authenticated: true, activeSessionId: SID, subscribedSessionIds: new Set([SID]),
      clientCapabilities: new Set([CAPABILITY_HISTORY_INFLIGHT_REPLY]),
    }
    clients.set(sockets[name], rec)
    return rec
  }
  const nameOf = (ws) => Object.keys(sockets).find((k) => sockets[k] === ws)
  const broadcaster = new WsBroadcaster({ clients, sendFn: (ws, frame) => wires[nameOf(ws)].push(frame) })
  setupForwarding({
    normalizer, sessionManager: mgr,
    devPreview: Object.assign(new EventEmitter(), { closeSession() {} }),
    broadcast: (m) => broadcaster.broadcast(m),
    broadcastToSession: (sid, m, f) => broadcaster._broadcastToSession(sid, m, f),
  })
  const replay = async (name, opts) => {
    replayHistory({
      sessionManager: mgr, clients,
      send: (ws, payload) => wires[nameOf(ws)].push(payload),
      bufferedDeltaLength: (sid, mid) => normalizer.bufferedDeltaLength(sid, mid),
      permissions: null,
    }, sockets[name], SID, opts)
    await turns()
  }
  mgr._recordHistory(SID, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
  session.emit('stream_start', { messageId: 'm1' })
  return {
    mgr, session, normalizer, wires, add, replay,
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

describe('trimCoveredDelta (#9892)', () => {
  const frame = (delta, messageId = 'm1') => ({ type: 'stream_delta', sessionId: SID, messageId, delta })
  it('passes every other frame, stream and client through as the same object', () => {
    const client = {}
    noteSnapshotCoveredDelta(client, SID, 'm1', 4)
    const other = frame('x', 'm2')
    assert.equal(trimCoveredDelta(client, other), other)
    const msg = { type: 'tool_start', sessionId: SID, messageId: 'm1' }
    assert.equal(trimCoveredDelta(client, msg), msg)
    const f = frame('abcd')
    assert.equal(trimCoveredDelta({}, f), f)
  })
  it('spreads a skip over several frames and then stops', () => {
    const client = {}
    noteSnapshotCoveredDelta(client, SID, 'm1', 5)
    assert.equal(trimCoveredDelta(client, frame('abc')), null)
    assert.equal(trimCoveredDelta(client, frame('de')), null)
    const next = frame('fg')
    assert.equal(trimCoveredDelta(client, next), next)
  })
  it('a second snapshot replaces the record; zero clears it', () => {
    const client = {}
    noteSnapshotCoveredDelta(client, SID, 'm1', 9)
    noteSnapshotCoveredDelta(client, SID, 'm1', 2)
    assert.equal(trimCoveredDelta(client, frame('ab')), null)
    noteSnapshotCoveredDelta(client, SID, 'm1', 2)
    noteSnapshotCoveredDelta(client, SID, 'm1', 0)
    const f = frame('ab')
    assert.equal(trimCoveredDelta(client, f), f)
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
