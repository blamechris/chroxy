/**
 * #9734 — a follow-up the server discarded while the app was offline must not
 * keep its "Queued" badge after the reconnect. Real store, real message handler
 * (the shared store-core dispatch), fed the `outgoing_queue_snapshot` a
 * reconnect delivers (the live `message_dequeued` deltas are transient and are
 * not part of it).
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

function seed(queued: Array<{ id: string; text: string; status: 'pending' | 'confirmed' }>): void {
  useConnectionStore.setState({
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        streamingMessageId: 'r1',
        messages: [
          { id: 'r1', type: 'response', content: 'working', timestamp: 1 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 2 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 2 + i, status: q.status })),
      } as unknown as SessionState,
    },
  } as never);
}

const snapshot = (queued: string[], recentlyDequeued: Array<{ clientMessageId: string; reason: string }> = []) =>
  _testMessageHandler.handle({
    type: 'outgoing_queue_snapshot',
    sessionId: 's1',
    queuedClientMessageIds: queued,
    queueLength: queued.length,
    recentlyDequeued,
  });

const state = () => useConnectionStore.getState().sessionStates.s1;
const notices = () => state().messages.filter((m) => m.id.startsWith('queue-discarded-'));

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('Queued follow-ups after a reconnect (#9734)', () => {
  it('a follow-up the server interrupted while offline loses its badge and reads as not sent', () => {
    seed([{ id: 'q1', text: 'run the migration', status: 'confirmed' }]);
    snapshot([], [{ clientMessageId: 'q1', reason: 'interrupted' }]);
    expect(state().queuedMessages).toHaveLength(0);
    expect(notices().map((n) => n.content)).toEqual(['Not sent — Stop discarded 1 queued message: “run the migration”']);
    // #9795: the text is in the notice; the follow-up is no longer ALSO an ordinary sent message.
    expect(state().messages.some((m) => m.id === 'q1')).toBe(false);
  });

  it('keeps the one the server still holds, drops the other', () => {
    seed([
      { id: 'q1', text: 'gone', status: 'confirmed' },
      { id: 'q2', text: 'kept', status: 'confirmed' },
    ]);
    snapshot(['q2'], [{ clientMessageId: 'q1', reason: 'interrupted' }]);
    expect(state().queuedMessages.map((q) => q.clientMessageId)).toEqual(['q2']);
    expect(notices()).toHaveLength(1);
  });

  it('never marks an unacknowledged send as discarded', () => {
    seed([{ id: 'p1', text: 'typed offline', status: 'pending' }]);
    snapshot([]);
    expect(state().queuedMessages.map((q) => q.clientMessageId)).toEqual(['p1']);
    expect(notices()).toHaveLength(0);
  });

  it('a reconnect with nothing queued changes nothing', () => {
    seed([]);
    const before = state();
    snapshot([]);
    expect(state()).toBe(before);
  });
});
