/**
 * #10113 — Stop, then a new send while the CLI restarts. The daemon queues the send behind the
 * CLI start and announces it (`message_queued`), which retires the page's faked working turn;
 * `message_dequeued{flush}` then removes the Queued badge. The working indicator must be back
 * from the flush until the cold child's first `stream_start`.
 *
 * Real store, real `sendInput`, real `handleMessage` (the shared store-core dispatch).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const ctx = { url: 'wss://t' } as never
const send = (frame: Record<string, unknown>) => handleMessage({ sessionId: 's1', ...frame } as never, ctx)
const session = () => useConnectionStore.getState().sessionStates.s1!
const hasThinking = () => session().messages.some((m) => m.id === 'thinking')

it('a server queue id stays a peer item, separate from the local send and its ack (#10138)', () => {
  sendAfterStop('mine')
  const id = `srv-${'a'.repeat(32)}`
  const deliveries = session().inputDeliveries
  send({ type: 'message_queued', clientMessageId: id, text: 'server follow-up', queueLength: 1 })
  expect(session().queuedMessages).toEqual([expect.objectContaining({ clientMessageId: id, status: 'confirmed' })])
  expect(session().queuedMessages[0]?.awaitingTurnStart).toBeUndefined()
  expect(session().streamingMessageId).toBe('pending')
  expect(session().pendingClientMessageId).toBe('mine')
  expect(session().inputDeliveries).toBe(deliveries)
  expect(session().messages.some((m) => m.id === id)).toBe(false) // No local user bubble or its Edit controls.
  send({ type: 'input_ack', clientMessageId: 'mine', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
  expect(session().queuedMessages.map((m) => m.clientMessageId)).toEqual([id])
  expect(useConnectionStore.getState().sendCancelQueued(id)).toBeTruthy()
  send({ type: 'message_dequeued', clientMessageId: id, queueLength: 0, reason: 'cancelled' })
  expect(session().queuedMessages).toEqual([])
  expect(session().messages.some((m) => m.id === 'mine')).toBe(true)
  expect(session().inputDeliveries?.mine?.status).toBe('accepted')
})

/** The page after a Stop: idle session, no turn. Then a send through the real action. */
function sendAfterStop(id = 'mine') {
  const socket = { readyState: 1, send: vi.fn() }
  useConnectionStore.setState({
    socket,
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-cli' }],
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: true, streamingMessageId: null } as SessionState },
  } as never)
  expect(useConnectionStore.getState().sendInput('hello again', undefined, { clientMessageId: id })).toBe('sent')
  expect(session().streamingMessageId).toBe('pending')
}

/** Frames the daemon sends for it: queued, then flushed once the CLI is up. */
function queuedThenFlushed(id = 'mine') {
  send({ type: 'message_queued', clientMessageId: id, text: 'hello again', queueLength: 1 })
  expect(session().streamingMessageId).toBeNull()
  send({ type: 'message_dequeued', clientMessageId: id, queueLength: 0, reason: 'flush' })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('the working indicator across a revival start (#10113)', () => {
  it('stays up from the flush through a long gap until stream_start, then the turn completes', () => {
    sendAfterStop()
    // Real time moves between the send and the flush; the send's own 5s timer must not own the re-armed turn.
    vi.advanceTimersByTime(1000)
    queuedThenFlushed()
    expect(session().queuedMessages ?? []).toEqual([])
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)

    // A cold --resume child takes well over the 5s safety net the original send armed.
    vi.advanceTimersByTime(20_000)
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)

    send({ type: 'stream_start', messageId: 'r1' })
    expect(session().streamingMessageId).toBe('r1')
    expect(session().pendingClientMessageId).toBeNull()
    send({ type: 'stream_delta', messageId: 'r1', delta: 'hi' })
    send({ type: 'stream_end', messageId: 'r1' })
    send({ type: 'result' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('clears on a result with no stream (the child ended the turn)', () => {
    sendAfterStop()
    queuedThenFlushed()
    send({ type: 'result' })
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('clears on agent_idle with no stream, without a placeholder or owner left behind', () => {
    sendAfterStop()
    queuedThenFlushed()
    send({ type: 'agent_idle' })
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  const ack = (id = 'mine') =>
    send({ type: 'input_ack', clientMessageId: id, status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })

  it('an acknowledged send whose turn ends with a result and no stream leaves no placeholder or owner', () => {
    sendAfterStop()
    ack()
    send({ type: 'result' })
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('an acknowledged send whose turn ends with agent_idle and no stream leaves nothing behind', () => {
    sendAfterStop()
    ack()
    send({ type: 'agent_idle' })
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('an unacknowledged send keeps its faked turn through a result, then the send\'s own timer ends it (a daemon that never acks)', () => {
    sendAfterStop()
    send({ type: 'result' })
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    vi.advanceTimersByTime(6000)
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
  })

  it('Stop then send at once: the stopped turn\'s result, agent_idle and session_stopped arrive after the send', () => {
    sendAfterStop()
    send({ type: 'result' })
    send({ type: 'agent_idle' })
    send({ type: 'session_stopped', code: 0 })
    expect(session().streamingMessageId).toBe('pending')
    expect(session().pendingClientMessageId).toBe('mine')
    queuedThenFlushed()
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    vi.advanceTimersByTime(20_000)
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    send({ type: 'stream_start', messageId: 'r1' })
    expect(session().streamingMessageId).toBe('r1')
    send({ type: 'stream_end', messageId: 'r1' })
    send({ type: 'result' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('session_stopped and agent_idle before the echo leave the faked turn for it', () => {
    sendAfterStop()
    send({ type: 'session_stopped', code: 0 })
    send({ type: 'agent_idle' })
    expect(session().streamingMessageId).toBe('pending')
    queuedThenFlushed()
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
  })

  it('a content-bearing bubble that carries the placeholder id is never removed', () => {
    sendAfterStop()
    ack()
    useConnectionStore.setState((st) => ({
      sessionStates: {
        ...st.sessionStates,
        s1: { ...st.sessionStates.s1!, messages: [...st.sessionStates.s1!.messages.filter((m) => m.id !== 'thinking'), { id: 'thinking', type: 'thinking', content: 'reasoning', timestamp: 3 }] },
      },
    }) as never)
    send({ type: 'result' })
    expect(session().messages.some((m) => m.id === 'thinking' && m.content === 'reasoning')).toBe(true)
  })

  it('a thinking bubble with real content survives a result', () => {
    sendAfterStop()
    ack()
    useConnectionStore.setState((st) => ({
      sessionStates: {
        ...st.sessionStates,
        s1: { ...st.sessionStates.s1!, messages: [...st.sessionStates.s1!.messages, { id: 'think-1', type: 'thinking', content: 'reasoning', timestamp: 3 }] },
      },
    }) as never)
    send({ type: 'result' })
    expect(session().messages.some((m) => m.id === 'think-1')).toBe(true)
  })

  it('the send\'s own timer does not clear a turn re-armed in the same millisecond', () => {
    sendAfterStop()
    // No time passes: the flush re-arms at the send's own Date.now().
    queuedThenFlushed()
    vi.advanceTimersByTime(10_000)
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
  })

  it('the send\'s timer still clears its own turn when nothing re-armed it', () => {
    sendAfterStop()
    vi.advanceTimersByTime(6000)
    expect(session().streamingMessageId).toBeNull()
  })

  it('the timer still clears the turn after a thinking stream_start removed the placeholder', () => {
    sendAfterStop()
    send({ type: 'stream_start', messageId: 'th-1', thinking: true })
    vi.advanceTimersByTime(6000)
    expect(session().streamingMessageId).toBeNull()
  })

  it('a re-armed turn whose placeholder a thinking stream_start removed ends with its own Stop, even with the queued ack on record', () => {
    sendAfterStop()
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'hello again', queueLength: 1 })
    send({ type: 'input_ack', clientMessageId: 'mine', status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBe('pending')
    send({ type: 'stream_start', messageId: 'th-1', thinking: true })
    expect(hasThinking()).toBe(false)
    send({ type: 'result' })
    send({ type: 'agent_idle' })
    send({ type: 'session_stopped', code: 0 })
    expect(session().streamingMessageId).toBeNull()
    expect(session().pendingClientMessageId).toBeNull()
  })

  it('clears on a server error during the wait', () => {
    sendAfterStop()
    queuedThenFlushed()
    send({ type: 'server_error', message: 'The CLI failed to start', recoverable: false })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('clears on session_stopped during the wait', () => {
    sendAfterStop()
    queuedThenFlushed()
    send({ type: 'session_stopped', code: 0 })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('a Stop before the flush (interrupted dequeue) leaves no indicator', () => {
    sendAfterStop()
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'hello again', queueLength: 1 })
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'interrupted' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('another client\'s flushed item shows no indicator', () => {
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          isIdle: true,
          messages: [{ id: 'theirs', type: 'user_input', content: 'x', timestamp: 1 }],
          queuedMessages: [{ clientMessageId: 'theirs', text: 'x', queuedAt: 1, status: 'confirmed' }],
        } as SessionState,
      },
    } as never)
    send({ type: 'message_dequeued', clientMessageId: 'theirs', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })
})

/** #10121 — a send made while Stop is still settling: the page still reads the session as busy. */
describe('a send made while Stop settles (#10121)', () => {
  function sendWhileBusy(id = 'mine') {
    const socket = { readyState: 1, send: vi.fn() }
    useConnectionStore.setState({
      socket,
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-cli' }],
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r0' } as SessionState },
    } as never)
    expect(useConnectionStore.getState().sendInput('next', undefined, { clientMessageId: id })).toBe('sent')
    expect(session().queuedMessages?.map((m) => m.clientMessageId)).toEqual([id])
    send({ type: 'message_queued', clientMessageId: id, text: 'next', queueLength: 1 })
    // #10124: a real daemon acks a held send `queued` straight after `message_queued`.
    send({ type: 'input_ack', clientMessageId: id, status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process' })
    expect(session().inputDeliveries?.[id]?.status).toBe('queued')
  }
  const stoppedTurnEnds = () => {
    send({ type: 'result', turnOutcome: 'stopped', interrupted: true })
    send({ type: 'agent_idle' })
    send({ type: 'session_stopped', code: 0 })
  }

  it('stays up from the flush through the CLI start gap until stream_start', () => {
    sendWhileBusy()
    expect(hasThinking()).toBe(false)
    stoppedTurnEnds()
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    vi.advanceTimersByTime(20_000)
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    send({ type: 'stream_start', messageId: 'r1' })
    expect(session().streamingMessageId).toBe('r1')
    expect(session().pendingClientMessageId).toBeNull()
  })

  // #10123: the Stop settled by the daemon's 5 s safety timer. The CLI child ignored SIGINT, so
  // the turn ends with result{interrupted} + agent_idle and NO session_stopped; the held follow-up
  // is still flushed, requeued behind the CLI restart and flushed again.
  it('a timer-settled Stop (no session_stopped) keeps the indicator up through the CLI start gap', () => {
    sendWhileBusy()
    send({ type: 'result', interrupted: true })
    send({ type: 'agent_idle' })
    expect(session().queuedMessages?.[0]?.awaitingTurnStart).toBe(true)
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'next', queueLength: 1 })
    // Between the requeue echo and the second flush the item is held again: no indicator yet.
    expect(session().queuedMessages?.[0]?.awaitingTurnStart).toBe(true)
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    vi.advanceTimersByTime(20_000)
    expect(session().streamingMessageId).toBe('pending')
    expect(hasThinking()).toBe(true)
    send({ type: 'stream_start', messageId: 'r1' })
    expect(session().streamingMessageId).toBe('r1')
    expect(session().pendingClientMessageId).toBeNull()
  })

  it('a replayed interrupted result does not mark the held follow-up (history, not this turn)', () => {
    sendWhileBusy()
    send({ type: 'result', interrupted: true, replayed: true })
    send({ type: 'result', interrupted: true, historySeq: 7 })
    expect(session().queuedMessages?.[0]?.awaitingTurnStart).not.toBe(true)
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('a follow-up behind a turn that completes normally gets no indicator', () => {
    sendWhileBusy()
    send({ type: 'result' })
    send({ type: 'agent_idle' })
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('a Stop followed by no send shows nothing', () => {
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r0' } as SessionState },
    } as never)
    stoppedTurnEnds()
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('an interrupted dequeue after the stop leaves no indicator', () => {
    sendWhileBusy()
    stoppedTurnEnds()
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'interrupted' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })

  it('another client\'s item queued behind the stopped turn shows no indicator', () => {
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          isIdle: false,
          streamingMessageId: 'r0',
          messages: [{ id: 'theirs', type: 'user_input', content: 'x', timestamp: 1 }],
          queuedMessages: [{ clientMessageId: 'theirs', text: 'x', queuedAt: 1, status: 'confirmed' }],
        } as SessionState,
      },
    } as never)
    stoppedTurnEnds()
    send({ type: 'message_dequeued', clientMessageId: 'theirs', queueLength: 0, reason: 'flush' })
    expect(session().streamingMessageId).toBeNull()
    expect(hasThinking()).toBe(false)
  })
})
