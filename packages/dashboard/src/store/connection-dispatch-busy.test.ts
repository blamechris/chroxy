import { it, expect, vi, afterEach } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import { inputBarBusyProps } from '../lib/session-busy'

const receive = (msg: Record<string, unknown>) => handleMessage(msg, { url: 'wss://test' } as never)
const state = () => useConnectionStore.getState().sessionStates.s1!
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, activeSessionId: null, sessionStates: {} })
})

for (const ending of ['agent_idle', 'session_activity']) {
  it(`dispatch agent_busy keeps Stop after the real pending timer, then ${ending} clears it`, () => {
    vi.useFakeTimers()
    useConnectionStore.setState({
      socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket,
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'Test', provider: 'claude-sdk' }] as never,
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: true } },
    })
    expect(useConnectionStore.getState().sendInput('go')).toBe('sent')
    expect(state().streamingMessageId).toBe('pending')
    receive({ type: 'agent_busy', sessionId: 's1' })
    expect(state().isIdle).toBe(false)
    vi.advanceTimersByTime(5000)
    expect(state().streamingMessageId).toBeNull()
    expect(state().isIdle).toBe(false)
    expect(inputBarBusyProps(state())).toEqual({ isStreaming: false, isBusy: true })
    receive({ type: 'session_stopped', sessionId: 's1' })
    receive({ type: ending, sessionId: 's1', isBusy: false, lastCost: null })
    expect(state().isIdle).toBe(true)
    expect(inputBarBusyProps(state())).toEqual({ isStreaming: false, isBusy: false })
  })
}

// A preparation refusal is private to its sender. Watchers are idled by the
// server's true-state list even though no result/stopped/error was emitted.
it('a watching client becomes idle on the list after silent preparation refusal', () => {
  useConnectionStore.setState({
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 'Test', provider: 'claude-byok', isBusy: false }] as never,
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: true } },
  })
  receive({ type: 'session_activity', sessionId: 's1', isBusy: true, lastCost: null })
  receive({ type: 'agent_busy', sessionId: 's1' })
  expect(state().isIdle).toBe(false)
  receive({ type: 'session_list', sessions: [{ sessionId: 's1', name: 'Test', provider: 'claude-byok', isBusy: false }] })
  expect(state().isIdle).toBe(true)
  expect(inputBarBusyProps(state())).toEqual({ isStreaming: false, isBusy: false })
})
