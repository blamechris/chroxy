/**
 * Shared per-folder trust logic for the mobile app and the web dashboard.
 *
 * A session folder can carry project settings that make the agent run commands.
 * The daemon reports whether they are loaded (`folder_trust_state`) and answers a
 * trust change with `folder_trust_result` (or an `error` envelope). These are the
 * pure pieces both clients share: frame -> entry, which session a reply belongs
 * to, the outgoing request, and the text both banners show. No store or socket
 * access lives here.
 */
import { FOLDER_TRUST_BLOCKING_WARNING, FOLDER_TRUST_WARNING_PREFIX, type ServerFolderTrustStateMessage } from '@chroxy/protocol'

/** One session's `folder_trust_state`, kept as the wire frame minus its type/sessionId. */
export type FolderTrustEntry = Pick<
  ServerFolderTrustStateMessage,
  | 'status' | 'summary' | 'digest' | 'appliesFrom' | 'launchedWithProject'
  | 'via' | 'copyOf' | 'copyMismatch' | 'copyDigest' | 'copyPolicy' | 'copySummary' | 'approvedAt' | 'mainReview'
>

type FolderTrustSummary = NonNullable<FolderTrustEntry['summary']>

/** Shown when a refusal carries no reason of its own. */
export const FOLDER_TRUST_FALLBACK_ERROR = 'The trust change could not be applied'

/** Error codes the daemon uses for a refused trust change start with this. */
const FOLDER_TRUST_ERROR_PREFIX = 'FOLDER_TRUST_'

/** The state frame as a session id plus the entry to store; null without a usable session id. */
export function folderTrustEntryFromFrame(
  msg: ServerFolderTrustStateMessage,
): { sessionId: string; entry: FolderTrustEntry } | null {
  if (typeof msg.sessionId !== 'string' || !msg.sessionId) return null
  const { type: _type, sessionId, ...entry } = msg
  return { sessionId, entry }
}

function sessionForRequestId(pendingBySession: Record<string, string>, requestId: string): string | undefined {
  return Object.keys(pendingBySession).find((id) => pendingBySession[id] === requestId)
}

/**
 * The session a `folder_trust_result` settles. Matched by `requestId`, so a reply
 * never settles a newer request of the same session. A reply without one falls
 * back to the session it names; a requestId that matches nothing settles nothing.
 */
export function findFolderTrustReplySession(
  pendingBySession: Record<string, string>,
  reply: { requestId?: string; sessionId?: string },
): string | null {
  if (typeof reply.requestId === 'string' && reply.requestId) {
    return sessionForRequestId(pendingBySession, reply.requestId) ?? null
  }
  return typeof reply.sessionId === 'string' && reply.sessionId ? reply.sessionId : null
}

/**
 * The session an `error` envelope belongs to, or null when it is not a trust error.
 * An error tied to a trust request settles THAT request whatever its code; one that
 * matches no request lands on the session the frame names only for a
 * `FOLDER_TRUST_` code. It never lands on another session.
 */
export function findFolderTrustErrorSession(
  pendingBySession: Record<string, string>,
  err: { requestId?: string; code?: string; sessionId?: string },
): string | null {
  const code = typeof err.code === 'string' ? err.code : ''
  const named = code.startsWith(FOLDER_TRUST_ERROR_PREFIX) && typeof err.sessionId === 'string' ? err.sessionId : null
  if (typeof err.requestId === 'string' && err.requestId) {
    return sessionForRequestId(pendingBySession, err.requestId) ?? named
  }
  return named
}

export type FolderTrustRequest =
  | { type: 'trust_folder'; sessionId: string; requestId: string; digest: string; copyDigest?: string; target?: 'main' }
  | { type: 'untrust_folder'; sessionId: string; requestId: string; scope?: 'copy' | 'main'; target?: 'main' }

/** Extras of a trust change. `target: 'main'` acts on the main folder of the session's worktree. */
export interface FolderTrustRequestOptions {
  /** The copy-set digest of the same review as `digest`; omitted when the review had none. */
  copyDigest?: string
  target?: 'main'
  /** Untrust only: `copy` stops trusting this worktree, `main` the main folder it matches. */
  scope?: 'copy' | 'main'
}

/**
 * The wire message for a trust change; null when it cannot be formed (no session, or no digest to
 * approve). It never carries a path: the daemon works out the folder from the session.
 */
export function buildFolderTrustRequest(
  type: 'trust_folder' | 'untrust_folder',
  sessionId: string,
  requestId: string,
  digest?: string,
  options: FolderTrustRequestOptions = {},
): FolderTrustRequest | null {
  if (!sessionId) return null
  if (type === 'untrust_folder') {
    return {
      type, sessionId, requestId,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.target ? { target: options.target } : {}),
    }
  }
  if (!digest) return null
  return {
    type, sessionId, requestId, digest,
    ...(options.copyDigest ? { copyDigest: options.copyDigest } : {}),
    ...(options.target ? { target: options.target } : {}),
  }
}

/** When a trust change takes effect, or null when there is nothing to say. */
export function folderTrustAppliesFromText(appliesFrom: FolderTrustEntry['appliesFrom']): string | null {
  if (appliesFrom === 'next_turn') return 'Applies from the next turn'
  if (appliesFrom === 'restart') return 'Restart the session to apply'
  return null
}

/** The command line an MCP server entry would run (or its url / transport when it has no command). */
export function folderTrustMcpCommandLine(
  server: FolderTrustSummary['mcpServers'][number],
): string {
  return [server.command ?? server.url ?? server.type ?? '', ...(server.args ?? [])].filter(Boolean).join(' ')
}

/** "3 agent files, 1 skill file, 0 command files". */
export function folderTrustCountsText(counts: FolderTrustSummary['counts']): string {
  const noun = (n: number) => (n === 1 ? 'file' : 'files')
  return `${counts.agents} agent ${noun(counts.agents)}, ${counts.skills} skill ${noun(counts.skills)}, ${counts.commands} command ${noun(counts.commands)}`
}

/** Whether the counts line is worth showing. */
export function folderTrustHasFileCounts(counts: FolderTrustSummary['counts']): boolean {
  return counts.agents > 0 || counts.skills > 0 || counts.commands > 0
}

/**
 * Whether the owner can approve this reviewed snapshot: it needs the summary and its
 * digest, and a folder that could be reviewed completely.
 */
export function canTrustFolderSnapshot(entry: FolderTrustEntry): boolean {
  return Boolean(entry.summary && entry.digest && !entry.summary.untrustable)
}

/**
 * Why a snapshot cannot be trusted from here, or null when it can (exactly when
 * `canTrustFolderSnapshot` is true). Display only: it explains the refusal and never grants.
 *  - `incomplete`: the scan could not review the folder completely (`summary.untrustable`).
 *  - `owner_only`: no summary or no digest, which is what a session-bound client gets.
 */
export type FolderTrustReadOnlyReason = 'incomplete' | 'owner_only'

export function folderTrustReadOnlyReason(entry: FolderTrustEntry): FolderTrustReadOnlyReason | null {
  if (canTrustFolderSnapshot(entry)) return null
  return entry.summary?.untrustable ? 'incomplete' : 'owner_only'
}

// The daemon's wording for a scan that could not finish, from the one module the daemon builds
// it from (#9516): a hard problem, a folder too large, a scan that timed out or failed, and
// "N more problems not shown".
const BLOCKING_WARNING = FOLDER_TRUST_BLOCKING_WARNING

/**
 * True when every blocking reason is a "too large to review" note (and there is at least one).
 * A "N more problems not shown" line makes it false: the hidden reasons are unknown. Display
 * only: it picks the advice text and never decides what can be trusted.
 */
export function folderTrustTooLargeOnly(blocking: string[]): boolean {
  return blocking.length > 0 && blocking.every((w) => w.startsWith(FOLDER_TRUST_WARNING_PREFIX.tooLarge))
}

/**
 * Splits a summary's warnings into the reasons the review is incomplete (only for an
 * untrustable summary) and the rest, which stay notes beside the inventory.
 */
export function folderTrustSplitWarnings(summary: FolderTrustSummary): { blocking: string[]; notes: string[] } {
  if (!summary.untrustable) return { blocking: [], notes: summary.warnings }
  return {
    blocking: summary.warnings.filter((w) => BLOCKING_WARNING.test(w)),
    notes: summary.warnings.filter((w) => !BLOCKING_WARNING.test(w)),
  }
}

// ---------------------------------------------------------------------------
// Worktrees that share their main folder's approval (#10311)
// ---------------------------------------------------------------------------

/** What a review approves: the folder the session runs in, or the main folder of its worktree. */
export type FolderTrustReviewTarget = 'self' | 'main'

type CopyMismatch = NonNullable<FolderTrustEntry['copyMismatch']>
export type FolderTrustCopyReason = CopyMismatch['reason']

/**
 * Last path segment, or the whole text when it has none. When `ownPath` (the worktree's own folder)
 * ends in the same segment, the last two segments are used so the two names can be told apart.
 */
export function folderTrustPathLabel(path: string, ownPath?: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1] ?? path
  const own = ownPath?.split(/[\\/]+/).filter(Boolean)
  if (own && own[own.length - 1] === last && parts.length > 1) return parts.slice(-2).join('/')
  return last
}

/** "2026-12-31" from an ISO timestamp, as the day it was where the reader is, or null. */
function approvedDate(approvedAt: string | undefined): string | null {
  if (typeof approvedAt !== 'string') return null
  const t = new Date(approvedAt)
  if (Number.isNaN(t.getTime())) return null
  const two = (n: number) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())}`
}

/**
 * The trusted-copy line, or null unless this is a trusted linked worktree
 * (an older daemon, or direct trust, gives null and the plain trusted text applies).
 */
export function folderTrustCopyTrustedText(entry: FolderTrustEntry, ownPath?: string): string | null {
  if (entry.status !== 'trusted' || entry.via !== 'copy' || !entry.copyOf) return null
  const date = approvedDate(entry.approvedAt)
  return `Trusted: matches ${folderTrustPathLabel(entry.copyOf, ownPath)}${date ? ` (approved ${date})` : ''}`
}

export interface FolderTrustCopyNotice {
  reason: FolderTrustCopyReason
  /** The one-line state, as shown on the banner. */
  text: string
  /** The main folder's short name. */
  main: string
  /** The main folder's full path, for the review. */
  mainPath: string
  /** Label of the direct "trust this worktree" action. */
  trustLabel: string
  /** The action that reviews the main folder, or null when it cannot help or no review came. */
  mainAction: { label: string } | null
}

const COPY_REASONS: readonly string[] = [
  'main_untrusted', 'approval_stale', 'copy_differs', 'not_a_worktree', 'runs_commands',
  'unverifiable', 'policy_old', 'denied', 'scan_error',
]

/**
 * The entry a review of the MAIN folder is made from (its digest pair, summary and copy summary),
 * shaped like an ordinary folder's entry; null without a complete review from the daemon.
 */
export function folderTrustMainReviewEntry(entry: FolderTrustEntry): FolderTrustEntry | null {
  const review = entry.mainReview
  if (!review || !review.digest || !review.summary) return null
  return {
    status: 'untrusted',
    appliesFrom: entry.appliesFrom,
    summary: review.summary,
    digest: review.digest,
    copyDigest: review.copyDigest,
    copySummary: review.copySummary,
  }
}

/**
 * Why a worktree is not trusted, in plain words, with the actions that can help. Null (show
 * today's text) without a proved main folder (`copyOf`), without a mismatch, for
 * `not_a_worktree`, and for a reason this client does not know.
 */
export function folderTrustCopyNotice(entry: FolderTrustEntry, ownPath?: string): FolderTrustCopyNotice | null {
  const mismatch = entry.copyMismatch
  if (entry.status !== 'untrusted' || !entry.copyOf || !mismatch) return null
  const reason = mismatch.reason
  if (reason === 'not_a_worktree' || !COPY_REASONS.includes(reason)) return null
  const mainPath = entry.copyOf
  const main = folderTrustPathLabel(mainPath, ownPath)
  const mainReview = folderTrustMainReviewEntry(entry)
  const mainReviewable = mainReview !== null && canTrustFolderSnapshot(mainReview)
  const approve = (label: string) => (mainReviewable ? { label } : null)
  let text: string
  let trustLabel = 'Trust this worktree'
  let mainAction: FolderTrustCopyNotice['mainAction'] = null
  switch (reason) {
    case 'copy_differs': {
      const first = mismatch.files[0]
      const more = Math.max(0, mismatch.count - 1)
      text = first
        ? `Not trusted: this worktree changes ${first.path}${more > 0 ? ` and ${more} more` : ''}`
        : `Not trusted: this worktree differs from ${main}`
      break
    }
    case 'approval_stale':
      text = `Not trusted: ${main}'s rules changed since you approved them.`
      mainAction = approve(`Approve ${main} again`)
      break
    case 'policy_old':
      text = `Not trusted: ${main}'s approval does not cover worktrees yet. Approve ${main} again once to include them.`
      mainAction = approve(`Approve ${main} again`)
      break
    case 'main_untrusted':
      text = `Not trusted: ${main} is not trusted. Review and approve it to include its worktrees.`
      mainAction = approve(`Review ${main}`)
      break
    case 'runs_commands':
      text = "Not trusted automatically: this repo's settings run commands (hooks or MCP servers)."
      break
    case 'unverifiable':
      text = 'Not trusted automatically: this repo has a setting that Chroxy cannot check.'
      break
    case 'denied':
      text = 'You stopped trusting this worktree.'
      trustLabel = 'Trust again'
      break
    default:
      text = 'Not trusted: this worktree could not be checked.'
  }
  // The text tells the owner to approve main: when that action is missing, say why and where it can be done.
  if (mainAction === null && (reason === 'approval_stale' || reason === 'policy_old' || reason === 'main_untrusted')) {
    text += mainReview?.summary?.untrustable
      ? ` ${main} could not be reviewed completely, so it cannot be approved from here.`
      : ` Open a session in ${main} to approve it.`
  }
  return { reason, text, main, mainPath, trustLabel, mainAction }
}

/** The files of a mismatch, as lines for a review: "path (changed)". */
function mismatchFileLines(mismatch: CopyMismatch): { lines: string[]; more: number } {
  const lines = mismatch.files.map((f) => `${f.path} (${f.change})`)
  return { lines, more: Math.max(0, mismatch.count - lines.length) }
}

/**
 * The files a review should list, with a heading, or null. A worktree's own review lists what it
 * changes; the main folder's review lists what changed in it since you approved it.
 */
export function folderTrustReviewFiles(
  entry: FolderTrustEntry,
  target: FolderTrustReviewTarget,
  ownPath?: string,
): { heading: string; lines: string[]; more: number } | null {
  const notice = folderTrustCopyNotice(entry, ownPath)
  const mismatch = entry.copyMismatch
  if (!notice || !mismatch || mismatch.files.length === 0) return null
  if (target === 'self' && notice.reason === 'copy_differs') {
    return { heading: `What this worktree changes from ${notice.main}`, ...mismatchFileLines(mismatch) }
  }
  if (target === 'main' && notice.reason === 'approval_stale') {
    return { heading: `What changed in ${notice.main} since you approved it`, ...mismatchFileLines(mismatch) }
  }
  return null
}

/**
 * The entry a review of `target` is made from: the entry itself, or the main folder's review. Main's
 * review exists only while the daemon sent a complete one AND approving main is something this
 * state offers; otherwise null, and nothing about the worktree stands in for it.
 */
export function folderTrustReviewEntry(entry: FolderTrustEntry, target: FolderTrustReviewTarget): FolderTrustEntry | null {
  if (target === 'self') return entry
  return folderTrustCopyNotice(entry)?.mainAction ? folderTrustMainReviewEntry(entry) : null
}

/** What to say when main's review is no longer there to approve. */
export function folderTrustMainGoneText(entry: FolderTrustEntry, ownPath?: string): string {
  const main = entry.copyOf ? folderTrustPathLabel(entry.copyOf, ownPath) : 'The main folder'
  return `${main}'s state changed, so it can't be approved from here now. Close this and look again.`
}

/**
 * What identifies the reviewed snapshot: the digest and the copy digest (and, for the main folder,
 * which folder). An approval is sent only while this is the same for the review on screen and the
 * latest state; a change blocks it until the new review is seen.
 */
function reviewKey(entry: FolderTrustEntry, target: FolderTrustReviewTarget): string | null {
  const view = folderTrustReviewEntry(entry, target)
  if (!view) return null
  return JSON.stringify([view.digest ?? null, view.copyDigest ?? null, target === 'main' ? entry.mainReview?.path ?? null : null])
}

/** Whether the latest state differs from the reviewed snapshot (for the same target). */
export function folderTrustReviewChanged(snapshot: FolderTrustEntry, target: FolderTrustReviewTarget, latest: FolderTrustEntry): boolean {
  return reviewKey(snapshot, target) !== reviewKey(latest, target)
}

/**
 * The approval for exactly the review of `target` in `source`: its digest, its copy digest when it
 * has one, and the target. An approval for main is built only from main's own review; null when
 * there is none (or no digest), so nothing else can be sent in its place.
 */
export function folderTrustApprovalOf(
  source: FolderTrustEntry,
  target: FolderTrustReviewTarget,
): { digest: string; options: FolderTrustRequestOptions } | null {
  const review = folderTrustReviewEntry(source, target)
  if (!review || !review.digest) return null
  return {
    digest: review.digest,
    options: {
      ...(review.copyDigest ? { copyDigest: review.copyDigest } : {}),
      ...(target === 'main' ? { target: 'main' as const } : {}),
    },
  }
}

/** Text of one review: its title, the approving button, and the warning. */
export function folderTrustReviewText(
  entry: FolderTrustEntry,
  target: FolderTrustReviewTarget,
  ownPath?: string,
): { title: string; confirmLabel: string; warning: string } {
  const notice = folderTrustCopyNotice(entry, ownPath)
  if (target === 'main' && notice) {
    const again = notice.reason === 'approval_stale' || notice.reason === 'policy_old'
    // Promise matching worktrees only when none of them is refused for what it contains.
    const refused = (entry.mainReview?.copySummary?.copyRefusals?.length ?? 0) > 0
    return {
      title: `Trust ${notice.main}'s project settings?`,
      confirmLabel: again ? `Approve ${notice.main} again` : `Approve ${notice.main}`,
      warning: `Approving ${notice.main} lets these settings run, along with the code they point to.${refused ? '' : ' Its matching worktrees are then trusted too.'}`,
    }
  }
  if (notice) {
    return {
      title: "Trust this worktree's project settings?",
      confirmLabel: notice.trustLabel,
      warning: 'Trusting this worktree lets these settings run, along with the code they point to.',
    }
  }
  return {
    title: "Trust this folder's project settings?",
    confirmLabel: 'Trust this folder',
    warning: 'Trusting this folder lets these settings run, along with the code they point to.',
  }
}

const COPY_GROUP_NOUNS: ReadonlyArray<readonly [string, string, string]> = [
  ['claude', 'Claude file', 'Claude files'],
  ['instructions', 'instruction file', 'instruction files'],
  ['mcp', 'MCP file', 'MCP files'],
  ['imports', 'import', 'imports'],
]

const COPY_REFUSAL_WORDS: Record<string, string> = {
  runs_commands: 'runs commands (hooks, plugins or MCP servers)',
  unverifiable: 'has a setting that Chroxy cannot check',
  scan_error: 'could not be checked',
  linked_git: 'uses a link for its .git, so its worktrees cannot share this approval',
}

/** An instruction or rules file whose import or header could not be checked says so by what it is. */
function refusalWords(reason: string, path: string | undefined): string {
  // The checkout itself (no file extension) whose path is not in standard Unicode (NFC) form: Claude would
  // open another spelling of it, which cannot be compared.
  if (reason === 'unverifiable' && path && path.normalize('NFC') !== path && !/\.[A-Za-z0-9]+$/.test(path)) {
    return 'is a folder whose name Chroxy cannot check, because its Unicode spelling is not the standard one'
  }
  if (reason === 'unverifiable' && path && /\.md$/i.test(path)) return 'has content that Chroxy cannot check, such as an import'
  return COPY_REFUSAL_WORDS[reason] ?? 'cannot be shared with worktrees'
}

/**
 * Whether the review's worktree refusals include commands. The summary's "No commands found" must not
 * be shown beside that: a repo that runs commands for its worktrees is not one with no commands.
 */
export function folderTrustCopyRunsCommands(review: FolderTrustEntry): boolean {
  const refusals = review.copySummary?.copyRefusals
  return Array.isArray(refusals) && refusals.some((r) => r.reason === 'runs_commands')
}

/**
 * What the copy digest of a review covers, in plain words, or null (nothing from an older server, and
 * nothing in a worktree's own review). `counts` is the compared set by group; `refusals` has one line
 * per reason with its path; `note` says those worktrees still need their own approval.
 */
export function folderTrustCopyCoverage(
  review: FolderTrustEntry,
  target: FolderTrustReviewTarget,
): { counts: string | null; refusals: string[]; note: string | null } | null {
  if (target === 'self' && review.copyOf) return null
  const summary = review.copySummary
  if (!summary) return null
  const parts = COPY_GROUP_NOUNS.flatMap(([key, one, many]) => {
    const n = summary.counts?.[key]
    return typeof n === 'number' ? [`${n} ${n === 1 ? one : many}`] : []
  })
  const copyRefusals = Array.isArray(summary.copyRefusals) ? summary.copyRefusals : []
  // No worktree of such a folder is ever compared with it.
  const compared = parts.length > 0 && !copyRefusals.some((r) => r.reason === 'linked_git')
  const refusals = copyRefusals.map((r) => {
    const why = refusalWords(r.reason, r.path)
    return r.path ? `${r.path} ${why}` : `This folder ${why}`
  })
  return {
    counts: compared ? `Its worktrees are compared on ${parts.join(', ')}.` : null,
    refusals,
    note: refusals.length > 0 ? 'Its worktrees will still need their own approval.' : null,
  }
}

const DIRECT_WORKTREES_SHOWN = 3

/** After stopping trust in a main folder: which worktrees keep their own approval (one per line), or null. */
export function folderTrustDirectWorktreesText(paths: readonly string[] | undefined): string | null {
  if (!Array.isArray(paths) || paths.length === 0) return null
  const lead = paths.length === 1 ? '1 worktree keeps its own approval:' : `${paths.length} worktrees keep their own approval:`
  const lines = paths.slice(0, DIRECT_WORKTREES_SHOWN)
  const more = paths.length - DIRECT_WORKTREES_SHOWN
  return [lead, ...lines, ...(more > 0 ? [`and ${more} more`] : [])].join('\n')
}

/**
 * The note a session keeps after its main folder's trust was stopped. It belongs to the state the
 * session was in right after the change (`baseline`, taken from the first state frame that follows):
 * a later frame with another status or `via` ends it.
 */
export interface FolderTrustNotice {
  text: string
  baseline: { status: string; via: string | null } | null
}

export function folderTrustNoticeFromReply(directWorktrees: readonly string[] | undefined): FolderTrustNotice | null {
  const text = folderTrustDirectWorktreesText(directWorktrees)
  return text ? { text, baseline: null } : null
}

/** The notice after a state frame: kept while the state is the one it was made for, else dropped. */
export function folderTrustNoticeAfterFrame(notice: FolderTrustNotice | null | undefined, entry: FolderTrustEntry): FolderTrustNotice | null {
  if (!notice) return null
  const now = { status: entry.status, via: entry.via ?? null }
  if (notice.baseline === null) return { ...notice, baseline: now }
  return notice.baseline.status === now.status && notice.baseline.via === now.via ? notice : null
}

/** What a trusted worktree's "Stop trusting" buttons say, or null for an ordinary trusted folder. */
export function folderTrustCopyUntrustLabels(entry: FolderTrustEntry, ownPath?: string): {
  worktree: string
  main: string
  mainAria: string
} | null {
  if (folderTrustCopyTrustedText(entry) === null || !entry.copyOf) return null
  const main = folderTrustPathLabel(entry.copyOf, ownPath)
  return { worktree: 'Stop trusting this worktree', main: `Stop trusting ${main}`, mainAria: `Stop trusting ${main}, main folder ${entry.copyOf}` }
}

/** Whether a dialog's action buttons should stack (full width, text wrapping) instead of sharing a row. */
export function folderTrustStackActions(labels: readonly string[]): boolean {
  return labels.length > 2 || labels.some((l) => l.length > 18)
}
