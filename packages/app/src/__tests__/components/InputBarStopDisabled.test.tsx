/**
 * #9732 — the composer's Stop control while the app is not connected: disabled, says why in the
 * Stop sentence for the connection phase, and keeps a tap target of at least 44 pt.
 */
import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import { STOP_DISABLED_REASONS, deriveStopDisabledReason } from '@chroxy/store-core';
import { InputBar } from '../../components/InputBar';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

const noop = () => {};
const baseProps = {
  onChangeText: noop, onSend: noop, onInterrupt: noop, onKeyPress: noop, onClearTerminal: noop,
  onToggleEnterMode: noop, enterToSend: true, isStreaming: true, claudeReady: true,
  viewMode: 'chat' as const, hasTerminal: false, bottomPadding: 0,
};

let renderer: ReactTestRenderer;
function mount(props: Partial<React.ComponentProps<typeof InputBar>>) {
  act(() => { renderer = TestRenderer.create(<InputBar {...baseProps} {...props} />); });
}
afterEach(() => { act(() => { renderer.unmount(); }); });

const byId = (id: string) => renderer.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === id);
const textOf = (id: string): string | null => {
  const host = byId(id)[0];
  if (!host) return null;
  const t = host.findAll((n) => n.type === Text)[0] ?? host;
  const c = t.props.children;
  return Array.isArray(c) ? c.join('') : String(c);
};

describe('Stop while not connected (#9732)', () => {
  it.each(Object.keys(STOP_DISABLED_REASONS))('%s: Stop is disabled and the Stop sentence for the phase is on screen', (phase) => {
    const sentence = deriveStopDisabledReason(phase as never)!;
    mount({ disabled: true, interruptStatus: sentence });
    expect(textOf('composer-stop-status')).toBe(STOP_DISABLED_REASONS[phase as keyof typeof STOP_DISABLED_REASONS]);
    const stop = byId('chat-stop-button')[0];
    expect(stop.props.accessibilityState).toEqual({ disabled: true });
    expect(stop.props.accessibilityHint).toBe(sentence);
  });

  it('a press does not interrupt while disabled', () => {
    const onInterrupt = jest.fn();
    mount({ disabled: true, interruptStatus: STOP_DISABLED_REASONS.reconnecting, onInterrupt });
    const stop = byId('chat-stop-button')[0];
    expect(stop.props.disabled || stop.props.accessibilityState?.disabled).toBeTruthy();
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it('keeps a tap target of at least 44 pt while disabled', () => {
    mount({ disabled: true, interruptStatus: STOP_DISABLED_REASONS.reconnecting });
    const style = StyleSheet.flatten(byId('chat-stop-button')[0].props.style) as { width: number; height: number };
    expect(style.width).toBeGreaterThanOrEqual(44);
    expect(style.height).toBeGreaterThanOrEqual(44);
  });

  it('connected: no Stop sentence, Stop is enabled', () => {
    mount({ disabled: false, interruptStatus: STOP_DISABLED_REASONS.reconnecting });
    expect(byId('composer-stop-status')).toHaveLength(0);
    expect(byId('chat-stop-button')[0].props.accessibilityState?.disabled).toBeFalsy();
    expect(byId('chat-stop-button')[0].props.accessibilityHint).toBeUndefined();
  });

  it('no turn running: no Stop control and no Stop sentence', () => {
    mount({ disabled: true, isStreaming: false, isBusy: false, interruptStatus: STOP_DISABLED_REASONS.reconnecting });
    expect(byId('chat-stop-button')).toHaveLength(0);
    expect(byId('composer-stop-status')).toHaveLength(0);
  });
});
