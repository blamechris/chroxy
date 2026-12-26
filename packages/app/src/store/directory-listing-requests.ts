/**
 * Request correlation for `list_directory` replies (#9951).
 *
 * The folder picker issues one listing per navigation and must apply only the
 * reply to its newest request. A daemon that advertises
 * `directoryListingRequestIdV1` echoes the request's `requestId` on the reply.
 * An older daemon echoes nothing, so its replies are attributed here: to the
 * oldest request for the path the reply reports, else (shorthand paths, errors)
 * to the oldest request still awaiting one, assuming in-order answers. A reply that
 * cannot be attributed carries `requestId: null`, which the picker treats as
 * unmatchable and surfaces as a recoverable error, never as a listing.
 */
import type { DirectoryListing } from './types';

/** Cap on remembered untagged requests; the oldest is forgotten past it. */
const MAX_LEGACY_PENDING = 32;

let seq = 0;
const legacyPending: { id: string; path: string | undefined }[] = [];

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
  legacyPending.push({ id: requestId, path });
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
  // Prefer the oldest request whose (absolute) path the reply echoes, which
  // survives replies that arrive out of order; shorthand paths ('~'), errors
  // and symlink-resolved paths echo nothing comparable and fall back to the
  // oldest outstanding request.
  let i = listing.path ? legacyPending.findIndex((e) => e.path === listing.path) : -1;
  if (i < 0) i = 0;
  const [entry] = legacyPending.splice(i, 1);
  return { ...listing, requestId: entry?.id ?? null };
}

/** Forget all untagged requests (disconnect: their replies will never arrive). */
export function resetDirectoryListingRequests(): void {
  legacyPending.length = 0;
}
