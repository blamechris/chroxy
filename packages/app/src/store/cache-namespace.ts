/**
 * #9938 — which daemon's cached session state (sessions, transcript, terminal
 * buffer) is in memory, and which namespace persistence writes to.
 *
 * Storage is per daemon (see persistence.ts). The namespace belongs to the saved
 * connection record: `cacheNamespace` is assigned once when the record is created
 * for a daemon (from its verified identity key, else a random id: a URL does not
 * identify a daemon) and kept while the record's URLs change, its tunnel rotates
 * or its identity rotates under a cert from the pinned key. Reads, writes and Forget of a
 * record's cache all name that one namespace, so nothing is ever stranded under
 * an old name or relabelled from one daemon to another. This module only tracks
 * what memory holds:
 *   - before verification, memory may show only the namespace the saved
 *     connection record vouches for, and only when the dial matches that record;
 *   - at verification, the verified daemon's namespace takes over (memory holding
 *     anything else is cleared first) and writes start;
 *   - writes never go anywhere while no daemon is verified.
 */
import { connectionMatchesEndpoint, type SavedConnection } from '@chroxy/store-core';
import { namespaceForIdentity, randomCacheNamespace } from './cache-namespace-id';
import { setPersistNamespace, getPersistNamespace, touchCacheNamespace, deleteCacheNamespace, finishPendingForgetOnEntry, voidCacheWritesTo, removeNamespaceKeysNow } from './persistence';
import { useConnectionLifecycleStore } from './connection-lifecycle';

/** Namespace of the cached state in memory; null when memory holds nothing attributable. */
let shownNamespace: string | null = null;

/** How many times each namespace was entered in this process (counted at entry). */
const entryCounts = new Map<string, number>();

export function namespaceEntryCount(ns: string): number {
  return entryCounts.get(ns) ?? 0;
}

function savedRecordGenerationNow(): number {
  return useConnectionLifecycleStore.getState().savedConnectionGeneration;
}

/**
 * #9938 — what a journaled Forget is judged against: a namespace entry, or a set
 * of the live saved record, made after the Forget counts as a claim on what it
 * forgot (a re-pairing). `entries` is the namespace's entry count and
 * `generation` the saved-record generation when the Forget was made.
 */
export interface ForgetClaimBaseline {
  entries: number;
  generation: number;
}

/** Baselines of the Forgets journaled in this process, by namespace. */
const journaledForgets = new Map<string, ForgetClaimBaseline>();

/** The saved-record generation when this process started. */
let processStartGeneration = savedRecordGenerationNow();

/** A Forget of `ns` was journaled in this process; `baseline` is as of that Forget. */
export function noteForgetJournaled(ns: string, baseline: ForgetClaimBaseline): void {
  journaledForgets.set(ns, baseline);
}

/**
 * The baseline of the journaled Forget of `ns`: as recorded when this process
 * journaled it; for one inherited from a previous process, this process's start
 * (no entries, the starting generation): everything this process did came after it.
 */
export function forgetClaimBaseline(ns: string): ForgetClaimBaseline {
  return journaledForgets.get(ns) ?? { entries: 0, generation: processStartGeneration };
}

/** Baselines of the 'forget' rejected-credential markers written in this process, by fingerprint. */
const forgetMarkers = new Map<string, { entries: ReadonlyMap<string, number>; generation: number }>();

/**
 * #9938 — a 'forget' rejected-credential marker for credential `fp` was written in
 * this process (its latest write counts): every namespace's entry count and the
 * saved-record generation now, which the marker-only recovery judges claims against.
 */
export function noteForgetMarkerWritten(fp: string): void {
  forgetMarkers.set(fp, { entries: new Map(entryCounts), generation: savedRecordGenerationNow() });
}

/**
 * The baseline of the 'forget' marker for `fp`, for namespace `ns`: as of its
 * write in this process; for one a previous process wrote, this process's start
 * (no entries, the starting generation): everything this process did came after it.
 */
export function forgetMarkerClaimBaseline(fp: string, ns: string): ForgetClaimBaseline {
  const written = forgetMarkers.get(fp);
  return written
    ? { entries: written.entries.get(ns) ?? 0, generation: written.generation }
    : { entries: 0, generation: processStartGeneration };
}

/** Each namespace's entry count now (a baseline: entries made after it are new). */
export function namespaceEntriesSnapshot(): ReadonlyMap<string, number> {
  return new Map(entryCounts);
}

/** How many namespace entries this process made in all (any change: a namespace was entered). */
export function totalEntryCount(): number {
  let total = 0;
  for (const n of entryCounts.values()) total += n;
  return total;
}

/** This process's startup recovery of interrupted Forgets (run once, awaited by every load). */
let startupRecovery: Promise<void> | null = null;

/** A stored `cacheNamespace` value is a 24-hex-digit hash. */
export function isCacheNamespaceId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{24}$/.test(value);
}

/**
 * The namespace a saved connection record's daemon keeps its cache in: the
 * record's own `cacheNamespace`. A record from before that field has one only
 * when it is pinned (its identity's); an unpinned one has none yet, so nothing
 * stored is attributed to it (see `withCacheNamespace`).
 */
export function namespaceOfSavedRecord(saved: SavedConnection | null | undefined): string | null {
  if (!saved?.url) return null;
  if (isCacheNamespaceId(saved.cacheNamespace)) return saved.cacheNamespace;
  return saved.pinnedIdentityKey ? namespaceForIdentity(saved.pinnedIdentityKey) : null;
}

/**
 * The record with its namespace fixed on it (the same object when it already
 * was): its own, else a fresh random one for an unpinned record.
 */
export function withCacheNamespace(saved: SavedConnection): SavedConnection {
  const ns = namespaceOfSavedRecord(saved) ?? randomCacheNamespace();
  return saved.cacheNamespace === ns ? saved : { ...saved, cacheNamespace: ns };
}

/**
 * Whether an unpinned record is the daemon behind a dial with `token`: a record
 * without an identity has only its credential to go by, so another token at the
 * same URL is another daemon (or a credential it was never given). A pinned
 * record is decided by its identity instead.
 */
function unpinnedRecordOwnsToken(saved: SavedConnection, token: string): boolean {
  return !saved.pinnedIdentityKey && saved.token === token;
}

/**
 * The namespace that may be shown while dialing `url` with `token`, before the
 * daemon is verified: the saved record's, when the record vouches for this dial.
 * A pinned record vouches for a dial with the same identity; a dial that carries
 * an identity (a QR pairing) is vouched for by nothing else, since an unpinned
 * record cannot say which daemon it was. Otherwise the unpinned record must hold
 * this very token and one of its endpoints must match (compared as
 * `connectionMatchesEndpoint` does). Null when nothing may be shown.
 */
export function vouchedCacheNamespace(
  saved: SavedConnection | null | undefined,
  url: string,
  targetIdentityKey: string | null,
  token: string,
): string | null {
  if (!saved) return null;
  let vouches: boolean;
  if (targetIdentityKey) vouches = saved.pinnedIdentityKey === targetIdentityKey;
  else vouches = unpinnedRecordOwnsToken(saved, token) && connectionMatchesEndpoint(saved, url);
  return vouches ? namespaceOfSavedRecord(saved) : null;
}

/**
 * The namespace of a daemon whose identity was settled in the handshake.
 * `dialRecord` is the saved record this dial belongs to (or none); its namespace
 * is the daemon's when the record's daemon is the one verified:
 *   - a verified identity equal to the record's pin, or a rotation chained from
 *     it (`continuesFrom`): the record's namespace;
 *   - any other verified identity (a new pairing, or a first pin on a record that
 *     had none): that identity's own namespace;
 *   - no identity, on an unpinned record dialed with its own token: the record's
 *     namespace (LAN and tunnel share it), or a fresh one if it has none yet;
 *   - otherwise: a fresh random namespace (a new record's).
 */
export function verifiedCacheNamespace(
  verifiedIdentityKey: string | null,
  dialRecord: SavedConnection | null | undefined,
  continuesFrom: string | null,
  token: string,
): string {
  const pin = dialRecord?.pinnedIdentityKey ?? null;
  if (verifiedIdentityKey) {
    if (pin && (pin === verifiedIdentityKey || pin === continuesFrom)) return namespaceOfSavedRecord(dialRecord)!;
    return namespaceForIdentity(verifiedIdentityKey);
  }
  if (dialRecord?.url && unpinnedRecordOwnsToken(dialRecord, token)) return namespaceOfSavedRecord(dialRecord) ?? randomCacheNamespace();
  return randomCacheNamespace();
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

/** A dial started: memory may stay, but no cache write lands until the daemon is verified. */
export function holdCacheWrites(): void {
  setPersistNamespace(null);
}

/**
 * The verified daemon owns namespace `ns`: memory shows it and writes go to it.
 * The caller clears memory first when it showed another namespace. A Forget of
 * `ns` still pending (an interrupted one, or a re-pairing right after a Forget) is
 * finished first: its deletion is queued ahead of every write of this entry. Writes
 * wait in persistence for any deletion of `ns` still queued, and the retention
 * pass keeps whatever is shown or written when its deletions are due.
 */
export function enterCacheNamespace(ns: string): void {
  shownNamespace = ns;
  setPersistNamespace(ns);
  entryCounts.set(ns, namespaceEntryCount(ns) + 1);
  finishPendingForgetOnEntry(ns);
  void touchCacheNamespace(ns, () => [shownNamespace]);
}

/**
 * A Forget of namespace `ns` starts: writes to it stop and every write scheduled
 * so far is void (a touch or save queued behind slow storage included), before
 * anything is recorded.
 */
export function beginForget(ns: string): void {
  if (getPersistNamespace() === ns) setPersistNamespace(null);
  voidCacheWritesTo(ns);
}

/**
 * This process's startup recovery: `run` the first time, the same promise after.
 * Every cold-start load awaits it before it reads the saved record or the cache.
 */
export function runStartupRecoveryOnce(run: () => Promise<void>): Promise<void> {
  if (!startupRecovery) startupRecovery = run().catch(() => {});
  return startupRecovery;
}

/**
 * Delete namespace `ns` now. Only inside a lifecycle step. Writes to it stop and
 * pending ones are void. False when storage refused.
 */
export function forgetCacheNamespaceNow(ns: string): Promise<boolean> {
  if (getPersistNamespace() === ns) setPersistNamespace(null);
  voidCacheWritesTo(ns);
  return removeNamespaceKeysNow(ns);
}

/**
 * A server was forgotten: delete its namespace. Writes to it stop (memory may
 * still show it until the next dial hides it), and its pending writes are voided;
 * other daemons' pending writes are not touched. Resolves false when storage
 * refused; that daemon's data is then left alone, and nothing shows it to another
 * daemon.
 */
export function forgetCacheNamespace(ns: string): Promise<boolean> {
  if (getPersistNamespace() === ns) setPersistNamespace(null);
  return deleteCacheNamespace(ns);
}

/** Test-only: a fresh process. */
export function _resetCacheNamespaceForTesting(): void {
  shownNamespace = null;
  startupRecovery = null;
  entryCounts.clear();
  journaledForgets.clear();
  forgetMarkers.clear();
  processStartGeneration = savedRecordGenerationNow();
  setPersistNamespace(null);
}
