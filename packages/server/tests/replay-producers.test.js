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
 *
 * Time is virtual; synthetic fixtures only.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { replayHistory, resolveReplayPlan, TAIL_HISTORY_SEQ_BASE } from '../src/ws-history.js'
import { replayLaneDepth } from '../src/replay-lane.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'
import { installVirtualClock } from './virtual-clock.js'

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

  it('the next connect with that cursor and the session ACTIVE replays it in full', () => {
    // What the installed client presents after the tail: the end frame's latestSeq.
    const h = harness({ ids: ['B'], cursors: { B: 100 + TAIL_HISTORY_SEQ_BASE } })
    h.client.activeSessionId = 'B'
    replayHistory(h.hctx, h.ws, 'B', { connect: true })
    settle(h, clock)
    assert.equal(startOf(h.frames, 'B').fullHistory, true)
    assert.deepEqual(seqsOf(h.frames, 'B'), Array.from({ length: 100 }, (_, i) => i + 1))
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
