// #9583: on Android a push reaches the lock screen only through a channel of
// HIGH importance. The daemon addresses every push to channelId 'default', so
// registration must create exactly that channel, at HIGH, with sound, and it
// must exist before the token is handed out (a push to a missing channel is
// dropped by Android).
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  setNotificationCategoryAsync: jest.fn(() => Promise.resolve()),
  getPermissionsAsync: jest.fn(() => Promise.resolve({ status: 'granted' })),
  requestPermissionsAsync: jest.fn(() => Promise.resolve({ status: 'granted' })),
  getExpoPushTokenAsync: jest.fn(() => Promise.resolve({ data: 'ExponentPushToken[android]' })),
  setNotificationChannelAsync: jest.fn(() => Promise.resolve(null)),
  AndroidImportance: { MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4, MAX: 5 },
}));
jest.mock('expo-device', () => ({ isDevice: true }));
jest.mock('expo-constants', () => ({
  expoConfig: { extra: { eas: { projectId: 'test-project' } } },
}));

import { registerForPushNotifications } from '../notifications';

const originalOS = Platform.OS;
afterEach(() => {
  Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  jest.clearAllMocks();
});

function setOS(os: 'ios' | 'android') {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

describe('Android push channel (#9583)', () => {
  it('creates the HIGH-importance default channel before fetching the token', async () => {
    setOS('android');
    const order: string[] = [];
    (Notifications.setNotificationChannelAsync as jest.Mock).mockImplementation(async () => { order.push('channel'); return null; });
    (Notifications.getExpoPushTokenAsync as jest.Mock).mockImplementation(async () => { order.push('token'); return { data: 'ExponentPushToken[android]' }; });

    await expect(registerForPushNotifications()).resolves.toBe('ExponentPushToken[android]');

    expect(order).toEqual(['channel', 'token']);
    const calls = (Notifications.setNotificationChannelAsync as jest.Mock).mock.calls;
    expect(calls).toHaveLength(1);
    const [id, channel] = calls[0];
    expect(id).toBe('default');
    expect(channel.importance).toBe(Notifications.AndroidImportance.HIGH);
    expect(channel.sound).toBe('default');
  });

  it('does not create an Android channel on iOS', async () => {
    setOS('ios');
    await expect(registerForPushNotifications()).resolves.toBe('ExponentPushToken[android]');
    expect(Notifications.setNotificationChannelAsync).not.toHaveBeenCalled();
  });
});
