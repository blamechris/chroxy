/**
 * #9800 — a message the page showed as Queued because it believed a turn was running, which the
 * daemon dispatched at once (the turn had just failed, so nothing was busy) and whose dispatch
 * failed at once, must not keep its Queued badge. The daemon never queued it, so no
 * `message_queued` / `message_dequeued` exists for it: its own `input_ack` (delivery
 * `dispatch_started`) is the word the page gets, and the failure follows as an error row.
 *
 * Real store, real `handleMessage` (the shared store-core dispatch), the frames the daemon sends
 * for such a message (pinned on the daemon side in input-dispatch-fails-at-once-frames.test.js).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { ChatMessage } from '@chroxy/store-core'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const ctx = { url: 'wss://t' } as never

function seedBelievedBusy() {
  useConnectionStore.setState({
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r1',
        messages: [{ id: 'r1', type: 'response', content: 'working', timestamp: 1 }] as ChatMessage[],
      } as SessionState,
    },
  } as never)
}

/** What the page does for a send while it believes a turn is running: the bubble and the optimistic Queued entry. */
function sendWhileBelievedBusy(id: string, text: string) {
  useConnectionStore.setState((st) => {
    const ss = st.sessionStates.s1!
    return {
      sessionStates: {
        ...st.sessionStates,
        s1: {
          ...ss,
          messages: [...ss.messages, { id, type: 'user_input', content: text, timestamp: 2 } as ChatMessage],
          queuedMessages: [...(ss.queuedMessages ?? []), { clientMessageId: id, text, queuedAt: 2, status: 'pending' as const }],
        },
      },
    }
  })
}

const session = () => useConnectionStore.getState().sessionStates.s1!
const queuedIds = () => (session().queuedMessages ?? []).map((q) => q.clientMessageId)
const ackFrame = (id: string, status: string, delivery: string) => ({
  type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe: false, dedupScope: 'process', acceptedAt: 5,
})
const errorRow = { type: 'message', sessionId: 's1', messageType: 'error', content: 'ACP agent error: ACP connection closed', timestamp: 6 }

afterEach(() => {
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('a Queued badge the daemon never backed (#9800)', () => {
  it('the issue sequence: dispatched and failed at once, no badge, the text kept, then the error row', () => {
    seedBelievedBusy()
    sendWhileBelievedBusy('second', 'second message')
    expect(queuedIds()).toEqual(['second'])

    // The frames the daemon sends for it, in order: its acknowledgement as dispatched, then the failure.
    handleMessage(ackFrame('second', 'accepted', 'dispatch_started'), ctx)
    expect(queuedIds()).toEqual([])
    handleMessage(errorRow, ctx)

    const bubble = session().messages.find((m) => m.id === 'second')
    expect(bubble?.content).toBe('second message')
    expect(bubble?.notSent).toBeUndefined()
    const order = session().messages.map((m) => m.id)
    expect(order.indexOf('second')).toBeLessThan(order.length - 1)
    expect(session().messages[session().messages.length - 1]!.content).toContain('ACP connection closed')
  })

  it('through the store\'s own send action: the optimistic Queued entry exists before the acknowledgement, which then clears it', () => {
    seedBelievedBusy()
    const socket = { readyState: 1, send: vi.fn() }
    useConnectionStore.setState({ socket, sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }] } as never)
    expect(useConnectionStore.getState().sendInput('second message', undefined, { clientMessageId: 'second' })).toBe('sent')
    expect(socket.send).toHaveBeenCalledTimes(1)
    expect(session().queuedMessages).toMatchObject([{ clientMessageId: 'second', status: 'pending' }])

    handleMessage(ackFrame('second', 'accepted', 'dispatch_started'), ctx)
    handleMessage(errorRow, ctx)

    expect(queuedIds()).toEqual([])
    expect(session().messages.find((m) => m.id === 'second')?.content).toBe('second message')
    expect(session().messages[session().messages.length - 1]!.content).toContain('ACP connection closed')
  })

  it('a message the daemon really queued keeps its badge: acknowledged queued, then confirmed', () => {
    seedBelievedBusy()
    sendWhileBelievedBusy('q1', 'wait for the turn')
    handleMessage(ackFrame('q1', 'queued', 'queued'), ctx)
    handleMessage({ type: 'message_queued', sessionId: 's1', clientMessageId: 'q1', text: 'wait for the turn', queueLength: 1 }, ctx)
    expect(queuedIds()).toEqual(['q1'])
  })

  it('two sends, the first queued and flushed, the second dispatched at once: each leaves by its own frame', () => {
    seedBelievedBusy()
    sendWhileBelievedBusy('first', 'one')
    sendWhileBelievedBusy('second', 'two')
    handleMessage(ackFrame('second', 'accepted', 'dispatch_started'), ctx)
    expect(queuedIds()).toEqual(['first'])
    handleMessage({ type: 'message_dequeued', sessionId: 's1', clientMessageId: 'first', queueLength: 0, reason: 'cancelled' }, ctx)
    expect(queuedIds()).toEqual([])
    // #9824: a follow-up cancelled while queued disappears everywhere, so only the dispatched one remains.
    expect(session().messages.filter((m) => m.type === 'user_input').map((m) => m.content)).toEqual(['two'])
  })
})

describe('a message the daemon refused is marked on its bubble (#9844)', () => {
  const refusal = { ...ackFrame('second', 'rejected', 'not_dispatched'), reason: 'connection_not_authorized' }
  const userBubbles = () => session().messages.filter((m) => m.type === 'user_input').map((m) => [m.id, m.content, m.notSent])

  it('refused and not retry-safe: no Queued badge, the text kept, the bubble reads not sent', () => {
    seedBelievedBusy()
    sendWhileBelievedBusy('second', 'second message')
    handleMessage(refusal, ctx)
    expect(queuedIds()).toEqual([])
    expect(userBubbles()).toEqual([['second', 'second message', 'refused']])
  })

  it('a message dispatched normally carries no such mark', () => {
    seedBelievedBusy()
    sendWhileBelievedBusy('second', 'second message')
    handleMessage(ackFrame('second', 'accepted', 'dispatch_started'), ctx)
    expect(userBubbles()).toEqual([['second', 'second message', undefined]])
  })
})
