/**
 * #9793 — when the agent exits or fails to start with follow-ups queued, the daemon sends
 * `message_dequeued { reason: 'cancelled', notSentReason: 'start_failed' }` for each. The
 * dashboard answers with ONE "Not sent" notice naming every one (text from its own queue
 * model), saying why in words that are true; the person's own cancel just disappears.
 * Real store, real `handleMessage` (the shared store-core dispatch).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ChatMessage } from '@chroxy/store-core'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

function seed(queued: Array<{ id: string; text: string }>) {
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket,
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r1',
        messages: [
          { id: 'r1', type: 'response', content: 'working', timestamp: 1 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 2 + i }) as ChatMessage),
        ],
        queuedMessages: queued.map((q, i) => ({
          clientMessageId: q.id, text: q.text, queuedAt: 2 + i, status: 'confirmed' as const,
        })),
      } as SessionState,
    },
  } as never)
}

const dequeue = (id: string, extra: Record<string, unknown>, queueLength = 0) =>
  handleMessage({ type: 'message_dequeued', sessionId: 's1', clientMessageId: id, queueLength, reason: 'cancelled', ...extra }, { url: 'wss://t' } as never)

const session = () => useConnectionStore.getState().sessionStates.s1!
const notices = () => session().messages.filter((m) => m.id.startsWith('queue-discarded-'))

afterEach(() => {
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('the agent exited with follow-ups queued (#9793)', () => {
  it('one notice names both messages and says why; the bubbles stay, marked; the queue is empty', () => {
    seed([{ id: 'q1', text: 'first follow-up' }, { id: 'q2', text: 'second follow-up' }])
    dequeue('q1', { notSentReason: 'start_failed' }, 1)
    dequeue('q2', { notSentReason: 'start_failed' }, 0)
    const n = notices()
    expect(n).toHaveLength(1)
    expect(n[0]!.type).toBe('system')
    expect(n[0]!.content).toBe('Not sent — the session could not send 2 queued messages: “first follow-up”, “second follow-up”')
    expect(n[0]!.content).not.toMatch(/stop/i)
    expect(session().messages.filter((m) => m.type === 'user_input').map((m) => [m.id, m.notSent])).toEqual([
      ['q1', 'start_failed'], ['q2', 'start_failed'],
    ])
    expect(session().queuedMessages).toHaveLength(0)
  })

  it('a second client that only mirrors the queue gets the same notice', () => {
    // Another page: it never typed these, it holds them from message_queued echoes.
    seed([{ id: 'q1', text: 'typed elsewhere' }])
    dequeue('q1', { notSentReason: 'start_failed' })
    expect(notices()[0]!.content).toBe('Not sent — the session could not send 1 queued message: “typed elsewhere”')
  })

  it('the owner cancelling one queued message gives no notice, and the bubble goes', () => {
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }])
    dequeue('q1', { notSentReason: 'cancelled' }, 1)
    expect(notices()).toHaveLength(0)
    expect(session().messages.map((m) => m.id)).toEqual(['r1', 'q2'])
  })

  it('an older daemon (no notSentReason) and an unknown reason behave as before: no notice, bubble removed', () => {
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }])
    dequeue('q1', {}, 1)
    dequeue('q2', { notSentReason: 'something-new' }, 0)
    expect(notices()).toHaveLength(0)
    expect(session().messages.map((m) => m.id)).toEqual(['r1'])
  })
})
