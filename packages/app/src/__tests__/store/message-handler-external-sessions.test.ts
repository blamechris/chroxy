/**
 * `external_sessions_snapshot` handling in the app message handler (#9529):
 * valid snapshot stored, invalid dropped, refusal (`error`) stored.
 */
import { _testMessageHandler, _testResetStore, setStore } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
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

function createMockStore() {
  let state = { externalSessionsSnapshot: null } as unknown as ConnectionState;
  return {
    store: {
      getState: () => state,
      setState: (u: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => {
        state = typeof u === 'function' ? { ...state, ...u(state) } : { ...state, ...u };
      },
      subscribe: () => () => {},
      destroy: () => {},
    },
    current: () => state,
  };
}

const GOOD = {
  type: 'external_sessions_snapshot',
  generatedAt: '2026-12-04T10:00:00.000Z',
  sessions: [{
    source: 'claude-hooks', sessionId: 'x1', name: 'proj', project: 'proj', cwd: '/w/proj',
    status: 'waiting', subagents: 1, lastActivityTs: 1_800_000_000_000,
  }],
};

afterEach(() => {
  _testResetStore();
  _testMessageHandler.setContext(null as never);
});

function setup() {
  const m = createMockStore();
  setStore(m.store as never);
  _testMessageHandler.setContext(createMockConnectionContext());
  return m;
}

describe('external_sessions_snapshot (#9529)', () => {
  it('stores a valid snapshot', () => {
    const { current } = setup();
    _testMessageHandler.handle({ ...GOOD });
    expect(current().externalSessionsSnapshot?.sessions[0]?.status).toBe('waiting');
  });

  it('REPLACES the previous snapshot', () => {
    const { current } = setup();
    _testMessageHandler.handle({ ...GOOD });
    _testMessageHandler.handle({ ...GOOD, sessions: [] });
    expect(current().externalSessionsSnapshot?.sessions).toEqual([]);
  });

  it('drops an invalid snapshot (unknown status) and keeps the prior one', () => {
    const { current } = setup();
    _testMessageHandler.handle({ ...GOOD });
    _testMessageHandler.handle({ ...GOOD, sessions: [{ ...GOOD.sessions[0], status: 'exploding' }] });
    expect(current().externalSessionsSnapshot?.sessions[0]?.status).toBe('waiting');
  });

  it('drops a snapshot with a missing sessions array', () => {
    const { current } = setup();
    _testMessageHandler.handle({ type: 'external_sessions_snapshot', generatedAt: GOOD.generatedAt });
    expect(current().externalSessionsSnapshot).toBeNull();
  });

  it('stores a refusal carrying an error', () => {
    const { current } = setup();
    _testMessageHandler.handle({ ...GOOD, sessions: [], error: { code: 'SESSION_BOUND', message: 'refused' } });
    expect(current().externalSessionsSnapshot?.error?.code).toBe('SESSION_BOUND');
  });
});
