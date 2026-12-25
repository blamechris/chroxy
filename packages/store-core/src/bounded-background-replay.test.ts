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
 * after a reconnect that resumed from the tail's cursor.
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
} from './replay-reconcile'
import { handleHistoryReplayStart, handleHistoryReplayEnd } from './handlers/conversation'
import { handleMessage } from './handlers/stream'
import type { ChatMessage } from './types'

const SID = 'sess-bg'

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
  const tail = () => replay(HISTORY.slice(-20), { fullHistory: true, latestSeq: LATEST })
  const full = () => replay(HISTORY, { fullHistory: true, latestSeq: LATEST })

  it('the tail replaces stale state with the newest entries and adopts the latest cursor', () => {
    const stale: ChatMessage[] = [{ id: 'old-cached', type: 'response', content: 'stale', timestamp: 1 }]
    const client = makeClient(stale)
    client.applyAll(flat(tail()))
    expect(ids(client.messages)).toEqual(FULL_IDS.slice(-20))
    expect(getHistoryCursor(SID)).toBe(LATEST)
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

  it('tail, reconnect resuming from the tail cursor (delta), then the switch replay', () => {
    const client = makeClient()
    client.applyAll(flat(tail()))
    // Reconnect: the server honours the cursor (60) with a delta of the 3 entries
    // recorded while the client was away.
    const more = historyEntries(63).slice(60)
    resetReplayReconcile()
    client.applyAll(flat(replay(more, { fullHistory: false, latestSeq: 63 })))
    expect(ids(client.messages)).toEqual([...FULL_IDS.slice(-20), 'u-61', 'm-62', 'm-63'])
    expect(getHistoryCursor(SID)).toBe(63)
    // Opening the session replays all 63 in full.
    client.applyAll(flat(replay(historyEntries(63), { fullHistory: true, latestSeq: 63 })))
    expect(ids(client.messages)).toEqual(historyEntries(63).map((e) => e.messageId))
  })
})
