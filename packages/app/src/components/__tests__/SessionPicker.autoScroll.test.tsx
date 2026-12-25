/**
 * #9926 — the session tab strip scrolls the active tab into view only when the
 * active session changes (or on first layout). Badge, busy-dot and count changes
 * re-lay out the tabs and change the content width; none of that may move the
 * strip, and nothing moves it while the user drags or flings it, or just after.
 *
 * Rendered through the real SessionPicker against a real (reactive) zustand
 * store. The Jest renderer has no layout engine, so each test reports the
 * layouts a device would (tab x/width, viewport, content width) by calling the
 * same onLayout / onContentSizeChange props the native side calls.
 */
import React from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { ScrollView, TouchableOpacity } from 'react-native';

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});

import { useConnectionStore } from '../../store/connection';
import { SessionPicker, USER_SCROLL_QUIET_MS } from '../SessionPicker';

type AnyState = Record<string, any>;
const store = useConnectionStore as unknown as {
  setState: (partial: AnyState | ((s: AnyState) => AnyState)) => void;
};

const IDS = ['s1', 's2', 's3', 's4', 's5'];
const sess = (sessionId: string) => ({ sessionId, name: `Name ${sessionId}`, createdAt: 1, isBusy: false, model: null, cwd: '/tmp' });
const live = (over: AnyState = {}) =>
  ({ messages: [], health: 'healthy', isIdle: true, activeAgents: [], isPlanPending: false, ...over });

const PAD = 8;
const GAP = 6;
const VIEWPORT = 200;

function seed() {
  store.setState({
    sessions: IDS.map(sess),
    activeSessionId: 's2',
    sessionStates: Object.fromEntries(IDS.map((id) => [id, live()])),
    sessionNotifications: [],
    switchSession: jest.fn(),
    destroySession: jest.fn(),
    renameSession: jest.fn(),
  });
}

function patchState(id: string, over: AnyState) {
  act(() => {
    store.setState((s) => ({ sessionStates: { ...s.sessionStates, [id]: { ...s.sessionStates[id], ...over } } }));
  });
}

interface Strip {
  tree: ReactTestRenderer;
  scrollTo: jest.Mock;
  scroll: () => ReturnType<ReactTestRenderer['root']['findByType']>;
  /** Report every tab's layout, left to right, with optional per-tab widths. */
  layoutTabs: (widths?: Record<string, number>) => Record<string, { x: number; width: number }>;
}

// Every tree this file mounts; afterEach unmounts them, so a tree a failed
// assertion left mounted cannot react to the next test's store updates.
const mounted: ReactTestRenderer[] = [];

function mountStrip(): Strip {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<SessionPicker onCreatePress={() => {}} />);
  });
  mounted.push(tree);
  const scroll = () => tree.root.findByType(ScrollView);
  const scrollTo = jest.fn();
  // The ScrollView instance is what the picker's ref holds.
  (scroll().instance as { scrollTo: unknown }).scrollTo = scrollTo;
  const layoutTabs = (widths: Record<string, number> = {}) => {
    const ids = (tree.root.findAllByType(TouchableOpacity)
      .filter((t) => t.props.accessibilityRole === 'tab'));
    const out: Record<string, { x: number; width: number }> = {};
    let x = PAD;
    act(() => {
      for (const t of ids) {
        const id = String(t.props.accessibilityLabel).replace(/^Session Name (s\d+).*$/, '$1');
        const width = widths[id] ?? 100;
        t.props.onLayout({ nativeEvent: { layout: { x, y: 0, width, height: 32 } } });
        out[id] = { x, width };
        x += width + GAP;
      }
      scroll().props.onContentSizeChange(x + 32 + PAD, 44);
    });
    return out;
  };
  return { tree, scrollTo, scroll, layoutTabs };
}

const centred = (l: { x: number; width: number }) => Math.max(0, l.x - (VIEWPORT - l.width) / 2);

function firstLayout(strip: Strip) {
  act(() => {
    strip.scroll().props.onLayout({ nativeEvent: { layout: { width: VIEWPORT, height: 44 } } });
  });
  return strip.layoutTabs();
}

beforeEach(() => {
  jest.useFakeTimers();
  // A clock well past zero, so "time since the last user scroll" starts large.
  jest.setSystemTime(1_000_000);
  seed();
});
afterEach(() => {
  act(() => {
    for (const t of mounted.splice(0)) t.unmount();
  });
  jest.useRealTimers();
});

describe('session tab strip auto-scroll (#9926)', () => {
  it('first layout brings the active tab into view once', () => {
    const strip = mountStrip();
    const layouts = firstLayout(strip);
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
    expect(strip.scrollTo).toHaveBeenCalledWith({ x: centred(layouts.s2!), animated: true });
    act(() => strip.tree.unmount());
  });

  it('unrelated store updates and the re-layouts they cause do not scroll', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();

    // A background session goes busy: its busy dot widens its tab.
    patchState('s4', { isIdle: false });
    strip.layoutTabs({ s4: 110 });
    // A new message in another background session.
    patchState('s3', { messages: [{ id: 'm1', type: 'response', content: 'hi', timestamp: 1 }] });
    // A pending permission prompt in another: its dot widens that tab.
    patchState('s5', { messages: [{ id: 'p1', type: 'prompt', content: 'Allow?', timestamp: 1, requestId: 'r1', expiresAt: Date.now() + 60_000 }] });
    strip.layoutTabs({ s4: 110, s5: 110 });
    // A notification badge on the tab before the active one shifts the active tab.
    act(() => {
      store.setState({ sessionNotifications: [{ id: 'n1', sessionId: 's1', sessionName: 'Name s1', eventType: 'question', message: 'q', timestamp: 1 }] });
    });
    strip.layoutTabs({ s1: 120, s4: 110, s5: 110 });
    // The active tab's own busy dot changes its width.
    patchState('s2', { isIdle: false });
    strip.layoutTabs({ s1: 120, s2: 110, s4: 110, s5: 110 });
    // A background session is added at the end.
    act(() => {
      store.setState((s) => ({ sessions: [...s.sessions, sess('s6')] }));
    });
    strip.layoutTabs({ s1: 120, s2: 110, s4: 110, s5: 110 });

    expect(strip.scrollTo).not.toHaveBeenCalled();
    act(() => strip.tree.unmount());
  });

  it('switching the active session scrolls to the new tab', () => {
    const strip = mountStrip();
    const layouts = firstLayout(strip);
    strip.scrollTo.mockClear();
    act(() => { store.setState({ activeSessionId: 's4' }); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
    expect(strip.scrollTo).toHaveBeenCalledWith({ x: centred(layouts.s4!), animated: true });
    act(() => strip.tree.unmount());
  });

  it('a drag, and the quiet period after it, hold off the scroll; it then happens once, to the latest tab', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();

    act(() => { strip.scroll().props.onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { store.setState({ activeSessionId: 's5' }); });
    expect(strip.scrollTo).not.toHaveBeenCalled();

    act(() => { strip.scroll().props.onScrollEndDrag({ nativeEvent: {} }); });
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS - 100); });
    act(() => { store.setState({ activeSessionId: 's1' }); });
    expect(strip.scrollTo).not.toHaveBeenCalled();

    // Re-layouts and content changes during the wait never scroll.
    strip.layoutTabs({ s1: 120 });
    expect(strip.scrollTo).not.toHaveBeenCalled();

    act(() => { jest.advanceTimersByTime(200); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
    expect(strip.scrollTo).toHaveBeenCalledWith({ x: centred({ x: PAD, width: 120 }), animated: true });
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS * 3); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
  });

  it('a drag restarting inside the wait postpones the scroll again', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();
    const props = () => strip.scroll().props;
    act(() => { props().onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { props().onScrollEndDrag({ nativeEvent: {} }); });
    act(() => { store.setState({ activeSessionId: 's5' }); });
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS - 100); });
    act(() => { props().onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { props().onScrollEndDrag({ nativeEvent: {} }); });
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS - 100); });
    expect(strip.scrollTo).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(200); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
  });

  it('unmounting before the quiet period ends cancels the scroll', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();
    act(() => { strip.scroll().props.onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { strip.scroll().props.onScrollEndDrag({ nativeEvent: {} }); });
    const timeouts = jest.spyOn(global, 'setTimeout');
    const clears = jest.spyOn(global, 'clearTimeout');
    act(() => { store.setState({ activeSessionId: 's5' }); });
    const handle = timeouts.mock.results[timeouts.mock.results.length - 1]!.value;
    act(() => strip.tree.unmount());
    // The quiet-period timer is cleared, not left to fire on an unmounted picker.
    expect(clears).toHaveBeenCalledWith(handle);
    timeouts.mockRestore();
    clears.mockRestore();
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS * 2); });
    expect(strip.scrollTo).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a fling whose momentum end never arrives cannot block the strip for good', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();
    const props = () => strip.scroll().props;
    act(() => { props().onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { props().onScrollEndDrag({ nativeEvent: {} }); });
    act(() => { props().onMomentumScrollBegin({ nativeEvent: {} }); });
    // No onMomentumScrollEnd (interrupted by a programmatic scroll).
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS + 500); });
    act(() => { store.setState({ activeSessionId: 's4' }); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
  });

  it('a fling after the drag holds off the scroll until it settles, plus the quiet period', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();
    const props = () => strip.scroll().props;

    act(() => { props().onScrollBeginDrag({ nativeEvent: {} }); });
    act(() => { props().onScrollEndDrag({ nativeEvent: {} }); });
    act(() => { props().onMomentumScrollBegin({ nativeEvent: {} }); });
    // The fling keeps reporting scroll events for longer than the quiet period.
    for (let i = 0; i < 4; i++) {
      act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS - 200); });
      act(() => { props().onScroll({ nativeEvent: { contentOffset: { x: 10 * i } } }); });
    }
    act(() => { store.setState({ activeSessionId: 's5' }); });
    expect(strip.scrollTo).not.toHaveBeenCalled();

    act(() => { props().onMomentumScrollEnd({ nativeEvent: {} }); });
    act(() => { jest.advanceTimersByTime(USER_SCROLL_QUIET_MS - 100); });
    expect(strip.scrollTo).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(200); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
  });

  it('momentum from the strip\'s own animated scroll does not count as the user', () => {
    const strip = mountStrip();
    firstLayout(strip);
    strip.scrollTo.mockClear();
    const props = () => strip.scroll().props;
    act(() => { store.setState({ activeSessionId: 's4' }); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(1);
    // iOS reports momentum for a programmatic animated scrollTo.
    act(() => { props().onMomentumScrollBegin({ nativeEvent: {} }); });
    act(() => { props().onMomentumScrollEnd({ nativeEvent: {} }); });
    act(() => { store.setState({ activeSessionId: 's1' }); });
    expect(strip.scrollTo).toHaveBeenCalledTimes(2);
    act(() => strip.tree.unmount());
  });
});
