/**
 * #9600 — a credential the server rejected stays blocked across an app restart,
 * even when the SecureStore delete of the saved record fails.
 */
const mockSecure: { items: Record<string, string>; failDelete: boolean } = { items: {}, failDelete: false };
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn((key: string) => Promise.resolve(mockSecure.items[key] ?? (key.includes('device') ? 'dev-id-123' : null))),
  setItemAsync: jest.fn((key: string, value: string) => { mockSecure.items[key] = value; return Promise.resolve(); }),
  deleteItemAsync: jest.fn((key: string) => {
    if (mockSecure.failDelete) return Promise.reject(new Error('keychain locked'));
    delete mockSecure.items[key];
    return Promise.resolve();
  }),
}));

import { useConnectionStore, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt, setLastConnectedUrl, handleMessage } from '../../store/message-handler';
import { loadRejectedCredential } from '../../store/persistence';
import { tokenFingerprint } from '../../store/rejected-credential';
import { clearAllCallbacks } from '../../store/imperative-callbacks';

const URL = 'wss://tunnel.example.com';
const TOKEN = 'tok-rejected-secret';
const SAVED = { url: URL, token: TOKEN };
const asyncStore = (): Record<string, string> => (global as unknown as { __asyncStorageBackingStore: Record<string, string> }).__asyncStorageBackingStore;

function flushPromises(): Promise<void> {
  return new Promise((resolve) => jest.requireActual<typeof globalThis>('timers').setImmediate(resolve));
}
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await flushPromises();
}

interface FakeSocket {
  url: string;
  onopen: (() => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onmessage: ((event: unknown) => void) | null;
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

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  mockSecure.items = { chroxy_last_url: URL, chroxy_last_token: TOKEN };
  mockSecure.failDelete = false;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true, status: 200, json: () => Promise.resolve({ status: 'ok' }), text: () => Promise.resolve('{}'),
  }) as unknown as typeof fetch;
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null });
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null,
    userDisconnected: false, rejectedCredentialToken: null, savedConnection: SAVED,
  });
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  setLastConnectedUrl(null);
  global.fetch = originalFetch;
  jest.useRealTimers();
});

async function openAuthedSocket(ws: { instances: FakeSocket[] }, authenticate = true): Promise<FakeSocket> {
  useConnectionStore.getState().connect(URL, TOKEN, { silent: true });
  await flushPromises();
  const socket = ws.instances[ws.instances.length - 1];
  socket.onopen?.();
  if (authenticate) {
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', serverMode: 'cli' }) });
    await settle();
  }
  return socket;
}

/** Restart: in-memory state is lost, persisted storage is kept. */
async function restartApp(): Promise<void> {
  const kept = { ...asyncStore() };
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected', connectionError: null, rejectedCredentialToken: null, savedConnection: null,
  });
  await settle();
  Object.keys(asyncStore()).forEach((k) => delete asyncStore()[k]);
  Object.assign(asyncStore(), kept);
}

/** What ConnectScreen does on mount. */
async function startupAutoConnect(): Promise<void> {
  await useConnectionStore.getState().loadSavedConnection();
  const saved = useConnectionLifecycleStore.getState().savedConnection;
  if (saved) await useConnectionStore.getState().connectAuto(saved, { silent: true });
  await settle();
}

describe('rejected credential across a restart (#9600)', () => {
  it('a failed wipe after a rejection-driven forget is not re-dialed after restart', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws);
    mockSecure.failDelete = true;
    handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, undefined, true);
    socket.onclose?.({ code: 4401 });
    await settle();
    // The record survived the failed delete, but is blocked now and persisted as such.
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBe(TOKEN);
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    expect(JSON.stringify(asyncStore())).not.toContain(TOKEN);

    await restartApp();
    const dialedBefore = ws.instances.length;
    await startupAutoConnect();
    expect(ws.instances.length).toBe(dialedBefore);
    expect(ws.instances.some((i) => i.url.includes(TOKEN))).toBe(false);
    const l = useConnectionLifecycleStore.getState();
    expect(l.savedConnection?.token).toBe(TOKEN);
    expect(l.rejectedCredentialToken).toBe(TOKEN);
    ws.restore();
  });

  it('a user-initiated Forget that fails keeps the record and does not mark it rejected', async () => {
    mockSecure.failDelete = true;
    await expect(useConnectionStore.getState().clearSavedConnection()).rejects.toThrow('keychain locked');
    await settle();
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    expect(await loadRejectedCredential()).toBeNull();
  });

  it('a "forget" marker retries the delete at startup; success drops record and marker', async () => {
    mockSecure.failDelete = true;
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws);
    handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, undefined, true);
    socket.onclose?.({ code: 4401 });
    await settle();
    await restartApp();
    mockSecure.failDelete = false;
    const dialedBefore = ws.instances.length;
    await startupAutoConnect();
    expect(ws.instances.length).toBe(dialedBefore);
    expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
    expect(mockSecure.items.chroxy_last_token).toBeUndefined();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  it('an invalid_token rejection is restored as a block after restart', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws, false);
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) });
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'blocked' });
    await restartApp();
    const dialedBefore = ws.instances.length;
    await startupAutoConnect();
    expect(ws.instances.length).toBe(dialedBefore);
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBe(TOKEN);
    expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe(TOKEN);
    ws.restore();
  });

  it('a marker for a different (older) token is ignored and removed', async () => {
    asyncStore()['chroxy_persist_rejected_credential'] = JSON.stringify({ fp: tokenFingerprint('some-old-token'), kind: 'blocked' });
    const ws = installMockWebSocket();
    await startupAutoConnect();
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe(TOKEN);
    expect(ws.instances.length).toBe(1);
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  it('auth_ok and "Try again" clear the persisted marker', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws, false);
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) });
    await settle();
    expect(await loadRejectedCredential()).not.toBeNull();
    // Try again: lifting the block in memory removes the marker.
    useConnectionLifecycleStore.getState().setRejectedCredentialToken(null);
    await settle();
    expect(await loadRejectedCredential()).toBeNull();
    // A later connect that authenticates leaves it cleared.
    const s2 = await openAuthedSocket(ws);
    expect(s2).toBeDefined();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });
});
