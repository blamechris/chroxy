/**
 * #9909 — the chat composer on a phone (360-412 dp).
 *
 * Rendered through the real InputBar with the window width mocked. The Jest
 * renderer has no layout engine, so the field-width check adds up the rendered
 * style props of the row (padding, gap, each control's fixed width) the way a
 * flex row lays them out; it proves the row's budget, not pixels on a device.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet, TextInput, View } from 'react-native';

let mockDims = { width: 360, height: 800, scale: 2, fontScale: 1 };
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => mockDims,
}));
jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

import { InputBar, MIN_TAP_TARGET } from '../InputBar';
import { Icon } from '../Icon';
import { HintHost, useHintStore } from '../HintPressable';
import { COLORS } from '../../constants/colors';
import { realTouch } from '../../test-utils/realTouch';
import { contrastRatio } from '../../test-utils/contrast';

const noop = () => {};
const baseProps = {
  onChangeText: noop, onSend: noop, onInterrupt: noop, onKeyPress: noop, onClearTerminal: noop,
  onToggleEnterMode: noop, enterToSend: true, isStreaming: false, claudeReady: true,
  viewMode: 'chat' as const, hasTerminal: false, bottomPadding: 0,
  onAttach: noop, onCamera: noop, onMicPress: noop, provider: 'claude-sdk',
};

let tree: renderer.ReactTestRenderer | null = null;
function mount(width: number, props: Partial<React.ComponentProps<typeof InputBar>> = {}) {
  mockDims = { ...mockDims, width };
  act(() => {
    tree = renderer.create(<><InputBar {...baseProps} {...props} /><HintHost /></>);
  });
  return tree as renderer.ReactTestRenderer;
}

const flat = (n: ReactTestInstance) => (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>;
const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const hosts = (t: renderer.ReactTestRenderer, testID: string) =>
  t.root.findAll((n) => typeof n.type === 'string' && n.props.testID === testID);
const one = (t: renderer.ReactTestRenderer, testID: string) => {
  const found = hosts(t, testID);
  expect(found).toHaveLength(1);
  return found[0];
};
const boxWidth = (n: ReactTestInstance) => Math.max(num(flat(n).width), num(flat(n).minWidth));
function target(n: ReactTestInstance) {
  const st = flat(n);
  const slop = (n.props.hitSlop ?? {}) as Record<string, number>;
  return {
    width: Math.max(num(st.width), num(st.minWidth)) + num(slop.left) + num(slop.right),
    height: Math.max(num(st.height), num(st.minHeight)) + num(slop.top) + num(slop.bottom),
  };
}

beforeAll(() => {
  (View.prototype as unknown as Record<string, unknown>).measureInWindow = (cb: (...a: number[]) => void) => cb(300, 700, 48, 48);
});
beforeEach(() => {
  jest.useFakeTimers();
  act(() => { useHintStore.getState().hide(); });
});
afterEach(() => {
  if (tree) act(() => { tree?.unmount(); });
  tree = null;
  jest.useRealTimers();
});

describe('phone composer layout (#9909)', () => {
  it.each([360, 393, 411, 412])('at %i dp the text field gets at least 55%% of the row', (width) => {
    const t = mount(width);
    // One "+" replaces camera and paperclip; the Enter toggle leaves the row.
    expect(hosts(t, 'enter-mode-toggle')).toHaveLength(0);
    expect(hosts(t, 'composer-camera-button')).toHaveLength(0);
    expect(hosts(t, 'composer-attach-button')).toHaveLength(0);
    const controls = ['composer-attach-menu', 'composer-mic-button', 'chat-send-button'].map((id) => one(t, id));

    const row = one(t, 'composer-input-row');
    // Every button in the row is one of the three above (no forgotten extra control).
    const buttons = row.findAll((n) => typeof n.type === 'string' && n.props.accessibilityRole === 'button');
    expect(buttons.map((b) => b.props.testID).sort()).toEqual(['chat-send-button', 'composer-attach-menu', 'composer-mic-button']);

    const rs = flat(row);
    const padH = num(rs.paddingHorizontal ?? rs.padding);
    const field = width - 2 * padH - controls.reduce((sum, c) => sum + boxWidth(c), 0) - num(rs.gap) * controls.length;
    expect(field / width).toBeGreaterThanOrEqual(0.55);

    const input = t.root.findByType(TextInput);
    expect(input.props.multiline).toBe(false);
    expect(input.props.placeholder).toBe('Message…');
    expect(flat(input).flex).toBe(1);
  });

  it('every control keeps a 44pt target', () => {
    const t = mount(360);
    for (const id of ['composer-attach-menu', 'composer-mic-button', 'chat-send-button']) {
      const { width, height } = target(one(t, id));
      expect(width).toBeGreaterThanOrEqual(MIN_TAP_TARGET);
      expect(height).toBeGreaterThanOrEqual(MIN_TAP_TARGET);
    }
  });

  it('the "+" opens the attach sheet, or the camera when that is all there is', () => {
    const onAttach = jest.fn();
    const onCamera = jest.fn();
    let t = mount(360, { onAttach, onCamera });
    let tap = realTouch(one(t, 'composer-attach-menu'));
    tap.start(); tap.end();
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onCamera).not.toHaveBeenCalled();
    act(() => { t.unmount(); });
    t = mount(360, { onAttach: undefined, onCamera });
    tap = realTouch(one(t, 'composer-attach-menu'));
    tap.start(); tap.end();
    expect(onCamera).toHaveBeenCalledTimes(1);
  });

  it('long-press on Send switches the Enter mode and names the new mode', () => {
    const onToggleEnterMode = jest.fn();
    const onSend = jest.fn();
    const t = mount(360, { onToggleEnterMode, onSend });
    const send = one(t, 'chat-send-button');
    expect(send.props.accessibilityHint).toMatch(/Long-press/);
    const touch = realTouch(send);
    touch.start();
    act(() => { jest.advanceTimersByTime(600); });
    touch.end();
    expect(onToggleEnterMode).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(useHintStore.getState().text).toBe('Enter = new line');
  });

  it('a hostile provider id does not throw and shows the generic placeholder', () => {
    for (const provider of ['constructor', '__proto__', 'toString']) {
      const t = mount(820, { provider });
      expect(t.root.findByType(TextInput).props.placeholder).toBe('Message…');
      act(() => { t.unmount(); });
    }
  });

  it('long-press on a disabled Send still switches the Enter mode; a press does not send', () => {
    const onToggleEnterMode = jest.fn();
    const onSend = jest.fn();
    const t = mount(360, { onToggleEnterMode, onSend, sendInhibited: true });
    expect(t.root.findAllByProps({ testID: 'chat-send-button' })[0].props.disabled).toBe(true);
    const wrap = one(t, 'chat-send-enter-mode');
    expect(wrap.props.accessibilityState).toEqual({ disabled: true });
    // Exactly one accessible Send: the wrapper; the inner button is hidden from the a11y tree.
    const accessibleSends = t.root.findAll(
      (n) => typeof n.type === 'string' && n.props.accessible === true && /^(Send|Queue) message$/.test(String(n.props.accessibilityLabel)),
    );
    expect(accessibleSends).toEqual([wrap]);
    expect(hosts(t, 'chat-send-button').every((n) => n.props.accessible === false)).toBe(true);
    const tap = realTouch(wrap);
    tap.start(); tap.end();
    expect(onSend).not.toHaveBeenCalled();
    expect(onToggleEnterMode).not.toHaveBeenCalled();
    const touch = realTouch(wrap);
    touch.start();
    act(() => { jest.advanceTimersByTime(600); });
    touch.end();
    expect(onToggleEnterMode).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    act(() => {
      wrap.props.onAccessibilityAction({ nativeEvent: { actionName: 'toggleEnterMode' } });
    });
    expect(onToggleEnterMode).toHaveBeenCalledTimes(2);
  });

  it('a wide screen keeps the separate buttons and the Enter toggle', () => {
    const onToggleEnterMode = jest.fn();
    const t = mount(820, { onToggleEnterMode });
    one(t, 'enter-mode-toggle');
    one(t, 'composer-camera-button');
    one(t, 'composer-attach-button');
    expect(hosts(t, 'composer-attach-menu')).toHaveLength(0);
    expect(t.root.findByType(TextInput).props.placeholder).toBe('Message Claude…');
    const touch = realTouch(one(t, 'chat-send-button'));
    touch.start();
    act(() => { jest.advanceTimersByTime(600); });
    touch.end();
    expect(onToggleEnterMode).not.toHaveBeenCalled();
  });

  it('the terminal composer on a phone keeps its Enter toggle', () => {
    const t = mount(360, { viewMode: 'terminal', hasTerminal: true });
    one(t, 'enter-mode-toggle');
  });
});

describe('mic contrast (#9909)', () => {
  it('the contrast helper matches known WCAG values', () => {
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(() => contrastRatio('#4a9eff22', '#000')).toThrow(/opaque/);
  });

  const states: Array<[string, Partial<React.ComponentProps<typeof InputBar>>]> = [
    ['idle', {}],
    ['recording', { isRecognizing: true }],
    ['unavailable', { onMicPress: undefined, speechUnavailable: true }],
  ];

  it.each(states)('%s: icon vs its fill is at least 3:1, at full opacity', (_state, props) => {
    const t = mount(411, props);
    const mic = one(t, 'composer-mic-button');
    const fill = String(flat(mic).backgroundColor);
    const icon = mic.findByType(Icon);
    const ratio = contrastRatio(String(icon.props.color), fill);
    expect(ratio).toBeGreaterThanOrEqual(3);
    // A faded button or icon would lower the real contrast below the computed one.
    expect(flat(mic).opacity ?? 1).toBe(1);
  });

  it('the idle mic is not a saturated green fill', () => {
    const t = mount(411);
    expect(flat(one(t, 'composer-mic-button')).backgroundColor).not.toBe(COLORS.accentGreen);
  });
});
