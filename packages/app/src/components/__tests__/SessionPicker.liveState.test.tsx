/**
 * #9925 — the tab strip and the session screen's background-progress hook
 * select only the per-session fields they show, so they still update when one
 * of those changes and stay still when a session merely gets messages.
 *
 * Rendered against a real (reactive) zustand store with the fields the two
 * read; React's Profiler counts the strip's renders.
 */
import React, { Profiler } from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';

jest.mock('../../utils/haptics', () => ({ hapticMedium: jest.fn() }));

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});

import { useConnectionStore } from '../../store/connection';
import { SessionPicker } from '../SessionPicker';
import { useBackgroundBusySessions, type BackgroundBusySession } from '../BackgroundSessionProgress';

type AnyState = Record<string, any>;
const store = useConnectionStore as unknown as {
  setState: (partial: AnyState | ((s: AnyState) => AnyState)) => void;
};

const NOW = 1_000_000;
const IDS = ['s1', 's2', 's3'];
const sess = (sessionId: string) => ({ sessionId, name: `Name ${sessionId}`, createdAt: 1, isBusy: false, model: null, cwd: '/tmp' });
const live = (over: AnyState = {}) => ({
  messages: [],
  health: 'healthy',
  isIdle: true,
  activeAgents: [],
  isPlanPending: false,
  activityState: { state: 'idle', startedAt: 1 },
  ...over,
});
const livePrompt = (requestId: string, expiresAt = NOW + 60_000) =>
  ({ id: requestId, type: 'prompt', content: 'Allow?', timestamp: 1, requestId, expiresAt });
const reply = (id: string) => ({ id, type: 'response', content: 'hi', timestamp: 1 });

function patchState(id: string, over: AnyState | ((ss: AnyState) => AnyState)) {
  act(() => {
    store.setState((s) => {
      const cur = s.sessionStates[id];
      const next = typeof over === 'function' ? over(cur) : over;
      return { sessionStates: { ...s.sessionStates, [id]: { ...cur, ...next } } };
    });
  });
}

let busy: BackgroundBusySession[] = [];
let hookRenders = 0;
function ScreenProbe() {
  busy = useBackgroundBusySessions();
  hookRenders++;
  return null;
}

let tree: ReactTestRenderer;
let pickerRenders = 0;

function tab(id: string) {
  return tree.root.findAllByType(TouchableOpacity)
    .find((t) => t.props.accessibilityRole === 'tab' && String(t.props.accessibilityLabel).startsWith(`Session Name ${id}`))!;
}
const label = (id: string) => String(tab(id).props.accessibilityLabel);
const hint = (id: string) => tab(id).props.accessibilityHint as string | undefined;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  store.setState({
    sessions: IDS.map(sess),
    activeSessionId: 's1',
    sessionStates: Object.fromEntries(IDS.map((id) => [id, live()])),
    sessionNotifications: [],
    switchSession: jest.fn(),
    destroySession: jest.fn(),
    renameSession: jest.fn(),
  });
  pickerRenders = 0;
  hookRenders = 0;
  act(() => {
    tree = renderer.create(
      <>
        <Profiler id="picker" onRender={() => { pickerRenders++; }}>
          <SessionPicker onCreatePress={() => {}} />
        </Profiler>
        <ScreenProbe />
      </>,
    );
  });
});

afterEach(() => {
  act(() => tree.unmount());
  jest.useRealTimers();
});

it.each([
  { crashed: false, worktree: false },
  { crashed: false, worktree: true },
  { crashed: true, worktree: false },
  { crashed: true, worktree: true },
])('confirms deleting an Ollama session (crashed=$crashed, worktree=$worktree)', ({ crashed, worktree }) => {
  const destroySession = jest.fn();
  act(() => {
    store.setState({
      sessions: [{ ...sess('s1'), worktree: !worktree }, { ...sess('s2'), provider: 'ollama', worktree }],
      destroySession,
    });
  });
  if (crashed) patchState('s2', { health: 'crashed' });
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    act(() => { tab('s2').props.onLongPress(); });
    if (!crashed) {
      const menu = alert.mock.calls[0]![2]!;
      act(() => { menu.find(button => button.text === 'Delete')!.onPress!(); });
    }
    const [title, message, buttons] = alert.mock.calls[crashed ? 0 : 1]!;
    expect(title).toBe(crashed ? 'Name s2 (crashed)' : 'Delete Session');
    const prompt = crashed
      ? 'This session has crashed and is no longer running.'
      : 'Delete "Name s2"? This will end the session on all connected devices.';
    expect(message).toBe(prompt + (worktree
      ? '\n\nOn older servers, deleting this session can remove its working folder, including saved files. Before deleting, copy any files you want to keep to a location outside that folder.'
      : ''));

    const cancel = buttons!.find(button => button.text === 'Cancel')!;
    expect(cancel.style).toBe('cancel');
    act(() => { cancel.onPress?.(); });
    expect(destroySession).not.toHaveBeenCalled();

    const action = crashed ? 'Delete Crashed Session' : 'Delete';
    act(() => { buttons!.find(button => button.text === action)!.onPress!(); });
    expect(destroySession.mock.calls).toEqual([['s2']]);
  } finally {
    alert.mockRestore();
  }
});

describe('tab strip live state (#9925)', () => {
  it('a background session receiving messages does not re-render the strip or the screen hook', () => {
    const p0 = pickerRenders;
    const h0 = hookRenders;
    for (let i = 0; i < 5; i++) patchState('s2', (ss) => ({ messages: [...ss.messages, reply(`m${i}`)] }));
    expect(pickerRenders).toBe(p0);
    expect(hookRenders).toBe(h0);
  });

  it('shows and clears the permission dot as a prompt arrives and is answered', () => {
    patchState('s2', { messages: [reply('m1'), livePrompt('r1')] });
    expect(label('s2')).toContain('waiting for your permission');
    patchState('s2', (ss) => ({ messages: ss.messages.map((m: AnyState) => (m.requestId === 'r1' ? { ...m, answered: 'allow' } : m)) }));
    expect(label('s2')).not.toContain('waiting for your permission');
  });

  it('a prompt that timed out clears on the next store change, as before', () => {
    patchState('s2', { messages: [livePrompt('r1', NOW + 1_000)] });
    expect(label('s2')).toContain('waiting for your permission');
    act(() => { jest.setSystemTime(NOW + 1_000); });
    // Any store change re-reads the clock (before #9925: any sessionStates change).
    patchState('s3', (ss) => ({ messages: [...ss.messages, reply('m1')] }));
    expect(label('s2')).not.toContain('waiting for your permission');
  });

  it('follows health, live turn state and background shells', () => {
    patchState('s2', { isIdle: false });
    expect(hint('s2')).toBe('Session is currently processing');
    patchState('s2', { isIdle: true, pendingBackgroundShells: [{ id: 'sh1' }] });
    expect(label('s2')).toContain('waiting on 1 background shell');
    patchState('s3', { health: 'crashed' });
    expect(hint('s3')).toBe('Session has crashed and needs attention');
  });

  it('a tab with no live state yet falls back to the session list\'s busy flag', () => {
    act(() => {
      store.setState((s) => {
        const { s3: _gone, ...rest } = s.sessionStates;
        return { sessions: s.sessions.map((x: AnyState) => (x.sessionId === 's3' ? { ...x, isBusy: true } : x)), sessionStates: rest };
      });
    });
    expect(hint('s3')).toBe('Session is currently processing');
  });

  it('the screen hook lists a background session when its activity changes', () => {
    expect(busy).toEqual([]);
    patchState('s2', { activityState: { state: 'thinking', startedAt: 5 } });
    expect(busy.map((b) => [b.sessionId, b.label, b.startedAt])).toEqual([['s2', 'Thinking...', 5]]);
    // The active session is never listed.
    patchState('s1', { activityState: { state: 'busy', startedAt: 6 } });
    expect(busy.map((b) => b.sessionId)).toEqual(['s2']);
    act(() => { store.setState({ activeSessionId: 's3' }); });
    expect(busy.map((b) => b.sessionId)).toEqual(['s1', 's2']);
    patchState('s2', { activityState: { state: 'idle', startedAt: 7 } });
    expect(busy.map((b) => b.sessionId)).toEqual(['s1']);
  });
});
