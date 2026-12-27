/**
 * #9938 — which daemon's cached session state (sessions, transcript, terminal
 * buffer) is in memory, and which namespace persistence writes to.
 *
 * Storage is per daemon (see persistence.ts): a namespace is derived from the
 * daemon's verified identity key, or from its endpoint URL when it has none, so
 * stored data is never relabelled from one daemon to another. This module only
 * tracks what memory holds:
 *   - before verification, memory may show only the namespace the saved
 *     connection record vouches for, and only when the dial matches that record;
 *   - at verification, the verified namespace takes over (memory holding anything
 *     else is cleared first) and writes start;
 *   - writes never go anywhere while no daemon is verified.
 */
import { connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';
import { namespaceForIdentity, namespaceForUrl } from './cache-namespace-id';
import { setPersistNamespace, getPersistNamespace, touchCacheNamespace, deleteCacheNamespace, cancelPendingPersists } from './persistence';

/** Namespace of the cached state in memory; null when memory holds nothing attributable. */
let shownNamespace: string | null = null;

/** The namespace a saved connection record's daemon keeps its cache in. */
export function namespaceOfSavedRecord(saved: SavedConnection | null | undefined): string | null {
  if (!saved?.url) return null;
  return saved.pinnedIdentityKey ? namespaceForIdentity(saved.pinnedIdentityKey) : namespaceForUrl(saved.url);
}

/**
 * One of the record's endpoints. Also compares canonical forms: React Native's URL
 * polyfill does not lowercase the host for `connectionMatchesEndpoint`.
 */
function recordHasEndpoint(saved: SavedConnection, url: string): boolean {
  if (connectionMatchesEndpoint(saved, url)) return true;
  const target = namespaceForUrl(url);
  return [saved.url, saved.lanUrl, saved.tunnelUrl].some((c) => typeof c === 'string' && namespaceForUrl(c) === target);
}

/**
 * The namespace that may be shown while dialing `url`, before the daemon is
 * verified: the saved record's, when the record vouches for this dial (same
 * identity when both the record and the dial have one, otherwise one of the
 * record's endpoints). Null when nothing may be shown.
 */
export function vouchedCacheNamespace(
  saved: SavedConnection | null | undefined,
  url: string,
  targetIdentityKey: string | null,
): string | null {
  if (!saved) return null;
  const vouches = saved.pinnedIdentityKey && targetIdentityKey
    ? saved.pinnedIdentityKey === targetIdentityKey
    : recordHasEndpoint(saved, url);
  return vouches ? namespaceOfSavedRecord(saved) : null;
}

/**
 * The namespace of a daemon whose identity was settled in the handshake: its
 * verified identity, or for a daemon without one the endpoint of the saved record
 * the dial belongs to (so LAN and tunnel share it), else the dialed URL.
 */
export function verifiedCacheNamespace(
  verifiedIdentityKey: string | null,
  url: string,
  dialRecord: SavedConnection | null | undefined,
): string {
  if (verifiedIdentityKey) return namespaceForIdentity(verifiedIdentityKey);
  return dialRecord?.url ? namespaceForUrl(dialRecord.url) : namespaceForUrl(url);
}

/**
 * Whether the cached state in memory may stay on screen while dialing a daemon
 * whose vouched namespace is `ns`: memory shows exactly that namespace, or holds
 * nothing attributable (empty: a fresh start, or already hidden).
 */
export function cacheMayStayFor(ns: string | null): boolean {
  return shownNamespace === null || shownNamespace === ns;
}

export function shownCacheNamespace(): string | null {
  return shownNamespace;
}

/** Memory is about to be cleared: nothing is shown, and writes stop. */
export function noteCacheHidden(): void {
  setPersistNamespace(null);
  shownNamespace = null;
}

/** A cold-start load put namespace `ns` into memory. Read-only: writes wait for verification. */
export function noteCacheLoaded(ns: string): void {
  if (shownNamespace !== ns) setPersistNamespace(null);
  shownNamespace = ns;
}

/**
 * The verified daemon owns namespace `ns`: memory shows it and writes go to it.
 * The caller clears memory first when it showed another namespace.
 */
export function enterCacheNamespace(ns: string): void {
  shownNamespace = ns;
  setPersistNamespace(ns);
  void touchCacheNamespace(ns);
}

/**
 * The same daemon moved namespace without changing what it is: a URL-only
 * daemon's tunnel rotated, or a daemon rotated its identity under a cert from the
 * old one. Memory stays, and writes follow to the new namespace.
 */
export function followCacheNamespace(from: string, to: string): void {
  if (shownNamespace !== from) return;
  enterCacheNamespace(to);
}

/**
 * A server was forgotten: delete its namespace. Writes to it stop first (memory
 * may still show it until the next dial hides it), and pending writes are voided.
 * Resolves false when storage refused; that daemon's data is then left alone,
 * and nothing shows it to another daemon.
 */
export function forgetCacheNamespace(ns: string): Promise<boolean> {
  if (getPersistNamespace() === ns) setPersistNamespace(null);
  cancelPendingPersists();
  return deleteCacheNamespace(ns);
}

/** Test-only: a fresh process. */
export function _resetCacheNamespaceForTesting(): void {
  shownNamespace = null;
  setPersistNamespace(null);
}
