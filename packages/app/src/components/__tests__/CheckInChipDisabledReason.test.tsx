/** #9689 — the check-in button says why it is disabled while the app is not connected. */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { CHECK_IN_DISABLED_REASONS } from '@chroxy/store-core';
import { CheckInChip } from '../CheckInChip';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { createEmptySessionState } from '../../store/utils';

let tree: renderer.ReactTestRenderer;
beforeEach(() => {
  useConnectionStore.setState({
    activeSessionId: 's',
    sessionStates: { s: { ...createEmptySessionState(), inactivityWarning: { idleMs: 1000, prefab: 'continue', receivedAt: Date.now() } } },
    sendInput: jest.fn() as any,
  });
});
afterEach(() => { act(() => { tree.unmount(); }); });

const reason = () => tree.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'check-in-disabled-reason');
function mount(phase: any) {
  useConnectionLifecycleStore.setState({ connectionPhase: phase });
  act(() => { tree = renderer.create(<CheckInChip />); });
}

describe('check-in chip disabled reason (#9689)', () => {
  it.each(Object.keys(CHECK_IN_DISABLED_REASONS))('%s: visible reason, tied to the button', (phase) => {
    mount(phase);
    const expected = CHECK_IN_DISABLED_REASONS[phase as keyof typeof CHECK_IN_DISABLED_REASONS];
    expect(reason()[0].props.children).toBe(expected);
    const button = tree.root.find((n) => n.props?.accessibilityLabel?.startsWith('Send check-in'));
    expect(button.props.accessibilityHint).toBe(expected);
  });

  it('connected: no reason and no hint', () => {
    mount('connected');
    expect(reason()).toHaveLength(0);
    const button = tree.root.find((n) => n.props?.accessibilityLabel?.startsWith('Send check-in'));
    expect(button.props.accessibilityHint).toBeUndefined();
  });
});
