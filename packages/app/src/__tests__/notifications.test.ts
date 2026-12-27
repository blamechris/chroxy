import { Alert } from 'react-native';
import * as Notifications from 'expo-notifications';

// Spy on Alert.alert
const mockAlert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

// Mock expo-notifications
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  setNotificationCategoryAsync: jest.fn(),
  addNotificationResponseReceivedListener: jest.fn(),
  getLastNotificationResponse: jest.fn(() => null),
  clearLastNotificationResponse: jest.fn(),
  getPermissionsAsync: jest.fn(() =>
    Promise.resolve({ status: 'granted' }),
  ),
  requestPermissionsAsync: jest.fn(() =>
    Promise.resolve({ status: 'granted' }),
  ),
  getExpoPushTokenAsync: jest.fn(() =>
    Promise.resolve({ data: 'ExponentPushToken[test]' }),
  ),
  setNotificationChannelAsync: jest.fn(),
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  AndroidImportance: { HIGH: 4 },
}));

// Mock expo-device
jest.mock('expo-device', () => ({
  isDevice: true,
}));

// Mock expo-constants
jest.mock('expo-constants', () => ({
  expoConfig: { extra: { eas: { projectId: 'test-project' } } },
}));

// Mock expo-secure-store
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

// Mock the connection store
const mockSocket = {
  readyState: 1, // WebSocket.OPEN
  send: jest.fn(),
};

const mockMarkPromptAnsweredByRequestId = jest.fn();
const mockSwitchSession = jest.fn();
// #9940: the handler answers over WS through the store's encrypting
// sendPermissionResponse action (which owns wsSend + marking the prompt
// answered). Stand-in: 'sent' while the mock socket is open, else refused. The
// real action's encryption behaviour is covered in notifications-encrypted-send.
const mockSendPermissionResponse = jest.fn(
  (): 'sent' | false => (mockSocket.readyState === 1 ? 'sent' : false),
);

jest.mock('../store/connection', () => ({
  useConnectionStore: {
    getState: jest.fn(() => ({
      wsUrl: 'wss://test.trycloudflare.com',
      apiToken: 'test-token',
      socket: mockSocket,
      markPromptAnsweredByRequestId: mockMarkPromptAnsweredByRequestId,
      switchSession: mockSwitchSession,
      sendPermissionResponse: mockSendPermissionResponse,
    })),
  },
  loadConnection: jest.fn(() =>
    Promise.resolve({ url: 'wss://test.trycloudflare.com', token: 'test-token' }),
  ),
}));

// Import after mocks
import { setupNotificationResponseListener, handleColdStartNotificationResponse } from '../notifications';

const mockAddListener =
  Notifications.addNotificationResponseReceivedListener as jest.Mock;
const mockGetLastNotificationResponse =
  Notifications.getLastNotificationResponse as jest.Mock;
const mockClearLastNotificationResponse =
  Notifications.clearLastNotificationResponse as jest.Mock;

const originalFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  mockSocket.readyState = 1; // WebSocket.OPEN
  mockGetLastNotificationResponse.mockReturnValue(null);
  // Reset to a plain no-op — clearAllMocks() clears call history but NOT a
  // .mockImplementation set by an earlier test (e.g. the throw-path case).
  mockClearLastNotificationResponse.mockImplementation(() => {});
  // Reset getState mock to default
  const { useConnectionStore } = require('../store/connection');
  useConnectionStore.getState.mockReturnValue({
    wsUrl: 'wss://test.trycloudflare.com',
    apiToken: 'test-token',
    socket: mockSocket,
    markPromptAnsweredByRequestId: mockMarkPromptAnsweredByRequestId,
    switchSession: mockSwitchSession,
    sendPermissionResponse: mockSendPermissionResponse,
  });
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('setupNotificationResponseListener', () => {
  it('registers a notification response listener', () => {
    setupNotificationResponseListener();
    expect(mockAddListener).toHaveBeenCalledTimes(1);
    expect(typeof mockAddListener.mock.calls[0][0]).toBe('function');
  });

  it('maps approve action to allow decision via WebSocket', async () => {
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'approve',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-123' },
          },
        },
      },
    });

    // #9940: through the store action (encrypting wsSend), never a raw socket.send.
    expect(mockSendPermissionResponse).toHaveBeenCalledWith('perm-123', 'allow');
    expect(mockSocket.send).not.toHaveBeenCalled();
    // The store action marks the prompt answered itself on a WS send.
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('maps deny action to deny decision via WebSocket', async () => {
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'deny',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-456' },
          },
        },
      },
    });

    // #9940: through the store action (encrypting wsSend), never a raw socket.send.
    expect(mockSendPermissionResponse).toHaveBeenCalledWith('perm-456', 'deny');
    expect(mockSocket.send).not.toHaveBeenCalled();
    // The store action marks the prompt answered itself on a WS send.
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('ignores default action (body tap)', async () => {
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-789' },
          },
        },
      },
    });

    expect(mockSocket.send).not.toHaveBeenCalled();
    expect(mockSendPermissionResponse).not.toHaveBeenCalled();
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
  });

  // #6792 — a notification tap must route to the session that triggered it.
  describe('routes to the triggering session (#6792)', () => {
    it('default tap with a sessionId switches session and sends no WS/HTTP', async () => {
      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      await handler({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        notification: {
          request: {
            identifier: 'notif-default-tap-1',
            content: {
              data: { category: 'permission', requestId: 'perm-route-1', sessionId: 'sess-abc' },
            },
          },
        },
      });

      expect(mockSwitchSession).toHaveBeenCalledWith('sess-abc');
      expect(mockSocket.send).not.toHaveBeenCalled();
      expect(mockSendPermissionResponse).not.toHaveBeenCalled();
      expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
    });

    it('default tap on a non-permission category (idle/waiting) still switches session', async () => {
      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      await handler({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        notification: {
          request: {
            identifier: 'notif-default-tap-2',
            content: {
              data: { category: 'activity_waiting', sessionId: 'sess-waiting' },
            },
          },
        },
      });

      expect(mockSwitchSession).toHaveBeenCalledWith('sess-waiting');
      expect(mockSocket.send).not.toHaveBeenCalled();
      expect(mockSendPermissionResponse).not.toHaveBeenCalled();
    });

    it('approve action switches session AND sends the WS decision', async () => {
      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      await handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            identifier: 'notif-approve-route-1',
            content: {
              data: { category: 'permission', requestId: 'perm-route-2', sessionId: 'sess-def' },
            },
          },
        },
      });

      expect(mockSwitchSession).toHaveBeenCalledWith('sess-def');
      expect(mockSendPermissionResponse).toHaveBeenCalledWith('perm-route-2', 'allow');
    });

    it('does not switch session when the payload has no sessionId', async () => {
      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      await handler({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        notification: {
          request: {
            identifier: 'notif-no-session-1',
            content: {
              data: { category: 'permission', requestId: 'perm-no-session' },
            },
          },
        },
      });

      expect(mockSwitchSession).not.toHaveBeenCalled();
    });

    it('dedupes the same notification delivered twice — no duplicate WS send', async () => {
      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];
      const response = {
        actionIdentifier: 'approve',
        notification: {
          request: {
            identifier: 'notif-dedupe-1',
            content: {
              data: { category: 'permission', requestId: 'perm-dedupe-1', sessionId: 'sess-dedupe' },
            },
          },
        },
      };

      await handler(response);
      await handler(response);

      expect(mockSwitchSession).toHaveBeenCalledTimes(1);
      expect(mockSendPermissionResponse).toHaveBeenCalledTimes(1);
    });
  });

  it('ignores unknown action identifiers', async () => {
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'unknown_action',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-unknown' },
          },
        },
      },
    });

    expect(mockSocket.send).not.toHaveBeenCalled();
    expect(mockSendPermissionResponse).not.toHaveBeenCalled();
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
  });

  it('ignores non-permission categories', async () => {
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'approve',
      notification: {
        request: {
          content: {
            data: { category: 'idle', requestId: 'idle-1' },
          },
        },
      },
    });

    expect(mockSocket.send).not.toHaveBeenCalled();
    expect(mockSendPermissionResponse).not.toHaveBeenCalled();
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
  });

  it('falls back to HTTP when WebSocket is disconnected', async () => {
    // Simulate disconnected socket
    mockSocket.readyState = 3; // WebSocket.CLOSED

    // Mock fetch for HTTP fallback
    const mockFetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200 }),
    ) as jest.Mock;
    global.fetch = mockFetch;

    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'approve',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-http-1' },
          },
        },
      },
    });

    // Should NOT have used WebSocket
    expect(mockSocket.send).not.toHaveBeenCalled();

    // Should have used HTTP fallback
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://test.trycloudflare.com/permission-response');
    expect(opts.method).toBe('POST');
    expect(opts.headers.Authorization).toBe('Bearer test-token');
    expect(JSON.parse(opts.body)).toEqual({
      requestId: 'perm-http-1',
      decision: 'allow',
    });
    expect(mockMarkPromptAnsweredByRequestId).toHaveBeenCalledWith('perm-http-1', 'allow');
  });

  it('falls back to HTTP when socket is null', async () => {
    const { useConnectionStore } = require('../store/connection');
    useConnectionStore.getState.mockReturnValue({
      wsUrl: 'wss://test.trycloudflare.com',
      apiToken: 'test-token',
      socket: null,
      markPromptAnsweredByRequestId: mockMarkPromptAnsweredByRequestId,
      sendPermissionResponse: jest.fn(() => false),
    });

    const mockFetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200 }),
    ) as jest.Mock;
    global.fetch = mockFetch;

    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'deny',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-http-2' },
          },
        },
      },
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      requestId: 'perm-http-2',
      decision: 'deny',
    });
  });

  it('falls back to HTTP when the store action refuses on an open socket (#9940)', async () => {
    // Socket OPEN, but the store refuses (encryption not ready): the handler must
    // not treat "socket open" as delivered — it tries HTTP instead.
    mockSendPermissionResponse.mockReturnValueOnce(false);
    const mockFetch = jest.fn(() => Promise.resolve({ ok: true, status: 200 })) as jest.Mock;
    global.fetch = mockFetch;

    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];
    await handler({
      actionIdentifier: 'approve',
      notification: {
        request: { content: { data: { category: 'permission', requestId: 'perm-not-ready' } } },
      },
    });

    expect(mockSendPermissionResponse).toHaveBeenCalledWith('perm-not-ready', 'allow');
    expect(mockSocket.send).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockMarkPromptAnsweredByRequestId).toHaveBeenCalledWith('perm-not-ready', 'allow');
  });

  it('retries HTTP on transient failure then succeeds', async () => {
    jest.useFakeTimers();
    try {
      mockSocket.readyState = 3; // WebSocket.CLOSED

      // First call fails with 500, second succeeds
      const mockFetch = jest.fn()
        .mockResolvedValueOnce({ ok: false, status: 500 })
        .mockResolvedValueOnce({ ok: true, status: 200 }) as jest.Mock;
      global.fetch = mockFetch;

      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      const promise = handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            content: {
              data: { category: 'permission', requestId: 'perm-retry-1' },
            },
          },
        },
      });

      // Advance past retry delays
      await jest.advanceTimersByTimeAsync(20_000);
      await promise;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockMarkPromptAnsweredByRequestId).toHaveBeenCalledWith('perm-retry-1', 'allow');
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not retry on 4xx client error', async () => {
    mockSocket.readyState = 3; // WebSocket.CLOSED

    const mockFetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: 400 }),
    ) as jest.Mock;
    global.fetch = mockFetch;

    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];

    await handler({
      actionIdentifier: 'approve',
      notification: {
        request: {
          content: {
            data: { category: 'permission', requestId: 'perm-4xx' },
          },
        },
      },
    });

    // Should NOT retry on 400
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
  });

  it('gives up after all retries exhausted', async () => {
    jest.useFakeTimers();
    try {
      mockSocket.readyState = 3; // WebSocket.CLOSED

      const mockFetch = jest.fn(() =>
        Promise.resolve({ ok: false, status: 502 }),
      ) as jest.Mock;
      global.fetch = mockFetch;

      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      const promise = handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            content: {
              data: { category: 'permission', requestId: 'perm-exhaust' },
            },
          },
        },
      });

      // Advance past all retry delays
      await jest.advanceTimersByTimeAsync(20_000);
      await promise;

      // Should have tried 3 times (initial + 2 retries)
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();

      // Should show user-visible alert with Retry button
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert.mock.calls[0][0]).toBe('Permission Response Failed');
      expect(mockAlert.mock.calls[0][1]).toBe(
        'Could not deliver your response. Open the app to respond manually.',
      );
      const buttons = mockAlert.mock.calls[0][2] as Array<{
        text: string;
        onPress?: () => void;
      }>;
      expect(buttons).toHaveLength(2);
      expect(buttons[0].text).toBe('OK');
      expect(buttons[1].text).toBe('Retry');
    } finally {
      jest.useRealTimers();
    }
  });

  it('retry button in alert re-attempts HTTP delivery', async () => {
    jest.useFakeTimers();
    try {
      mockSocket.readyState = 3; // WebSocket.CLOSED

      // All initial attempts fail, then retry succeeds
      const mockFetch = jest.fn()
        .mockResolvedValue({ ok: false, status: 502 }) as jest.Mock;
      global.fetch = mockFetch;

      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      const promise = handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            content: {
              data: { category: 'permission', requestId: 'perm-retry-btn' },
            },
          },
        },
      });

      await jest.advanceTimersByTimeAsync(20_000);
      await promise;

      // Initial 3 attempts failed
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();

      // Now make fetch succeed for the retry button press
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      // Press the Retry button
      const buttons = mockAlert.mock.calls[0][2] as Array<{
        text: string;
        onPress?: () => void;
      }>;
      const retryButton = buttons.find((b) => b.text === 'Retry');
      expect(retryButton?.onPress).toBeDefined();
      retryButton!.onPress!();

      // Advance timers for the retry's internal delays
      await jest.advanceTimersByTimeAsync(20_000);
      // Flush microtasks
      await Promise.resolve();

      // Retry should have called fetch exactly one more time (total 4 calls)
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(mockMarkPromptAnsweredByRequestId).toHaveBeenCalledWith(
        'perm-retry-btn',
        'allow',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('retry button shows second alert when retry also fails', async () => {
    jest.useFakeTimers();
    try {
      mockSocket.readyState = 3; // WebSocket.CLOSED

      const mockFetch = jest.fn(() =>
        Promise.resolve({ ok: false, status: 502 }),
      ) as jest.Mock;
      global.fetch = mockFetch;

      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      const promise = handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            content: {
              data: { category: 'permission', requestId: 'perm-retry-fail' },
            },
          },
        },
      });

      await jest.advanceTimersByTimeAsync(20_000);
      await promise;

      // First alert shown after initial retries exhausted
      expect(mockAlert).toHaveBeenCalledTimes(1);

      // Press the Retry button (fetch still returns 502)
      const buttons = mockAlert.mock.calls[0][2] as Array<{
        text: string;
        onPress?: () => void;
      }>;
      const retryButton = buttons.find((b) => b.text === 'Retry');
      retryButton!.onPress!();

      await jest.advanceTimersByTimeAsync(20_000);
      await Promise.resolve();

      // Second alert should appear — "Still Failed"
      expect(mockAlert).toHaveBeenCalledTimes(2);
      expect(mockAlert.mock.calls[1][0]).toBe('Still Failed');
      expect(mockAlert.mock.calls[1][1]).toBe('Open the app to respond manually.');
      // 3 initial + 3 retry = 6 total fetch calls
      expect(mockFetch).toHaveBeenCalledTimes(6);
      expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // Note: this test exercises the .then(ok === false) path, not the .catch() path.
  // sendPermissionResponseHttp catches fetch errors internally and returns false,
  // so mockRejectedValue triggers the else branch, not .catch().
  // The .catch() is defense-in-depth for future refactors — untested by design.
  it('retry button shows feedback when fetch rejects internally', async () => {
    jest.useFakeTimers();
    try {
      mockSocket.readyState = 3; // WebSocket.CLOSED

      const mockFetch = jest.fn(() =>
        Promise.resolve({ ok: false, status: 502 }),
      ) as jest.Mock;
      global.fetch = mockFetch;

      setupNotificationResponseListener();
      const handler = mockAddListener.mock.calls[0][0];

      const promise = handler({
        actionIdentifier: 'approve',
        notification: {
          request: {
            content: {
              data: { category: 'permission', requestId: 'perm-retry-throw' },
            },
          },
        },
      });

      await jest.advanceTimersByTimeAsync(20_000);
      await promise;

      expect(mockAlert).toHaveBeenCalledTimes(1);

      // Make fetch reject for the retry
      mockFetch.mockRejectedValue(new Error('Network error'));

      const buttons = mockAlert.mock.calls[0][2] as Array<{
        text: string;
        onPress?: () => void;
      }>;
      const retryButton = buttons.find((b) => b.text === 'Retry');
      retryButton!.onPress!();

      await jest.advanceTimersByTimeAsync(20_000);
      await Promise.resolve();

      // else branch shows second alert (fetch rejection caught internally → returns false)
      expect(mockAlert).toHaveBeenCalledTimes(2);
      expect(mockAlert.mock.calls[1][0]).toBe('Still Failed');
      // 3 initial (502) + 3 retry (rejected) = 6 total fetch calls
      expect(mockFetch).toHaveBeenCalledTimes(6);
      expect(mockMarkPromptAnsweredByRequestId).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

// #6792 — cold start: the app was launched by tapping a notification, so
// addNotificationResponseReceivedListener never fires for it (it only sees
// responses delivered after a listener attaches). getLastNotificationResponse()
// replays it instead.
describe('handleColdStartNotificationResponse', () => {
  it('does nothing when there is no last notification response', async () => {
    mockGetLastNotificationResponse.mockReturnValue(null);

    await handleColdStartNotificationResponse();

    expect(mockSwitchSession).not.toHaveBeenCalled();
  });

  it('switches to the session named by the launching notification (default tap)', async () => {
    mockGetLastNotificationResponse.mockReturnValue({
      actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
      notification: {
        request: {
          identifier: 'notif-cold-start-1',
          content: {
            data: { category: 'activity_update', sessionId: 'sess-cold-start' },
          },
        },
      },
    });

    await handleColdStartNotificationResponse();

    expect(mockSwitchSession).toHaveBeenCalledWith('sess-cold-start');
    expect(mockSocket.send).not.toHaveBeenCalled();
    expect(mockSendPermissionResponse).not.toHaveBeenCalled();
  });

  it('clears the last notification response after handling it (no stale re-fire on a later launch)', async () => {
    mockGetLastNotificationResponse.mockReturnValue({
      actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
      notification: {
        request: {
          identifier: 'notif-cold-start-clear',
          content: {
            data: { category: 'activity_update', sessionId: 'sess-cold-clear' },
          },
        },
      },
    });

    await handleColdStartNotificationResponse();

    expect(mockClearLastNotificationResponse).toHaveBeenCalledTimes(1);
  });

  it('does not clear when there is no last response to handle', async () => {
    mockGetLastNotificationResponse.mockReturnValue(null);

    await handleColdStartNotificationResponse();

    expect(mockClearLastNotificationResponse).not.toHaveBeenCalled();
  });

  it('degrades gracefully when clearLastNotificationResponse throws (still switches session)', async () => {
    mockGetLastNotificationResponse.mockReturnValue({
      actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
      notification: {
        request: {
          identifier: 'notif-cold-start-clear-throws',
          content: {
            data: { category: 'activity_update', sessionId: 'sess-cold-clear-throw' },
          },
        },
      },
    });
    mockClearLastNotificationResponse.mockImplementation(() => {
      throw new Error('UnavailabilityError');
    });

    await expect(handleColdStartNotificationResponse()).resolves.toBeUndefined();
    expect(mockSwitchSession).toHaveBeenCalledWith('sess-cold-clear-throw');
  });

  it('does not double-deliver a WS decision if the live listener also replays the same response', async () => {
    const response = {
      actionIdentifier: 'approve',
      notification: {
        request: {
          identifier: 'notif-cold-start-2',
          content: {
            data: { category: 'permission', requestId: 'perm-cold-2', sessionId: 'sess-cold-2' },
          },
        },
      },
    };
    mockGetLastNotificationResponse.mockReturnValue(response);

    // Cold-start replay handles it first...
    await handleColdStartNotificationResponse();
    // ...then the live listener (registered in the same mount effect) sees
    // the SAME response replayed natively.
    setupNotificationResponseListener();
    const handler = mockAddListener.mock.calls[0][0];
    await handler(response);

    expect(mockSwitchSession).toHaveBeenCalledTimes(1);
    expect(mockSendPermissionResponse).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when getLastNotificationResponse throws (unavailable on this platform)', async () => {
    mockGetLastNotificationResponse.mockImplementation(() => {
      throw new Error('UnavailabilityError');
    });

    await expect(handleColdStartNotificationResponse()).resolves.toBeUndefined();
    expect(mockSwitchSession).not.toHaveBeenCalled();
  });
});

// #9600 — the HTTP fallback never POSTs a credential the server rejected.
describe('permission HTTP fallback with a rejected credential (#9600)', () => {
  const { useConnectionLifecycleStore } = require('../store/connection-lifecycle');
  const { tokenFingerprint } = require('../store/rejected-credential');
  const asyncStore = () => (global as unknown as { __asyncStorageBackingStore: Record<string, string> }).__asyncStorageBackingStore;
  const approve = {
    actionIdentifier: 'approve',
    notification: { request: { content: { data: { category: 'permission', requestId: 'perm-rej' } } } },
  };

  beforeEach(() => {
    mockSocket.readyState = 3;
    useConnectionLifecycleStore.setState({ rejectedCredentialToken: null });
    Object.keys(asyncStore()).forEach((k) => delete asyncStore()[k]);
  });
  afterEach(() => {
    useConnectionLifecycleStore.setState({ rejectedCredentialToken: null });
  });

  it('refuses a token blocked in memory', async () => {
    const mockFetch = jest.fn(() => Promise.resolve({ ok: true, status: 200 })) as jest.Mock;
    global.fetch = mockFetch;
    useConnectionLifecycleStore.setState({ rejectedCredentialToken: 'test-token' });
    setupNotificationResponseListener();
    await mockAddListener.mock.calls[0][0](approve);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a token that matches the persisted marker', async () => {
    const mockFetch = jest.fn(() => Promise.resolve({ ok: true, status: 200 })) as jest.Mock;
    global.fetch = mockFetch;
    asyncStore().chroxy_persist_rejected_credential = JSON.stringify({ fp: tokenFingerprint('test-token'), kind: 'forget' });
    setupNotificationResponseListener();
    await mockAddListener.mock.calls[0][0](approve);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('re-checks the rejection before each retry attempt', async () => {
    jest.useFakeTimers();
    const mockFetch = jest.fn(() => Promise.resolve({ ok: false, status: 503 })) as jest.Mock;
    global.fetch = mockFetch;
    setupNotificationResponseListener();
    const pending = mockAddListener.mock.calls[0][0](approve);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // The credential is rejected during the backoff: no further POST.
    useConnectionLifecycleStore.setState({ rejectedCredentialToken: 'test-token' });
    await jest.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(mockFetch).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });
});
