jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn(async () => 'fixture-push-registration'), sendLocalNotification: jest.fn() }));
/**
 * #9938 — cached session state belonging to another daemon must never be shown
 * while connecting to a different server, and must never be restored as another
 * daemon's: after an explicit disconnect(), on a cold start, while storage is
 * slow, and when storage refuses a removal.
 *
 * Every test drives the production connect → auth_ok → identity verification
 * path and the real persistence subscriber. Assertions are about what is shown
 * (now, and after a restart) and what is on disk, not about the storage layout.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import nacl from 'tweetnacl';
import { decodeBase64, encodeBase64 } from 'tweetnacl-util';
import { signIdentityRotation } from '@chroxy/store-core';
import { createKeyPair, encrypt, decrypt, DIRECTION_SERVER, DIRECTION_CLIENT } from '../../utils/crypto';
import { useConnectionStore, createEmptySessionState, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { applyRotatedTunnelUrl, saveConnection, setPendingPairingId, setPendingPairingIdentityKey, resetReconnectAttempt, getEncryptionState, lastConnectedUrl } from '../../store/message-handler';
import { persistSessionMessages, persistSessionList, persistTerminalBuffer, cancelPendingPersists, persistActiveSession, persistLastConversationId, loadLastConversationId, getPersistNamespace, loadRejectedCredential, runLifecycleStep, _resetForTesting as _resetPersistenceForTesting } from '../../store/persistence';
import { decryptForStorage } from '../../store/persist-crypto';
import { _resetCacheNamespaceForTesting, namespaceOfSavedRecord, forgetCacheNamespace } from '../../store/cache-namespace';
import { markRejectedCredential, _resetRejectedCredentialForTests, tokenFingerprint } from '../../store/rejected-credential';
import { namespaceForIdentity } from '../../store/cache-namespace-id';
import { recordForgetNow, readForgetJournalNow } from '../../store/forget-journal';

/** The unreleased shared-cache owner record; read with a delay in the race tests. */
const OWNER_KEY = 'chroxy_persist_cached_state_owner';

function daemonIdentity(seed: number) {
  const keys = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return {
    identityKey: encodeBase64(keys.publicKey),
    secretKey: keys.secretKey,
    sign: (exchangePublicKey: string) => encodeBase64(nacl.sign.detached(decodeBase64(exchangePublicKey), keys.secretKey)),
  };
}
type DaemonIdentity = ReturnType<typeof daemonIdentity>;
const ID_A = daemonIdentity(1);
const ID_B = daemonIdentity(2);

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: unknown) => void) | null;
  send: jest.Mock;
  close: jest.Mock;
}

const instances: FakeSocket[] = [];
const OriginalWebSocket = global.WebSocket;
const originalFetch = global.fetch;
const backing = (global as unknown as { __asyncStorageBackingStore: Record<string, string> }).__asyncStorageBackingStore;

function flush(): Promise<void> {
  return new Promise((resolve) => jest.requireActual<typeof globalThis>('timers').setImmediate(resolve));
}
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await flush();
}

function frame(socket: FakeSocket, message: Record<string, unknown>): void {
  socket.onmessage?.({ data: JSON.stringify(message) });
}

async function openLatest(): Promise<FakeSocket> {
  await settle();
  const socket = instances[instances.length - 1];
  expect(socket).toBeDefined();
  socket.readyState = 1;
  socket.onopen?.();
  await settle();
  return socket;
}

/** connect() and return the socket once open; `pairingKey` models a QR scan. */
async function dial(url: string, token: string, pairingKey?: string): Promise<FakeSocket> {
  if (pairingKey) setPendingPairingIdentityKey(pairingKey);
  const before = instances.length;
  useConnectionStore.getState().connect(url, token, { silent: true });
  const socket = await openLatest();
  expect(instances.length).toBe(before + 1);
  return socket;
}

/** Signed eager handshake: identity verification happens inside auth_ok. */
function authSigned(socket: FakeSocket, id: DaemonIdentity, extra: Record<string, unknown> = {}): void {
  const exchange = createKeyPair();
  frame(socket, {
    type: 'auth_ok', encryption: 'required', clientId: 'fixture-client', serverMode: 'cli',
    serverPublicKey: exchange.publicKey, serverKeySig: id.sign(exchange.publicKey), ...extra,
  });
}

/** Discrete handshake: auth_ok, then verification on key_exchange_ok. */
function authSignedDiscrete(socket: FakeSocket, id: DaemonIdentity): void {
  frame(socket, { type: 'auth_ok', encryption: 'required', clientId: 'fixture-client', serverMode: 'cli' });
  const exchange = createKeyPair();
  frame(socket, { type: 'key_exchange_ok', publicKey: exchange.publicKey, serverKeySig: id.sign(exchange.publicKey) });
}

/** A legacy daemon: no encryption, no identity. */
function authPlain(socket: FakeSocket): void {
  frame(socket, { type: 'auth_ok', encryption: 'disabled', clientId: 'fixture-client', serverMode: 'cli' });
}

/** What the connected daemon streams; the persistence subscriber schedules its writes. */
function streamCache(label: string): void {
  useConnectionStore.setState({
    sessions: [{ sessionId: `s-${label}`, name: `${label} session`, cwd: `/${label}` } as any],
    activeSessionId: `s-${label}`,
    sessionStates: { [`s-${label}`]: { ...createEmptySessionState(), messages: [{ id: `m-${label}`, type: 'response', content: `secret from ${label}`, timestamp: 1 } as any] } },
    terminalBuffer: `${label} terminal`,
  });
}

/** What the connected daemon streams, flushed to disk by the persistence subscriber. */
async function receiveCache(label: string): Promise<void> {
  streamCache(label);
  await jest.advanceTimersByTimeAsync(2000);
  await settle();
}

function shows(label: string): boolean {
  const s = useConnectionStore.getState();
  return s.sessions.some((x) => x.sessionId === `s-${label}`)
    || !!s.sessionStates[`s-${label}`]
    || s.activeSessionId === `s-${label}`
    || s.terminalBuffer.includes(`${label} terminal`);
}

/** Whether any of `label`'s cached data is on disk, under any key. */
async function diskHolds(label: string): Promise<boolean> {
  for (const [key, value] of Object.entries(backing)) {
    if (!key.startsWith('chroxy_persist_') || key === OWNER_KEY) continue;
    if (value === `s-${label}`) return true;
    const plain = await decryptForStorage(value).catch(() => null);
    if (plain && (plain.includes(`secret from ${label}`) || plain.includes(`${label} terminal`) || plain.includes(`"s-${label}"`))) return true;
  }
  return false;
}

/** Whether any encrypted (debounced) value on disk contains `text`. */
async function diskHoldsText(text: string): Promise<boolean> {
  for (const [key, value] of Object.entries(backing)) {
    if (!key.startsWith('chroxy_persist_')) continue;
    const plain = await decryptForStorage(value).catch(() => null);
    if (plain && plain.includes(text)) return true;
  }
  return false;
}

/**
 * Model a process restart: module memory is gone, storage (Async + Secure) survives.
 * Emptying the in-memory store runs the persistence subscriber, which would not
 * happen in a real restart, so the storage snapshot is put back afterwards.
 */
async function freshProcess(): Promise<void> {
  await settle();
  const snapshot = { ...backing };
  _resetCacheNamespaceForTesting();
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {}, terminalBuffer: '', socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, wsUrl: null, apiToken: null, savedConnection: null, userDisconnected: false });
  await settle();
  cancelPendingPersists();
  for (const k of Object.keys(backing)) delete backing[k];
  Object.assign(backing, snapshot);
}

/** Restart and run the cold-start loader. */
async function nextStart(): Promise<void> {
  useConnectionStore.getState().disconnect();
  await freshProcess();
  await useConnectionStore.getState().loadSavedConnection();
  await settle();
}

/** A storage read that sees storage as it is now but resolves only when released. */
function gateRead(method: 'getItem' | 'getAllKeys' | 'multiGet', onlyKey?: string): () => void {
  const mock = AsyncStorage[method] as unknown as jest.Mock;
  const real = mock.getMockImplementation()!;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  mock.mockImplementation(async (...args: unknown[]) => {
    const value = (real as (...a: unknown[]) => unknown)(...args);
    if (onlyKey === undefined || args[0] === onlyKey) await gate;
    return value;
  });
  return () => { release(); mock.mockImplementation(real); };
}

/** Daemon A authenticates at `url` (verified identity), streams its cache, then the user disconnects. */
async function sessionWith(label: string, url: string, id: DaemonIdentity): Promise<void> {
  const socket = await dial(url, `tok-${label}`, id.identityKey);
  authSigned(socket, id);
  await settle();
  await receiveCache(label);
  useConnectionStore.getState().disconnect();
  await settle();
}
const sessionWithA = (url: string) => sessionWith('A', url, ID_A);

beforeEach(async () => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  setPendingPairingId(null);
  setPendingPairingIdentityKey(null);
  (SecureStore as unknown as { __reset: () => void }).__reset();
  await AsyncStorage.clear();
  _resetCacheNamespaceForTesting();
  instances.length = 0;
  cancelPendingPersists(); // a debounce timer left by a previous test's fake clock never fires
  // @ts-expect-error — mock WebSocket constructor
  global.WebSocket = class MockWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 0;
    onopen = null; onclose = null; onerror = null; onmessage = null;
    send = jest.fn();
    close = jest.fn(function (this: FakeSocket) { this.readyState = 3; });
    constructor(url: string) { this.url = url; instances.push(this as unknown as FakeSocket); }
  };
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ status: 'ok' }), text: () => Promise.resolve('{"status":"ok"}') }) as any;
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {}, terminalBuffer: '', socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null, apiToken: null, savedConnection: null, userDisconnected: false });
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  setPendingPairingIdentityKey(null);
  global.WebSocket = OriginalWebSocket;
  global.fetch = originalFetch;
  jest.useRealTimers();
});

const A = 'wss://daemon-a.example.test';
const B = 'wss://daemon-b.example.test';
const T1 = 'wss://t1.tunnel.example.test';
const T2 = 'wss://t2.tunnel.example.test';

describe('foreign daemon state (#9938)', () => {
  it('A -> disconnect -> connect(B) shows none of A while connecting', async () => {
    await sessionWithA(A);
    expect(shows('A')).toBe(true); // retained for the quick-resume case

    useConnectionStore.getState().connect(B, 'tok-b', { silent: true });

    expect(useConnectionLifecycleStore.getState().connectionPhase).not.toBe('disconnected');
    expect(shows('A')).toBe(false);
  });

  it('A -> disconnect -> connect(A) keeps the cached state', async () => {
    await sessionWithA(A);
    useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
    expect(shows('A')).toBe(true);
  });

  it.each([
    ['trailing slash', `${A}/`],
    ['host case', 'wss://DAEMON-A.example.test'],
    ['default port', 'wss://daemon-a.example.test:443'],
  ])('equivalent URL (%s) does not clear', async (_name, variant) => {
    await sessionWithA(A);
    useConnectionStore.getState().connect(variant, 'tok-a', { silent: true });
    expect(shows('A')).toBe(true);
  });

  it('switching between the saved record\'s LAN and tunnel endpoints keeps the cache', async () => {
    const tunnel = 'wss://abc.tunnel.example.test';
    const lan = 'ws://192.168.1.5:8765';
    const socket = await dial(tunnel, 'tok-a'); // legacy daemon: no identity
    authPlain(socket);
    await settle();
    await receiveCache('A');
    useConnectionStore.getState().disconnect();
    // The verified record (it carries the daemon's cache namespace) learns its LAN endpoint.
    const saved = useConnectionLifecycleStore.getState().savedConnection!;
    useConnectionLifecycleStore.setState({ savedConnection: { ...saved, lanUrl: lan } });

    useConnectionStore.getState().connect(lan, 'tok-a', { silent: true });

    expect(shows('A')).toBe(true);
  });

  it('a legacy daemon\'s cache comes back on the next start for the saved server', async () => {
    const socket = await dial(A, 'tok-a');
    authPlain(socket);
    await settle();
    await receiveCache('A');
    await nextStart();
    expect(shows('A')).toBe(true);
  });

  describe('identity settled in the handshake', () => {
    it.each(['eager', 'discrete'])('A (%s), disconnect, QR re-scan of A\'s rotated URL with the same identity: kept', async (path) => {
      const socket = await dial(T1, 'tok-a', ID_A.identityKey);
      if (path === 'eager') authSigned(socket, ID_A); else authSignedDiscrete(socket, ID_A);
      await settle();
      await receiveCache('A');
      useConnectionStore.getState().disconnect();
      expect(shows('A')).toBe(true);

      setPendingPairingIdentityKey(ID_A.identityKey);
      useConnectionStore.getState().connect(T2, 'tok-a2', { silent: true });

      expect(shows('A')).toBe(true);
    });

    it('a different daemon at the same endpoint (QR re-pair): hidden before render, never restored as B\'s', async () => {
      await sessionWithA(T1);

      setPendingPairingIdentityKey(ID_B.identityKey);
      useConnectionStore.getState().connect(T1, 'tok-b', { silent: true });

      expect(shows('A')).toBe(false);
      const socket = await openLatest();
      authSigned(socket, ID_B);
      await settle();
      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_B.identityKey);
      expect(shows('A')).toBe(false);
    });

    it('an identity rotation chained from the pinned identity keeps writing the same daemon\'s cache', async () => {
      const A2 = daemonIdentity(3);
      await sessionWithA(T1);
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_A.identityKey);

      useConnectionStore.getState().connect(T1, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
      const socket = await openLatest();
      authSigned(socket, A2, { newIdentityKey: A2.identityKey, rotationCert: signIdentityRotation(A2.identityKey, ID_A.secretKey) });
      await settle();
      await receiveCache('R');

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(A2.identityKey);
      expect(shows('R')).toBe(true);
    });

    it('tunnel rotation, then cold start on the new URL keeps the cache', async () => {
      await sessionWithA(T1);
      expect(applyRotatedTunnelUrl(T2)).toBe(true);
      await settle();

      await nextStart();
      expect(shows('A')).toBe(true);
      useConnectionStore.getState().connect(T2, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
    });

    it('a legacy daemon\'s tunnel rotation: later writes follow it to the new URL', async () => {
      const socket = await dial(T1, 'tok-l');
      authPlain(socket);
      await settle();
      expect(applyRotatedTunnelUrl(T2)).toBe(true);
      await receiveCache('L');
      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(T2);
      expect(shows('L')).toBe(true);
    });
  });

  describe('cold start and slow or failing storage', () => {
    it('a saved B record does not relabel A\'s cache while the owner read is delayed', async () => {
      await sessionWithA(A); // A's cache on disk
      await saveConnection(B, 'tok-b', { pinnedIdentityKey: ID_B.identityKey }); // B is the saved server
      await freshProcess();
      const release = gateRead('getItem', OWNER_KEY);
      useConnectionLifecycleStore.setState({ savedConnection: { url: B, token: 'tok-b', pinnedIdentityKey: ID_B.identityKey } as any });
      const loading = useConnectionStore.getState().loadSavedConnection();
      await settle();

      useConnectionStore.getState().connect(B, 'tok-b', { silent: true }); // vouched by the saved record
      const socket = await openLatest();
      authSigned(socket, ID_B); // verified while the read is still pending; B sends no data
      await settle();
      release();
      await loading;
      await settle();

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(B);
      expect(shows('A')).toBe(false);
    });

    it('a slow removal during A -> B does not delete B\'s newly written cache', async () => {
      await sessionWithA(A);
      const release = gateRead('getAllKeys');
      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B);
      await settle();
      await receiveCache('B'); // B's persistence flushes while any removal is still pending
      release();
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      await nextStart();
      expect(shows('B')).toBe(true);
      expect(useConnectionStore.getState().terminalBuffer).toBe('B terminal');
      expect(shows('A')).toBe(false);
    });

    it('a refused removal during A -> B never lets A\'s cache come back as B\'s', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const real = multiRemove.getMockImplementation()!;
      let refused = false;
      multiRemove.mockImplementation((keys: string[]) => {
        if (refused) return real(keys);
        refused = true;
        return Promise.reject(new Error('storage busy'));
      });
      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B); // B sends no data
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();
      multiRemove.mockImplementation(real);

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(B);
      expect(shows('A')).toBe(false);
    });

    it('a delayed owner read racing B\'s auth: nothing of either daemon is taken for the other', async () => {
      await sessionWithA(A);
      await freshProcess();
      const release = gateRead('getItem', OWNER_KEY);
      const loading = useConnectionStore.getState().loadSavedConnection();

      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B);
      await settle();
      release();
      await loading;
      await receiveCache('B');
      useConnectionStore.getState().disconnect();
      setPendingPairingIdentityKey(ID_A.identityKey);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('B')).toBe(false);

      await nextStart(); // saved: B
      expect(shows('B')).toBe(true);
      expect(shows('A')).toBe(false);
    });

    it('cold-start connect(B) before the cache loads: nothing of A shown, nor on the next start', async () => {
      await sessionWithA(A);
      expect(await diskHolds('A')).toBe(true);

      await freshProcess();
      const release = gateRead('getItem', OWNER_KEY);
      const loading = useConnectionStore.getState().loadSavedConnection();
      await settle();

      const socket = await dial(B, 'tok-b', ID_B.identityKey); // B has no sessions
      expect(shows('A')).toBe(false);
      authSigned(socket, ID_B);
      await settle();
      release();
      await loading;
      await jest.advanceTimersByTimeAsync(2000);
      await settle();
      expect(shows('A')).toBe(false);

      await nextStart();
      expect(shows('A')).toBe(false);
      expect(useConnectionStore.getState().terminalBuffer).toBe('');
    });

    it('cold start with A cached then connect(A) keeps it', async () => {
      await sessionWithA(A);
      await nextStart();
      expect(shows('A')).toBe(true);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
    });

    it('a cache load still reading when connect(B) starts never restores A', async () => {
      await sessionWithA(A);
      await freshProcess();
      const multiGet = AsyncStorage.multiGet as unknown as jest.Mock;
      const real = multiGet.getMockImplementation()!;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      multiGet.mockImplementation(async (keys: string[]) => { await gate; return real(keys); });
      const loading = useConnectionStore.getState().loadSavedConnection();
      await settle(); // parked on the persisted-state read
      useConnectionStore.getState().connect(B, 'tok-b', { silent: true });
      release();
      await loading;
      multiGet.mockImplementation(real);
      expect(shows('A')).toBe(false);
    });

    it('writes still pending for A when B connects stay A\'s', async () => {
      await sessionWithA(A);
      persistSessionMessages('s-A', [{ id: 'm2', type: 'response', content: 'secret from A, late', timestamp: 2 } as any]);
      persistSessionList([{ sessionId: 's-A', name: 'A session', cwd: '/a' } as any]);
      persistTerminalBuffer('A terminal late');

      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B);
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      await nextStart(); // saved: B
      expect(shows('A')).toBe(false);
    });
  });

  describe('each daemon keeps its own cache', () => {
    it('A\'s cache survives a session with B and is back for A after a re-pair', async () => {
      await sessionWithA(A);
      await sessionWith('B', B, ID_B);
      const socket = await dial(A, 'tok-a', ID_A.identityKey); // re-pair A; A sends nothing yet
      authSigned(socket, ID_A);
      await settle();

      await nextStart(); // saved: A
      expect(shows('A')).toBe(true);
      expect(shows('B')).toBe(false);
    });

    it('forgetting a server deletes only its cache', async () => {
      await sessionWith('B', B, ID_B);
      await sessionWithA(A); // saved: A
      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      expect(await diskHolds('A')).toBe(false);
      expect(await diskHolds('B')).toBe(true);
    });

    it('a slow forget of A never touches B\'s writes', async () => {
      await sessionWithA(A);
      const release = gateRead('getAllKeys');
      const forgetting = useConnectionStore.getState().clearSavedConnection();
      await settle(); // the removal has read the key list and is parked
      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B);
      await settle();
      await receiveCache('B');
      release();
      await forgetting;
      await settle();

      expect(await diskHolds('A')).toBe(false);
      await nextStart();
      expect(shows('B')).toBe(true);
      expect(useConnectionStore.getState().terminalBuffer).toBe('B terminal');
    });

    it('Clear Session History erases every daemon\'s cache', async () => {
      await sessionWith('B', B, ID_B);
      await sessionWithA(A);
      useConnectionStore.getState().forgetSession();
      await settle();
      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
      expect(await diskHolds('B')).toBe(false);
    });

    it('keeps at most three daemons\' caches, dropping the least recently used', async () => {
      await sessionWith('P', 'wss://p.example.test', daemonIdentity(11));
      await sessionWith('Q', 'wss://q.example.test', daemonIdentity(12));
      await sessionWith('R', 'wss://r.example.test', daemonIdentity(13));
      await sessionWith('S', 'wss://s.example.test', daemonIdentity(14));
      await settle();
      const namespaces = new Set(Object.keys(backing)
        .map((k) => /^chroxy_persist_ns_([0-9a-f]+)_/.exec(k)?.[1])
        .filter(Boolean));
      expect(namespaces.size).toBe(3);
      expect(await diskHolds('P')).toBe(false);
      expect(await diskHolds('Q')).toBe(true);
      expect(await diskHolds('S')).toBe(true);
    });
  });
  describe('the namespace belongs to the saved record; namespace lifecycle is serial', () => {
    const GW_A = 'wss://gw.example.test/ws?daemon=a';
    const GW_B = 'wss://gw.example.test/ws?daemon=b';

    it('endpoints that differ only in the query are different daemons: not vouched, not shared', async () => {
      const socketA = await dial(GW_A, 'tok-a'); // legacy daemon routed by query
      authPlain(socketA);
      await settle();
      await receiveCache('A');
      useConnectionStore.getState().disconnect();
      await settle();

      useConnectionStore.getState().connect(GW_B, 'tok-b', { silent: true });
      expect(shows('A')).toBe(false); // the saved record does not vouch for ?daemon=b
      const socketB = await openLatest();
      authPlain(socketB); // B sends no data
      await settle();

      await nextStart(); // saved: B
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(GW_B);
      expect(shows('A')).toBe(false);
    });

    it('a legacy daemon moving from tunnel to LAN: verify, save, restart and Forget all name one namespace', async () => {
      const tunnel = 'wss://abc.tunnel.example.test';
      const lan = 'ws://192.168.1.5:8765';
      const first = await dial(tunnel, 'tok-a');
      authPlain(first);
      await settle();
      await receiveCache('A');
      useConnectionStore.getState().disconnect();
      await settle();
      const saved = useConnectionLifecycleStore.getState().savedConnection!;
      useConnectionLifecycleStore.setState({ savedConnection: { ...saved, lanUrl: lan } });

      const socket = await dial(lan, 'tok-a');
      expect(shows('A')).toBe(true);
      authPlain(socket); // verified over LAN; persistVerifiedConnection repoints url to the LAN endpoint
      await settle();
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(lan);
      await receiveCache('L');

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(lan);
      expect(shows('L')).toBe(true);

      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      expect(await diskHolds('L')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
    });

    it('a legacy daemon\'s tunnel rotation keeps its existing cache across a restart with no new data', async () => {
      const socket = await dial(T1, 'tok-l');
      authPlain(socket);
      await settle();
      await receiveCache('L');
      expect(applyRotatedTunnelUrl(T2)).toBe(true);
      await settle();
      expect(shows('L')).toBe(true);

      await nextStart(); // nothing was written after the rotation
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(T2);
      expect(shows('L')).toBe(true);
      useConnectionStore.getState().connect(T2, 'tok-l', { silent: true });
      expect(shows('L')).toBe(true);
    });

    it('a signed identity rotation keeps the existing cache and last conversation across a restart with no new data', async () => {
      const A2 = daemonIdentity(3);
      const first = await dial(T1, 'tok-a', ID_A.identityKey);
      authSigned(first, ID_A);
      await settle();
      await receiveCache('A');
      await persistLastConversationId('conv-A');
      useConnectionStore.getState().disconnect();
      await settle();

      useConnectionStore.getState().connect(T1, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
      const socket = await openLatest();
      authSigned(socket, A2, { newIdentityKey: A2.identityKey, rotationCert: signIdentityRotation(A2.identityKey, ID_A.secretKey) });
      await settle(); // a fresh auth clears memory; the daemon's data would follow

      await nextStart(); // the daemon sent nothing after rotating
      const saved = useConnectionLifecycleStore.getState().savedConnection;
      expect(saved?.pinnedIdentityKey).toBe(A2.identityKey);
      expect(shows('A')).toBe(true);
      expect(await loadLastConversationId(namespaceOfSavedRecord(saved))).toBe('conv-A');
    });

    it('after a signed rotation, a QR re-scan of the rotated identity at a new URL keeps the record\'s cache', async () => {
      const A2 = daemonIdentity(3);
      await sessionWithA(T1);
      useConnectionStore.getState().connect(T1, 'tok-a', { silent: true });
      const rotating = await openLatest();
      authSigned(rotating, A2, { newIdentityKey: A2.identityKey, rotationCert: signIdentityRotation(A2.identityKey, ID_A.secretKey) });
      await settle();
      await nextStart();
      expect(shows('A')).toBe(true);

      setPendingPairingIdentityKey(A2.identityKey);
      useConnectionStore.getState().connect(T2, 'tok-a3', { silent: true });
      expect(shows('A')).toBe(true); // vouched by the pinned identity
      const socket = await openLatest();
      authSigned(socket, A2); // sends nothing
      await settle();

      await nextStart(); // saved: the T2 record
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(T2);
      expect(shows('A')).toBe(true);
    });

    it('a delayed retention pass never evicts the daemon that came back while it was pending', async () => {
      await sessionWith('B', B, ID_B);
      await sessionWith('C', 'wss://c.example.test', daemonIdentity(12));
      await sessionWith('D', 'wss://d.example.test', daemonIdentity(13));
      const release = gateRead('multiGet'); // the next pass reads its ranking now, resolves later
      try {
        const socketA = await dial(A, 'tok-a', ID_A.identityKey);
        authSigned(socketA, ID_A); // A's pass ranks B oldest, then waits
        await settle();
        useConnectionStore.getState().disconnect();
        await settle();
        const socketB = await dial(B, 'tok-b2', ID_B.identityKey); // B comes back meanwhile
        authSigned(socketB, ID_B);
        await settle();
        await receiveCache('B2');
      } finally {
        release();
      }
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      await nextStart(); // saved: B
      expect(useConnectionStore.getState().terminalBuffer).toBe('B2 terminal');
      expect(shows('B2')).toBe(true);
    });

    it('a pending Forget never deletes what a re-pairing of the same daemon writes', async () => {
      await sessionWithA(A);
      const release = gateRead('getAllKeys');
      let forgetting: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle(); // credentials cleared; the namespace deletion has read its key list and waits
        expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
        const socket = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A: the same namespace
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2');
      } finally {
        release();
      }
      await forgetting;
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      await nextStart(); // saved: A, re-paired
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
      expect(shows('A2')).toBe(true);
      expect(shows('A')).toBe(false);
    });

    it('forgetting A keeps another daemon\'s pending writes', async () => {
      const socketB = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socketB, ID_B);
      await settle();
      streamCache('B'); // B's writes are still in their debounce window
      await settle();
      useConnectionStore.getState().disconnect();
      await settle();
      const socketA = await dial(A, 'tok-a', ID_A.identityKey); // A sends nothing; saved: A
      authSigned(socketA, ID_A);
      await settle();

      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      // B's debounced writes landed: transcript, session list and terminal buffer.
      expect(await diskHoldsText('secret from B')).toBe(true);
      expect(await diskHoldsText('"s-B"')).toBe(true);
      expect(await diskHoldsText('B terminal')).toBe(true);
    });

    it.each([
      ['active session', () => persistActiveSession('s-late')],
      ['last conversation', () => persistLastConversationId('s-late')],
    ])('an in-flight %s write never recreates a just-deleted namespace', async (_name, write) => {
      await sessionWithA(A);
      const ns = namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection)!;
      const socket = await dial(A, 'tok-a', ID_A.identityKey);
      authSigned(socket, ID_A);
      await settle();

      const writing = write(); // in flight
      const forgetting = forgetCacheNamespace(ns);
      await writing;
      await forgetting;
      await settle();

      expect(Object.keys(backing).filter((k) => k.startsWith(`chroxy_persist_ns_${ns}_`))).toEqual([]);
      expect(Object.values(backing)).not.toContain('s-late');
    });
  });
  describe('legacy namespaces are per record; vouching, debouncing and Forget', () => {
    it('a different legacy daemon at a URL the record no longer claims never inherits its namespace', async () => {
      const socket = await dial(T1, 'tok-l');
      authPlain(socket);
      await settle();
      await receiveCache('L');
      expect(applyRotatedTunnelUrl(T2)).toBe(true); // the record now claims only T2
      await receiveCache('L2');
      useConnectionStore.getState().disconnect();
      await settle();

      useConnectionStore.getState().connect(T1, 'tok-n', { silent: true }); // another legacy daemon at T1
      const other = await openLatest();
      authPlain(other); // it sends nothing
      await settle();

      await nextStart(); // saved: the T1 record
      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(T1);
      expect(shows('L2')).toBe(false);
      expect(shows('L')).toBe(false);
    });

    it('an unpinned record does not vouch for a QR pairing dial at its URL', async () => {
      const socket = await dial(A, 'tok-l'); // legacy daemon, unpinned record
      authPlain(socket);
      await settle();
      await receiveCache('L');
      useConnectionStore.getState().disconnect();
      await settle();

      setPendingPairingIdentityKey(ID_B.identityKey);
      useConnectionStore.getState().connect(A, 'tok-m', { silent: true });

      expect(shows('L')).toBe(false);
    });

    it('a delayed namespace migration never replaces a namespace saved meanwhile', async () => {
      await saveConnection(A, 'tok-l'); // a released build's unpinned record, no namespace
      await freshProcess();
      const release = gateRead('getItem', 'chroxy_persist_rejected_credential'); // the load waits after reading the record
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        // Meanwhile the legacy token + identity link pins the same endpoint and token.
        const socket = await dial(A, 'tok-l', ID_A.identityKey);
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A');
      } finally {
        release();
      }
      await loading;
      await settle();

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_A.identityKey);
      expect(useConnectionStore.getState().terminalBuffer).toBe('A terminal');
      expect(shows('A')).toBe(true);
    });

    it('another daemon\'s saves in the debounce window never replace a daemon\'s pending session list and terminal saves', async () => {
      const socketA = await dial(A, 'tok-a', ID_A.identityKey);
      authSigned(socketA, ID_A);
      await settle();
      streamCache('A'); // pending: A's session list and terminal buffer
      await settle();
      useConnectionStore.getState().disconnect();
      await settle();
      const socketB = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socketB, ID_B);
      await settle();
      streamCache('B'); // B schedules its own within A's window
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      expect(await diskHoldsText('A terminal')).toBe(true);
      expect(await diskHoldsText('"s-A"')).toBe(true);
      expect(await diskHoldsText('B terminal')).toBe(true);
      expect(await diskHoldsText('"s-B"')).toBe(true);
    });

    it('a session switch made while a reconnect is unverified is persisted once it is verified', async () => {
      const first = await dial(A, 'tok-a', ID_A.identityKey);
      authSigned(first, ID_A);
      await settle();
      await receiveCache('A');

      useConnectionStore.getState().connect(A, 'tok-a', { silent: true }); // redial (network change)
      useConnectionStore.setState({
        sessions: [
          { sessionId: 's-A', name: 'A session', cwd: '/A' } as any,
          { sessionId: 's-A2', name: 'A second', cwd: '/A2', conversationId: 'conv-A2' } as any,
        ],
        activeSessionId: 's-A2', // the user switches while writes are held
      });
      const socket = await openLatest();
      authSigned(socket, ID_A); // a reconnect: memory stays
      await settle();
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      await nextStart();
      expect(useConnectionStore.getState().activeSessionId).toBe('s-A2');
      expect(await loadLastConversationId(namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection))).toBe('conv-A2');
    });

    it('a Forget interrupted before its storage wipe finishes at the next start, cache included', async () => {
      await sessionWithA(A);
      await markRejectedCredential('tok-A', 'forget'); // written first by clearSavedConnection; the app died here
      await freshProcess();

      await useConnectionStore.getState().loadSavedConnection();
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await diskHolds('A')).toBe(false);
    });
  });
  describe('credential ownership, a superseded load, and Forget recovery', () => {
    /** The pending-Forget journal (SecureStore): namespace ids, and fingerprints while a wipe is unconfirmed. */
    const JOURNAL_KEY = 'chroxy_pending_forget';
    const journal = (): Promise<string | null> => SecureStore.getItemAsync(JOURNAL_KEY);

    /** Model a process restart that also loses in-flight storage operations. */
    async function crashRestart(): Promise<void> {
      await freshProcess();
      _resetPersistenceForTesting();
      _resetRejectedCredentialForTests();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
    }

    /** Whether a session-messages key of `label`'s session is on disk (any namespace). */
    function holdsMessagesOf(label: string): boolean {
      return Object.keys(backing).some((k) => k.endsWith(`_messages_s-${label}`));
    }

    /** Only the first call of `method` (for `onlyKey`, if given) waits until released. */
    function gateFirst(method: 'getItem' | 'getAllKeys', onlyKey?: string): () => void {
      const mock = AsyncStorage[method] as unknown as jest.Mock;
      const real = mock.getMockImplementation()!;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let gated = false;
      mock.mockImplementation(async (...args: unknown[]) => {
        const value = (real as (...a: unknown[]) => unknown)(...args);
        if (!gated && (onlyKey === undefined || args[0] === onlyKey)) {
          gated = true;
          await gate;
        }
        return value;
      });
      return () => { release(); mock.mockImplementation(real); };
    }

    /** Only the first SecureStore read of `key` waits until released (it sees the value as of the call). */
    function gateFirstSecureRead(key: string): () => void {
      const realGet = SecureStore.getItemAsync;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let gated = false;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (k: string) => {
        const value = realGet(k);
        if (!gated && k === key) {
          gated = true;
          await gate;
        }
        return value;
      });
      return () => { release(); spy.mockRestore(); };
    }

    /** SecureStore deletes go through `impl` (given the real delete) until restored. */
    function interceptSecureDelete(impl: (key: string, realDelete: (key: string) => Promise<void>) => Promise<void>): () => void {
      const realDelete = SecureStore.deleteItemAsync;
      const spy = jest.spyOn(SecureStore, 'deleteItemAsync').mockImplementation((key: string) => impl(key, realDelete));
      return () => spy.mockRestore();
    }

    it('an unpinned record dialed at its URL with another token neither vouches nor lends its namespace', async () => {
      const socketA = await dial(A, 'tok-a'); // legacy daemon, unpinned record with tok-a
      authPlain(socketA);
      await settle();
      await receiveCache('A');
      const nsA = namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection);
      useConnectionStore.getState().disconnect();
      await settle();

      useConnectionStore.getState().connect(A, 'tok-b', { silent: true }); // manual entry: same URL, other token
      expect(shows('A')).toBe(false);
      const socketB = await openLatest();
      authPlain(socketB); // B sends nothing
      await settle();
      expect(useConnectionLifecycleStore.getState().savedConnection?.cacheNamespace).not.toBe(nsA);

      await nextStart();
      const saved = useConnectionLifecycleStore.getState().savedConnection;
      expect(saved?.token).toBe('tok-b');
      expect(saved?.cacheNamespace).not.toBe(nsA);
      expect(shows('A')).toBe(false);
    });

    it('a server-driven token rotation keeps the record and its cache', async () => {
      const socket = await dial(A, 'tok-a');
      authPlain(socket);
      await settle();
      await receiveCache('A');
      const nsA = namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection);
      frame(socket, { type: 'token_rotated', token: 'tok-a2' });
      await settle();
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-a2');
      expect(useConnectionLifecycleStore.getState().savedConnection?.cacheNamespace).toBe(nsA);

      await nextStart();
      expect(shows('A')).toBe(true);
      useConnectionStore.getState().connect(A, 'tok-a2', { silent: true });
      expect(shows('A')).toBe(true);
    });

    it('a load superseded by a pairing meanwhile keeps the live record, and the next dial is vouched for its namespace', async () => {
      await saveConnection(A, 'tok-l'); // a released build's unpinned record, no namespace
      await freshProcess();
      const release = gateRead('getItem', 'chroxy_persist_rejected_credential'); // the load waits after reading the record
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        const socket = await dial(A, 'tok-l', ID_A.identityKey); // QR pairing: same URL and token
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A');
      } finally {
        release();
      }
      await loading;
      await settle();

      const live = useConnectionLifecycleStore.getState().savedConnection;
      expect(live?.pinnedIdentityKey).toBe(ID_A.identityKey);
      expect(live?.cacheNamespace).toBe(namespaceForIdentity(ID_A.identityKey));
      useConnectionStore.getState().disconnect();
      await settle();
      useConnectionStore.getState().connect(A, 'tok-l', { silent: true }); // reconnect, no QR
      expect(shows('A')).toBe(true);
    });

    it('a Forget killed after its credential wipe finishes the cache deletion at the next start', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const real = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementation(() => new Promise(() => {})); // the app dies during the namespace deletion
      try {
        void useConnectionStore.getState().clearSavedConnection();
        await settle();
      } finally {
        multiRemove.mockImplementation(real);
      }
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull(); // the credential is gone
      expect(await diskHolds('A')).toBe(true); // its cache is not

      await crashRestart();

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a Forget whose cache removal was refused: a re-pairing of the same daemon finishes the deletion first, then keeps what it writes', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const real = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementationOnce(() => Promise.reject(new Error('storage busy')));
      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      multiRemove.mockImplementation(real);
      expect(await journal()).not.toBeNull(); // kept: the deletion is still due
      expect(holdsMessagesOf('A')).toBe(true);

      const socket = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A: the same namespace
      authSigned(socket, ID_A);
      await settle();
      expect(holdsMessagesOf('A')).toBe(false); // gone before the re-pairing wrote anything
      expect(await journal()).toBeNull();
      await receiveCache('A2');

      await nextStart();
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
      expect(holdsMessagesOf('A2')).toBe(true);
      expect(holdsMessagesOf('A')).toBe(false);
      expect(shows('A')).toBe(false);
    });

    it('a Forget whose cache removal was refused: data a re-pairing wrote after it stays when another server is saved', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const real = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementationOnce(() => Promise.reject(new Error('storage busy')));
      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      multiRemove.mockImplementation(real);

      const socket = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A after the Forget started
      authSigned(socket, ID_A);
      await settle();
      await receiveCache('A2');
      useConnectionStore.getState().disconnect();
      await settle();
      await sessionWith('B', B, ID_B); // saved: B

      await nextStart();
      expect(await diskHoldsText('A2 terminal')).toBe(true);
      expect(await journal()).toBeNull();
    });

    it('a load that read a record a pairing and a Forget replaced meanwhile installs nothing and dials nothing', async () => {
      await sessionWithA(A); // saved: A, pinned, with its cache
      await freshProcess();
      const release = gateFirstSecureRead('chroxy_last_lan_meta'); // the load waits while reading A
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
        const socket = await dial(A, 'tok-a2', ID_A.identityKey); // the user pairs A ...
        authSigned(socket, ID_A);
        await settle();
        useConnectionStore.getState().disconnect();
        await settle();
        // ... and Forgets it (queued behind the load's record read, which is one step).
        const forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle();
        release();
        await forgetting;
        await settle();
        expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      } finally {
        release();
      }
      await loading;
      await settle();
      const dialed = instances.length;

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(shows('A')).toBe(false);
      await jest.advanceTimersByTimeAsync(10_000);
      await settle();
      expect(instances.length).toBe(dialed);
    });

    it('a Forget whose credential wipe failed partway is finished at the next start, cache included', async () => {
      await sessionWithA(A);
      const restore = interceptSecureDelete((key, realDelete) => (key === 'chroxy_last_url'
        ? Promise.reject(new Error('keychain busy')) : realDelete(key)));
      try {
        await expect(useConnectionStore.getState().clearSavedConnection()).rejects.toThrow('keychain busy');
      } finally {
        restore();
      }
      await settle();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull(); // the token went first
      expect(await journal()).not.toBeNull();

      await crashRestart();

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a different daemon paired during a Forget\'s credential wipe: the forgotten cache is still deleted', async () => {
      await sessionWithA(A);
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_token') await wipeGate;
        return realDelete(key);
      });
      let forgetting: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle(); // the wipe waits
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // B is paired meanwhile
        authSigned(socket, ID_B);
        await settle();
        expect(namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection)).toBe(namespaceForIdentity(ID_B.identityKey));
      } finally {
        releaseWipe();
        restore();
      }
      await forgetting;
      await settle();

      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-b');
    });

    it('a retention pass queued behind slow storage before a Forget cannot keep the forgotten cache', async () => {
      await sessionWithA(A);
      const releaseKeys = gateFirst('getAllKeys'); // a reconnect's retention pass holds the queue
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const realRemove = multiRemove.getMockImplementation()!;
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      let restoreDelete: () => void = () => {};
      let forgetting: Promise<void> = Promise.resolve();
      try {
        const s1 = await dial(A, 'tok-A');
        authSigned(s1, ID_A);
        await settle();
        useConnectionStore.getState().disconnect();
        await settle();
        const s2 = await dial(A, 'tok-A'); // this reconnect's pass waits behind the first
        authSigned(s2, ID_A);
        await settle();
        useConnectionStore.getState().disconnect();
        await settle();
        await jest.advanceTimersByTimeAsync(1000);
        restoreDelete = interceptSecureDelete(async (key, realDelete) => {
          if (key === 'chroxy_last_token') await wipeGate;
          return realDelete(key);
        });
        multiRemove.mockImplementationOnce(() => Promise.reject(new Error('storage busy')));
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle(); // the Forget has started; its credential wipe waits
        releaseKeys(); // the queued passes run now, after the Forget started
        await settle();
      } finally {
        releaseKeys();
        releaseWipe();
        restoreDelete();
      }
      await forgetting;
      await settle();
      multiRemove.mockImplementation(realRemove);
      expect(await diskHolds('A')).toBe(true); // the removal was refused

      await crashRestart();

      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a load while a Forget is in flight does not consume its pending deletion', async () => {
      await sessionWithA(A);
      let failWipe: () => void = () => {};
      const wipeOutcome = new Promise<void>((_, reject) => { failWipe = () => reject(new Error('the app died')); });
      const restore = interceptSecureDelete(() => wipeOutcome); // the wipe does not land
      let forgetting: Promise<void> = Promise.resolve();
      let loading: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection().catch(() => {});
        await settle();
        expect(await journal()).not.toBeNull();
        loading = useConnectionStore.getState().loadSavedConnection(); // e.g. the connect screen mounts
        await settle();
        expect(await journal()).not.toBeNull();
      } finally {
        failWipe(); // the process is gone: nothing of the wipe landed
        restore();
      }
      await forgetting;
      await loading;

      await crashRestart(); // the record is still saved: the whole Forget is finished

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a Forget whose journal entry cannot be written changes nothing and says so', async () => {
      await sessionWithA(A);
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === JOURNAL_KEY
        ? Promise.reject(new Error('keychain full')) : realSet(key, value)));
      try {
        await expect(useConnectionStore.getState().clearSavedConnection()).rejects.toThrow("Couldn't forget this server; try again");
      } finally {
        spy.mockRestore();
      }
      await settle();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(await diskHolds('A')).toBe(true);
      expect(await journal()).toBeNull();
    });

    it('a re-pairing with the forgotten credential is never itself forgotten at the next start', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const realRemove = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementation(() => Promise.reject(new Error('storage busy')));
      try {
        await useConnectionStore.getState().clearSavedConnection(); // the cache removal is refused
        await settle();
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A, same credential; refused again
        authSigned(socket, ID_A);
        await settle();
        expect(await journal()).not.toBeNull();
      } finally {
        multiRemove.mockImplementation(realRemove);
      }

      await nextStart();

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(await journal()).toBeNull();
    });

    /** A Forget whose credential wipe failed (its journal entry stays armed), then a restart without a load yet. */
    async function forgetWhoseWipeFailedThenRestart(): Promise<void> {
      const restore = interceptSecureDelete(() => Promise.reject(new Error('keychain busy')));
      try {
        await expect(useConnectionStore.getState().clearSavedConnection()).rejects.toThrow('keychain busy');
      } finally {
        restore();
      }
      await freshProcess();
      _resetPersistenceForTesting();
      _resetRejectedCredentialForTests();
    }

    it('a save cut off between the token and the metadata never lends the old record\'s namespace or pin', async () => {
      await sessionWithA(A);
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_lan_meta'
        ? death : realSet(key, value)));
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // B's save stops after its token
        authSigned(socket, ID_B);
        await settle();
        expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-b');
      } finally {
        dies();
        spy.mockRestore();
      }

      await crashRestart();

      const saved = useConnectionLifecycleStore.getState().savedConnection;
      expect(saved?.token).toBe('tok-b');
      expect(saved?.pinnedIdentityKey).toBeUndefined();
      expect(namespaceOfSavedRecord(saved)).not.toBe(namespaceForIdentity(ID_A.identityKey));
      expect(shows('A')).toBe(false);
      await useConnectionStore.getState().clearSavedConnection();
      await settle();
      expect(await diskHolds('A')).toBe(true); // A's namespace is not this record's to delete
    });

    it('a record saved before credential binding is bound once when whole, and lends nothing otherwise', async () => {
      const META = 'chroxy_last_lan_meta';
      const nsA = namespaceForIdentity(ID_A.identityKey);
      // A released build's whole record: its blob names the record's url.
      await SecureStore.setItemAsync('chroxy_last_url', A);
      await SecureStore.setItemAsync('chroxy_last_token', 'tok-A');
      await SecureStore.setItemAsync(META, JSON.stringify({ tunnelUrl: A, pinnedIdentityKey: ID_A.identityKey }));
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_A.identityKey);
      expect(namespaceOfSavedRecord(useConnectionLifecycleStore.getState().savedConnection)).toBe(nsA);
      expect(JSON.parse((await SecureStore.getItemAsync(META))!).recordFp).toBe(tokenFingerprint(`${A}\ntok-A`));

      // Not provably whole: B's url and token beside a blob that names A.
      await freshProcess();
      await SecureStore.setItemAsync('chroxy_last_url', B);
      await SecureStore.setItemAsync('chroxy_last_token', 'tok-b');
      await SecureStore.setItemAsync(META, JSON.stringify({ tunnelUrl: A, pinnedIdentityKey: ID_A.identityKey, cacheNamespace: nsA }));
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      const saved = useConnectionLifecycleStore.getState().savedConnection;
      expect(saved?.token).toBe('tok-b');
      expect(saved?.pinnedIdentityKey).toBeUndefined();
      expect(namespaceOfSavedRecord(saved)).not.toBe(nsA);
      expect(JSON.parse((await SecureStore.getItemAsync(META))!).recordFp).toBe(tokenFingerprint(`${B}\ntok-b`));
    });

    it('a re-pairing with the same credential while startup recovery is pending keeps its credential and live record', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart();
      const releaseJournal = gateFirstSecureRead(JOURNAL_KEY);
      const releaseLegacyJournal = gateFirst('getItem', 'chroxy_persist_pending_forget');
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection(); // recovery waits on its journal read
        await settle();
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // the user re-pairs A meanwhile
        authSigned(socket, ID_A);
        await settle();
      } finally {
        releaseJournal();
        releaseLegacyJournal();
      }
      await loading;
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_A.identityKey);
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      await receiveCache('A2');

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
      expect(holdsMessagesOf('A')).toBe(false);
    });

    it('a re-pairing with the same credential while startup recovery is pending keeps its credential even if the app dies before its own save', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart();
      const releaseJournal = gateFirstSecureRead(JOURNAL_KEY);
      const releaseLegacyJournal = gateFirst('getItem', 'chroxy_persist_pending_forget');
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_url'
        ? death : realSet(key, value))); // the re-pairing's own save never lands
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection(); // recovery waits on its journal read
        await settle();
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // the user re-pairs A meanwhile
        authSigned(socket, ID_A);
        await settle();
        releaseJournal();
        releaseLegacyJournal();
        await settle();
      } finally {
        releaseJournal();
        releaseLegacyJournal();
        dies();
        spy.mockRestore();
      }
      await loading;

      await crashRestart();

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache went all the same
    });

    it('a re-pairing with the same credential during a Forget\'s wipe keeps its record, its write namespace and its saves', async () => {
      await sessionWithA(A);
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_lan_meta') await wipeGate;
        return realDelete(key);
      });
      let forgetting: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle(); // the wipe's last delete waits
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A, same credential
        authSigned(socket, ID_A);
        await settle();
      } finally {
        releaseWipe();
        restore();
      }
      await forgetting;
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(getPersistNamespace()).toBe(namespaceForIdentity(ID_A.identityKey));
      await receiveCache('A2');
      expect(await diskHoldsText('A2 terminal')).toBe(true);

      await nextStart();
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
      expect(holdsMessagesOf('A')).toBe(false);
    });

    it('a remount during startup recovery waits for it: the forgotten credential is never installed', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart();
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_token') await wipeGate; // recovery's credential wipe is slow
        return realDelete(key);
      });
      let first: Promise<void> = Promise.resolve();
      let second: Promise<void> = Promise.resolve();
      try {
        first = useConnectionStore.getState().loadSavedConnection();
        await settle();
        second = useConnectionStore.getState().loadSavedConnection(); // the connect screen remounts
        await settle();
        expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      } finally {
        releaseWipe();
        restore();
      }
      await first;
      await second;
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull(); // nothing for the screen to dial
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(await diskHolds('A')).toBe(false);
    });

    it('a re-pairing that cannot finish a pending deletion persists nothing until it is finished', async () => {
      await sessionWithA(A);
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const realRemove = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementation(() => Promise.reject(new Error('storage busy')));
      try {
        await useConnectionStore.getState().clearSavedConnection(); // the removal is refused
        await settle();
        const socket = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A: its entry's removal is refused too
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2');
        expect(await diskHoldsText('A2 terminal')).toBe(false);
        expect(holdsMessagesOf('A2')).toBe(false);
        expect(await journal()).not.toBeNull(); // kept for the next entry or start
      } finally {
        multiRemove.mockImplementation(realRemove);
      }

      await crashRestart(); // storage works again

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-a2');
      expect(holdsMessagesOf('A')).toBe(false);
      expect(holdsMessagesOf('A2')).toBe(false);
      expect(await diskHoldsText('A2 terminal')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('Forget clears the forgotten daemon\'s cached state from memory', async () => {
      await sessionWithA(A);
      expect(shows('A')).toBe(true);

      await useConnectionStore.getState().clearSavedConnection();
      await settle();

      const hasCachedMessages = Object.values(useConnectionStore.getState().sessionStates).some((ss) => (ss?.messages?.length ?? 0) > 0);
      expect(hasCachedMessages).toBe(false);
      useConnectionStore.getState().viewCachedSession();
      expect(useConnectionStore.getState().viewingCachedSession).toBe(false);
      expect(shows('A')).toBe(false);
    });

    /** A server frame sealed with the live connection's key (plaintext is refused once encryption is up). */
    function sealedFrame(socket: FakeSocket, message: Record<string, unknown>): void {
      const state = getEncryptionState()!;
      frame(socket, encrypt(JSON.stringify(message), state.sharedKey, state.recvNonce, DIRECTION_SERVER) as unknown as Record<string, unknown>);
    }

    /** What the app sent on `socket`, opened with the live connection's key. */
    function sentOn(socket: FakeSocket): Array<Record<string, unknown>> {
      const state = getEncryptionState();
      return (socket.send as jest.Mock).mock.calls.map(([data]: [string]) => {
        const envelope = JSON.parse(data);
        return envelope.type === 'encrypted' && state ? decrypt(envelope, state.sharedKey, envelope.n, DIRECTION_CLIENT) : envelope;
      });
    }

    /** Only the `nth` SecureStore read of `key` (counted from now) waits until released. */
    function gateNthSecureRead(key: string, nth: number): { release: () => void; hit: () => boolean } {
      const realGet = SecureStore.getItemAsync;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let seen = 0;
      let hit = false;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (k: string) => {
        const value = realGet(k);
        if (k === key && ++seen === nth) {
          hit = true;
          await gate;
        }
        return value;
      });
      return { release: () => { release(); spy.mockRestore(); }, hit: () => hit };
    }

    it('a save cut off between the url and the token never lends the old record\'s namespace or pin under the new url', async () => {
      await sessionWithA(A);
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_token'
        ? death : realSet(key, value)));
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // B's save stops after its url
        authSigned(socket, ID_B);
        await settle();
        expect(await SecureStore.getItemAsync('chroxy_last_url')).toBe(B);
        expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      } finally {
        dies();
        spy.mockRestore();
      }

      await crashRestart();

      const saved = useConnectionLifecycleStore.getState().savedConnection;
      expect(saved?.url).toBe(B);
      expect(saved?.pinnedIdentityKey).toBeUndefined();
      expect(namespaceOfSavedRecord(saved)).not.toBe(namespaceForIdentity(ID_A.identityKey));
      expect(shows('A')).toBe(false);
    });

    it('a re-pairing with the same credential during startup recovery\'s token read keeps its credential', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart();
      // Recovery reads the token twice: matching the record, then inside its wipe.
      const wipeRead = gateNthSecureRead('chroxy_last_token', 2);
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_url'
        ? death : realSet(key, value))); // the re-pairing's own save never lands
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(wipeRead.hit()).toBe(true); // recovery is inside its wipe, past its ownership check
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // the user re-pairs A meanwhile
        authSigned(socket, ID_A);
        await settle();
        wipeRead.release();
        await settle();
      } finally {
        wipeRead.release();
        dies();
        spy.mockRestore();
      }
      await loading;

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
    });

    it('a Forget while connected, then a re-pairing during its wipe: none of the forgotten state is shown or saved again', async () => {
      const socket = await dial(A, 'tok-A', ID_A.identityKey);
      authSigned(socket, ID_A);
      await settle();
      await receiveCache('A'); // still connected
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_lan_meta') await wipeGate;
        return realDelete(key);
      });
      let forgetting: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle(); // the wipe's last delete waits
        expect(lastConnectedUrl).toBeNull(); // a re-pairing is a new connection, not a reconnect
        const again = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A
        authSigned(again, ID_A);
        await settle();
        expect(shows('A')).toBe(false);
      } finally {
        releaseWipe();
        restore();
      }
      await forgetting;
      await settle();
      // The daemon's next output lands in memory and is saved.
      useConnectionStore.setState({ terminalBuffer: `${useConnectionStore.getState().terminalBuffer}new output` });
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
      expect(holdsMessagesOf('A')).toBe(false);
    });

    it('a reconnect never resumes the forgotten daemon\'s last conversation while its deletion is pending', async () => {
      const socket = await dial(A, 'tok-A', ID_A.identityKey);
      authSigned(socket, ID_A);
      await settle();
      await persistLastConversationId('conv-forgotten');
      await settle();
      useConnectionStore.getState().disconnect();
      await settle();
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const realRemove = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementation(() => Promise.reject(new Error('storage busy')));
      try {
        await useConnectionStore.getState().clearSavedConnection(); // the removal is refused
        await settle();
      } finally {
        multiRemove.mockImplementation(realRemove);
      }
      expect(Object.values(backing)).toContain('conv-forgotten'); // left for the journal to retry

      const releaseJournal = gateFirstSecureRead(JOURNAL_KEY); // the re-pairing's entry step waits
      let reconnected: FakeSocket | null = null;
      try {
        const again = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A
        authSigned(again, ID_A);
        await settle();
        reconnected = await dial(A, 'tok-a2'); // the server restarts: a reconnect to the same url
        authSigned(reconnected, ID_A);
        await settle();
        sealedFrame(reconnected, { type: 'session_list', sessions: [] }); // nothing running after the restart
        await settle();
        releaseJournal();
        await settle();
      } finally {
        releaseJournal();
      }

      const resumed = sentOn(reconnected!).filter((m) => m.type === 'resume_conversation');
      expect(resumed).toEqual([]);
      expect(Object.values(backing).includes('conv-forgotten')).toBe(false);
    });

    it('the pending-Forget journal never drops an outstanding deletion', async () => {
      const ids = Array.from({ length: 12 }, (_, i) => (i + 1).toString(16).padStart(24, '0'));
      for (const ns of ids) await recordForgetNow(ns, null);
      expect((await readForgetJournalNow()).map((e) => e.ns)).toEqual(ids);
    });

    it('a rejected-credential Forget whose cache removal is refused keeps the deletion for the next start', async () => {
      await sessionWithA(A);
      await markRejectedCredential('tok-A', 'forget'); // killed before the wipe
      await freshProcess();
      _resetPersistenceForTesting();
      _resetRejectedCredentialForTests();
      const multiRemove = AsyncStorage.multiRemove as unknown as jest.Mock;
      const realRemove = multiRemove.getMockImplementation()!;
      multiRemove.mockImplementation(() => Promise.reject(new Error('storage busy')));
      try {
        await useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
        expect(await diskHolds('A')).toBe(true); // refused this time
      } finally {
        multiRemove.mockImplementation(realRemove);
      }

      await crashRestart(); // storage works again

      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a Forget during a remount\'s record read clears the record that load reads', async () => {
      await sessionWithA(A); // the live record is A's
      const releaseMeta = gateFirstSecureRead('chroxy_last_lan_meta');
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_token') await wipeGate;
        return realDelete(key);
      });
      let loading: Promise<void> = Promise.resolve();
      let forgetting: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection(); // the connect screen remounts
        await settle(); // its record read waits
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle();
        releaseMeta();
        await settle();
        releaseWipe();
        await settle();
      } finally {
        releaseMeta();
        releaseWipe();
        restore();
      }
      await loading;
      await forgetting;
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(await diskHolds('A')).toBe(false);
    });

    it('a Forget while the cold start\'s cache load is still reading never shows the forgotten cache', async () => {
      await sessionWithA(A);
      const nsA = namespaceForIdentity(ID_A.identityKey);
      await freshProcess();
      _resetPersistenceForTesting();
      _resetRejectedCredentialForTests();
      const release = gateRead('getItem', `chroxy_persist_ns_${nsA}_session_list`);
      let releaseWipe: () => void = () => {};
      const wipeGate = new Promise<void>((r) => { releaseWipe = r; });
      const restore = interceptSecureDelete(async (key, realDelete) => {
        if (key === 'chroxy_last_token') await wipeGate; // the Forget's own step is slow
        return realDelete(key);
      });
      let loading: Promise<void> = Promise.resolve();
      let forgetting: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle(); // installed; its cache read waits, nothing shown yet
        expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
        expect(shows('A')).toBe(false);
        forgetting = useConnectionStore.getState().clearSavedConnection();
        await settle();
        release(); // the cache read finishes before the Forget's step does
        await settle();
        expect(shows('A')).toBe(false);
      } finally {
        release();
        releaseWipe();
        restore();
      }
      await loading;
      await forgetting;
      await settle();

      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
    });

    /** A's cache and a 'forget' marker for A's credential, no journal entry: a rejected-credential Forget killed before its wipe; then a restart without a load yet. */
    async function markerOnlyForgetThenRestart(): Promise<void> {
      await sessionWithA(A);
      await markRejectedCredential('tok-A', 'forget');
      await freshProcess();
      _resetPersistenceForTesting();
      _resetRejectedCredentialForTests();
    }

    /** Load while the marker recovery's wipe waits on its token read; `during` runs meanwhile; the app's next record save dies. */
    async function duringMarkerWipe(during: () => Promise<void>): Promise<void> {
      // The marker recovery reads the token twice: matching the record, then inside its wipe.
      const wipeRead = gateNthSecureRead('chroxy_last_token', 2);
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_url'
        ? death : realSet(key, value)));
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(wipeRead.hit()).toBe(true);
        await during();
        wipeRead.release();
        await settle();
      } finally {
        wipeRead.release();
        dies();
        spy.mockRestore();
      }
      await loading;
    }

    it('a re-pairing with the same credential during the marker recovery\'s token read keeps its credential', async () => {
      await markerOnlyForgetThenRestart();
      await duringMarkerWipe(async () => {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // the user re-pairs A, same credential
        authSigned(socket, ID_A);
        await settle();
      });

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
    });

    it('a re-pairing with a new credential during the marker recovery\'s token read still has the forgotten cache deleted', async () => {
      await markerOnlyForgetThenRestart();
      await duringMarkerWipe(async () => {
        const socket = await dial(A, 'tok-a2', ID_A.identityKey); // the user re-pairs A, new credential
        authSigned(socket, ID_A);
        await settle();
      });
      expect(holdsMessagesOf('A')).toBe(false);

      await crashRestart();

      expect(holdsMessagesOf('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
      expect(shows('A')).toBe(false);
    });

    it('another server paired during recovery\'s token read whose save is lost: no claim on the forgotten credential, which is wiped at once', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart();
      const wipeRead = gateNthSecureRead('chroxy_last_token', 2); // recovery's wipe read
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_url'
        ? death : realSet(key, value))); // B's save never lands
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(wipeRead.hit()).toBe(true);
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // the user pairs B meanwhile
        authSigned(socket, ID_B);
        await settle();
        wipeRead.release();
        await settle();
      } finally {
        wipeRead.release();
        dies();
        spy.mockRestore();
      }
      await loading;
      // #9938 r15 — only the server accepting tok-A again claims it: B's pairing does not.
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('an unreadable journal at a namespace entry keeps that cache off until a later entry can read it', async () => {
      const socket = await dial(A, 'tok-A', ID_A.identityKey);
      authSigned(socket, ID_A);
      await settle();
      await persistLastConversationId('conv-a');
      await settle();
      useConnectionStore.getState().disconnect();
      await settle();
      const realGet = SecureStore.getItemAsync;
      let refusals = 1;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation((k: string) => (k === JOURNAL_KEY && refusals-- > 0
        ? Promise.reject(new Error('keychain locked')) : realGet(k)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const again = await dial(A, 'tok-A'); // its entry cannot read the journal
        authSigned(again, ID_A);
        await settle();
        expect(await loadLastConversationId()).toBeNull(); // a pending deletion cannot be ruled out
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Forget journal unreadable'));
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
      useConnectionStore.getState().disconnect();
      await settle();
      const later = await dial(A, 'tok-A'); // the journal reads again: nothing pending
      authSigned(later, ID_A);
      await settle();
      expect(await loadLastConversationId()).toBe('conv-a');
    });

    /** Cold start with only a 'forget' marker for tok-A; the settle step pauses at `gate`; A is re-paired with tok-A meanwhile. */
    async function rePairDuringMarkerSettle(gate: { release: () => void; hit: () => boolean }): Promise<void> {
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(gate.hit()).toBe(true);
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // auth_ok lifts the marker, then enters A's namespace
        authSigned(socket, ID_A);
        await settle();
        gate.release();
        await settle();
      } finally {
        gate.release();
      }
      await loading;
      await settle();
    }

    async function expectRePairingKept(): Promise<void> {
      const lifecycle = useConnectionLifecycleStore.getState();
      expect(lifecycle.rejectedCredentialToken).toBeNull();
      expect(lifecycle.apiToken).toBe('tok-A');
      expect(await loadRejectedCredential()).toBeNull();
      await crashRestart();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache went all the same
    }

    it('a re-pairing with the same credential during the marker recovery\'s record read is never re-marked or wiped', async () => {
      await markerOnlyForgetThenRestart();
      await rePairDuringMarkerSettle(gateNthSecureRead('chroxy_last_token', 1)); // the record's read, before any claim check
      await expectRePairingKept();
    });

    it('a re-pairing with the same credential while the marker recovery journals its deletion is never re-marked or wiped', async () => {
      await markerOnlyForgetThenRestart();
      // The journal's first read is startup recovery's; the second is the marker recovery's journaling.
      await rePairDuringMarkerSettle(gateNthSecureRead(JOURNAL_KEY, 2));
      await expectRePairingKept();
    });

    it('an entry this process made before startup recovery began is not a claim: the interrupted Forget is still finished', async () => {
      await sessionWithA(A); // enters A's namespace in this process
      const restore = interceptSecureDelete(() => Promise.reject(new Error('keychain busy')));
      try {
        await expect(useConnectionStore.getState().clearSavedConnection()).rejects.toThrow('keychain busy');
      } finally {
        restore();
      }
      expect(await journal()).not.toBeNull(); // armed: the credential wipe never landed

      await useConnectionStore.getState().loadSavedConnection(); // this process's first load runs recovery
      await settle();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(useConnectionLifecycleStore.getState().savedConnection).toBeNull();
      expect(await diskHolds('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    /**
     * A is saved; a Forget starts and its credential deletion waits; this process's
     * first load queues startup recovery behind it; A is re-paired with the same
     * credential meanwhile; then the deletion fails.
     */
    async function rePairWhileRecoveryQueuedBehindForget(saveDies: boolean, whileQueued: () => Promise<void> = async () => {}): Promise<void> {
      await sessionWithA(A);
      let failWipe: () => void = () => {};
      const wipeOutcome = new Promise<void>((_, reject) => { failWipe = () => reject(new Error('keychain busy')); });
      const restoreDelete = interceptSecureDelete(() => wipeOutcome);
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      death.catch(() => {}); // unused when the save is not made to die
      const realSet = SecureStore.setItemAsync;
      const spy = saveDies
        ? jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_url' ? death : realSet(key, value)))
        : null;
      let forgetting: Promise<void> = Promise.resolve();
      let loading: Promise<void> = Promise.resolve();
      try {
        forgetting = useConnectionStore.getState().clearSavedConnection().catch(() => {});
        await settle();
        expect(await journal()).not.toBeNull();
        loading = useConnectionStore.getState().loadSavedConnection(); // recovery queues behind the Forget
        await settle();
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A, same credential
        authSigned(socket, ID_A);
        await settle();
        await whileQueued();
      } finally {
        failWipe(); // the Forget's deletion fails
        restoreDelete();
        dies(); // and, when asked, the re-pairing's own save (queued after recovery) never lands
      }
      await forgetting;
      await loading;
      await settle();
      spy?.mockRestore();
    }

    it('a re-pairing made while startup recovery waits behind a failing Forget keeps its credential and live record', async () => {
      await rePairWhileRecoveryQueuedBehindForget(false);

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache went all the same
      expect(await journal()).toBeNull();
    });

    it('a re-pairing made while startup recovery waits behind a failing Forget keeps its credential even if its own save is lost', async () => {
      await rePairWhileRecoveryQueuedBehindForget(true);

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false);
    });

    it('a pairing before the first load claims an inherited Forget whose entry step could not finish it', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart(); // inherited: the journal entry is armed
      const realGet = SecureStore.getItemAsync;
      let refusals = 1;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation((k: string) => (k === JOURNAL_KEY && refusals-- > 0
        ? Promise.reject(new Error('keychain locked')) : realGet(k)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A before any load: its entry step cannot read the journal
        authSigned(socket, ID_A);
        await settle();
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
      expect(await journal()).not.toBeNull();

      await useConnectionStore.getState().loadSavedConnection(); // this process's first load runs recovery
      await settle();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false);
      expect(await journal()).toBeNull();
    });

    it('a re-pairing while the marker recovery waits in the queue keeps its credential even when lifting the marker failed', async () => {
      await markerOnlyForgetThenRestart();
      const releaseRecovery = gateFirstSecureRead(JOURNAL_KEY); // startup recovery holds the queue
      const removeItem = AsyncStorage.removeItem as unknown as jest.Mock;
      const realRemove = removeItem.getMockImplementation()!;
      let liftsFail = true; // the re-pairing's lifts cannot remove the marker; later removals work
      let refused = 0;
      removeItem.mockImplementation((key: string) => {
        if (key === 'chroxy_persist_rejected_credential' && liftsFail) {
          refused++;
          return Promise.reject(new Error('storage busy'));
        }
        return realRemove(key);
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A, same credential; the marker stays on disk
        authSigned(socket, ID_A);
        await settle();
        expect(refused).toBeGreaterThan(0); // the marker is still on disk
        liftsFail = false;
        releaseRecovery();
        await settle();
      } finally {
        releaseRecovery();
        removeItem.mockImplementation(realRemove);
        warn.mockRestore();
      }
      await loading;
      await settle();

      expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
      expect(useConnectionLifecycleStore.getState().apiToken).toBe('tok-A');
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      // Entered before the marker step was queued, its entry step already ran: the
      // namespace is the re-pairing's own now (nothing left journaled to delete it later).
      expect(await journal()).toBeNull();
      await crashRestart();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
    });


    /** Whether `label`'s session, as saved for a re-pairing, is on disk with its last conversation and touch stamp. */
    async function rePairingCacheOnDisk(label: string, conversationId: string): Promise<void> {
      const nsA = namespaceForIdentity(ID_A.identityKey);
      expect(await diskHoldsText(`${label} terminal`)).toBe(true);
      expect(holdsMessagesOf(label)).toBe(true);
      expect(backing[`chroxy_persist_ns_${nsA}_active_session_id`]).toBe(`s-${label}`);
      expect(backing[`chroxy_persist_ns_${nsA}_last_conversation_id`]).toBe(conversationId);
      expect(backing[`chroxy_persist_ns_${nsA}_touched`]).toBeDefined();
    }

    it('what a re-pairing writes while startup recovery waits behind a failing Forget survives recovery and a restart', async () => {
      await rePairWhileRecoveryQueuedBehindForget(false, async () => {
        await receiveCache('A2'); // the re-paired daemon streams; its writes wait for the queue
        void persistLastConversationId('conv-a2'); // waits for the queue too
        await settle();
      });

      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache went

      await crashRestart();

      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
      expect(await loadLastConversationId(namespaceForIdentity(ID_A.identityKey))).toBe('conv-a2');
    });

    it('a re-pairing before the first load that could not lift an inherited marker keeps its credential and its new cache', async () => {
      await markerOnlyForgetThenRestart();
      const removeItem = AsyncStorage.removeItem as unknown as jest.Mock;
      const realRemove = removeItem.getMockImplementation()!;
      let refused = 0;
      removeItem.mockImplementation((key: string) => {
        if (key === 'chroxy_persist_rejected_credential') {
          refused++;
          return Promise.reject(new Error('storage busy'));
        }
        return realRemove(key);
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A before any load, same credential
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2');
        await persistLastConversationId('conv-a2');
        await settle();
        expect(refused).toBeGreaterThan(0); // the marker is still on disk
      } finally {
        removeItem.mockImplementation(realRemove);
        warn.mockRestore();
      }
      await rePairingCacheOnDisk('A2', 'conv-a2');

      await useConnectionStore.getState().loadSavedConnection(); // the first load settles the marker
      await settle();

      const lifecycle = useConnectionLifecycleStore.getState();
      expect(lifecycle.rejectedCredentialToken).toBeNull();
      expect(lifecycle.apiToken).toBe('tok-A');
      expect(lifecycle.savedConnection?.token).toBe('tok-A');
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(await loadRejectedCredential()).toBeNull();

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(useConnectionStore.getState().terminalBuffer).toBe('A2 terminal');
    });

    it('once recovery deletes a namespace a pairing could not use, the pairing\'s writes land again', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart(); // inherited: the journal entry is armed
      const realGet = SecureStore.getItemAsync;
      let refusals = 1;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation((k: string) => (k === JOURNAL_KEY && refusals-- > 0
        ? Promise.reject(new Error('keychain locked')) : realGet(k)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // its entry step cannot read the journal: writes are off
        authSigned(socket, ID_A);
        await settle();
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }

      await useConnectionStore.getState().loadSavedConnection(); // recovery deletes the namespace
      await settle();
      expect(holdsMessagesOf('A')).toBe(false);
      await receiveCache('A2');

      expect(await diskHoldsText('A2 terminal')).toBe(true);
      expect(holdsMessagesOf('A2')).toBe(true);
    });


    it('a re-pairing while the marker recovery waits behind another lifecycle step leaves the deletion to its own entry step', async () => {
      await markerOnlyForgetThenRestart();
      const releaseRecovery = gateFirstSecureRead(JOURNAL_KEY); // startup recovery runs slowly
      let releaseAhead: () => void = () => {};
      const ahead = new Promise<void>((r) => { releaseAhead = r; });
      const removeItem = AsyncStorage.removeItem as unknown as jest.Mock;
      const realRemove = removeItem.getMockImplementation()!;
      let liftsFail = true; // the re-pairing's lifts cannot remove the marker
      removeItem.mockImplementation((key: string) => (key === 'chroxy_persist_rejected_credential' && liftsFail
        ? Promise.reject(new Error('storage busy')) : realRemove(key)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        void runLifecycleStep(() => ahead); // another step (a save, a retention pass) queued meanwhile
        releaseRecovery();
        await settle(); // the marker step is queued behind it
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A, same credential
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2'); // its writes wait for the queue
        liftsFail = false;
        releaseAhead();
        await settle();
      } finally {
        releaseRecovery();
        releaseAhead();
        removeItem.mockImplementation(realRemove);
        warn.mockRestore();
      }
      await loading;
      await settle();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(holdsMessagesOf('A')).toBe(false); // its entry step deleted the forgotten cache first
      expect(holdsMessagesOf('A2')).toBe(true); // then its writes landed
      expect(await diskHoldsText('A2 terminal')).toBe(true);
      expect(await journal()).toBeNull();
    });

    // #9938 r15 (A) — a load installing the blocked record it read is never a claim.
    it('a marker recovery that failed once succeeds at the next remount load', async () => {
      await markerOnlyForgetThenRestart();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const restore = interceptSecureDelete((key, real) => (key === 'chroxy_last_token' ? Promise.reject(new Error('keychain busy')) : real(key)));
      try { await useConnectionStore.getState().loadSavedConnection(); await settle(); } finally { restore(); }
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(await loadRejectedCredential()).not.toBeNull();
      await useConnectionStore.getState().loadSavedConnection(); await settle();
      const afterSecond = await SecureStore.getItemAsync('chroxy_last_token');
      await useConnectionStore.getState().loadSavedConnection(); await settle();
      const afterThird = await SecureStore.getItemAsync('chroxy_last_token');
      warn.mockRestore();
      expect({ afterSecond, afterThird }).toEqual({ afterSecond: null, afterThird: null });
    });

    // #9938 r15 (B) — an entry with another credential is no claim on the forgotten one.
    it('re-pair with a new credential before the first load, its save dies: the rejected credential still goes', async () => {
      await markerOnlyForgetThenRestart();
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_token' ? death : realSet(key, value)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try { const socket = await dial(A, 'tok-a2', ID_A.identityKey); authSigned(socket, ID_A); await settle(); dies(); await settle(); } finally { spy.mockRestore(); }
      const before = await SecureStore.getItemAsync('chroxy_last_token');
      await useConnectionStore.getState().loadSavedConnection(); await settle();
      const after = await SecureStore.getItemAsync('chroxy_last_token');
      const marker = await loadRejectedCredential();
      warn.mockRestore();
      expect({ before, after, marker }).toEqual({ before: 'tok-A', after: null, marker: null });
    });

    // #9938 r15 (B, journal) — the entry step of another credential leaves the forgotten one owed.
    it('an interrupted Forget, then a re-pairing with a new credential whose save dies: the forgotten credential still goes at the first load', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart(); // inherited: the journal entry is armed; no marker
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const spy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_token' ? death : realSet(key, value)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-a2', ID_A.identityKey); // re-pair A before the first load, new credential
        authSigned(socket, ID_A);
        await settle();
        dies();
        await settle();
      } finally {
        spy.mockRestore();
      }
      await receiveCache('A2'); // lands once its entry step deleted the forgotten cache
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');

      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      warn.mockRestore();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(holdsMessagesOf('A')).toBe(false);
      expect(holdsMessagesOf('A2')).toBe(true); // the namespace was settled at entry: kept
      expect(await journal()).toBeNull();
    });

    // #9938 r15 (C) — a failed delete after a same-credential re-pairing is not re-marked.
    it('a re-pairing with the same credential while the marker recovery\'s token delete hangs, then fails, keeps its credential, record and new cache', async () => {
      await markerOnlyForgetThenRestart();
      let failDelete: () => void = () => {};
      const outcome = new Promise<void>((_, reject) => { failDelete = () => reject(new Error('keychain busy')); });
      outcome.catch(() => {});
      let held = false;
      const restore = interceptSecureDelete((key, real) => {
        if (key === 'chroxy_last_token' && !held) {
          held = true;
          return outcome;
        }
        return real(key);
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let loading: Promise<void> = Promise.resolve();
      try {
        loading = useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(held).toBe(true); // the marker recovery's token delete is in flight
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // the user re-pairs A, same credential
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2'); // its writes wait for the queue
        void persistLastConversationId('conv-a2');
        await settle();
        failDelete(); // then the delete fails
        await settle();
      } finally {
        failDelete();
        restore();
      }
      await loading;
      await settle();
      expect(await loadRejectedCredential()).toBeNull();

      await useConnectionStore.getState().loadSavedConnection(); // the next load (a remount)
      await settle();
      warn.mockRestore();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().savedConnection?.token).toBe('tok-A');
      expect(useConnectionLifecycleStore.getState().rejectedCredentialToken).toBeNull();
      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache went

      await crashRestart();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      await rePairingCacheOnDisk('A2', 'conv-a2');
      expect(holdsMessagesOf('A')).toBe(false);
    });

    /**
     * #9938 r15 (D) — what the re-paired daemon streams as `label` after recovery
     * settled its namespace, then a restart. Returns whether it landed on disk
     * and whether the restart left it there.
     */
    async function streamAfterRecoveryThenRestart(label: string): Promise<{ landed: boolean; survived: boolean }> {
      await receiveCache(label);
      const landed = holdsMessagesOf(label);
      await crashRestart();
      return { landed, survived: holdsMessagesOf(label) };
    }

    /** The journal's removal (its last entry going: a SecureStore delete) fails until restored. */
    function journalRemovalFails(): () => void {
      return interceptSecureDelete((key, real) => (key === JOURNAL_KEY ? Promise.reject(new Error('keychain busy')) : real(key)));
    }

    it('(D) a hand-over whose journal removal fails: nothing landing afterwards is deleted at the next start', async () => {
      await markerOnlyForgetThenRestart();
      const removeItem = AsyncStorage.removeItem as unknown as jest.Mock;
      const realRemove = removeItem.getMockImplementation()!;
      removeItem.mockImplementation((key: string) => (key === 'chroxy_persist_rejected_credential'
        ? Promise.reject(new Error('storage busy')) : realRemove(key))); // the re-pairing cannot lift the marker
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // re-pair A before the first load, same credential
        authSigned(socket, ID_A);
        await settle();
        await receiveCache('A2'); // lands: no Forget is journaled yet
      } finally {
        removeItem.mockImplementation(realRemove);
      }
      expect(await diskHoldsText('A2 terminal')).toBe(true);
      const restore = journalRemovalFails();
      try {
        await useConnectionStore.getState().loadSavedConnection(); // hands the namespace over; the journal stays
        await settle();
      } finally {
        restore();
      }
      expect(await journal()).not.toBeNull();

      const { landed, survived } = await streamAfterRecoveryThenRestart('A3');
      warn.mockRestore();

      expect(!landed || survived).toBe(true); // whatever landed after the hand-over survives
      expect(holdsMessagesOf('A')).toBe(false); // the forgotten cache is gone
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A'); // the re-pairing's credential
      expect(await journal()).toBeNull();
    });

    it('(D) a deletion whose journal removal fails: nothing landing afterwards is deleted at the next start', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart(); // inherited: the journal entry is armed
      const realGet = SecureStore.getItemAsync;
      let refusals = 1;
      const spy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation((k: string) => (k === JOURNAL_KEY && refusals-- > 0
        ? Promise.reject(new Error('keychain locked')) : realGet(k)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const socket = await dial(A, 'tok-A', ID_A.identityKey); // its entry step cannot read the journal: writes are off
        authSigned(socket, ID_A);
        await settle();
      } finally {
        spy.mockRestore();
      }
      const restore = journalRemovalFails();
      try {
        await useConnectionStore.getState().loadSavedConnection(); // recovery deletes the namespace; the journal stays
        await settle();
      } finally {
        restore();
      }
      expect(holdsMessagesOf('A')).toBe(false);
      expect(await journal()).not.toBeNull();

      const { landed, survived } = await streamAfterRecoveryThenRestart('A3');
      warn.mockRestore();

      expect(!landed || survived).toBe(true); // whatever landed after the deletion survives
      expect(holdsMessagesOf('A')).toBe(false);
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A'); // the re-pairing's credential
      expect(await journal()).toBeNull();
    });

    it('(D) a deletion with the credential still owed keeps only the credential journaled: what lands afterwards survives the restart', async () => {
      await sessionWithA(A);
      await forgetWhoseWipeFailedThenRestart(); // inherited: the journal entry is armed
      const realGet = SecureStore.getItemAsync;
      let refusals = 1;
      const getSpy = jest.spyOn(SecureStore, 'getItemAsync').mockImplementation((k: string) => (k === JOURNAL_KEY && refusals-- > 0
        ? Promise.reject(new Error('keychain locked')) : realGet(k)));
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const setSpy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_token' ? death : realSet(key, value)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // Re-pair A with a new credential: its entry step cannot read the journal
        // (writes are off) and its record save dies, so tok-A stays saved.
        const socket = await dial(A, 'tok-a2', ID_A.identityKey);
        authSigned(socket, ID_A);
        await settle();
        dies();
        await settle();
      } finally {
        getSpy.mockRestore();
        setSpy.mockRestore();
      }
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      const restore = interceptSecureDelete((key, real) => (key === 'chroxy_last_token' ? Promise.reject(new Error('keychain busy')) : real(key)));
      try {
        await useConnectionStore.getState().loadSavedConnection(); // deletes the namespace; tok-A's wipe fails again
        await settle();
      } finally {
        restore();
      }
      expect(holdsMessagesOf('A')).toBe(false);
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');

      const { landed, survived } = await streamAfterRecoveryThenRestart('A3');
      warn.mockRestore();

      expect(landed).toBe(true); // the namespace works again once it is settled
      expect(survived).toBe(true); // and the restart only finishes the credential
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(await journal()).toBeNull();
    });

    it('(D) a marker recovery whose wipe keeps failing never deletes what the re-paired daemon wrote since, across restarts', async () => {
      await markerOnlyForgetThenRestart();
      let dies: () => void = () => {};
      const death = new Promise<void>((_, reject) => { dies = () => reject(new Error('the app died')); });
      const realSet = SecureStore.setItemAsync;
      const setSpy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key: string, value: string) => (key === 'chroxy_last_token' ? death : realSet(key, value)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // Re-pair A before the first load with a new credential whose record save dies.
        const socket = await dial(A, 'tok-a2', ID_A.identityKey);
        authSigned(socket, ID_A);
        await settle();
        dies();
        await settle();
      } finally {
        setSpy.mockRestore();
      }
      const restore = interceptSecureDelete((key, real) => (key === 'chroxy_last_token' ? Promise.reject(new Error('keychain busy')) : real(key)));
      try {
        await useConnectionStore.getState().loadSavedConnection(); // hands the namespace over; tok-A's wipe fails
        await settle();
        await receiveCache('A3');
        expect(holdsMessagesOf('A3')).toBe(true);
        await crashRestart(); // the next start: tok-A's wipe fails again
      } finally {
        restore();
      }
      warn.mockRestore();
      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBe('tok-A');
      expect(holdsMessagesOf('A3')).toBe(true); // the namespace was settled: only the credential is retried

      await useConnectionStore.getState().loadSavedConnection(); // the wipe works now
      await settle();

      expect(await SecureStore.getItemAsync('chroxy_last_token')).toBeNull();
      expect(holdsMessagesOf('A3')).toBe(true);
      expect(await journal()).toBeNull();
      expect(await loadRejectedCredential()).toBeNull();
    });
  });
});
