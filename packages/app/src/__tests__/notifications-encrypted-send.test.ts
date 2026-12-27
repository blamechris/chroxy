/**
 * #9940 — answering a permission from a notification action (Approve / Deny)
 * must never put a plaintext frame on an encrypted socket, and must report
 * "delivered" only when the frame actually left.
 *
 * Before the fix the handler called `socket.send(JSON.stringify(...))` directly
 * and set `delivered = true` whenever the socket was open. An encryption-required
 * server closes the socket on any non-`encrypted` frame (ws-server.js, 1008), so
 * the prompt read "answered" locally, the HTTP fallback was never tried, and the
 * permission stayed pending.
 *
 * These tests use the REAL connection store and message-handler (only the native
 * Expo modules are mocked), so the frame on the fake socket is exactly what the
 * notification path produces.
 */
import { Alert } from 'react-native';
import * as Notifications from 'expo-notifications';

const mockAlert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  setNotificationCategoryAsync: jest.fn(),
  addNotificationResponseReceivedListener: jest.fn(),
  getLastNotificationResponse: jest.fn(() => null),
  clearLastNotificationResponse: jest.fn(),
  getPermissionsAsync: jest.fn(() => Promise.resolve({ status: 'granted' })),
  requestPermissionsAsync: jest.fn(() => Promise.resolve({ status: 'granted' })),
  getExpoPushTokenAsync: jest.fn(() => Promise.resolve({ data: 'ExponentPushToken[test]' })),
  setNotificationChannelAsync: jest.fn(),
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  AndroidImportance: { HIGH: 4 },
}));

jest.mock('expo-device', () => ({ isDevice: true }));

jest.mock('expo-constants', () => ({
  expoConfig: { extra: { eas: { projectId: 'test-project' } } },
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../utils/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticSuccess: jest.fn(),
}));

import {
  setupNotificationResponseListener,
  handleColdStartNotificationResponse,
} from '../notifications';
import { useConnectionStore } from '../store/connection';
import { useConnectionLifecycleStore } from '../store/connection-lifecycle';
import {
  setEncryptionState,
  resetEncryptionContext,
  _testSetEncryptionRequired,
} from '../store/message-handler';
import { decrypt, DIRECTION_CLIENT } from '../utils/crypto';
import type { SessionState } from '../store/types';

const mockAddListener = Notifications.addNotificationResponseReceivedListener as jest.Mock;
const mockGetLastNotificationResponse = Notifications.getLastNotificationResponse as jest.Mock;

const OPEN = 1; // WebSocket.OPEN
const REQUEST_ID = 'perm-9940';
const SHARED_KEY = new Uint8Array(32).fill(7);

interface FakeSocket {
  readyState: number;
  send: jest.Mock;
}

let socket: FakeSocket;
let notificationSeq = 0;
const originalFetch = global.fetch;

function approveResponse(action: 'approve' | 'deny' = 'approve') {
  notificationSeq += 1;
  return {
    actionIdentifier: action,
    notification: {
      request: {
        // A fresh identifier per response — the handler dedupes by it.
        identifier: `notif-9940-${notificationSeq}`,
        content: { data: { category: 'permission', requestId: REQUEST_ID, sessionId: 'sess-1' } },
      },
    },
  };
}

async function fireAction(action: 'approve' | 'deny' = 'approve'): Promise<void> {
  setupNotificationResponseListener();
  const handler = mockAddListener.mock.calls[mockAddListener.mock.calls.length - 1][0];
  await handler(approveResponse(action));
}

function promptAnswer(): string | undefined {
  const msg = useConnectionStore.getState().sessionStates['sess-1'].messages.find(
    (m) => m.requestId === REQUEST_ID,
  );
  return msg?.answered as string | undefined;
}

/** Every frame the fake socket was handed, parsed. */
function sentFrames(): Array<Record<string, unknown>> {
  return socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
}

function mockFetch(status: number): jest.Mock {
  const fn = jest.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetLastNotificationResponse.mockReturnValue(null);
  resetEncryptionContext();
  socket = { readyState: OPEN, send: jest.fn() };
  const session = {
    messages: [
      { id: 'm-prompt', type: 'prompt', content: 'Allow Bash?', requestId: REQUEST_ID, tool: 'Bash', timestamp: 1 },
    ],
    queuedMessages: [],
    streamingMessageId: null,
    claudeReady: true,
  } as unknown as SessionState;
  useConnectionStore.setState({
    activeSessionId: 'sess-1',
    sessions: [{ sessionId: 'sess-1', name: 'sess-1', provider: 'claude-sdk' }],
    sessionStates: { 'sess-1': session },
    sessionNotifications: [],
    socket: socket as unknown as WebSocket,
  } as never);
  useConnectionLifecycleStore.setState({
    connectionPhase: 'connected',
    wsUrl: 'wss://test.trycloudflare.com',
    apiToken: 'test-token',
  } as never);
});

afterEach(() => {
  resetEncryptionContext();
  useConnectionStore.setState({ socket: null } as never);
  global.fetch = originalFetch;
});

describe('#9940 notification action on an encrypted connection', () => {
  it('sends the decision as an encrypted envelope, never plaintext JSON', async () => {
    _testSetEncryptionRequired(true);
    setEncryptionState({ sharedKey: SHARED_KEY, sendNonce: 0, recvNonce: 0 });
    const fetchMock = mockFetch(200);

    await fireAction('approve');

    expect(socket.send).toHaveBeenCalledTimes(1);
    const raw = socket.send.mock.calls[0][0] as string;
    expect(raw).not.toContain('permission_response');
    const frame = JSON.parse(raw);
    expect(frame.type).toBe('encrypted');
    // The server decrypts with the client-direction nonce 0 and gets the decision.
    expect(decrypt(frame, SHARED_KEY, 0, DIRECTION_CLIENT)).toEqual({
      type: 'permission_response',
      requestId: REQUEST_ID,
      decision: 'allow',
    });
    // Delivered over WS: no HTTP fallback, prompt settled, no failure alert.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(promptAnswer()).toBe('allow');
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('a deny is encrypted too', async () => {
    _testSetEncryptionRequired(true);
    setEncryptionState({ sharedKey: SHARED_KEY, sendNonce: 0, recvNonce: 0 });
    mockFetch(200);

    await fireAction('deny');

    const frame = sentFrames()[0];
    expect(frame.type).toBe('encrypted');
    expect(decrypt(frame as never, SHARED_KEY, 0, DIRECTION_CLIENT)).toMatchObject({
      type: 'permission_response',
      decision: 'deny',
    });
    expect(promptAnswer()).toBe('deny');
  });
});

describe('#9940 notification action when encryption is not ready', () => {
  it('key exchange still in flight: sends nothing on the socket and reports failure', async () => {
    // auth_ok said encryption is required, but no shared key exists yet.
    _testSetEncryptionRequired(true);
    // The HTTP fallback is refused too, so the overall outcome is "not delivered".
    const fetchMock = mockFetch(403);

    await fireAction('approve');

    expect(socket.send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(promptAnswer()).toBeUndefined();
    expect(mockAlert).toHaveBeenCalledWith(
      'Permission Response Failed',
      expect.any(String),
      expect.any(Array),
    );
  });

  it('crypto state never hydrated (fresh runtime): refuses the socket, falls back to HTTP', async () => {
    // resetEncryptionContext() in beforeEach left encryptionRequired === null:
    // nothing proves plaintext is acceptable, so the WS path must fail closed.
    const fetchMock = mockFetch(200);

    await fireAction('approve');

    expect(socket.send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://test.trycloudflare.com/permission-response');
    // Delivered over HTTP: the prompt settles and no failure alert shows.
    expect(promptAnswer()).toBe('allow');
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('cold-start replay with unhydrated crypto state fails closed on the socket', async () => {
    mockGetLastNotificationResponse.mockReturnValue(approveResponse('approve'));
    const fetchMock = mockFetch(403);

    await handleColdStartNotificationResponse();

    expect(socket.send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(promptAnswer()).toBeUndefined();
    expect(mockAlert).toHaveBeenCalledWith(
      'Permission Response Failed',
      expect.any(String),
      expect.any(Array),
    );
  });

  it('the store action itself refuses while the key exchange is in flight', () => {
    _testSetEncryptionRequired(true);

    expect(useConnectionStore.getState().sendPermissionResponse(REQUEST_ID, 'allow')).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    expect(promptAnswer()).toBeUndefined();
  });
});

describe('#9940 notification action on a connection that does not use encryption', () => {
  it('sends plaintext only when auth_ok said encryption is not required', async () => {
    _testSetEncryptionRequired(false);
    const fetchMock = mockFetch(200);

    await fireAction('approve');

    expect(sentFrames()).toEqual([
      { type: 'permission_response', requestId: REQUEST_ID, decision: 'allow' },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(promptAnswer()).toBe('allow');
  });

  it('a send that throws (socket flipped to CLOSING) is not reported delivered', async () => {
    _testSetEncryptionRequired(false);
    socket.send.mockImplementation(() => {
      throw new Error('InvalidStateError: socket is closing');
    });
    const fetchMock = mockFetch(403);

    await fireAction('approve');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(promptAnswer()).toBeUndefined();
    expect(mockAlert).toHaveBeenCalledWith(
      'Permission Response Failed',
      expect.any(String),
      expect.any(Array),
    );
  });
});

describe('#9940 raw socket.send sites in the app are only the cleartext handshake', () => {
  // Every app frame must go through wsSend (which encrypts once a key exists).
  // The only raw `socket.send` calls allowed are wsSend itself and the frames the
  // protocol defines as cleartext: `auth` / `pair` (before any key exists) and
  // `key_exchange`. A new raw send anywhere else is the #9940 bug again.
  it('matches the allowlist', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path') as typeof import('path');
    const srcRoot = path.join(__dirname, '..');
    const found: Record<string, number> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
          const code = fs.readFileSync(full, 'utf8')
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*)/.test(l))
            .join('\n');
          const hits = code.match(/\b\w*[sS]ocket\??\.send\(/g);
          if (hits) found[path.relative(srcRoot, full)] = hits.length;
        }
      }
    };
    walk(srcRoot);
    expect(found).toEqual({
      // `pair` and `auth` frames on open, before any key exists.
      [path.join('store', 'connection.ts')]: 2,
      // wsSend's own send, and the cleartext `key_exchange` frame.
      [path.join('store', 'message-handler.ts')]: 2,
    });
  });
});
