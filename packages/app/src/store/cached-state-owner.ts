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
 * The owner is in one of five states:
 *   - loading: this process has not read the persisted record yet;
 *   - unknown: the record is missing, unreadable or corrupt;
 *   - dirty:   the previous owner was invalidated by a wipe and no next owner is
 *              recorded yet (or the wipe failed): what is stored is no one's;
 *   - empty:   the cache was wiped in this process, so nothing is cached;
 *   - owned:   the cache belongs to the recorded daemon.
 * Loading and unknown are treated alike and fail safe: only the saved connection
 * record can vouch for an unattributed cache. Dirty is never loaded, and no
 * daemon becomes its owner: the next one verified wipes it again first.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSameDaemonEndpoint, connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';
import { cancelPendingPersists, removePersistedSessionData, allowCacheWrites, KEY_CACHED_STATE_OWNER } from './persistence';

interface CachedStateOwner {
  url: string;
  /** The daemon's verified E2E identity key (public); outlives a rotated tunnel URL. */
  identityKey: string | null;
}

type OwnerState =
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'dirty' }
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
 * The persisted owner value a wipe writes first: the previous owner is
 * invalidated and what is stored is no one's until the next owner is recorded.
 */
const DIRTY_RECORD = JSON.stringify({ dirty: true });
/** Wipes queued and not finished yet. */
let pendingWipes = 0;
/** Bumped by every wipe; a cache read begun before a wipe must not be applied. */
let wipeSerial = 0;
/**
 * The last wipe in this process failed: stored data may be another daemon's. No
 * owner is persisted (the dirty record stays) and nothing is loaded from storage
 * until a later wipe succeeds.
 */
let lastWipeFailed = false;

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
  // Queued behind any wipe: an owner is persisted only over storage whose wipe was
  // confirmed, never over the leftovers of a failed one. Once it is, its cache
  // writes may land (again, if the wipe could not mark the record dirty), unless
  // a later wipe has started since.
  enqueueStorage(async () => {
    if (lastWipeFailed) return;
    await AsyncStorage.setItem(KEY_CACHED_STATE_OWNER, raw);
    if (pendingWipes === 0) allowCacheWrites();
  });
}

/**
 * A cache read is about to start: the ticket that `mayApplyCachedState` checks.
 * A read that starts while a wipe is pending, or after a failed one, can never
 * be applied (-1 matches no serial).
 */
export function cachedStateReadTicket(): number {
  return pendingWipes > 0 || lastWipeFailed ? -1 : wipeSerial;
}

/**
 * Whether cache data read from storage under `ticket` may be applied: no wipe
 * started since the read began or is still pending (storage may still hold what
 * it is deleting), and what is stored is attributable (no failed wipe).
 */
export function mayApplyCachedState(ticket: number): boolean {
  return ticket === wipeSerial && pendingWipes === 0 && !lastWipeFailed && state.kind !== 'dirty';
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
    if (parsed && parsed.dirty === true) return { kind: 'dirty' };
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
  // only after the owner read, and a connect makes that load stale.) A dirty
  // store (a wipe failed in an earlier process) is wiped again for the same reason.
  if (state.kind === 'loading' || state.kind === 'dirty') discardCachedStateStorage();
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
 * encrypting) for the old data are voided. In order: the owner record is made
 * durably dirty (attributed to no daemon); the stored data is removed; only then
 * may new cache writes land (none can be deleted by the removal); the record
 * stays dirty until the next owner is recorded over it. If the data could not be
 * removed, no owner is recorded in this process. If the record could not be made
 * dirty, no cache write lands until an owner is recorded over a confirmed removal.
 */
export function discardCachedStateStorage(): void {
  // Settles once the previous owner record is durably invalidated (true), or
  // could not be (false). Cache writes wait for it and are dropped on false: a
  // cache that cannot be attributed is lost, never misattributed.
  let invalidated: (ok: boolean) => void = () => {};
  cancelPendingPersists(new Promise<boolean>((resolve) => { invalidated = resolve; }));
  setOwnerState({ kind: 'empty' });
  wipeSerial++;
  pendingWipes++;
  enqueueStorage(async () => {
    let dirty = false;
    try {
      try {
        await AsyncStorage.setItem(KEY_CACHED_STATE_OWNER, DIRTY_RECORD);
        dirty = true;
      } catch {
        // The previous owner record may survive: nothing new may be written under it.
      }
      lastWipeFailed = !(await removePersistedSessionData());
      invalidated(dirty);
    } finally {
      invalidated(false); // no-op once settled
      pendingWipes--;
    }
  });
}

/** Test-only: a fresh process (owner not read yet). */
export function _resetCachedStateOwnerForTesting(): void {
  setOwnerState({ kind: 'loading' });
  ownerRead = null;
  lastWipeFailed = false;
  cancelPendingPersists(Promise.resolve(true)); // a fresh process: cache writes are allowed
}
