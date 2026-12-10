import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { StyleSheet, Text, View } from 'react-native';
import {
  HintPressable,
  HintHost,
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
  (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => cb(100, 400, 40, 40);
});

beforeEach(() => {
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
      (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => cb(100, 400, 40, 40);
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
      (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => cb(100, 400, 40, 40);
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
    const screen = { width: 400, height: 800 };
    const above = computeHintPosition({ x: 0, y: 600, width: 40, height: 40 }, screen);
    expect(above.bottom).toBe(800 - 600 + 6);
    expect(above.left).toBe(8);
    const below = computeHintPosition({ x: 360, y: 10, width: 40, height: 40 }, screen);
    expect(below.top).toBe(10 + 40 + 6);
    expect(below.left).toBe(400 - 260 - 8);
  });
});
