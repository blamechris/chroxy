/**
 * Render tests for the mobile MissionControlScreen (#5968 PR1).
 *
 * Proves the read-only cross-session view's grouping + rollups by reusing
 * store-core's `selectCrossSessionActivity` over SEEDED `ActivityState` (built
 * with `createEmptyActivityState` + `applyActivitySnapshot`, mirroring the
 * dashboard's CrossSessionMissionControl.test.tsx fixtures). No device, no live
 * feeder or navigator: tests drive the pure `MissionControlBody` directly and
 * the actual `MissionControlScreen` metadata adapter with a mocked store.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import type { ActivityEntry, ActivityState, CrossSessionMeta } from '@chroxy/store-core';
import { createEmptyActivityState, applyActivitySnapshot } from '@chroxy/store-core';
import { MissionControlBody, MissionControlScreen } from '../../screens/MissionControlScreen';

// Exercise the real Screen adapter without loading connection/native side effects.
let mockStoreState: Record<string, unknown> = {};
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector(mockStoreState),
}));

// The Screen polls the outside-session survey only while focused + connected
// (#9529); this file covers the aggregate view, so stay unfocused/disconnected.
// The poll itself is covered by OutsideSessionsSection.test.tsx.
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => false }));
jest.mock('../../store/connection-lifecycle', () => ({
  useConnectionLifecycleStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ connectionPhase: 'disconnected' }),
}));

const T0 = 1_800_000_000_000;

function entry(over: Partial<ActivityEntry> & Pick<ActivityEntry, 'id'>): ActivityEntry {
  const status = over.status ?? 'running';
  const terminal = status === 'done' || status === 'failed';
  return {
    id: over.id,
    kind: over.kind ?? 'tool',
    label: over.label ?? `label-${over.id}`,
    status,
    startedAt: over.startedAt ?? T0,
    endedAt: over.endedAt ?? (terminal ? T0 + 1000 : undefined),
    parentId: over.parentId,
    outputRef: over.outputRef,
  };
}

function stateOf(map: Record<string, ActivityEntry[]>): ActivityState {
  let s = createEmptyActivityState();
  for (const [sid, entries] of Object.entries(map)) {
    s = applyActivitySnapshot(s, { type: 'activity_snapshot', sessionId: sid, schemaVersion: 1, entries });
  }
  return s;
}

const SESSIONS: CrossSessionMeta[] = [
  { sessionId: 's1', cwd: '/home/u/repo-a', name: 'A1' },
  { sessionId: 's2', cwd: '/home/u/repo-a', name: 'A2' },
  { sessionId: 's3', cwd: '/home/u/repo-b', name: 'B1' },
];

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance | null {
  const matches = root.findAll((n) => n.props?.testID === testID);
  return matches.length > 0 ? matches[0] : null;
}

function findAllByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  // Match HOST instances only (`type` is a string like 'Text'/'View'): an RN
  // <Text testID> surfaces both a composite and a host instance carrying the
  // same testID, so an unfiltered findAll double-counts each element.
  return root.findAll((n) => n.props?.testID === testID && typeof n.type === 'string');
}

function textOf(node: ReactTestInstance | null): string {
  if (node === null) return '';
  // Collect every string descendant of the node. Works whether `node` is a
  // composite Text instance OR a host instance (a host <Text>'s children are
  // raw strings, which findAllByType(Text) wouldn't reach) — so this is robust
  // for both findByTestId (composite-first) and findAllByTestId (host-only).
  const out: string[] = [];
  const walk = (n: ReactTestInstance | string): void => {
    if (typeof n === 'string') {
      out.push(n);
      return;
    }
    if (typeof n === 'number') {
      out.push(String(n));
      return;
    }
    for (const child of n.children ?? []) walk(child as ReactTestInstance | string);
  };
  walk(node);
  return out.join('');
}

describe('MissionControlScreen (#5968 PR1)', () => {
  let tree: renderer.ReactTestRenderer | null = null;
  afterEach(() => {
    if (tree) {
      act(() => tree!.unmount());
      tree = null;
    }
  });

  function render(props: React.ComponentProps<typeof MissionControlBody>): renderer.ReactTestRenderer {
    let t!: renderer.ReactTestRenderer;
    act(() => {
      t = renderer.create(<MissionControlBody {...props} />);
    });
    tree = t;
    return t;
  }

  it('renders the empty state when there are no sessions', () => {
    const t = render({ activity: createEmptyActivityState(), sessions: [] });
    expect(findByTestId(t.root, 'mission-control-empty')).not.toBeNull();
    expect(findByTestId(t.root, 'mission-control-group-label')).toBeNull();
  });

  it('groups legacy sessions by cwd with labels and the overall total', () => {
    const activity = stateOf({
      s1: [entry({ id: 'e1', status: 'running' })],
      s2: [entry({ id: 'e2', status: 'blocked' })],
      s3: [entry({ id: 'e3', status: 'failed' })],
    });
    const t = render({ activity, sessions: SESSIONS });

    const labels = findAllByTestId(t.root, 'mission-control-group-label').map((n) => textOf(n));
    expect(labels).toEqual(['repo-a', 'repo-b']);

    // Overall total: 1 running + 1 blocked + 1 failed.
    expect(textOf(findByTestId(t.root, 'mission-control-total-running'))).toContain('1');
    expect(textOf(findByTestId(t.root, 'mission-control-total-blocked'))).toContain('1');
    expect(textOf(findByTestId(t.root, 'mission-control-total-failed'))).toContain('1');
  });

  it('renders a per-session status badge derived from activity entries', () => {
    const activity = stateOf({
      s1: [entry({ id: 'e1', status: 'running' })],
      s2: [entry({ id: 'e2', status: 'blocked' })],
      // s3 has no activity → idle.
    });
    const t = render({ activity, sessions: SESSIONS });

    expect(textOf(findByTestId(t.root, 'mission-control-session-status-s1'))).toBe('Running');
    expect(textOf(findByTestId(t.root, 'mission-control-session-status-s2'))).toBe('Blocked');
    expect(textOf(findByTestId(t.root, 'mission-control-session-status-s3'))).toBe('Idle');
  });

  it('shows a worktree badge only on a group flagged as a worktree', () => {
    const activity = stateOf({ wt: [entry({ id: 'e', status: 'blocked' })] });
    const t = render({
      activity,
      sessions: [
        { sessionId: 'main', cwd: '/home/u/repo-a', name: 'main' },
        { sessionId: 'wt', cwd: '/home/u/.chroxy/worktrees/repo-a-feat', name: 'feat', worktree: true },
      ],
    });
    // Exactly one group carries the worktree badge.
    expect(findAllByTestId(t.root, 'mission-control-group-worktree').length).toBe(1);
  });

  it('passes store repoCwd through the actual Screen adapter and preserves member order, statuses, and totals (#8199)', () => {
    const repo = '/srv/projects/chroxy';
    const sessions = [
      { sessionId: 'wt-b', cwd: '/worktrees/22222222222222222222222222222222', repoCwd: repo, name: 'Worktree B', worktree: true },
      { sessionId: 'main', cwd: repo, name: 'Main' },
      { sessionId: 'wt-a', cwd: '/worktrees/11111111111111111111111111111111', repoCwd: repo, name: 'Worktree A', worktree: true },
    ];
    mockStoreState = { sessions, activity: stateOf({
      'wt-b': [entry({ id: 'b', status: 'blocked' })],
      main: [entry({ id: 'r', status: 'running' })],
      'wt-a': [entry({ id: 'f', status: 'failed' })],
    }) };
    act(() => { tree = renderer.create(<MissionControlScreen />); });
    const root = tree!.root;
    expect(findAllByTestId(root, 'mission-control-group-label').map(textOf)).toEqual(['chroxy']);
    expect(findAllByTestId(root, 'mission-control-group-worktree')).toHaveLength(1);
    const group = findByTestId(root, 'mc-group-srv-projects-chroxy')!;
    expect(group).not.toBeNull();
    expect(group.findAll((n) => typeof n.type === 'string' && /^mc-session-/.test(n.props.testID ?? '')).map((n) => n.props.testID))
      .toEqual(['mc-session-wt-b', 'mc-session-main', 'mc-session-wt-a']);
    for (const [id, status] of [['wt-b', 'Blocked'], ['main', 'Running'], ['wt-a', 'Failed']]) {
      expect(textOf(findByTestId(root, `mission-control-session-status-${id}`))).toBe(status);
    }
    for (const status of ['running', 'blocked', 'failed']) {
      expect(textOf(findByTestId(root, `mission-control-total-${status}`))).toBe(`1 ${status}`);
      expect(textOf(findByTestId(group, `mission-control-group-rollup-${status}`))).toBe(`1 ${status}`);
    }
    // Same IDs + new worktree paths keep the recognizable repository group.
    mockStoreState = { ...mockStoreState, sessions: sessions.map((s) => s.repoCwd ? { ...s, cwd: '/moved/' + s.sessionId } : s) };
    act(() => { tree!.update(<MissionControlScreen />); });
    expect(findAllByTestId(tree!.root, 'mission-control-group-label').map(textOf)).toEqual(['chroxy']);
  });
});
