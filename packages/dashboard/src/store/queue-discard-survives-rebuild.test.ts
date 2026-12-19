/**
 * #9795 -- the "Not sent" notice a Stop leaves for a discarded follow-up survives a
 * full rebuild of the transcript (a switch to another session and back, a reload),
 * through the real dashboard store and the real message handler, with the daemon's real
 * frame order for a rebuild: history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot. The discarded follow-up keeps its ordinary bubble with the whole text, marked `notSent`, beside one notice per Stop. The daemon marks the follow-up's history entry
 * (`notSentReason: 'interrupted'`), so the replay alone is enough: the snapshot is sent
 * empty here (a restarted daemon has no record) unless a test says otherwise.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { useConnectionStore } from './connection'
import {
  _testMessageHandler,
  clearDeltaBuffers,
  clearPermissionSplits,
  resetReplayFlags,
} from './message-handler'
import { createEmptySessionState } from './utils'
// The daemon's own history and replay code produce the frames below (not hand-written ones).
// Loaded by path at run time: the daemon is plain JavaScript with no type declarations.
const daemonUrl = (file: string): string => fileURLToPath(new URL(`../../../server/src/${file}`, import.meta.url))
const daemon = {
  history: await import(/* @vite-ignore */ daemonUrl('session-message-history.js')),
  replay: await import(/* @vite-ignore */ daemonUrl('ws-history.js')),
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HistoryLike = any
const SessionMessageHistory = daemon.history.SessionMessageHistory as new () => HistoryLike
const sendHistoryEntry = daemon.replay.sendHistoryEntry as (...a: unknown[]) => void
const sendOutgoingQueueSnapshot = daemon.replay.sendOutgoingQueueSnapshot as (...a: unknown[]) => void
import { persistSessionMessages, loadSessionMessages, flushPendingWrites, _resetForTesting as resetPersistence, setServerScope } from './persistence'
import type { SessionState } from './types'

const SID = 's1'
type Frame = Record<string, unknown>

const sessionInfo = (id: string) => ({
  sessionId: id, name: id, cwd: '/tmp', provider: 'claude-sdk', type: 'cli', hasTerminal: false,
  model: null, permissionMode: null, isBusy: false, createdAt: 1,
})

function boot(opts: { active?: string; fresh?: boolean } = {}) {
  clearDeltaBuffers()
  clearPermissionSplits()
  resetReplayFlags()
  const socket = { send: vi.fn(), readyState: 1 } as unknown as WebSocket
  const holding = {
    ...createEmptySessionState(),
    isIdle: false,
    streamingMessageId: 'r-hold',
    messages: [
      { id: 'u-hold', type: 'user_input', content: 'hold the turn', timestamp: 1 },
      { id: 'r-hold', type: 'response', content: 'WAITING', timestamp: 2 },
    ],
  } as SessionState
  useConnectionStore.setState({
    socket,
    activeSessionId: opts.active ?? SID,
    connectionPhase: 'connected',
    sessions: [sessionInfo(SID), sessionInfo('s2')],
    sessionStates: opts.fresh
      ? { [SID]: { ...createEmptySessionState() } as SessionState, s2: { ...createEmptySessionState() } as SessionState }
      : { [SID]: holding, s2: { ...createEmptySessionState() } as SessionState },
  } as never)
  _testMessageHandler.setContext({ url: 'ws://x', token: 't', isReconnect: false, silent: false, socket } as never)
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never)
const session = (id = SID) => useConnectionStore.getState().sessionStates[id]!

function queueFollowUp(text: string, queueLength: number): string {
  useConnectionStore.getState().sendInput(text)
  const entry = [...session().queuedMessages].reverse().find((q) => q.text === text)!
  send({ type: 'message_queued', sessionId: SID, clientMessageId: entry.clientMessageId, text, queueLength })
  return entry.clientMessageId as string
}

/** What the daemon does for a Stop: per-item dequeue frames, then the stopped turn's result. */
function stop(ids: string[]) {
  ids.forEach((id, i) => send({ type: 'message_dequeued', sessionId: SID, clientMessageId: id, queueLength: ids.length - i - 1, reason: 'interrupted' }))
  send({ type: 'result', sessionId: SID, turnOutcome: 'stopped', interrupted: true, queueLength: 0 })
}

const userEntry = (id: string, text: string, seq: number, marked = true): Frame => ({
  type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq,
  ...(marked ? { notSentReason: 'interrupted' } : {}),
})
const replyEntry = (id: string, text: string, seq: number): Frame =>
  ({ type: 'message', messageType: 'response', messageId: id, content: text, timestamp: seq, historySeq: seq })
const base = (): Frame[] => [userEntry('u-hold', 'hold the turn', 1, false), replyEntry('r-hold', 'WAITING', 2)]

/** A full rebuild in the daemon's real order, for session `id`. */
function rebuild(history: Frame[], id = SID, recently: Array<{ clientMessageId: string; reason: string }> = []) {
  send({ type: 'session_switched', sessionId: id, name: id, cwd: '/tmp' })
  send({ type: 'activity_snapshot', sessionId: id, schemaVersion: 1, entries: [] })
  send({ type: 'history_replay_start', sessionId: id, fullHistory: true, truncated: false, latestSeq: history.length })
  for (const e of history) {
    send({ ...e, sessionId: id })
    if (e.messageType === 'response') send({ type: 'result', sessionId: id, replayed: true, timestamp: e.timestamp })
  }
  send({ type: 'history_replay_end', sessionId: id, latestSeq: history.length })
  send({ type: 'outgoing_queue_snapshot', sessionId: id, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: recently })
  vi.runAllTimers()
}

const notices = (id = SID) => session(id).messages.filter((m) => m.id.startsWith('queue-discarded-'))
const texts = (id = SID) => notices(id).map((n) => n.content)
const bubble = (id: string) => session().messages.filter((m) => m.type === 'user_input' && m.id === id)
/** Exactly one bubble for the follow-up, with the WHOLE text and the mark. */
const expectMarkedBubble = (id: string, text: string) => {
  const rows = bubble(id)
  expect(rows).toHaveLength(1)
  expect(rows[0]!.content === text).toBe(true)
  expect(rows[0]!.notSent).toBe('interrupted')
}
const LONG = `${'a long follow-up the person typed '.repeat(8)}END`
const PREVIEW_LONG = `${Array.from(LONG.replace(/\s+/g, ' ').trim()).slice(0, 59).join('').trimEnd()}\u2026`
const NOT_SENT_TWO = 'Not sent \u2014 Stop discarded 2 queued messages: \u201cfollow-up one\u201d, \u201cfollow-up two\u201d'
const NOT_SENT_ONE = (t: string) => `Not sent \u2014 Stop discarded 1 queued message: \u201c${t}\u201d`

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('a discarded follow-up keeps its bubble, marked, and its notice survives a full rebuild (#9795)', () => {
  it('Stop, then switch away and back: one marked bubble each with the whole text, one notice', () => {
    boot()
    expect(LONG.length > 200).toBe(true)
    const a = queueFollowUp(LONG, 1)
    const b = queueFollowUp('follow-up two', 2)
    stop([a, b])
    expect(texts()).toEqual([`Not sent \u2014 Stop discarded 2 queued messages: \u201c${PREVIEW_LONG}\u201d, \u201cfollow-up two\u201d`])
    expectMarkedBubble(a, LONG)
    expectMarkedBubble(b, 'follow-up two')

    rebuild([...base(), userEntry(a, LONG, 3), userEntry(b, 'follow-up two', 4)], SID, [
      { clientMessageId: a, reason: 'interrupted' }, { clientMessageId: b, reason: 'interrupted' },
    ])
    expect(texts()).toHaveLength(1)
    expect(texts()[0]).toBe(`Not sent \u2014 Stop discarded 2 queued messages: \u201c${PREVIEW_LONG}\u201d, \u201cfollow-up two\u201d`)
    expectMarkedBubble(a, LONG)
    expectMarkedBubble(b, 'follow-up two')
    expect(session().queuedMessages).toHaveLength(0)
    // The notice sits directly after the last marked bubble.
    const ids = session().messages.map((m) => m.id)
    expect(ids.indexOf(notices()[0]!.id)).toBe(ids.indexOf(b) + 1)
  })

  it('a Stop from another page while this page shows another session: the bubble is marked and the notice is there after switching back', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    useConnectionStore.setState({ activeSessionId: 's2' } as never) // this page moves to s2
    stop([a]) // the Stop came from another page, for s1
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
    expectMarkedBubble(a, 'follow-up one')
    useConnectionStore.setState({ activeSessionId: SID } as never)
    rebuild([...base(), userEntry(a, 'follow-up one', 3)])
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
    expectMarkedBubble(a, 'follow-up one')
  })

  it('a page that never saw the follow-up (another page sent it) rebuilds the marked bubble and the notice from the replay alone', () => {
    boot({ active: 's2' })
    useConnectionStore.setState({ activeSessionId: SID } as never)
    rebuild([...base(), userEntry('other-page-1', 'follow-up one', 3), userEntry('other-page-2', 'follow-up two', 4)])
    expect(texts()).toEqual([NOT_SENT_TWO])
    expectMarkedBubble('other-page-1', 'follow-up one')
    expectMarkedBubble('other-page-2', 'follow-up two')
    expect(session().queuedMessages).toHaveLength(0)
  })

  it('a reload (a fresh store, a restarted daemon with no record): marked bubbles in place, one notice after them', () => {
    boot({ fresh: true })
    rebuild([...base(), userEntry('q1', LONG, 3), userEntry('q2', 'follow-up two', 4)])
    expect(session().messages.map((m) => m.type)).toEqual(['user_input', 'response', 'user_input', 'user_input', 'system'])
    expectMarkedBubble('q1', LONG)
    expectMarkedBubble('q2', 'follow-up two')
    expect(notices()).toHaveLength(1)
  })

  it('two rebuilds in a row give the same transcript, with one notice and one bubble each', () => {
    boot({ fresh: true })
    const history = [...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)]
    rebuild(history)
    const first = JSON.stringify(session().messages)
    rebuild(history)
    expect(JSON.stringify(session().messages)).toBe(first)
    expect(texts()).toEqual([NOT_SENT_TWO])
    expectMarkedBubble('q1', 'follow-up one')
  })

  it('the live notice followed by a rebuild: still one notice and one marked bubble each', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    const b = queueFollowUp('follow-up two', 2)
    stop([a, b])
    rebuild([...base(), userEntry(a, 'follow-up one', 3), userEntry(b, 'follow-up two', 4)])
    expect(texts()).toEqual([NOT_SENT_TWO])
    expectMarkedBubble(a, 'follow-up one')
    expectMarkedBubble(b, 'follow-up two')
  })

  it('a replay followed by the queue snapshot (the daemon still has the record): nothing doubles', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    rebuild([...base(), userEntry(a, 'follow-up one', 3)], SID, [{ clientMessageId: a, reason: 'interrupted' }])
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
    expectMarkedBubble(a, 'follow-up one')
    expect(session().queuedMessages).toHaveLength(0)
  })

  it('an incremental replay that re-delivers a marked entry the page already shows changes nothing', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    stop([a])
    const before = JSON.stringify(session().messages)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ ...userEntry(a, 'follow-up one', 3), sessionId: SID })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    expect(JSON.stringify(session().messages)).toBe(before)
  })

  it('a held bubble without the mark gets it from the replay (a Stop this page missed)', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ ...userEntry(a, 'follow-up one', 3), sessionId: SID })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    expectMarkedBubble(a, 'follow-up one')
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
  })

  it('a follow-up that was sent or cancelled has no mark; Stops in two turns give two notices', () => {
    boot({ fresh: true })
    rebuild([
      ...base(),
      userEntry('q-ok', 'sent follow-up', 3, false), replyEntry('r-ok', 'answered', 4),
      userEntry('u2', 'second turn', 5, false),
      userEntry('q-late', 'late follow-up', 6),
    ])
    expect(bubble('q-ok')[0]!.notSent).toBeUndefined()
    expect('notSent' in bubble('q-ok')[0]!).toBe(false)
    expectMarkedBubble('q-late', 'late follow-up')
    expect(texts()).toEqual([NOT_SENT_ONE('late follow-up')])
    boot({ fresh: true })
    rebuild([
      ...base(), userEntry('q1', 'follow-up one', 3), userEntry('u2', 'second turn', 4, false), userEntry('q2', 'follow-up two', 5),
    ])
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one'), NOT_SENT_ONE('follow-up two')])
  })

  it('a flush leaves the bubble unmarked; a cancel marks it Not sent without a Stop notice (#9824)', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    const b = queueFollowUp('follow-up two', 2)
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 1, reason: 'flush' })
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: b, queueLength: 0, reason: 'cancelled' })
    expect(bubble(a)[0]!.notSent).toBeUndefined()
    expect(bubble(b)[0]!.notSent).toBe('cancelled')
    expect(notices()).toHaveLength(0)
  })
})

/** The daemon's real replay frames for `history`, in the order the daemon would send them. */
function daemonFrames(history: HistoryLike, id = SID): Frame[] {
  const frames: Frame[] = []
  for (const entry of history.getHistory(id)) {
    sendHistoryEntry((_ws: unknown, payload: Frame) => frames.push(payload), {}, id, entry, null)
  }
  return frames
}

/** The daemon's real `outgoing_queue_snapshot` for a session with an empty in-memory record. */
function daemonSnapshot(history: HistoryLike, id = SID): Frame {
  const out: Frame[] = []
  const session = { getOutgoingQueueSnapshot: () => ({ queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] }) }
  sendOutgoingQueueSnapshot(
    { sessionManager: { getSession: () => ({ session }), getHistory: (sid: string) => history.getHistory(sid) }, send: (_ws: unknown, p: Frame) => out.push(p) },
    {},
    id,
  )
  return out[0]!
}

function markedHistory(): HistoryLike {
  const h = new SessionMessageHistory()
  h.recordUserInput(SID, 'hold the turn', undefined, 'u-hold')
  h.recordUserInput(SID, LONG, undefined, 'q1')
  h.recordUserInput(SID, 'follow-up two', undefined, 'q2')
  expect(h.markUserInputNotSent(SID, 'q1', 'interrupted')).toBe(true)
  expect(h.markUserInputNotSent(SID, 'q2', 'interrupted')).toBe(true)
  return h
}

describe('frames from the real daemon code (#9795)', () => {
  it('a rebuild from the daemon-produced replay of marked entries gives marked bubbles, whole text, and one notice', () => {
    boot({ fresh: true })
    const frames = daemonFrames(markedHistory())
    expect(frames.filter((f) => f.notSentReason === 'interrupted')).toHaveLength(2)
    rebuild(frames)
    expectMarkedBubble('q1', LONG)
    expectMarkedBubble('q2', 'follow-up two')
    expect(bubble('u-hold')[0]!.notSent).toBeUndefined()
    expect(notices()).toHaveLength(1)
  })

  it('a page holding the unmarked bubbles, cursor past the entries, record gone: the daemon snapshot alone marks them, once', () => {
    boot()
    const a = queueFollowUp(LONG, 1)
    const b = queueFollowUp('follow-up two', 2)
    // The page replayed the entries while they were queued: same ids, no mark. The daemon history marks them.
    const h = new SessionMessageHistory()
    h.recordUserInput(SID, 'hold the turn', undefined, 'u-hold')
    h.recordUserInput(SID, LONG, undefined, a)
    h.recordUserInput(SID, 'follow-up two', undefined, b)
    h.markUserInputNotSent(SID, a, 'interrupted')
    h.markUserInputNotSent(SID, b, 'interrupted')
    expect(bubble(a)[0]!.notSent).toBeUndefined()
    // An incremental replay with nothing new for this page, then the daemon's snapshot.
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    const snap = daemonSnapshot(h)
    expect(snap.notSentClientMessageIds).toEqual([a, b])
    send(snap)
    expectMarkedBubble(a, LONG)
    expectMarkedBubble(b, 'follow-up two')
    expect(notices()).toHaveLength(1)
    expect(session().queuedMessages).toHaveLength(0)
    const once = JSON.stringify(session().messages)
    send(snap)
    expect(JSON.stringify(session().messages)).toBe(once)
  })

  it('no second notice when the live one already names the bubble', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    stop([a])
    const h = new SessionMessageHistory()
    h.recordUserInput(SID, 'follow-up one', undefined, a)
    h.markUserInputNotSent(SID, a, 'interrupted')
    send(daemonSnapshot(h))
    expect(notices()).toHaveLength(1)
    expectMarkedBubble(a, 'follow-up one')
  })
})

describe('the marked bubble survives the persisted message list (#9795)', () => {
  it('saved, reloaded from storage and rebuilt from it: still marked, still one bubble, no extra notice', () => {
    localStorage.clear()
    resetPersistence()
    setServerScope(null)
    boot({ fresh: true })
    rebuild([...base(), userEntry('q1', LONG, 3), userEntry('q2', 'follow-up two', 4)])
    persistSessionMessages(SID, session().messages)
    flushPendingWrites()
    const loaded = loadSessionMessages(SID)
    expect(loaded.filter((m) => m.notSent === 'interrupted').map((m) => m.id)).toEqual(['q1', 'q2'])
    expect(loaded.find((m) => m.id === 'q1')!.content === LONG).toBe(true)
    boot({ fresh: true })
    useConnectionStore.setState({
      sessionStates: { [SID]: { ...createEmptySessionState(), messages: loaded } as SessionState, s2: { ...createEmptySessionState() } as SessionState },
    } as never)
    expectMarkedBubble('q1', LONG)
    expect(notices()).toHaveLength(1)
    // The next replay brings the same entries: nothing doubles.
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 })
    send({ ...userEntry('q1', LONG, 3), sessionId: SID })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 })
    expect(bubble('q1')).toHaveLength(1)
    expect(notices()).toHaveLength(1)
  })
})

