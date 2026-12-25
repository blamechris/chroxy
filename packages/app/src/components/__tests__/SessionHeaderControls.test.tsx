/**
 * #9910 — the header Disconnect control and the view-mode row's tools/settings
 * buttons. Rendered through the real components; the touch targets are read
 * from the pressable's own box (no hitSlop is counted or needed).
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet } from 'react-native';

const mockConfirmDisconnect = jest.fn();
jest.mock('../../store/disconnectWithQueueGuard', () => ({
  confirmDisconnect: () => mockConfirmDisconnect(),
}));
jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

import { HeaderDisconnectButton } from '../HeaderDisconnectButton';
import { SessionViewActions } from '../SessionViewActions';
import { Icon } from '../Icon';
import { COLORS } from '../../constants/colors';
import { realTouch } from '../../test-utils/realTouch';

const flat = (n: ReactTestInstance) => (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>;
const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const ownBox = (n: ReactTestInstance) => ({
  width: Math.max(num(flat(n).width), num(flat(n).minWidth)),
  height: Math.max(num(flat(n).height), num(flat(n).minHeight)),
});
const byTestID = (t: renderer.ReactTestRenderer, testID: string) =>
  t.root.find((n) => typeof n.type === 'string' && n.props.testID === testID);

let tree: renderer.ReactTestRenderer;
function mount(el: React.ReactElement) {
  act(() => { tree = renderer.create(el); });
  return tree;
}
afterEach(() => act(() => tree.unmount()));

describe('header Disconnect (#9910)', () => {
  it('is a full 44pt touch target of its own', () => {
    const btn = byTestID(mount(<HeaderDisconnectButton />), 'header-disconnect-button');
    const { width, height } = ownBox(btn);
    expect(width).toBeGreaterThanOrEqual(44);
    expect(height).toBeGreaterThanOrEqual(44);
  });

  it('keeps the label Maestro and screen readers use, as a neutral themed icon', () => {
    const t = mount(<HeaderDisconnectButton />);
    const btn = byTestID(t, 'header-disconnect-button');
    expect(btn.props.accessibilityLabel).toBe('Disconnect and go back');
    const color = btn.findByType(Icon).props.color;
    expect(Object.values(COLORS)).toContain(color);
    expect([COLORS.accentRed, COLORS.textError]).not.toContain(color);
  });

  it('a tap goes through the confirmation helper', () => {
    const t = mount(<HeaderDisconnectButton />);
    const touch = realTouch(byTestID(t, 'header-disconnect-button'));
    touch.start();
    touch.end();
    expect(mockConfirmDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('tools toggle and settings (#9910)', () => {
  it('both are full 44pt touch targets', () => {
    const t = mount(<SessionViewActions showMoreTools={false} onToggleTools={() => {}} onOpenSettings={() => {}} />);
    for (const id of ['session-tools-toggle', 'session-settings-button']) {
      const { width, height } = ownBox(byTestID(t, id));
      expect(width).toBeGreaterThanOrEqual(44);
      expect(height).toBeGreaterThanOrEqual(44);
    }
  });

  it('the toggle shows a "more" ellipsis and marks the open state', () => {
    const onToggleTools = jest.fn();
    let t = mount(<SessionViewActions showMoreTools={false} onToggleTools={onToggleTools} onOpenSettings={() => {}} />);
    let toggle = byTestID(t, 'session-tools-toggle');
    expect(toggle.findByType(Icon).props.name).toBe('more');
    expect(toggle.props.accessibilityLabel).toBe('Show tools');
    const touch = realTouch(toggle);
    touch.start();
    touch.end();
    expect(onToggleTools).toHaveBeenCalledTimes(1);
    act(() => t.unmount());
    t = mount(<SessionViewActions showMoreTools onToggleTools={onToggleTools} onOpenSettings={() => {}} />);
    toggle = byTestID(t, 'session-tools-toggle');
    expect(toggle.props.accessibilityLabel).toBe('Hide tools');
    expect(toggle.props.accessibilityState).toEqual({ expanded: true });
    expect(flat(toggle).backgroundColor).toBe(COLORS.accentBlueLight);
  });
});
