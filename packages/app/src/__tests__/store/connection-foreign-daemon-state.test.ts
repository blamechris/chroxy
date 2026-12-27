/**
 * #9938 — cached session state belonging to another daemon must never be shown
 * while connecting to a different server, including after an explicit
 * disconnect() (wsUrl reset to null) and on a cold start (cache loaded from storage).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useConnectionStore, createEmptySessionState } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import {
  setCachedStateOwner,
  getCachedStateOwner,
  loadCachedStateOwner,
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
});
