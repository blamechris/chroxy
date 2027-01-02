/**
 * StdinDisabledBanner tests (#3595)
 *
 * Verifies the banner renders only when the active session has the latched
 * `stdinForwardingDisabled` flag and that Start new session forwards the
 * active sessionId to the parent's `onRestart` handler.
 */
import React from 'react';
import { act } from 'react';
import renderer from 'react-test-renderer';
import { Text } from 'react-native';
import { StdinDisabledBanner } from '../StdinDisabledBanner';

describe('StdinDisabledBanner', () => {
  it('renders when visible with a sessionId', () => {
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <StdinDisabledBanner visible available sessionId="s1" onRestart={jest.fn()} />
      );
    });

    const banner = component!.root.findByProps({ testID: 'stdin-disabled-banner' });
    expect(banner).toBeTruthy();

    const message = 'This session can no longer receive messages. It stays open. Both sessions will share a folder. The original session may still be changing the same files.';
    expect(banner.findByProps({ testID: 'stdin-disabled-guidance' }).props.accessibilityLabel).toBe(message);
    expect(banner.findAllByType(Text).some(node => node.props.children === message)).toBe(true);
    const button = banner.findByProps({ testID: 'stdin-disabled-restart-button' });
    expect(button.props.accessibilityLabel).toBe('Start new session');
    expect(button.props.style.minHeight).toBeGreaterThanOrEqual(44);
    expect(button.findByType(Text).props.children).toBe('Start new session');
  });

  it('renders nothing when visible is false', () => {
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <StdinDisabledBanner visible={false} available sessionId="s1" onRestart={jest.fn()} />
      );
    });

    expect(component!.toJSON()).toBeNull();
  });

  it('renders nothing when sessionId is null even if visible', () => {
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <StdinDisabledBanner visible available sessionId={null} onRestart={jest.fn()} />
      );
    });

    expect(component!.toJSON()).toBeNull();
  });

  it('uses accessibilityRole="alert" + accessibilityLiveRegion="polite" so screen readers announce the disabled state', () => {
    // The disabled state is a recovery hint, not an emergency. Polite live
    // region softens the urgency on Android; accessibilityRole="alert" still
    // ensures the message is announced.
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <StdinDisabledBanner visible available sessionId="s1" onRestart={jest.fn()} />
      );
    });

    const banner = component!.root.findByProps({ testID: 'stdin-disabled-guidance' });
    expect(banner.props.accessibilityRole).toBe('alert');
    expect(banner.props.accessibilityLiveRegion).toBe('polite');
  });

  it('forwards the active sessionId to onRestart when the button is pressed', () => {
    const onRestart = jest.fn();
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <StdinDisabledBanner visible available sessionId="s1" onRestart={onRestart} />
      );
    });

    const button = component!.root.findByProps({ testID: 'stdin-disabled-restart-button' });
    act(() => {
      button.props.onPress();
    });

    expect(onRestart).toHaveBeenCalledWith('s1');
  });
});

