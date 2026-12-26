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

describe('untagged directory-listing ledger is per transport (#9951)', () => {
  it.each([
    ['socket.onclose (automatic drop)', (sock: FakeSocket) => { sock.onclose?.({ code: 1006 }); }],
    ['socket.onerror', (sock: FakeSocket) => { sock.onerror?.({}); }],
    ['connect() replacing a live socket', () => {
      useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
    }],
  ])('%s: a lost request does not capture the retry reply', async (_name, drop) => {
    const sock = await connected();
    request('a1', '~/a'); // reply lost with the transport
    drop(sock);
    request('b1', '~');
    expect(attributeDirectoryListing(reply('/Users/me')).requestId).toBe('b1');
  });

  it('a same-folder retry after a reconnect gets its own id', async () => {
    const sock = await connected();
    request('a1', '~');
    sock.onclose?.({ code: 1006 });
    request('b1', '~');
    expect(attributeDirectoryListing(reply('/Users/me')).requestId).toBe('b1');
    // Nothing is left behind for a stray extra reply.
    expect(attributeDirectoryListing(reply('/Users/me')).requestId).toBeNull();
  });
});
