import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import {
  HintPressable,
  HintHost,
  HintModal,
  HINT_EST_HEIGHT,
  useHintStore,
  computeHintPosition,
  resolveHintText,
  HINT_LINGER_MS,
  HINT_MAX_MS,
  HINT_TOAST_MS,
} from '../../components/HintPressable';

import { realTouch } from '../../test-utils/realTouch';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));
import { hapticLight } from '../../utils/haptics';

let renderer: ReactTestRenderer;

// Frame the HintHost root reports from measureInWindow (window coordinates).
// Anchors (buttons) always measure at (100, 400, 40, 40).
const WINDOW = { x: 0, y: 0, width: 750, height: 1334 };
let hostFrame: { x: number; y: number; width: number; height: number } = WINDOW;
let anchorFrame = { x: 100, y: 400, width: 40, height: 40 };

function installMeasure() {
  // jest-expo mocks View as a plain class with no native measure methods.
  (View.prototype as unknown as Record<string, unknown>).measureInWindow = function (
    this: { props?: { testID?: string } },
    cb: (...a: number[]) => void,
  ) {
    const f = this.props?.testID === 'hint-host' ? hostFrame : anchorFrame;
    cb(f.x, f.y, f.width, f.height);
  };
}

function mount(ui: React.ReactElement) {
  act(() => {
    renderer = TestRenderer.create(
      <>{ui}<HintHost /></>,
      {
        createNodeMock: () => ({
          measureInWindow: (cb: (...a: number[]) => void) => cb(100, 400, 40, 40),
        }),
      },
    );
  });
}

const hintText = () => renderer.root.findAllByProps({ testID: 'hint-text' }).map((n) => n.props.children)[0];
const button = () => { const all = renderer.root.findAll((n) => n.props?.testID === 'btn' && typeof n.props?.onPress === 'function'); return all[all.length - 1]; };


beforeAll(() => {
  // jest-expo mocks View as a plain class with no native measure methods.
  installMeasure();
});

beforeEach(() => {
  hostFrame = WINDOW;
  anchorFrame = { x: 100, y: 400, width: 40, height: 40 };
  jest.useFakeTimers();
  (hapticLight as jest.Mock).mockClear();
  act(() => { useHintStore.getState().hide(); });
});
afterEach(() => {
  act(() => { renderer.unmount(); });
  jest.useRealTimers();
});

describe('HintPressable', () => {
  it('long-press shows the accessibilityLabel and does not fire onPress', () => {
    const onPress = jest.fn();
    mount(
      <HintPressable testID="btn" accessibilityLabel="Attach file" onPress={onPress}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onLongPress({}); });
    expect(hintText()).toBe('Attach file');
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('an explicit hint overrides the label', () => {
    mount(
      <HintPressable testID="btn" accessibilityLabel="Long label. Tap to X." hint="Short" onPress={jest.fn()}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onLongPress({}); });
    expect(hintText()).toBe('Short');
  });

  it('releasing hides the hint after the linger', () => {
    mount(
      <HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onLongPress({}); });
    act(() => { button().props.onPressOut({}); });
    expect(hintText()).toBe('Attach file');
    act(() => { jest.advanceTimersByTime(HINT_LINGER_MS + 1); });
    expect(hintText()).toBeUndefined();
  });

  it('a normal tap still fires onPress and shows no long-press hint', () => {
    const onPress = jest.fn();
    mount(
      <HintPressable testID="btn" accessibilityLabel="Attach file" onPress={onPress}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onPress({}); });
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(hintText()).toBeUndefined();
  });

  it('tapHint toasts the new mode in words after a tap, then clears', () => {
    const onPress = jest.fn();
    mount(
      <HintPressable testID="btn" accessibilityLabel="Enter key sends message." onPress={onPress} tapHint={() => 'Enter = new line'}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onPress({}); });
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(hintText()).toBe('Enter = new line');
    act(() => { jest.advanceTimersByTime(HINT_TOAST_MS + 1); });
    expect(hintText()).toBeUndefined();
  });

  it('keeps a caller-supplied onLongPress and shows no hint', () => {
    const onLongPress = jest.fn();
    mount(
      <HintPressable testID="btn" accessibilityLabel="Thing" onLongPress={onLongPress} onPress={jest.fn()}>
        <Text>x</Text>
      </HintPressable>,
    );
    act(() => { button().props.onLongPress({}); });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(hintText()).toBeUndefined();
  });
});

describe('HintPressable press handling and races', () => {
  const pressable = button;

  it('passes no onLongPress to Pressable when there is no label, hint or caller handler', () => {
    mount(<HintPressable testID="btn" onPress={jest.fn()}><Text>x</Text></HintPressable>);
    expect(pressable().props.onLongPress).toBeUndefined();
  });

  it('defaults delayLongPress to 500', () => {
    mount(<HintPressable testID="btn" accessibilityLabel="Thing" onPress={jest.fn()}><Text>x</Text></HintPressable>);
    expect(pressable().props.delayLongPress).toBe(500);
  });

  it('release before the measure callback still hides after the linger', () => {
    let pending: ((...a: number[]) => void) | null = null;
    (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => { pending = cb; };
    try {
      mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>);
      act(() => { button().props.onLongPress({}); });
      act(() => { button().props.onPressOut({}); });
      act(() => { pending!(100, 400, 40, 40); });
      expect(hintText()).toBe('Attach file');
      act(() => { jest.advanceTimersByTime(HINT_LINGER_MS + 1); });
      expect(hintText()).toBeUndefined();
    } finally {
      installMeasure();
    }
  });

  it('unmounting before the measure callback shows no hint', () => {
    let pending: ((...a: number[]) => void) | null = null;
    (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => { pending = cb; };
    try {
      mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>);
      act(() => { button().props.onLongPress({}); });
      act(() => { renderer.unmount(); });
      act(() => { pending!(100, 400, 40, 40); });
      expect(useHintStore.getState().text).toBeNull();
      // afterEach unmounts again; remount a throwaway so it has something to unmount.
      mount(<Text>y</Text>);
    } finally {
      installMeasure();
    }
  });
});

describe('HintPressable supersede, disabled, pressed opacity (#9604)', () => {
  const textNow = () => useHintStore.getState().text;

  it('a second hint supersedes the first: the stale timer and unmount do not clear it', () => {
    mount(
      <>
        <HintPressable testID="a" accessibilityLabel="First" onPress={jest.fn()}><Text>a</Text></HintPressable>
        <HintPressable testID="b" accessibilityLabel="Second" onPress={jest.fn()}><Text>b</Text></HintPressable>
      </>,
    );
    const byId = (id: string) => renderer.root.findAll((n) => n.props?.testID === id && typeof n.props?.onLongPress === 'function')[0];
    act(() => { byId('a').props.onLongPress({}); });
    const tokenA = useHintStore.getState().token;
    expect(textNow()).toBe('First');
    act(() => { jest.advanceTimersByTime(1000); });
    act(() => { byId('b').props.onLongPress({}); });
    expect(textNow()).toBe('Second');
    expect(useHintStore.getState().token).toBe(tokenA + 1);
    // A stale token (A's) must be ignored by the store.
    act(() => { useHintStore.getState().hide(tokenA); });
    expect(textNow()).toBe('Second');
    // Releasing A (stale) must neither clear B nor cancel B's own auto-hide timer.
    act(() => { byId('a').props.onPressOut({}); });
    // t=4500: past A's original 4000ms timer and A's release linger; B survives.
    act(() => { jest.advanceTimersByTime(3500); });
    expect(textNow()).toBe('Second');
    // B's own timer (t=1000 + HINT_MAX_MS) still fires.
    act(() => { jest.advanceTimersByTime(HINT_MAX_MS - 3500 + 1); });
    expect(textNow()).toBeNull();
  });

  it('unmounting the first button while a second hint is up does not clear the second', () => {
    mount(
      <>
        <HintPressable key="a" testID="a" accessibilityLabel="First" onPress={jest.fn()}><Text>a</Text></HintPressable>
        <HintPressable key="b" testID="b" accessibilityLabel="Second" onPress={jest.fn()}><Text>b</Text></HintPressable>
      </>,
    );
    const byId = (id: string) => renderer.root.findAll((n) => n.props?.testID === id && typeof n.props?.onLongPress === 'function')[0];
    act(() => { byId('a').props.onLongPress({}); });
    act(() => { byId('b').props.onLongPress({}); });
    expect(textNow()).toBe('Second');
    act(() => {
      renderer.update(
        <>
          <>
            <HintPressable key="b" testID="b" accessibilityLabel="Second" onPress={jest.fn()}><Text>b</Text></HintPressable>
          </>
          <HintHost />
        </>,
      );
    });
    expect(textNow()).toBe('Second');
  });

  it('unmounting the owning button hides its own hint', () => {
    mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>);
    act(() => { button().props.onLongPress({}); });
    expect(textNow()).toBe('Attach file');
    act(() => { renderer.update(<HintHost />); });
    expect(textNow()).toBeNull();
  });

  it('disabled is passed through to Pressable and no press/hint/toast is delivered', () => {
    const onPress = jest.fn();
    mount(
      <HintPressable testID="btn" accessibilityLabel="Attach file" disabled onPress={onPress} tapHint="Toast">
        <Text>x</Text>
      </HintPressable>,
    );
    expect(button().props.disabled).toBe(true);
    const host = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'btn')[0];
    expect(host.props.accessibilityState?.disabled).toBe(true);
    const fireTouch = realTouch(host);
    fireTouch.start(); act(() => { jest.advanceTimersByTime(600); }); fireTouch.end();
    expect(onPress).not.toHaveBeenCalled();
    expect(hapticLight).not.toHaveBeenCalled();
    expect(textNow()).toBeNull();
  });

  it('applies activeOpacity (default 0.6) only while pressed', () => {
    mount(
      <>
        <HintPressable testID="def" accessibilityLabel="Default" style={{ margin: 1 }} onPress={jest.fn()}><Text>d</Text></HintPressable>
        <HintPressable testID="cus" accessibilityLabel="Custom" activeOpacity={0.3} onPress={jest.fn()}><Text>c</Text></HintPressable>
      </>,
    );
    const hostOf = (id: string) => renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === id)[0];
    const opacityOf = (id: string) => (StyleSheet.flatten(hostOf(id).props.style) as { opacity?: number } | undefined)?.opacity;
    expect(opacityOf('def')).toBeUndefined();
    const t = realTouch(hostOf('def'));
    t.start();
    expect(opacityOf('def')).toBe(0.6);
    expect(StyleSheet.flatten(hostOf('def').props.style)).toMatchObject({ margin: 1, opacity: 0.6 });
    t.end();
    // Pressable keeps the pressed state for a minimum press duration.
    act(() => { jest.advanceTimersByTime(200); });
    expect(opacityOf('def')).toBeUndefined();
    const c = realTouch(hostOf('cus'));
    c.start();
    expect(opacityOf('cus')).toBe(0.3);
    c.end();
    act(() => { jest.advanceTimersByTime(200); });
  });
});

describe('HintPressable with the real Pressable gesture (#9604)', () => {
  it('a long press shows the hint and suppresses onPress', () => {
    const onPress = jest.fn();
    mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={onPress}><Text>x</Text></HintPressable>);
    const host = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'btn')[0];
    const t = realTouch(host);
    t.start();
    expect(useHintStore.getState().text).toBeNull();
    act(() => { jest.advanceTimersByTime(500); });
    expect(useHintStore.getState().text).toBe('Attach file');
    t.end();
    expect(onPress).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(HINT_LINGER_MS + 1); });
    expect(useHintStore.getState().text).toBeNull();
  });

  it('a short press fires onPress and shows no hint', () => {
    const onPress = jest.fn();
    mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={onPress}><Text>x</Text></HintPressable>);
    const host = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'btn')[0];
    const t = realTouch(host);
    t.start();
    act(() => { jest.advanceTimersByTime(100); });
    t.end();
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(useHintStore.getState().text).toBeNull();
  });

  it('a tap toast shows from a real short press', () => {
    mount(<HintPressable testID="btn" accessibilityLabel="Enter" onPress={jest.fn()} tapHint="Toast"><Text>x</Text></HintPressable>);
    const host = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'btn')[0];
    const t = realTouch(host);
    t.start(); t.end();
    expect(useHintStore.getState().text).toBe('Toast');
  });
});

describe('hint helpers', () => {
  it('resolveHintText prefers hint, falls back to label, null when empty', () => {
    expect(resolveHintText('h', 'l')).toBe('h');
    expect(resolveHintText(undefined, 'l')).toBe('l');
    expect(resolveHintText(undefined, '  ')).toBeNull();
  });

  it('computeHintPosition flips below near the top and clamps to the screen', () => {
    const frame = { x: 0, y: 0, width: 400, height: 800 };
    const above = computeHintPosition({ x: 0, y: 600, width: 40, height: 40 }, frame, ZERO);
    expect(above.bottom).toBe(800 - 600 + 6);
    expect(above.left).toBe(8);
    const below = computeHintPosition({ x: 360, y: 10, width: 40, height: 40 }, frame, ZERO);
    expect(below.top).toBe(10 + 40 + 6);
    expect(below.left).toBe(400 - 260 - 8);
  });
});

const ZERO = { top: 0, bottom: 0, left: 0, right: 0 };
const FRAME = { x: 0, y: 0, width: 400, height: 800 };

describe('computeHintPosition placement (#9605)', () => {
  it('flip threshold follows insets.top, not a fixed 72', () => {
    // anchor.y 70: 70 - gap(6) - est(HINT_EST_HEIGHT) = 70 - 6 - 32 = 32 >= 8 -> stays above with no inset...
    const anchor = { x: 100, y: 70, width: 40, height: 40 };
    expect(computeHintPosition(anchor, FRAME, ZERO).top).toBeUndefined();
    // ...but a 59pt notch inset leaves no room above (32 < 59 + 8) -> flips below.
    expect(computeHintPosition(anchor, FRAME, { ...ZERO, top: 59 }).top).toBe(70 + 40 + 6);
  });

  it('does not flip an anchor the old fixed-72 rule would have flipped, when there is room above', () => {
    const anchor = { x: 100, y: 60, width: 40, height: 40 };
    expect(60 - 6 - HINT_EST_HEIGHT).toBeGreaterThanOrEqual(8);
    expect(computeHintPosition(anchor, FRAME, ZERO).bottom).toBe(800 - 60 + 6);
  });

  it('subtracts the host origin from the anchor', () => {
    const frame = { x: 10, y: 24, width: 400, height: 776 };
    const anchor = { x: 160, y: 424, width: 40, height: 40 };
    const above = computeHintPosition(anchor, frame, ZERO);
    // local anchor = (150, 400); bottom measured from the host's own height.
    expect(above.bottom).toBe(776 - 400 + 6);
    expect(above.left).toBe(150 + 20 - 130);
    const near = computeHintPosition({ x: 110, y: 30, width: 40, height: 40 }, frame, ZERO);
    expect(near.top).toBe(30 - 24 + 40 + 6);
  });

  it('computes bottom from the host height, not the window', () => {
    const tall = computeHintPosition({ x: 0, y: 500, width: 40, height: 40 }, { ...FRAME, height: 800 }, ZERO);
    const short = computeHintPosition({ x: 0, y: 500, width: 40, height: 40 }, { ...FRAME, height: 700 }, ZERO);
    expect(tall.bottom).toBe(306);
    expect(short.bottom).toBe(206);
  });

  it('flips in host-local space: a sheet below the status bar is not covered by the top inset', () => {
    const sheet = { x: 0, y: 200, width: 400, height: 600 };
    // anchor 10pt from the sheet's top edge (window y 210), inset 59 < frame.y so no overlap,
    // but there is no room for the bubble above -> flip below.
    expect(computeHintPosition({ x: 0, y: 210, width: 40, height: 40 }, sheet, { ...ZERO, top: 59 }).top).toBe(10 + 40 + 6);
    // 60pt from the top edge: 60 - 6 - 32 = 22 >= 8, and the inset does not overlap -> stays above.
    expect(computeHintPosition({ x: 0, y: 260, width: 40, height: 40 }, sheet, { ...ZERO, top: 59 }).top).toBeUndefined();
  });

  it('does not double count an inset a window already starts below', () => {
    const win = { x: 0, y: 24, width: 400, height: 776 };
    // localY 50: 50 - 6 - 32 = 12 >= max(0, 24 - 24) + 8 -> above. Counting the full inset (24 + 8 = 32) would flip.
    expect(computeHintPosition({ x: 0, y: 74, width: 40, height: 40 }, win, { ...ZERO, top: 24 }).top).toBeUndefined();
  });

  it('counts only the bottom inset that overlaps the host', () => {
    const frame = { x: 0, y: 0, width: 400, height: 120 };
    // window is 220 tall: 100pt below the host swallows the 34pt inset entirely.
    const pos = computeHintPosition({ x: 0, y: 10, width: 40, height: 80 }, frame, { ...ZERO, bottom: 34 }, 220);
    expect(pos.top).toBe(120 - 0 - 8 - HINT_EST_HEIGHT);
  });

  it('keeps a below-placed hint clear of the bottom inset', () => {
    const frame = { x: 0, y: 0, width: 400, height: 100 };
    const pos = computeHintPosition({ x: 0, y: 10, width: 40, height: 80 }, frame, { ...ZERO, bottom: 34 });
    expect(pos.top).toBe(100 - 34 - 8 - HINT_EST_HEIGHT);
  });
});

const isBubble = (n: { type: unknown; props?: { testID?: string } }) => typeof n.type === 'string' && n.props?.testID === 'hint-text';
const bubbles = () => renderer.root.findAll(isBubble);

describe('HintHost frame, insets and host stack (#9605)', () => {
  const slotStyle = () => {
    const slot = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'hint-host')[0];
    const inner = slot.children[0] as unknown as { props: { style: unknown } };
    return StyleSheet.flatten(inner.props.style as never) as { top?: number; bottom?: number };
  };
  const layoutHost = () => {
    const hosts = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'hint-host');
    act(() => { hosts.forEach((h) => h.props.onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 0, height: 0 } } })); });
  };

  it('offsets the hint by the measured host origin and uses the host height', () => {
    hostFrame = { x: 0, y: 24, width: 750, height: 1000 };
    mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>);
    layoutHost();
    act(() => { button().props.onLongPress({}); });
    // anchor window y 400 -> host-local 376; bottom = hostHeight(1000) - 376 + gap.
    expect(slotStyle().bottom).toBe(1000 - 376 + 6);
  });

  it('re-measures the host when a hint shows, picking up a moved window position', () => {
    mount(<HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>);
    layoutHost();
    // The host moves without any onLayout (sheet animated into place).
    hostFrame = { x: 0, y: 100, width: 750, height: 1000 };
    act(() => { button().props.onLongPress({}); });
    expect(slotStyle().bottom).toBe(1000 - 300 + 6);
  });

  it('flips below using the safe-area top inset from context', () => {
    anchorFrame = { x: 100, y: 70, width: 40, height: 40 };
    // The provider wraps the host too: HintHost reads insets from context.
    const tree = (top: number) => (
      <SafeAreaInsetsContext.Provider value={{ top, bottom: 0, left: 0, right: 0 }}>
        <HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>
        <HintHost />
      </SafeAreaInsetsContext.Provider>
    );
    const mountRaw = (ui: React.ReactElement) => { act(() => { renderer = TestRenderer.create(ui); }); };
    mountRaw(tree(0));
    act(() => { button().props.onLongPress({}); });
    expect(slotStyle().top).toBeUndefined();
    act(() => { renderer.unmount(); });
    act(() => { useHintStore.getState().hide(); });
    mountRaw(tree(59));
    act(() => { button().props.onLongPress({}); });
    expect(slotStyle().top).toBe(70 + 40 + 6);
  });

  it('only the most recently mounted host renders the hint; the root host returns after the modal unmounts', () => {
    const btn = (
      <HintPressable testID="btn" accessibilityLabel="Attach file" onPress={jest.fn()}><Text>x</Text></HintPressable>
    );
    const hostsRendering = () => bubbles().length;
    mount(<>{btn}</>); // mount() already adds the root HintHost
    act(() => { useHintStore.getState().show('Hi', { x: 0, y: 400, width: 40, height: 40 }); });
    expect(hostsRendering()).toBe(1);
    act(() => {
      renderer.update(<><>{btn}</><HintHost /><HintModal visible><Text>m</Text></HintModal></>);
    });
    // root host is now covered by the modal's host: exactly one bubble, inside the modal.
    expect(hostsRendering()).toBe(1);
    const inModal = renderer.root.findAllByType(HintModal)[0].findAll(isBubble);
    expect(inModal).toHaveLength(1);
    act(() => { renderer.update(<><>{btn}</><HintHost /></>); });
    expect(hostsRendering()).toBe(1);
    expect(renderer.root.findAllByType(HintModal)).toHaveLength(0);
  });

  it('HintModal renders nothing extra while not visible, so the root host owns the hint', () => {
    mount(<HintModal visible={false}><Text>m</Text></HintModal>);
    act(() => { useHintStore.getState().show('Hi', { x: 0, y: 400, width: 40, height: 40 }); });
    expect(bubbles()).toHaveLength(1);
  });
});
