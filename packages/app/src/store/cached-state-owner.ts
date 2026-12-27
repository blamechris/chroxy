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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSameDaemonEndpoint, connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';

const KEY_CACHED_STATE_OWNER = 'chroxy_persist_cached_state_owner';

let cachedStateOwner: string | null = null;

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
  return cachedStateOwner;
}

/** Record which server the cached state now belongs to (null = unowned/empty). */
export function setCachedStateOwner(url: string | null): void {
  cachedStateOwner = url === null ? null : stripSecrets(url);
  const write = cachedStateOwner === null
    ? AsyncStorage.removeItem(KEY_CACHED_STATE_OWNER)
    : AsyncStorage.setItem(KEY_CACHED_STATE_OWNER, cachedStateOwner);
  Promise.resolve(write).catch(() => {});
}

/** Load the persisted owner on cold start; returns it. Storage failure reads as unknown. */
export async function loadCachedStateOwner(): Promise<string | null> {
  try {
    cachedStateOwner = await AsyncStorage.getItem(KEY_CACHED_STATE_OWNER);
  } catch {
    cachedStateOwner = null;
  }
  return cachedStateOwner;
}

/**
 * True when the cached state is known to belong to a different daemon than `url`.
 * Same-daemon uses the app's one endpoint compare (`isSameDaemonEndpoint`: case,
 * default ports, trailing slash) and, so a LAN/tunnel switch keeps quick resume,
 * any other endpoint of the saved record that owns the cached state.
 */
export function isCachedStateForeign(url: string, saved: SavedConnection | null | undefined): boolean {
  if (cachedStateOwner === null) return false;
  const target = stripSecrets(url);
  if (isSameDaemonEndpoint(cachedStateOwner, target)) return false;
  if (saved && connectionMatchesEndpoint(saved, cachedStateOwner) && connectionMatchesEndpoint(saved, target)) return false;
  return true;
}

export function _resetCachedStateOwnerForTesting(): void {
  cachedStateOwner = null;
}
