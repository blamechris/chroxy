/**
 * #9912 — a typed `/model <id>` in a Claude Code session is applied by the daemon itself and never
 * starts a turn: it is acknowledged `accepted` with delivery `not_dispatched`. The page faked a turn
 * when it sent it (thinking row, streamingMessageId 'pending', pendingClientMessageId, and
 * busyReason 'turn' when the server had told it a reason). No stream_start or agent_idle follows,
 * so the acknowledgement is what retires that turn; before, the thinking row stayed until the
 * 5 s safety net and busyReason stayed 'turn' after it.
 *
 * Real store, real `sendInput`, real `handleMessage` (the shared store-core dispatch).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const ctx = { url: 'wss://t' } as never

const session = () => useConnectionStore.getState().sessionStates.s1!

function seedIdle(extra: Partial<SessionState> = {}) {
  const socket = { readyState: 1, send: vi.fn() }
  useConnectionStore.setState({
    socket,
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }],
    sessionStates: {
      s1: { ...createEmptySessionState(), isIdle: true, busyReason: null, backgroundShellCount: 0, ...extra } as SessionState,
    },
  } as never)
  return socket
}

const ack = (id: string, status: string, delivery: string, extra: Record<string, unknown> = {}) => ({
  type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe: false,
  dedupScope: 'process', acceptedAt: 5, ...extra,
})

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('an applied /model retires the turn the page faked for it (#9912)', () => {
  it('clears the thinking row, the pending ids and busyReason at once, and keeps the message', () => {
    const socket = seedIdle()
    expect(useConnectionStore.getState().sendInput('/model claude-opus-4-1', undefined, { clientMessageId: 'm1' })).toBe('sent')
    expect(socket.send).toHaveBeenCalledTimes(1)
    // What the page wrote optimistically for the send.
    expect(session()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'm1', busyReason: 'turn' })
    expect(session().messages.map((m) => m.id)).toEqual(['m1', 'thinking'])

    // The daemon's frames for an applied /model: the header update, then the acknowledgement.
    handleMessage({ type: 'model_changed', sessionId: 's1', model: 'claude-opus-4-1' }, ctx)
    handleMessage(ack('m1', 'accepted', 'not_dispatched', {
      reason: 'model_command_applied', message: 'Model set to claude-opus-4-1 for this session. The next turn uses it.',
    }), ctx)

    // No timer has run: the acknowledgement alone did it.
    expect(session()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null, busyReason: null, isIdle: true })
    expect(session().messages.map((m) => m.id)).toEqual(['m1'])
    expect(session().messages[0]!.content).toBe('/model claude-opus-4-1')
  })

  it('a session held by a background shell reads background-shells again', () => {
    seedIdle({ busyReason: 'background-shells', backgroundShellCount: 1 })
    // An idle model with only a shell tracked is busy to the composer, so drive the idle-send shape
    // the page writes for a non-busy send directly through sendInput's own optimistic action.
    useConnectionStore.getState().addUserMessage('/model claude-opus-4-1', undefined, { clientMessageId: 'm1' })
    expect(session().busyReason).toBe('turn')
    handleMessage(ack('m1', 'accepted', 'not_dispatched', { reason: 'model_command_applied' }), ctx)
    expect(session().busyReason).toBe('background-shells')
    expect(session().streamingMessageId).toBe(null)
  })

  it('a send the daemon dispatched keeps its faked turn until the stream arrives', () => {
    seedIdle()
    useConnectionStore.getState().sendInput('hello', undefined, { clientMessageId: 'm1' })
    handleMessage(ack('m1', 'accepted', 'dispatch_started'), ctx)
    expect(session()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'm1', busyReason: 'turn' })
    expect(session().messages.some((m) => m.id === 'thinking')).toBe(true)
  })
})

describe('#9912 review: the queued path and the safety net', () => {
  it('queued send while a background shell holds the session busy: the applied ack restores background-shells', () => {
    // The daemon reports an idle model held busy by a tracked shell: the composer queues.
    const socket = seedIdle({ isIdle: false, busyReason: 'background-shells', backgroundShellCount: 1 })
    expect(useConnectionStore.getState().sendInput('/model claude-opus-4-1', undefined, { clientMessageId: 'm1' })).toBe('sent')
    expect(socket.send).toHaveBeenCalledTimes(1)
    // What the queued path wrote: busyReason 'turn' and a pending Queued entry, no faked stream.
    expect(session()).toMatchObject({ busyReason: 'turn', streamingMessageId: null })
    expect(session().queuedMessages.map((q) => [q.clientMessageId, q.status])).toEqual([['m1', 'pending']])

    handleMessage(ack('m1', 'accepted', 'not_dispatched', { reason: 'model_command_applied' }), ctx)
    expect(session().queuedMessages).toEqual([])
    expect(session().busyReason).toBe('background-shells')
    expect(session().messages.map((m) => m.id)).toEqual(['m1'])
  })

  for (const [label, report] of [
    ['agent_busy', { type: 'agent_busy', sessionId: 's1' }],
    ['a session_list reporting busyReason turn', {
      type: 'session_list',
      sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk', cwd: '/tmp', isBusy: true, busyReason: 'turn', backgroundShellCount: 1 }],
    }],
  ] as const) {
    it(`a real turn reported in between (${label}): the stale not-dispatched ack keeps busyReason 'turn'`, () => {
      seedIdle({ isIdle: false, busyReason: 'background-shells', backgroundShellCount: 1 })
      useConnectionStore.getState().sendInput('/model claude-opus-4-1', undefined, { clientMessageId: 'm1' })
      expect(session().busyReason).toBe('turn')
      // Another client starts a real turn before this send is acknowledged.
      handleMessage(report, ctx)
      handleMessage(ack('m1', 'rejected', 'not_dispatched', { retrySafe: true, reason: 'model_command_busy' }), ctx)
      expect(session().queuedMessages).toEqual([])
      expect(session().busyReason).toBe('turn')
    })
  }

  it('a queued send behind a real turn leaves busyReason alone (this send did not write it)', () => {
    seedIdle({ isIdle: false, busyReason: 'turn', backgroundShellCount: 1 })
    useConnectionStore.getState().sendInput('/model claude-opus-4-1', undefined, { clientMessageId: 'm1' })
    handleMessage(ack('m1', 'accepted', 'not_dispatched', { reason: 'model_command_applied' }), ctx)
    expect(session().queuedMessages).toEqual([])
    expect(session().busyReason).toBe('turn')
  })

  it('send A\'s safety net does not clear send B\'s pending turn', () => {
    seedIdle()
    useConnectionStore.getState().sendInput('/model claude-opus-4-1', undefined, { clientMessageId: 'mA' })
    handleMessage(ack('mA', 'accepted', 'not_dispatched', { reason: 'model_command_applied' }), ctx)
    expect(session()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null })

    vi.advanceTimersByTime(1000)
    useConnectionStore.getState().sendInput('hello', undefined, { clientMessageId: 'mB' })
    expect(session()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'mB' })

    // A's timer (armed at t=0) fires at t=5000: B's turn is intact.
    vi.advanceTimersByTime(4000)
    expect(session()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'mB' })
    expect(session().messages.some((m) => m.id === 'thinking')).toBe(true)

    // Control: B's own timer (t=6000) still clears B.
    vi.advanceTimersByTime(1000)
    expect(session()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null })
    expect(session().messages.some((m) => m.id === 'thinking')).toBe(false)
  })
})
