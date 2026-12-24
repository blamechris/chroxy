/**
 * #9908 — the session tab row on a phone.
 *
 * Rendered through the real SessionPicker / SessionTabActions / SessionOverview
 * with the store mocked. The Jest renderer has no layout engine, so the badge
 * and width checks read the style props that decide layout (flexShrink, maxWidth,
 * overflow, fixed sizes) and do the row arithmetic from them. They prove the
 * layout contract, not pixels on a device; the phone-width screenshot covers that.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { ScrollView, StyleSheet, Text } from 'react-native';

type StoreState = Record<string, unknown>;
let mockState: StoreState = {};
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: StoreState) => unknown) => selector(mockState),
}));

import { SessionPicker, PILL_MAX_WIDTH } from '../SessionPicker';
import { SessionTabActions, SessionMenuActions, TAB_CONTROL_SIZE } from '../SessionTabActions';
import { SessionOverview } from '../SessionOverview';
import { COLORS } from '../../constants/colors';
import { isNarrowWidth } from '../../utils/sessionChromeLayout';
import { realTouch } from '../../test-utils/realTouch';

const TITLE_60 = 'Refactor the websocket reconnect backoff and jitter handling';

const sess = (sessionId: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ sessionId, name, createdAt: 1, model: null, isBusy: false, ...extra });

function setStore(over: StoreState = {}) {
  mockState = {
    sessions: [sess('s1', TITLE_60, { provider: 'docker-byok', worktree: true }), sess('s2', 'Two'), sess('s3', 'Three')],
    activeSessionId: 's1',
    sessionStates: {},
    sessionNotifications: [],
    switchSession: () => {},
    destroySession: () => {},
    renameSession: () => {},
    followMode: false,
    setFollowMode: jest.fn(),
    connectedClients: [{ isSelf: true }, { isSelf: false }],
    totalCost: null,
    costBudget: null,
    ...over,
  };
}

function mount(el: React.ReactElement): renderer.ReactTestRenderer {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(el);
  });
  return tree;
}

const flat = (n: ReactTestInstance) => (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, number | string | undefined>;
const host = (tree: renderer.ReactTestRenderer, testID: string) =>
  tree.root.findAll((n) => typeof n.type === 'string' && n.props.testID === testID);
const num = (v: unknown) => (typeof v === 'number' ? v : 0);

/** Touch target on each axis: the element's own box plus its hitSlop. */
function target(n: ReactTestInstance) {
  const st = flat(n);
  const slop = (n.props.hitSlop ?? {}) as Record<string, number>;
  return {
    width: Math.max(num(st.width), num(st.minWidth)) + num(slop.left) + num(slop.right),
    height: Math.max(num(st.height), num(st.minHeight)) + num(slop.top) + num(slop.bottom),
  };
}

function actions(narrow: boolean, onNewShell: (() => void) | undefined = () => {}) {
  return <SessionTabActions narrow={narrow} showOverview={false} onToggleOverview={() => {}} onNewShell={onNewShell} />;
}

beforeEach(() => setStore());

describe('session pill with a 60-character title (#9908)', () => {
  let tree: renderer.ReactTestRenderer;
  beforeEach(() => {
    tree = mount(<SessionPicker onCreatePress={() => {}} />);
  });
  afterEach(() => act(() => tree.unmount()));

  const pill = () => tree.root.find((n) => typeof n.type === 'string' && n.props.accessibilityRole === 'tab'
    && String(n.props.accessibilityLabel).startsWith(`Session ${TITLE_60}`));

  it('the title is the child that shrinks, truncated to one line', () => {
    expect(TITLE_60).toHaveLength(60);
    const title = pill().find((n) => n.type === Text && n.props.children === TITLE_60);
    expect(title.props.numberOfLines).toBe(1);
    expect(num(flat(title).flexShrink)).toBeGreaterThan(0);
    // Without minWidth 0 a Text keeps its content width and pushes siblings out.
    expect(flat(title).minWidth).toBe(0);
  });

  it('both badges keep their size and stay inside the pill', () => {
    const p = pill();
    const badgeTexts = p.findAll((n) => n.type === Text && (n.props.children === 'Docker BYOK' || n.props.children === 'W'));
    expect(badgeTexts).toHaveLength(2);
    for (const t of badgeTexts) {
      const badge = t.parent as ReactTestInstance;
      expect(flat(badge).flexShrink).toBe(0);
    }
    const provider = badgeTexts.find((t) => t.props.children === 'Docker BYOK') as ReactTestInstance;
    expect(provider.props.numberOfLines).toBe(1);
    const providerBox = flat(provider.parent as ReactTestInstance);
    expect(typeof providerBox.maxWidth).toBe('number');

    const pillStyle = flat(p);
    expect(pillStyle.maxWidth).toBe(PILL_MAX_WIDTH);
    // Nothing the pill holds can paint past its edge.
    expect(pillStyle.overflow).toBe('hidden');
    // The capped provider badge still leaves the title room inside the pill.
    const content = PILL_MAX_WIDTH - 2 * num(pillStyle.paddingHorizontal) - 2 * num(pillStyle.borderWidth);
    const titleRoom = content - num(providerBox.maxWidth) - num(providerBox.marginLeft);
    expect(titleRoom).toBeGreaterThanOrEqual(40);
  });
});

describe('trailing controls (#9908)', () => {
  it('render in the strip container, outside the scrolling tabs, on its background', () => {
    const tree = mount(<SessionPicker onCreatePress={() => {}} trailing={actions(true)} />);
    const [box] = host(tree, 'session-tab-actions');
    expect(box).toBeDefined();
    const ancestors: ReactTestInstance[] = [];
    for (let cur = box.parent; cur; cur = cur.parent) ancestors.push(cur);
    expect(ancestors.some((a) => a.type === ScrollView)).toBe(false);
    const strip = ancestors.find((a) => typeof a.type === 'string' && flat(a).backgroundColor === COLORS.backgroundSecondary);
    expect(strip).toBeDefined();
    // The same container holds the scrolling tabs.
    expect((strip as ReactTestInstance).findAll((n) => n.type === ScrollView)).toHaveLength(1);
    expect(flat(box).flexShrink).toBe(0);
    act(() => tree.unmount());
  });

  it.each([360, 393, 411, 412])('at %i dp only the overview button stays in the strip', (width) => {
    const narrow = isNarrowWidth(width);
    expect(narrow).toBe(true);
    const tree = mount(actions(narrow));
    expect(host(tree, 'session-overview-button')).toHaveLength(1);
    expect(host(tree, 'session-follow-mode')).toHaveLength(0);
    expect(host(tree, 'new-shell-button')).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('on a wide screen follow mode and New shell stay in the strip', () => {
    const tree = mount(actions(isNarrowWidth(820)));
    expect(host(tree, 'session-follow-mode')).toHaveLength(1);
    expect(host(tree, 'new-shell-button')).toHaveLength(1);
    expect(host(tree, 'session-overview-button')).toHaveLength(1);
    act(() => tree.unmount());
  });

  it('two full pills fit at 360 dp beside the overview button and the edge hint', () => {
    const W = 360;
    const tree = mount(<SessionPicker onCreatePress={() => {}} trailing={actions(isNarrowWidth(W))} />);
    const [box] = host(tree, 'session-tab-actions');
    const trailingWidth = TAB_CONTROL_SIZE + num(flat(box).paddingRight);
    const stripWidth = W - trailingWidth;
    const scroll = tree.root.findByType(ScrollView);
    // Report an overflowing strip so the right-edge "more tabs" hint renders.
    act(() => {
      scroll.props.onLayout({ nativeEvent: { layout: { width: stripWidth } } });
      scroll.props.onContentSizeChange(stripWidth * 3, 40);
    });
    const [hint] = host(tree, 'session-tabs-more-right');
    expect(hint).toBeDefined();
    const content = StyleSheet.flatten(scroll.props.contentContainerStyle) as Record<string, number>;
    const twoPills = num(content.paddingHorizontal) + 2 * PILL_MAX_WIDTH + num(content.gap);
    expect(twoPills).toBeLessThanOrEqual(stripWidth - num(flat(hint).width));
    act(() => tree.unmount());
  });

  it('every control in the row has a 44pt target', () => {
    const wide = mount(<SessionPicker onCreatePress={() => {}} trailing={actions(false)} />);
    const add = wide.root.find((n) => typeof n.type === 'string' && n.props.accessibilityLabel === 'Create new session');
    for (const n of [add, ...['session-overview-button', 'session-follow-mode', 'new-shell-button'].map((id) => host(wide, id)[0])]) {
      const t = target(n);
      expect(t.width).toBeGreaterThanOrEqual(44);
      expect(t.height).toBeGreaterThanOrEqual(44);
    }
    act(() => wide.unmount());
  });
});

describe('follow mode state (#9908)', () => {
  it('shows a visible "Following" label only while on', () => {
    const off = mount(actions(false));
    expect(host(off, 'session-follow-mode-on-label')).toHaveLength(0);
    act(() => off.unmount());
    setStore({ followMode: true });
    const on = mount(actions(false));
    const [label] = host(on, 'session-follow-mode-on-label');
    expect(label.props.children).toBe('Following');
    act(() => on.unmount());
  });

  it('on a phone the ☰ button carries a dot and says so while follow mode is on', () => {
    setStore({ followMode: true });
    const tree = mount(actions(true));
    expect(host(tree, 'session-overview-follow-dot')).toHaveLength(1);
    expect(host(tree, 'session-overview-button')[0].props.accessibilityLabel).toMatch(/follow mode on/);
    act(() => tree.unmount());
  });

  it('the overview actions strip renders nothing when neither follow mode nor New shell applies', () => {
    setStore({ connectedClients: [] });
    const empty = mount(<SessionMenuActions />);
    expect(host(empty, 'session-menu-actions')).toHaveLength(0);
    act(() => empty.unmount());
    const withShell = mount(<SessionMenuActions onNewShell={() => {}} />);
    expect(host(withShell, 'session-menu-actions')).toHaveLength(1);
    act(() => withShell.unmount());
  });

  it('on a phone the overview panel holds the follow switch and New shell', () => {
    const setFollowMode = jest.fn();
    setStore({ setFollowMode });
    const onNewShell = jest.fn();
    jest.useFakeTimers();
    const tree = mount(<SessionOverview onClose={() => {}} actions={<SessionMenuActions onNewShell={onNewShell} />} />);
    const [follow] = host(tree, 'session-follow-mode');
    expect(follow.findAll((n) => n.type === Text && n.props.children === 'Follow mode: off')).toHaveLength(1);
    const tap = realTouch(follow);
    tap.start();
    tap.end();
    expect(setFollowMode).toHaveBeenCalledWith(true);
    const [shell] = host(tree, 'session-menu-new-shell');
    const shellTap = realTouch(shell);
    shellTap.start();
    shellTap.end();
    expect(onNewShell).toHaveBeenCalledTimes(1);
    for (const n of [follow, shell]) expect(target(n).height).toBeGreaterThanOrEqual(44);
    act(() => tree.unmount());
    jest.useRealTimers();
  });
});
