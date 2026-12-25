/**
 * #9924 — the server now replays a BACKGROUND session (one a client subscribed to
 * but is not showing) as a bounded tail: `history_replay_start` with
 * `fullHistory: true` and only the newest entries, then the usual end frame. When
 * the session is opened, `switch_session` replays it in full. Installed clients
 * know nothing of tails; they treat the tail as an ordinary full rebuild.
 *
 * These tests drive the frames the server sends through the REAL client replay
 * machinery (the shared `history_replay_*` parsers, `reconcileReplayStart` /
 * `reconcileReplayEnd`, the replay dedup cache, per-frame provenance and the
 * shared `handleMessage`) and pin that the session ends up holding exactly its
 * full history, once and in order, whichever way the tail and the full replay
 * meet: one after the other, overlapping (the tail still running when the switch
 * replay starts, the order the server's per-socket replay lane produces), and
 * across reconnects.
 *
 * #9924 R5: a tail's seqs are raised by the server's TAIL_HISTORY_SEQ_BASE
 * (ws-history.js), so the cursor an installed client keeps for a tailed session
 * is one the server always answers with a FULL replay. Without it the client
 * kept the tail's newest seq, and the next connect (the session made active
 * after another was destroyed, or a full replay of it cut short) honoured that
 * cursor with an empty delta: the 20-entry tail presented as the whole history.
 * `serverPlan` below is the server's cursor rule (`resolveReplayPlan`), pinned on
 * the server side by tests/replay-producers.test.js.
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  reconcileReplayStart,
  reconcileReplayEnd,
  replayDedupCache,
  resetReplayReconcile,
  beginReplayFrame,
  endReplayFrame,
  noteReplayMessagesUpdate,
  recordHistorySeq,
  isReplayInProgress,
  getHistoryCursor,
  getHistoryCursors,
} from './replay-reconcile'
import { handleHistoryReplayStart, handleHistoryReplayEnd } from './handlers/conversation'
import { handleMessage, handleToolStart, handleToolResult } from './handlers/stream'
import type { ChatMessage } from './types'

const SID = 'sess-bg'
// The server's TAIL_HISTORY_SEQ_BASE (packages/server/src/ws-history.js).
const TAIL_BASE = 2 ** 52

type Frame = Record<string, unknown>

/** The session's retained ring buffer, as the server stamps it on the wire. */
function historyEntries(count: number): Frame[] {
  const out: Frame[] = []
  for (let seq = 1; seq <= count; seq++) {
    const isUser = seq % 4 === 1
    out.push({
      type: 'message',
      messageType: isUser ? 'user_input' : 'response',
      content: `${isUser ? 'question' : 'answer'} ${seq}`,
      messageId: `${isUser ? 'u' : 'm'}-${seq}`,
      timestamp: 1_700_000_000_000 + seq,
      historySeq: seq,
      sessionId: SID,
    })
  }
  return out
}

function replay(entries: Frame[], { fullHistory, latestSeq }: { fullHistory: boolean; latestSeq: number }): { start: Frame; entries: Frame[]; end: Frame } {
  return {
    start: { type: 'history_replay_start', sessionId: SID, truncated: true, fullHistory, latestSeq },
    entries,
    end: { type: 'history_replay_end', sessionId: SID, latestSeq },
  }
}

/** A bounded tail as the server sends it now: the newest entries, every seq raised. */
function tailOf(history: Frame[], latest: number, count = 20) {
  const raised = history.slice(-count).map((e) => ({ ...e, historySeq: (e.historySeq as number) + TAIL_BASE }))
  return replay(raised, { fullHistory: true, latestSeq: latest + TAIL_BASE })
}

/**
 * The server's replay plan for a client cursor (ws-history.js `resolveReplayPlan`):
 * no cursor, a tail-range cursor, a cursor past the newest seq or one the ring has
 * trimmed past all mean a FULL replay; otherwise a delta of what is newer.
 */
function serverPlan(history: Frame[], cursor: number | undefined): { start: Frame; entries: Frame[]; end: Frame } {
  const latest = history.length ? (history[history.length - 1].historySeq as number) : 0
  const oldest = history.length ? (history[0].historySeq as number) : 0
  const full = typeof cursor !== 'number' || cursor <= 0 || cursor >= TAIL_BASE || cursor > latest || oldest > cursor + 1
  if (full) return replay(history, { fullHistory: true, latestSeq: latest })
  return replay(history.filter((e) => (e.historySeq as number) > cursor), { fullHistory: false, latestSeq: latest })
}

/** A minimal client: one session's messages, fed through the shared replay code. */
function makeClient(initial: ChatMessage[] = []) {
  let messages: ChatMessage[] = initial
  const apply = (frame: Frame) => {
    beginReplayFrame(frame)
    try {
      if (frame.type === 'history_replay_start') {
        const p = handleHistoryReplayStart(frame, SID)
        reconcileReplayStart(p.sessionId, p.fullHistory, messages, p.latestSeq)
      } else if (frame.type === 'history_replay_end') {
        const e = handleHistoryReplayEnd(frame)
        const { swappedMessages } = reconcileReplayEnd(SID, messages, e.cursorSeq)
        if (swappedMessages) messages = swappedMessages as ChatMessage[]
      } else if (frame.type === 'message') {
        const replaying = isReplayInProgress(SID)
        if (replaying) recordHistorySeq(SID, frame.historySeq)
        const cache = replayDedupCache(SID, messages) as ChatMessage[]
        const result = handleMessage(frame, SID, replaying, cache)
        if (result.shouldDispatch) {
          const before = messages
          const after = [...messages, result.chatMessage]
          noteReplayMessagesUpdate(SID, before, after)
          messages = after
        }
      } else if (frame.type === 'tool_start') {
        // As the clients do: a replayed tool_start advances the cursor and is
        // deduped against what the rebuild keeps.
        const replaying = isReplayInProgress(SID) && typeof frame.historySeq === 'number'
        if (replaying) recordHistorySeq(SID, frame.historySeq)
        const cache = replayDedupCache(SID, messages) as ChatMessage[]
        const result = handleToolStart(frame, SID, replaying, cache)
        if (result.shouldDispatch && result.chatMessage) {
          const before = messages
          const after = [...messages, result.chatMessage]
          noteReplayMessagesUpdate(SID, before, after)
          messages = after
        }
      } else if (frame.type === 'tool_result') {
        const result = handleToolResult(frame, SID)
        if (result) messages = result.applyTo(messages)
      }
    } finally {
      endReplayFrame()
    }
  }
  return {
    apply,
    applyAll: (frames: Frame[]) => frames.forEach(apply),
    get messages() { return messages },
  }
}

const flat = (r: { start: Frame; entries: Frame[]; end: Frame }): Frame[] => [r.start, ...r.entries, r.end]
const ids = (messages: ChatMessage[]) => messages.map((m) => m.id)

describe('#9924 — a background tail followed by the full replay on switch', () => {
  afterEach(() => resetReplayReconcile({ clearCursors: true }))

  const HISTORY = historyEntries(60)
  const LATEST = 60
  const FULL_IDS = HISTORY.map((e) => e.messageId)
  const tail = () => tailOf(HISTORY, LATEST)
  const full = () => replay(HISTORY, { fullHistory: true, latestSeq: LATEST })

  it('the tail replaces stale state with the newest entries and leaves a tail-range cursor', () => {
    const stale: ChatMessage[] = [{ id: 'old-cached', type: 'response', content: 'stale', timestamp: 1 }]
    const client = makeClient(stale)
    client.applyAll(flat(tail()))
    expect(ids(client.messages)).toEqual(FULL_IDS.slice(-20))
    expect(getHistoryCursor(SID)).toBe(LATEST + TAIL_BASE)
  })

  it('a tail cut off after its first entry already leaves a tail-range cursor', () => {
    const client = makeClient()
    // An earlier connection had replayed this session in full: a real cursor.
    recordHistorySeq(SID, 40)
    const t = tail()
    client.apply(t.start)
    client.applyAll(t.entries.slice(0, 1))
    expect(getHistoryCursor(SID)).toBe(41 + TAIL_BASE)
  })

  it('tail, then the switch replay: the full history exactly once, in order', () => {
    const client = makeClient()
    client.applyAll(flat(tail()))
    client.applyAll(flat(full()))
    expect(ids(client.messages)).toEqual(FULL_IDS)
  })

  it('overlapping: switch replay starts while the tail is still running (lane order)', () => {
    // The lane runs the tail's entries and end before the switch replay's, and the
    // switch replay's start frame is sent the moment the switch arrives.
    const t = tail()
    const f = full()
    const client = makeClient()
    client.apply(t.start)
    client.applyAll(t.entries.slice(0, 7))
    client.apply(f.start)
    client.applyAll(t.entries.slice(7))
    client.apply(t.end)
    client.applyAll(f.entries)
    client.apply(f.end)
    expect(ids(client.messages)).toEqual(FULL_IDS)
    expect(isReplayInProgress(SID)).toBe(false)
  })

  it('overlapping with both start frames before any entry (switch queued behind the tail)', () => {
    const t = tail()
    const f = full()
    const client = makeClient()
    client.apply(t.start)
    client.apply(f.start)
    client.applyAll(t.entries)
    client.apply(t.end)
    client.applyAll(f.entries)
    client.apply(f.end)
    expect(ids(client.messages)).toEqual(FULL_IDS)
  })

  it('a live message that arrived during the tail survives the switch replay once', () => {
    const t = tail()
    const f = full()
    const client = makeClient()
    client.apply(t.start)
    client.applyAll(t.entries.slice(0, 5))
    // A new reply streamed live (no historySeq) while the tail was running; the
    // history records it as entry 61 before the switch replay runs.
    const live: Frame = { type: 'message', messageType: 'response', content: 'live 61', messageId: 'm-61', timestamp: 1_700_000_000_061, sessionId: SID }
    client.apply(live)
    client.applyAll(t.entries.slice(5))
    client.apply(t.end)
    const recorded = { ...live, historySeq: 61 }
    client.applyAll(flat(replay([...HISTORY, recorded], { fullHistory: true, latestSeq: 61 })))
    expect(ids(client.messages)).toEqual([...FULL_IDS, 'm-61'])
  })

  it('tail, then a reconnect with the session ACTIVE: the server replays it in full, never a delta onto the tail', () => {
    // Connection 1: the session is a background one and gets a tail.
    const client = makeClient()
    client.applyAll(flat(tail()))
    // The active session is destroyed elsewhere; connection 2 (same app process)
    // falls back to this session as the connect-active one and plans from the
    // cursor the client presents. 3 entries were recorded meanwhile.
    resetReplayReconcile()
    const now = historyEntries(63)
    const plan = serverPlan(now, getHistoryCursors()[SID])
    expect(plan.start.fullHistory).toBe(true)
    client.applyAll(flat(plan))
    expect(ids(client.messages)).toEqual(now.map((e) => e.messageId))
  })

  it('tail, the user opens the session, the full replay is cut short, reconnect: the whole history', () => {
    const client = makeClient()
    client.applyAll(flat(tail()))
    const f = full()
    client.apply(f.start)
    client.applyAll(f.entries.slice(0, 25)) // evicted mid-replay
    resetReplayReconcile()
    const now = historyEntries(63)
    const plan = serverPlan(now, getHistoryCursors()[SID])
    expect(plan.start.fullHistory).toBe(true)
    client.applyAll(flat(plan))
    expect(ids(client.messages)).toEqual(now.map((e) => e.messageId))
  })

  it('tail, then a re-subscribe on a new socket: a tail again (fine), never a delta onto it', () => {
    const client = makeClient()
    client.applyAll(flat(tail()))
    resetReplayReconcile()
    // The server's background planning: the cursor is not honourable, so it sends
    // a fresh tail of the newest entries.
    const now = historyEntries(63)
    expect(serverPlan(now, getHistoryCursors()[SID]).start.fullHistory).toBe(true)
    client.applyAll(flat(tailOf(now, 63)))
    expect(ids(client.messages)).toEqual(now.map((e) => e.messageId).slice(-20))
    expect(getHistoryCursor(SID)).toBe(63 + TAIL_BASE)
  })

  it('NEGATIVE CONTROL: with real seqs on the tail, the reconnect is an empty delta and the tail passes for the whole history', () => {
    const client = makeClient()
    client.applyAll(flat(replay(HISTORY.slice(-20), { fullHistory: true, latestSeq: LATEST })))
    resetReplayReconcile()
    const plan = serverPlan(HISTORY, getHistoryCursors()[SID])
    expect(plan.start.fullHistory).toBe(false)
    client.applyAll(flat(plan))
    expect(ids(client.messages)).toEqual(FULL_IDS.slice(-20)) // 20 of 60, presented as complete
  })
})

describe('#9924 R7 — every later replay of a tailed session on that socket uses the tail band', () => {
  afterEach(() => resetReplayReconcile({ clearCursors: true }))

  // The server (ws-history.js `replayHistory`) raises EVERY seq of a session it
  // has tailed on this socket, not only the tail's. Here the switch replay
  // overlaps the tail and catches up an entry (seq 61) recorded while it ran.
  const HISTORY = historyEntries(60)
  const CAUGHT_UP = historyEntries(61)[60]
  const SERVER_ORDER = [...HISTORY, CAUGHT_UP].map((e) => e.messageId)
  const raise = (e: Frame): Frame => ({ ...e, historySeq: (e.historySeq as number) + TAIL_BASE })

  function overlapped({ band }: { band: boolean }) {
    const t = tailOf(HISTORY, 60)
    const offset = band ? TAIL_BASE : 0
    const fullEntries = [...HISTORY, CAUGHT_UP].map((e) => (band ? raise(e) : e))
    const f = {
      start: { type: 'history_replay_start', sessionId: SID, truncated: false, fullHistory: true, latestSeq: 60 + offset },
      entries: fullEntries,
      end: { type: 'history_replay_end', sessionId: SID, latestSeq: 61 + offset },
    }
    const client = makeClient()
    client.apply(t.start)
    client.applyAll(t.entries.slice(0, 7))
    client.apply(f.start)
    client.applyAll(t.entries.slice(7))
    client.apply(t.end)
    client.applyAll(f.entries)
    client.apply(f.end)
    return client
  }

  it('tail, then an overlapping full replay with a catch-up entry: the client order is the server order', () => {
    const client = overlapped({ band: true })
    expect(ids(client.messages)).toEqual(SERVER_ORDER)
    expect(isReplayInProgress(SID)).toBe(false)
    expect(getHistoryCursor(SID)).toBe(61 + TAIL_BASE)
  })

  it('NEGATIVE CONTROL: with real seqs on the full replay, the catch-up entry sorts before the tail\'s copies', () => {
    const client = overlapped({ band: false })
    const got = ids(client.messages)
    expect(got).not.toEqual(SERVER_ORDER)
    expect(got.indexOf(CAUGHT_UP.messageId as string)).toBeLessThan(got.indexOf('m-60'))
  })
})

describe('#9924 R6 — the catch-up: a tool result recorded after the snapshot reaches the rebuilt card', () => {
  afterEach(() => resetReplayReconcile({ clearCursors: true }))

  const toolStart = (seq?: number): Frame => ({ type: 'tool_start', messageId: 'toolu_1', toolUseId: 'toolu_1', tool: 'Bash', input: { command: 'ls' }, timestamp: 10, sessionId: SID, ...(seq !== undefined ? { historySeq: seq } : {}) })
  const toolResult = (seq?: number): Frame => ({ type: 'tool_result', toolUseId: 'toolu_1', result: 'files', truncated: false, timestamp: 11, sessionId: SID, ...(seq !== undefined ? { historySeq: seq } : {}) })
  const cards = (messages: ChatMessage[]) => messages.filter((m) => m.type === 'tool_use' && m.toolUseId === 'toolu_1')

  function rebuild({ catchUp }: { catchUp: boolean }) {
    // The client already shows the running tool card (it got the tool_start live).
    const client = makeClient()
    client.apply(toolStart())
    const before = historyEntries(3)
    // A full rebuild whose snapshot was planned before the tool finished.
    client.apply({ type: 'history_replay_start', sessionId: SID, truncated: false, fullHistory: true, latestSeq: 4 })
    client.applyAll(before)
    // The tool finishes while the replay is still running: the live result patches
    // the newest copy of the card, which is the one in the list the swap discards.
    client.apply(toolResult())
    client.apply(toolStart(4)) // the snapshot's copy of the call
    if (catchUp) client.apply(toolResult(5)) // the catch-up: recorded after the snapshot
    client.apply({ type: 'history_replay_end', sessionId: SID, latestSeq: catchUp ? 5 : 4 })
    return client
  }

  it('start, live tool_result, replayed tool_start, catch-up tool_result, end: one card, with its result', () => {
    const client = rebuild({ catchUp: true })
    const held = cards(client.messages)
    expect(held).toHaveLength(1)
    expect(held[0].toolResult).toBe('files')
    expect(getHistoryCursor(SID)).toBe(5)
  })

  it('NEGATIVE CONTROL: without the catch-up the rebuilt card has no result', () => {
    const client = rebuild({ catchUp: false })
    const held = cards(client.messages)
    expect(held).toHaveLength(1)
    expect(held[0].toolResult).toBeUndefined()
  })
})
