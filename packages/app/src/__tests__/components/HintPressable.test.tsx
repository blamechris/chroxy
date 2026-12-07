import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { Text, View } from 'react-native';
import {
  HintPressable,
  HintHost,
  useHintStore,
  computeHintPosition,
  resolveHintText,
  HINT_LINGER_MS,
  HINT_TOAST_MS,
} from '../../components/HintPressable';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));
import { hapticLight } from '../../utils/haptics';

let renderer: ReactTestRenderer;

function mount(ui: React.ReactElement) {
  act(() => {
    renderer = TestRenderer.create(
      <>{ui}<HintHost /></>,
      { createNodeMock: () => ({ measureInWindow: (cb: (...a: number[]) => void) => cb(100, 400, 40, 40) }) },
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
