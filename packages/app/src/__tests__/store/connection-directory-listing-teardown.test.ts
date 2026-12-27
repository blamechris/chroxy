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

const probePaths = () => wirePaths().filter((p) => String(p).startsWith('~/.chroxy-home-probe-'));

/** Answer the most recent home probe the way an older daemon does. */
function answerProbe(home: string): void {
  const probe = probePaths().at(-1) as string;
  attributeDirectoryListing({
    path: `${home}/${probe.slice(2)}`, parentPath: null, entries: [], error: 'Directory not found',
  });
}

describe('untagged directory-listing ledger is per transport (#9951)', () => {
  it.each(TEARDOWNS)('%s: home and the pending probe do not outlive the transport', async (name, drop) => {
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
    request('a1', '~/a'); // held behind a probe
    answerProbe('/Users/me'); // home learned on this transport
    expect(wirePaths()).toContain('/Users/me/a');
    request('a2', '~/c'); // home is known: sent directly, no second probe
    expect(probePaths()).toHaveLength(1);
    await drop(sock);
    // On the new transport home is unknown again: the request is held and a
    // fresh probe goes out instead of reusing the previous host's home.
    request('b1', '~/b');
    expect(probePaths()).toHaveLength(2);
    expect(wirePaths()).not.toContain('/Users/me/b');
    answerProbe('/home/other');
    expect(wirePaths()).toContain('/home/other/b');
  });

  it('an unanswered probe is not reused past its timeout', () => {
    request('a1', '~/a');
    expect(probePaths()).toHaveLength(1);
    jest.advanceTimersByTime(8001);
    request('a2', '~/b');
    expect(probePaths()).toHaveLength(2);
  });

  it('keeps Windows paths case-insensitive and separator-normalised', () => {
    request('w1', '~\\x');
    answerProbe('C:\\Users\\me');
    const sentPath = wirePaths().at(-1);
    expect(sentPath).toBe('C:\\Users\\me\\x');
    expect(attributeDirectoryListing(reply('c:/users/ME/x')).requestId).toBe('w1');
  });

  it('a probe reply that is not an absolute home teaches nothing', () => {
    request('a1', '~/a');
    const probe = probePaths()[0] as string;
    // A daemon that echoes the request path unexpanded.
    attributeDirectoryListing({ path: probe, parentPath: null, entries: [], error: 'x' });
    expect(wirePaths()).toHaveLength(1);
  });
});


it('reconnect clears Windows home and discovers it again for a first rooted browse (#9994)', async () => {
  await connected();
  request('home', '~');
  answerProbe('C:\\Users\\me');
  useConnectionStore.getState().disconnect();
  await connected();
  const reject = jest.fn();
  const send = jest.fn(() => true);
  // Use the ledger callback directly to observe refusal after the real transport reset.
  const { sendUntaggedDirectoryListing } = require('../../store/directory-listing-requests');
  sendUntaggedDirectoryListing('fresh', '/foo', send, reject);
  expect(send.mock.calls[0]).toEqual(['/foo']);
  expect(send).toHaveBeenCalledTimes(2);
  expect(reject).not.toHaveBeenCalled();
  const probe = (send.mock.calls[1] as unknown as [string])[0];
  expect(probe).toMatch(/^~\/\.chroxy-home-probe-/);
  attributeDirectoryListing(reply(`C:\\Users\\other\\${probe.slice(2)}`));
  expect(reject).toHaveBeenCalledWith("This server version can't browse that path. Type a full path with a drive letter, like C:\\Users.");
  expect(attributeDirectoryListing(reply('/foo')).requestId).toBeNull();
  expect(attributeDirectoryListing(reply('C:\\foo')).requestId).toBeNull();
});
