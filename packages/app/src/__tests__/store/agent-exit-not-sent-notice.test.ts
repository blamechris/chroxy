/**
 * #9793 — when the agent exits or fails to start with follow-ups queued, the daemon sends
 * `message_dequeued { reason: 'cancelled', notSentReason: 'start_failed' }` for each. The
 * app answers with ONE "Not sent" notice naming every one (text from its own queue model),
 * saying why in words that are true; the person's own cancel just disappears. Real store,
 * real message handler (the shared store-core dispatch).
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

const OPEN = 1; // WebSocket.OPEN

function seed(queued: Array<{ id: string; text: string }>): void {
  useConnectionStore.setState({
    socket: { readyState: OPEN, send: jest.fn() },
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        streamingMessageId: 'r1',
        messages: [
          { id: 'r1', type: 'response', content: 'working', timestamp: 1 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 2 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({
          clientMessageId: q.id, text: q.text, queuedAt: 2 + i, status: 'confirmed',
        })),
      } as unknown as SessionState,
    },
  } as never);
}

const dequeue = (id: string, extra: Record<string, unknown>, queueLength = 0) =>
  _testMessageHandler.handle({ type: 'message_dequeued', sessionId: 's1', clientMessageId: id, queueLength, reason: 'cancelled', ...extra });

const state = () => useConnectionStore.getState().sessionStates.s1;
const notices = () => state().messages.filter((m) => m.id.startsWith('queue-discarded-'));

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('the agent exited with follow-ups queued (#9793)', () => {
  it('one notice names both messages and says why; the bubbles stay, marked; the queue is empty', () => {
    seed([{ id: 'q1', text: 'first follow-up' }, { id: 'q2', text: 'second follow-up' }]);
    dequeue('q1', { notSentReason: 'start_failed' }, 1);
    dequeue('q2', { notSentReason: 'start_failed' }, 0);
    const n = notices();
    expect(n).toHaveLength(1);
    expect(n[0].type).toBe('system');
    expect(n[0].content).toBe('Not sent — the session could not send 2 queued messages: “first follow-up”, “second follow-up”');
    expect(n[0].content).not.toMatch(/stop/i);
    expect(state().messages.filter((m) => m.type === 'user_input').map((m) => [m.id, m.notSent])).toEqual([
      ['q1', 'start_failed'], ['q2', 'start_failed'],
    ]);
    expect(state().queuedMessages).toHaveLength(0);
  });

  it('the owner cancelling one queued message gives no notice, and the bubble goes', () => {
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }]);
    dequeue('q1', { notSentReason: 'cancelled' }, 1);
    expect(notices()).toHaveLength(0);
    expect(state().messages.map((m) => m.id)).toEqual(['r1', 'q2']);
  });

  it('an older daemon (no notSentReason) and an unknown reason behave as before: no notice, bubble removed', () => {
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }]);
    dequeue('q1', {}, 1);
    dequeue('q2', { notSentReason: 'something-new' }, 0);
    expect(notices()).toHaveLength(0);
    expect(state().messages.map((m) => m.id)).toEqual(['r1']);
  });
});
