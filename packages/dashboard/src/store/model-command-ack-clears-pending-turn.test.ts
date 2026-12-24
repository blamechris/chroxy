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
