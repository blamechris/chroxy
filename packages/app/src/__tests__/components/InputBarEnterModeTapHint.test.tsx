/**
 * #9604 — InputBar wires `tapHint` on the Enter-mode toggle so a tap toasts the
 * mode the tap switches TO (the opposite of the current one). Rendered through
 * the real InputBar + real Pressable gesture; only the haptics module is stubbed.
 */
import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { View } from 'react-native';
import { InputBar } from '../../components/InputBar';
import { HintHost, useHintStore, HINT_TOAST_MS } from '../../components/HintPressable';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

const noop = () => {};
const baseProps = {
  onChangeText: noop, onSend: noop, onInterrupt: noop, onKeyPress: noop, onClearTerminal: noop,
  onToggleEnterMode: noop, isStreaming: false, claudeReady: true,
  viewMode: 'chat' as const, hasTerminal: false, bottomPadding: 0,
};

let renderer: ReactTestRenderer;

function mount(enterToSend: boolean, onToggleEnterMode: () => void = noop) {
  act(() => {
    renderer = TestRenderer.create(
      <><InputBar {...baseProps} enterToSend={enterToSend} onToggleEnterMode={onToggleEnterMode} /><HintHost /></>,
    );
  });
}

/** Short real tap on the toggle: grant then release through Pressability. */
function tapToggle() {
  const host = renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'enter-mode-toggle')[0];
  const evt = () => ({
    persist: () => {},
    currentTarget: { measure: (cb: (...a: number[]) => void) => cb(0, 0, 40, 40, 100, 400) },
    timeStamp: Date.now(),
    nativeEvent: { pageX: 0, pageY: 0, locationX: 0, locationY: 0, timestamp: Date.now(), touches: [] },
  });
  act(() => { host.props.onResponderGrant(evt()); });
  act(() => { host.props.onResponderRelease(evt()); });
}

beforeAll(() => {
  (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => cb(100, 400, 40, 40);
});
beforeEach(() => {
  jest.useFakeTimers();
  act(() => { useHintStore.getState().hide(); });
});
afterEach(() => {
  act(() => { renderer.unmount(); });
  jest.useRealTimers();
});

describe('InputBar Enter-mode toggle tapHint (#9604)', () => {
  it('in Enter-sends mode a tap toasts "Enter = new line" and calls onToggleEnterMode', () => {
    const toggle = jest.fn();
    mount(true, toggle);
    tapToggle();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(useHintStore.getState().text).toBe('Enter = new line');
    act(() => { jest.advanceTimersByTime(HINT_TOAST_MS + 1); });
    expect(useHintStore.getState().text).toBeNull();
  });

  it('in newline mode a tap toasts "Enter sends"', () => {
    const toggle = jest.fn();
    mount(false, toggle);
    tapToggle();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(useHintStore.getState().text).toBe('Enter sends');
  });
});
