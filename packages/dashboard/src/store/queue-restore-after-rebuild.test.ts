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

  it('the restored entry cancels: Cancel sends the frame, the daemon verdict removes the bubble and the entry', () => {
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
    expect(bubbleOf('q1')).toBeUndefined()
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

describe('a follow-up cancelled by hand disappears everywhere; one the daemon dropped reads Not sent (#9824)', () => {
  it('cancelled by hand: the second page that only receives the daemon frame, and a rebuild (the daemon does not replay it), both end without the bubble', () => {
    boot()
    const a = queueFollowUp('changed my mind', 1)
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 0, reason: 'cancelled' })
    expect(queueIds()).toEqual([])
    expect(bubbleOf(a)).toBeUndefined()
    expect(notices()).toHaveLength(0)

    // The daemon keeps the entry in its history but never sends it; its snapshot lists the id.
    rebuild([...base()], SID, [{ clientMessageId: a, reason: 'cancelled' }], { cancelledClientMessageIds: [a] })
    expect(bubbleOf(a)).toBeUndefined()
    expect(notices()).toHaveLength(0)
    expect(queueIds()).toEqual([])
  })

  it('an edit is a cancel: the original leaves no trace, the edited text is the only message', () => {
    boot()
    const a = queueFollowUp('first draft', 1)
    expect(useConnectionStore.getState().sendCancelQueued(a, SID)).toBe('sent')
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 0, reason: 'cancelled' })
    const b = queueFollowUp('edited text', 1)
    expect(session().messages.filter((m) => m.type === 'user_input' && m.id !== 'u-hold').map((m) => m.content)).toEqual(['edited text'])
    expect(queueIds()).toEqual([b])
  })

  it('a start that failed: the live frame and a rebuild both show the bubble marked, with no queue entry and one "could not send" notice, never a Stop one (#9793)', () => {
    boot()
    const a = queueFollowUp('never started', 1)
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 0, reason: 'cancelled', notSentReason: 'start_failed' })
    expect(bubbleOf(a)!.notSent).toBe('start_failed')
    expect(queueIds()).toEqual([])
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started\u201d'])

    boot({ fresh: true })
    rebuild([...base(), userEntry('q1', 'never started', 3, 'start_failed')])
    expect(bubbleOf('q1')!.notSent).toBe('start_failed')
    expect(queueIds()).toEqual([])
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started\u201d'])
  })

  it('a page whose replay cursor is past the entry removes a hand-cancelled bubble and marks a dropped one, from the snapshot ids', () => {
    boot()
    const a = queueFollowUp('cancelled while away', 1)
    const d = queueFollowUp('dropped while away', 2)
    // The page missed the live frames; the record has rolled over, so only the durable lists name them.
    // Its cursor is past the entries: a delta replay with nothing in it, then the snapshot.
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 })
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], cancelledClientMessageIds: [a], droppedClientMessageIds: [d] })
    vi.runAllTimers()
    expect(bubbleOf(a)).toBeUndefined()
    expect(bubbleOf(d)!.notSent).toBe('start_failed')
    expect(queueIds()).toEqual([])
    // #9793: the snapshot's dropped ids do not say why, so no notice names either one.
    expect(notices()).toHaveLength(0)
  })

  it('a snapshot naming each dropped id\'s reason: refused is marked with no notice, start_failed is marked with one notice (#9981)', () => {
    boot()
    const r = queueFollowUp('refused while away', 1)
    const f = queueFollowUp('never started while away', 2)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 })
    const snapshot = {
      type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
      droppedClientMessageIds: [r, f],
      droppedNotSent: [{ clientMessageId: r, reason: 'refused' }, { clientMessageId: f, reason: 'start_failed' }],
    }
    send(snapshot)
    vi.runAllTimers()
    expect(bubbleOf(r)!.notSent).toBe('refused')
    expect(bubbleOf(f)!.notSent).toBe('start_failed')
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started while away\u201d'])
    // a repeated snapshot does not add a second notice
    send(snapshot)
    vi.runAllTimers()
    expect(notices()).toHaveLength(1)
  })

  it('a legacy snapshot followed by a named one after a daemon upgrade: refused is corrected, start_failed gets its one notice (#9981)', () => {
    boot()
    const r = queueFollowUp('refused while away', 1)
    const f = queueFollowUp('never started while away', 2)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 })
    const base = { type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], droppedClientMessageIds: [r, f] }
    send(base)
    vi.runAllTimers()
    expect(bubbleOf(r)!.notSent).toBe('start_failed')
    expect(notices()).toHaveLength(0)
    const named = { ...base, droppedNotSent: [{ clientMessageId: r, reason: 'refused' }, { clientMessageId: f, reason: 'start_failed' }] }
    send(named)
    vi.runAllTimers()
    send(named)
    vi.runAllTimers()
    expect(bubbleOf(r)!.notSent).toBe('refused')
    expect(bubbleOf(f)!.notSent).toBe('start_failed')
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started while away\u201d'])
  })

  it('a Stop and a start failure in one rebuild: a notice for each, saying its own reason (#9793)', () => {
    boot({ fresh: true })
    rebuild([
      ...base(),
      userEntry('failed', 'start failed', 3, 'start_failed'),
      userEntry('stopped', 'by a Stop', 4, 'interrupted'),
    ])
    expect(notices().map((n) => n.content)).toEqual([
      'Not sent \u2014 the session could not send 1 queued message: \u201cstart failed\u201d',
      'Not sent \u2014 Stop discarded 1 queued message: \u201cby a Stop\u201d',
    ])
    expect(bubbleOf('failed')!.notSent).toBe('start_failed')
  })

  it('Cancel racing Stop, the Stop first: the pressing page ends as a rebuilt page does (marked, one notice)', () => {
    boot()
    const a = queueFollowUp('racing', 1)
    expect(useConnectionStore.getState().sendCancelQueued(a, SID)).toBe('sent')
    stop([a])
    expect(bubbleOf(a)!.notSent).toBe('interrupted')
    expect(bubbleOf(a)!.content).toBe('racing')
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 1 queued message: \u201cracing\u201d'])
    const pressing = ids().filter((x) => x === a || x.startsWith('queue-discarded-')).length
    rebuild([...base(), userEntry(a, 'racing', 3, 'interrupted')], SID, [{ clientMessageId: a, reason: 'interrupted' }])
    expect(ids().filter((x) => x === a || x.startsWith('queue-discarded-')).length).toBe(pressing)
    expect(bubbleOf(a)!.notSent).toBe('interrupted')
  })

  it('Cancel racing Stop, the cancel first: gone on the pressing page and after a rebuild; a late Stop frame for it does not bring it back', () => {
    boot()
    const a = queueFollowUp('cancel wins', 1)
    expect(useConnectionStore.getState().sendCancelQueued(a, SID)).toBe('sent')
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: a, queueLength: 0, reason: 'cancelled' })
    expect(bubbleOf(a)).toBeUndefined()
    rebuild([...base()], SID, [{ clientMessageId: a, reason: 'cancelled' }], { cancelledClientMessageIds: [a] })
    expect(bubbleOf(a)).toBeUndefined()
    expect(notices()).toHaveLength(0)
  })

  it('a follow-up that ran is an ordinary bubble: no mark, no entry', () => {
    boot({ fresh: true })
    rebuild([...base(), userEntry('ran', 'sent and answered', 3), replyEntry('r2', 'done', 4)])
    expect(bubbleOf('ran')!.notSent).toBeUndefined()
    expect(queueIds()).toEqual([])
  })
})

describe('a cold reload of a running turn with two queued follow-ups (#9825)', () => {
  it('has no waiting row to misplace: the daemon replays no placeholder, the follow-ups are queued entries in order, and the turn reads as busy', () => {
    boot({ fresh: true })
    // The daemon's frames for a page with nothing: the held turn, then both follow-ups recorded
    // when they were admitted, then the snapshot that says the queue still holds them.
    send({ type: 'session_switched', sessionId: SID, name: SID, cwd: '/tmp' })
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: 3 })
    for (const e of [userEntry('u-hold', 'hold the turn', 1), userEntry('q1', 'follow-up one', 2), userEntry('q2', 'follow-up two', 3)]) {
      send({ ...e, sessionId: SID })
    }
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 })
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: ['q1', 'q2'], queueLength: 2, recentlyDequeued: [] })
    vi.runAllTimers()
    // No `thinking` row exists on a cold load: the optimistic waiting row is made by the page that
    // sent the turn, and a reasoning stream is only replayed once it has closed. So there is no row
    // that could land below the follow-ups; this pins that nothing synthesises one in the wrong place.
    expect(session().messages.filter((m) => m.type === 'thinking')).toEqual([])
    expect(ids()).toEqual(['u-hold', 'q1', 'q2'])
    expect(queueIds()).toEqual(['q1', 'q2'])

    // A reasoning stream that opens AFTER the reload is a live row in arrival order, as it is
    // for a page that never reloaded: it follows the follow-ups the daemon already held.
    send({ type: 'stream_start', sessionId: SID, messageId: 'think-1', kind: 'thinking' })
    send({ type: 'stream_delta', sessionId: SID, messageId: 'think-1', delta: 'working' })
    vi.runAllTimers()
    expect(ids().slice(0, 3)).toEqual(['u-hold', 'q1', 'q2'])
  })
})
