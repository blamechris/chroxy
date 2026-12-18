/**
 * Shared stateless handlers for git operation result messages
 * (diff_result / git_status_result / git_branches_result / git_stage_result /
 * git_unstage_result / git_commit_result).
 *
 * Extracted from the handlers barrel (audit P2-3) — pure move, no logic
 * change. Re-exported from ./index so the public surface is unchanged. See
 * the module-level doc in ./index.ts for the stateless-handler contract.
 */

import type {
  DiffFile,
  DiffHunk,
  DiffHunkLine,
  GitBranch,
  GitFileStatus,
} from '../types'
import { parseRawStringField, parseUnknownArrayField } from './_shared'

// ---------------------------------------------------------------------------
// Git operation results (diff_result / git_status_result / git_branches_result /
// git_stage_result / git_unstage_result / git_commit_result)
//
// All five share the callback-style shape: parse the wire payload into a
// normalized object, then the call site invokes the corresponding registered
// callback. The dashboard wires only `diff_result` and `git_status_result`
// today; the app wires all five (with stage/unstage sharing one handler since
// their payloads are identical — only `error`).
//
// Element types (`DiffFile`, `GitFileStatus`, `GitBranch`, …) are defined in
// store-core's `../types` ("Git result element types" section). Each handler
// validates entries per-element fail-soft via `validateGitElements` (#3132,
// see below): malformed elements are dropped (with a single aggregated debug
// log) rather than rejecting the whole payload. This replaced the original
// `as DiffFile[]` casts both clients used in the #2661 mechanical migration.
// ---------------------------------------------------------------------------

// Per-element validation helpers (#3132). Hand-rolled type guards, fail-soft:
// drop malformed elements rather than reject the whole payload. A debug log
// is emitted for each rejection so server-side regressions are visible in
// the browser/RN console.

const VALID_GIT_FILE_STATUSES: ReadonlySet<GitFileStatus['status']> = new Set([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'unknown',
])

const VALID_DIFF_STATUSES: ReadonlySet<DiffFile['status']> = new Set([
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
])

const VALID_DIFF_LINE_TYPES: ReadonlySet<DiffHunkLine['type']> = new Set([
  'context',
  'addition',
  'deletion',
])

function isGitFileStatus(v: unknown): v is GitFileStatus {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  if (typeof o.path !== 'string') return false
  if (typeof o.status !== 'string' || !VALID_GIT_FILE_STATUSES.has(o.status as GitFileStatus['status'])) return false
  // #7292 — `oldPath` is OPTIONAL (present only on 'renamed'/'copied'
  // entries): absent is valid, but present-and-wrong-type is not.
  if ('oldPath' in o && o.oldPath !== undefined && typeof o.oldPath !== 'string') return false
  // #9156 — `outsideCwd` is OPTIONAL the same way. A present non-boolean makes
  // the whole entry malformed and it is dropped (a malformed wire entry is not
  // shown; this is deliberate, as for `oldPath`).
  if ('outsideCwd' in o && o.outsideCwd !== undefined && typeof o.outsideCwd !== 'boolean') return false
  return true
}

function isGitBranch(v: unknown): v is GitBranch {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return (
    typeof o.name === 'string' &&
    typeof o.isCurrent === 'boolean' &&
    typeof o.isRemote === 'boolean'
  )
}

function isDiffHunkLine(v: unknown): v is DiffHunkLine {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return (
    typeof o.type === 'string' &&
    VALID_DIFF_LINE_TYPES.has(o.type as DiffHunkLine['type']) &&
    typeof o.content === 'string'
  )
}

function isDiffHunk(v: unknown): v is DiffHunk {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  if (typeof o.header !== 'string') return false
  if (!Array.isArray(o.lines)) return false
  for (const line of o.lines) {
    if (!isDiffHunkLine(line)) return false
  }
  return true
}

function isDiffFile(v: unknown): v is DiffFile {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  if (typeof o.path !== 'string') return false
  if (
    typeof o.status !== 'string' ||
    !VALID_DIFF_STATUSES.has(o.status as DiffFile['status'])
  ) {
    return false
  }
  if (typeof o.additions !== 'number') return false
  if (typeof o.deletions !== 'number') return false
  if (!Array.isArray(o.hunks)) return false
  for (const h of o.hunks) {
    if (!isDiffHunk(h)) return false
  }
  return true
}

/**
 * Drop malformed elements from `arr` using the supplied type guard. When ANY
 * element is rejected, logs a SINGLE `console.debug` message with the
 * dropped/total count so server-side regressions are visible without
 * throwing. Element values themselves are intentionally NOT logged to avoid
 * leaking large/sensitive payloads.
 *
 * #3184: aggregated rather than per-element. A pathological case (e.g. a
 * 1000-file diff where every entry is malformed because of a server-side
 * regression) previously emitted 1000 lines per payload to the
 * Metro/Vite/browser console. The aggregated form gives operators the same
 * signal (count + handler name) at bounded cost.
 */
function validateGitElements<T>(
  arr: unknown[],
  isValid: (v: unknown) => v is T,
  handlerName: string,
): T[] {
  const out: T[] = []
  let dropped = 0
  for (let i = 0; i < arr.length; i++) {
    const elem = arr[i]
    if (isValid(elem)) {
      out.push(elem)
    } else {
      dropped++
    }
  }
  if (dropped > 0) {
    // eslint-disable-next-line no-console
    console.debug(`[${handlerName}] dropped ${dropped}/${arr.length} malformed elements`)
  }
  return out
}

/** Parsed payload from a `diff_result` message. */
export interface DiffResultPayload {
  /** Validated file entries (#3132). Malformed elements are dropped fail-soft. */
  files: DiffFile[]
  /** Error string from the server, or null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `diff_result` message.
 *
 * Per-element validation added in #3132 — `files` entries that fail the
 * `DiffFile` shape guard are dropped fail-soft (with a `console.debug`
 * message). The `error` string passes through verbatim when present.
 */
export function handleDiffResult(msg: Record<string, unknown>): DiffResultPayload {
  const rawFiles = parseUnknownArrayField(msg, 'files')
  return {
    files: validateGitElements(rawFiles, isDiffFile, 'handleDiffResult.files'),
    error: parseRawStringField(msg, 'error'),
  }
}

/** Parsed payload from a `git_status_result` message. */
export interface GitStatusResultPayload {
  /** Current branch name, or null when missing/non-string. */
  branch: string | null
  /** Validated staged file entries (#3132). Malformed elements are dropped fail-soft. */
  staged: GitFileStatus[]
  /** Validated unstaged file entries (#3132). Malformed elements are dropped fail-soft. */
  unstaged: GitFileStatus[]
  /** Untracked file paths — validated as array of strings (#3132). Non-strings dropped. */
  untracked: string[]
  /** #9156 — the untracked paths the server found outside the session folder; [] from an older daemon. */
  untrackedOutsideCwd: string[]
  /** Error string from the server, or null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `git_status_result` message.
 *
 * Behaviour-preserving for `branch` and `error`: bare `typeof === 'string'`
 * guard (no trim, empty strings preserved verbatim) to match the prior inline
 * guards in both clients.
 *
 * Per-element validation added in #3132 — `staged`, `unstaged`, and
 * `untracked` entries that fail their type guards are dropped fail-soft.
 */
export function handleGitStatusResult(
  msg: Record<string, unknown>,
): GitStatusResultPayload {
  const rawStaged = parseUnknownArrayField(msg, 'staged')
  const rawUnstaged = parseUnknownArrayField(msg, 'unstaged')
  const rawUntracked = parseUnknownArrayField(msg, 'untracked')
  return {
    branch: parseRawStringField(msg, 'branch'),
    staged: validateGitElements(rawStaged, isGitFileStatus, 'handleGitStatusResult.staged'),
    unstaged: validateGitElements(rawUnstaged, isGitFileStatus, 'handleGitStatusResult.unstaged'),
    untracked: validateGitElements(
      rawUntracked,
      (v): v is string => typeof v === 'string',
      'handleGitStatusResult.untracked',
    ),
    untrackedOutsideCwd: validateGitElements(
      parseUnknownArrayField(msg, 'untrackedOutsideCwd'),
      (v): v is string => typeof v === 'string',
      'handleGitStatusResult.untrackedOutsideCwd',
    ),
    error: parseRawStringField(msg, 'error'),
  }
}

/** Hint shown on non-selectable outside-folder rows; one string for every client. */
export const GIT_OUTSIDE_CWD_HINT = 'Outside this session’s folder'

/**
 * Classify canonical cwd-relative git status paths for client selection (#8187).
 * Mirrors the server's `inside` filter in ws-file-ops/git.js: `..`, a `../`
 * prefix, or an absolute path (POSIX `/…`, or a Windows drive such as `D:/x`
 * or `D:\x`, which a different-drive repo yields) is outside. `..notes` and
 * drive-relative `C:foo` are not. This is a UI hint, not path validation:
 * server containment remains authoritative.
 */
export function isGitPathOutsideCwd(path: string): boolean {
  return path === '..' || path.startsWith('../') || path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

/**
 * Hint for a row the daemon marked although its path text looks inside the
 * folder. The daemon marks a row when its real location is outside the folder
 * OR its path cannot be resolved, and does not tell the two apart on the wire,
 * so the text must be true in both cases.
 */
export const GIT_DAEMON_REFUSED_HINT = 'Can’t be staged here: its real location is outside this session’s folder or can’t be read'

/**
 * #9156 — an untracked path is outside when the server listed it (its real
 * path leaves the folder, e.g. a symlink pointing out, or it cannot be
 * resolved) or when the path text says so. Only the server's list can mark a
 * row; its absence never makes a text-outside row selectable.
 */
export function isGitUntrackedOutsideCwd(path: string, serverOutside?: readonly string[]): boolean {
  return (serverOutside !== undefined && serverOutside.includes(path)) || isGitPathOutsideCwd(path)
}

/** The path text alone puts this entry (either half of a rename) outside. */
function isGitFileOutsideByText(entry: GitFileStatus): boolean {
  return isGitPathOutsideCwd(entry.path)
    || (entry.status === 'renamed' && entry.oldPath !== undefined && isGitPathOutsideCwd(entry.oldPath))
}

/**
 * A rename must stay selectable as a whole, never as just its inside half.
 * #9156 — outside when the server's `outsideCwd` is `true`, or when the path
 * text says so. An absent or `false` flag never makes a text-outside row
 * selectable (the daemon only ever sends `true`).
 */
export function isGitFileOutsideCwd(entry: GitFileStatus): boolean {
  return entry.outsideCwd === true || isGitFileOutsideByText(entry)
}

/**
 * The hint for a non-selectable row, or null for a selectable one: the plain
 * outside hint when the path text says outside, the daemon hint when only the
 * daemon marked it.
 */
export function gitFileOutsideHint(entry: GitFileStatus): string | null {
  if (isGitFileOutsideByText(entry)) return GIT_OUTSIDE_CWD_HINT
  return entry.outsideCwd === true ? GIT_DAEMON_REFUSED_HINT : null
}

/** {@link gitFileOutsideHint} for an untracked path. */
export function gitUntrackedOutsideHint(path: string, serverOutside?: readonly string[]): string | null {
  if (isGitPathOutsideCwd(path)) return GIT_OUTSIDE_CWD_HINT
  return serverOutside !== undefined && serverOutside.includes(path) ? GIT_DAEMON_REFUSED_HINT : null
}

/**
 * #7292 — expand a set of selected `git_status_result` entry paths to also
 * include each RENAMED entry's `oldPath`, so staging/unstaging a rename moves
 * BOTH halves together.
 *
 * git records a rename as two independent index operations (remove the
 * source, add the destination) rather than one atomic move; a pathspec
 * naming only the destination (what a UI naturally has on hand — the
 * entry's `path`) leaves the source's staged change behind. `entries` should
 * be the SAME array (`staged` or `unstaged`) the selected paths were drawn
 * from, so entries without a matching `oldPath` are passed through
 * unchanged. De-duplicates (a path selected more than once, or an `oldPath`
 * that coincides with another selected `path`) and preserves first-seen
 * order so the emitted pathspec list stays deterministic.
 *
 * #8183 review — never expands a COPY. A copy's source is NOT removed (the
 * two index entries are independent), so folding it in would stage/unstage
 * the source's own, unrelated changes. The server never sets `oldPath` on a
 * 'copied' entry (see GitFileStatus), but this also checks `status ===
 * 'renamed'` directly as defense in depth — this helper must stay correct
 * even if that server invariant is ever violated.
 *
 * #8187 — omit outside-cwd selections and whole cross-boundary renames. Do
 * not filter only the expanded source: that would silently split a rename.
 */
export function expandRenamePathsForStaging(
  selectedPaths: readonly string[],
  entries: readonly GitFileStatus[],
): string[] {
  const oldPathByPath = new Map<string, string>()
  // #9156 — a selected path is outside when its entry is (flag `true` or text),
  // or when its own text says so.
  const outsideByPath = new Map<string, boolean>()
  for (const entry of entries) {
    outsideByPath.set(entry.path, isGitFileOutsideCwd(entry))
    if (entry.status === 'renamed' && entry.oldPath) oldPathByPath.set(entry.path, entry.oldPath)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const path of selectedPaths) {
    if (outsideByPath.get(path) === true || isGitPathOutsideCwd(path)) continue
    const oldPath = oldPathByPath.get(path)
    if (oldPath !== undefined && !seen.has(oldPath)) {
      seen.add(oldPath)
      out.push(oldPath)
    }
    if (!seen.has(path)) {
      seen.add(path)
      out.push(path)
    }
  }
  return out
}

/** Parsed payload from a `git_branches_result` message (app-only today). */
export interface GitBranchesResultPayload {
  /** Validated branch entries (#3132). Malformed elements are dropped fail-soft. */
  branches: GitBranch[]
  /** Currently checked-out branch name, or null when missing/non-string. */
  currentBranch: string | null
  /** Error string from the server, or null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `git_branches_result` message.
 *
 * App-only handler today (the dashboard does not subscribe to git branches).
 * Extracted here so the dashboard can adopt the same parser later.
 *
 * Per-element validation added in #3132 — `branches` entries that fail the
 * `GitBranch` shape guard are dropped fail-soft.
 */
export function handleGitBranchesResult(
  msg: Record<string, unknown>,
): GitBranchesResultPayload {
  const rawBranches = parseUnknownArrayField(msg, 'branches')
  return {
    branches: validateGitElements(
      rawBranches,
      isGitBranch,
      'handleGitBranchesResult.branches',
    ),
    currentBranch: parseRawStringField(msg, 'currentBranch'),
    error: parseRawStringField(msg, 'error'),
  }
}

/**
 * Parsed payload from a `git_stage_result` or `git_unstage_result` message.
 *
 * Both messages share the same shape: only an optional `error` string. The
 * call site dispatches both cases to the same callback (`getCallback('gitStage')`).
 */
export interface GitStageResultPayload {
  /** Error string from the server, or null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `git_stage_result` or `git_unstage_result` message.
 *
 * App-only today; both message types share this handler since the payloads
 * are identical.
 */
export function handleGitStageResult(
  msg: Record<string, unknown>,
): GitStageResultPayload {
  return {
    error: parseRawStringField(msg, 'error'),
  }
}

/** Parsed payload from a `git_commit_result` message (app-only today). */
export interface GitCommitResultPayload {
  /** Newly created commit hash, or null when missing/non-string. */
  hash: string | null
  /** Commit message echoed by the server, or null when missing/non-string. */
  message: string | null
  /** Error string from the server, or null when missing/non-string. */
  error: string | null
}

/**
 * Parse a `git_commit_result` message.
 *
 * App-only handler today. Behaviour-preserving: bare `typeof === 'string'`
 * checks (no trim, empty strings preserved verbatim) matching the inline
 * guards in the app prior to this migration.
 */
export function handleGitCommitResult(
  msg: Record<string, unknown>,
): GitCommitResultPayload {
  return {
    hash: parseRawStringField(msg, 'hash'),
    message: parseRawStringField(msg, 'message'),
    error: parseRawStringField(msg, 'error'),
  }
}

