import { Alert } from 'react-native';
import { createEmptySessionState, useConnectionStore, _testMessageHandler } from '../../store/connection';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

it('requests a guarded close and keeps the session on refusal (#10415)', () => {
  const sent: string[] = [];
  const socket = { readyState: 1, send: (data: string) => sent.push(data) } as unknown as WebSocket;
  const sessionStates = { task: createEmptySessionState() };
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  useConnectionStore.setState({ socket, activeSessionId: 'task', sessionStates });
  _testMessageHandler.setContext(createMockConnectionContext({ socket }));
  try {
    useConnectionStore.getState().destroySession('task');
    expect(sent.map(frame => JSON.parse(frame))).toEqual([
      { type: 'destroy_session', sessionId: 'task', requireCleanWorktree: true, keepIsolatedWorktree: true },
    ]);
    const message = 'Session kept open. Check the worktree before closing.';
    _testMessageHandler.handle({ type: 'session_error', message });
    expect(alert).toHaveBeenCalledWith('Session Error', message);
    expect(useConnectionStore.getState().sessionStates.task).toBe(sessionStates.task);
    expect(useConnectionStore.getState().activeSessionId).toBe('task');
  } finally {
    _testMessageHandler.clearContext();
    alert.mockRestore();
    useConnectionStore.setState({ socket: null });
  }
});
