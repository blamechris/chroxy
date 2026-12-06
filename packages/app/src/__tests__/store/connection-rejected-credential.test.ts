/**
 * A server that ends a connection because the pairing token it authenticated
 * with is no longer valid sends an authenticated `credential_invalidated` notice
 * and then closes with 4401. The close code alone (forgeable on a plain ws://
 * link) only stops auto-reconnect; the notice is what forgets the credential.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// The literal the server sends (ws-server.js WS_CLOSE_CREDENTIAL_INVALID).
const WS_CLOSE_CREDENTIAL_INVALID = 4401;
import { useConnectionStore, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt, setLastConnectedUrl, handleMessage, setEncryptionState, applyRotatedTunnelUrl, getConnectionContext } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';

function flushPromises(): Promise<void> {
  return new Promise((resolve) =>
    jest.requireActual<typeof globalThis>('timers').setImmediate(resolve),
  );
}

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onmessage: ((event: unknown) => void) | null;
  send: jest.Mock;
  close: jest.Mock;
}

function installMockWebSocket(): { instances: FakeSocket[]; restore: () => void } {
  const instances: FakeSocket[] = [];
  const Original = global.WebSocket;
  // @ts-expect-error — mock WebSocket constructor
  global.WebSocket = class MockWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    send = jest.fn();
    close = jest.fn();
    constructor(url: string) {
      this.url = url;
      instances.push(this as unknown as FakeSocket);
    }
  };
  return { instances, restore: () => { global.WebSocket = Original; } };
}

const originalFetch = global.fetch;
let randomSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ status: 'ok' }),
    text: () => Promise.resolve('{}'),
  }) as unknown as typeof fetch;
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null });
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected',
    connectionError: null,
    connectionRetryCount: 0,
    wsUrl: null,
    userDisconnected: false,
    rejectedCredentialToken: null,
    savedConnection: { url: 'wss://tunnel.example.com', token: 'tok' },
  });
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  randomSpy.mockRestore();
  setLastConnectedUrl(null);
  global.fetch = originalFetch;
  jest.useRealTimers();
});

async function openConnectedSocket(ws: { instances: FakeSocket[] }, authenticate = true, url = 'wss://tunnel.example.com', token = 'tok'): Promise<FakeSocket> {
  useConnectionStore.getState().connect(url, token, { silent: true });
  await flushPromises();
  const socket = ws.instances[ws.instances.length - 1];
  socket.onopen?.();
  if (authenticate) {
    // A real auth_ok through the production onmessage path.
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', serverMode: 'cli' }) });
    await flushPromises();
  }
  return socket;
}

const frame = (socket: FakeSocket, msg: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(msg) });
const SAVED = { url: 'wss://tunnel.example.com', token: 'tok' };


describe('a rejected saved credential (#9595)', () => {
  it('shows "no longer paired" after ONE invalid_token and never dials again', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    const dialed = ws.instances.length;
    await jest.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    expect(ws.instances.length).toBe(dialed);
    const l = useConnectionLifecycleStore.getState();
    expect(l.connectionPhase).toBe('disconnected');
    expect(l.rejectedCredentialToken).toBe('tok');
    expect(l.connectionError).toMatch(/no longer paired/i);
    expect(l.connectionError).not.toMatch(/rate_limited/);
    ws.restore();
  });

  it('Reconnect / auto-reconnect of the dead token makes no further attempt', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    const dialed = ws.instances.length;
    await useConnectionStore.getState().connectAuto(SAVED);
    await flushPromises();
    expect(ws.instances.length).toBe(dialed);
    ws.restore();
  });

  it('an explicit connect() of the same token is the user\'s retry and lifts the block', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    const dialed = ws.instances.length;
    useConnectionStore.getState().connect(SAVED.url, SAVED.token);
    await flushPromises();
    expect(ws.instances.length).toBeGreaterThan(dialed);
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    ws.restore();
  });

  it('a mistyped manual-entry token (not the saved one) is not marked "no longer paired"', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false, SAVED.url, 'typo-token');
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    const l = useConnectionLifecycleStore.getState();
    expect(l.rejectedCredentialToken).toBeNull();
    expect(l.connectionError).toMatch(/auth failed/i);
    ws.restore();
  });

  it('an invalid_token on an already-authenticated socket (forgeable plaintext) blocks nothing', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    ws.restore();
  });

  it('a rejection from a host that is not the saved server blocks nothing', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false, 'wss://other.example.com', 'tok');
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    ws.restore();
  });

  it('Forget while connectAuto is probing the endpoint does not dial afterward', async () => {
    const ws = installMockWebSocket();
    const dialedBefore = ws.instances.length;
    const pending = useConnectionStore.getState().connectAuto(SAVED);
    await useConnectionStore.getState().clearSavedConnection();
    await pending;
    await jest.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(ws.instances.length).toBe(dialedBefore);
    ws.restore();
  });

  it('a rate_limited after the rejection does not become the headline', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    frame(socket, { type: 'auth_fail', reason: 'rate_limited' });
    expect(useConnectionLifecycleStore.getState().connectionError).toMatch(/no longer paired/i);
    ws.restore();
  });

  it('a bare rate_limited is shown as a wait, not "Auth failed", and does not mark the token dead', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'rate_limited' });
    const l = useConnectionLifecycleStore.getState();
    expect(l.rejectedCredentialToken).toBeNull();
    expect(l.connectionError).toMatch(/wait/i);
    expect(l.connectionError).not.toMatch(/rate_limited/);
    ws.restore();
  });

  it('a fresh pairing token is not blocked by the old rejection', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws, false);
    frame(socket, { type: 'auth_fail', reason: 'invalid_token' });
    const dialed = ws.instances.length;
    useConnectionStore.getState().connect(SAVED.url, 'new-token');
    await flushPromises();
    expect(ws.instances.length).toBeGreaterThan(dialed);
    ws.restore();
  });

  it('Forget during a reconnect backoff leaves no later attempt', async () => {
    const ws = installMockWebSocket();
    const socket = await openConnectedSocket(ws);
    socket.onclose?.({ code: 1006 });
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('reconnecting');
    const dialed = ws.instances.length;
    await useConnectionStore.getState().clearSavedConnection();
    await jest.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    expect(ws.instances.length).toBe(dialed);
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('disconnected');
    expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
    ws.restore();
  });
});
