import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS } from '../../constants/colors';
import { _testMessageHandler, useConnectionStore } from '../../store/connection';
import { resetAllHandlerState } from '../../store/message-handler';
import { createEmptySessionState } from '../../store/utils';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { useNotificationStore } from '../../store/notifications';
import ActivityScreen from '../../screens/ActivityScreen';
import { SessionNotificationBanner, sessionNotificationsNotice } from '../SessionNotificationBanner';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn() }));
jest.mock('../../utils/haptics', () => ({
  hapticSuccess: jest.fn(), hapticLight: jest.fn(), hapticMedium: jest.fn(),
  hapticWarning: jest.fn(), hapticError: jest.fn(),
}));

afterEach(() => {
  useNotificationStore.setState({ sessionNotifications: [], activityHistory: [] });
  useConnectionStore.setState({ activeSessionId: null, sessionStates: {}, sessionNotifications: [] });
  resetAllHandlerState();
  _testMessageHandler.clearContext();
});

it('keeps interruptions distinct from Done in reloaded Activity alongside older entries', async () => {
  _testMessageHandler.setContext(createMockConnectionContext());
  useConnectionStore.setState({ activeSessionId: 'fg', sessionStates: { bg: createEmptySessionState() } });
  const old = {
    sessionId: 'old', sessionName: 'Earlier', eventType: 'completed' as const, timestamp: Date.now(),
  };
  useNotificationStore.setState({ activityHistory: [
    { ...old, id: 'done', message: 'Task completed' },
    { ...old, id: 'interrupted', message: 'Task interrupted' },
    { ...old, id: 'request', eventType: 'permission', message: 'Approval needed', requestId: 'req' },
  ] });
  const send = (frame: Record<string, unknown>) => _testMessageHandler.handle({ sessionId: 'bg', ...frame });
  send({ type: 'session_activity', isBusy: true });
  send({ type: 'result', interrupted: true, replayed: true });
  send({ type: 'result', interrupted: true });
  send({ type: 'agent_idle' });
  useNotificationStore.setState({ activityHistory: [] });
  let tree!: renderer.ReactTestRenderer;
  await act(async () => { tree = renderer.create(<ActivityScreen />); });
  try {
    const rows = useNotificationStore.getState().activityHistory;
    expect(rows).toHaveLength(4);
    const labels = tree.root.findAllByType(Text).map(t => t.props.children);
    expect(labels.filter(label => label === 'Done')).toHaveLength(1);
    expect(tree.root.findAllByType(Text).filter(t => t.props.accessibilityLabel === 'Interrupted')).toHaveLength(2);
    expect(labels.filter(label => label === 'Task interrupted')).toHaveLength(2);
    expect(labels).toContain('Key');
    expect(rows[2]).toMatchObject({ requestId: 'req' });
    expect(rows[3]).toMatchObject({ sessionId: 'bg', interrupted: true });
  } finally {
    act(() => tree.unmount());
  }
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
