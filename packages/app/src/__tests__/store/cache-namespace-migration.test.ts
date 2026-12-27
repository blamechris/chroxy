jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn(async () => 'fixture-push-registration'), sendLocalNotification: jest.fn() }));
/**
 * #9938 — upgrade from the shared, un-namespaced cache to per-daemon namespaces.
 * The shared data moves into the namespace a readable owner record names
 * (unreleased #9938 builds wrote one); without one it is discarded, because
 * nothing says whose it is.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { saveConnection } from '../../store/message-handler';
import { encryptForStorage } from '../../store/persist-crypto';
import { _resetForTesting, prepareCacheStorage } from '../../store/persistence';
import { namespaceForIdentity } from '../../store/cache-namespace-id';
import { _resetCacheNamespaceForTesting } from '../../store/cache-namespace';

const P = 'chroxy_persist_';
const OWNER = `${P}cached_state_owner`;
const URL_A = 'wss://daemon-a.example.test';

async function writeSharedCache(label: string): Promise<void> {
  await AsyncStorage.setItem(`${P}session_list`, await encryptForStorage(JSON.stringify([{ sessionId: `s-${label}`, name: `${label} session`, cwd: `/${label}` }])));
  await AsyncStorage.setItem(`${P}messages_s-${label}`, await encryptForStorage(JSON.stringify([{ id: 'm', type: 'response', content: `secret from ${label}`, timestamp: 1 }])));
  await AsyncStorage.setItem(`${P}terminal_buffer`, await encryptForStorage(`${label} terminal`));
  await AsyncStorage.setItem(`${P}active_session_id`, `s-${label}`);
  await AsyncStorage.setItem(`${P}last_conversation_id`, `conv-${label}`);
  await AsyncStorage.setItem(`${P}view_mode`, 'terminal');
}

const SHARED_KEYS = ['session_list', 'messages_s-A', 'terminal_buffer', 'active_session_id', 'last_conversation_id'];

function shownA(): boolean {
  const s = useConnectionStore.getState();
  return s.sessions.some((x) => x.sessionId === 's-A')
    || !!s.sessionStates['s-A']
    || s.terminalBuffer === 'A terminal';
}

beforeEach(async () => {
  await AsyncStorage.clear();
  (SecureStore as unknown as { __reset: () => void }).__reset();
  _resetForTesting();
  _resetCacheNamespaceForTesting();
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {}, terminalBuffer: '', viewMode: 'chat' });
  useConnectionLifecycleStore.setState({ savedConnection: null, wsUrl: null });
});

describe('shared cache upgrade (#9938)', () => {
  it('moves the shared cache into the namespace its owner record names, and shows it for that server', async () => {
    await writeSharedCache('A');
    await AsyncStorage.setItem(OWNER, JSON.stringify({ url: URL_A, identityKey: 'fixture-identity-a' }));
    await saveConnection(URL_A, 'tok-a', { pinnedIdentityKey: 'fixture-identity-a' });

    await useConnectionStore.getState().loadSavedConnection();

    expect(shownA()).toBe(true);
    expect(useConnectionStore.getState().sessionStates['s-A']?.messages[0]?.content).toBe('secret from A');
    const ns = namespaceForIdentity('fixture-identity-a');
    const keys = await AsyncStorage.getAllKeys();
    for (const field of SHARED_KEYS) {
      expect(keys).toContain(`${P}ns_${ns}_${field}`);
      expect(keys).not.toContain(`${P}${field}`);
    }
    expect(keys).not.toContain(OWNER);
    expect(await AsyncStorage.getItem(`${P}view_mode`)).toBe('terminal'); // global, stays
  });

  it('a URL-only owner record: discarded (a URL does not identify a daemon)', async () => {
    await writeSharedCache('A');
    await AsyncStorage.setItem(OWNER, JSON.stringify({ url: URL_A, identityKey: null }));
    await saveConnection(`${URL_A}/`, 'tok-a');

    await useConnectionStore.getState().loadSavedConnection();

    expect(shownA()).toBe(false);
    const keys = await AsyncStorage.getAllKeys();
    expect(keys.filter((k) => k.startsWith(P) && k !== `${P}view_mode`)).toEqual([]);
  });

  it('the moved cache is not shown for a different saved server', async () => {
    await writeSharedCache('A');
    await AsyncStorage.setItem(OWNER, JSON.stringify({ url: URL_A, identityKey: 'fixture-identity-a' }));
    await saveConnection('wss://daemon-b.example.test', 'tok-b', { pinnedIdentityKey: 'fixture-identity-b' });

    await useConnectionStore.getState().loadSavedConnection();

    expect(shownA()).toBe(false);
  });

  it.each([
    ['no owner record', null],
    ['a corrupt owner record', '{not json'],
    ['an owner record without a URL', '{"identityKey":42}'],
  ])('with %s the shared cache is discarded', async (_name, owner) => {
    await writeSharedCache('A');
    if (owner !== null) await AsyncStorage.setItem(OWNER, owner);
    await saveConnection(URL_A, 'tok-a');

    await useConnectionStore.getState().loadSavedConnection();

    expect(shownA()).toBe(false);
    const keys = await AsyncStorage.getAllKeys();
    expect(keys.filter((k) => k.startsWith(P) && k !== `${P}view_mode`)).toEqual([]);
  });

  it('a failed move leaves the old keys, and the next start moves them', async () => {
    await writeSharedCache('A');
    await AsyncStorage.setItem(OWNER, JSON.stringify({ url: URL_A, identityKey: 'fixture-identity-a' }));
    const multiSet = AsyncStorage.multiSet as unknown as jest.Mock;
    const real = multiSet.getMockImplementation()!;
    multiSet.mockImplementation(() => Promise.reject(new Error('storage busy')));
    await prepareCacheStorage();
    multiSet.mockImplementation(real);
    expect(await AsyncStorage.getItem(`${P}active_session_id`)).toBe('s-A');
    expect(await AsyncStorage.getItem(OWNER)).not.toBeNull();

    _resetForTesting(); // next start
    await prepareCacheStorage();

    expect(await AsyncStorage.getItem(`${P}active_session_id`)).toBeNull();
    expect(await AsyncStorage.getItem(`${P}ns_${namespaceForIdentity('fixture-identity-a')}_active_session_id`)).toBe('s-A');
  });

  it('a value already in the namespace is newer and is kept over the moved one', async () => {
    await writeSharedCache('A');
    await AsyncStorage.setItem(OWNER, JSON.stringify({ url: URL_A, identityKey: 'fixture-identity-a' }));
    const ns = namespaceForIdentity('fixture-identity-a');
    await AsyncStorage.setItem(`${P}ns_${ns}_active_session_id`, 's-newer');

    await prepareCacheStorage();

    expect(await AsyncStorage.getItem(`${P}ns_${ns}_active_session_id`)).toBe('s-newer');
    expect(await AsyncStorage.getItem(`${P}active_session_id`)).toBeNull();
  });
});
