/**
 * #9924 — the connect bootstrap is bounded, measured, and paced as one budget.
 *
 * A phone on a slow tunnel connected to a daemon with a dozen long sessions was
 * sent every retained entry of every session on each connect (the active
 * session's replay plus one forced full replay per subscribed background
 * session), and was closed for backpressure (4008) about a second later, in a
 * loop. This file rebuilds that daemon synthetically (12 sessions x 1,000
 * entries, realistic sizes, some large tool results and two oversized replies)
 * and drives a connect through the REAL post-auth path, the REAL
 * `subscribe_sessions` handler and the REAL client sender (with its 1 MB
 * eviction limit) into a fake socket whose send buffer drains at a fixed rate
 * per simulated 20 ms. Time is mocked: nothing here depends on how loaded the
 * machine running it is.
 *
 * What is asserted:
 *  - the bytes written during the bootstrap stay under BOOTSTRAP_BUDGET_BYTES;
 *  - the socket's buffer never crosses the eviction limit and the client is
 *    never closed;
 *  - background sessions get a bounded replay, and the session the client opens
 *    afterwards gets its full history (`switch_session`);
 *  - live frames still reach the socket while replays are queued;
 *  - a socket that closes mid-bootstrap gets no further writes;
 *  - the session list naming the ACTIVE session too (the app's first
 *    `session_list` after a connect arrives before `session_switched`) never
 *    replaces its full history with a tail;
 *  - a session opened mid-bootstrap is replayed ahead of the rest of the
 *    session it left (simulated time to its first entry and to its end).
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createClientSender } from '../src/ws-client-sender.js'
import { sendPostAuthInfo, sendSessionInfo, replayHistory, planBoundedReplay, BOUNDED_REPLAY_LIMITS, TAIL_HISTORY_SEQ_BASE } from '../src/ws-history.js'
import { replayLaneDepth } from '../src/replay-lane.js'
import { evictionBackoffKey } from '../src/eviction-backoff.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { createMockSessionManager } from './test-helpers.js'
import { installVirtualClock } from './virtual-clock.js'

const SESSIONS = 12
const ENTRIES_PER_SESSION = 1000
const EVICT_LIMIT = 1024 * 1024
// 1 Mbit/s: 125,000 bytes a second, 2,500 per simulated 20 ms step.
const DRAIN_BYTES_PER_STEP = 2500
const STEP_MS = 20

// The stated budget for one connect: the active session's full history (the
// client is looking at it and an installed phone cannot load it lazily) plus,
// per background session, one bounded replay (BOUNDED_REPLAY_LIMITS.background:
// at most 20 entries / ~32 KB estimated) and its session info. Everything else
// in the bootstrap (auth_ok, session_list, rosters) is a few KB.
const PER_BACKGROUND_SESSION_BUDGET = 48 * 1024
const BOOTSTRAP_OVERHEAD_BUDGET = 64 * 1024

// Deterministic pseudo-random sizes (no Math.random: the run must be repeatable).
function rng(seed) {
  let x = seed >>> 0
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0
    return x / 0x100000000
  }
}

function text(n, ch = 'x') {
  return ch.repeat(n)
}

/**
 * One session's ring buffer as the history recorder stores it: turns of a user
 * input, tool calls with results (mostly 0.25-4 KB, some at the 10 KB live cap,
 * a few restored 48 KB ones), and a reply: about 1 MB per session, the size the
 * issue measured from persisted histories. Session 0 (the active one) also holds a 300 KB reply and a 700 KB one
 * — larger than the replay's admission ceiling — to exercise oversized entries.
 */
function buildHistory(sessionIndex) {
  const r = rng(9924 + sessionIndex)
  const history = []
  let seq = 0
  let turn = 0
  const push = (e) => history.push({ ...e, _seq: ++seq, timestamp: 1_700_000_000_000 + seq })
  while (history.length < ENTRIES_PER_SESSION) {
    turn++
    push({ type: 'message', messageType: 'user_input', content: text(150 + Math.floor(r() * 250), 'u'), messageId: `s${sessionIndex}-u${turn}` })
    const tools = 2 + Math.floor(r() * 5)
    for (let t = 0; t < tools && history.length < ENTRIES_PER_SESSION - 1; t++) {
      const toolUseId = `s${sessionIndex}-t${turn}-${t}`
      push({ type: 'tool_start', messageId: toolUseId, toolUseId, tool: 'Bash', input: { command: text(80 + Math.floor(r() * 220), 'c') } })
      // Most results are small; the recorder caps a live one at 10 KB, and a result
      // restored from a state file can be up to ~48 KB.
      const size = history.length % 97 === 0 ? 48 * 1024 : history.length % 23 === 0 ? 10 * 1024 : 256 + Math.floor(r() * 3800)
      push({ type: 'tool_result', toolUseId, result: text(size, 'r'), truncated: false })
    }
    if (history.length < ENTRIES_PER_SESSION) {
      push({ type: 'message', messageType: 'response', content: text(600 + Math.floor(r() * 2400), 'a'), messageId: `s${sessionIndex}-m${turn}` })
    }
  }
  history.length = ENTRIES_PER_SESSION
  if (sessionIndex === 0) {
    history[400] = { ...history[400], type: 'message', messageType: 'response', content: text(300 * 1024, 'L'), messageId: 's0-large' }
    history[700] = { ...history[700], type: 'message', messageType: 'response', content: text(700 * 1024, 'H'), messageId: 's0-huge' }
  }
  return history
}

function jsonBytes(entries) {
  return entries.reduce((n, e) => n + JSON.stringify(e).length, 0)
}

/**
 * A socket whose send buffer fills on `send` and empties only on `drain`. Each
 * frame records the simulated time it was WRITTEN (`at`) and the time its last
 * byte left the buffer (`deliveredAt`): what the phone sees, on a FIFO link.
 *
 * `wholeWrites`: report `bufferedAmount` the way the real `ws` socket does. It
 * counts Node's writable queue, which releases a write only once ALL of it has
 * gone, so the value stays flat while a frame is on the link and then drops by
 * the whole frame. Without it the value falls smoothly, byte by byte.
 */
function makeSlowSocket({ wholeWrites = false } = {}) {
  const frames = []
  let drained = 0
  let pending = 0
  let nextUndelivered = 0
  const reported = () => (wholeWrites
    ? ws.totalBytes - (nextUndelivered > 0 ? frames[nextUndelivered - 1].endOffset : 0)
    : pending)
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    totalBytes: 0,
    peakBuffered: 0,
    closes: [],
    writesAfterClose: 0,
    frames,
    send(data) {
      if (ws.readyState !== 1) ws.writesAfterClose++
      pending += data.length
      ws.totalBytes += data.length
      ws.bufferedAmount = reported()
      if (ws.bufferedAmount > ws.peakBuffered) ws.peakBuffered = ws.bufferedAmount
      frames.push({ msg: JSON.parse(data), bufferedAfter: ws.bufferedAmount, bytes: data.length, at: Date.now(), endOffset: ws.totalBytes, deliveredAt: null })
    },
    close(code, reason) {
      ws.closes.push({ code, reason })
      ws.readyState = 3
    },
    drain(bytes) {
      const n = Math.min(pending, bytes)
      pending -= n
      drained += n
      while (nextUndelivered < frames.length && frames[nextUndelivered].endOffset <= drained) {
        frames[nextUndelivered++].deliveredAt = Date.now() + STEP_MS
      }
      ws.bufferedAmount = reported()
    },
  }
  return ws
}

function buildDaemon() {
  const ids = Array.from({ length: SESSIONS }, (_, i) => `sess-${String(i).padStart(2, '0')}`)
  const histories = new Map(ids.map((id, i) => [id, buildHistory(i)]))
  const { manager } = createMockSessionManager(ids.map((id) => ({ id, name: id, cwd: '/tmp/fixture', provider: 'claude-sdk' })))
  for (const id of ids) {
    manager.getSession(id).session.getOutgoingQueueSnapshot = () => ({ queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] })
  }
  manager.getHistory = (id) => histories.get(id) || []
  manager.isHistoryTruncated = () => true
  manager.getLatestHistorySeq = (id) => {
    const h = histories.get(id) || []
    return h.length ? h[h.length - 1]._seq : 0
  }
  manager.getOldestHistorySeq = (id) => {
    const h = histories.get(id) || []
    return h.length ? h[0]._seq : null
  }
  return { ids, histories, manager }
}

function makeHarness({ reducedStrikes = 0, cursors, wholeWrites = false } = {}) {
  const daemon = buildDaemon()
  const ws = makeSlowSocket({ wholeWrites })
  const clients = new Map()
  const warns = []
  const send = createClientSender({ warn: (m) => warns.push(m), error: () => {}, debug: () => {} })
  const client = {
    id: 'phone-1',
    authenticated: true,
    isPrimaryToken: false,
    // A paired phone: a credential the eviction backoff can key on (R11).
    pairingCredential: 'pairing-token-phone',
    activeSessionId: null,
    subscribedSessionIds: new Set(),
    encryptionPending: false,
    postAuthQueue: null,
    _flushing: false,
    _flushOverflow: null,
    _seq: 0,
    deviceInfo: { deviceId: 'device-phone', deviceName: 'Phone', deviceType: 'phone', platform: 'android' },
    clientCapabilities: new Set(),
    ...(cursors ? { historyCursors: cursors } : {}),
  }
  clients.set(ws, client)
  const historyCtx = {
    clients,
    sessionManager: daemon.manager,
    cliSession: null,
    defaultSessionId: daemon.ids[0],
    serverMode: 'multi',
    serverVersion: '0.2.0',
    latestVersion: '0.2.0',
    gitInfo: { commit: 'abc1234' },
    encryptionEnabled: false,
    localhostBypass: false,
    keyExchangeTimeoutMs: 5000,
    protocolVersion: 3,
    minProtocolVersion: 1,
    webTaskManager: { getFeatureStatus: () => ({ available: false, remote: false, teleport: false }) },
    send: (w, m) => send(w, clients.get(w), m),
    broadcast: () => {},
    getConnectedClientList: () => [],
    permissions: { resendPendingPermissions: () => {} },
    setActiveSession: (c, sid) => { c.activeSessionId = sid },
    evictionBackoff: { strikes: (key) => (key !== null && key === evictionBackoffKey(client) ? reducedStrikes : 0) },
  }
  const handlerCtx = {
    sessions: { sessionManager: daemon.manager },
    transport: {
      send: historyCtx.send,
      subscribeClient: (c, sid) => c.subscribedSessionIds.add(sid),
      setActiveSession: (c, sid) => { c.activeSessionId = sid; c.subscribedSessionIds.add(sid) },
      sendSessionInfo: (w, sid) => sendSessionInfo(historyCtx, w, sid),
      replayHistory: (w, sid, opts) => replayHistory(historyCtx, w, sid, opts),
      broadcast: () => {},
    },
    services: { config: {} },
  }
  return { ...daemon, ws, client, warns, historyCtx, handlerCtx }
}

const endsFor = (ws) => new Set(ws.frames.filter((f) => f.msg.type === 'history_replay_end').map((f) => f.msg.sessionId))

let clock

/** Advance simulated time in 20 ms steps, draining the socket, until `done()`. */
function runUntil(ws, done, maxSteps = 200_000) {
  let steps = 0
  clock.flush()
  while (!done() && steps < maxSteps && ws.readyState === 1) {
    ws.drain(DRAIN_BYTES_PER_STEP)
    clock.advance(STEP_MS)
    steps++
  }
  return steps
}

function connectAndSubscribe(h, { includeActive = false } = {}) {
  sendPostAuthInfo(h.historyCtx, h.ws)
  // The mobile app subscribes to every session it is not showing on `session_list`
  // (the dashboard sends no subscribe_sessions). On a cold connect its first
  // `session_list` arrives before `session_switched`, so that list names the
  // active session too (`includeActive`).
  const ids = includeActive ? h.ids : h.ids.filter((id) => id !== h.client.activeSessionId)
  sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: ids }, h.handlerCtx)
}

describe('#9924 — connect bootstrap: 12 sessions x 1,000 entries over a 1 Mbit/s link', () => {
  beforeEach(() => {
    clock = installVirtualClock()
  })
  afterEach(() => {
    clock.uninstall()
  })

  it('stays under the stated byte budget, never crosses the eviction limit, and replays every session', (t) => {
    const h = makeHarness()
    const everyFull = h.ids.reduce((n, id) => n + jsonBytes(h.histories.get(id)), 0)
    connectAndSubscribe(h)
    const steps = runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)

    const activeBytes = jsonBytes(h.histories.get(h.ids[0]))
    const budget = activeBytes + (SESSIONS - 1) * PER_BACKGROUND_SESSION_BUDGET + BOOTSTRAP_OVERHEAD_BUDGET
    const written = steps * STEP_MS
    // When the phone has it all: the replay pacing (replay-pacing.js) changes how
    // much is queued when the last frame is written, not when the link finishes.
    const deliveredSteps = runUntil(h.ws, () => h.ws.bufferedAmount === 0)
    t.diagnostic(`bootstrap bytes=${h.ws.totalBytes} budget=${budget} (active session history ${activeBytes}; every session in full would be ${everyFull}) peakBuffered=${h.ws.peakBuffered} simulatedMs written=${written} delivered=${written + deliveredSteps * STEP_MS}`)

    assert.deepEqual(h.ws.closes, [], `the client was closed: ${JSON.stringify(h.ws.closes)}; ${h.warns.filter((w) => /evicting/.test(w)).join(' | ')}`)
    assert.equal(endsFor(h.ws).size, SESSIONS, 'every session ends its replay')
    assert.ok(h.ws.peakBuffered <= EVICT_LIMIT, `peak bufferedAmount ${h.ws.peakBuffered} crossed the ${EVICT_LIMIT} eviction limit`)
    assert.ok(h.ws.totalBytes <= budget, `bootstrap wrote ${h.ws.totalBytes} bytes, over the ${budget} budget`)
    assert.ok(h.ws.totalBytes < everyFull / 4, `bootstrap wrote ${h.ws.totalBytes} bytes; every session in full is ${everyFull}`)
  })

  it('replays the active session in full and each background session as a bounded full-rebuild tail', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)

    for (const id of h.ids) {
      const start = h.ws.frames.find((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === id)
      assert.ok(start, `no replay start for ${id}`)
      const entries = h.ws.frames.filter((f) => f.msg.sessionId === id && typeof f.msg.historySeq === 'number')
      const seqs = entries.map((f) => f.msg.historySeq)
      const latest = h.histories.get(id).at(-1)._seq
      if (id === h.ids[0]) {
        assert.equal(entries.length, ENTRIES_PER_SESSION, 'the active session is replayed in full')
        continue
      }
      assert.equal(start.msg.fullHistory, true, `${id}: a background tail is a full rebuild, so the client replaces its stale state`)
      assert.equal(start.msg.truncated, true, `${id}: a tail says older entries were left out`)
      assert.ok(entries.length >= 1 && entries.length <= BOUNDED_REPLAY_LIMITS.background.entries, `${id}: ${entries.length} entries replayed`)
      // R5: a tail's seqs are raised into the tail range, so the cursor the client
      // keeps afterwards always gets a full replay from the server.
      assert.equal(seqs.at(-1), latest + TAIL_HISTORY_SEQ_BASE, `${id}: the tail ends at the newest entry`)
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), `${id}: in order`)
      const end = h.ws.frames.find((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === id)
      assert.equal(end.msg.latestSeq, latest + TAIL_HISTORY_SEQ_BASE, `${id}: the end frame's cursor is in the tail range`)
    }
  })

  it('replays the active session before any background session, one replay at a time', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)

    // Entries of one replay never interleave with another's: the lane runs one at a time.
    const entrySessions = h.ws.frames.filter((f) => typeof f.msg.historySeq === 'number').map((f) => f.msg.sessionId)
    const runs = entrySessions.filter((sid, i) => i === 0 || entrySessions[i - 1] !== sid)
    assert.deepEqual(runs, h.ids, `replay entries interleaved across sessions: ${runs.join(',')}`)
  })

  it('opening a background session afterwards replays its full history', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)
    const target = h.ids[5]
    const before = h.ws.frames.length
    sessionHandlers.switch_session(h.ws, h.client, { type: 'switch_session', sessionId: target }, h.handlerCtx)
    runUntil(h.ws, () => replayLaneDepth(h.ws) === 0 && h.ws.frames.slice(before).some((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === target))
    const after = h.ws.frames.slice(before)
    const start = after.find((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === target)
    assert.equal(start.msg.fullHistory, true)
    const seqs = after.filter((f) => f.msg.sessionId === target && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
    // R7: it was tailed on this socket, so its full replay is in the tail band too.
    assert.deepEqual(seqs, h.histories.get(target).map((e) => e._seq + TAIL_HISTORY_SEQ_BASE), 'the opened session gets every retained entry, once, in order')
    assert.deepEqual(h.ws.closes, [])
  })

  it('a session opened mid-bootstrap is replayed ahead of the rest of the session it left', (t) => {
    const h = makeHarness()
    connectAndSubscribe(h)
    // Still inside the active session's full replay: every background tail is queued.
    runUntil(h.ws, () => h.ws.frames.filter((f) => f.msg.sessionId === h.ids[0] && typeof f.msg.historySeq === 'number').length >= 100)
    assert.ok(replayLaneDepth(h.ws) > 1, 'background replays are queued behind the active one')
    const target = h.ids[9]
    const switchedAt = clock.now()
    const before = h.ws.frames.length
    sessionHandlers.switch_session(h.ws, h.client, { type: 'switch_session', sessionId: target }, h.handlerCtx)
    runUntil(h.ws, () => replayLaneDepth(h.ws) === 0)
    // Let every written byte reach the phone, so delivery times are known.
    for (let i = 0; i < 2000 && h.ws.bufferedAmount > 0; i++) { h.ws.drain(DRAIN_BYTES_PER_STEP); clock.advance(STEP_MS) }

    const after = h.ws.frames.slice(before)
    const targetEntries = after.filter((f) => f.msg.sessionId === target && typeof f.msg.historySeq === 'number')
    const switchEnd = after.filter((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === target).at(-1)
    const activeEnd = h.ws.frames.find((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === h.ids[0])
    const firstWrittenMs = targetEntries[0].at - switchedAt
    const firstDeliveredMs = targetEntries[0].deliveredAt - switchedAt
    const endWrittenMs = switchEnd.at - switchedAt
    const endDeliveredMs = switchEnd.deliveredAt - switchedAt
    const activeLeft = h.histories.get(h.ids[0]).length - h.ws.frames.slice(0, before).filter((f) => f.msg.sessionId === h.ids[0] && typeof f.msg.historySeq === 'number').length
    t.diagnostic(`switch mid-bootstrap: first entry written +${firstWrittenMs} ms, delivered +${firstDeliveredMs} ms; end written +${endWrittenMs} ms, delivered +${endDeliveredMs} ms; target ${targetEntries.length} entries; the active session had ${activeLeft} entries left and ended at +${activeEnd.at - switchedAt} ms`)

    // The opened session does not wait for the rest of the one it left: it is
    // written at the active replay's next chunk boundary, and ends before that
    // replay resumes.
    assert.ok(firstWrittenMs <= 1000, `first entry of the opened session written ${firstWrittenMs} ms after the switch`)
    // Delivery also waits for what was already in the buffer: at most the paced
    // 64 KB ceiling plus one entry (replay-pacing.js), about 0.5 s at 1 Mbit/s. It
    // was the fixed 256-512 KB window, about 2.5 s at 1 Mbit/s, before the pacing.
    assert.ok(firstDeliveredMs <= 1000, `first entry of the opened session delivered ${firstDeliveredMs} ms after the switch`)
    assert.ok(switchEnd.at < activeEnd.at, 'the opened session ends before the session it left resumes')
    const entrySessions = h.ws.frames.filter((f) => typeof f.msg.historySeq === 'number').map((f) => f.msg.sessionId)
    const runs = entrySessions.filter((sid, i) => i === 0 || entrySessions[i - 1] !== sid)
    // Active (part), then the opened session (its queued tail promoted ahead of its
    // full replay, so the two run in the order their start frames were sent), then
    // the rest of the active session, then the other background tails.
    assert.deepEqual(runs.slice(0, 3), [h.ids[0], target, h.ids[0]], `order: ${runs.join(',')}`)
    const targetStarts = h.ws.frames.filter((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === target).map((f) => f.msg.fullHistory)
    const targetEnds = h.ws.frames.filter((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === target)
    assert.equal(targetStarts.length, 2, 'tail start, then the switch replay start')
    assert.equal(targetEnds.length, 2, 'each start is ended')
    // The active session's replay was parked, not restarted or cut: every entry once, in order.
    const activeSeqs = h.ws.frames.filter((f) => f.msg.sessionId === h.ids[0] && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
    assert.deepEqual(activeSeqs, h.histories.get(h.ids[0]).map((e) => e._seq))
    assert.equal(h.ws.frames.filter((f) => f.msg.type === 'history_replay_end' && f.msg.sessionId === h.ids[0]).length, 1)
    assert.deepEqual(h.ws.closes, [])
  })

  it('a session list naming the active session never replaces its full history with a tail', () => {
    // After the active replay has ended, and while it is still running.
    for (const settleFirst of [true, false]) {
      const h = makeHarness()
      sendPostAuthInfo(h.historyCtx, h.ws)
      if (settleFirst) runUntil(h.ws, () => endsFor(h.ws).has(h.ids[0]) && replayLaneDepth(h.ws) === 0)
      else assert.ok(replayLaneDepth(h.ws) >= 1, 'the active replay is still running')
      sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: h.ids }, h.handlerCtx)
      runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)
      const active = h.ids[0]
      const starts = h.ws.frames.filter((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === active)
      assert.equal(starts.length, 1, `settleFirst=${settleFirst}: the active session is replayed once, on connect`)
      assert.equal(starts[0].msg.fullHistory, true)
      const seqs = h.ws.frames.filter((f) => f.msg.sessionId === active && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
      assert.deepEqual(seqs, h.histories.get(active).map((e) => e._seq), `settleFirst=${settleFirst}: every entry once`)
      assert.ok(h.client.subscribedSessionIds.has(active), 'still subscribed')
      assert.deepEqual(h.ws.closes, [])
    }
  })

  it('a session opened earlier on this connection and subscribed again later gets a full rebuild, never a tail', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)
    const opened = h.ids[3]
    sessionHandlers.switch_session(h.ws, h.client, { type: 'switch_session', sessionId: opened }, h.handlerCtx)
    sessionHandlers.switch_session(h.ws, h.client, { type: 'switch_session', sessionId: h.ids[0] }, h.handlerCtx)
    runUntil(h.ws, () => replayLaneDepth(h.ws) === 0)
    h.client.subscribedSessionIds.delete(opened) // unsubscribed meanwhile
    const before = h.ws.frames.length
    sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: [opened] }, h.handlerCtx)
    runUntil(h.ws, () => replayLaneDepth(h.ws) === 0)
    const after = h.ws.frames.slice(before)
    const start = after.find((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === opened)
    assert.equal(start.msg.fullHistory, true)
    const seqs = after.filter((f) => f.msg.sessionId === opened && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
    // R7: tailed on this socket at connect, so in the tail band.
    assert.deepEqual(seqs, h.histories.get(opened).map((e) => e._seq + TAIL_HISTORY_SEQ_BASE), 'the whole retained history, not the newest entries')
  })

  it('live frames reach the socket while replays are queued', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => h.ws.frames.filter((f) => typeof f.msg.historySeq === 'number').length >= 50)
    assert.ok(replayLaneDepth(h.ws) > 1)
    const sentBefore = h.ws.frames.length
    h.historyCtx.send(h.ws, { type: 'stream_delta', sessionId: h.ids[3], messageId: 'live-1', delta: 'hi' })
    assert.equal(h.ws.frames.length, sentBefore + 1, 'a live frame is written at once, not queued behind the replays')
    assert.equal(h.ws.frames.at(-1).msg.type, 'stream_delta')
  })

  it('a socket that closes mid-bootstrap is written nothing more and its queued replays are dropped', () => {
    const h = makeHarness()
    connectAndSubscribe(h)
    runUntil(h.ws, () => h.ws.frames.filter((f) => typeof f.msg.historySeq === 'number').length >= 50)
    assert.ok(replayLaneDepth(h.ws) > 1)
    h.ws.readyState = 3
    for (let i = 0; i < 500; i++) {
      h.ws.drain(DRAIN_BYTES_PER_STEP)
      clock.advance(STEP_MS)
    }
    assert.equal(h.ws.writesAfterClose, 0, 'nothing written after close')
    assert.equal(replayLaneDepth(h.ws), 0, 'no replay is left queued against a closed socket')
  })

  it('a device recently evicted for backpressure gets a reduced bootstrap', (t) => {
    const full = makeHarness()
    connectAndSubscribe(full)
    runUntil(full.ws, () => endsFor(full.ws).size === SESSIONS && replayLaneDepth(full.ws) === 0)

    const reduced = makeHarness({ reducedStrikes: 1 })
    connectAndSubscribe(reduced)
    runUntil(reduced.ws, () => endsFor(reduced.ws).size === SESSIONS && replayLaneDepth(reduced.ws) === 0)
    t.diagnostic(`reduced bootstrap bytes=${reduced.ws.totalBytes} (normal ${full.ws.totalBytes})`)

    assert.equal(reduced.client._reducedBootstrap, true)
    assert.equal(full.client._reducedBootstrap, undefined)
    // The active session is NOT cut: the person is looking at it.
    const activeSeqs = reduced.ws.frames.filter((f) => f.msg.sessionId === reduced.ids[0] && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
    assert.deepEqual(activeSeqs, reduced.histories.get(reduced.ids[0]).map((e) => e._seq), 'the active session is replayed in full')
    // Background tails are smaller.
    const bgBytes = (h) => h.ws.frames.filter((f) => f.msg.sessionId !== h.ids[0] && typeof f.msg.historySeq === 'number').reduce((n, f) => n + f.bytes, 0)
    for (const id of reduced.ids.slice(1)) {
      const n = reduced.ws.frames.filter((f) => f.msg.sessionId === id && typeof f.msg.historySeq === 'number').length
      assert.ok(n >= 1 && n <= BOUNDED_REPLAY_LIMITS.reducedBackground.entries, `${id}: ${n} entries in a reduced tail`)
    }
    assert.ok(bgBytes(reduced) < bgBytes(full) / 2, `reduced background bytes ${bgBytes(reduced)} vs normal ${bgBytes(full)}`)
    assert.ok(reduced.ws.totalBytes < full.ws.totalBytes, `reduced ${reduced.ws.totalBytes} vs normal ${full.ws.totalBytes}`)
    assert.deepEqual(reduced.ws.closes, [])
  })

  it('honours the client\'s cursor for a background session on its first replay this connection', () => {
    // A client that reconnects holding cursors 3 entries behind each session.
    const daemon = buildDaemon()
    const cursors = Object.fromEntries(daemon.ids.map((id) => [id, daemon.histories.get(id).at(-4)._seq]))
    const h = makeHarness({ cursors })
    connectAndSubscribe(h)
    runUntil(h.ws, () => endsFor(h.ws).size === SESSIONS && replayLaneDepth(h.ws) === 0)
    for (const id of h.ids) {
      const start = h.ws.frames.find((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === id)
      assert.equal(start.msg.fullHistory, false, `${id}: a delta replay`)
      const seqs = h.ws.frames.filter((f) => f.msg.sessionId === id && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
      assert.deepEqual(seqs, h.histories.get(id).slice(-3).map((e) => e._seq), `${id}: exactly the entries after the cursor`)
    }
    // A later re-subscribe on the same connection must not reuse the auth-time cursor:
    // the client has received live frames since, which the cursor does not cover.
    const sid = h.ids[4]
    h.client.subscribedSessionIds.delete(sid)
    const before = h.ws.frames.length
    sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: [sid] }, h.handlerCtx)
    runUntil(h.ws, () => replayLaneDepth(h.ws) === 0)
    const again = h.ws.frames.slice(before).find((f) => f.msg.type === 'history_replay_start' && f.msg.sessionId === sid)
    assert.equal(again.msg.fullHistory, true, 'a second replay of the session on this connection is a full rebuild')
    // Not a tail: the cursor delta made the client's copy whole, and a tail would replace it.
    const againSeqs = h.ws.frames.slice(before).filter((f) => f.msg.sessionId === sid && typeof f.msg.historySeq === 'number').map((f) => f.msg.historySeq)
    assert.deepEqual(againSeqs, h.histories.get(sid).map((e) => e._seq))
  })
})

describe('#9924 — planBoundedReplay', () => {
  const seqManager = (history) => ({
    getLatestHistorySeq: () => history.at(-1)._seq,
    getOldestHistorySeq: () => history[0]._seq,
  })
  const tiny = (n) => Array.from({ length: n }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: 'ok', _seq: i + 1 }))
  const limits = { entries: 20, bytes: 32 * 1024 }

  it('caps a tail of small entries at the entry limit', () => {
    const h = tiny(100)
    const plan = planBoundedReplay(seqManager(h), h, 's', undefined, 100, limits)
    assert.deepEqual(plan, { fullHistory: true, startOffset: 80, tail: true })
  })

  it('caps a tail of large entries at the byte limit, but always sends the newest entry', () => {
    const h = tiny(50).map((e) => ({ ...e, result: 'r'.repeat(9 * 1024) }))
    const plan = planBoundedReplay(seqManager(h), h, 's', undefined, 50, limits)
    assert.ok(plan.tail && plan.fullHistory)
    assert.ok(50 - plan.startOffset >= 1 && 50 - plan.startOffset <= 3, `kept ${50 - plan.startOffset} entries of ~12 KB wire each under 32 KB`)
    const huge = [{ type: 'message', messageType: 'response', content: 'x'.repeat(200 * 1024), _seq: 1 }, { type: 'message', messageType: 'response', content: 'y'.repeat(200 * 1024), _seq: 2 }]
    assert.deepEqual(planBoundedReplay(seqManager(huge), huge, 's', undefined, 2, limits), { fullHistory: true, startOffset: 1, tail: true })
  })

  it('starts the tail at the first user turn inside it', () => {
    const h = tiny(100)
    h[85] = { type: 'message', messageType: 'user_input', content: 'next question', _seq: 86 }
    h[92] = { type: 'message', messageType: 'user_input', content: 'and another', _seq: 93 }
    assert.equal(planBoundedReplay(seqManager(h), h, 's', undefined, 100, limits).startOffset, 85)
  })

  it('a history that fits is an ordinary full replay', () => {
    const h = tiny(12)
    assert.deepEqual(planBoundedReplay(seqManager(h), h, 's', undefined, 12, limits), { fullHistory: true, startOffset: 0, tail: false })
  })

  it('a cursor delta that fits is used; one that does not becomes a tail', () => {
    const h = tiny(100)
    assert.deepEqual(planBoundedReplay(seqManager(h), h, 's', 95, 100, limits), { fullHistory: false, startOffset: 95, tail: false })
    assert.deepEqual(planBoundedReplay(seqManager(h), h, 's', 100, 100, limits), { fullHistory: false, startOffset: 100, tail: false }, 'already current: an empty delta')
    assert.deepEqual(planBoundedReplay(seqManager(h), h, 's', 50, 100, limits), { fullHistory: true, startOffset: 80, tail: true })
  })
})

/**
 * #9924 acceptance: "connect a client through a throttled link (1 Mbit/s with
 * 500 ms RTT) to a fixture daemon with 12 large sessions. It stays connected and
 * its first `switch_session` is answered within 2 s."
 *
 * The same daemon and 1 Mbit/s socket as above, plus a 250 ms one-way delay each
 * way. The phone sees a frame 250 ms after its last byte leaves the server's send
 * buffer, and a frame it sends reaches the server 250 ms after it was sent. The
 * app subscribes to the background sessions when its first `session_list`
 * arrives, as it does today.
 *
 * Anything the server writes for the switch (`session_switched`, the replay of
 * the opened session) is a live write queued BEHIND whatever the paced replay
 * loop already put on the socket, so the answer time is bounded by how many
 * bytes the replay keeps queued, in time on this link: at 1 Mbit/s the fixed
 * 256-512 KB replay window is 2-4 s on its own.
 */
describe('#9924 — throttled link (1 Mbit/s, 500 ms RTT): the first switch_session is answered within 2 s', () => {
  const ONE_WAY_MS = 250
  const SWITCH_ANSWER_BUDGET_MS = 2000
  // 1 Mbit/s = 125 bytes per ms.
  const LINK_BYTES_PER_MS = DRAIN_BYTES_PER_STEP / STEP_MS
  // A single frame that alone takes longer than the budget less the round trip
  // to cross the link (about 187 KB here): no pacing can answer a tap behind it
  // in time, only splitting the frame could. The fixture's active session holds
  // one (its 300 KB reply).
  const LONE_FRAME_LIMIT = (SWITCH_ANSWER_BUDGET_MS - 2 * ONE_WAY_MS) * LINK_BYTES_PER_MS

  beforeEach(() => {
    clock = installVirtualClock()
  })
  afterEach(() => {
    clock.uninstall()
  })

  const stepTo = (ws, t) => {
    clock.flush()
    while (clock.now() < t && ws.readyState === 1) {
      ws.drain(DRAIN_BYTES_PER_STEP)
      clock.advance(STEP_MS)
    }
  }

  /**
   * Connect, let the app subscribe on its first session list, and tap a background
   * session `tapAfterListMs` after that list is on screen. Returns phone-side
   * timings for the answer.
   */
  function connectAndTap(tapAfterListMs, { wholeWrites = false } = {}) {
    const h = makeHarness({ wholeWrites })
    sendPostAuthInfo(h.historyCtx, h.ws)
    runUntil(h.ws, () => h.ws.frames.some((f) => f.msg.type === 'session_list' && f.deliveredAt !== null))
    const listSeenAt = h.ws.frames.find((f) => f.msg.type === 'session_list').deliveredAt + ONE_WAY_MS
    stepTo(h.ws, listSeenAt + ONE_WAY_MS)
    sessionHandlers.subscribe_sessions(h.ws, h.client, { type: 'subscribe_sessions', sessionIds: h.ids.filter((id) => id !== h.client.activeSessionId) }, h.handlerCtx)
    const tappedAt = listSeenAt + tapAfterListMs
    stepTo(h.ws, tappedAt + ONE_WAY_MS)
    const target = h.ids[7]
    const before = h.ws.frames.length
    const queuedAtArrival = h.ws.frames.filter((f) => f.deliveredAt === null)
    const behindLoneFrame = queuedAtArrival.some((f) => f.bytes > LONE_FRAME_LIMIT)
    sessionHandlers.switch_session(h.ws, h.client, { type: 'switch_session', sessionId: target }, h.handlerCtx)
    const after = () => h.ws.frames.slice(before)
    const answer = () => after().find((f) => f.msg.type === 'session_switched' && f.msg.sessionId === target)
    const firstEntry = () => after().find((f) => f.msg.sessionId === target && typeof f.msg.historySeq === 'number')
    runUntil(h.ws, () => answer()?.deliveredAt != null && firstEntry()?.deliveredAt != null)
    return {
      h,
      target,
      before,
      answeredMs: answer().deliveredAt + ONE_WAY_MS - tappedAt,
      firstEntryMs: firstEntry().deliveredAt + ONE_WAY_MS - tappedAt,
      bufferedAtArrival: queuedAtArrival.reduce((n, f) => n + f.bytes, 0),
      behindLoneFrame,
    }
  }

  // Both ways a socket can report its buffer: byte by byte, and as the real `ws`
  // socket does (flat while a frame is on the link, then down by the whole frame),
  // which is what the pacing's drain measurement has to read correctly.
  for (const wholeWrites of [false, true]) {
    const model = wholeWrites ? 'whole-write buffer' : 'byte-wise buffer'
    it(`${model}: a tap as soon as the session list is on screen is answered within 2 s, and the phone is never evicted`, (t) => {
      const r = connectAndTap(0, { wholeWrites })
      t.diagnostic(`${model}: first tap: session_switched seen +${r.answeredMs} ms, first entry of the opened session +${r.firstEntryMs} ms, ${r.bufferedAtArrival} bytes queued when the tap arrived`)
      assert.deepEqual(r.h.ws.closes, [])
      assert.ok(r.answeredMs <= SWITCH_ANSWER_BUDGET_MS, `session_switched reached the phone ${r.answeredMs} ms after the tap`)
      assert.ok(r.firstEntryMs <= SWITCH_ANSWER_BUDGET_MS, `the opened session's first entry reached the phone ${r.firstEntryMs} ms after the tap`)
      // And the opened session still gets its whole history (its queued tail, if not
      // yet sent, runs first; the switch replay that follows it is the full one).
      runUntil(r.h.ws, () => replayLaneDepth(r.h.ws) === 0)
      const seqs = r.h.ws.frames.slice(r.before)
        .filter((f) => f.msg.sessionId === r.target && typeof f.msg.historySeq === 'number')
        .map((f) => (f.msg.historySeq >= TAIL_HISTORY_SEQ_BASE ? f.msg.historySeq - TAIL_HISTORY_SEQ_BASE : f.msg.historySeq))
      const full = r.h.histories.get(r.target).map((e) => e._seq)
      assert.deepEqual(seqs.slice(-full.length), full, 'the opened session is replayed in full, in order')
      assert.deepEqual(r.h.ws.closes, [])
    })

    it(`${model}: a tap at any point of the bootstrap is answered within 2 s unless it lands behind one frame too big for the link`, (t) => {
      const late = []
      let excused = 0
      let worst = 0
      const taps = []
      for (let at = 0; at <= 24_000; at += 600) taps.push(at)
      for (const at of taps) {
        const r = connectAndTap(at, { wholeWrites })
        assert.deepEqual(r.h.ws.closes, [], `tap at +${at} ms: the phone was closed`)
        assert.ok(r.h.ws.peakBuffered <= EVICT_LIMIT, `tap at +${at} ms: peak ${r.h.ws.peakBuffered}`)
        if (r.behindLoneFrame) { excused++; continue }
        worst = Math.max(worst, r.answeredMs)
        if (r.answeredMs > SWITCH_ANSWER_BUDGET_MS) late.push(`+${at} ms: answered +${r.answeredMs} ms (${r.bufferedAtArrival} bytes queued)`)
      }
      t.diagnostic(`${model}: ${taps.length} taps, worst answer +${worst} ms, ${excused} behind a lone frame over ${LONE_FRAME_LIMIT} bytes, ${late.length} late`)
      // The lone 300 KB reply is on the link for about 2.4 s: a few taps land behind it.
      assert.ok(excused <= taps.length / 8, `${excused} of ${taps.length} taps landed behind an oversized frame`)
      assert.deepEqual(late, [], 'taps answered later than the budget')
    })
  }
})
