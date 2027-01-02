import fs from 'fs';
import path from 'path';
import React, { act } from 'react';
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol';
import { Alert } from 'react-native';
import renderer from 'react-test-renderer';
import ts from 'typescript';
import { createStore } from 'zustand/vanilla';
import { StdinDisabledBanner } from '../../components/StdinDisabledBanner';
import { useStdinRecovery } from '../../hooks/useStdinRecovery';
import { _testResetStore, handleMessage, setStore } from '../../store/message-handler';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { takeCreateReply } from '../../store/imperative-callbacks';
import type { ConnectionState, CreateSessionOptions } from '../../store/types';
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
    ${section('const activeSession = sessions.find(', ';')};
    ${section('const stdinRecovery =', '// Multi-select state')}
    const notice = { ${section("'stdin-disabled': {", "'observer': {")} }['stdin-disabled'];
    return notice.when ? notice.render() : null;
  }
`, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } });
const Host = new Function('React', 'useStdinRecovery', 'StdinDisabledBanner', 'Alert', host.outputText + '; return Host;')(
  React, useStdinRecovery, StdinDisabledBanner, Alert,
);

afterEach(() => {
  useConnectionLifecycleStore.setState({ serverCapabilities: {} });
  _testResetStore();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const repo = '/example/project';
const checkout = '/example/worktrees/11111111111111111111111111111111';
const button = { testID: 'stdin-disabled-restart-button' };
const notice = { testID: 'stdin-disabled-guidance' };
const status = { testID: 'stdin-recovery-status' };

// React Native also schedules unrelated timers. Check the recovery handles
// themselves, without advancing the retry window after unmount.
function trackRetryTimers() {
  const scheduled = jest.spyOn(global, 'setTimeout');
  const cleared = jest.spyOn(global, 'clearTimeout');
  return () => scheduled.mock.calls.flatMap(([, delay], i) => {
    const handle = scheduled.mock.results[i]!.value;
    return delay === 15_000 && !cleared.mock.calls.some(([id]) => id === handle) ? [handle] : [];
  });
}

describe.each([false, true])('input recovery (worktree=%s)', worktree => {
  const options = {
    name: 'New 2 — Original', cwd: repo, provider: 'sdk', worktree,
    model: 'opus', permissionMode: 'plan',
  };
  const original = {
    ...options, sessionId: 'original', name: 'Original', stdinForwardingDisabled: true,
    cwd: worktree ? checkout : repo, repoCwd: worktree ? repo : null,
  };
  const sessions = [{ sessionId: 'other', name: 'New 1 — Original' }, original];

  it.each([
    { sent: false, reply: 'none' },
    { sent: undefined, reply: 'none' },
    { sent: true, reply: 'none' },
    { sent: true, reply: 'refusal' },
    { sent: true, reply: 'unrelated switch' },
    { sent: true, reply: 'matching success' },
    { sent: true, reply: 'matching refusal' },
  ])('keeps the original when createSession returns $sent and reply is $reply', ({ sent, reply }) => {
    jest.useFakeTimers();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    useConnectionLifecycleStore.setState({ serverCapabilities: { createRequestIdV1: true } });
    const createSession = jest.fn((_opts: CreateSessionOptions) => sent);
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
    const message = () => tree.root.findByProps(notice).props.accessibilityLabel;
    const outcome = () => tree.root.findByProps(status).props.children;
    const guidance = message();
    expect(message()).toContain('This session can no longer receive messages. It stays open.');
    expect(message()).toContain(worktree
      ? 'The new session will use a fresh working folder. Unsaved changes stay here.'
      : 'Both sessions will share a folder. The original session may still be changing the same files.');
    act(() => { banner.props.onRestart('missing'); });
    expect(createSession).not.toHaveBeenCalled();
    expect(destroySession).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();

    const press = banner.findByProps(button).props.onPress;
    act(() => {
      press();
      if (sent !== false) press(); // before React can disable the button
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({ ...options, requestId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/) });
    expect(destroySession).not.toHaveBeenCalled();

    if (sent === false) {
      expect(banner.findByProps(button).props.disabled).toBe(false);
      expect(alert).toHaveBeenCalledWith(
        'New session request not sent',
        'Your original session was left open. Check your connection and try again.',
      );
    } else {
      expect(alert).not.toHaveBeenCalled();
      expect(outcome()).toContain('Requested “New 2”');
      expect(message()).toBe(guidance);
      expect(tree.root.findByProps(status).props.accessibilityLiveRegion).toBe('polite');
      expect(banner.findByProps(button).props.accessibilityState).toEqual({ busy: true, disabled: true });
    }

    act(() => { jest.advanceTimersByTime(1_000); });
    if (reply === 'matching success' || reply === 'matching refusal') {
      const requestId = createSession.mock.calls[0]![0].requestId;
      const success = reply === 'matching success';
      act(() => {
        handleMessage(success
          ? { type: 'session_switched', sessionId: 'new', requestId }
          : { type: 'session_error', message: 'Session limit reached', requestId }, createMockConnectionContext());
      });
      expect(banner.findByProps(button).props.disabled).toBe(false);
      expect(outcome()).toContain(success ? 'created' : 'declined');
      expect(message()).toBe(guidance);
      if (success) {
        expect(store.getState().activeSessionId).toBe('new');
        act(() => { tree.update(<Host {...store.getState()} />); });
        expect(tree.toJSON()).toBeNull();
        act(() => { tree.update(<Host {...store.getState()} activeSessionId="original" />); });
      }
    } else if (reply === 'refusal') {
      handleMessage({ type: 'session_error', message: 'Session limit reached' }, createMockConnectionContext());
      expect(alert).toHaveBeenCalledWith('Session Error', 'Session limit reached');
    } else if (reply === 'unrelated switch') {
      handleMessage({ type: 'session_switched', sessionId: 'other' }, createMockConnectionContext());
      expect(store.getState().activeSessionId).toBe('other');
      act(() => { tree.update(<Host {...store.getState()} />); });
      expect(tree.toJSON()).toBeNull();
    }
    // Neither a generic refusal nor an unrelated switch can settle this send.
    act(() => { jest.advanceTimersByTime(60_000); });
    if (reply === 'unrelated switch') {
      expect(tree.toJSON()).toBeNull();
    } else if (reply === 'matching success' || reply === 'matching refusal') {
      expect(outcome()).toContain(reply === 'matching success' ? 'created' : 'declined');
      expect(outcome()).not.toContain('before retrying');
    } else {
      if (sent === false) expect(tree.root.findAllByProps(status)).toHaveLength(0);
      else expect(outcome()).toContain('We can’t confirm that “New 2” was created. Check the session list before retrying.');
      expect(banner.findByProps(button).props.disabled).toBe(false);
    }
    act(() => { tree.unmount(); });
    expect(alert).toHaveBeenCalledTimes(sent === false || reply.endsWith('refusal') ? 1 : 0);
    expect(store.getState().sessions).toContain(original);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(destroySession).not.toHaveBeenCalled();
  });
});

const isolated = {
  sessionId: 'a', name: 'Original', cwd: checkout, repoCwd: repo,
  worktree: true, stdinForwardingDisabled: true,
};

it.each([true, false])('only uses an exact new list entry on legacy servers (createRequestIdV1=%s)', supported => {
  jest.useFakeTimers();
  useConnectionLifecycleStore.setState({ serverCapabilities: supported ? { createRequestIdV1: true } : {} });
  const createSession = jest.fn((_opts: CreateSessionOptions) => true);
  const destroySession = jest.fn();
  const screen = (rows: { sessionId: string; name: string }[]) => (
    <Host sessions={[isolated, ...rows]} activeSessionId="a" createSession={createSession} destroySession={destroySession} />
  );
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(screen([{ sessionId: 'old', name: 'Other' }])); });
  act(() => { tree.root.findByProps(button).props.onPress(); });
  const { name } = createSession.mock.calls[0]![0];
  expect(name).toBe('New 1 — Original');
  act(() => { tree.update(screen([{ sessionId: 'old', name: name! }, { sessionId: 'new', name: name + ' copy' }])); });
  expect(tree.root.findByProps(button).props.disabled).toBe(true);
  act(() => { tree.update(screen([{ sessionId: 'new', name: name! }])); });
  expect(tree.root.findByProps(button).props.disabled).toBe(true);
  act(() => { tree.update(screen([{ sessionId: 'fresh', name: name! }])); });
  expect(tree.root.findByProps(button).props.disabled).toBe(supported);
  act(() => { jest.advanceTimersByTime(15_000); });
  expect(tree.root.findByProps(status).props.children).toContain(supported ? 'before retrying' : 'appears in the session list');
  expect(destroySession).not.toHaveBeenCalled();
  act(() => { tree.unmount(); });
});

it('ignores unrelated, timed-out and duplicate replies across retries', () => {
  jest.useFakeTimers();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  useConnectionLifecycleStore.setState({ serverCapabilities: { createRequestIdV1: true } });
  const createSession = jest.fn((_opts: CreateSessionOptions) => true);
  const destroySession = jest.fn();
  const store = createStore<ConnectionState>(() => ({
    sessions: [isolated], activeSessionId: 'a', createSession, destroySession,
    sessionStates: { a: createEmptySessionState() },
    fetchSlashCommands: jest.fn(), fetchCustomAgents: jest.fn(),
  } as unknown as ConnectionState));
  setStore(store);
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<Host {...store.getState()} />); });
  const tap = () => act(() => { tree.root.findByProps(button).props.onPress(); });
  const refuse = (requestId?: string) => act(() => {
    handleMessage({ type: 'session_error', requestId, message: 'Synthetic refusal' }, createMockConnectionContext());
  });
  const confirm = (requestId?: string) => act(() => {
    handleMessage({ type: 'session_switched', sessionId: 'other', requestId }, createMockConnectionContext());
  });
  tap();
  const first = createSession.mock.calls[0]![0].requestId;
  act(() => { jest.advanceTimersByTime(15_000); });
  tap();
  const second = createSession.mock.calls[1]![0].requestId;
  expect(second).not.toBe(first);
  refuse('other');
  refuse(first);
  confirm(first);
  expect(tree.root.findByProps(status).props.children).toBe('Requested “New 2”.');
  expect(tree.root.findByProps(button).props.disabled).toBe(true);
  refuse(second);
  confirm(second);
  expect(tree.root.findByProps(status).props.children).toBe('The server declined the request for “New 2”.');
  createSession.mockReturnValueOnce(false);
  tap();
  expect(tree.root.findAllByProps(status)).toHaveLength(0);
  expect(tree.root.findByProps(button).props.disabled).toBe(false);
  expect(destroySession).not.toHaveBeenCalled();
  act(() => { tree.unmount(); });
});

it.each([undefined, null, '', '   ', checkout])('does not guess a working folder for repoCwd=%p', repoCwd => {
  const createSession = jest.fn();
  const destroySession = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<Host sessions={[{ ...isolated, repoCwd }]} activeSessionId="a"
      createSession={createSession} destroySession={destroySession} />);
  });
  expect(tree.root.findByProps(notice).props.accessibilityLabel).toContain('original repository folder is unknown');
  expect(tree.root.findAllByProps(button)).toHaveLength(0);
  act(() => { tree.root.findByType(StdinDisabledBanner).props.onRestart('a'); });
  expect(createSession).not.toHaveBeenCalled();
  expect(destroySession).not.toHaveBeenCalled();
  act(() => { tree.unmount(); });
});

it('keeps the distinguishing number first and clips a long name without splitting an emoji', () => {
  jest.useFakeTimers();
  const pendingTimers = trackRetryTimers();
  const prefix = 'New 3 — ';
  const body = 'a'.repeat(SESSION_NAME_MAX_LENGTH - prefix.length - 1);
  const sessions = [
    { ...isolated, name: body + '😀more' },
    { sessionId: 'b', name: 'New 1 — First' },
    { sessionId: 'c', name: 'new 2 — Second' },
  ];
  const createSession = jest.fn((_opts: CreateSessionOptions) => true);
  const destroySession = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<Host sessions={sessions} activeSessionId="a"
    createSession={createSession} destroySession={destroySession} />); });
  act(() => { tree.root.findByProps(button).props.onPress(); });
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ name: prefix + body }));
  expect(tree.root.findByProps(status).props.children).toContain('Requested “New 3”');
  expect(pendingTimers()).toHaveLength(1);
  act(() => { tree.unmount(); });
  expect(pendingTimers()).toHaveLength(0);
  expect(takeCreateReply(createSession.mock.calls[0]![0].requestId!)).toBeUndefined();
  expect(destroySession).not.toHaveBeenCalled();
});

it('allows immediate retry on send failure and keeps separate retry windows across session switches', () => {
  jest.useFakeTimers();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const sessions = [isolated, { ...isolated, sessionId: 'b', worktree: false, cwd: '/example/shared' }];
  const createSession = jest.fn(() => true).mockReturnValueOnce(false);
  const destroySession = jest.fn();
  const screen = (id: string) => <Host sessions={sessions} activeSessionId={id}
    createSession={createSession} destroySession={destroySession} />;
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(screen('a')); });
  const tap = () => act(() => { tree.root.findByProps(button).props.onPress(); });
  tap();
  expect(alert).toHaveBeenCalledTimes(1);
  tap();
  expect(createSession).toHaveBeenCalledTimes(2);
  act(() => { jest.advanceTimersByTime(5_000); tree.update(screen('b')); });
  expect(tree.root.findByProps(button).props.disabled).toBe(false);
  tap();
  expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: '/example/shared', worktree: false }));
  act(() => { tree.update(screen('a')); });
  expect(tree.root.findByProps(button).props.disabled).toBe(true);
  act(() => { tree.update(screen('b')); });
  act(() => { jest.advanceTimersByTime(10_000); });
  expect(tree.root.findByProps(button).props.disabled).toBe(true);
  expect(tree.root.findByProps(status).props.children).not.toContain('before retrying');
  act(() => { tree.update(screen('a')); });
  expect(tree.root.findByProps(status).props.children).toContain('before retrying');
  tap();
  expect(createSession).toHaveBeenCalledTimes(4);
  expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'New 4 — Original', cwd: repo }));
  act(() => { tree.unmount(); });
  act(() => { jest.advanceTimersByTime(60_000); });
  expect(alert).toHaveBeenCalledTimes(1);
  expect(destroySession).not.toHaveBeenCalled();
});
