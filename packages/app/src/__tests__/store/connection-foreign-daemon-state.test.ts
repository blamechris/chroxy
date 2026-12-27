/**
 * #9938 — cached session state belonging to another daemon must never be shown
 * while connecting to a different server, including after an explicit
 * disconnect() (wsUrl reset to null) and on a cold start (cache loaded from storage).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useConnectionStore, createEmptySessionState } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { applyRotatedTunnelUrl, setPendingPairingIdentityKey } from '../../store/message-handler';
import { persistSessionMessages, persistSessionList, persistTerminalBuffer } from '../../store/persistence';
import {
  setCachedStateOwner,
  getCachedStateOwner,
  loadCachedStateOwner,
  getCachedStateOwnerIdentity,
  _resetCachedStateOwnerForTesting,
} from '../../store/cached-state-owner';

const originalFetch = global.fetch;
const A = 'wss://daemon-a.example.com';
const B = 'wss://daemon-b.example.com';

function seedCacheFor(url: string) {
  setCachedStateOwner(url);
  useConnectionStore.setState({
    sessions: [{ sessionId: 's-a', name: 'A session', cwd: '/a' } as any],
    activeSessionId: 's-a',
    sessionStates: { 's-a': { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response', content: 'secret from A', timestamp: 1 } as any] } },
  });
}

function showsA(): boolean {
  const s = useConnectionStore.getState();
  return s.sessions.length > 0 || Object.keys(s.sessionStates).length > 0 || s.activeSessionId !== null;
}

beforeEach(async () => {
  jest.useFakeTimers();
  clearAllCallbacks();
  await AsyncStorage.clear();
  _resetCachedStateOwnerForTesting();
  global.fetch = jest.fn().mockReturnValue(new Promise(() => {})) as any; // health check never settles
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {}, socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null, savedConnection: null });
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  global.fetch = originalFetch;
  jest.useRealTimers();
});

describe('foreign daemon state (#9938)', () => {
  it('A -> disconnect -> connect(B) shows none of A while connecting', () => {
    seedCacheFor(A);
    useConnectionLifecycleStore.setState({ wsUrl: A });
    useConnectionStore.getState().disconnect();
    expect(useConnectionLifecycleStore.getState().wsUrl).toBeNull();
    expect(showsA()).toBe(true); // retained for the quick-resume case

    useConnectionStore.getState().connect(B, 'tok', { silent: true });

    expect(useConnectionLifecycleStore.getState().connectionPhase).not.toBe('disconnected');
    expect(showsA()).toBe(false);
    expect(getCachedStateOwner()).toBeNull();
  });

  it('A -> disconnect -> connect(A) keeps the cached state', () => {
    seedCacheFor(A);
    useConnectionLifecycleStore.setState({ wsUrl: A });
    useConnectionStore.getState().disconnect();

    useConnectionStore.getState().connect(A, 'tok', { silent: true });

    expect(useConnectionStore.getState().sessions).toHaveLength(1);
    expect(useConnectionStore.getState().sessionStates['s-a'].messages).toHaveLength(1);
  });

  it('cold start with cached A then connect(B) clears', async () => {
    await AsyncStorage.setItem('chroxy_persist_cached_state_owner', A);
    _resetCachedStateOwnerForTesting(); // fresh process
    await loadCachedStateOwner();
    useConnectionStore.setState({
      sessions: [{ sessionId: 's-a', name: 'A session', cwd: '/a' } as any],
      sessionStates: { 's-a': { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response', content: 'x', timestamp: 1 } as any] } },
    });

    useConnectionStore.getState().connect(B, 'tok', { silent: true });

    expect(showsA()).toBe(false);
  });

  it('cold start with cached A then connect(A) keeps it', async () => {
    await AsyncStorage.setItem('chroxy_persist_cached_state_owner', A);
    _resetCachedStateOwnerForTesting();
    await loadCachedStateOwner();
    useConnectionStore.setState({ sessions: [{ sessionId: 's-a', name: 'A', cwd: '/a' } as any] });

    useConnectionStore.getState().connect(A, 'tok', { silent: true });

    expect(useConnectionStore.getState().sessions).toHaveLength(1);
  });

  it.each([
    ['trailing slash', 'wss://daemon-a.example.com/'],
    ['host case', 'wss://DAEMON-A.example.com'],
    ['default port', 'wss://daemon-a.example.com:443'],
  ])('equivalent URL (%s) does not clear', (_name, variant) => {
    seedCacheFor(A);
    useConnectionStore.getState().connect(variant, 'tok', { silent: true });
    expect(useConnectionStore.getState().sessions).toHaveLength(1);
  });

  it('switching between the saved record\'s LAN and tunnel endpoints keeps the cache', () => {
    const tunnel = 'wss://abc.tunnel.example.com';
    const lan = 'ws://192.168.1.5:8765';
    useConnectionLifecycleStore.setState({ savedConnection: { url: tunnel, token: 't', tunnelUrl: tunnel, lanUrl: lan } as any });
    seedCacheFor(tunnel);
    useConnectionStore.getState().connect(lan, 't', { silent: true });
    expect(useConnectionStore.getState().sessions).toHaveLength(1);
  });

  it('forgetSession drops the owner so a later connect has nothing to compare', () => {
    seedCacheFor(A);
    useConnectionStore.getState().forgetSession();
    expect(getCachedStateOwner()).toBeNull();
  });

  describe('daemon identity survives URL rotation', () => {
    const T1 = 'wss://t1.tunnel.example.com';
    const T2 = 'wss://t2.tunnel.example.com';
    const KEY = 'identity-key-A';

    function savedRecord(url: string) {
      return { url, token: 't', tunnelUrl: url, pinnedIdentityKey: KEY } as any;
    }

    async function coldStart() {
      await Promise.resolve(); // let the fire-and-forget owner write land
      _resetCachedStateOwnerForTesting(); // fresh process
      await loadCachedStateOwner();
      useConnectionStore.setState({
        sessions: [{ sessionId: 's-a', name: 'A', cwd: '/a' } as any],
        sessionStates: { 's-a': { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response', content: 'x', timestamp: 1 } as any] } },
      });
    }

    it('rotation, then cold start on the new URL keeps the cache', async () => {
      setCachedStateOwner(T1, KEY);
      useConnectionLifecycleStore.setState({ savedConnection: savedRecord(T1) });
      expect(applyRotatedTunnelUrl(T2)).toBe(true);
      expect(getCachedStateOwner()).toBe(T2);
      expect(getCachedStateOwnerIdentity()).toBe(KEY);

      await coldStart();
      useConnectionLifecycleStore.setState({ savedConnection: savedRecord(T2) });
      useConnectionStore.getState().connect(T2, 't', { silent: true });

      expect(useConnectionStore.getState().sessions).toHaveLength(1);
    });

    it('rotation while the app was closed (owner still T1): saved pin keeps the cache', async () => {
      await AsyncStorage.setItem('chroxy_persist_cached_state_owner', JSON.stringify({ url: T1, identityKey: KEY }));
      await coldStart();
      useConnectionLifecycleStore.setState({ savedConnection: savedRecord(T2) });
      useConnectionStore.getState().connect(T2, 't', { silent: true });
      expect(useConnectionStore.getState().sessions).toHaveLength(1);
    });

    it('QR re-scan to a rotated URL of the same identity keeps the cache', async () => {
      setCachedStateOwner(T1, KEY);
      await coldStart();
      useConnectionLifecycleStore.setState({ savedConnection: null });
      setPendingPairingIdentityKey(KEY);
      useConnectionStore.getState().connect(T2, 'pair-tok', { silent: true });
      expect(useConnectionStore.getState().sessions).toHaveLength(1);
    });

    it('a different identity key wipes, even at a different URL', async () => {
      setCachedStateOwner(T1, KEY);
      await coldStart();
      useConnectionLifecycleStore.setState({ savedConnection: { ...savedRecord(T2), pinnedIdentityKey: 'identity-key-B' } });
      useConnectionStore.getState().connect(T2, 't', { silent: true });
      expect(showsA()).toBe(false);
    });

    it('no identity and no URL match is foreign (safe default)', async () => {
      setCachedStateOwner(T1, null);
      await coldStart();
      useConnectionLifecycleStore.setState({ savedConnection: { url: T2, token: 't', tunnelUrl: T2 } as any });
      useConnectionStore.getState().connect(T2, 't', { silent: true });
      expect(showsA()).toBe(false);
    });
  });

  it('a pending debounced persist of A does not resurrect after the wipe', async () => {
    seedCacheFor(A);
    persistSessionMessages('s-a', [{ id: 'm1', type: 'response', content: 'secret from A', timestamp: 1 } as any]);
    persistSessionList([{ sessionId: 's-a', name: 'A session', cwd: '/a' } as any]);
    persistTerminalBuffer('A terminal');

    useConnectionStore.getState().forgetSession();
    await jest.advanceTimersByTimeAsync(2000);
    await Promise.resolve();

    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith('chroxy_persist_') && k !== 'chroxy_persist_rejected_credential');
    expect(keys).toEqual([]);
  });

  it('a cache load still reading when connect(B) starts never restores A', async () => {
    // A's cache on disk, owned by A.
    persistSessionList([{ sessionId: 's-a', name: 'A session', cwd: '/a' } as any]);
    persistSessionMessages('s-a', [{ id: 'm1', type: 'response', content: 'secret from A', timestamp: 1 } as any]);
    await jest.advanceTimersByTimeAsync(1200);
    setCachedStateOwner(A, null);
    await jest.advanceTimersByTimeAsync(20);
    _resetCachedStateOwnerForTesting();

    // Hold the owner read open.
    const getItemMock = AsyncStorage.getItem as unknown as jest.Mock;
    const realGet = getItemMock.getMockImplementation()!;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    getItemMock.mockImplementation(async (k: string) => {
      if (k === 'chroxy_persist_cached_state_owner') await gate;
      return realGet(k);
    });
    const loading = useConnectionStore.getState().loadSavedConnection();
    await jest.advanceTimersByTimeAsync(50); // load is now parked on the owner read
    useConnectionStore.getState().connect(B, 'tok', { silent: true });
    release();
    await loading;
    getItemMock.mockImplementation(realGet);

    expect(showsA()).toBe(false);
  });

  it('a pending persist of A does not land under B once the owner changes to B', async () => {
    seedCacheFor(A);
    persistSessionMessages('s-a', [{ id: 'm1', type: 'response', content: 'secret from A', timestamp: 1 } as any]);
    persistSessionList([{ sessionId: 's-a', name: 'A session', cwd: '/a' } as any]);
    persistTerminalBuffer('A terminal');

    setCachedStateOwner(B, null); // B authenticated before A's debounce fired
    await jest.advanceTimersByTimeAsync(2000);
    await Promise.resolve();

    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith('chroxy_persist_') && /messages|session_list|terminal/.test(k));
    expect(keys).toEqual([]);
  });
});
