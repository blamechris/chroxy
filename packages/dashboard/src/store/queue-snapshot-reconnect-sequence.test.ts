/**
 * #9734 — the whole frame sequence a real reconnect delivers, through the real
 * dashboard store and the real message handler: the follow-up is queued with the
 * real `sendInput` (and acknowledged, or not: the cut can swallow the ack), the
 * page is cut off, and on reconnect the daemon sends session_list,
 * session_switched, activity_snapshot, the replay (start, entries incl. the
 * follow-up's own user message, end) and THEN the outgoing_queue_snapshot. The
 * end state is asserted after the LAST frame, which single-frame tests cannot see.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useConnectionStore } from './connection'
import {
  _testMessageHandler,
  clearDeltaBuffers,
  clearPermissionSplits,
  resetReplayFlags,
} from './message-handler'
import { createEmptySessionState } from './utils'
import type { SessionState } from './types'

const SID = 's1'
type Frame = Record<string, unknown>

function boot() {
  clearDeltaBuffers()
  clearPermissionSplits()
  resetReplayFlags()
  const socket = { send: vi.fn(), readyState: 1 } as unknown as WebSocket
  useConnectionStore.setState({
    socket,
    activeSessionId: SID,
    connectionPhase: 'connected',
    sessions: [{ sessionId: SID, name: 's', cwd: '/tmp', provider: 'claude-sdk', type: 'cli', hasTerminal: false, model: null, permissionMode: null, isBusy: true, createdAt: 1 }],
    sessionStates: {
      [SID]: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r-hold',
        messages: [
          { id: 'u-hold', type: 'user_input', content: 'hold the turn', timestamp: 1 },
          { id: 'r-hold', type: 'response', content: 'WAITING', timestamp: 2 },
        ],
      } as SessionState,
    },
  } as never)
  _testMessageHandler.setContext({
    url: 'ws://x', token: 't', isReconnect: false, silent: false, socket,
  } as never)
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never)
const session = () => useConnectionStore.getState().sessionStates[SID]!

/** A follow-up queued the way the page does it: real sendInput, then the daemon's ack. */
function queueFollowUp(text: string, queueLength: number, acked = true): string {
  useConnectionStore.getState().sendInput(text)
  const entry = [...session().queuedMessages].reverse().find((q) => q.text === text)!
  if (acked) send({ type: 'message_queued', sessionId: SID, clientMessageId: entry.clientMessageId, text, queueLength })
  return entry.clientMessageId as string
}

interface HistoryEntry extends Frame { type: 'message' }
const userEntry = (id: string, text: string, seq: number): HistoryEntry =>
  ({ type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq })
const replyEntry = (id: string, text: string, seq: number): HistoryEntry =>
  ({ type: 'message', messageType: 'response', messageId: id, content: text, timestamp: seq, historySeq: seq })

/**
 * The frames the daemon sends after a reconnect, in its real order: the replay
 * (start, entries, end), then the snapshot. `snapshotFirst` is the wrong order the
 * daemon used to send (the snapshot ahead of the replay); it exists so the
 * full-rebuild test can be seen failing when the order is wrong.
 */
function reconnect(opts: {
  history: HistoryEntry[]
  snapshot: { queued: string[]; recently: Array<{ clientMessageId: string; reason: string }> }
  fullHistory: boolean
  snapshotFirst?: boolean
  noReplay?: boolean
}) {
  const snap = {
    type: 'outgoing_queue_snapshot', sessionId: SID,
    queuedClientMessageIds: opts.snapshot.queued, queueLength: opts.snapshot.queued.length,
    recentlyDequeued: opts.snapshot.recently,
  }
  send({ type: 'session_list', sessions: [{ sessionId: SID, name: 's', cwd: '/tmp', provider: 'claude-sdk', type: 'cli', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1 }] })
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' })
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] })
  if (opts.snapshotFirst) send(snap)
  if (!opts.noReplay) {
    const latestSeq = opts.history.length
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: opts.fullHistory, truncated: false, latestSeq })
    for (const e of opts.history) {
      send({ ...e, sessionId: SID })
      if (e.messageType === 'response') {
        send({ type: 'result', sessionId: SID, replayed: true, timestamp: e.timestamp })
        send({ type: 'agent_idle', sessionId: SID })
      }
    }
    send({ type: 'history_replay_end', sessionId: SID, latestSeq })
  }
  if (!opts.snapshotFirst) send(snap)
  send({ type: 'session_pr_status', sessionId: SID, status: null })
  vi.runAllTimers()
}

const notices = () => session().messages.filter((m) => m.id.startsWith('queue-discarded-'))
const noticeTexts = () => notices().map((n) => n.content)
const userRows = (text: string) => session().messages.filter((m) => m.type === 'user_input' && m.content === text)
const baseHistory = (): HistoryEntry[] => [
  userEntry('u-hold', 'hold the turn', 1),
  replyEntry('r-hold', 'WAITING', 2),
]
const NOT_SENT_ONE = (t: string) => `Not sent — Stop discarded 1 queued message: “${t}”`

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('a real reconnect after the daemon dropped queued follow-ups (#9734)', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay'

    it(`F1 (${mode}): one follow-up discarded by a Stop elsewhere ends with no badge and ONE notice, its text named once, in the notice`, () => {
      boot()
      const id = queueFollowUp('follow-up Q2', 1)
      reconnect({
        fullHistory,
        // MUTATION: `snapshotFirst: true` here must turn the full-rebuild case red.
        history: [...baseHistory(), userEntry(id, 'follow-up Q2', 3)],
        snapshot: { queued: [], recently: [{ clientMessageId: id, reason: 'interrupted' }] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(noticeTexts()).toEqual([NOT_SENT_ONE('follow-up Q2')])
      // #9795: its text is in the notice; it is not ALSO an ordinary sent message.
      expect(userRows('follow-up Q2')).toHaveLength(0)
    })

    it(`F2 (${mode}): a follow-up sent and answered while cut off, acknowledged, ends with no badge, no notice, the follow-up and its reply once each`, () => {
      boot()
      const id = queueFollowUp('fu-q4', 1)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(id, 'fu-q4', 3), replyEntry('r-fu', 'Hello world', 4)],
        snapshot: { queued: [], recently: [{ clientMessageId: id, reason: 'flush' }] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(notices()).toHaveLength(0)
      expect(userRows('fu-q4')).toHaveLength(1)
      expect(session().messages.filter((m) => m.type === 'response' && m.content === 'Hello world')).toHaveLength(1)
    })

    it(`F2 (${mode}): the same when the cut swallowed the acknowledgement (the entry is still pending)`, () => {
      boot()
      const id = queueFollowUp('fu-q4', 1, false)
      expect(session().queuedMessages[0]?.status).toBe('pending')
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(id, 'fu-q4', 3), replyEntry('r-fu', 'Hello world', 4)],
        snapshot: { queued: [], recently: [{ clientMessageId: id, reason: 'flush' }] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(notices()).toHaveLength(0)
      expect(userRows('fu-q4')).toHaveLength(1)
      expect(session().messages.filter((m) => m.type === 'response' && m.content === 'Hello world')).toHaveLength(1)
    })

    it(`F3 (${mode}): two follow-ups discarded by one Stop end with no badge on either and ONE notice naming both`, () => {
      boot()
      const a = queueFollowUp('fu-one6', 1)
      const b = queueFollowUp('fu-two6', 2)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(a, 'fu-one6', 3), userEntry(b, 'fu-two6', 4)],
        snapshot: { queued: [], recently: [{ clientMessageId: a, reason: 'interrupted' }, { clientMessageId: b, reason: 'interrupted' }] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(noticeTexts()).toEqual(['Not sent — Stop discarded 2 queued messages: “fu-one6”, “fu-two6”'])
    })

    it(`F3 (${mode}): the same when the second follow-up's acknowledgement was swallowed (pending)`, () => {
      boot()
      const a = queueFollowUp('fu-one6', 1)
      const b = queueFollowUp('fu-two6', 2, false)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(a, 'fu-one6', 3), userEntry(b, 'fu-two6', 4)],
        snapshot: { queued: [], recently: [{ clientMessageId: a, reason: 'interrupted' }, { clientMessageId: b, reason: 'interrupted' }] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(noticeTexts()).toEqual(['Not sent — Stop discarded 2 queued messages: “fu-one6”, “fu-two6”'])
    })

    it(`(${mode}): a follow-up still queued keeps its badge, and one cancelled elsewhere leaves quietly`, () => {
      boot()
      const kept = queueFollowUp('fu-kept', 1)
      const gone = queueFollowUp('fu-gone', 2)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(kept, 'fu-kept', 3), userEntry(gone, 'fu-gone', 4)],
        snapshot: { queued: [kept], recently: [{ clientMessageId: gone, reason: 'cancelled' }] },
      })
      expect(session().queuedMessages.map((q) => q.clientMessageId)).toEqual([kept])
      expect(notices()).toHaveLength(0)
    })

    it(`(${mode}): a repeated identical snapshot changes nothing`, () => {
      boot()
      const id = queueFollowUp('follow-up Q2', 1)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(id, 'follow-up Q2', 3)],
        snapshot: { queued: [], recently: [{ clientMessageId: id, reason: 'interrupted' }] },
      })
      const before = JSON.stringify({ q: session().queuedMessages, m: session().messages })
      send({
        type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0,
        recentlyDequeued: [{ clientMessageId: id, reason: 'interrupted' }],
      })
      expect(JSON.stringify({ q: session().queuedMessages, m: session().messages })).toBe(before)
      expect(notices()).toHaveLength(1)
    })
  }

  it('an empty history sends no replay frames and the snapshot still applies', () => {
    boot()
    const id = queueFollowUp('follow-up Q2', 1)
    reconnect({
      fullHistory: false, noReplay: true, history: [],
      snapshot: { queued: [], recently: [{ clientMessageId: id, reason: 'interrupted' }] },
    })
    expect(session().queuedMessages).toHaveLength(0)
    expect(noticeTexts()).toEqual([NOT_SENT_ONE('follow-up Q2')])
  })

  it('a snapshot that arrives while a replay window is open is ignored, and the later one applies', () => {
    boot()
    const id = queueFollowUp('follow-up Q2', 1)
    const snap = {
      type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0,
      recentlyDequeued: [{ clientMessageId: id, reason: 'interrupted' }],
    }
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send(snap)
    expect(session().queuedMessages).toHaveLength(1)
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    send(snap) // one window is still open (two starts, one end)
    expect(session().queuedMessages).toHaveLength(1)
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    send(snap)
    expect(session().queuedMessages).toHaveLength(0)
    expect(noticeTexts()).toEqual([NOT_SENT_ONE('follow-up Q2')])
  })
})

describe('an entry the daemon neither lists nor has a record of (#9734)', () => {
  // The daemon restarted (or the record rolled over): it may have run while the
  // page was away, so the page must never claim "Not sent". Only a record that
  // says `interrupted` gives that notice.
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay'

    it(`restart (${mode}): the follow-up and its reply are in history, both lists empty: no badge, no notice, each once`, () => {
      boot()
      const id = queueFollowUp('follow-up Q2', 1)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(id, 'follow-up Q2', 3), replyEntry('r-fu', 'Answer to Q2', 4)],
        snapshot: { queued: [], recently: [] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(notices()).toHaveLength(0)
      expect(userRows('follow-up Q2')).toHaveLength(1)
      expect(session().messages.filter((m) => m.type === 'response' && m.content === 'Answer to Q2')).toHaveLength(1)
    })

    it(`restart (${mode}): the follow-up has no reply in history: still no badge and no notice (a limitation, pinned)`, () => {
      boot()
      const id = queueFollowUp('follow-up Q2', 1)
      reconnect({
        fullHistory,
        history: [...baseHistory(), userEntry(id, 'follow-up Q2', 3)],
        snapshot: { queued: [], recently: [] },
      })
      expect(session().queuedMessages).toHaveLength(0)
      expect(notices()).toHaveLength(0)
      expect(userRows('follow-up Q2')).toHaveLength(1)
    })
  }

  it('a pending entry with no record is left to the send path', () => {
    boot()
    queueFollowUp('never-arrived', 1, false)
    reconnect({ fullHistory: false, history: baseHistory(), snapshot: { queued: [], recently: [] } })
    expect(session().queuedMessages.map((q) => q.status)).toEqual(['pending'])
  })
})

describe('a pending entry the daemon lists (#9734 N2)', () => {
  it('becomes confirmed, and a later live message_dequeued behaves as for any confirmed entry', () => {
    boot()
    const id = queueFollowUp('follow-up Q2', 1, false)
    reconnect({
      fullHistory: false,
      history: [...baseHistory(), userEntry(id, 'follow-up Q2', 3)],
      snapshot: { queued: [id], recently: [] },
    })
    expect(session().queuedMessages.map((q) => [q.clientMessageId, q.status])).toEqual([[id, 'confirmed']])
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: id, queueLength: 0, reason: 'interrupted' })
    expect(session().queuedMessages).toHaveLength(0)
    expect(noticeTexts()).toEqual([NOT_SENT_ONE('follow-up Q2')])
  })

  it('a live flush removes it quietly', () => {
    boot()
    const id = queueFollowUp('follow-up Q2', 1, false)
    reconnect({
      fullHistory: false, history: baseHistory(),
      snapshot: { queued: [id], recently: [] },
    })
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: id, queueLength: 0, reason: 'flush' })
    expect(session().queuedMessages).toHaveLength(0)
    expect(notices()).toHaveLength(0)
  })
})
