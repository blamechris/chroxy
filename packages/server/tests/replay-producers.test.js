/**
 * #9924 (PR #9931 review, round 2) — every producer of a session replay plays by
 * the same rules on the socket's replay lane.
 *
 *  - R2: "Sync Full History" (`request_full_history`) and the transcript viewer
 *    pass their session key, so a later replay of the same session (a switch)
 *    cannot finish before them and have them resume sending older entries after
 *    it ended.
 *  - R4: a full rebuild sent by Sync Full History counts as the session's full
 *    history on this connection, so a later `subscribe_sessions` does not send a
 *    20-entry tail that replaces it.
 *  - R5: a bounded tail raises every seq it puts on the wire by
 *    TAIL_HISTORY_SEQ_BASE, and a cursor in that range always gets a FULL replay:
 *    an installed client that kept the tail's cursor is never sent a delta onto
 *    the tail.
 *  - R6: what is recorded while a replay waits or runs is sent before its end
 *    frame (selected by seq), and the end frame's `latestSeq` covers it.
 *  - R7: once a session is tailed on a socket (or presented with a tail-range
 *    cursor), every later replay of it there is shifted into the same band; and
 *    the agent-control client (CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY) is never
 *    sent a tail.
 *
 * Time is virtual; synthetic fixtures only.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { replayHistory, resolveReplayPlan, TAIL_HISTORY_SEQ_BASE, CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY } from '../src/ws-history.js'
import { PROTOCOL_CAPABILITY_FULL_SUBSCRIBE_REPLAY } from '../src/agent-control/client.js'
import { replayLaneDepth } from '../src/replay-lane.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'
import { installVirtualClock } from './virtual-clock.js'
import { tsImport } from 'tsx/esm/api'

const cursors = await tsImport('../../store-core/src/replay-reconcile.ts', import.meta.url)
const { handleHistoryReplayEnd } = await tsImport('../../store-core/src/handlers/conversation.ts', import.meta.url)

function entries(count, sid, from = 1) {
  return Array.from({ length: count }, (_, i) => {
    const seq = from + i
    return { type: 'message', messageType: seq % 4 === 1 ? 'user_input' : 'response', content: `${sid} ${seq} ${'x'.repeat(2000)}`, messageId: `${sid}-${seq}`, _seq: seq, timestamp: seq }
  })
}

function harness({ ids = ['A', 'B'], count = 100, cursors, slow = false } = {}) {
  const histories = new Map(ids.map((id) => [id, entries(count, id)]))
  const { manager } = createMockSessionManager(ids.map((id) => ({ id, name: id, cwd: '/tmp/fixture' })))
  for (const id of ids) manager.getSession(id).session.getOutgoingQueueSnapshot = () => ({ queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] })
  manager.getHistory = (id) => histories.get(id)
  manager.isHistoryTruncated = () => false
  manager.getLatestHistorySeq = (id) => histories.get(id).at(-1)?._seq ?? 0
  manager.getOldestHistorySeq = (id) => histories.get(id)[0]?._seq ?? null
  const frames = []
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(d) { if (slow) ws.bufferedAmount += d.length },
    close() { ws.readyState = 3 },
  }
  const client = { id: 'c1', authenticated: true, activeSessionId: ids[0], subscribedSessionIds: new Set(ids), clientCapabilities: new Set(), ...(cursors ? { historyCursors: cursors } : {}) }
  const clients = new Map([[ws, client]])
  const send = (w, m) => { frames.push(m); w.send(JSON.stringify(m)) }
  const hctx = { sessionManager: manager, clients, send, permissions: { resendPendingPermissions() {} } }
  const tctx = nsCtx({
    send,
    sessionManager: manager,
    reseedActiveAgents() {},
    resendPendingQuestions() {},
    resendPendingPermissions() {},
    sendOutgoingQueueSnapshot() {},
  })
  const record = (id, extra = {}) => {
    const h = histories.get(id)
    const seq = (h.at(-1)?._seq ?? 0) + 1
    const e = { type: 'message', messageType: 'response', content: `${id} live ${seq}`, messageId: `${id}-${seq}`, _seq: seq, timestamp: seq, ...extra }
    h.push(e)
    return e
  }
  return { ws, frames, client, hctx, tctx, manager, histories, record }
}

const startOf = (frames, sid, n = 0) => frames.filter((f) => f.type === 'history_replay_start' && f.sessionId === sid)[n]
const endOf = (frames, sid, n = 0) => frames.filter((f) => f.type === 'history_replay_end' && f.sessionId === sid)[n]
const seqsOf = (frames, sid) => frames.filter((f) => f.sessionId === sid && typeof f.historySeq === 'number').map((f) => f.historySeq)

// Run a replay to its end on the virtual clock (the socket here never congests).
function settle(h, clock) {
  for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
    h.ws.bufferedAmount = 0
    clock.advance(20)
  }
}

describe('#9924 — shared client cursors recover after a bounded tail', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock(); cursors.resetReplayReconcile({ clearCursors: true }) })
  afterEach(() => { clock.uninstall(); cursors.resetReplayReconcile({ clearCursors: true }) })

  function apply(frames) {
    for (const f of frames) {
      if (f.type === 'history_replay_start') cursors.reconcileReplayStart(f.sessionId, f.fullHistory, [], f.latestSeq)
      else if (f.type === 'history_replay_end') {
        const parsed = handleHistoryReplayEnd(f)
        cursors.reconcileReplayEnd(f.sessionId, [], parsed.cursorSeq, {}, parsed.resumeCursor)
      } else if (typeof f.historySeq === 'number') cursors.recordHistorySeq(f.sessionId, f.historySeq)
    }
  }

  it('tail, full switch replay, reconnect: only the missed entry is sent', () => {
    const h = harness()
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    assert.equal(endOf(h.frames, 'B').resumeCursor, undefined, 'a tail cannot certify complete history')
    apply(h.frames)
    assert.ok(cursors.getHistoryCursors().B >= TAIL_HISTORY_SEQ_BASE)

    h.frames.length = 0
    replayHistory(h.hctx, h.ws, 'B', { forceFull: true })
    settle(h, clock)
    assert.equal(endOf(h.frames, 'B').resumeCursor, 100)
    apply(h.frames)
    cursors.resetReplayReconcile()

    const reconnected = harness({ ids: ['B'], cursors: cursors.getHistoryCursors() })
    reconnected.record('B')
    replayHistory(reconnected.hctx, reconnected.ws, 'B', { connect: true })
    settle(reconnected, clock)
    assert.equal(startOf(reconnected.frames, 'B').fullHistory, false)
    assert.deepEqual(seqsOf(reconnected.frames, 'B'), [101])
    apply(reconnected.frames)
    assert.deepEqual(cursors.getHistoryCursors(), { B: 101 })
  })

  it('certifies a full retained ring even when older history was trimmed', () => {
    const h = harness({ ids: ['B'], cursors: { B: TAIL_HISTORY_SEQ_BASE + 100 } })
    h.manager.isHistoryTruncated = () => true
    replayHistory(h.hctx, h.ws, 'B', { connect: true })
    settle(h, clock)
    assert.equal(startOf(h.frames, 'B').truncated, true)
    assert.equal(endOf(h.frames, 'B').resumeCursor, 100)
    apply(h.frames)
    assert.deepEqual(cursors.getHistoryCursors(), { B: 100 })
  })
})

describe('#9924 R5 — a tail never leaves a cursor the server will delta from', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('a background tail raises every seq on the wire into the tail range', () => {
    const h = harness()
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    const start = startOf(h.frames, 'B')
    assert.equal(start.fullHistory, true)
    assert.equal(start.truncated, true, 'a tail')
    const seqs = seqsOf(h.frames, 'B')
    assert.ok(seqs.length > 0 && seqs.length <= 20)
    for (const s of seqs) assert.ok(s >= TAIL_HISTORY_SEQ_BASE, `tail seq ${s} is in the tail range`)
    assert.deepEqual(seqs.map((s) => s - TAIL_HISTORY_SEQ_BASE), Array.from({ length: seqs.length }, (_, i) => 100 - seqs.length + 1 + i), 'the real seqs, in order, shifted')
    assert.equal(endOf(h.frames, 'B').latestSeq, 100 + TAIL_HISTORY_SEQ_BASE)
  })

  it('a non-tail replay keeps real seqs', () => {
    const h = harness()
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    settle(h, clock)
    assert.deepEqual(seqsOf(h.frames, 'A'), Array.from({ length: 100 }, (_, i) => i + 1))
    assert.equal(endOf(h.frames, 'A').latestSeq, 100)
  })

  it('the next connect with that cursor and the session ACTIVE replays it in full, in the tail band (R7)', () => {
    // What the installed client presents after the tail: the end frame's latestSeq.
    const h = harness({ ids: ['B'], cursors: { B: 100 + TAIL_HISTORY_SEQ_BASE } })
    h.client.activeSessionId = 'B'
    replayHistory(h.hctx, h.ws, 'B', { connect: true })
    settle(h, clock)
    assert.equal(startOf(h.frames, 'B').fullHistory, true)
    assert.equal(startOf(h.frames, 'B').truncated, false, 'every entry, not a tail')
    assert.deepEqual(seqsOf(h.frames, 'B'), Array.from({ length: 100 }, (_, i) => i + 1 + TAIL_HISTORY_SEQ_BASE))
    assert.equal(endOf(h.frames, 'B').latestSeq, 100 + TAIL_HISTORY_SEQ_BASE)
  })

  it('a cursor a tail cut short left behind (its first entry) gets a full replay too', () => {
    const h = harness({ ids: ['B'], cursors: { B: 81 + TAIL_HISTORY_SEQ_BASE } })
    h.client.activeSessionId = 'B'
    replayHistory(h.hctx, h.ws, 'B', { connect: true })
    assert.equal(startOf(h.frames, 'B').fullHistory, true)
  })

  it('resolveReplayPlan: a tail-range cursor is a full replay whatever the newest seq says', () => {
    const manager = { getLatestHistorySeq: () => Number.MAX_SAFE_INTEGER, getOldestHistorySeq: () => 1 }
    const history = [{ _seq: 1 }]
    assert.deepEqual(resolveReplayPlan(manager, history, 's', TAIL_HISTORY_SEQ_BASE + 5, Number.MAX_SAFE_INTEGER), { fullHistory: true, startOffset: 0 })
    assert.deepEqual(resolveReplayPlan(manager, history, 's', 1, 1), { fullHistory: false, startOffset: 1 }, 'a real cursor is still honoured')
  })

  it('the tail-range cursor is an integer the auth schema accepts and a double holds exactly', () => {
    assert.ok(Number.isSafeInteger(TAIL_HISTORY_SEQ_BASE + 10_000_000))
    assert.equal(TAIL_HISTORY_SEQ_BASE + 1 - TAIL_HISTORY_SEQ_BASE, 1)
  })
})

describe('#9924 R7 — a session tailed on a socket keeps every later replay in the tail band', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const drain = (h) => {
    for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
  }
  const band = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i + TAIL_HISTORY_SEQ_BASE)

  it('a tail that catches up: catch-up entries and the end frame are shifted with it', () => {
    const h = harness({ ids: ['A', 'B'], count: 300, slow: true })
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    assert.equal(startOf(h.frames, 'B').truncated, true, 'B is tailed')
    assert.ok(replayLaneDepth(h.ws) === 2, 'B waits behind A')
    h.record('B')
    h.record('B')
    drain(h)
    const seqs = seqsOf(h.frames, 'B')
    assert.deepEqual(seqs.slice(-2), [301 + TAIL_HISTORY_SEQ_BASE, 302 + TAIL_HISTORY_SEQ_BASE], 'the catch-up entries, shifted')
    for (const s of seqs) assert.ok(s >= TAIL_HISTORY_SEQ_BASE, `seq ${s} is in the tail band`)
    assert.equal(endOf(h.frames, 'B').latestSeq, 302 + TAIL_HISTORY_SEQ_BASE)
  })

  it('tail, then an overlapping switch replay that catches up: the switch replay is shifted too', () => {
    const h = harness({ ids: ['A', 'B'], count: 100, slow: true })
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    // The person opens B while its tail is still queued: switch_session.
    h.client.activeSessionId = 'B'
    replayHistory(h.hctx, h.ws, 'B', { forceFull: true })
    h.record('B')
    drain(h)
    const second = startOf(h.frames, 'B', 1)
    assert.equal(second.fullHistory, true)
    assert.equal(second.truncated, false)
    assert.equal(second.latestSeq, 100 + TAIL_HISTORY_SEQ_BASE)
    const endAt = h.frames.indexOf(endOf(h.frames, 'B', 0))
    const switchSeqs = h.frames.slice(endAt + 1).filter((f) => f.sessionId === 'B' && typeof f.historySeq === 'number').map((f) => f.historySeq)
    assert.deepEqual(switchSeqs, band(1, 101), 'every entry and the catch-up entry, in the tail band')
    assert.equal(endOf(h.frames, 'B', 1).latestSeq, 101 + TAIL_HISTORY_SEQ_BASE)
  })

  it('a later replay that stops at an unsendable entry names it in the tail band', () => {
    const h = harness({ ids: ['A', 'B'], count: 100 })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    h.histories.get('B')[49].bad = 10n // JSON.stringify throws on a BigInt
    h.client.activeSessionId = 'B'
    replayHistory(h.hctx, h.ws, 'B', { forceFull: true })
    settle(h, clock)
    const end = endOf(h.frames, 'B', 1)
    assert.equal(end.incomplete, true)
    assert.equal(end.failedSeq, 50 + TAIL_HISTORY_SEQ_BASE)
  })

  it('Sync Full History of a tailed session is in the tail band too', async () => {
    const h = harness()
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    h.frames.length = 0
    // Read from the ring (a JSONL read carries no seqs at all).
    h.manager.getFullHistoryAsync = async () => ({ entries: h.histories.get('B'), source: 'ring', truncated: false })
    await conversationHandlers.request_full_history(h.ws, h.client, { type: 'request_full_history', sessionId: 'B' }, h.tctx)
    settle(h, clock)
    assert.equal(startOf(h.frames, 'B').latestSeq, 100 + TAIL_HISTORY_SEQ_BASE)
    assert.deepEqual(seqsOf(h.frames, 'B'), band(1, 100))
    assert.equal(endOf(h.frames, 'B').latestSeq, 100 + TAIL_HISTORY_SEQ_BASE)
  })

  it('a session never tailed on the socket keeps real seqs, beside one that was', () => {
    const h = harness({ ids: ['A', 'B'], count: 100 })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    h.client.activeSessionId = 'A'
    replayHistory(h.hctx, h.ws, 'A', { forceFull: true })
    settle(h, clock)
    assert.deepEqual(seqsOf(h.frames, 'A'), Array.from({ length: 100 }, (_, i) => i + 1))
    assert.equal(endOf(h.frames, 'A').latestSeq, 100)
  })
})

describe('#9924 R7 — the agent-control client is never sent a bounded tail', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('a client advertising the full-subscribe-replay capability gets every entry with real seqs', () => {
    const h = harness({ ids: ['A', 'B'], count: 200 })
    h.client.clientCapabilities = new Set([CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY])
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    const start = startOf(h.frames, 'B')
    assert.equal(start.fullHistory, true)
    assert.equal(start.truncated, false, 'not a tail')
    assert.deepEqual(seqsOf(h.frames, 'B'), Array.from({ length: 200 }, (_, i) => i + 1))
    assert.equal(endOf(h.frames, 'B').latestSeq, 200)
  })

  it('it is a full replay even with a cursor, as before #9924, and still a BACKGROUND job (behind a later foreground one)', () => {
    const h = harness({ ids: ['A', 'B', 'C'], count: 200, cursors: { B: 150 }, slow: true })
    h.client.clientCapabilities = new Set([CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY])
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    replayHistory(h.hctx, h.ws, 'C') // a foreground replay queued after B
    for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
    assert.equal(startOf(h.frames, 'B').fullHistory, true)
    assert.equal(startOf(h.frames, 'B').truncated, false)
    assert.deepEqual(seqsOf(h.frames, 'B'), Array.from({ length: 200 }, (_, i) => i + 1))
    const cEnd = h.frames.indexOf(endOf(h.frames, 'C'))
    const firstB = h.frames.findIndex((f) => f.sessionId === 'B' && typeof f.historySeq === 'number')
    assert.ok(cEnd !== -1 && cEnd < firstB, 'the later foreground replay ran before the background one')
  })

  it('the same client WITHOUT the capability still gets the tail', () => {
    const h = harness({ ids: ['A', 'B'], count: 200 })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    assert.equal(startOf(h.frames, 'B').truncated, true)
    assert.ok(seqsOf(h.frames, 'B').length <= 20)
  })

  it('the agent-control client advertises the capability the server checks', () => {
    assert.equal(PROTOCOL_CAPABILITY_FULL_SUBSCRIBE_REPLAY, CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY)
  })
})

describe('#9924 R4 — Sync Full History counts as the full history on this connection', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('a later subscribe_sessions replay of the session is a full rebuild, not a tail', async () => {
    const h = harness()
    await conversationHandlers.request_full_history(h.ws, h.client, { type: 'request_full_history', sessionId: 'B' }, h.tctx)
    assert.equal(endOf(h.frames, 'B') !== undefined, true)
    h.frames.length = 0
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    settle(h, clock)
    const start = startOf(h.frames, 'B')
    assert.equal(start.fullHistory, true)
    assert.equal(start.truncated, false, 'not a tail')
    assert.equal(seqsOf(h.frames, 'B').length, 100, 'every entry, not the newest 20')
  })
})

describe('#9924 R2 — Sync Full History keeps its place among the replays of its session', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('a switch replay of the same session waits for the full-history replay to end', async () => {
    const h = harness({ slow: true })
    // Full history read from the JSONL transcript: rows with no seq.
    const rows = Array.from({ length: 200 }, (_, i) => ({ type: i % 2 ? 'response' : 'user_input', content: `row ${i} ${'y'.repeat(4000)}`, timestamp: i }))
    h.manager.getFullHistoryAsync = async () => ({ entries: rows, source: 'jsonl', truncated: false })
    const pending = conversationHandlers.request_full_history(h.ws, h.client, { type: 'request_full_history', sessionId: 'A' }, h.tctx)
    await pending
    assert.ok(replayLaneDepth(h.ws) === 1, 'the full-history replay is parked on the slow link')
    // The user opens A again (switch_session): a preempting full replay of A.
    h.client.activeSessionId = 'A'
    replayHistory(h.hctx, h.ws, 'A', { forceFull: true })
    for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
    const aFrames = h.frames.filter((f) => f.sessionId === 'A')
    const firstEnd = aFrames.findIndex((f) => f.type === 'history_replay_end')
    const lastRow = aFrames.map((f) => f.type === 'message' && typeof f.historySeq !== 'number').lastIndexOf(true)
    const firstSwitchEntry = aFrames.findIndex((f) => typeof f.historySeq === 'number')
    assert.ok(lastRow < firstEnd, 'every full-history row went out before the first end frame')
    assert.ok(firstEnd < firstSwitchEntry, 'the switch replay wrote nothing before the full-history replay ended')
    assert.equal(aFrames.filter((f) => f.type === 'history_replay_end').length, 2)
  })
})

describe('#9924 R6 — what is recorded while a replay runs is sent before its end', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const drain = (h) => {
    for (let i = 0; i < 20_000 && replayLaneDepth(h.ws) > 0; i++) {
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
  }

  it('a tool result recorded mid-replay is replayed before the end frame, once, and the end frame covers it', () => {
    const h = harness({ ids: ['A'], count: 300, slow: true })
    h.histories.get('A').push({ type: 'tool_start', messageId: 'toolu_1', toolUseId: 'toolu_1', tool: 'Bash', input: { command: 'ls' }, _seq: 301, timestamp: 301 })
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    assert.equal(replayLaneDepth(h.ws), 1, 'still replaying')
    h.record('A', { type: 'tool_result', toolUseId: 'toolu_1', result: 'done', messageType: undefined, content: undefined, messageId: undefined })
    h.record('A')
    drain(h)
    const seqs = seqsOf(h.frames, 'A')
    assert.deepEqual(seqs, Array.from({ length: 303 }, (_, i) => i + 1), 'every entry once, the two recorded mid-replay last')
    const endAt = h.frames.findIndex((f) => f.type === 'history_replay_end')
    const resultAt = h.frames.findIndex((f) => f.type === 'tool_result' && f.historySeq === 302)
    assert.ok(resultAt !== -1 && resultAt < endAt, 'the result is inside the replay window')
    assert.equal(endOf(h.frames, 'A').latestSeq, 303)
  })

  it('a replay that waited in the lane catches up too, and an empty delta does', () => {
    const h = harness({ ids: ['A', 'B'], cursors: { B: 100 }, slow: true })
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    replayHistory(h.hctx, h.ws, 'B', { background: true })
    assert.equal(startOf(h.frames, 'B').fullHistory, false, 'an (empty) delta for B')
    h.record('B')
    h.record('B')
    drain(h)
    assert.deepEqual(seqsOf(h.frames, 'B'), [101, 102])
    assert.equal(endOf(h.frames, 'B').latestSeq, 102)
  })

  it('a busy session cannot keep a replay open for ever: the catch-up passes are bounded', () => {
    const h = harness({ ids: ['A'], count: 50, slow: true })
    replayHistory(h.hctx, h.ws, 'A', { connect: true })
    // Record a new entry on every step for a long time.
    for (let i = 0; i < 2000 && replayLaneDepth(h.ws) > 0; i++) {
      h.record('A', { content: 'z'.repeat(60_000) })
      h.ws.bufferedAmount = Math.max(0, h.ws.bufferedAmount - 50_000)
      clock.advance(20)
    }
    assert.equal(replayLaneDepth(h.ws), 0, 'the replay ended while entries kept arriving')
    const end = endOf(h.frames, 'A')
    const seqs = seqsOf(h.frames, 'A')
    assert.equal(end.latestSeq, seqs.at(-1), 'the end frame names the last seq it sent')
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1), 'no gap, no duplicate')
  })
})
