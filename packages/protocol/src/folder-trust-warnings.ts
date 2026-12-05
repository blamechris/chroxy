// #9516: the wording of the folder-trust warnings that mean a review is INCOMPLETE, in one
// place. The daemon (packages/server/src/folder-trust.js) BUILDS its warnings from these
// prefixes and the clients' `folderTrustSplitWarnings` (store-core) MATCHES them with
// FOLDER_TRUST_BLOCKING_WARNING, so the two sides cannot drift apart: a hand-copied pair
// would let a reworded server string fall silently into the dialog's notes, leaving a
// read-only dialog that says the folder could not be reviewed without saying why.

export const FOLDER_TRUST_WARNING_PREFIX = {
  /** A scan problem; the daemon appends `: <path>: <reason>`. */
  cannotReview: 'Cannot review this folder',
  /** A scan budget (directories, entries, depth, time); the daemon appends ` (<detail>)`. */
  tooLarge: 'This folder is too large to review',
  /** A display or launch scan that errored, died or timed out. */
  couldNotReview: 'This folder could not be reviewed',
  /** No trust record exists, so no scan was run. */
  notTrusted: 'This folder is not trusted',
} as const

/** The warning that says how many scan problems the summary left out. */
export function folderTrustMoreProblemsWarning(count: number): string {
  return `${count} more problems not shown`
}

// Local on purpose: this module is a Zod-free, import-free subpath, so it cannot borrow one.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build the "this warning is a REASON the review is incomplete" pattern from a list of
 * prefixes. Each prefix is matched literally (a regex metacharacter in a reworded prefix
 * must not change what the pattern accepts), followed by a word boundary; the
 * "N more problems not shown" line is always accepted.
 */
export function buildFolderTrustBlockingWarning(prefixes: readonly string[]): RegExp {
  return new RegExp(
    '^(' + prefixes.map((p) => escapeRegExp(p) + '\\b').join('|') + '|\\d+ more problems not shown$)',
  )
}

/** True for a warning that is a REASON the review is incomplete (the rest are notes). */
export const FOLDER_TRUST_BLOCKING_WARNING = buildFolderTrustBlockingWarning([
  FOLDER_TRUST_WARNING_PREFIX.cannotReview,
  FOLDER_TRUST_WARNING_PREFIX.tooLarge,
  FOLDER_TRUST_WARNING_PREFIX.couldNotReview,
  FOLDER_TRUST_WARNING_PREFIX.notTrusted,
])
