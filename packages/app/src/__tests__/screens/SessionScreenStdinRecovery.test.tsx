import fs from 'fs';
import path from 'path';
import React, { act, useCallback } from 'react';
import { Alert } from 'react-native';
import renderer from 'react-test-renderer';
import ts from 'typescript';
import { createStore } from 'zustand/vanilla';
import { StdinDisabledBanner } from '../../components/StdinDisabledBanner';
import { _testResetStore, handleMessage, setStore } from '../../store/message-handler';
import type { ConnectionState } from '../../store/types';
import { createEmptySessionState } from '../../store/utils';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn() }));
jest.mock('../../store/persistence', () => ({}));

// Like SessionScreenComposerRuntime, mount just the production callback and
// notice declaration, with no other screen effects or live connection.
const source = fs.readFileSync(path.resolve(__dirname, '../../screens/SessionScreen.tsx'), 'utf8');
function section(start: string, end: string) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  if (a < 0 || b <= a) throw new Error(`Missing SessionScreen section: ${start}`);
  return source.slice(a, b);
}
const host = ts.transpileModule(`
  function Host({ sessions, activeSessionId, createSession, destroySession }) {
    const activeSession = sessions.find(s => s.sessionId === activeSessionId);
    ${section('const handleRestartStdinSession =', '// Multi-select state')}
    const notice = { ${section("'stdin-disabled': {", "'observer': {")} }['stdin-disabled'];
    return notice.when ? notice.render() : null;
  }
`, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } });
const Host = new Function('React', 'useCallback', 'StdinDisabledBanner', 'Alert', host.outputText + '; return Host;')(
  React, useCallback, StdinDisabledBanner, Alert,
);

afterEach(() => {
  _testResetStore();
  jest.restoreAllMocks();
});

describe.each([false, true])('input recovery (worktree=%s)', worktree => {
  const options = {
    name: 'Original', cwd: '/example/project', provider: 'sdk', worktree,
    model: 'opus', permissionMode: 'plan',
  };
  const original = { ...options, sessionId: 'original', stdinForwardingDisabled: true };
  const sessions = [{ sessionId: 'other', name: 'Other' }, original];

  it.each([
    { sent: false, reply: 'none' },
    { sent: undefined, reply: 'none' },
    { sent: true, reply: 'none' },
    { sent: true, reply: 'refusal' },
    { sent: true, reply: 'unrelated switch' },
  ])('keeps the original when createSession returns $sent and reply is $reply', ({ sent, reply }) => {
    jest.useFakeTimers();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const createSession = jest.fn(() => sent);
    const destroySession = jest.fn();
    const store = createStore<ConnectionState>(() => ({
      sessions, activeSessionId: original.sessionId, createSession, destroySession,
      sessionStates: { original: createEmptySessionState() },
      fetchSlashCommands: jest.fn(), fetchCustomAgents: jest.fn(),
    } as unknown as ConnectionState));
    setStore(store);
    let tree!: renderer.ReactTestRenderer;
    act(() => { tree = renderer.create(<Host {...store.getState()} />); });

    const banner = tree.root.findByType(StdinDisabledBanner);
    act(() => { banner.props.onRestart('missing'); });
    expect(createSession).not.toHaveBeenCalled();
    expect(destroySession).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();

    act(() => { banner.findByProps({ testID: 'stdin-disabled-restart-button' }).props.onPress(); });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(options);
    expect(destroySession).not.toHaveBeenCalled();

    if (sent === false) {
      expect(alert).toHaveBeenCalledWith(
        'New session request not sent',
        'Your original session was left open. Check your connection and try again.',
      );
    } else {
      expect(alert).not.toHaveBeenCalled();
    }

    // Silence after a send establishes neither success nor failure.
    act(() => { jest.advanceTimersByTime(60_000); });
    expect(alert).toHaveBeenCalledTimes(sent === false ? 1 : 0);
    if (reply === 'refusal') {
      handleMessage({ type: 'session_error', message: 'Session limit reached' }, createMockConnectionContext());
      expect(alert).toHaveBeenCalledWith('Session Error', 'Session limit reached');
    } else if (reply === 'unrelated switch') {
      handleMessage({ type: 'session_switched', sessionId: 'other' }, createMockConnectionContext());
      expect(store.getState().activeSessionId).toBe('other');
      act(() => { tree.update(<Host {...store.getState()} />); });
      expect(tree.toJSON()).toBeNull();
    }
    act(() => { tree.unmount(); });
    expect(alert).toHaveBeenCalledTimes(sent === false || reply === 'refusal' ? 1 : 0);
    expect(store.getState().sessions).toContain(original);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(destroySession).not.toHaveBeenCalled();
  });
});
