/**
 * #9795 -- the "Not sent" notice a Stop leaves for a discarded follow-up survives a
 * full rebuild of the transcript (a switch to another session and back, a reload),
 * through the real dashboard store and the real message handler, with the daemon's real
 * frame order for a rebuild: history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot. The daemon marks the follow-up's history entry
 * (`notSentReason: 'interrupted'`), so the replay alone is enough: the snapshot is sent
 * empty here (a restarted daemon has no record) unless a test says otherwise.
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
const userRows = (text: string, id = SID) => session(id).messages.filter((m) => m.type === 'user_input' && m.content === text)
const NOT_SENT_TWO = 'Not sent — Stop discarded 2 queued messages: “follow-up one”, “follow-up two”'
const NOT_SENT_ONE = (t: string) => `Not sent — Stop discarded 1 queued message: “${t}”`

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('the Not sent notice survives a full rebuild (#9795)', () => {
  it('Stop, then switch away and back: the notice is the same, once, and the follow-ups are not messages', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    const b = queueFollowUp('follow-up two', 2)
    stop([a, b])
    expect(texts()).toEqual([NOT_SENT_TWO])
    // The sender's page and every other page agree: the notice, no ordinary bubble.
    expect(userRows('follow-up one')).toHaveLength(0)
    expect(userRows('follow-up two')).toHaveLength(0)

    // Away to s2 and back: a forceFull replay of what the daemon recorded.
    rebuild([...base(), userEntry(a, 'follow-up one', 3), userEntry(b, 'follow-up two', 4)], SID, [
      { clientMessageId: a, reason: 'interrupted' }, { clientMessageId: b, reason: 'interrupted' },
    ])
    expect(texts()).toEqual([NOT_SENT_TWO])
    expect(userRows('follow-up one')).toHaveLength(0)
    expect(userRows('follow-up two')).toHaveLength(0)
    expect(session().queuedMessages).toHaveLength(0)
    expect(session().messages.filter((m) => m.type === 'user_input').map((m) => m.id)).toEqual(['u-hold'])
  })

  it('a Stop from another page while this page shows another session: the notice is there after switching back', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    useConnectionStore.setState({ activeSessionId: 's2' } as never) // this page moves to s2
    stop([a]) // the Stop came from another page, for s1
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
    useConnectionStore.setState({ activeSessionId: SID } as never)
    rebuild([...base(), userEntry(a, 'follow-up one', 3)])
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
    expect(userRows('follow-up one')).toHaveLength(0)
  })

  it('a page that never saw the follow-up (another page sent it) shows the notice from the replay alone', () => {
    boot({ active: 's2' })
    useConnectionStore.setState({ activeSessionId: SID } as never)
    rebuild([...base(), userEntry('other-page-1', 'follow-up one', 3), userEntry('other-page-2', 'follow-up two', 4)])
    expect(texts()).toEqual([NOT_SENT_TWO])
    expect(userRows('follow-up one')).toHaveLength(0)
    expect(session().queuedMessages).toHaveLength(0)
  })

  it('a reload (a fresh store, a restarted daemon with no record): one notice, in place, once', () => {
    boot({ fresh: true })
    rebuild([...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)])
    expect(texts()).toEqual([NOT_SENT_TWO])
    expect(session().messages.map((m) => m.type)).toEqual(['user_input', 'response', 'system'])
    expect(session().messages.some((m) => m.id === 'q1' || m.id === 'q2')).toBe(false)
  })

  it('two rebuilds in a row give the same transcript, with one notice', () => {
    boot({ fresh: true })
    const history = [...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)]
    rebuild(history)
    const first = JSON.stringify(session().messages)
    rebuild(history)
    expect(JSON.stringify(session().messages)).toBe(first)
    expect(texts()).toEqual([NOT_SENT_TWO])
  })

  it('an incremental replay that re-delivers a marked entry the live notice already names adds nothing', () => {
    boot()
    const a = queueFollowUp('follow-up one', 1)
    stop([a])
    const before = JSON.stringify(session().messages)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ ...userEntry(a, 'follow-up one', 3), sessionId: SID })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    expect(JSON.stringify(session().messages)).toBe(before)
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')])
  })

  it('a follow-up that was sent (no mark) is still an ordinary message, and Stops in two turns give two notices', () => {
    boot({ fresh: true })
    rebuild([
      ...base(),
      userEntry('q-ok', 'sent follow-up', 3, false), replyEntry('r-ok', 'answered', 4),
      userEntry('u2', 'second turn', 5, false),
      userEntry('q-late', 'late follow-up', 6),
    ])
    expect(userRows('sent follow-up')).toHaveLength(1)
    expect(userRows('late follow-up')).toHaveLength(0)
    expect(texts()).toEqual([NOT_SENT_ONE('late follow-up')])
    boot({ fresh: true })
    rebuild([
      ...base(), userEntry('q1', 'follow-up one', 3), userEntry('u2', 'second turn', 4, false), userEntry('q2', 'follow-up two', 5),
    ])
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one'), NOT_SENT_ONE('follow-up two')])
  })
})
