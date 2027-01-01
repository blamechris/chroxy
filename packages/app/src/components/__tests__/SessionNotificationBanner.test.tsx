import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS } from '../../constants/colors';
import { _testMessageHandler, useConnectionStore } from '../../store/connection';
import { resetAllHandlerState } from '../../store/message-handler';
import { createEmptySessionState } from '../../store/utils';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { SessionNotificationBanner, sessionNotificationsNotice } from '../SessionNotificationBanner';

jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn() }));
jest.mock('../../utils/haptics', () => ({
  hapticSuccess: jest.fn(), hapticLight: jest.fn(), hapticMedium: jest.fn(),
  hapticWarning: jest.fn(), hapticError: jest.fn(),
}));

afterEach(() => {
  useConnectionStore.setState({ activeSessionId: null, sessionStates: {}, sessionNotifications: [] });
  resetAllHandlerState();
  _testMessageHandler.clearContext();
});

it.each([
  [true, 'interrupted', COLORS.accentOrange, 'warning'],
  [false, 'finished', COLORS.accentGreen, 'info'],
])('renders a background result with interrupted=%s (#10399)', (interrupted, label, color, severity) => {
  _testMessageHandler.setContext(createMockConnectionContext());
  useConnectionStore.setState({
    activeSessionId: 'fg',
    sessionStates: { bg: createEmptySessionState() },
    sessionNotifications: [],
  });
  const send = (frame: Record<string, unknown>) => _testMessageHandler.handle({ sessionId: 'bg', ...frame });
  send({ type: 'session_activity', isBusy: true });
  if (interrupted) send({ type: 'message', messageType: 'error', content: 'Turn failed', timestamp: 1 });
  send({ type: 'result', interrupted, cost: null, duration: 10 });
  send({ type: 'agent_idle' });
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<SessionNotificationBanner />); });
  try {
    expect(tree.root.findAllByType(Text).map(t => t.props.children).join('')).toContain(label);
    expect(tree.root.findAllByType(View).map(v => StyleSheet.flatten(v.props.style)?.backgroundColor)).toContain(color);
    expect(sessionNotificationsNotice(useConnectionStore.getState().sessionNotifications))
      .toEqual({ severity, label: `bg ${label}`, rows: 1 });
  } finally {
    act(() => tree.unmount());
  }
});
