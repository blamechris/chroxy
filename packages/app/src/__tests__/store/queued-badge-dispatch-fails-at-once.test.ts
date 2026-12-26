/**
 * #9800 — the app's twin of the dashboard test: a message shown as Queued because the app believed
 * a turn was running, which the daemon dispatched at once (and whose dispatch failed at once),
 * loses its Queued badge on its own `input_ack` (delivery `dispatch_started`). Real store, real
 * message handler (the shared store-core dispatch).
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
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { SessionState } from '../../store/types';

function seed(queued: Array<{ id: string; text: string }>): void {
  useConnectionStore.setState({
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        streamingMessageId: 'r1',
        isIdle: false,
        messages: [
          { id: 'r1', type: 'response', content: 'working', timestamp: 1 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 2 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 2 + i, status: 'pending' })),
      } as unknown as SessionState,
    },
  } as never);
}

const state = () => useConnectionStore.getState().sessionStates.s1;
const queuedIds = () => (state().queuedMessages ?? []).map((q) => q.clientMessageId);
const ack = (id: string, status: string, delivery: string) =>
  _testMessageHandler.handle({
    type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe: false, dedupScope: 'process', acceptedAt: 5,
  });

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a Queued badge the daemon never backed (#9800)', () => {
  it('the issue sequence: dispatched and failed at once, no badge, the text kept, then the error row', () => {
    seed([{ id: 'second', text: 'second message' }]);
    expect(queuedIds()).toEqual(['second']);

    ack('second', 'accepted', 'dispatch_started');
    expect(queuedIds()).toEqual([]);
    _testMessageHandler.handle({
      type: 'message', sessionId: 's1', messageType: 'error', content: 'ACP agent error: ACP connection closed', timestamp: 6,
    });

    const bubble = state().messages.find((m) => m.id === 'second');
    expect(bubble?.content).toBe('second message');
    expect(bubble?.notSent).toBeUndefined();
    expect(state().messages[state().messages.length - 1]!.content).toContain('ACP connection closed');
  });

  it('through the store\'s own send action: the optimistic Queued entry exists before the acknowledgement, which then clears it', () => {
    seed([]);
    const socket = { readyState: 1, send: jest.fn() };
    useConnectionStore.setState({ socket, sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }] } as never);
    // The app's composer adds the optimistic bubble (queued, as the screen does while a turn is running), then sends.
    useConnectionStore.getState().addUserMessage('second message', undefined, { clientMessageId: 'second', queued: true });
    expect(useConnectionStore.getState().sendInput('second message', undefined, { clientMessageId: 'second' })).toBe('sent');
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(state().queuedMessages).toMatchObject([{ clientMessageId: 'second', status: 'pending' }]);

    ack('second', 'accepted', 'dispatch_started');
    _testMessageHandler.handle({
      type: 'message', sessionId: 's1', messageType: 'error', content: 'ACP agent error: ACP connection closed', timestamp: 6,
    });

    expect(queuedIds()).toEqual([]);
    expect(state().messages.find((m) => m.id === 'second')?.content).toBe('second message');
    expect(state().messages[state().messages.length - 1]!.content).toContain('ACP connection closed');
  });

  it('a message the daemon really queued keeps its badge', () => {
    seed([{ id: 'q1', text: 'wait for the turn' }]);
    ack('q1', 'queued', 'queued');
    _testMessageHandler.handle({ type: 'message_queued', sessionId: 's1', clientMessageId: 'q1', text: 'wait for the turn', queueLength: 1 });
    expect(queuedIds()).toEqual(['q1']);
  });

  it('the first of two stays only while the daemon holds it; the second leaves on its own acknowledgement', () => {
    seed([{ id: 'first', text: 'one' }, { id: 'second', text: 'two' }]);
    ack('second', 'accepted', 'dispatch_started');
    expect(queuedIds()).toEqual(['first']);
    _testMessageHandler.handle({ type: 'message_dequeued', sessionId: 's1', clientMessageId: 'first', queueLength: 0, reason: 'cancelled' });
    expect(queuedIds()).toEqual([]);
  });
});

describe('a message the daemon refused is marked on its bubble (#9844)', () => {
  const userBubbles = () => state().messages.filter((m) => m.type === 'user_input').map((m) => [m.id, m.content, m.notSent]);

  it('refused and not retry-safe: no Queued badge, the text kept, the bubble reads not sent', () => {
    seed([{ id: 'second', text: 'second message' }]);
    _testMessageHandler.handle({
      type: 'input_ack', sessionId: 's1', clientMessageId: 'second', status: 'rejected', delivery: 'not_dispatched',
      retrySafe: false, dedupScope: 'process', reason: 'connection_not_authorized',
    });
    expect(queuedIds()).toEqual([]);
    expect(userBubbles()).toEqual([['second', 'second message', 'refused']]);
  });

  it('a message dispatched normally carries no such mark', () => {
    seed([{ id: 'second', text: 'second message' }]);
    ack('second', 'accepted', 'dispatch_started');
    expect(userBubbles()).toEqual([['second', 'second message', undefined]]);
  });
});
