/**
 * #9699 — a session that stays selected must save when a message CHANGES without the
 * message count changing (a bubble marked "Not sent", an edited or streamed message).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useConnectionStore } from './connection'
import { createEmptySessionState } from './utils'
import { loadSessionMessages, _resetForTesting as resetPersistence } from './persistence'
import type { SessionState } from './types'

const SID = 's9699'
const bubble = (extra: Record<string, unknown> = {}) =>
  ({ id: 'u1', type: 'user_input', content: 'hello', timestamp: 1, ...extra }) as never

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  resetPersistence()
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: { [SID]: { ...createEmptySessionState(), messages: [] } as SessionState },
  })
})
afterEach(() => {
  vi.useRealTimers()
  resetPersistence()
  localStorage.clear()
})

const setMessages = (messages: unknown[]) =>
  useConnectionStore.setState((s) => ({
    sessionStates: { ...s.sessionStates, [SID]: { ...s.sessionStates[SID]!, messages: messages as never } as SessionState },
  }))

describe('save on content change at constant length', () => {
  it('persists a bubble marked Not sent while the session stays selected', () => {
    setMessages([bubble()])
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages(SID)[0]).not.toHaveProperty('notSent')
    setMessages([bubble({ notSent: 'interrupted' })])
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages(SID)[0]).toMatchObject({ notSent: 'interrupted' })
  })

  it('persists an edited message of the same count', () => {
    setMessages([bubble()])
    vi.advanceTimersByTime(600)
    setMessages([bubble({ content: 'edited' })])
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages(SID)[0]).toMatchObject({ content: 'edited' })
  })

  it('does not write for an update that leaves the messages array untouched', () => {
    setMessages([bubble()])
    vi.advanceTimersByTime(600)
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    useConnectionStore.setState({ connectionPhase: 'connected' })
    vi.advanceTimersByTime(600)
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('messages_'))).toHaveLength(0)
    spy.mockRestore()
  })
})

describe('pruning of the remembered message arrays', () => {
  it('a removed session is pruned, and the same array saves again when it comes back', () => {
    const msgs = [bubble()]
    setMessages(msgs)
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages(SID)).toHaveLength(1)
    useConnectionStore.setState({ sessionStates: {} })
    localStorage.clear()
    // Re-added with the identical array reference: only a pruned entry saves again.
    useConnectionStore.setState({
      sessionStates: { [SID]: { ...createEmptySessionState(), messages: msgs as never } as SessionState },
    })
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages(SID)).toHaveLength(1)
  })
})
