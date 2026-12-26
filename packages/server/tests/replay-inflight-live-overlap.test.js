import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { SessionManager } from '../src/session-manager.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { WsServer } from '../src/ws-server.js'
import { replayHistory, CAPABILITY_HISTORY_INFLIGHT_REPLY } from '../src/ws-history.js'

/**
 * #9892 -- the open-reply snapshot a reconnect replay carries must end exactly where
 * live delivery to the socket resumes.
 *
 * History records a stream delta the moment the provider emits it, but the delta only
 * reaches the sockets when the event normalizer's micro-batch window closes (8-25 ms
 * later). A replay that snapshots the open reply in that gap carries text the live
 * frame is still about to send, so the client rebuilt the reply from the snapshot and
 * then appended the same chunk again (the dashboard smoke saw CHUNK-06 twice).
 *
 * Real SessionManager + real EventNormalizer + the real forwarding wiring + the real
 * replay; the interleaving is driven explicitly, not left to timer luck. The frames of
 * one reconnecting socket are collected in the order they are written.
 */

const SID = 's1'
let tmpDir
afterEach(() => { if (tmpDir) { rmSync(tmpDir, { recursive: true, force: true }); tmpDir = null } })

const turns = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

function harness() {
  tmpDir = mkdtempSync(join(tmpdir(), 'replay-overlap-'))
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: join(tmpDir, 'state.json') })
  const session = new EventEmitter()
  session.destroy = () => {}
  mgr._sessions.set(SID, { session, name: 'Work', cwd: '/tmp', createdAt: Date.now() })
  mgr._wireSessionEvents(SID, session)
  // A long window: nothing reaches the wire until a flush is forced, so the
  // history/live gap is held open for as long as the test needs it.
  const normalizer = new EventNormalizer({ flushIntervalMs: 60_000 })
  /** Everything written to the reconnecting socket, in order. */
  const wire = []
  setupForwarding({
    normalizer,
    sessionManager: mgr,
    devPreview: Object.assign(new EventEmitter(), { closeSession() {} }),
    broadcast: (msg) => wire.push(msg),
    broadcastToSession: (_sid, msg) => wire.push(msg),
  })
  const ws = { readyState: 1, bufferedAmount: 0, send() {}, close() {} }
  const ctx = {
    sessionManager: mgr,
    clients: new Map([[ws, { id: 'c1', activeSessionId: SID, clientCapabilities: new Set([CAPABILITY_HISTORY_INFLIGHT_REPLY]) }]]),
    send: (_ws, payload) => wire.push(payload),
    // What the daemon's `_historyCtx` provides.
    flushPendingDeltas: (sessionId) => normalizer.flushSessionNow(sessionId),
    permissions: null,
  }
  return { mgr, session, normalizer, wire, ws, ctx, destroy: () => { normalizer.destroy(); mgr.destroyAll() } }
}

/** What a client ends up with: the snapshot replaces the reply it holds, later live deltas append. */
function renderedReply(wire) {
  let text = ''
  for (const f of wire) {
    if (f.type === 'stream_delta' && f.messageId === 'm1') text += f.delta
    else if (f.type === 'message' && f.messageType === 'response' && f.messageId === 'm1') text = f.content
  }
  return text
}

const chunk = (n) => `CHUNK-${String(n).padStart(2, '0')}\n`

describe('a reconnect replay and the live stream agree on where the open reply is (#9892)', () => {
  it('a delta still in the normalizer window is not sent twice (snapshot + live frame)', async () => {
    const h = harness()
    try {
      h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
      h.session.emit('stream_start', { messageId: 'm1' })
      for (let n = 1; n <= 5; n++) h.session.emit('stream_delta', { messageId: 'm1', delta: chunk(n) })
      h.normalizer._flushDeltas() // chunks 1-5 reached the socket before the drop
      // Chunk 6: recorded in history now, held in the normalizer for its window.
      h.session.emit('stream_delta', { messageId: 'm1', delta: chunk(6) })
      assert.ok(h.mgr.getPendingResponseStreams(SID)[0].content.endsWith(chunk(6)), 'precondition: history already holds chunk 6')
      assert.equal(h.wire.length, 5, 'precondition: chunk 6 has not been sent live yet')

      replayHistory(h.ctx, h.ws, SID, { forceFull: true })
      await turns()
      // The window closes after the replay snapshot was taken.
      h.normalizer._flushDeltas()
      for (let n = 7; n <= 10; n++) {
        h.session.emit('stream_delta', { messageId: 'm1', delta: chunk(n) })
        h.normalizer._flushDeltas()
      }

      const expected = Array.from({ length: 10 }, (_, i) => chunk(i + 1)).join('')
      assert.equal(renderedReply(h.wire), expected)
    } finally { h.destroy() }
  })

  it('still sends a delta that is NOT yet recorded after the snapshot exactly once', async () => {
    const h = harness()
    try {
      h.mgr._recordHistory(SID, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
      h.session.emit('stream_start', { messageId: 'm1' })
      h.session.emit('stream_delta', { messageId: 'm1', delta: chunk(1) })
      h.normalizer._flushDeltas()
      replayHistory(h.ctx, h.ws, SID, { forceFull: true })
      await turns()
      h.session.emit('stream_delta', { messageId: 'm1', delta: chunk(2) })
      h.normalizer._flushDeltas()
      assert.equal(renderedReply(h.wire), chunk(1) + chunk(2))
    } finally { h.destroy() }
  })
})

describe('the daemon wires the pre-snapshot flush (#9892)', () => {
  it('WsServer\'s replay ctx flushes the normalizer\'s buffered deltas for a session through its broadcast path', () => {
    const server = new WsServer({ port: 0, apiToken: 't', authRequired: false, noEncrypt: true })
    try {
      const flushed = []
      server._normalizer.onFlush = (entries) => flushed.push(...entries)
      server._normalizer.bufferDelta('s1', 'm1', 'CHUNK-06\n')
      server._normalizer.bufferDelta('s2', 'm2', 'other\n')
      server._historyCtx.flushPendingDeltas('s1')
      assert.deepEqual(flushed.map((e) => [e.sessionId, e.messageId, e.delta]), [['s1', 'm1', 'CHUNK-06\n']])
      assert.deepEqual(server._normalizer.flushSession('s2').map((e) => e.delta), ['other\n'], 'another session\'s buffer is untouched')
    } finally { server._normalizer.destroy() }
  })
})
