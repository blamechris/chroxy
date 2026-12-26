import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetAllHandlerState,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { resetReplayReconcile } from '@chroxy/store-core';
import { createEmptySessionState } from '../../store/utils';
import type { ConnectionState } from '../../store/types';

jest.mock('../../store/persistence', () => ({
  clearPersistedSession: jest.fn(() => Promise.resolve()),
  persistSessionMessages: jest.fn(),
  persistViewMode: jest.fn(),
  persistActiveSession: jest.fn(),
  persistTerminalBuffer: jest.fn(),
  loadPersistedState: jest.fn(),
  loadSessionMessages: jest.fn(),
  clearPersistedState: jest.fn(),
  _resetForTesting: jest.fn(),
}));

function createMockStore(initialState: Partial<ConnectionState>) {
  let state = initialState as ConnectionState;
  return {
    getState: () => state,
    setState: (u: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => {
      state = typeof u === 'function' ? { ...state, ...u(state) } : { ...state, ...u };
    },
    subscribe: () => () => {},
    destroy: () => {},
  };
}

let store: ReturnType<typeof createMockStore>;
const send = (msg: Record<string, unknown>) => _testMessageHandler.handle(msg);
const rows = (sid = 's1') =>
  store.getState().sessionStates[sid].messages.map((m) => `${m.type}:${m.id}:${(m.content ?? '').slice(0, 12)}`);

beforeEach(() => {
  jest.clearAllMocks();
  resetAllHandlerState();
  store = createMockStore({
    activeSessionId: 's1',
    fetchSlashCommands: jest.fn(),
    fetchCustomAgents: jest.fn(),
    sessions: [],
    sessionStates: {
      s1: { ...createEmptySessionState(), isIdle: true, streamingMessageId: null },
      s2: { ...createEmptySessionState(), isIdle: true, streamingMessageId: null },
    } as ConnectionState['sessionStates'],
  });
  setStore(store as never);
  _testMessageHandler.setContext(createMockConnectionContext());
});
afterEach(() => _testResetStore());


const text = () => store.getState().sessionStates.s1.messages.filter((m) => m.type === 'response').map((m) => m.content).join('');
const chunk = (n: number) => `CHUNK-${String(n).padStart(2, '0')}\n`;

/**
 * #9892 -- a live delta still waiting for the client's flush timer when a replay starts
 * belongs to the reply the replay's snapshot completes. It must be applied before the
 * snapshot is compared with the held text, not appended after it.
 */
describe('a deferred live delta when a replay starts (#9892)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is applied before the snapshot, so a chunk is not appended a second time', () => {
    send({ type: 'user_input', sessionId: 's1', clientId: 'other', messageId: 'u1', text: 'go', timestamp: 1 });
    send({ type: 'stream_start', sessionId: 's1', messageId: 'm1' });
    send({ type: 'stream_delta', sessionId: 's1', messageId: 'm1', delta: chunk(1) });
    jest.advanceTimersByTime(500);
    send({ type: 'stream_delta', sessionId: 's1', messageId: 'm1', delta: chunk(2) }); // deferred
    expect(text()).toBe(chunk(1));
    send({ type: 'history_replay_start', sessionId: 's1', fullHistory: true, truncated: false, latestSeq: 1 });
    send({ type: 'message', sessionId: 's1', messageType: 'user_input', content: 'go', messageId: 'u1', timestamp: 1, historySeq: 1 });
    send({ type: 'message', sessionId: 's1', messageType: 'response', content: chunk(1) + chunk(2) + chunk(3), messageId: 'm1', timestamp: 2 });
    send({ type: 'history_replay_end', sessionId: 's1', latestSeq: 1 });
    send({ type: 'stream_delta', sessionId: 's1', messageId: 'm1', delta: chunk(4) });
    send({ type: 'stream_end', sessionId: 's1', messageId: 'm1' });
    jest.advanceTimersByTime(1000);
    expect(text()).toBe(chunk(1) + chunk(2) + chunk(3) + chunk(4));
  });
});
