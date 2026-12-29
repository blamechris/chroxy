/**
 * #10113 — the app's twin of the dashboard test: Stop, then a new send while the CLI restarts.
 * The daemon queues the send behind the CLI start (`message_queued` retires the faked working
 * turn), then flushes it; the indicator must be back from the flush until the first
 * `stream_start`. Real store, real `sendInput`, real message handler (shared store-core dispatch).
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../utils/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticSuccess: jest.fn(),
}));

import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { SessionState } from '../../store/types';

const send = (frame: Record<string, unknown>) => _testMessageHandler.handle({ sessionId: 's1', ...frame } as never);
const state = () => useConnectionStore.getState().sessionStates.s1;
const hasThinking = () => state().messages.some((m) => m.id === 'thinking');

it('a server queue id stays a peer item, separate from the local send and its ack (#10138)', () => {
  sendAfterStop('mine');
  const id = `srv-${'a'.repeat(32)}`;
  const deliveries = state().inputDeliveries;
  send({ type: 'message_queued', clientMessageId: id, text: 'server follow-up', queueLength: 1 });
  expect(state().queuedMessages).toEqual([expect.objectContaining({ clientMessageId: id, status: 'confirmed' })]);
  expect(state().queuedMessages[0]?.awaitingTurnStart).toBeUndefined();
  expect(state().streamingMessageId).toBe('pending');
  expect(state().pendingClientMessageId).toBe('mine');
  expect(state().inputDeliveries).toBe(deliveries);
  expect(state().messages.some((m) => m.id === id)).toBe(false); // No local user bubble or its Edit controls.
  send({ type: 'input_ack', clientMessageId: 'mine', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 });
  expect(state().queuedMessages.map((m) => m.clientMessageId)).toEqual([id]);
  expect(useConnectionStore.getState().sendCancelQueued(id)).toBeTruthy();
  send({ type: 'message_dequeued', clientMessageId: id, queueLength: 0, reason: 'cancelled' });
  expect(state().queuedMessages).toEqual([]);
  expect(state().messages.some((m) => m.id === 'mine')).toBe(true);
  expect(state().inputDeliveries?.mine?.status).toBe('accepted');
});

function sendAfterStop(id = 'mine') {
  const socket = { readyState: 1, send: jest.fn() };
  useConnectionStore.setState({
    socket,
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-cli' }],
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: true, streamingMessageId: null, claudeReady: true } as unknown as SessionState },
  } as never);
  useConnectionLifecycleStore.setState({ connectionPhase: 'connected' } as never);
  // The screen's send: the optimistic bubble and faked turn, then the wire frame.
  useConnectionStore.getState().addUserMessage('hello again', undefined, { clientMessageId: id, queued: false });
  expect(useConnectionStore.getState().sendInput('hello again', undefined, { clientMessageId: id })).toBe('sent');
  expect(state().streamingMessageId).toBe('pending');
}

function queuedThenFlushed(id = 'mine') {
  send({ type: 'message_queued', clientMessageId: id, text: 'hello again', queueLength: 1 });
  expect(state().streamingMessageId).toBeNull();
  send({ type: 'message_dequeued', clientMessageId: id, queueLength: 0, reason: 'flush' });
}

beforeEach(() => {
  jest.useFakeTimers();
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  jest.useRealTimers();
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('the working indicator across a revival start (#10113)', () => {
  it('stays up from the flush through a long gap until stream_start, then the turn completes', () => {
    sendAfterStop();
    jest.advanceTimersByTime(1000);
    queuedThenFlushed();
    expect(state().queuedMessages ?? []).toEqual([]);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);

    // A cold --resume child takes well over the send's own safety net.
    jest.advanceTimersByTime(30_000);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);

    send({ type: 'stream_start', messageId: 'r1' });
    expect(state().streamingMessageId).toBe('r1');
    expect(state().pendingClientMessageId).toBeNull();
    send({ type: 'stream_delta', messageId: 'r1', delta: 'hi' });
    send({ type: 'stream_end', messageId: 'r1' });
    send({ type: 'result' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('clears on a result with no stream', () => {
    sendAfterStop();
    queuedThenFlushed();
    send({ type: 'result' });
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('clears on agent_idle with no stream, without a placeholder or owner left behind', () => {
    sendAfterStop();
    queuedThenFlushed();
    send({ type: 'agent_idle' });
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('the send\'s own timer does not clear a turn re-armed in the same millisecond', () => {
    sendAfterStop();
    queuedThenFlushed();
    jest.advanceTimersByTime(30_000);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
  });

  it('the send\'s timer still clears its own turn when nothing re-armed it', () => {
    sendAfterStop();
    jest.advanceTimersByTime(30_000);
    expect(state().streamingMessageId).toBeNull();
  });

  const ack = (id = 'mine') =>
    send({ type: 'input_ack', clientMessageId: id, status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 });

  it('an acknowledged send whose turn ends with a result and no stream leaves no placeholder or owner', () => {
    sendAfterStop();
    ack();
    send({ type: 'result' });
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('an acknowledged send whose turn ends with agent_idle and no stream leaves nothing behind', () => {
    sendAfterStop();
    ack();
    send({ type: 'agent_idle' });
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('an unacknowledged send keeps its faked turn through a result, then its own timer ends it (a daemon that never acks)', () => {
    sendAfterStop();
    send({ type: 'result' });
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    jest.advanceTimersByTime(30_000);
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
  });

  it('Stop then send at once: the stopped turn\'s result, agent_idle and session_stopped arrive after the send', () => {
    sendAfterStop();
    send({ type: 'result' });
    send({ type: 'agent_idle' });
    send({ type: 'session_stopped', code: 0 });
    expect(state().streamingMessageId).toBe('pending');
    expect(state().pendingClientMessageId).toBe('mine');
    queuedThenFlushed();
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    jest.advanceTimersByTime(30_000);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    send({ type: 'stream_start', messageId: 'r1' });
    expect(state().streamingMessageId).toBe('r1');
    send({ type: 'stream_end', messageId: 'r1' });
    send({ type: 'result' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('session_stopped and agent_idle before the echo leave the faked turn for it', () => {
    sendAfterStop();
    send({ type: 'session_stopped', code: 0 });
    send({ type: 'agent_idle' });
    expect(state().streamingMessageId).toBe('pending');
    queuedThenFlushed();
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
  });

  it('a content-bearing bubble that carries the placeholder id is never removed', () => {
    sendAfterStop();
    ack();
    useConnectionStore.setState((st) => ({
      sessionStates: {
        ...st.sessionStates,
        s1: { ...st.sessionStates.s1, messages: [...st.sessionStates.s1.messages.filter((m) => m.id !== 'thinking'), { id: 'thinking', type: 'thinking', content: 'reasoning', timestamp: 3 }] },
      },
    }) as never);
    send({ type: 'result' });
    expect(state().messages.some((m) => m.id === 'thinking' && m.content === 'reasoning')).toBe(true);
  });

  it('a re-armed turn whose placeholder a thinking stream_start removed ends with its own Stop, even with the queued ack on record', () => {
    sendAfterStop();
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'hello again', queueLength: 1 });
    send({ type: 'input_ack', clientMessageId: 'mine', status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process', acceptedAt: 5 });
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBe('pending');
    send({ type: 'stream_start', messageId: 'th-1', thinking: true });
    expect(hasThinking()).toBe(false);
    send({ type: 'result' });
    send({ type: 'agent_idle' });
    send({ type: 'session_stopped', code: 0 });
    expect(state().streamingMessageId).toBeNull();
    expect(state().pendingClientMessageId).toBeNull();
  });

  it('clears on a server error during the wait', () => {
    sendAfterStop();
    queuedThenFlushed();
    send({ type: 'server_error', message: 'The CLI failed to start', recoverable: false });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('clears on session_stopped during the wait', () => {
    sendAfterStop();
    queuedThenFlushed();
    send({ type: 'session_stopped', code: 0 });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('a Stop before the flush (interrupted dequeue) leaves no indicator', () => {
    sendAfterStop();
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'hello again', queueLength: 1 });
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'interrupted' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('another client\'s flushed item shows no indicator', () => {
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          isIdle: true,
          messages: [{ id: 'theirs', type: 'user_input', content: 'x', timestamp: 1 }],
          queuedMessages: [{ clientMessageId: 'theirs', text: 'x', queuedAt: 1, status: 'confirmed' }],
        } as unknown as SessionState,
      },
    } as never);
    send({ type: 'message_dequeued', clientMessageId: 'theirs', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });
});

// #10121 — a send made while Stop is still settling: the page still reads the session as busy.
describe('a send made while Stop settles (#10121)', () => {
  function sendWhileBusy(id = 'mine') {
    const socket = { readyState: 1, send: jest.fn() };
    useConnectionStore.setState({
      socket,
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-cli' }],
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r0', claudeReady: true } as unknown as SessionState },
    } as never);
    useConnectionLifecycleStore.setState({ connectionPhase: 'connected' } as never);
    useConnectionStore.getState().addUserMessage('next', undefined, { clientMessageId: id, queued: true });
    expect(useConnectionStore.getState().sendInput('next', undefined, { clientMessageId: id })).toBe('sent');
    expect(state().queuedMessages?.map((m) => m.clientMessageId)).toEqual([id]);
    send({ type: 'message_queued', clientMessageId: id, text: 'next', queueLength: 1 });
    // #10124: a real daemon acks a held send `queued` straight after `message_queued`.
    send({ type: 'input_ack', clientMessageId: id, status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process' });
    expect(state().inputDeliveries?.[id]?.status).toBe('queued');
  }
  const stoppedTurnEnds = () => {
    send({ type: 'result', turnOutcome: 'stopped', interrupted: true });
    send({ type: 'agent_idle' });
    send({ type: 'session_stopped', code: 0 });
  };

  it('stays up from the flush through the CLI start gap until stream_start', () => {
    sendWhileBusy();
    expect(hasThinking()).toBe(false);
    stoppedTurnEnds();
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    jest.advanceTimersByTime(20_000);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    send({ type: 'stream_start', messageId: 'r1' });
    expect(state().streamingMessageId).toBe('r1');
    expect(state().pendingClientMessageId).toBeNull();
  });

  // #10123: the Stop settled by the daemon's 5 s safety timer. The CLI child ignored SIGINT, so
  // the turn ends with result{interrupted} + agent_idle and NO session_stopped; the held follow-up
  // is still flushed, requeued behind the CLI restart and flushed again.
  it('a timer-settled Stop (no session_stopped) keeps the indicator up through the CLI start gap', () => {
    sendWhileBusy();
    send({ type: 'result', interrupted: true });
    send({ type: 'agent_idle' });
    expect(state().queuedMessages?.[0]?.awaitingTurnStart).toBe(true);
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    send({ type: 'message_queued', clientMessageId: 'mine', text: 'next', queueLength: 1 });
    // Between the requeue echo and the second flush the item is held again: no indicator yet.
    expect(state().queuedMessages?.[0]?.awaitingTurnStart).toBe(true);
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    jest.advanceTimersByTime(20_000);
    expect(state().streamingMessageId).toBe('pending');
    expect(hasThinking()).toBe(true);
    send({ type: 'stream_start', messageId: 'r1' });
    expect(state().streamingMessageId).toBe('r1');
    expect(state().pendingClientMessageId).toBeNull();
  });

  it('a replayed interrupted result does not mark the held follow-up (history, not this turn)', () => {
    sendWhileBusy();
    send({ type: 'result', interrupted: true, replayed: true });
    send({ type: 'result', interrupted: true, historySeq: 7 });
    expect(state().queuedMessages?.[0]?.awaitingTurnStart).not.toBe(true);
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('an interrupted result for a session this client does not hold does not mark the active session', () => {
    sendWhileBusy();
    send({ sessionId: 'other', type: 'result', interrupted: true });
    expect(state().queuedMessages?.[0]?.awaitingTurnStart).not.toBe(true);
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('a follow-up behind a turn that completes normally gets no indicator', () => {
    sendWhileBusy();
    send({ type: 'result' });
    send({ type: 'agent_idle' });
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('a Stop followed by no send shows nothing', () => {
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r0' } as unknown as SessionState },
    } as never);
    stoppedTurnEnds();
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

  it('an interrupted dequeue after the stop leaves no indicator', () => {
    sendWhileBusy();
    stoppedTurnEnds();
    send({ type: 'message_dequeued', clientMessageId: 'mine', queueLength: 0, reason: 'interrupted' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });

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
        } as unknown as SessionState,
      },
    } as never);
    stoppedTurnEnds();
    send({ type: 'message_dequeued', clientMessageId: 'theirs', queueLength: 0, reason: 'flush' });
    expect(state().streamingMessageId).toBeNull();
    expect(hasThinking()).toBe(false);
  });
});
