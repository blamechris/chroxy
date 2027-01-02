/**
 * #9926 — the phone session overview keeps its order while open, and a stream
 * delta into one session re-renders at most that session's card.
 *
 * Rendered through the real SessionOverview against a real (reactive) zustand
 * store, so store updates re-render the component the way the app does. Render
 * counts come from the shared dev-only counter in @chroxy/store-core.
 */
import React from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, TouchableOpacity, Platform, AccessibilityInfo } from 'react-native';
import { getRenderCount, resetRenderCounts } from '@chroxy/store-core';

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});

import { useConnectionStore } from '../../store/connection';
import { SessionOverview, mergeStableOrder } from '../SessionOverview';

type AnyState = Record<string, any>;
const store = useConnectionStore as unknown as {
  setState: (partial: AnyState | ((s: AnyState) => AnyState)) => void;
  getState: () => AnyState;
};

const sess = (sessionId: string, name: string, createdAt: number) =>
  ({ sessionId, name, createdAt, isBusy: false, model: null });
const live = (over: AnyState = {}) =>
  ({ messages: [], health: 'healthy', isIdle: true, activeAgents: [], isPlanPending: false, ...over });
const question = () => ({ messages: [{ id: 'question', type: 'prompt', toolUseId: 'q', content: 'Example?', timestamp: 1 }] });

let switchSession: jest.Mock;

function seed(over: AnyState = {}) {
  switchSession = jest.fn();
  store.setState({
    // Store order is creation order; the overview sorts newest first.
    sessions: [sess('a', 'Alpha', 1), sess('b', 'Beta', 2), sess('c', 'Gamma', 3)],
    activeSessionId: 'a',
    sessionStates: { a: live(), b: live(), c: live() },
    sessionNotifications: [],
    switchSession,
    destroySession: jest.fn(),
    renameSession: jest.fn(),
    totalCost: null,
    costBudget: null,
    ...over,
  });
}

/** Patch one session's live state, the way the store's handlers do (new slot object). */
function patchState(id: string, over: AnyState) {
  act(() => {
    store.setState((s) => ({ sessionStates: { ...s.sessionStates, [id]: { ...s.sessionStates[id], ...over } } }));
  });
}

// Every tree this file mounts. A failed assertion skips a test's own unmount,
// and a tree left subscribed to the shared store would count renders in the
// next test, so afterEach unmounts them all.
const mounted: ReactTestRenderer[] = [];

function mount(onClose: () => void = () => {}): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<SessionOverview onClose={onClose} />);
  });
  mounted.push(tree);
  return tree;
}

const cards = (tree: ReactTestRenderer) =>
  tree.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityRole === 'button'
    && String(n.props.accessibilityLabel ?? '').startsWith('Session '));
const labels = (tree: ReactTestRenderer) => cards(tree).map((n) => String(n.props.accessibilityLabel));
const names = (tree: ReactTestRenderer) => labels(tree).map((l) => l.split(',')[0]!.replace('Session ', ''));
const labelOf = (tree: ReactTestRenderer, name: string) => labels(tree).find((l) => l.startsWith(`Session ${name},`));
const needsYou = (tree: ReactTestRenderer) =>
  tree.root.findAll((n) => typeof n.type === 'string' && n.props.testID === 'session-overview-needs-you');

beforeEach(() => {
  jest.useFakeTimers();
  seed();
});
afterEach(() => {
  act(() => {
    for (const t of mounted.splice(0)) t.unmount();
  });
  jest.useRealTimers();
});

it.each([true, false])('warns only for the selected card’s own working folder (worktree=%s)', (worktree) => {
  const destroySession = jest.fn();
  seed({
    sessions: [
      { ...sess('a', 'Alpha', 1), worktree: !worktree },
      { ...sess('b', 'Beta', 2), worktree },
    ],
    destroySession,
  });
  const tree = mount();
  const beta = tree.root.findAllByType(TouchableOpacity)
    .find((t) => String(t.props.accessibilityLabel ?? '').startsWith('Session Beta,'))!;
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    act(() => { beta.props.onLongPress(); });
    const menu = alert.mock.calls[0]![2]!;
    act(() => { menu.find(button => button.text === 'Delete')!.onPress!(); });
    const [title, message, buttons] = alert.mock.calls[1]!;
    expect(title).toBe('Delete Session');
    expect(message).toBe('Delete "Beta"?' + (worktree
      ? '\n\nOn older servers, deleting this session can remove its working folder, including saved files. Before deleting, copy any files you want to keep to a location outside that folder.'
      : ''));
    const cancel = buttons!.find(button => button.text === 'Cancel')!;
    expect(cancel.style).toBe('cancel');
    act(() => { cancel.onPress?.(); });
    expect(destroySession).not.toHaveBeenCalled();
    act(() => { buttons!.find(button => button.text === 'Delete')!.onPress!(); });
    expect(destroySession.mock.calls).toEqual([['b']]);
    expect(switchSession).not.toHaveBeenCalled();
  } finally {
    alert.mockRestore();
  }
});

describe('SessionOverview order is stable while open (#9926)', () => {
  it('a background session going busy and idle updates its card in place, never moves it', () => {
    const tree = mount();
    // All idle: active first, then newest first.
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);

    patchState('b', { isIdle: false });
    expect(labelOf(tree, 'Beta')).toContain('Working');
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);

    patchState('c', { isIdle: false });
    patchState('b', { isIdle: true });
    patchState('b', { activeAgents: [{ toolUseId: 't1', description: 'explore', startedAt: 1 }] });
    expect(labelOf(tree, 'Beta')).toContain('Agents Running');
    expect(labelOf(tree, 'Gamma')).toContain('Working');
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);
    act(() => tree.unmount());
  });

  it('a session that starts needing the user keeps its place; its badge and the header count say so', () => {
    const tree = mount();
    expect(needsYou(tree)).toHaveLength(0);
    act(() => {
      store.setState({
        sessionNotifications: [{ id: 'n1', sessionId: 'b', sessionName: 'Beta', eventType: 'permission', message: 'Allow Bash?', timestamp: 1 }],
      });
    });
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);
    expect(labelOf(tree, 'Beta')).toContain('Needs Attention');
    expect(needsYou(tree)).toHaveLength(0); // notification alone is not a live card
    patchState('b', { messages: [{ id: 'p', type: 'prompt', requestId: 'req', expiresAt: Date.now() + 1000 }] });
    const [chip] = needsYou(tree);
    expect(chip?.props.accessibilityLabel).toBe('1 session needs you');

    patchState('c', { isPlanPending: true });
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);
    expect(labelOf(tree, 'Gamma')).toContain('Needs Approval');
    expect(needsYou(tree)[0]?.props.accessibilityLabel).toBe('1 session needs you');
    patchState('c', question());
    expect(needsYou(tree)[0]?.props.accessibilityLabel).toBe('2 sessions need you');
    act(() => tree.unmount());
  });

  it('opens the named session once from Needs you and retires the shortcut without moving cards', () => {
    const onClose = jest.fn();
    const tree = mount(onClose);
    const prompt = { id: 'p', type: 'prompt', requestId: 'req', expiresAt: Date.now() + 500 };
    patchState('b', { messages: [prompt, prompt] });
    const shortcuts = () => tree.root.findAllByType(TouchableOpacity)
      .filter(n => n.props.accessibilityLabel === 'Open Beta, Permission');
    expect(shortcuts()).toHaveLength(1);
    act(() => shortcuts()[0]!.props.onPress());
    expect(switchSession).toHaveBeenCalledWith('b');
    expect(switchSession).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveProperty('answered');
    act(() => jest.advanceTimersByTime(500));
    expect(shortcuts()).toHaveLength(0);
    expect(needsYou(tree)).toHaveLength(0);
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta']);
  });

  it('the needs-you chip is a polite live region with a text role', () => {
    const tree = mount();
    patchState('b', question());
    const [chip] = needsYou(tree);
    expect(chip?.props.accessibilityLiveRegion).toBe('polite');
    expect(chip?.props.accessibilityRole).toBe('text');
    act(() => tree.unmount());
  });

  describe('iOS announcement of the needs-you count', () => {
    const realOS = Platform.OS;
    let announce: jest.SpyInstance;
    beforeEach(() => {
      (Platform as { OS: string }).OS = 'ios';
      announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
      announce.mockClear();
    });
    afterEach(() => {
      (Platform as { OS: string }).OS = realOS;
      announce.mockRestore();
    });

    it('announces the first live question but ignores a stale plan flag', () => {
      const tree = mount();
      patchState('b', { isPlanPending: true });
      expect(announce).not.toHaveBeenCalled();
      patchState('b', question());
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith('1 session needs you');
      act(() => tree.unmount());
    });

    it('announces when the count increases, not on mount and not when it falls', () => {
      patchState('a', question());
      const tree = mount();
      expect(announce).not.toHaveBeenCalled();
      patchState('b', question());
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenLastCalledWith('2 sessions need you');
      patchState('b', { messages: [] });
      expect(announce).toHaveBeenCalledTimes(1);
      act(() => tree.unmount());
    });

    it('does not announce on Android', () => {
      (Platform as { OS: string }).OS = 'android';
      const tree = mount();
      patchState('b', question());
      expect(announce).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });
  });

  it('a crashed session needs the user and is counted', () => {
    const tree = mount();
    patchState('c', { health: 'crashed' });
    expect(labelOf(tree, 'Gamma')).toContain('Crashed');
    expect(needsYou(tree)[0]?.props.accessibilityLabel).toBe('1 session needs you');
    patchState('b', question());
    expect(needsYou(tree)[0]?.props.accessibilityLabel).toBe('2 sessions need you');
    act(() => tree.unmount());
  });

  it('all the cards share one timer', () => {
    const spy = jest.spyOn(global, 'setInterval');
    const clear = jest.spyOn(global, 'clearInterval');
    const tree = mount();
    expect(cards(tree).length).toBeGreaterThan(1);
    expect(spy).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
    expect(clear).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    clear.mockRestore();
  });

  it('a session added while open goes after the ones shown; a removed one drops out', () => {
    const tree = mount();
    act(() => {
      store.setState((s) => ({
        sessions: [...s.sessions, sess('d', 'Delta', 4)],
        sessionStates: { ...s.sessionStates, d: live() },
      }));
    });
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Beta', 'Delta']);
    act(() => {
      store.setState((s) => ({ sessions: s.sessions.filter((x: AnyState) => x.sessionId !== 'b') }));
    });
    expect(names(tree)).toEqual(['Alpha', 'Gamma', 'Delta']);
    act(() => tree.unmount());
  });

  it('sessions that arrive after it opened empty are sorted by the usual rule', () => {
    seed({ sessions: [], sessionStates: {} });
    const tree = mount();
    expect(names(tree)).toEqual([]);
    act(() => {
      store.setState({
        sessions: [sess('a', 'Alpha', 1), sess('b', 'Beta', 2), sess('c', 'Gamma', 3)],
        sessionStates: { a: live(), b: live(), c: live({ isIdle: false }) },
      });
    });
    expect(names(tree)).toEqual(['Gamma', 'Alpha', 'Beta']);
    act(() => tree.unmount());
  });

  it('re-opening the overview sorts again', () => {
    const first = mount();
    patchState('b', { isIdle: false });
    expect(names(first)).toEqual(['Alpha', 'Gamma', 'Beta']);
    act(() => first.unmount());
    const second = mount();
    expect(names(second)).toEqual(['Beta', 'Alpha', 'Gamma']);
    act(() => second.unmount());
  });

  it('tapping a card still switches to it and closes the overview', () => {
    const onClose = jest.fn();
    const tree = mount(onClose);
    const gamma = tree.root.findAllByType(TouchableOpacity)
      .find((t) => String(t.props.accessibilityLabel ?? '').startsWith('Session Gamma,'))!;
    act(() => { gamma.props.onPress(); });
    expect(switchSession).toHaveBeenCalledWith('c');
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });
});

describe('mergeStableOrder (#9926)', () => {
  const k = (sessionId: string, rank: number, createdAt: number) => ({ sessionId, rank, createdAt });

  it('returns the previous order itself when the set is unchanged, whatever the ranks say', () => {
    const prev = ['a', 'b'];
    expect(mergeStableOrder(prev, [k('b', 0, 2), k('a', 5, 1)], 'a')).toBe(prev);
  });

  it('sorts a first batch by status, then active, then newest', () => {
    expect(mergeStableOrder([], [k('a', 5, 1), k('b', 5, 2), k('c', 4, 3)], 'a')).toEqual(['c', 'a', 'b']);
  });
});

describe('SessionOverview render scope (#9926)', () => {
  const response = (content: string) => ({ id: 'm1', type: 'response', content, timestamp: 1 });

  /** One stream delta into session c: the store replaces only the streamed message. */
  function delta(text: string) {
    act(() => {
      store.setState((s) => {
        const msgs = s.sessionStates.c.messages as AnyState[];
        const last = msgs[msgs.length - 1]!;
        return {
          sessionStates: {
            ...s.sessionStates,
            c: { ...s.sessionStates.c, messages: [...msgs.slice(0, -1), { ...last, content: last.content + text }] },
          },
        };
      });
    });
  }

  it('N stream deltas into one session re-render at most that card, never the list or the other cards', () => {
    seed({ sessionStates: { a: live(), b: live(), c: live({ isIdle: false, messages: [response('Hel')] }) } });
    resetRenderCounts();
    const tree = mount();
    // Control: the counter is live for the list and every card.
    expect(getRenderCount('SessionOverview')).toBeGreaterThanOrEqual(1);
    const list0 = getRenderCount('SessionOverview');
    const a0 = getRenderCount('SessionCard:a');
    const b0 = getRenderCount('SessionCard:b');
    const c0 = getRenderCount('SessionCard:c');
    expect(Math.min(a0, b0, c0)).toBeGreaterThanOrEqual(1);

    const N = 5;
    for (let i = 0; i < N; i++) delta('lo ');
    expect(getRenderCount('SessionOverview')).toBe(list0);
    expect(getRenderCount('SessionCard:a')).toBe(a0);
    expect(getRenderCount('SessionCard:b')).toBe(b0);
    // The visible preview grew, so card c did re-render, at most once per delta.
    const c1 = getRenderCount('SessionCard:c');
    expect(c1).toBeGreaterThan(c0);
    expect(c1 - c0).toBeLessThanOrEqual(N);

    // Past the 120-character preview the card shows nothing new: no render at all.
    delta('x'.repeat(130));
    const c2 = getRenderCount('SessionCard:c');
    for (let i = 0; i < N; i++) delta(' more');
    expect(getRenderCount('SessionCard:c')).toBe(c2);
    expect(getRenderCount('SessionOverview')).toBe(list0);
    act(() => tree.unmount());
  });

  it('the elapsed-time tick re-renders neither the list nor the cards', () => {
    resetRenderCounts();
    const tree = mount();
    const list0 = getRenderCount('SessionOverview');
    const a0 = getRenderCount('SessionCard:a');
    expect(list0).toBeGreaterThanOrEqual(1);
    act(() => { jest.advanceTimersByTime(15_000); });
    expect(getRenderCount('SessionOverview')).toBe(list0);
    expect(getRenderCount('SessionCard:a')).toBe(a0);
    act(() => tree.unmount());
  });
});
