/**
 * Request correlation for `list_directory` replies (#9951).
 *
 * The folder picker issues one listing per navigation and must apply only the
 * reply to its newest request. A daemon that advertises
 * `directoryListingRequestIdV1` echoes the request's `requestId` on the reply.
 * An older daemon echoes nothing, so its replies are attributed here, and only
 * when the attribution can be PROVEN: a reply is tied to a request whose path
 * it echoes (compared without trailing slashes), or, for shorthand/absent
 * paths, when every request that could own it asks for the very same folder.
 * Anything ambiguous (e.g. a late reply for an abandoned `~/a` racing a new
 * `~`) stays unattributed: `requestId: null`, which the picker treats as
 * unmatchable and surfaces as a recoverable error, never as a listing. Arrival
 * order alone is never used.
 *
 * Abandoned requests (picker navigated away, timed out or unmounted) stay in
 * the ledger as tombstones so their late reply is recognised instead of being
 * handed to a newer request. A transport drop or replacement clears the ledger
 * since no reply can arrive for any of its requests.
 */
import type { DirectoryListing } from './types';

/** Cap on remembered untagged requests; the oldest is forgotten past it. */
const MAX_LEGACY_PENDING = 32;

let seq = 0;
let home: string | null = null;
const legacyPending: { id: string; path: string | undefined }[] = [];

function normalizePath(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p;
}

/** Could the absolute `reply` be what `~`, `~/x` or no path expands to? */
function mayExpandTo(p: string | undefined, reply: string): boolean {
  if (!p || p === '~') return true;
  if (p.startsWith('~/')) return reply.endsWith(p.slice(1));
  return true; // `~user` and the like: cannot tell
}

/** A path the app cannot compare to a reply's absolute path (`~`, `~/x`, none). */
const isOpaque = (p: string | undefined): boolean => !p || p.startsWith('~');

/** A fresh id, unique across picker instances for this app run. */
export function nextDirectoryListingRequestId(): string {
  seq += 1;
  return `dl-${seq}`;
}

/**
 * Remember a request sent WITHOUT an id on the wire, so its untagged reply can
 * be attributed to it later.
 */
export function noteUntaggedDirectoryListingRequest(requestId: string, path?: string): void {
  legacyPending.push({ id: requestId, path: path === undefined ? undefined : normalizePath(path) });
  if (legacyPending.length > MAX_LEGACY_PENDING) legacyPending.shift();
}

/**
 * Resolve which request a reply answers. A tagged reply keeps its id (and
 * retires a matching untagged entry, should one exist). An untagged reply is
 * given the oldest untagged request's id, or null when none is outstanding.
 */
export function attributeDirectoryListing(listing: DirectoryListing): DirectoryListing {
  if (listing.requestId) {
    const i = legacyPending.findIndex((e) => e.id === listing.requestId);
    if (i >= 0) legacyPending.splice(i, 1);
    return listing;
  }
  const reply = listing.path ? normalizePath(listing.path) : undefined;
  const resolve = (p: string | undefined): string | undefined =>
    home !== null && isOpaque(p) ? normalizePath(home + (p ? p.slice(1) : '')) : p;
  let owners = reply ? legacyPending.filter((e) => resolve(e.path) === reply) : [];
  if (owners.length === 0) {
    // No exact owner. Without a learned home, a request whose path we cannot
    // compare may still own the reply if the reply is a possible expansion of
    // it; an absolute request that did not match is a different folder. Errors
    // and path-less replies could belong to any request.
    owners = legacyPending.filter((e) =>
      reply ? home === null && isOpaque(e.path) && mayExpandTo(e.path, reply) : true);
    // Unprovable unless all candidates ask for the same folder.
    if (new Set(owners.map((e) => e.path)).size !== 1) owners = [];
  }
  // Same folder, so any of them is the right listing; the newest is the live one.
  const entry = owners[owners.length - 1];
  if (entry) {
    legacyPending.splice(legacyPending.indexOf(entry), 1);
    // A reply to a bare `~` request names the home directory; later `~/x`
    // requests become comparable.
    if (reply && home === null && (!entry.path || entry.path === '~')) home = reply;
  }
  return { ...listing, requestId: entry?.id ?? null };
}

/** Forget all untagged requests (transport closed or replaced: their replies will never arrive). */
export function resetDirectoryListingRequests(): void {
  legacyPending.length = 0;
  home = null;
}
