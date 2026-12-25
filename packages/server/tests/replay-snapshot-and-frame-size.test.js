/**
 * #9924 (PR #9931 review) — what a paced replay delivers is fixed when it is
 * planned, and no single replayed frame can cross the eviction limit.
 *
 *  - SNAPSHOT: a replay may wait in the socket's replay lane (or be parked by a
 *    session the client opened) for a long time. The history ring shifts once it
 *    is at capacity, so an offset into the live ring would skip entries the
 *    client is missing, re-send ones it has, and the end frame's `latestSeq`
 *    would move the client's cursor past the gap for good. Entries recorded
 *    after planning are sent by the catch-up before the end frame (R6), selected
 *    by seq, and the end frame's `latestSeq` covers them.
 *  - FRAME SIZE: `estimateFrameBytes` must be an upper bound on what the REAL
 *    encrypted sender writes (multi-byte text, emoji and JSON escapes included),
 *    and an entry too large to write under the limit even onto a drained buffer
 *    is replayed REDUCED (same type, ids, seq and structure, long text cut), so
 *    it cannot evict the client on every reconnect.
 *
 * Time is virtual; synthetic fixtures only.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createClientSender } from '../src/ws-client-sender.js'
import { replayHistory, sendPostAuthInfo, sendSessionInfo, sendHistoryEntry, sendChunkedWithBackpressure, REPLAY_MAX_ENTRY_WIRE_BYTES } from '../src/ws-history.js'
import { estimateFrameBytes, replayLaneDepth } from '../src/replay-lane.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { createMockSessionManager } from './test-helpers.js'
import { installVirtualClock } from './virtual-clock.js'

const silentLog = { warn() {}, error() {}, debug() {}, info() {} }

function entry(seq, extra = {}) {
  return { type: 'message', messageType: seq % 4 === 1 ? 'user_input' : 'response', content: 'x'.repeat(4000), messageId: `m-${seq}`, _seq: seq, timestamp: seq, ...extra }
}

/**
 * Sessions whose histories behave like SessionMessageHistory's ring: `record`
 * appends the next seq and shifts the oldest entry out once at `capacity`.
 */
function harness({ ids = ['A', 'B'], capacity = 200, cursors, slow = true, histories: given } = {}) {
  const histories = given ?? new Map(ids.map((id) => [id, Array.from({ length: capacity }, (_, i) => entry(i + 1))]))
  const seqs = new Map(ids.map((id) => [id, histories.get(id).at(-1)?._seq ?? 0]))
  const { manager } = createMockSessionManager(ids.map((id) => ({ id, name: id, cwd: '/tmp/fixture', provider: 'claude-sdk' })))
  for (const id of ids) manager.getSession(id).session.getOutgoingQueueSnapshot = () => ({ queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] })
  manager.getHistory = (id) => histories.get(id)
  manager.isHistoryTruncated = () => false
  manager.getLatestHistorySeq = (id) => seqs.get(id)
  manager.getOldestHistorySeq = (id) => histories.get(id)[0]?._seq ?? null
  const record = (id) => {
    const s = seqs.get(id) + 1
    seqs.set(id, s)
    const h = histories.get(id)
    h.push({ type: 'message', messageType: 'response', content: `live ${s}`, messageId: `${id}-live-${s}`, _seq: s, timestamp: s })
    if (h.length > capacity) h.shift()
  }
  const frames = []
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    peak: 0,
    closes: [],
    send(d) {
      if (slow) ws.bufferedAmount += Buffer.byteLength(d, 'utf8')
      if (ws.bufferedAmount > ws.peak) ws.peak = ws.bufferedAmount
      frames.push(JSON.parse(d))
    },
    close(code) { ws.closes.push(code); ws.readyState = 3 },
  }
  const clients = new Map()
  const sender = createClientSender(silentLog)
  const client = { id: 'c1', authenticated: true, isPrimaryToken: false, activeSessionId: null, subscribedSessionIds: new Set(), deviceInfo: { deviceId: 'd1' }, clientCapabilities: new Set(), _seq: 0, ...(cursors ? { historyCursors: cursors } : {}) }
  clients.set(ws, client)
  const hctx = {
    clients, sessionManager: manager, defaultSessionId: ids[0], serverMode: 'multi', serverVersion: '0', latestVersion: '0', gitInfo: { commit: 'x' },
    encryptionEnabled: false, localhostBypass: false, keyExchangeTimeoutMs: 5000, protocolVersion: 3, minProtocolVersion: 1,
    webTaskManager: { getFeatureStatus: () => ({ available: false, remote: false, teleport: false }) },
    send: (w, m) => sender(w, clients.get(w), m), broadcast() {}, getConnectedClientList: () => [],
    permissions: { resendPendingPermissions() {} }, setActiveSession: (c, sid) => { c.activeSessionId = sid },
  }
  const tctx = {
    sessions: { sessionManager: manager },
    transport: {
      send: hctx.send,
      subscribeClient: (c, sid) => c.subscribedSessionIds.add(sid),
      setActiveSession: (c, sid) => { c.activeSessionId = sid; c.subscribedSessionIds.add(sid) },
      sendSessionInfo: (w, sid) => sendSessionInfo(hctx, w, sid),
      replayHistory: (w, sid, o) => replayHistory(hctx, w, sid, o),
      broadcast() {},
    },
    services: { config: {} },
  }
  return { ids, ws, frames, client, hctx, tctx, record, histories }
}

const seqsOf = (frames, sid) => frames.filter((f) => f.sessionId === sid && typeof f.historySeq === 'number').map((f) => f.historySeq)
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('#9924 — a queued replay delivers exactly what it planned', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const drain = (h, maxSteps = 5000) => {
    for (let i = 0; i < maxSteps && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
  }

  it('a cursor delta queued behind the active replay sends exactly the missing seqs, however far the ring shifts meanwhile', () => {
    // Reconnect 5 entries behind on B; A has no cursor (a full replay, slow link).
    const h = harness({ cursors: { B: 195 } })
    sendPostAuthInfo(h.hctx, h.ws)
    sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: ['B'] }, h.tctx)
    const start = h.frames.find((f) => f.type === 'history_replay_start' && f.sessionId === 'B')
    assert.equal(start.fullHistory, false, 'a delta plan for B')
    assert.equal(start.latestSeq, 200)
    assert.ok(replayLaneDepth(h.ws) >= 2, 'B waits behind A')
    // B is busy while it waits: 8 entries recorded, the ring at capacity shifts 8 times.
    for (let i = 0; i < 8; i++) h.record('B')
    drain(h)
    assert.equal(replayLaneDepth(h.ws), 0)
    assert.deepEqual(seqsOf(h.frames, 'B'), range(196, 208), 'what it was missing at planning, then the catch-up of what was recorded while it waited: no gap, no duplicate')
    const end = h.frames.find((f) => f.type === 'history_replay_end' && f.sessionId === 'B')
    assert.equal(end.latestSeq, 208, 'the cursor it adopts matches what was sent')
  })

  it('a full replay whose ring shifts while it is still being paced sends its planned entries once each', () => {
    const h = harness({ ids: ['A'], cursors: undefined })
    sendPostAuthInfo(h.hctx, h.ws)
    assert.ok(replayLaneDepth(h.ws) === 1, 'A is mid-replay, parked on the slow link')
    for (let i = 0; i < 30; i++) h.record('A')
    drain(h)
    assert.deepEqual(seqsOf(h.frames, 'A'), range(1, 230), 'every planned entry once, in order, then the 30 recorded meanwhile')
    assert.equal(h.frames.find((f) => f.type === 'history_replay_end' && f.sessionId === 'A').latestSeq, 230)
  })

  it('sendChunkedWithBackpressure snapshots the slice it is handed (a later change to the array is not sent)', () => {
    // A full buffer parks the first loop at its first chunk; the second waits behind it.
    const ws = { readyState: 1, bufferedAmount: 10 * 1024 * 1024, send() {}, close() {} }
    let holderDone = false
    sendChunkedWithBackpressure(ws, [{ n: 'hold' }], { emit() {}, onDone() { holderDone = true } })
    const live = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]
    const sent = []
    const indexes = []
    sendChunkedWithBackpressure(ws, live, { startOffset: 1, emit: (e, i) => { sent.push(e.n); indexes.push(i) }, onDone() {} })
    assert.equal(replayLaneDepth(ws), 2)
    // The caller's array moves on while the loop waits (a ring shifting at capacity).
    live.shift()
    live.push({ n: 5 }, { n: 6 })
    ws.bufferedAmount = 0
    clock.advance(100)
    assert.equal(holderDone, true)
    assert.deepEqual(sent, [2, 3, 4], 'the entries at plan time')
    assert.deepEqual(indexes, [1, 2, 3], 'indexes are still positions in the caller\'s array')
  })
})

describe('#9924 — estimateFrameBytes is an upper bound on the real encrypted frame', () => {
  const SESSION_ID = '0f8c2d9e-6b1a-4c55-9a3e-2f7b8d41c0aa'

  function realWireBytes(e, { encrypted = true } = {}) {
    let bytes = 0
    const ws = { readyState: 1, bufferedAmount: 0, send(d) { bytes += Buffer.byteLength(d, 'utf8') } }
    const client = {
      id: 'c', _seq: 123_456,
      clientCapabilities: new Set(),
      ...(encrypted ? { encryptionState: { sharedKey: new Uint8Array(randomBytes(32)), sendNonce: 987_654 } } : {}),
    }
    const sender = createClientSender(silentLog)
    sendHistoryEntry((w, m) => sender(w, client, m), ws, SESSION_ID, e, client)
    return bytes
  }

  const cases = {
    'a 195 K-character CJK reply': { type: 'message', messageType: 'response', content: '漢字かな交じり文'.repeat(24_375), messageId: 'm-cjk', _seq: 1_000_001, timestamp: 1_700_000_000_000 },
    'emoji (surrogate pairs)': { type: 'message', messageType: 'response', content: '😀🚀👩‍💻'.repeat(15_000), messageId: 'm-emoji', _seq: 2, timestamp: 1 },
    'heavily escaped text': { type: 'tool_result', toolUseId: 'toolu_01', result: '"quoted" \\back\\slash\n\ttab\u0001\u0007\u001f\r'.repeat(12_000), truncated: false, _seq: 3, timestamp: 1 },
    'a nested tool input with mixed scripts': { type: 'tool_start', messageId: 'toolu_02', toolUseId: 'toolu_02', tool: 'Write', input: { file_path: '/tmp/ファイル.txt', content: 'Ünïcödé — ✓ 中文 "x"\n'.repeat(9_000) }, _seq: 4, timestamp: 1 },
    'a tiny entry (the frame fields dominate)': { type: 'result', cost: 0.01, duration: 12, _seq: 5, timestamp: 1 },
  }

  for (const [name, e] of Object.entries(cases)) {
    it(`${name}: estimate >= what the encrypted sender writes, and not wildly above it`, () => {
      const actual = realWireBytes(e)
      const plain = realWireBytes(e, { encrypted: false })
      const est = estimateFrameBytes(e)
      assert.ok(est >= actual, `estimate ${est} < real encrypted wire ${actual}`)
      assert.ok(est >= plain, `estimate ${est} < real unencrypted wire ${plain}`)
      assert.ok(est <= actual * 1.02 + 1024, `estimate ${est} is far above the real ${actual}`)
    })
  }
})

describe('#9924 — an entry too large to ever send is replayed reduced', () => {
  let clock
  let warnings
  const listener = (e) => { if (e.level === 'warn') warnings.push(e.message) }
  beforeEach(() => {
    clock = installVirtualClock()
    warnings = []
    addLogListener(listener)
  })
  afterEach(() => {
    removeLogListener(listener)
    clock.uninstall()
  })

  function oversizedHistory() {
    return [
      { type: 'message', messageType: 'user_input', content: 'make it big', messageId: 'u-1', _seq: 1, timestamp: 1 },
      // ~1.2 MB of UTF-8, ~1.6 MB once encrypted: no buffer state makes this safe.
      { type: 'message', messageType: 'response', content: '巨'.repeat(400_000), messageId: 'm-huge', _seq: 2, timestamp: 2 },
      { type: 'tool_start', messageId: 'toolu_9', toolUseId: 'toolu_9', tool: 'Write', input: { content: 'é'.repeat(600_000) }, _seq: 3, timestamp: 3 },
      { type: 'tool_result', toolUseId: 'toolu_9', result: '\u0001'.repeat(200_000), truncated: false, isError: true, _seq: 4, timestamp: 4 },
      // Large but sendable (about 400 KB estimated, under half the eviction limit): written whole.
      { type: 'message', messageType: 'response', content: 'a'.repeat(300_000), messageId: 'm-big-ok', _seq: 5, timestamp: 5 },
      { type: 'message', messageType: 'response', content: 'done', messageId: 'm-6', _seq: 6, timestamp: 6 },
    ]
  }

  function replayOnce() {
    const h = harness({ ids: ['S'], histories: new Map([['S', oversizedHistory()]]) })
    sendPostAuthInfo(h.hctx, h.ws)
    for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 2500)
      clock.advance(20)
    }
    return h
  }

  it('keeps type, ids and seq, says why in the field the client shows, and never crosses the eviction limit', () => {
    for (let reconnect = 0; reconnect < 2; reconnect++) {
      const h = replayOnce()
      assert.deepEqual(h.ws.closes, [], 'the client is never closed')
      assert.ok(h.ws.peak <= 1024 * 1024, `peak buffer ${h.ws.peak}`)
      assert.deepEqual(seqsOf(h.frames, 'S'), [1, 2, 3, 4, 5, 6], 'every seq replayed once, placeholders included')
      const bySeq = new Map(h.frames.filter((f) => typeof f.historySeq === 'number').map((f) => [f.historySeq, f]))
      const reply = bySeq.get(2)
      assert.equal(reply.type, 'message')
      assert.equal(reply.messageType, 'response')
      assert.equal(reply.messageId, 'm-huge')
      assert.match(reply.content, /^\[Not replayed: this entry is about \d+ KB/)
      const tool = bySeq.get(3)
      assert.equal(tool.type, 'tool_start')
      assert.equal(tool.toolUseId, 'toolu_9')
      assert.equal(tool.tool, 'Write')
      assert.equal(typeof tool.input?.content, 'string', 'the input keeps its shape')
      assert.ok(tool.input.content.length < 10_000, 'with its long text cut')
      const result = bySeq.get(4)
      assert.equal(result.type, 'tool_result')
      assert.equal(result.toolUseId, 'toolu_9')
      assert.equal(result.isError, true)
      assert.equal(result.truncated, true)
      assert.match(result.result, /^\[Not replayed/)
      assert.equal(bySeq.get(5).content.length, 300_000, 'a large entry that fits is sent whole')
      const end = h.frames.find((f) => f.type === 'history_replay_end' && f.sessionId === 'S')
      assert.equal(end.latestSeq, 6)
      assert.equal(end.incomplete, undefined)
    }
    assert.equal(warnings.filter((w) => /replayed it reduced/.test(w)).length, 6, '3 per replay, each logged')
  })

  it('the limit is half the 1 MB eviction limit, leaving the other half for unpaced frames (R7)', () => {
    assert.equal(REPLAY_MAX_ENTRY_WIRE_BYTES, 512 * 1024)
    const fits = { type: 'message', messageType: 'response', content: 'a'.repeat(300_000), _seq: 1 }
    assert.ok(estimateFrameBytes(fits) <= REPLAY_MAX_ENTRY_WIRE_BYTES)
    const over = { type: 'message', messageType: 'response', content: 'a'.repeat(400_000), _seq: 1 }
    assert.ok(estimateFrameBytes(over) > REPLAY_MAX_ENTRY_WIRE_BYTES, 'a 400 KB reply is replayed reduced')
  })
})
