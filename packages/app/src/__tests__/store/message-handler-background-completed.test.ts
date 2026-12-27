/**
 * #10054 -- a background session that finishes a real turn raises exactly one
 * "Task completed" notification.
 *
 * The daemon ends a turn with `stream_end`, then `result`, then `agent_idle`
 * (event-normalizer). `stream_end` clears `streamingMessageId`, so the result
 * handler cannot key the notification on it; it keys on `isIdle === false`
 * (set by `agent_busy` at turn start, cleared by the trailing `agent_idle`).
 */
import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetReplayFlags,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { ConnectionState } from '../../store/types';

jest.mock('../../utils/haptics', () => ({
  hapticSuccess: jest.fn(),
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticError: jest.fn(),
}));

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

const ACTIVE = 'sess-active';
const BG = 'sess-bg';

function createMockStore(initialState: Partial<ConnectionState>) {
  let state = initialState as ConnectionState;
  return {
    getState: () => state,
    setState: (updater: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => {
      state = { ...state, ...(typeof updater === 'function' ? updater(state) : updater) };
    },
    subscribe: () => () => {},
    destroy: () => {},
  };
}

function boot() {
  const store = createMockStore({
    activeSessionId: ACTIVE,
    sessions: [
      { sessionId: ACTIVE, name: 'Active' } as any,
      { sessionId: BG, name: 'Background' } as any,
    ],
    sessionStates: {
      [ACTIVE]: createEmptySessionState(),
      [BG]: createEmptySessionState(),
    },
    sessionNotifications: [],
    serverErrors: [],
  } as Partial<ConnectionState>);
  setStore(store as any);
  _testMessageHandler.setContext(createMockConnectionContext());
  const send = (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m });
  const completed = () =>
    store.getState().sessionNotifications.filter((n) => n.eventType === 'completed');
  return { send, completed };
}

/** The daemon's wire order for one turn (event-normalizer stream_start/stream_end/result). */
function turn(send: (m: Record<string, unknown>) => void, sessionId: string, id = 'm1') {
  send({ type: 'stream_start', sessionId, messageId: id });
  // The wire order at turn start (event-normalizer + ws-forwarding).
  send({ type: 'session_activity', sessionId, isBusy: true, lastCost: null });
  send({ type: 'stream_start', sessionId, messageId: id });
  send({ type: 'agent_busy', sessionId });
  send({ type: 'stream_delta', sessionId, messageId: id, delta: 'hi' });
  send({ type: 'stream_end', sessionId, messageId: id });
}
// The wire order at turn end: ws-forwarding broadcasts session_activity(false)
// BEFORE the normalised result, then agent_idle follows it.
const result = (send: (m: Record<string, unknown>) => void, sessionId: string, extra = {}) => {
  send({ type: 'session_activity', sessionId, isBusy: false, lastCost: 0.01 });
  send({ type: 'result', sessionId, cost: 0.01, duration: 10, usage: null, ...extra });
};

beforeEach(() => {
  jest.clearAllMocks();
});
afterEach(() => {
  resetReplayFlags();
  _testResetStore();
});

describe('background session completion notification (#10054)', () => {
  it('raises one "Task completed" for a background turn (stream_end, then result, then agent_idle)', () => {
    const { send, completed } = boot();
    turn(send, BG);
    result(send, BG);
    send({ type: 'agent_idle', sessionId: BG });
    expect(completed()).toHaveLength(1);
    expect(completed()[0]).toMatchObject({ sessionId: BG, message: 'Task completed' });
  });

  it('raises none for the active session', () => {
    const { send, completed } = boot();
    turn(send, ACTIVE);
    result(send, ACTIVE);
    send({ type: 'agent_idle', sessionId: ACTIVE });
    expect(completed()).toHaveLength(0);
  });

  it('raises none for a replayed result', () => {
    const { send, completed } = boot();
    send({ type: 'history_replay_start', sessionId: BG, fullHistory: true, truncated: false, latestSeq: 3 });
    turn(send, BG);
    result(send, BG);
    send({ type: 'history_replay_end', sessionId: BG, latestSeq: 3 });
    expect(completed()).toHaveLength(0);
  });

  it('raises none for a result with no preceding turn', () => {
    const { send, completed } = boot();
    result(send, BG);
    expect(completed()).toHaveLength(0);
  });

  it('raises none for a background turn stopped before any reply', () => {
    const { send, completed } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm1' });
    send({ type: 'agent_busy', sessionId: BG });
    result(send, BG, { turnOutcome: 'stopped_before_output' });
    send({ type: 'agent_idle', sessionId: BG });
    expect(completed()).toHaveLength(0);
  });

  it('raises none for a second result after the turn went idle', () => {
    const { send, completed } = boot();
    turn(send, BG);
    result(send, BG);
    send({ type: 'agent_idle', sessionId: BG });
    expect(completed()).toHaveLength(1);
    result(send, BG);
    expect(completed()).toHaveLength(1);
  });
});
