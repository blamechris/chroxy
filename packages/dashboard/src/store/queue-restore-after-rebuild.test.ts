/**
 * #9825 / #9824 -- through the real dashboard store and message handler, with the daemon's
 * frame order for a rebuild (history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot):
 *   - a follow-up the daemon still holds is a queue entry again after a reload or a switch;
 *   - one cancelled by hand or whose start failed reads "Not sent" on the pressing page, on a
 *     second page and after a rebuild, the same way, with no Stop notice;
 *   - one that ran carries no mark.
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

const userEntry = (id: string, text: string, seq: number, reason?: string): Frame => ({
  type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq,
  ...(reason ? { notSentReason: reason } : {}),
})
const replyEntry = (id: string, text: string, seq: number): Frame =>
  ({ type: 'message', messageType: 'response', messageId: id, content: text, timestamp: seq, historySeq: seq })
const base = (): Frame[] => [userEntry('u-hold', 'hold the turn', 1), replyEntry('r-hold', 'WAITING', 2)]

/** A full rebuild in the daemon's real order, for session `id`. */
function rebuild(
  history: Frame[],
  id = SID,
  recently: Array<{ clientMessageId: string; reason: string }> = [],
  snapshot: Frame = {},
) {
  send({ type: 'session_switched', sessionId: id, name: id, cwd: '/tmp' })
  send({ type: 'activity_snapshot', sessionId: id, schemaVersion: 1, entries: [] })
  send({ type: 'history_replay_start', sessionId: id, fullHistory: true, truncated: false, latestSeq: history.length })
  for (const e of history) {
    send({ ...e, sessionId: id })
    if (e.messageType === 'response') send({ type: 'result', sessionId: id, replayed: true, timestamp: e.timestamp })
  }
  send({ type: 'history_replay_end', sessionId: id, latestSeq: history.length })
  send({ type: 'outgoing_queue_snapshot', sessionId: id, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: recently, ...snapshot })
  vi.runAllTimers()
}

const notices = (id = SID) => session(id).messages.filter((m) => m.id.startsWith('queue-discarded-'))
const queueIds = () => session().queuedMessages.map((q) => q.clientMessageId)
const ids = () => session().messages.map((m) => m.id)
const bubbleOf = (id: string) => session().messages.find((m) => m.id === id)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('a follow-up the daemon still holds is a queue entry again after a rebuild (#9825)', () => {
  it('a reload (nothing held): both replayed bubbles get their Queued entries back, in queue order, with their text', () => {
    boot({ fresh: true })
    rebuild(
      [...base(), userEntry('q1', 'first follow-up', 3), userEntry('q2', 'second follow-up', 4)],
      SID, [], { queuedClientMessageIds: ['q1', 'q2'], queueLength: 2 },
    )
    expect(session().queuedMessages.map((q) => [q.clientMessageId, q.text, q.status])).toEqual([
      ['q1', 'first follow-up', 'confirmed'],
      ['q2', 'second follow-up', 'confirmed'],
    ])
    expect(bubbleOf('q1')!.notSent).toBeUndefined()
  })

  it('a switch away and back (the page holds the entries): nothing is doubled, a follow-up that ran is no entry', () => {
    boot()
    const a = queueFollowUp('still queued', 1)
    rebuild(
      [...base(), userEntry(a, 'still queued', 3), userEntry('ran', 'already sent', 4)],
      SID, [], { queuedClientMessageIds: [a], queueLength: 1 },
    )
    expect(queueIds()).toEqual([a])
    expect(bubbleOf('ran')!.notSent).toBeUndefined()
  })

  it('the restored entry cancels: Cancel sends the frame, the daemon verdict marks the bubble and clears the entry', () => {
    boot({ fresh: true })
    rebuild(
      [...base(), userEntry('q1', 'restored', 3)],
      SID, [], { queuedClientMessageIds: ['q1'], queueLength: 1 },
    )
    ;(useConnectionStore.getState().socket as unknown as { send: ReturnType<typeof vi.fn> }).send.mockClear()
    expect(useConnectionStore.getState().sendCancelQueued('q1', SID)).toBe('sent')
    expect(JSON.parse((useConnectionStore.getState().socket as unknown as { send: ReturnType<typeof vi.fn> }).send.mock.calls[0]![0] as string))
      .toEqual({ type: 'cancel_queued', clientMessageId: 'q1', sessionId: SID })
    // Nothing is dropped before the daemon answers.
    expect(queueIds()).toEqual(['q1'])
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q1', queueLength: 0, reason: 'cancelled' })
    expect(queueIds()).toEqual([])
    expect(bubbleOf('q1')!.notSent).toBe('cancelled')
  })

  it('the live waiting row stays above the queued follow-ups across a switch away and back', () => {
    boot()
    const a = queueFollowUp('behind the turn', 1)
    send({ type: 'session_switched', sessionId: SID, name: SID, cwd: '/tmp' })
    // A live reasoning row sits above the queued bubble, as it does live.
    useConnectionStore.setState((s) => {
      const held = s.sessionStates[SID]!
      return {
        sessionStates: {
          ...s.sessionStates,
          [SID]: {
            ...held,
            messages: [
              ...held.messages.filter((m) => m.id !== a),
              { id: 'think-live', type: 'thinking', content: 'working', timestamp: 5, thinkingStreaming: true },
              ...held.messages.filter((m) => m.id === a),
            ],
          },
        },
      }
    })
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: 3 })
    for (const e of [...base(), userEntry(a, 'behind the turn', 3)]) send({ ...e, sessionId: SID })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [a], queueLength: 1, recentlyDequeued: [] })
    vi.runAllTimers()
    const order = ids()
    expect(order.indexOf('think-live') !== -1).toBe(true)
    expect(order.indexOf('think-live') < order.indexOf(a)).toBe(true)
    expect(queueIds()).toEqual([a])
  })
})

describe('a follow-up cancelled by hand or whose start failed reads Not sent everywhere (#9824)', () => {
  it('cancelled by hand: the pressing page, a second page and a rebuild all show the same marked bubble, with no Stop notice', () => {
    boot()
    const a = queueFollowUp('changed my mind', 1)
    // The second page never pressed anything: it only receives the daemon's frame.
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 0, reason: 'cancelled' })
    expect(queueIds()).toEqual([])
    expect(bubbleOf(a)!.notSent).toBe('cancelled')
    expect(notices()).toHaveLength(0)

    rebuild([...base(), userEntry(a, 'changed my mind', 3, 'cancelled')], SID, [{ clientMessageId: a, reason: 'cancelled' }])
    expect(bubbleOf(a)!.notSent).toBe('cancelled')
    expect(bubbleOf(a)!.content).toBe('changed my mind')
    expect(notices()).toHaveLength(0)
    expect(queueIds()).toEqual([])
  })

  it('a start that failed: a rebuild shows the replayed entry marked, with no queue entry and no Stop notice', () => {
    boot({ fresh: true })
    rebuild([...base(), userEntry('q1', 'never started', 3, 'start_failed')])
    expect(bubbleOf('q1')!.notSent).toBe('start_failed')
    expect(queueIds()).toEqual([])
    expect(notices()).toHaveLength(0)
  })

  it('a page whose replay cursor is past the entry learns it from the snapshot ids, in every daemon state', () => {
    boot()
    const a = queueFollowUp('cancelled while away', 1)
    // The page missed the live frame; the record has rolled over, so only the durable list names it.
    // Its cursor is past the entry: a delta replay with nothing in it, then the snapshot.
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], cancelledClientMessageIds: [a] })
    vi.runAllTimers()
    expect(bubbleOf(a)!.notSent).toBe('cancelled')
    expect(queueIds()).toEqual([])
    expect(notices()).toHaveLength(0)
  })

  it('a Stop and a hand cancel in one rebuild: one notice naming the Stop discard only', () => {
    boot({ fresh: true })
    rebuild([
      ...base(),
      userEntry('hand', 'by hand', 3, 'cancelled'),
      userEntry('stopped', 'by a Stop', 4, 'interrupted'),
    ])
    expect(notices()).toHaveLength(1)
    expect(notices()[0]!.content).toBe('Not sent \u2014 Stop discarded 1 queued message: \u201cby a Stop\u201d')
    expect(bubbleOf('hand')!.notSent).toBe('cancelled')
  })

  it('Cancel racing Stop: the Stop frame arrives first, then the cancel finds nothing; the pressing page ends as a rebuild does', () => {
    boot()
    const a = queueFollowUp('racing', 1)
    ;(useConnectionStore.getState().socket as unknown as { send: ReturnType<typeof vi.fn> }).send.mockClear()
    expect(useConnectionStore.getState().sendCancelQueued(a, SID)).toBe('sent')
    stop([a])
    expect(bubbleOf(a)!.notSent).toBe('interrupted')
    expect(bubbleOf(a)!.content).toBe('racing')
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 1 queued message: \u201cracing\u201d'])
    const pressing = ids()
    rebuild([...base(), userEntry(a, 'racing', 3, 'interrupted')], SID, [{ clientMessageId: a, reason: 'interrupted' }])
    expect(ids().filter((x) => x === a || x.startsWith('queue-discarded-')).length).toBe(pressing.filter((x) => x === a || x.startsWith('queue-discarded-')).length)
    expect(bubbleOf(a)!.notSent).toBe('interrupted')
  })

  it('a follow-up that ran is an ordinary bubble: no mark, no entry', () => {
    boot({ fresh: true })
    rebuild([...base(), userEntry('ran', 'sent and answered', 3), replyEntry('r2', 'done', 4)])
    expect(bubbleOf('ran')!.notSent).toBeUndefined()
    expect(queueIds()).toEqual([])
  })
})
