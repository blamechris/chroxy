jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn(async () => 'fixture-push-registration'), sendLocalNotification: jest.fn() }));
/**
 * #9938 — cached session state belonging to another daemon must never be shown
 * while connecting to a different server: after an explicit disconnect(), on a
 * cold start, and while the cache owner's record is still being read or is
 * unreadable.
 *
 * The owner of the cached state is recorded only through the production
 * connect → auth_ok → identity verification path; no test seeds it directly.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import nacl from 'tweetnacl';
import { decodeBase64, encodeBase64 } from 'tweetnacl-util';
import { signIdentityRotation } from '@chroxy/store-core';
import { createKeyPair } from '../../utils/crypto';
import { useConnectionStore, createEmptySessionState, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { saveConnection, applyRotatedTunnelUrl, setPendingPairingId, setPendingPairingIdentityKey, resetReconnectAttempt } from '../../store/message-handler';
import { persistSessionMessages, persistSessionList, persistTerminalBuffer, persistLastConversationId, loadSessionList, loadPersistedState, cancelPendingPersists } from '../../store/persistence';
import { getCachedStateOwner, getCachedStateOwnerIdentity, loadCachedStateOwner, _resetCachedStateOwnerForTesting } from '../../store/cached-state-owner';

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
const ID_C = daemonIdentity(4);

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

/** What the connected daemon streams; the persistence subscriber writes it to disk. */
async function receiveCache(label: string): Promise<void> {
  useConnectionStore.setState({
    sessions: [{ sessionId: `s-${label}`, name: `${label} session`, cwd: `/${label}` } as any],
    activeSessionId: `s-${label}`,
    sessionStates: { [`s-${label}`]: { ...createEmptySessionState(), messages: [{ id: `m-${label}`, type: 'response', content: `secret from ${label}`, timestamp: 1 } as any] } },
    terminalBuffer: `${label} terminal`,
  });
  await jest.advanceTimersByTimeAsync(2000);
  await settle();
}

function shows(label: string): boolean {
  const s = useConnectionStore.getState();
  return s.sessions.some((x) => x.sessionId === `s-${label}`)
    || !!s.sessionStates[`s-${label}`]
    || s.activeSessionId === `s-${label}`
    || s.terminalBuffer.includes(label);
}

async function diskHolds(label: string): Promise<boolean> {
  const keys = await AsyncStorage.getAllKeys();
  if (keys.includes(`chroxy_persist_messages_s-${label}`)) return true;
  if ((await AsyncStorage.getItem('chroxy_persist_active_session_id')) === `s-${label}`) return true;
  if ((await loadSessionList()).some((x) => x.sessionId === `s-${label}`)) return true;
  return ((await loadPersistedState()).terminalBuffer ?? '').includes(label);
}

/**
 * Model a process restart: module memory is gone, storage (Async + Secure) survives.
 * Emptying the in-memory store runs the persistence subscriber, which would not
 * happen in a real restart, so the storage snapshot is put back afterwards.
 */
async function freshProcess(): Promise<void> {
  await settle();
  const backing = (global as unknown as { __asyncStorageBackingStore: Record<string, string> }).__asyncStorageBackingStore;
  const snapshot = { ...backing };
  _resetCachedStateOwnerForTesting();
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {}, terminalBuffer: '', socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, wsUrl: null, apiToken: null, savedConnection: null, userDisconnected: false });
  await settle();
  cancelPendingPersists();
  for (const k of Object.keys(backing)) delete backing[k];
  Object.assign(backing, snapshot);
}

/** The owner record read sees storage as it is now, but resolves only when released. */
function gateOwnerRead(): () => void {
  const getItem = AsyncStorage.getItem as unknown as jest.Mock;
  const real = getItem.getMockImplementation()!;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  getItem.mockImplementation(async (k: string) => {
    const value = real(k);
    if (k === OWNER_KEY) await gate;
    return value;
  });
  return () => { release(); getItem.mockImplementation(real); };
}

/** Daemon A authenticates at `url` (verified identity), streams its cache, then the user disconnects. */
async function sessionWithA(url: string): Promise<void> {
  const socket = await dial(url, 'tok-a', ID_A.identityKey);
  authSigned(socket, ID_A);
  await settle();
  await receiveCache('A');
  useConnectionStore.getState().disconnect();
  await settle();
}

beforeEach(async () => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  setPendingPairingId(null);
  setPendingPairingIdentityKey(null);
  (SecureStore as unknown as { __reset: () => void }).__reset();
  await AsyncStorage.clear();
  _resetCachedStateOwnerForTesting();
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
const C = 'wss://daemon-c.example.test';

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
    const socket = await dial(tunnel, 'tok-a'); // legacy daemon: URL-only owner
    authPlain(socket);
    await settle();
    await receiveCache('A');
    useConnectionStore.getState().disconnect();
    useConnectionLifecycleStore.setState({ savedConnection: { url: tunnel, token: 'tok-a', tunnelUrl: tunnel, lanUrl: lan } as any });

    useConnectionStore.getState().connect(lan, 'tok-a', { silent: true });

    expect(shows('A')).toBe(true);
  });

  it('a legacy daemon without identity records a URL-only owner', async () => {
    const socket = await dial(A, 'tok-a');
    authPlain(socket);
    expect(getCachedStateOwner()).toBe(A);
    expect(getCachedStateOwnerIdentity()).toBeNull();
  });

  describe('identity recorded through the handshake', () => {
    const T1 = 'wss://t1.tunnel.example.test';
    const T2 = 'wss://t2.tunnel.example.test';

    it.each(['eager', 'discrete'])('records the verified identity (%s handshake)', async (path) => {
      const socket = await dial(T1, 'tok-a', ID_A.identityKey);
      if (path === 'eager') authSigned(socket, ID_A); else authSignedDiscrete(socket, ID_A);
      expect(getCachedStateOwner()).toBe(T1);
      expect(getCachedStateOwnerIdentity()).toBe(ID_A.identityKey);
    });

    it('A, disconnect, QR re-scan of A\'s rotated URL with the same identity: kept', async () => {
      await sessionWithA(T1);
      expect(shows('A')).toBe(true);

      setPendingPairingIdentityKey(ID_A.identityKey);
      useConnectionStore.getState().connect(T2, 'tok-a2', { silent: true });

      expect(shows('A')).toBe(true);
    });

    it('a different daemon at the same endpoint (QR re-pair): wiped before render', async () => {
      await sessionWithA(T1);

      setPendingPairingIdentityKey(ID_B.identityKey);
      useConnectionStore.getState().connect(T1, 'tok-b', { silent: true });

      expect(shows('A')).toBe(false);
      const socket = await openLatest();
      authSigned(socket, ID_B);
      await jest.advanceTimersByTimeAsync(2000);
      await settle();
      expect(getCachedStateOwnerIdentity()).toBe(ID_B.identityKey);
      expect(await diskHolds('A')).toBe(false);
    });

    it('verified identity differs from the cache owner\'s at the verification point: wiped', async () => {
      await sessionWithA(T1); // owner on disk: T1 / identity A
      await freshProcess();
      // The saved record vouches for the dial (pin B), so connect() keeps the cache;
      // the owner record, read just after, says A; B then proves its identity.
      useConnectionLifecycleStore.setState({ savedConnection: { url: T1, token: 'tok-b', pinnedIdentityKey: ID_B.identityKey } as any });
      useConnectionStore.getState().connect(T1, 'tok-b', { silent: true });
      await loadCachedStateOwner();
      const socket = await openLatest();

      authSigned(socket, ID_B);
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      expect(await diskHolds('A')).toBe(false);
      expect(getCachedStateOwnerIdentity()).toBe(ID_B.identityKey);
    });

    it('an identity rotation chained from the owner\'s identity keeps the cache', async () => {
      const A2 = daemonIdentity(3);
      await sessionWithA(T1);
      expect(useConnectionLifecycleStore.getState().savedConnection?.pinnedIdentityKey).toBe(ID_A.identityKey);

      useConnectionStore.getState().connect(T1, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
      const socket = await openLatest();
      authSigned(socket, A2, { newIdentityKey: A2.identityKey, rotationCert: signIdentityRotation(A2.identityKey, ID_A.secretKey) });
      await settle();

      expect(getCachedStateOwnerIdentity()).toBe(A2.identityKey);
      expect(await diskHolds('A')).toBe(true);
    });

    it('rotation, then cold start on the new URL keeps the cache', async () => {
      await sessionWithA(T1);
      expect(applyRotatedTunnelUrl(T2)).toBe(true);
      expect(getCachedStateOwner()).toBe(T2);
      await settle();

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      expect(shows('A')).toBe(true);
      useConnectionStore.getState().connect(T2, 'tok-a', { silent: true });
      expect(shows('A')).toBe(true);
    });
  });

  describe('owner record read on cold start', () => {
    it('a delayed owner read racing B\'s auth does not overwrite B', async () => {
      await sessionWithA(A); // owner on disk: A
      await freshProcess();
      const release = gateOwnerRead();
      const loading = loadCachedStateOwner(); // app init read, parked

      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      authSigned(socket, ID_B);
      await settle();
      release();
      await loading;
      await settle();

      expect(getCachedStateOwner()).toBe(B); // not A, from the stale read
      expect(getCachedStateOwnerIdentity()).toBe(ID_B.identityKey);

      // The consequence: B's cache is not taken for A's.
      await receiveCache('B');
      useConnectionStore.getState().disconnect();
      setPendingPairingIdentityKey(ID_A.identityKey);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('B')).toBe(false);
    });

    it('cold-start connect(B) before the owner loads wipes A\'s disk cache; nothing of A comes back next start', async () => {
      await sessionWithA(A);
      expect(await diskHolds('A')).toBe(true);

      await freshProcess();
      const release = gateOwnerRead();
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
      useConnectionStore.getState().disconnect();
      await settle();

      // Next start.
      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('A')).toBe(false);
      expect(useConnectionStore.getState().terminalBuffer).toBe('');
      expect(await diskHolds('A')).toBe(false);
    });

    it.each([
      ['saved record kept', false],
      ['server forgotten (no saved record)', true],
    ])('a corrupt owner record fails safe: connect(B) wipes (%s)', async (_name, forget) => {
      await sessionWithA(A);
      if (forget) await useConnectionStore.getState().clearSavedConnection(); // Forget keeps the cache
      await AsyncStorage.setItem(OWNER_KEY, '{not json');
      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      expect(shows('A')).toBe(true);

      useConnectionStore.getState().connect(B, 'tok-b', { silent: true });

      expect(shows('A')).toBe(false);
    });

    it('a corrupt owner record still keeps the cache for the saved server that vouches for it', async () => {
      await sessionWithA(A);
      await AsyncStorage.setItem(OWNER_KEY, '{"url":42}');
      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();

      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });

      expect(shows('A')).toBe(true);
    });

    it('cold start with A cached then connect(B) shows none of A while connecting; nothing of A comes back next start', async () => {
      await sessionWithA(A);
      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection(); // A is the saved server
      expect(shows('A')).toBe(true);

      const socket = await dial(B, 'tok-b', ID_B.identityKey); // a QR scan of B
      expect(shows('A')).toBe(false);
      authSigned(socket, ID_B); // B has no sessions
      await jest.advanceTimersByTimeAsync(2000);
      await settle();
      expect(shows('A')).toBe(false);
      useConnectionStore.getState().disconnect();

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
    });

    it('B verified before the owner read lands, with B saved: A\'s cache is never attributed to B', async () => {
      await sessionWithA(A); // owner on disk: A
      await freshProcess();
      // B is the saved record (paired since, without sending anything), so it vouches for the dial.
      useConnectionLifecycleStore.setState({ savedConnection: { url: B, token: 'tok-b', pinnedIdentityKey: ID_B.identityKey } as any });
      const release = gateOwnerRead();
      const reading = loadCachedStateOwner(); // app init read, parked
      try {
        const socket = await dial(B, 'tok-b');
        authSigned(socket, ID_B); // verified while the owner is still unread
        await jest.advanceTimersByTimeAsync(2000);
        await settle();
      } finally {
        release();
      }
      await reading;
      await settle();
      expect(getCachedStateOwnerIdentity()).toBe(ID_B.identityKey);
      expect(await diskHolds('A')).toBe(false);
      useConnectionStore.getState().disconnect();

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('A')).toBe(false);
    });

    it('cold start with A cached then connect(A) keeps it', async () => {
      await sessionWithA(A);
      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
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
  });

  describe('a wipe still pending, or one that failed', () => {
    /** Only the first call of AsyncStorage `method` fails (or, with `hold`, waits until released). */
    function interceptFirst(method: 'getAllKeys' | 'multiRemove', hold: boolean): () => void {
      const mock = AsyncStorage[method] as unknown as jest.Mock;
      const real = mock.getMockImplementation()!;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let first = true;
      mock.mockImplementation(async (...args: unknown[]) => {
        if (first) {
          first = false;
          if (!hold) throw new Error('storage busy');
          const value = (real as (...a: unknown[]) => unknown)(...args);
          await gate;
          return value;
        }
        return (real as (...a: unknown[]) => unknown)(...args);
      });
      return () => { release(); mock.mockImplementation(real); };
    }

    it('a load that starts while a wipe is pending never restores what the wipe deletes', async () => {
      await sessionWithA(A);
      const release = interceptFirst('getAllKeys', true); // the wipe's key listing is slow
      try {
        useConnectionStore.getState().connect(B, 'tok-b', { silent: true }); // wipes A
        await settle();
        useConnectionStore.getState().disconnect(); // cancelled: ConnectScreen remounts
        await settle();
        await useConnectionStore.getState().loadSavedConnection();
        await settle();
        expect(shows('A')).toBe(false);
      } finally {
        release();
      }
      await settle();

      useConnectionStore.getState().connect(B, 'tok-b', { silent: true });
      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false);
    });

    it('a failed wipe never lets what survived be taken for the next daemon\'s cache', async () => {
      await sessionWithA(A);
      const restore = interceptFirst('multiRemove', false); // the wipe's removal fails once
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // a QR scan of B
        expect(shows('A')).toBe(false);
        authSigned(socket, ID_B); // B sends no sessions
        await jest.advanceTimersByTimeAsync(2000);
        await settle();
      } finally {
        restore();
      }
      expect(await diskHolds('A')).toBe(true); // A's data survived the failed wipe
      useConnectionStore.getState().disconnect();
      await useConnectionStore.getState().loadSavedConnection(); // a remount in this process
      await settle();
      expect(shows('A')).toBe(false);

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection(); // the next start
      await settle();
      expect(shows('A')).toBe(false);
      const socket = await dial(B, 'tok-b', ID_B.identityKey);
      expect(shows('A')).toBe(false);
      authSigned(socket, ID_B);
      await jest.advanceTimersByTimeAsync(2000);
      await settle();
      expect(shows('A')).toBe(false);
      expect(await diskHolds('A')).toBe(false); // wiped again, this time for good
      expect(getCachedStateOwnerIdentity()).toBe(ID_B.identityKey);
    });
  });

  describe('the previous owner is invalidated durably before anything new is written', () => {
    const backing = (): Record<string, string> => (global as unknown as { __asyncStorageBackingStore: Record<string, string> }).__asyncStorageBackingStore;

    /** Only the first AsyncStorage call of `method` (for `onlyKey`, if given) fails, or with `hold` waits until released. */
    function onFirstCall(method: 'getAllKeys' | 'multiRemove' | 'setItem', mode: 'fail' | 'hold', onlyKey?: string): () => void {
      const mock = AsyncStorage[method] as unknown as jest.Mock;
      const real = mock.getMockImplementation()!;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let first = true;
      mock.mockImplementation(async (...args: unknown[]) => {
        if (first && (onlyKey === undefined || args[0] === onlyKey)) {
          first = false;
          if (mode === 'fail') throw new Error('storage busy');
          const value = (real as (...a: unknown[]) => unknown)(...args);
          await gate;
          return value;
        }
        return (real as (...a: unknown[]) => unknown)(...args);
      });
      return () => { release(); mock.mockImplementation(real); };
    }

    it('a wipe whose dirty mark fails too: what B streams never lands under A\'s owner record', async () => {
      await sessionWithA(A);
      const restoreRemove = onFirstCall('multiRemove', 'fail');
      const restoreMark = onFirstCall('setItem', 'fail', OWNER_KEY);
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey); // a QR scan of B
        authSigned(socket, ID_B);
        await settle();
        await receiveCache('B'); // B streams sessions, messages and terminal
        await persistLastConversationId('conv-b');
      } finally {
        restoreRemove();
        restoreMark();
      }
      expect(await diskHolds('B')).toBe(false);
      expect(await AsyncStorage.getItem('chroxy_persist_last_conversation_id')).not.toBe('conv-b');
      useConnectionStore.getState().disconnect();
      await useConnectionStore.getState().clearSavedConnection(); // Forget keeps the cache

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('B')).toBe(false);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('B')).toBe(false);
    });

    it('a kill while the wipe is pending, after B wrote: B\'s data is never shown as A\'s', async () => {
      await sessionWithA(A);
      const release = onFirstCall('getAllKeys', 'hold'); // the wipe's key listing is slow
      let atKill: Record<string, string> = {};
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey);
        authSigned(socket, ID_B);
        await settle();
        await receiveCache('B'); // waits: nothing of B lands until the wipe has finished
        expect(await diskHolds('B')).toBe(false);
        atKill = { ...backing() }; // the process dies here
      } finally {
        release();
      }
      await freshProcess();
      for (const k of Object.keys(backing())) delete backing()[k];
      Object.assign(backing(), atKill);
      (SecureStore as unknown as { __reset: () => void }).__reset(); // B's record never saved either

      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('B')).toBe(false);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('B')).toBe(false);
    });

    it('a kill after the wipe, before B\'s owner record lands: B\'s data is never shown as A\'s', async () => {
      await sessionWithA(A);
      const mark = AsyncStorage.setItem as unknown as jest.Mock;
      const real = mark.getMockImplementation()!;
      let ownerWrites = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      mark.mockImplementation(async (k: string, v: string) => {
        if (k === OWNER_KEY && ++ownerWrites === 2) await gate; // the dirty mark lands; B's owner record waits
        return real(k, v);
      });
      let atKill: Record<string, string> = {};
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey);
        authSigned(socket, ID_B);
        await settle();
        await receiveCache('B');
        expect(await diskHolds('B')).toBe(true);
        atKill = { ...backing() }; // the process dies here
      } finally {
        release();
        mark.mockImplementation(real);
      }
      await freshProcess();
      for (const k of Object.keys(backing())) delete backing()[k];
      Object.assign(backing(), atKill);
      // B's record never saved: A is still the saved server.
      (SecureStore as unknown as { __reset: () => void }).__reset();
      await saveConnection(A, 'tok-a', { pinnedIdentityKey: ID_A.identityKey });

      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('B')).toBe(false);
      useConnectionStore.getState().connect(A, 'tok-a', { silent: true });
      expect(shows('B')).toBe(false);
    });

    /** AsyncStorage.setItem of the owner record: the `nth` call fails, or with `hold` waits until released. */
    function onOwnerWrite(nth: number, mode: 'fail' | 'hold'): () => void {
      const mock = AsyncStorage.setItem as unknown as jest.Mock;
      const real = mock.getMockImplementation()!;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let calls = 0;
      mock.mockImplementation(async (k: string, v: string) => {
        if (k === OWNER_KEY && ++calls === nth) {
          if (mode === 'fail') throw new Error('storage busy');
          await gate;
        }
        return real(k, v);
      });
      return () => { release(); mock.mockImplementation(real); };
    }

    it('what B writes while the dirty mark is slow is never deleted by the wipe: B\'s cache survives a restart', async () => {
      await sessionWithA(A);
      const releaseMark = onOwnerWrite(1, 'hold'); // the dirty mark is slow
      const listKeys = AsyncStorage.getAllKeys as unknown as jest.Mock;
      const realList = listKeys.getMockImplementation()!;
      listKeys.mockImplementation(async () => {
        const keys = await realList(); // snapshot now, resolve a little later
        await flush();
        await flush();
        return keys;
      });
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey);
        authSigned(socket, ID_B);
        await settle();
        await receiveCache('B'); // B's debounce timers fire: its writes wait
        releaseMark();
        await settle();
      } finally {
        releaseMark();
        listKeys.mockImplementation(realList);
      }
      await settle();
      useConnectionStore.getState().disconnect();

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('B')).toBe(true);
      expect(useConnectionStore.getState().terminalBuffer).toContain('B terminal');
    });

    it('one failed dirty mark does not turn caching off once B\'s owner record is written', async () => {
      await sessionWithA(A);
      const restore = onOwnerWrite(1, 'fail'); // the dirty mark fails once; the removal works
      try {
        const socket = await dial(B, 'tok-b', ID_B.identityKey);
        authSigned(socket, ID_B);
        await settle(); // B's owner record is written over the confirmed removal
      } finally {
        restore();
      }
      await receiveCache('B');
      expect(await diskHolds('B')).toBe(true);
      useConnectionStore.getState().disconnect();

      await freshProcess();
      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('B')).toBe(true);
    });

    it('B\'s owner record landing never reopens writes for a wipe started after it (C)', async () => {
      await sessionWithA(A);
      const releaseFirstMark = onOwnerWrite(1, 'hold'); // the dirty mark for B's wipe waits
      let atKill: Record<string, string> = {};
      try {
        const socketB = await dial(B, 'tok-b', ID_B.identityKey);
        authSigned(socketB, ID_B); // B's owner record is queued behind the wipe
        await settle();
        const socketC = await dial(C, 'tok-c', ID_C.identityKey); // then C: a second wipe
        authSigned(socketC, ID_C);
        await settle();
        releaseFirstMark();
        const holdCMark = onOwnerWrite(2, 'hold'); // calls from here: B's owner (1), C's dirty mark (2)
        try {
          await settle(); // B's wipe and owner record land; C's dirty mark waits
          await receiveCache('C'); // C's writes must still wait for C's wipe
          expect(await diskHolds('C')).toBe(false);
          atKill = { ...backing() }; // the process dies with C's dirty mark pending
        } finally {
          holdCMark();
        }
      } finally {
        releaseFirstMark();
      }
      await freshProcess();
      for (const k of Object.keys(backing())) delete backing()[k];
      Object.assign(backing(), atKill);
      (SecureStore as unknown as { __reset: () => void }).__reset();
      await saveConnection(B, 'tok-b', { pinnedIdentityKey: ID_B.identityKey });

      await useConnectionStore.getState().loadSavedConnection();
      await settle();
      expect(shows('C')).toBe(false);
      useConnectionStore.getState().connect(B, 'tok-b', { silent: true });
      expect(shows('C')).toBe(false);
    });

    it('a cache the saved server would wipe at its connect is not shown at start', async () => {
      await sessionWithA(A);
      // A crash after B's record was saved, before A's cache was wiped.
      await saveConnection(B, 'tok-b', { pinnedIdentityKey: ID_B.identityKey });
      await freshProcess();

      await useConnectionStore.getState().loadSavedConnection();
      await settle();

      expect(useConnectionLifecycleStore.getState().savedConnection?.url).toBe(B);
      expect(shows('A')).toBe(false);
      await dial(B, 'tok-b');
      expect(shows('A')).toBe(false);
    });
  });

  it('forgetSession drops the owner', async () => {
    await sessionWithA(A);
    useConnectionStore.getState().forgetSession();
    expect(getCachedStateOwner()).toBeNull();
  });

  it('a pending debounced persist of A does not land after the wipe', async () => {
    await sessionWithA(A);
    persistSessionMessages('s-A', [{ id: 'm2', type: 'response', content: 'late from A', timestamp: 2 } as any]);
    persistSessionList([{ sessionId: 's-A', name: 'A session', cwd: '/a' } as any]);
    persistTerminalBuffer('A terminal late');

    useConnectionStore.getState().connect(B, 'tok-b', { silent: true }); // wipes
    await jest.advanceTimersByTimeAsync(2000);
    await settle();

    expect(await diskHolds('A')).toBe(false);
  });
});
