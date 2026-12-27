/**
 * #9939 — the saved connection is one SecureStore item, written and read as a
 * whole, so a failed or interrupted write can never pair one server's URL with
 * another server's token. Existing installs migrate from the legacy three-item
 * layout without losing the record or mixing servers.
 */

// In-memory SecureStore with failure injection: after `allowed` mutations every
// later set/delete throws, which models a crash (nothing after it lands) or a
// keychain failure at that exact step.
const mockStore: { mem: Record<string, string>; allowed: number; mutations: number; failDeletes: boolean } = { mem: {}, allowed: Infinity, mutations: 0, failDeletes: false };
jest.mock('expo-secure-store', () => {
  const mutate = (apply: () => void): Promise<void> => {
    mockStore.mutations++;
    if (mockStore.mutations > mockStore.allowed) return Promise.reject(new Error('keychain write failed'));
    apply();
    return Promise.resolve();
  };
  return {
    getItemAsync: jest.fn(async (k: string) => (k in mockStore.mem ? mockStore.mem[k] : null)),
    setItemAsync: jest.fn((k: string, v: string) => mutate(() => { mockStore.mem[k] = v; })),
    deleteItemAsync: jest.fn((k: string) => (mockStore.failDeletes ? Promise.reject(new Error('keychain delete failed')) : mutate(() => { delete mockStore.mem[k]; }))),
  };
});

import * as SecureStore from 'expo-secure-store';
import type { SavedConnection } from '@chroxy/store-core';
import {
  saveConnection,
  loadConnection,
  clearSavedCredentials,
  applyRotatedTunnelUrl,
  persistVerifiedConnection,
} from '../../store/message-handler';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';

const RECORD_KEY = 'chroxy_saved_connection';
const LEGACY_URL = 'chroxy_last_url';
const LEGACY_TOKEN = 'chroxy_last_token';
const LEGACY_META = 'chroxy_last_lan_meta';

const A: SavedConnection = {
  url: 'wss://a.example.test',
  token: 'fixture-token-a',
  lanUrl: 'ws://192.168.1.5:8765',
  lanVerified: true,
  tunnelUrl: 'wss://a.example.test',
  pinnedIdentityKey: 'fixture-pin-a',
};
const B: SavedConnection = {
  url: 'wss://b.example.test',
  token: 'fixture-token-b',
  tunnelUrl: 'wss://b.example.test',
  pinnedIdentityKey: 'fixture-pin-b',
};

function extrasOf(c: SavedConnection) {
  return { lanUrl: c.lanUrl, lanVerified: c.lanVerified, tunnelUrl: c.tunnelUrl, pinnedIdentityKey: c.pinnedIdentityKey };
}

/** Seed the pre-#9939 layout exactly as the old writer left it. */
function seedLegacy(c: SavedConnection): void {
  mockStore.mem[LEGACY_URL] = c.url;
  mockStore.mem[LEGACY_TOKEN] = c.token;
  const meta: Record<string, unknown> = {};
  if (c.lanUrl) meta.lanUrl = c.lanUrl;
  if (c.lanVerified) meta.lanVerified = true;
  if (c.tunnelUrl) meta.tunnelUrl = c.tunnelUrl;
  if (c.pinnedIdentityKey) meta.pinnedIdentityKey = c.pinnedIdentityKey;
  if (Object.keys(meta).length > 0) mockStore.mem[LEGACY_META] = JSON.stringify(meta);
}

/** Fail every storage mutation after the next `n`. */
function crashAfter(n: number): void {
  mockStore.mutations = 0;
  mockStore.allowed = n;
}
function restart(): void {
  mockStore.allowed = Infinity;
  mockStore.mutations = 0;
}

let warn: jest.SpyInstance;

beforeEach(() => {
  mockStore.mem = {};
  mockStore.failDeletes = false;
  restart();
  jest.clearAllMocks();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  useConnectionLifecycleStore.getState().reset();
  useConnectionLifecycleStore.getState().setSavedConnection(null);
});

afterEach(() => {
  warn.mockRestore();
});

describe('single-item record (#9939)', () => {
  it('round-trips every field through the real save and load', async () => {
    await saveConnection(A.url, A.token, extrasOf(A));
    expect(await loadConnection()).toEqual(A);
    expect(Object.keys(mockStore.mem)).toEqual([RECORD_KEY]);
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  });

  it('a save does not carry optional fields over from the previous server', async () => {
    await saveConnection(A.url, A.token, extrasOf(A));
    await saveConnection('wss://c.example.test', 'fixture-token-c');
    expect(await loadConnection()).toEqual({ url: 'wss://c.example.test', token: 'fixture-token-c' });
  });

  // The issue's failure: the URL write lands, the token write does not.
  it.each([0, 1, 2, 3, 4])('a save interrupted after %i writes leaves one whole record, never a mix', async (n) => {
    await saveConnection(A.url, A.token, extrasOf(A));
    crashAfter(n);
    await saveConnection(B.url, B.token, extrasOf(B)).catch(() => {});
    restart();
    const loaded = await loadConnection();
    expect([A, B]).toContainEqual(loaded);
  });

  it('a failed save rejects so the caller can report it, and the old record survives', async () => {
    await saveConnection(A.url, A.token, extrasOf(A));
    crashAfter(0);
    await expect(saveConnection(B.url, B.token, extrasOf(B))).rejects.toThrow('keychain write failed');
    restart();
    expect(await loadConnection()).toEqual(A);
  });

  it('rejects an incomplete or unknown record', async () => {
    for (const raw of ['not json', '{}', JSON.stringify({ v: 1, url: A.url }), JSON.stringify({ v: 1, token: A.token }), JSON.stringify({ v: 99, url: A.url, token: A.token }), 'null']) {
      mockStore.mem = { [RECORD_KEY]: raw };
      expect(await loadConnection()).toBeNull();
    }
  });

  it('an unreadable record never falls back to legacy items', async () => {
    seedLegacy(A);
    mockStore.mem[RECORD_KEY] = 'not json';
    expect(await loadConnection()).toBeNull();
    expect(mockStore.mem[LEGACY_TOKEN]).toBe(A.token);
  });

  it('the record wins over legacy leftovers from another server', async () => {
    seedLegacy(A);
    await saveConnection(B.url, B.token, extrasOf(B));
    seedLegacy(A); // e.g. the post-save legacy delete failed
    expect(await loadConnection()).toEqual(B);
  });
});

describe('legacy migration (#9939)', () => {
  it('migrates a consistent legacy record and deletes the legacy items', async () => {
    seedLegacy(A);
    expect(await loadConnection()).toEqual(A);
    expect(Object.keys(mockStore.mem)).toEqual([RECORD_KEY]);
    expect(JSON.parse(mockStore.mem[RECORD_KEY])).toEqual({ v: 1, ...A });
    expect(await loadConnection()).toEqual(A);
  });

  it('does not migrate a url+token pair that has no metadata to cross-check, and removes it', async () => {
    // An old install with server A's pair, then the old writer saved B's url and
    // crashed before writing B's token or metadata: url=B, token=A, no metadata.
    mockStore.mem = { [LEGACY_URL]: B.url, [LEGACY_TOKEN]: A.token };
    expect(await loadConnection()).toBeNull();
    // No record is written, and the unverifiable legacy keys are gone.
    expect(mockStore.mem).toEqual({});
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(RECORD_KEY, expect.anything());
    expect(await loadConnection()).toBeNull();
  });

  it('a metadata-less legacy pair is also dropped when its own pair is consistent (cannot be told apart)', async () => {
    mockStore.mem = { [LEGACY_URL]: B.url, [LEGACY_TOKEN]: B.token };
    expect(await loadConnection()).toBeNull();
    expect(mockStore.mem).toEqual({});
  });

  // Metadata that names no usable endpoint cannot bind the url to the token, so
  // it is as unverifiable as no metadata at all (url=B beside A's token, e.g. an
  // interrupted save of B after A was saved with a pin but no endpoints).
  it.each([
    ['pin only', { pinnedIdentityKey: A.pinnedIdentityKey }],
    ['empty object', {}],
    ['lanVerified only', { lanVerified: true }],
    ['empty-string endpoints', { lanUrl: '', tunnelUrl: '', pinnedIdentityKey: A.pinnedIdentityKey }],
    ['non-string endpoints', { lanUrl: 42, tunnelUrl: { x: 1 }, pinnedIdentityKey: A.pinnedIdentityKey }],
    ['array', [A.tunnelUrl]],
  ])('legacy metadata with no usable endpoint (%s) is discarded, not migrated', async (_label, meta) => {
    mockStore.mem = { [LEGACY_URL]: B.url, [LEGACY_TOKEN]: A.token, [LEGACY_META]: JSON.stringify(meta) };
    expect(await loadConnection()).toBeNull();
    expect(mockStore.mem).toEqual({});
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(RECORD_KEY, expect.anything());
  });

  it('a wrong-typed endpoint beside a valid one is ignored and the valid one is still checked', async () => {
    mockStore.mem = { [LEGACY_URL]: A.url, [LEGACY_TOKEN]: A.token, [LEGACY_META]: JSON.stringify({ lanUrl: 42, tunnelUrl: A.tunnelUrl }) };
    const got = await loadConnection();
    expect(got?.url).toBe(A.url);
    expect(got?.token).toBe(A.token);
    mockStore.mem = { [LEGACY_URL]: B.url, [LEGACY_TOKEN]: A.token, [LEGACY_META]: JSON.stringify({ lanUrl: 42, tunnelUrl: A.tunnelUrl }) };
    restart();
    expect(await loadConnection()).toBeNull();
  });

  // Migration makes four mutations: write the record, delete token, url, meta.
  it.each([0, 1, 2, 3, 4])('a migration interrupted after %i writes loses nothing and mixes nothing', async (n) => {
    seedLegacy(A);
    crashAfter(n);
    const first = await loadConnection();
    // Whatever was or was not written, this launch still has the whole record.
    expect(first).toEqual(A);
    restart();
    expect(await loadConnection()).toEqual(A);
    // Legacy leftovers are inert beside the record; the next save removes them.
    await saveConnection(B.url, B.token, extrasOf(B));
    expect(Object.keys(mockStore.mem)).toEqual([RECORD_KEY]);
    expect(await loadConnection()).toEqual(B);
  });

  it.each([
    ['url only', { [LEGACY_URL]: A.url }],
    ['token only', { [LEGACY_TOKEN]: A.token }],
    ['metadata only', { [LEGACY_META]: JSON.stringify({ tunnelUrl: A.tunnelUrl }) }],
    // An interrupted old save: new server's url beside the old server's token and metadata.
    ['url from another server', { [LEGACY_URL]: B.url, [LEGACY_TOKEN]: A.token, [LEGACY_META]: JSON.stringify({ lanUrl: A.lanUrl, lanVerified: true, tunnelUrl: A.tunnelUrl, pinnedIdentityKey: A.pinnedIdentityKey }) }],
    ['unreadable metadata', { [LEGACY_URL]: A.url, [LEGACY_TOKEN]: A.token, [LEGACY_META]: '{not json' }],
  ])('a partial or inconsistent legacy state (%s) is no saved connection', async (_label, items) => {
    mockStore.mem = { ...(items as Record<string, string>) };
    const before = { ...mockStore.mem };
    expect(await loadConnection()).toBeNull();
    // Nothing is written from data that cannot be trusted.
    expect(mockStore.mem).toEqual(before);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it.each([false, true])('a save racing the migration is not overwritten by the older legacy record (legacy delete fails=%s)', async (failDeletes) => {
    seedLegacy(A);
    mockStore.failDeletes = failDeletes;
    const load = loadConnection();
    const save = saveConnection(B.url, B.token, extrasOf(B));
    const [loaded] = await Promise.all([load, save]);
    expect([B, null]).toContainEqual(loaded);
    expect(await loadConnection()).toEqual(B);
  });
});

describe('clearSavedCredentials (#9939)', () => {
  it('deletes the record and any legacy items, so nothing is resurrected', async () => {
    await saveConnection(B.url, B.token, extrasOf(B));
    seedLegacy(A);
    expect(await clearSavedCredentials()).toBe(true);
    expect(mockStore.mem).toEqual({});
    expect(await loadConnection()).toBeNull();
  });

  it('a clear that fails part-way keeps the record whole and never revives legacy data', async () => {
    await saveConnection(B.url, B.token, extrasOf(B));
    // Four deletes: legacy token, url, meta, then the record.
    for (let n = 0; n <= 3; n++) {
      seedLegacy(A);
      crashAfter(n);
      await expect(clearSavedCredentials()).rejects.toThrow('keychain write failed');
      restart();
      expect(await loadConnection()).toEqual(B);
    }
  });

  it('onlyIfToken checks the record token', async () => {
    await saveConnection(B.url, B.token, extrasOf(B));
    expect(await clearSavedCredentials({ onlyIfToken: A.token })).toBe(false);
    expect(await loadConnection()).toEqual(B);
    expect(await clearSavedCredentials({ onlyIfToken: B.token })).toBe(true);
    expect(await loadConnection()).toBeNull();
  });

  it('onlyIfToken still matches an install that has not migrated yet', async () => {
    seedLegacy(A);
    expect(await clearSavedCredentials({ onlyIfToken: B.token })).toBe(false);
    expect(mockStore.mem[LEGACY_TOKEN]).toBe(A.token);
    expect(await clearSavedCredentials({ onlyIfToken: A.token })).toBe(true);
    expect(mockStore.mem).toEqual({});
  });
});

describe('record writers (#9939)', () => {
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it('a tunnel rotation is one atomic write that keeps the token and pin', async () => {
    const prev: SavedConnection = { url: 'wss://old.example.test', token: B.token, tunnelUrl: 'wss://old.example.test', pinnedIdentityKey: B.pinnedIdentityKey };
    await saveConnection(prev.url, prev.token, extrasOf(prev));
    useConnectionLifecycleStore.getState().setSavedConnection(prev);
    jest.clearAllMocks();
    expect(applyRotatedTunnelUrl('wss://new.example.test')).toBe(true);
    await flush();
    const recordWrites = (SecureStore.setItemAsync as jest.Mock).mock.calls;
    expect(recordWrites).toHaveLength(1);
    expect(recordWrites[0][0]).toBe(RECORD_KEY);
    expect(await loadConnection()).toEqual({ ...prev, url: 'wss://new.example.test', tunnelUrl: 'wss://new.example.test' });
  });

  it('a failed rotation write leaves the stored record whole and is reported', async () => {
    const prev: SavedConnection = { url: 'wss://old.example.test', token: B.token, tunnelUrl: 'wss://old.example.test' };
    await saveConnection(prev.url, prev.token, extrasOf(prev));
    useConnectionLifecycleStore.getState().setSavedConnection(prev);
    crashAfter(0);
    applyRotatedTunnelUrl('wss://new.example.test');
    await flush();
    restart();
    expect(await loadConnection()).toEqual(prev);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Saved connection was not written'), expect.anything());
  });

  it('a pin update is one atomic write with the token it belongs to', async () => {
    useConnectionLifecycleStore.getState().setSavedConnection({ url: B.url, token: B.token, tunnelUrl: B.tunnelUrl });
    persistVerifiedConnection(B.url, B.token, 'fixture-new-pin');
    await flush();
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
    expect(await loadConnection()).toEqual({ url: B.url, token: B.token, tunnelUrl: B.tunnelUrl, pinnedIdentityKey: 'fixture-new-pin' });
  });
});
