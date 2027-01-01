/**
 * #10078 -- the success haptic fires only for a live, completed turn: not for a
 * Stop the user asked for, a stall the server recovered from, a replayed
 * (historical) result, or a turn stopped before any output.
 */
import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetReplayFlags,
  resetAllHandlerState,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { ConnectionState } from '../../store/types';
import { hapticSuccess } from '../../utils/haptics';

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

const SID = 'sess-1';

function boot() {
  let state = {
    activeSessionId: SID,
    sessions: [{ sessionId: SID, name: 'S' } as any],
    sessionStates: { [SID]: createEmptySessionState() },
    sessionNotifications: [],
    serverErrors: [],
  } as unknown as ConnectionState;
  setStore({
    getState: () => state,
    setState: (u: any) => { state = { ...state, ...(typeof u === 'function' ? u(state) : u) }; },
    subscribe: () => () => {},
    destroy: () => {},
  } as any);
  _testMessageHandler.setContext(createMockConnectionContext());
}

const result = (extra: Record<string, unknown> = {}) =>
  _testMessageHandler.handle({ type: 'result', sessionId: SID, cost: 0.01, duration: 10, usage: null, ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  boot();
});
afterEach(() => {
  resetReplayFlags();
  resetAllHandlerState();
  _testResetStore();
});

describe('result success haptic (#10078)', () => {
  it('buzzes once for a live normal result', () => {
    result();
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
  });
  it.each(['refused', 'truncated'])('still buzzes for a live %s result', (turnOutcome) => {
    result({ turnOutcome });
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
  });
  it('does not buzz for a result ended by a user Stop', () => {
    result({ endedByStop: true });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('does not buzz for a replayed result', () => {
    result({ replayed: true });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('does not buzz for a result with a numeric historySeq', () => {
    result({ historySeq: 7 });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('does not buzz for an interrupted (recovered stall) result without endedByStop', () => {
    result({ interrupted: true });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('does not buzz for an explicit interruption without the legacy flag (#10399)', () => {
    result({ turnOutcome: 'interrupted' });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('keeps the legacy no-buzz flag even when an explicit outcome determines the notice', () => {
    result({ turnOutcome: 'refused', interrupted: true });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
  it('does not buzz for a turn stopped before output', () => {
    result({ turnOutcome: 'stopped_before_output' });
    expect(hapticSuccess).not.toHaveBeenCalled();
  });
});
