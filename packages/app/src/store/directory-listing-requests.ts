/**
 * Request correlation for `list_directory` replies (#9951).
 *
 * The folder picker issues one listing per navigation and must apply only the
 * reply to its newest request. A daemon that advertises
 * `directoryListingRequestIdV1` echoes the request's `requestId` on the reply.
 * An older daemon echoes nothing, so its replies are attributed here by an
 * EXACT match on the path alone, which is provable because the app sends only
 * absolute, normalised paths:
 *
 *  - Paths are normalised the way the daemon does (`normalize(resolve(..))`:
 *    collapsed separators, `.`/`..` resolved, no trailing slash), for requests
 *    and replies alike.
 *  - A bare `~` (or no path) is the one shorthand sent as is. Every such request
 *    names the daemon's home, so the first reply that arrives while only bare
 *    `~` requests are outstanding IS the home directory. That teaches the
 *    ledger `home`.
 *  - A `~/x` request is HELD until home is known, then sent as the absolute
 *    `home/x`. If nothing is already waiting on home, a bare `~` is sent to
 *    learn it.
 *  - A reply gets the id of the newest request for exactly its path. Anything
 *    else gets `requestId: null`: the picker ignores it, so a stale listing can
 *    never be taken for the current one. There is no arrival-order fallback.
 *
 * A request the picker abandons keeps its entry for a short window (absolute
 * ones; a bare `~` is just retired), so its late reply cannot pass for the
 * home directory. A closed or replaced transport clears everything, including
 * home.
 */
import type { DirectoryListing } from './types';

/** Cap on remembered untagged requests; the oldest is forgotten past it. */
const MAX_LEGACY_PENDING = 32;

const BARE = '~';

interface Entry { id: string; path: string | undefined; deadAt?: number }
interface Held { id: string; rest: string; send: Sender }
/** Puts a `list_directory` on the wire; false when it could not be sent. */
export type Sender = (path: string | undefined) => boolean;

let seq = 0;
let home: string | null = null;
let entries: Entry[] = [];
let held: Held[] = [];
/** An abandoned request's evidence was forgotten while home was unknown. */
let learnBlocked = false;

/**
 * How long an abandoned non-bare request is still presumed to have a reply on
 * its way. While one might, a reply cannot be taken for the home directory.
 */
const ABANDONED_REPLY_WINDOW_MS = 30_000;

/** A fresh id, unique across picker instances for this app run. */
export function nextDirectoryListingRequestId(): string {
  seq += 1;
  return `dl-${seq}`;
}

/** The daemon's lexical normalisation: collapse `//`, resolve `.`/`..`, drop a trailing `/`. */
export function normalizeListingPath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

function remember(id: string, path: string | undefined): void {
  entries.push({ id, path });
  if (entries.length > MAX_LEGACY_PENDING) {
    const [gone] = entries.splice(0, 1);
    // Its late reply could now pass for the home directory: stop learning it.
    if (home === null && !isBare(gone)) learnBlocked = true;
  }
}

const isBare = (e: Entry): boolean => e.path === BARE;

/** Drop abandoned entries whose reply is no longer expected. */
function expireAbandoned(): void {
  const now = Date.now();
  entries = entries.filter((e) => e.deadAt === undefined || now - e.deadAt < ABANDONED_REPLY_WINDOW_MS);
}

/**
 * Send an UNTAGGED request (older daemon), recording it for attribution.
 * `~/x` waits for home; see the file comment.
 */
export function sendUntaggedDirectoryListing(requestId: string, path: string | undefined, send: Sender): void {
  const trimmed = path?.trim() ?? '';
  const bare = trimmed === '' || /^~[\\/]*$/.test(trimmed);
  const sub = /^~[\\/]+(.+)$/.exec(trimmed);
  if (bare) {
    if (send(home ?? (trimmed || undefined))) remember(requestId, home ?? BARE);
    return;
  }
  if (sub) {
    const rest = sub[1];
    if (home) {
      const abs = normalizeListingPath(`${home}/${rest}`);
      if (send(abs)) remember(requestId, abs);
      return;
    }
    held.push({ id: requestId, rest, send });
    // Nothing yet on its way to reveal home: ask for it.
    if (!entries.some(isBare)) {
      const probe = nextDirectoryListingRequestId();
      if (send(BARE)) remember(probe, BARE);
    }
    return;
  }
  // Absolute: normalise. Anything else (`~user`, relative) can never match a
  // reply exactly, so its reply stays unattributed.
  const wire = trimmed.startsWith('/') ? normalizeListingPath(trimmed) : trimmed;
  if (send(wire)) remember(requestId, wire);
}

/** Learn home from `reply` and release every held `~/x` request. */
function learnHome(reply: string): void {
  home = reply;
  for (const e of entries) if (isBare(e)) e.path = home;
  const release = held;
  held = [];
  for (const h of release) {
    const abs = normalizeListingPath(`${home}/${h.rest}`);
    if (h.send(abs)) remember(h.id, abs);
  }
}

/**
 * Resolve which request a reply answers. A tagged reply keeps its id (and
 * retires a matching untagged entry, should one exist). An untagged reply is
 * given the newest request for exactly its path, else `null`.
 */
export function attributeDirectoryListing(listing: DirectoryListing): DirectoryListing {
  if (listing.requestId) {
    const i = entries.findIndex((e) => e.id === listing.requestId);
    if (i >= 0) entries.splice(i, 1);
    return listing;
  }
  const reply = listing.path ? normalizeListingPath(listing.path) : null;
  if (!reply) return { ...listing, requestId: null };
  // Only bare `~` requests are outstanding: this reply is the home directory.
  expireAbandoned();
  if (home === null && !learnBlocked && !listing.error && entries.length > 0 && entries.every(isBare)) {
    learnHome(reply);
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].path === reply) {
      const [entry] = entries.splice(i, 1);
      return { ...listing, requestId: entry.id };
    }
  }
  return { ...listing, requestId: null };
}

/**
 * The picker no longer wants this request (timeout, navigation, unmount). A bare
 * `~` is simply retired. An absolute one is kept for a while, marked abandoned:
 * its late reply is then recognised as its own instead of passing for the home
 * directory.
 */
export function abandonDirectoryListingRequest(requestId: string): void {
  held = held.filter((h) => h.id !== requestId);
  const e = entries.find((x) => x.id === requestId);
  if (!e) return;
  if (isBare(e)) entries = entries.filter((x) => x !== e);
  else e.deadAt = Date.now();
}

/** Forget everything (transport closed or replaced: no reply will arrive, home may differ). */
export function resetDirectoryListingRequests(): void {
  entries = [];
  held = [];
  home = null;
  learnBlocked = false;
}
