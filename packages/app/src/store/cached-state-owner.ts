/**
 * #9938 — which daemon the cached session state (sessions, transcript, terminal
 * buffer) belongs to.
 *
 * `wsUrl` cannot answer this: `disconnect()` resets the lifecycle store, so it is
 * null while the retained state is still on screen, and it does not survive a cold
 * start. The owner is recorded when a daemon's identity is settled in the
 * handshake (its verified identity key, or URL-only for a legacy daemon), kept in
 * memory, and persisted next to the cached state.
 *
 * The owner is in one of four states:
 *   - loading: this process has not read the persisted record yet;
 *   - unknown: the record is missing, unreadable or corrupt;
 *   - empty:   the cache was wiped in this process, so nothing is cached;
 *   - owned:   the cache belongs to the recorded daemon.
 * Loading and unknown are treated alike and fail safe: only the saved connection
 * record can vouch for an unattributed cache.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSameDaemonEndpoint, connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';
import { cancelPendingPersists, removePersistedSessionData, KEY_CACHED_STATE_OWNER } from './persistence';

interface CachedStateOwner {
  url: string;
  /** The daemon's verified E2E identity key (public); outlives a rotated tunnel URL. */
  identityKey: string | null;
}

type OwnerState =
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'empty' }
  | { kind: 'owned'; owner: CachedStateOwner };

let state: OwnerState = { kind: 'loading' };
/** Bumped by every local change; a persisted-record read begun before a bump is stale. */
let revision = 0;
let ownerRead: Promise<void> | null = null;
/** Storage writes for the owner and the wipe run in order, so a wipe always lands before the next owner. */
let storageQueue: Promise<void> = Promise.resolve();

function enqueueStorage(op: () => Promise<unknown>): void {
  storageQueue = storageQueue.then(op).then(() => {}, () => {});
}

/**
 * Drop query/fragment (a URL may carry a credential and this is persisted) and
 * lowercase scheme + host, which React Native's URL polyfill does not do for
 * `isSameDaemonEndpoint`.
 */
function stripSecrets(url: string): string {
  const bare = url.trim().split('#')[0].split('?')[0];
  return bare.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]*)/i, (m) => m.toLowerCase());
}

function setOwnerState(next: OwnerState): void {
  state = next;
  revision++;
}

function persistOwner(owner: CachedStateOwner): void {
  const raw = JSON.stringify(owner);
  enqueueStorage(() => AsyncStorage.setItem(KEY_CACHED_STATE_OWNER, raw));
}

export function getCachedStateOwner(): string | null {
  return state.kind === 'owned' ? state.owner.url : null;
}

export function getCachedStateOwnerIdentity(): string | null {
  return state.kind === 'owned' ? state.owner.identityKey : null;
}

/** Parse a persisted owner record. Anything but a well-formed record is unknown. */
function parseOwnerRecord(raw: string | null): OwnerState {
  if (!raw) return { kind: 'unknown' };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === 'string' && parsed.url) {
      const identityKey = typeof parsed.identityKey === 'string' && parsed.identityKey ? parsed.identityKey : null;
      return { kind: 'owned', owner: { url: parsed.url, identityKey } };
    }
  } catch {
    // corrupt: unknown
  }
  return { kind: 'unknown' };
}

/** Read the persisted record. Has no side effects; storage failure reads as unknown. */
async function readOwnerRecord(): Promise<OwnerState> {
  try {
    return parseOwnerRecord(await AsyncStorage.getItem(KEY_CACHED_STATE_OWNER));
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Read the persisted owner, once per process (memoised); start it at app init.
 * The result is applied only if nothing changed the owner while the read was in
 * flight: a wipe or a newly verified daemon always wins over the stale record.
 */
export function loadCachedStateOwner(): Promise<void> {
  if (!ownerRead) {
    const startedAt = revision;
    ownerRead = readOwnerRecord().then((read) => {
      if (revision === startedAt && state.kind === 'loading') state = read;
    });
  }
  return ownerRead;
}

/** Whether the saved connection record vouches for dialing `url` with `targetIdentityKey`. */
function savedRecordVouches(saved: SavedConnection | null | undefined, url: string, targetIdentityKey: string | null): boolean {
  if (!saved) return false;
  if (saved.pinnedIdentityKey && targetIdentityKey) return saved.pinnedIdentityKey === targetIdentityKey;
  return connectionMatchesEndpoint(saved, url);
}

/**
 * True when the cached state must not be shown while dialing `url`.
 *
 * `targetIdentityKey` is the identity the dial expects BEFORE auth (the saved
 * record's pin, or the QR pairing identity). For a known owner: when both sides
 * have an identity it decides (the same key is the same daemon at any URL; a
 * different key is another daemon at any URL); otherwise the endpoint compare,
 * plus any two endpoints of the saved record (LAN/tunnel switch). An owner that is
 * still loading or unreadable is foreign unless the saved record vouches for the
 * dial. Nothing cached is never foreign.
 */
export function isCachedStateForeign(
  url: string,
  saved: SavedConnection | null | undefined,
  targetIdentityKey: string | null = null,
): boolean {
  if (state.kind === 'empty') return false;
  if (state.kind !== 'owned') return !savedRecordVouches(saved, url, targetIdentityKey);
  const owner = state.owner;
  if (owner.identityKey && targetIdentityKey) return owner.identityKey !== targetIdentityKey;
  const target = stripSecrets(url);
  if (isSameDaemonEndpoint(owner.url, target)) return false;
  const savedIsOwner = !!saved && connectionMatchesEndpoint(saved, owner.url)
    && !(owner.identityKey && saved.pinnedIdentityKey && owner.identityKey !== saved.pinnedIdentityKey);
  return !(savedIsOwner && connectionMatchesEndpoint(saved, target));
}

/**
 * At the identity verification point: true when the cache is known to belong to a
 * daemon with a different identity than the one just verified. `continuesFrom` is
 * the identity a verified rotation chained from (same daemon, new key).
 */
export function cachedStateBelongsToOtherIdentity(verifiedIdentityKey: string | null, continuesFrom: string | null = null): boolean {
  if (state.kind !== 'owned' || !state.owner.identityKey || !verifiedIdentityKey) return false;
  return state.owner.identityKey !== verifiedIdentityKey && state.owner.identityKey !== continuesFrom;
}

/**
 * Record that what is cached from now on belongs to the daemon on `url`, once its
 * identity is settled. While the persisted owner is still unread, the stored cache
 * is wiped first. `verifiedIdentityKey` is null for a legacy daemon or an
 * unpinned dial; that keeps the identity of an owner the dial was matched to.
 */
export function recordCachedStateOwner(url: string, verifiedIdentityKey: string | null): void {
  // Verified before this process read the persisted owner: whatever is on disk
  // may be another daemon's, and recording this one now would attribute it to
  // this daemon before the read could say otherwise. Fail safe: the stored cache
  // goes first. (Memory holds none of it: the cold-start load applies the cache
  // only after the owner read, and a connect makes that load stale.)
  if (state.kind === 'loading') discardCachedStateStorage();
  const kept = state.kind === 'owned' ? state.owner.identityKey : null;
  const owner = { url: stripSecrets(url), identityKey: verifiedIdentityKey || kept };
  if (state.kind === 'owned' && state.owner.url === owner.url && state.owner.identityKey === owner.identityKey) return;
  setOwnerState({ kind: 'owned', owner });
  persistOwner(owner);
}

/** Keep the same owner across a tunnel rotation: repoint its URL, keep its identity. */
export function repointCachedStateOwner(oldUrls: Array<string | null | undefined>, newUrl: string): void {
  if (state.kind !== 'owned') return;
  const current = state.owner.url;
  if (!oldUrls.some((u) => typeof u === 'string' && isSameDaemonEndpoint(stripSecrets(u), current))) return;
  const owner = { url: stripSecrets(newUrl), identityKey: state.owner.identityKey };
  setOwnerState({ kind: 'owned', owner });
  persistOwner(owner);
}

/**
 * The cached state is being wiped: nothing is owned. Writes queued (or already
 * encrypting) for the old data are voided, and the stored data and owner record
 * are removed before any later owner record is written.
 */
export function discardCachedStateStorage(): void {
  cancelPendingPersists();
  setOwnerState({ kind: 'empty' });
  enqueueStorage(async () => {
    await removePersistedSessionData();
    await AsyncStorage.removeItem(KEY_CACHED_STATE_OWNER);
  });
}

/** Test-only: a fresh process (owner not read yet). */
export function _resetCachedStateOwnerForTesting(): void {
  setOwnerState({ kind: 'loading' });
  ownerRead = null;
}
