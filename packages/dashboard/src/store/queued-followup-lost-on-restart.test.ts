/**
 * #9802 — a follow-up still queued when the daemon restarted. The restarted daemon has
 * marked its history entry "not sent" (reason `start_failed`, the mark of a follow-up it
 * could not send) and names it in the queue snapshot's dropped lists; the record of how
 * follow-ups left the queue is empty. Through the real dashboard store and message
 * handler, in the daemon's real frame order: the page that held the bubble, a page that
 * never saw it, and a follow-up that ran before the restart (never "Not sent").
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useConnectionStore } from './connection'
import { _testMessageHandler, clearDeltaBuffers, clearPermissionSplits, resetReplayFlags } from './message-handler'
import { createEmptySessionState } from './utils'
import type { SessionState } from './types'

const SID = 's1'
type Frame = Record<string, unknown>

function boot(queued: Array<{ id: string; text: string }> = []) {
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
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 3 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 3 + i, status: 'confirmed' as const })),
      } as SessionState,
    },
  } as never)
  _testMessageHandler.setContext({ url: 'ws://x', token: 't', isReconnect: false, silent: false, socket } as never)
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never)
const session = () => useConnectionStore.getState().sessionStates[SID]!
const notices = () => session().messages.filter((m) => m.id.startsWith('queue-discarded-')).map((n) => n.content)
const rows = (text: string) => session().messages.filter((m) => m.type === 'user_input' && m.content === text)

const entry = (id: string, text: string, seq: number, notSentReason?: string): Frame =>
  ({ type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq, ...(notSentReason ? { notSentReason } : {}) })
const base = (): Frame[] => [
  { type: 'message', messageType: 'user_input', messageId: 'u-hold', content: 'hold the turn', timestamp: 1, historySeq: 1 },
  { type: 'message', messageType: 'response', messageId: 'r-hold', content: 'WAITING', timestamp: 2, historySeq: 2 },
]

/** The frames a restarted daemon sends on reconnect: the replay, then the snapshot (record empty). */
function reconnectAfterRestart(history: Frame[], fullHistory: boolean, dropped: string[], reason = 'start_failed') {
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' })
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] })
  send({ type: 'history_replay_start', sessionId: SID, fullHistory, truncated: false, latestSeq: history.length })
  for (const e of history) {
    send({ ...e, sessionId: SID })
    if (e.messageType === 'response') send({ type: 'agent_idle', sessionId: SID })
  }
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: history.length })
  send({
    type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
    ...(dropped.length ? { droppedClientMessageIds: dropped, droppedNotSent: dropped.map((id) => ({ clientMessageId: id, reason })) } : {}),
  })
  vi.runAllTimers()
}

const NOT_SENT = (t: string) => `Not sent — the session could not send 1 queued message: “${t}”`

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('a follow-up still queued when the daemon restarted (#9802), dashboard', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay'

    it(`(${mode}) the page that held it: no Queued badge, the bubble marked, ONE notice with its text, not repeated by a second reconnect`, () => {
      boot([{ id: 'q1', text: 'lost across restart' }])
      const history = [...base(), entry('q1', 'lost across restart', 3, 'start_failed')]
      reconnectAfterRestart(history, fullHistory, ['q1'])
      expect(session().queuedMessages).toHaveLength(0)
      expect(rows('lost across restart')).toHaveLength(1)
      expect(rows('lost across restart')[0]!.notSent).toBe('start_failed')
      expect(notices()).toEqual([NOT_SENT('lost across restart')])
      reconnectAfterRestart(history, fullHistory, ['q1'])
      expect(notices()).toEqual([NOT_SENT('lost across restart')])
      expect(rows('lost across restart')).toHaveLength(1)
    })
  }

  it('a page that never saw it (a fresh load) is told from the replay alone: the marked bubble and one notice', () => {
    boot()
    reconnectAfterRestart([...base(), entry('q1', 'sent from another device', 3, 'start_failed')], true, ['q1'])
    expect(rows('sent from another device')[0]!.notSent).toBe('start_failed')
    expect(notices()).toEqual([NOT_SENT('sent from another device')])
  })

  it('a follow-up that ran before the restart is never "Not sent": no mark, no notice, no badge', () => {
    boot([{ id: 'q1', text: 'it ran' }])
    reconnectAfterRestart([...base(), entry('q1', 'it ran', 3), { type: 'message', messageType: 'response', messageId: 'r2', content: 'done', timestamp: 4, historySeq: 4 }], false, [])
    expect(session().queuedMessages).toHaveLength(0)
    expect(rows('it ran')[0]!.notSent).toBeUndefined()
    expect(notices()).toHaveLength(0)
  })
})

// #10063 — the restart's own reason: the daemon marks it `daemon_restarted`, and the notice says so.
const RESTARTED = (t: string) => `Not sent \u2014 the daemon restarted before 1 queued message could be sent: \u201c${t}\u201d`

describe('a follow-up still queued when the daemon restarted names the restart (#10063), dashboard', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay'

    it(`(${mode}) the bubble is marked daemon_restarted with ONE notice saying the daemon restarted, not repeated`, () => {
      boot([{ id: 'q1', text: 'lost across restart' }])
      const history = [...base(), entry('q1', 'lost across restart', 3, 'daemon_restarted')]
      reconnectAfterRestart(history, fullHistory, ['q1'], 'daemon_restarted')
      expect(session().queuedMessages).toHaveLength(0)
      expect(rows('lost across restart')[0]!.notSent).toBe('daemon_restarted')
      expect(notices()).toEqual([RESTARTED('lost across restart')])
      reconnectAfterRestart(history, fullHistory, ['q1'], 'daemon_restarted')
      expect(notices()).toEqual([RESTARTED('lost across restart')])
    })
  }

  it('a client meeting a reason it does not know still marks the bubble not sent and throws nothing', () => {
    boot()
    reconnectAfterRestart([...base(), entry('q1', 'from the future', 3, 'some_future_reason')], true, ['q1'], 'some_future_reason')
    expect(rows('from the future')[0]!.notSent).toBeDefined()
  })
})
