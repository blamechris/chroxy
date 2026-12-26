/**
 * #9951 — a legacy daemon's untagged directory_listing replies are attributed
 * through a ledger of in-flight requests. A transport that closes or is replaced
 * can never answer them, so its entries must not outlive it and capture a later
 * retry's reply. Harness mirrors connection-external-sessions-teardown.test.ts.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

import { useConnectionStore, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import * as messageHandler from '../../store/message-handler';
import { resetReconnectAttempt } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import {
  attributeDirectoryListing,
  resetDirectoryListingRequests,
} from '../../store/directory-listing-requests';
import { installMockWebSocket, flushPromises, mockHealthyFetch } from '../../test-utils/mock-socket-connection';
import { HANDSHAKE_TIMEOUT_MS } from '../../store/message-handler';
import type { FakeSocket } from '../../test-utils/mock-socket-connection';
import type { DirectoryListing } from '../../store/types';

const reply = (path: string): DirectoryListing => ({
  path, parentPath: '/', entries: [], error: null,
});

let restore: () => void;
let instances: FakeSocket[];

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  resetDirectoryListingRequests();
  jest.spyOn(messageHandler, 'sendIfOpen').mockReturnValue(true);
  useConnectionStore.setState({ sessionStates: {}, activeSessionId: null, socket: null, serverCapabilities: {} });
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null,
  });
  mockHealthyFetch();
  ({ instances, restore } = installMockWebSocket());
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  restore();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function connected(url = 'wss://tunnel.example.com'): Promise<FakeSocket> {
  useConnectionStore.getState().connect(url, 'tok', { silent: true });
  await flushPromises();
  useConnectionLifecycleStore.setState({ connectionPhase: 'connected' });
  return instances[instances.length - 1]!;
}

const request = (id: string, path: string) => useConnectionStore.getState().requestDirectoryListing(path, id);
const wirePaths = () => (messageHandler.sendIfOpen as jest.Mock).mock.calls.map(([m]) => m.path);

/** Each case ends the transport a different way, with a request still in flight. */
const TEARDOWNS: [string, (sock: FakeSocket) => Promise<void> | void][] = [
  ['socket.onclose (automatic drop)', (sock) => { sock.onclose?.({ code: 1006 }); }],
  ['socket.onerror', (sock) => { sock.onerror?.({}); }],
  ['connect() replacing a live socket', () => {
    useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
  }],
  ['handshake timeout', async () => {
    jest.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
    await flushPromises();
  }],
];

describe('untagged directory-listing ledger is per transport (#9951)', () => {
  it.each(TEARDOWNS)('%s: a lost request leaves nothing behind for a same-folder retry', async (name, drop) => {
    let sock: FakeSocket;
    if (name === 'handshake timeout') {
      useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
      await flushPromises();
      sock = instances[instances.length - 1]!;
      sock.readyState = 1;
      sock.onopen?.();
      await flushPromises();
    } else {
      sock = await connected();
    }
    request('a1', '/x'); // its reply is lost with the transport
    await drop(sock);
    // The retry, relative to the new transport's home.
    request('b2', '~/b');
    // Home must be learnable: the lost `/x` may not hold the gate shut.
    expect(wirePaths()).toContain('~');
    expect(attributeDirectoryListing(reply('/Users/me')).requestId).not.toBeNull();
    expect(wirePaths()).toContain('/Users/me/b');
  });
});
