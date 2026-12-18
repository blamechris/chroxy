/**
 * #9734 — a follow-up the server discarded while the page was offline must not
 * keep its "Queued" badge after the reconnect. Real store, real `handleMessage`
 * (the shared store-core dispatch), with the frames a real reconnect delivers:
 * the live `message_dequeued` deltas are NOT among them (they are transient);
 * the `outgoing_queue_snapshot` sent on subscribe is.
 */
import { describe, it, expect, afterEach } from 'vitest'
import type { ChatMessage } from '@chroxy/store-core'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const ctx = { url: 'wss://t' } as never

function seedBusy() {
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

/** A follow-up the page sent mid-turn: the optimistic bubble, then the server's acknowledgement. */
function sendFollowUp(id: string, text: string, queueLength = 1) {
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
  handleMessage({ type: 'message_queued', sessionId: 's1', clientMessageId: id, text, queueLength }, ctx)
}

const session = () => useConnectionStore.getState().sessionStates.s1!
const notices = () => session().messages.filter((m) => m.id.startsWith('queue-discarded-'))
const snapshot = (queued: string[], recentlyDequeued: Array<{ clientMessageId: string; reason: string }> = []) =>
  handleMessage(
    { type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: queued, queueLength: queued.length, recentlyDequeued },
    ctx,
  )

afterEach(() => {
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('Queued follow-ups after a reconnect (#9734)', () => {
  it('the issue sequence: queued, offline, the server interrupts, reconnect: no badge and the Stop notice', () => {
    seedBusy()
    sendFollowUp('q1', 'run the migration')
    expect(session().queuedMessages).toHaveLength(1)
    // (offline: the server's message_dequeued{interrupted} never arrives)
    snapshot([], [{ clientMessageId: 'q1', reason: 'interrupted' }])
    expect(session().queuedMessages).toHaveLength(0)
    expect(notices().map((n) => n.content)).toEqual(['Not sent — Stop discarded 1 queued message: “run the migration”'])
    // The text stays readable in the transcript.
    expect(session().messages.some((m) => m.id === 'q1' && m.content === 'run the migration')).toBe(true)
    expect(session().messages.find((m) => m.id === 'q1')?.notSent).toBe('interrupted') // #9795
  })

  it('shows what a Stop shows while connected', () => {
    seedBusy()
    sendFollowUp('q1', 'run the migration')
    handleMessage({ type: 'message_dequeued', sessionId: 's1', clientMessageId: 'q1', queueLength: 0, reason: 'interrupted' }, ctx)
    const live = notices().map((n) => n.content)
    seedBusy()
    sendFollowUp('q1', 'run the migration')
    snapshot([], [{ clientMessageId: 'q1', reason: 'interrupted' }])
    expect(notices().map((n) => n.content)).toEqual(live)
  })

  it('a follow-up the server still holds keeps its Queued badge', () => {
    seedBusy()
    sendFollowUp('q1', 'still waiting')
    snapshot(['q1'])
    expect(session().queuedMessages.map((q) => q.clientMessageId)).toEqual(['q1'])
    expect(notices()).toHaveLength(0)
  })

  it('two follow-ups, one discarded and one kept', () => {
    seedBusy()
    sendFollowUp('q1', 'discarded one')
    sendFollowUp('q2', 'kept one', 2)
    snapshot(['q2'], [{ clientMessageId: 'q1', reason: 'interrupted' }])
    expect(session().queuedMessages.map((q) => q.clientMessageId)).toEqual(['q2'])
    expect(notices().map((n) => n.content)).toEqual(['Not sent — Stop discarded 1 queued message: “discarded one”'])
  })

  it('a follow-up the page sent that the server never received is not marked discarded', () => {
    seedBusy()
    useConnectionStore.setState((st) => {
      const ss = st.sessionStates.s1!
      return {
        sessionStates: {
          ...st.sessionStates,
          s1: { ...ss, queuedMessages: [{ clientMessageId: 'p1', text: 'typed while offline', queuedAt: 3, status: 'pending' as const }] },
        },
      }
    })
    snapshot([])
    expect(session().queuedMessages.map((q) => q.clientMessageId)).toEqual(['p1'])
    expect(notices()).toHaveLength(0)
  })

  it('a reconnect with nothing queued changes nothing', () => {
    seedBusy()
    const before = session()
    snapshot([])
    expect(session()).toBe(before)
  })
})
