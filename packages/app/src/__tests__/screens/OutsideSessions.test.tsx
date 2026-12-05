/**
 * "Outside Chroxy" section + polling on MissionControlScreen (#9529).
 * Synthetic fixtures only; store, navigation focus and lifecycle are mocked.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { createEmptyActivityState } from '@chroxy/store-core';
import { MissionControlScreen } from '../../screens/MissionControlScreen';
import { OUTSIDE_SESSIONS_POLL_MS, OUTSIDE_EMPTY_TEXT, OUTSIDE_ERROR_TEXT } from '../../components/OutsideSessionsSection';

let mockStoreState: Record<string, unknown> = {};
let mockFocused = true;
let mockPhase = 'connected';
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector(mockStoreState),
}));
jest.mock('../../store/connection-lifecycle', () => ({
  useConnectionLifecycleStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ connectionPhase: mockPhase }),
}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused }));

const NOW = 1_800_000_000_000;

function snap(sessions: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return { type: 'external_sessions_snapshot', generatedAt: new Date(NOW).toISOString(), sessions, ...extra };
}
function entry(over: Record<string, unknown> = {}) {
  return {
    source: 'claude-hooks', sessionId: 'x1', name: 'proj-a', project: 'proj-a', cwd: '/w/proj-a',
    status: 'running', subagents: 0, lastActivityTs: NOW - 5_000, ...over,
  };
}

function hostByTestId(root: ReactTestInstance, id: string): ReactTestInstance | null {
  const m = root.findAll((n) => n.props?.testID === id && typeof n.type === 'string');
  return m[0] ?? null;
}
function textOf(n: ReactTestInstance | null): string {
  if (!n) return '';
  const out: string[] = [];
  const walk = (x: ReactTestInstance | string | number): void => {
    if (typeof x === 'string' || typeof x === 'number') { out.push(String(x)); return; }
    for (const c of x.children ?? []) walk(c as ReactTestInstance | string);
  };
  walk(n);
  return out.join('');
}

describe('Outside Chroxy section (#9529)', () => {
  let tree: renderer.ReactTestRenderer | null = null;
  let request: jest.Mock;

  function setState(snapshot: unknown) {
    mockStoreState = {
      sessions: [], activity: createEmptyActivityState(),
      requestExternalSessions: request, externalSessionsSnapshot: snapshot,
    };
  }
  function mount() {
    act(() => { tree = renderer.create(<MissionControlScreen />); });
    return tree!.root;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    request = jest.fn(() => true);
    mockFocused = true;
    mockPhase = 'connected';
    setState(null);
  });
  afterEach(() => {
    if (tree) { act(() => tree!.unmount()); tree = null; }
    jest.useRealTimers();
  });

  it('requests on focus and every 15 s, never stacking intervals across re-renders', () => {
    mount();
    expect(request).toHaveBeenCalledTimes(1);
    act(() => { jest.advanceTimersByTime(OUTSIDE_SESSIONS_POLL_MS); });
    expect(request).toHaveBeenCalledTimes(2);
    // A re-render with an equal-identity request must not add a second timer.
    act(() => { tree!.update(<MissionControlScreen />); });
    act(() => { jest.advanceTimersByTime(OUTSIDE_SESSIONS_POLL_MS * 2); });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('stops polling on blur and on unmount', () => {
    mount();
    expect(request).toHaveBeenCalledTimes(1);
    mockFocused = false;
    act(() => { tree!.update(<MissionControlScreen />); });
    act(() => { jest.advanceTimersByTime(OUTSIDE_SESSIONS_POLL_MS * 3); });
    expect(request).toHaveBeenCalledTimes(1);

    mockFocused = true;
    act(() => { tree!.update(<MissionControlScreen />); });
    expect(request).toHaveBeenCalledTimes(2);
    act(() => { tree!.unmount(); });
    tree = null;
    act(() => { jest.advanceTimersByTime(OUTSIDE_SESSIONS_POLL_MS * 3); });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not request while disconnected, and resumes on connect', () => {
    mockPhase = 'disconnected';
    mount();
    act(() => { jest.advanceTimersByTime(OUTSIDE_SESSIONS_POLL_MS * 3); });
    expect(request).not.toHaveBeenCalled();
    mockPhase = 'connected';
    act(() => { tree!.update(<MissionControlScreen />); });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('renders nothing before any reply (old server) without crashing', () => {
    const root = mount();
    expect(hostByTestId(root, 'outside-sessions')).toBeNull();
    expect(hostByTestId(root, 'mission-control-empty')).not.toBeNull();
  });

  it('renders waiting prominently (not colour-only), source labels, subagents and age', () => {
    setState(snap([
      entry({ sessionId: 'w1', name: 'needs-you', status: 'waiting', subagents: 2, lastActivityTs: NOW - 5 * 60_000 }),
      entry({ sessionId: 'c1', name: 'codex-proj', source: 'codex-hooks', status: 'running' }),
      entry({ sessionId: 'i1', name: 'sleepy', source: 'other-src', status: 'idle', lastActivityTs: NOW - 3 * 3600_000 }),
    ]));
    const root = mount();
    expect(textOf(hostByTestId(root, 'outside-session-status-w1'))).toBe('! Waiting for approval');
    expect(textOf(hostByTestId(root, 'outside-session-meta-w1'))).toBe('Claude Code · 2 subagents · 5m ago');
    expect(textOf(hostByTestId(root, 'outside-session-status-c1'))).toBe('Working');
    expect(textOf(hostByTestId(root, 'outside-session-meta-c1'))).toBe('Codex · just now');
    expect(textOf(hostByTestId(root, 'outside-session-status-i1'))).toBe('Idle');
    expect(textOf(hostByTestId(root, 'outside-session-meta-i1'))).toBe('other-src · 3h ago');
  });

  it('rows are read-only: no pressable descendants', () => {
    setState(snap([entry({ status: 'waiting' })]));
    const root = mount();
    const section = hostByTestId(root, 'outside-sessions')!;
    expect(section.findAll((n) => typeof n.props?.onPress === 'function')).toHaveLength(0);
  });

  it('shows the empty-state copy for an empty list', () => {
    setState(snap([]));
    const root = mount();
    expect(textOf(hostByTestId(root, 'outside-sessions-empty'))).toBe(OUTSIDE_EMPTY_TEXT);
  });

  it('shows a one-line explanation for a session-bound refusal instead of an empty list', () => {
    setState(snap([], { error: { code: 'SESSION_BOUND', message: 'nope' } }));
    const root = mount();
    expect(textOf(hostByTestId(root, 'outside-sessions-error'))).toBe(OUTSIDE_ERROR_TEXT);
    expect(hostByTestId(root, 'outside-sessions-empty')).toBeNull();
  });
});
