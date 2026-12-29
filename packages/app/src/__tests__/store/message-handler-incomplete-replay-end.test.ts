/**
 * #9021 -- a history replay the server could not finish ends with
 * `history_replay_end { incomplete: true }`: the client leaves the replaying state
 * but keeps its previous cursor, so the next reconnect refetches the missing entry.
 */
import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetAllHandlerState,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { resetReplayReconcile, getHistoryCursor, getHistoryCursors, recordHistorySeq, getReplayWindowDepth } from '@chroxy/store-core';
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

const SID = 's1';
const send = (msg: Record<string, unknown>) => _testMessageHandler.handle(msg);

beforeEach(() => {
  jest.clearAllMocks();
  resetAllHandlerState();
  resetReplayReconcile({ clearCursors: true });
  const store = createMockStore({
    activeSessionId: SID,
    fetchSlashCommands: jest.fn(),
    fetchCustomAgents: jest.fn(),
    sessions: [],
    sessionStates: { [SID]: { ...createEmptySessionState(), isIdle: true, streamingMessageId: null } },
  });
  setStore(store as never);
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testResetStore();
});

describe('incomplete history replay end (#9021) -- app', () => {
  it('uses the canonical reconnect cursor after a full replay in the tail band (#9924)', () => {
    const latestSeq = 2 ** 52 + 60;
    recordHistorySeq(SID, latestSeq);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, latestSeq });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq, resumeCursor: 60 });
    resetReplayReconcile();
    expect(getHistoryCursors()).toEqual({ [SID]: 60 });
  });

  it('ignores a canonical cursor on an incomplete full replay (#9924)', () => {
    recordHistorySeq(SID, 2 ** 52 + 40);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, latestSeq: 2 ** 52 + 60 });
    send({ type: 'history_replay_end', sessionId: SID, incomplete: true, latestSeq: 2 ** 52 + 60, resumeCursor: 60 });
    resetReplayReconcile();
    expect(getHistoryCursors()).toEqual({});
  });

  it('leaves the replaying state and keeps the previous cursor', () => {
    recordHistorySeq(SID, 4);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 9 });
    expect(getReplayWindowDepth(SID)).toBe(1);
    send({ type: 'history_replay_end', sessionId: SID, incomplete: true, failedSeq: 5, latestSeq: 9 });
    expect(getReplayWindowDepth(SID)).toBe(0);
    expect(getHistoryCursor(SID)).toBe(4);
  });

  it('a complete end still advances the cursor', () => {
    recordHistorySeq(SID, 4);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 9 });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 9 });
    expect(getReplayWindowDepth(SID)).toBe(0);
    expect(getHistoryCursor(SID)).toBe(9);
  });
});
