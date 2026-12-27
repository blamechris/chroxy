/**
 * #9938 — which daemon the cached session state (sessions, transcript, terminal
 * buffer) belongs to.
 *
 * `wsUrl` cannot answer this: `disconnect()` resets the lifecycle store, so it is
 * null while the retained state is still on screen, and it does not survive a cold
 * start. The owner is the normalized URL of the last server that authenticated, kept
 * in memory and persisted next to the cached state so both paths can compare it
 * before a new connect enters the connecting phase.
 */
import { cancelPendingPersists } from './persistence';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSameDaemonEndpoint, connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';

const KEY_CACHED_STATE_OWNER = 'chroxy_persist_cached_state_owner';

interface CachedStateOwner {
  url: string;
  /** The daemon's E2E identity key (public) when it was verified; survives URL rotation. */
  identityKey: string | null;
}

let owner: CachedStateOwner | null = null;

/**
 * Drop query/fragment (a URL may carry a credential and this is persisted) and
 * lowercase scheme + host, which React Native's URL polyfill does not do for
 * `isSameDaemonEndpoint`.
 */
function stripSecrets(url: string): string {
  const bare = url.trim().split('#')[0].split('?')[0];
  return bare.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]*)/i, (m) => m.toLowerCase());
}

export function getCachedStateOwner(): string | null {
  return owner?.url ?? null;
}

export function getCachedStateOwnerIdentity(): string | null {
  return owner?.identityKey ?? null;
}

function persistOwner(): void {
  const write = owner === null
    ? AsyncStorage.removeItem(KEY_CACHED_STATE_OWNER)
    : AsyncStorage.setItem(KEY_CACHED_STATE_OWNER, JSON.stringify(owner));
  Promise.resolve(write).catch(() => {});
}

/**
 * Record which server the cached state now belongs to (null = unowned/empty).
 * `identityKey` is the verified daemon identity; it outlives the URL, which a
 * quick tunnel rotates.
 */
export function setCachedStateOwner(url: string | null, identityKey: string | null = null): void {
  // Writes queued (or already encrypting) for the previous owner's data must not
  // land under the new owner's tag.
  if (owner !== null) {
    const nextUrl = url === null ? null : stripSecrets(url);
    const same = nextUrl !== null && (owner.identityKey && identityKey
      ? owner.identityKey === identityKey
      : isSameDaemonEndpoint(owner.url, nextUrl));
    if (!same) cancelPendingPersists();
  }
  owner = url === null ? null : { url: stripSecrets(url), identityKey: identityKey || null };
  persistOwner();
}

/** Keep the same owner across a tunnel rotation: repoint its URL, keep its identity. */
export function repointCachedStateOwner(oldUrls: Array<string | null | undefined>, newUrl: string): void {
  if (!owner) return;
  const current = owner.url;
  if (!oldUrls.some((u) => typeof u === 'string' && isSameDaemonEndpoint(stripSecrets(u), current))) return;
  owner = { url: stripSecrets(newUrl), identityKey: owner.identityKey };
  persistOwner();
}

/** Attach a verified identity to an owner recorded without one (pre-identity cache). */
export function adoptCachedStateOwnerIdentity(identityKey: string | null | undefined): void {
  if (!owner || owner.identityKey || !identityKey) return;
  owner = { ...owner, identityKey };
  persistOwner();
}

/** Load the persisted owner on cold start; returns its URL. Storage failure reads as unknown. */
export async function loadCachedStateOwner(): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY_CACHED_STATE_OWNER);
    if (!raw) {
      owner = null;
    } else if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      owner = typeof parsed?.url === 'string'
        ? { url: parsed.url, identityKey: typeof parsed.identityKey === 'string' && parsed.identityKey ? parsed.identityKey : null }
        : null;
    } else {
      owner = { url: raw, identityKey: null }; // pre-identity format
    }
  } catch {
    owner = null;
  }
  return owner?.url ?? null;
}

/**
 * True when the cached state is known to belong to a different daemon than `url`.
 *
 * `targetIdentityKey` is the identity the dial expects BEFORE auth (the saved
 * record's pin, or the QR pairing identity). When both sides have one it decides:
 * the same key is the same daemon at any URL (tunnel rotation), a different key
 * is another daemon at any URL. Otherwise fall back to the endpoint compare
 * (`isSameDaemonEndpoint`) and, so a LAN/tunnel switch keeps quick resume, any
 * other endpoint of the saved record that owns the cached state. No evidence of
 * sameness reads as foreign.
 */
export function isCachedStateForeign(
  url: string,
  saved: SavedConnection | null | undefined,
  targetIdentityKey: string | null = null,
): boolean {
  if (owner === null) return false;
  if (owner.identityKey && targetIdentityKey) return owner.identityKey !== targetIdentityKey;
  const target = stripSecrets(url);
  if (isSameDaemonEndpoint(owner.url, target)) return false;
  if (saved && connectionMatchesEndpoint(saved, owner.url) && connectionMatchesEndpoint(saved, target)) return false;
  return true;
}

export function _resetCachedStateOwnerForTesting(): void {
  owner = null;
}
