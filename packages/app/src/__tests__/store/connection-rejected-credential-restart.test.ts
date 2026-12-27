/**
 * #9600 — a credential the server rejected stays blocked across an app restart,
 * even when the SecureStore delete of the saved record fails.
 */
const mockOrder: string[] = [];
const mockSecure: { items: Record<string, string>; failDelete: boolean; deleteGate: Promise<void> | null } = { items: {}, failDelete: false, deleteGate: null };
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn((key: string) => Promise.resolve(mockSecure.items[key] ?? (key.includes('device') ? 'dev-id-123' : null))),
  setItemAsync: jest.fn((key: string, value: string) => { mockSecure.items[key] = value; return Promise.resolve(); }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockOrder.push('delete');
    if (mockSecure.deleteGate) await mockSecure.deleteGate;
    if (mockSecure.failDelete) return Promise.reject(new Error('keychain locked'));
    delete mockSecure.items[key];
    return Promise.resolve();
  }),
}));

import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetWithFailureAlert, isCredentialRejected } from '../../store/rejected-credential';
import { useConnectionStore, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt, setLastConnectedUrl, handleMessage } from '../../store/message-handler';
import { removePersistedSessionData, loadRejectedCredential } from '../../store/persistence';
import { _resetRejectedCredentialForTests, liftRejectedCredential, markRejectedCredential, tokenFingerprint } from '../../store/rejected-credential';
import { clearAllCallbacks } from '../../store/imperative-callbacks';

const URL = 'wss://tunnel.example.com';
const TOKEN = 'tok-rejected-secret';
const SAVED = { url: URL, token: TOKEN };
// #9939 — the saved connection is one SecureStore record.
const RECORD_KEY = 'chroxy_saved_connection';
const record = (url: string, token: string): string => JSON.stringify({ v: 1, url, token });
const storedToken = (): string | undefined => {
  const raw = mockSecure.items[RECORD_KEY];
  return raw === undefined ? undefined : (JSON.parse(raw) as { token: string }).token;
};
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
  mockSecure.items = { [RECORD_KEY]: record(URL, TOKEN) };
  mockSecure.failDelete = false;
  mockSecure.deleteGate = null;
  mockOrder.length = 0;
  _resetRejectedCredentialForTests();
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
    expect(storedToken()).toBeUndefined();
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

  it('auth_ok for the blocked token clears its marker (no explicit lift first)', async () => {
    const ws = installMockWebSocket();
    useConnectionStore.getState().connect(URL, TOKEN, { silent: true });
    await flushPromises();
    const socket = ws.instances[ws.instances.length - 1];
    socket.onopen?.();
    // A block lands while the handshake is in flight; auth_ok for the same token lifts it.
    await markRejectedCredential(TOKEN, 'blocked');
    expect(await loadRejectedCredential()).not.toBeNull();
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', serverMode: 'cli' }) });
    await settle();
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  it('auth_ok for ANOTHER token leaves a rejected token marker alone', async () => {
    const ws = installMockWebSocket();
    await markRejectedCredential('tok-A-rejected', 'forget');
    useConnectionStore.getState().connect(URL, 'tok-B-good', { silent: true });
    await flushPromises();
    const socket = ws.instances[ws.instances.length - 1];
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', serverMode: 'cli' }) });
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint('tok-A-rejected'), kind: 'forget' });
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBe('tok-A-rejected');
    ws.restore();
  });

  it('Try again (lift + connectAuto) removes the marker and dials', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws, false);
    socket.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) });
    await settle();
    const dialed = ws.instances.length;
    // What ConnectScreen's handleTryAgain does.
    liftRejectedCredential(TOKEN);
    await useConnectionStore.getState().connectAuto(SAVED, { silent: true });
    await settle();
    expect(await loadRejectedCredential()).toBeNull();
    expect(ws.instances.length).toBeGreaterThan(dialed);
    ws.restore();
  });

  // B1 — the marker write has RESOLVED before the first delete is called.
  it('persists the forget marker before the delete runs and keeps it while pending', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws);
    const setItem = AsyncStorage.setItem as jest.Mock;
    const original = setItem.getMockImplementation();
    setItem.mockImplementation(async (key: string, value: string) => {
      if (key === 'chroxy_persist_rejected_credential') {
        mockOrder.push('marker:start');
        await new Promise((r) => jest.requireActual<typeof globalThis>('timers').setImmediate(r));
        asyncStore()[key] = value;
        mockOrder.push('marker:done');
        return;
      }
      asyncStore()[key] = value;
    });
    let release!: () => void;
    mockSecure.deleteGate = new Promise<void>((r) => { release = r; });
    mockSecure.failDelete = true;
    handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, undefined, true);
    socket.onclose?.({ code: 4401 });
    await settle();
    expect(mockOrder.indexOf('marker:done')).toBeGreaterThanOrEqual(0);
    expect(mockOrder.indexOf('delete')).toBeGreaterThan(mockOrder.indexOf('marker:done'));
    // Delete is mid-flight (a kill here leaves the record): the marker must be there.
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    expect(storedToken()).toBe(TOKEN);
    release();
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    if (original) setItem.mockImplementation(original);
    ws.restore();
  });

  it('a successful rejection-driven forget removes the marker and the record', async () => {
    const ws = installMockWebSocket();
    const socket = await openAuthedSocket(ws);
    handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, undefined, true);
    socket.onclose?.({ code: 4401 });
    await settle();
    expect(storedToken()).toBeUndefined();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  it('a user Forget of a never-rejected credential writes no marker', async () => {
    (AsyncStorage.setItem as jest.Mock).mockClear();
    await useConnectionStore.getState().clearSavedConnection();
    expect(await loadRejectedCredential()).toBeNull();
    expect(AsyncStorage.setItem).not.toHaveBeenCalledWith('chroxy_persist_rejected_credential', expect.anything());
  });

  // B2 — a pairing saved while startup waits on the marker survives the retry.
  it('startup forget retry does not wipe a new pairing saved in the meantime', async () => {
    asyncStore()['chroxy_persist_rejected_credential'] = JSON.stringify({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    const realGet = AsyncStorage.getItem as jest.Mock;
    realGet.mockImplementationOnce(async (key: string) => {
      const raw = asyncStore()[key] ?? null;
      // Pairing B lands right after the marker is read, before the delete runs.
      mockSecure.items[RECORD_KEY] = record('wss://other.example.com', 'tok-new-good');
      return raw;
    });
    const ws = installMockWebSocket();
    await startupAutoConnect();
    expect(storedToken()).toBe('tok-new-good');
    expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-new-good');
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  // M1
  it('forgetWithFailureAlert shows an alert instead of rejecting when the wipe fails', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockSecure.failDelete = true;
    await expect(forgetWithFailureAlert(() => useConnectionStore.getState().clearSavedConnection())).resolves.toBe(false);
    expect(alert).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/couldn't remove/i));
    mockSecure.failDelete = false;
    await expect(forgetWithFailureAlert(() => useConnectionStore.getState().clearSavedConnection())).resolves.toBe(true);
    alert.mockRestore();
  });

  it('a token_rotated frame with no new token and a failed wipe leaves a forget marker', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    const ws = installMockWebSocket();
    await openAuthedSocket(ws);
    mockSecure.failDelete = true;
    handleMessage({ type: 'token_rotated' }, undefined, true);
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBe(TOKEN);
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    ws.restore();
  });

  // M2
  it('a successful startup retry clears the lifecycle record and block left by an earlier load', async () => {
    useConnectionLifecycleStore.setState({ savedConnection: SAVED, rejectedCredentialToken: TOKEN });
    await settle();
    // Seed after the block's own write has landed: this is the marker an earlier run left.
    asyncStore()['chroxy_persist_rejected_credential'] = JSON.stringify({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    await useConnectionStore.getState().loadSavedConnection();
    expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
    expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
    expect(storedToken()).toBeUndefined();
  });

  // M3
  it('isCredentialRejected sees both the in-memory block and the persisted marker', async () => {
    expect(await isCredentialRejected(TOKEN)).toBe(false);
    asyncStore()['chroxy_persist_rejected_credential'] = JSON.stringify({ fp: tokenFingerprint(TOKEN), kind: 'blocked' });
    expect(await isCredentialRejected(TOKEN)).toBe(true);
    expect(await isCredentialRejected('another')).toBe(false);
    delete asyncStore()['chroxy_persist_rejected_credential'];
    useConnectionLifecycleStore.setState({ rejectedCredentialToken: 'another' });
    expect(await isCredentialRejected('another')).toBe(true);
  });

  // D1 — a suspect credential, then auth_fail invalid_token: the forget marker is not
  // downgraded to a plain block, and the startup retry of the delete runs.
  it('suspect token then invalid_token with a failed delete keeps a forget marker; startup retries the delete', async () => {
    const ws = installMockWebSocket();
    const first = await openAuthedSocket(ws);
    // A bare 4401 close marks the token suspect and erases nothing.
    first.onclose?.({ code: 4401 });
    await settle();
    expect(storedToken()).toBe(TOKEN);
    mockSecure.failDelete = true;
    // A later attempt on the same token is refused outright.
    useConnectionStore.getState().connect(URL, TOKEN, { silent: true });
    await flushPromises();
    const second = ws.instances[ws.instances.length - 1];
    second.onopen?.();
    second.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) });
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    await restartApp();
    mockSecure.failDelete = false;
    const dialedBefore = ws.instances.length;
    await startupAutoConnect();
    expect(ws.instances.length).toBe(dialedBefore);
    // The startup retry deleted the record.
    expect(storedToken()).toBeUndefined();
    expect(await loadRejectedCredential()).toBeNull();
    ws.restore();
  });

  // D3 — a newer marker written while the startup delete is queued survives.
  it('startup cleanup of A does not remove a marker for B written meanwhile', async () => {
    asyncStore()['chroxy_persist_rejected_credential'] = JSON.stringify({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    let release!: () => void;
    mockSecure.deleteGate = new Promise<void>((r) => { release = r; });
    const loading = useConnectionStore.getState().loadSavedConnection();
    await settle();
    await markRejectedCredential('tok-B', 'blocked');
    release();
    await loading;
    await settle();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint('tok-B'), kind: 'blocked' });
  });

  // D4a — the dead token no longer lingers in the live connection details.
  it('marking a token rejected clears matching lifecycle apiToken and wsUrl', async () => {
    useConnectionLifecycleStore.setState({ apiToken: TOKEN, wsUrl: URL });
    await markRejectedCredential(TOKEN, 'forget');
    expect(useConnectionLifecycleStore.getState().apiToken).toBeNull();
    // wsUrl stays so connect() can still detect a different server.
    expect(useConnectionLifecycleStore.getState().wsUrl).toBe(URL);
    useConnectionLifecycleStore.setState({ apiToken: 'other', wsUrl: URL });
    await markRejectedCredential(TOKEN, 'forget');
    expect(useConnectionLifecycleStore.getState().apiToken).toBe('other');
  });

  it('markRejectedCredential never downgrades a forget marker to blocked', async () => {
    await markRejectedCredential(TOKEN, 'forget');
    await markRejectedCredential(TOKEN, 'blocked');
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
  });

  // F1 — after A is rejected, pairing server B still resets A's sessions and queue.
  it('connecting to a different server after a rejection still clears the old session state', async () => {
    const ws = installMockWebSocket();
    useConnectionLifecycleStore.setState({ apiToken: TOKEN, wsUrl: URL });
    useConnectionStore.setState({ sessionStates: { s1: {} as never }, sessions: [{ sessionId: 's1' } as never] });
    await markRejectedCredential(TOKEN, 'forget');
    useConnectionStore.getState().connect('wss://server-b.example.com', 'tok-b', { silent: true });
    await flushPromises();
    expect(useConnectionStore.getState().sessionStates).toEqual({});
    expect(useConnectionStore.getState().sessions).toEqual([]);
    ws.restore();
  });

  // F2 — clearing session history never erases the durable block.
  it('wiping the session cache leaves the rejected-credential marker', async () => {
    await markRejectedCredential(TOKEN, 'forget');
    asyncStore()['chroxy_persist_view_mode'] = 'chat';
    await removePersistedSessionData();
    expect(await loadRejectedCredential()).toEqual({ fp: tokenFingerprint(TOKEN), kind: 'forget' });
    expect(asyncStore()['chroxy_persist_view_mode']).toBeUndefined();
  });
});
