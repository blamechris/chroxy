/**
 * Shared stateless handlers for file-operation result messages
 * (directory_listing / file_listing / file_content / write_file_result).
 *
 * Extracted from the handlers barrel (audit P2-3) — pure move, no logic
 * change. Re-exported from ./index so the public surface is unchanged. These
 * handlers normalize the wire payload then hand it to a platform callback;
 * concrete entry types live downstream in the app/dashboard. See the
 * module-level doc in ./index.ts for the stateless-handler contract.
 */

import { parseRawStringField, parseUnknownArrayField } from './_shared'

// ---------------------------------------------------------------------------
// File operations: directory_listing / file_listing / file_content /
// write_file_result
//
// These cases all extract a normalized payload then forward to a platform
// callback. The payload normalisation is the duplication; the callback
// dispatch (`get()._fooCallback` vs `getCallback('foo')`) stays at the call
// site.
//
// Concrete entry types (`DirectoryEntry`, `FileEntry`) live downstream in
// dashboard/app — the shared payloads keep arrays as `unknown[]`. Each call
// site casts to its own concrete type when forwarding to the callback.
// ---------------------------------------------------------------------------

/**
 * Internal helper that extracts the `(path, parentPath, entries, error)`
 * quadruple shared by `directory_listing` and `file_listing` messages
 * (#3131). Per-element shape of `entries` is NOT validated — callers cast
 * to their own concrete entry type when invoking the callback.
 */
function extractEntriesPayload(
  msg: Record<string, unknown>,
): {
  path: string | null
  parentPath: string | null
  entries: unknown[]
  error: string | null
} {
  return {
    path: parseRawStringField(msg, 'path'),
    parentPath: parseRawStringField(msg, 'parentPath'),
    entries: parseUnknownArrayField(msg, 'entries'),
    error: parseRawStringField(msg, 'error'),
  }
}

/** Parsed payload for a `directory_listing` message. */
export interface DirectoryListingPayload {
  /** Directory path that was listed (raw string, not trimmed). Null if missing/non-string. */
  path: string | null
  /** Parent directory path (raw string). Null if missing/non-string. */
  parentPath: string | null
  /** Listing entries — forwarded verbatim. Empty array when missing/non-array. */
  entries: unknown[]
  /** Error string from the server, if any. Null when missing/non-string. */
  error: string | null
  /**
   * Echo of the `list_directory` request's `requestId` (#9951). Null when the
   * reply carries none (an older peer, or a request sent without one) or the
   * field is empty/non-string. Lets a client tell which request a reply answers.
   */
  requestId: string | null
}

/**
 * Parse a `directory_listing` message into the fields the dashboard and app
 * forward to their `_directoryListingCallback` / `getCallback('directoryListing')`.
 *
 * Behaviour-preserving: delegates to {@link extractEntriesPayload} (#3131).
 * Per-element shape of `entries` is NOT validated — callers cast to their
 * own concrete entry type when invoking the callback.
 */
export function handleDirectoryListing(
  msg: Record<string, unknown>,
): DirectoryListingPayload {
  return {
    ...extractEntriesPayload(msg),
    requestId: parseRawStringField(msg, 'requestId') || null,
  }
}

/** Parsed payload for a `git_repo_check_result` message (#8972). */
export interface GitRepoCheckResultPayload {
  /** The path that was checked, echoed verbatim. Null if missing/non-string. */
  path: string | null
  /**
   * True/false when the server could tell, null when it could not (path outside
   * the home directory, unresolvable, not a directory) or the field is
   * missing/non-boolean. Strict boolean check: truthy strings do not count.
   */
  isGitRepo: boolean | null
  /** Echo of the request nonce; null when missing/non-string. */
  requestId: string | null
}

/** Parse a `git_repo_check_result` message into a normalised payload. */
export function handleGitRepoCheckResult(msg: Record<string, unknown>): GitRepoCheckResultPayload {
  return {
    path: parseRawStringField(msg, 'path'),
    isGitRepo: typeof msg.isGitRepo === 'boolean' ? msg.isGitRepo : null,
    requestId: parseRawStringField(msg, 'requestId'),
  }
}

/** Parsed payload for a `file_listing` message. */
export interface FileListingPayload {
  /** Listed path (raw string). Null if missing/non-string. */
  path: string | null
  /** Parent path (raw string). Null if missing/non-string. */
  parentPath: string | null
  /** File entries — forwarded verbatim. Empty array when missing/non-array. */
  entries: unknown[]
  /** Error string from the server, if any. Null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `file_listing` message into a normalised payload.
 *
 * Same shape as `handleDirectoryListing` — both messages share the
 * `(path, parentPath, entries, error)` quadruple, but they target different
 * callback channels (`fileBrowser` vs `directoryListing`). The downstream
 * concrete entry types (`FileEntry` vs `DirectoryEntry`) live in the
 * dashboard/app and are applied via cast at the call site. Delegates to
 * the shared {@link extractEntriesPayload} helper (#3131).
 */
export function handleFileListing(msg: Record<string, unknown>): FileListingPayload {
  return extractEntriesPayload(msg)
}

/** Parsed payload for a `file_content` message. */
export interface FileContentPayload {
  /** File path the content corresponds to. Null if missing/non-string. */
  path: string | null
  /** File contents (raw string, not trimmed). Null if missing/non-string. */
  content: string | null
  /** Detected language (e.g. `'typescript'`). Null if missing/non-string. */
  language: string | null
  /** Reported size in bytes. Null if missing/non-number. */
  size: number | null
  /**
   * Whether the server truncated the content. Strict `=== true` check —
   * truthy strings/numbers do NOT count, matching both clients' prior
   * inline `msg.truncated === true` guard.
   */
  truncated: boolean
  /** Error string from the server, if any. Null when missing/non-string. */
  error: string | null
  /**
   * #6502 — the request nonce the server echoed from the originating
   * `read_file`. Lets a client drop a reply belonging to a superseded request
   * (path-agnostic correlation). Null when missing/non-string (older servers).
   */
  requestId: string | null
}

/**
 * Parse a `file_content` message into a normalised payload.
 *
 * Behaviour-preserving: per-field guards match the inline implementations
 * in both clients. Note that `truncated` requires literal `true` — `'true'`,
 * `1`, and other truthy values resolve to `false`.
 */
export function handleFileContent(msg: Record<string, unknown>): FileContentPayload {
  return {
    path: parseRawStringField(msg, 'path'),
    content: parseRawStringField(msg, 'content'),
    language: parseRawStringField(msg, 'language'),
    size: typeof msg.size === 'number' ? msg.size : null,
    truncated: msg.truncated === true,
    error: parseRawStringField(msg, 'error'),
    requestId: parseRawStringField(msg, 'requestId'),
  }
}

/** Parsed payload for a `write_file_result` message (app-only today). */
export interface WriteFileResultPayload {
  /** Path that was written. Null if missing/non-string. */
  path: string | null
  /** Error string from the server, if any. Null when missing/non-string. */
  error: string | null
  /** Typed refusal code (#8337, `PROTECTED_PATH_CONFIRM_REQUIRED`). Absent when none. */
  code?: string
}

/**
 * Parse a `write_file_result` message into a normalised payload.
 *
 * App-only handler today — the dashboard does not yet have a
 * `write_file_result` case. Extracted here so dashboard can adopt the same
 * shape without duplicating logic later.
 */
export function handleWriteFileResult(
  msg: Record<string, unknown>,
): WriteFileResultPayload {
  const code = parseRawStringField(msg, 'code')
  return {
    path: parseRawStringField(msg, 'path'),
    error: parseRawStringField(msg, 'error'),
    ...(code ? { code } : {}),
  }
}
