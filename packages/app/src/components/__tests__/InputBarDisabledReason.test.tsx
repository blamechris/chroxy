/**
 * #9689 (mobile part of #8222) — the composer says why it is disabled, as visible text, in the
 * shared store-core sentence for the connection phase; the input and Send point at it for screen
 * readers; it is gone once the composer is enabled.
 */
import React from 'react';
import TestRenderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';
import { COMPOSER_DISABLED_REASONS, deriveComposerDisabledReason } from '@chroxy/store-core';
import { InputBar } from '../InputBar';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

const noop = () => {};
const baseProps = {
  onChangeText: noop, onSend: noop, onInterrupt: noop, onKeyPress: noop, onClearTerminal: noop,
  onToggleEnterMode: noop, enterToSend: true, isStreaming: false, claudeReady: true,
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

describe('composer disabled reason (#9689)', () => {
  it.each(Object.keys(COMPOSER_DISABLED_REASONS))('%s: the sentence is on screen and tied to the input and Send', (phase) => {
    const sentence = deriveComposerDisabledReason(phase as never)!;
    mount({ disabled: true, disabledReason: sentence });
    expect(textOf('composer-disabled-reason')).toBe(sentence);
    expect(byId('chat-message-input')[0].props.accessibilityHint).toBe(sentence);
    expect(byId('chat-send-button')[0].props.accessibilityHint).toContain(sentence);
    expect(byId('chat-send-button')[0].props.accessibilityState).toEqual({ disabled: true });
  });

  it('connected: no reason line and no hint pointing at one', () => {
    mount({ disabled: false, disabledReason: COMPOSER_DISABLED_REASONS.reconnecting });
    expect(byId('composer-disabled-reason')).toHaveLength(0);
    expect(byId('chat-message-input')[0].props.accessibilityHint).toBeUndefined();
  });

  it('a send held for readiness points Send at its visible status line', () => {
    mount({ disabled: false, sendInhibited: true, sendStatus: 'Session initializing — your draft is kept.' });
    expect(byId('chat-send-button')[0].props.accessibilityHint).toContain('Session initializing');
  });

  it('the mic is not offered while disabled, so the reason line is the only explanation needed', () => {
    mount({ disabled: true, disabledReason: COMPOSER_DISABLED_REASONS.reconnecting, onMicPress: noop });
    expect(byId('composer-mic-button')).toHaveLength(0);
    expect(textOf('composer-disabled-reason')).toBe(COMPOSER_DISABLED_REASONS.reconnecting);
  });
});
