import { Alert } from 'react-native';
import { _testMessageHandler, setStore, _testResetStore, resetAllHandlerState } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

beforeEach(() => {
  jest.clearAllMocks();
  resetAllHandlerState();
  setStore({ getState: () => ({ activeSessionId: null, sessionStates: {}, sessions: [] }), setState: jest.fn(), subscribe: () => () => {} } as never);
  _testMessageHandler.setContext(createMockConnectionContext());
});
afterEach(() => _testResetStore());

it('principal_created reaches the existing app Alert once and ignores future fields', () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const expiresAt = 1_800_000_000_000;
  _testMessageHandler.handle({ type: 'principal_created', label: 'codex', scope: 'observe', cwdCount: 1, sessionCount: 0, expiresAt, futureField: true });
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledWith('New agent sign-in', `New agent sign-in: codex, Watch, 1 folder, until ${new Date(expiresAt).toLocaleString()}`);
  alert.mockRestore();
});
