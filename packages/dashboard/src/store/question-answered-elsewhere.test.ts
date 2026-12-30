/**
 * #9582 -- a question answered on ANOTHER client.
 *
 * Two clients watch one session. Client B answers; the server broadcasts
 * `permission_resolved { toolUseId, decision: 'answered', reason: 'answered', answer }`
 * to every viewer. This client (A) never sent anything, so its card was still
 * waiting with live buttons. It must read answered, with B's answer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setStore, handleMessage, setConnectionContext } from './message-handler'
import type { ConnectionState } from './types'

function createMockStore(initialState: Partial<ConnectionState>) {
  let state = { settleChatOpenError: () => false, ...initialState } as ConnectionState
  return {
    getState: () => state,
    setState: (
      updater:
        | Partial<ConnectionState>
        | ((s: ConnectionState) => Partial<ConnectionState>),
    ) => {
      state = { ...state, ...(typeof updater === 'function' ? updater(state) : updater) }
    },
  }
}

const mockCtx = {
  url: 'wss://test',
  token: 'test-token',
  isReconnect: false,
  silent: false,
  socket: {} as WebSocket,
}

const card = (over: Record<string, unknown> = {}) => ({
  id: 'q1',
  type: 'prompt',
  content: 'Push test?',
  toolUseId: 'ask-1',
  options: [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }],
  timestamp: 1,
  ...over,
})

const answeredFrame = (over: Record<string, unknown> = {}) => ({
  type: 'permission_resolved',
  toolUseId: 'ask-1',
  decision: 'answered',
  reason: 'answered',
  resolvedBy: { kind: 'user' },
  answer: 'Yes',
  sessionId: 'sess-1',
  ...over,
})

describe('a question answered on another client (#9582)', () => {
  let store: ReturnType<typeof createMockStore>
  const messages = () =>
    (store.getState().sessionStates['sess-1'] as unknown as { messages: Array<Record<string, unknown>> }).messages
  const at = (i: number) => messages()[i] as Record<string, unknown>
  const seed = (msgs: Array<Record<string, unknown>>) => {
    store = createMockStore({
      activeSessionId: 'sess-1',
      messages: [],
      addServerError: vi.fn(),
      sessionNotifications: [],
      sessionStates: { 'sess-1': { messages: msgs } } as unknown as ConnectionState['sessionStates'],
    })
    setStore(store as never)
    setConnectionContext(mockCtx as never)
  }

  beforeEach(() => {
    seed([card(), card({ id: 'q2', toolUseId: 'ask-2', content: 'Other question?' })])
  })

  it('the waiting card reads answered with the other client\'s answer; other cards are untouched', () => {
    handleMessage(answeredFrame())
    const m = at(0)
    const other = at(1)
    expect(m.answered).toBe('Yes')
    expect(m.answerConfirmed).toBe(true)
    expect(typeof m.answeredAt).toBe('number')
    expect(other.answered).toBeUndefined()
  })

  it('a multi-question answer is recorded as the answering client records it: summary plus map', () => {
    handleMessage(answeredFrame({ answer: 'ignored summary', answers: { 'Push test?': 'Yes', 'Which?': ['A', 'B'] } }))
    const m = at(0)
    expect(m.answered).toBe('Push test?: Yes | Which?: A, B')
    expect(m.answeredAnswers).toEqual({ 'Push test?': 'Yes', 'Which?': ['A', 'B'] })
  })

  it('the echo to the answering client changes nothing it shows', () => {
    seed([card({ answered: 'Yes', answeredAt: 5 })])
    handleMessage(answeredFrame())
    const m = at(0)
    expect(m.answered).toBe('Yes')
    expect(m.answeredAt).toBe(5)
    expect(m.answerConfirmed).toBe(true)
  })

  it('the answer that landed wins over this client\'s losing concurrent answer, and a later QUESTION_NOT_DELIVERED does not retract it', () => {
    seed([card({ answered: 'No', answeredAt: 5 })])
    handleMessage(answeredFrame())
    handleMessage({ type: 'error', requestId: null, code: 'QUESTION_NOT_DELIVERED', message: 'Your answer was not delivered', toolUseId: 'ask-1', sessionId: 'sess-1', fatal: false })
    const m = at(0)
    expect(m.answered).toBe('Yes')
    expect(m.answerConfirmed).toBe(true)
    expect(store.getState().addServerError).not.toHaveBeenCalled()
  })

  it('replaces a "not delivered" verdict that arrived first', () => {
    seed([card({ answered: '(not delivered)' })])
    handleMessage(answeredFrame())
    expect(at(0).answered).toBe('Yes')
  })

  it('finds the card in the flat messages when no session state holds it', () => {
    store.setState({
      sessionStates: {} as ConnectionState['sessionStates'],
      messages: [card()] as unknown as ConnectionState['messages'],
    })
    handleMessage(answeredFrame())
    expect((store.getState().messages[0] as unknown as Record<string, unknown>).answered).toBe('Yes')
  })
})
