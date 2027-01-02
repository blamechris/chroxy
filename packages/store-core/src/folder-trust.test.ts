import { describe, it, expect } from 'vitest'
import { FOLDER_TRUST_WARNING_PREFIX, folderTrustMoreProblemsWarning, type ServerFolderTrustStateMessage } from '@chroxy/protocol'
import {
  FOLDER_TRUST_FALLBACK_ERROR,
  folderTrustEntryFromFrame,
  findFolderTrustReplySession,
  findFolderTrustErrorSession,
  buildFolderTrustRequest,
  folderTrustAppliesFromText,
  folderTrustMcpCommandLine,
  folderTrustCountsText,
  folderTrustHasFileCounts,
  canTrustFolderSnapshot,
  folderTrustReadOnlyReason,
  folderTrustSplitWarnings,
  folderTrustTooLargeOnly,
  folderTrustPathLabel,
  folderTrustCopyTrustedText,
  folderTrustMainReviewEntry,
  folderTrustCopyNotice,
  folderTrustReviewFiles,
  folderTrustReviewEntry,
  folderTrustReviewChanged,
  folderTrustApprovalOf,
  folderTrustReviewText,
  folderTrustCopyRunsCommands,
  folderTrustDirectWorktreesText,
  folderTrustCopyUntrustLabels,
  folderTrustMainGoneText,
  folderTrustCopyCoverage,
  folderTrustStackActions,
  folderTrustNoticeFromReply,
  folderTrustNoticeAfterFrame,
  type FolderTrustEntry,
} from './folder-trust'

const DIGEST = 'a'.repeat(64)
const summary = (over: Record<string, unknown> = {}): NonNullable<FolderTrustEntry['summary']> => ({
  files: [], mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [],
  counts: { agents: 0, skills: 0, commands: 0 }, warnings: [],
  hasCommandBearingFiles: false, untrustable: false, ...over,
})

describe('folderTrustEntryFromFrame', () => {
  it('drops type and sessionId and keeps the rest', () => {
    const frame = { type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', digest: DIGEST, appliesFrom: 'next_turn', launchedWithProject: true } as ServerFolderTrustStateMessage
    expect(folderTrustEntryFromFrame(frame)).toEqual({
      sessionId: 's1',
      entry: { status: 'untrusted', digest: DIGEST, appliesFrom: 'next_turn', launchedWithProject: true },
    })
  })
  it('returns null for an empty or non-string session id', () => {
    expect(folderTrustEntryFromFrame({ type: 'folder_trust_state', sessionId: '', status: 'trusted', appliesFrom: 'n/a' } as ServerFolderTrustStateMessage)).toBeNull()
    expect(folderTrustEntryFromFrame({ type: 'folder_trust_state', sessionId: 5, status: 'trusted', appliesFrom: 'n/a' } as unknown as ServerFolderTrustStateMessage)).toBeNull()
  })
})

describe('findFolderTrustReplySession', () => {
  const pending = { a: 'req-a', b: 'req-b' }
  it('matches by requestId', () => {
    expect(findFolderTrustReplySession(pending, { requestId: 'req-b', sessionId: 'a' })).toBe('b')
  })
  it('returns null when a requestId matches nothing, even if the session is pending', () => {
    expect(findFolderTrustReplySession(pending, { requestId: 'stale', sessionId: 'a' })).toBeNull()
  })
  it('falls back to the named session without a requestId', () => {
    expect(findFolderTrustReplySession(pending, { sessionId: 'a' })).toBe('a')
    expect(findFolderTrustReplySession({}, { sessionId: 'zzz' })).toBe('zzz')
  })
  it('treats an empty requestId as absent', () => {
    expect(findFolderTrustReplySession(pending, { requestId: '', sessionId: 'b' })).toBe('b')
  })
  it('returns null with neither requestId nor a usable session', () => {
    expect(findFolderTrustReplySession(pending, {})).toBeNull()
    expect(findFolderTrustReplySession(pending, { sessionId: '' })).toBeNull()
  })
})

describe('findFolderTrustErrorSession', () => {
  const pending = { a: 'req-a' }
  it('matches the pending request whatever the code', () => {
    expect(findFolderTrustErrorSession(pending, { requestId: 'req-a', code: 'INVALID_MESSAGE' })).toBe('a')
  })
  it('prefers the pending request over the frame session', () => {
    expect(findFolderTrustErrorSession(pending, { requestId: 'req-a', code: 'FOLDER_TRUST_FORBIDDEN', sessionId: 'other' })).toBe('a')
  })
  it('falls back to the frame session for a FOLDER_TRUST_ code when the requestId matches nothing', () => {
    expect(findFolderTrustErrorSession(pending, { requestId: 'nope', code: 'FOLDER_TRUST_CHANGED', sessionId: 's9' })).toBe('s9')
  })
  it('ignores an unmatched requestId on a non-trust code', () => {
    expect(findFolderTrustErrorSession(pending, { requestId: 'nope', code: 'INVALID_MESSAGE', sessionId: 's9' })).toBeNull()
  })
  it('without a requestId, names the session only for a FOLDER_TRUST_ code', () => {
    expect(findFolderTrustErrorSession(pending, { code: 'FOLDER_TRUST_FORBIDDEN', sessionId: 's9' })).toBe('s9')
    expect(findFolderTrustErrorSession(pending, { code: 'SOMETHING_ELSE', sessionId: 's9' })).toBeNull()
  })
  it('returns null for a trust code that names no session, or has no code', () => {
    expect(findFolderTrustErrorSession(pending, { code: 'FOLDER_TRUST_FORBIDDEN' })).toBeNull()
    expect(findFolderTrustErrorSession(pending, { sessionId: 's9' })).toBeNull()
    expect(findFolderTrustErrorSession(pending, {})).toBeNull()
  })
})

describe('buildFolderTrustRequest', () => {
  it('builds a trust request with the digest', () => {
    expect(buildFolderTrustRequest('trust_folder', 's1', 'r1', DIGEST)).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: 'r1', digest: DIGEST })
  })
  it('refuses a trust request without a digest or session', () => {
    expect(buildFolderTrustRequest('trust_folder', 's1', 'r1')).toBeNull()
    expect(buildFolderTrustRequest('trust_folder', 's1', 'r1', '')).toBeNull()
    expect(buildFolderTrustRequest('trust_folder', '', 'r1', DIGEST)).toBeNull()
  })
  it('builds an untrust request without a digest, even if one is passed', () => {
    expect(buildFolderTrustRequest('untrust_folder', 's1', 'r1', DIGEST)).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: 'r1' })
  })
  it('refuses an untrust request without a session', () => {
    expect(buildFolderTrustRequest('untrust_folder', '', 'r1')).toBeNull()
  })
})

describe('display helpers', () => {
  it('appliesFrom text', () => {
    expect(folderTrustAppliesFromText('next_turn')).toBe('Applies from the next turn')
    expect(folderTrustAppliesFromText('restart')).toBe('Restart the session to apply')
    expect(folderTrustAppliesFromText('n/a')).toBeNull()
  })
  it('mcp command line falls back command -> url -> type and appends args', () => {
    expect(folderTrustMcpCommandLine({ file: 'f', name: 'n', command: 'npx', args: ['-y', 'x'] })).toBe('npx -y x')
    expect(folderTrustMcpCommandLine({ file: 'f', name: 'n', url: 'https://h/mcp', type: 'http' })).toBe('https://h/mcp')
    expect(folderTrustMcpCommandLine({ file: 'f', name: 'n', type: 'sse' })).toBe('sse')
    expect(folderTrustMcpCommandLine({ file: 'f', name: 'n' })).toBe('')
  })
  it('counts sentence uses singular for exactly one', () => {
    expect(folderTrustCountsText({ agents: 1, skills: 2, commands: 0 })).toBe('1 agent file, 2 skill files, 0 command files')
  })
  it('hasFileCounts is true when any count is positive', () => {
    expect(folderTrustHasFileCounts({ agents: 0, skills: 0, commands: 0 })).toBe(false)
    expect(folderTrustHasFileCounts({ agents: 0, skills: 0, commands: 1 })).toBe(true)
  })
  it('canTrustFolderSnapshot needs summary, digest and a trustable folder', () => {
    const base = { status: 'untrusted', appliesFrom: 'next_turn' } as const
    expect(canTrustFolderSnapshot({ ...base, summary: summary(), digest: DIGEST })).toBe(true)
    expect(canTrustFolderSnapshot({ ...base, summary: summary() })).toBe(false)
    expect(canTrustFolderSnapshot({ ...base, digest: DIGEST })).toBe(false)
    expect(canTrustFolderSnapshot({ ...base, summary: summary({ untrustable: true }), digest: DIGEST })).toBe(false)
  })
  it('exposes the fallback error text', () => {
    expect(FOLDER_TRUST_FALLBACK_ERROR).toBe('The trust change could not be applied')
  })
})

describe('folderTrustReadOnlyReason', () => {
  const full = (over: Record<string, unknown> = {}): FolderTrustEntry => ({ status: 'untrusted', summary: summary(over), digest: DIGEST, appliesFrom: 'restart' })
  it('is null when the snapshot can be trusted', () => {
    expect(folderTrustReadOnlyReason(full())).toBeNull()
  })
  it('is "incomplete" for a summary that could not be reviewed completely', () => {
    expect(folderTrustReadOnlyReason(full({ untrustable: true }))).toBe('incomplete')
  })
  it('is "owner_only" without a summary or without a digest (a session-bound client)', () => {
    expect(folderTrustReadOnlyReason({ status: 'untrusted', appliesFrom: 'restart' })).toBe('owner_only')
    expect(folderTrustReadOnlyReason({ status: 'untrusted', summary: summary(), appliesFrom: 'restart' })).toBe('owner_only')
  })
  it('is null exactly when canTrustFolderSnapshot is true', () => {
    const entries: FolderTrustEntry[] = [
      full(), full({ untrustable: true }), { status: 'untrusted', appliesFrom: 'restart' },
      { status: 'untrusted', summary: summary(), appliesFrom: 'restart' },
      { status: 'untrusted', digest: DIGEST, appliesFrom: 'restart' },
    ]
    for (const e of entries) expect(folderTrustReadOnlyReason(e) === null).toBe(canTrustFolderSnapshot(e))
  })
})

describe('folderTrustSplitWarnings', () => {
  const warnings = [
    'Cannot review this folder: /p/x: not a regular file',
    'This folder is too large to review (more than 20000 directories)',
    '3 more problems not shown',
    'This folder could not be reviewed',
    'This folder is not trusted',
    '/p/.mcp.json: not valid JSON',
    '10 more MCP servers not shown',
    'Folder tree too large to scan fully: nested skills beyond 5000 directories are not covered',
  ]
  it('separates the reasons the review is incomplete from the notes', () => {
    expect(folderTrustSplitWarnings(summary({ untrustable: true, warnings }))).toEqual({
      blocking: warnings.slice(0, 5),
      notes: warnings.slice(5),
    })
  })
  it('treats every warning as a note when the summary is reviewable', () => {
    expect(folderTrustSplitWarnings(summary({ untrustable: false, warnings }))).toEqual({ blocking: [], notes: warnings })
  })
  it('treats every warning the daemon builds from the shared module as blocking (#9516)', () => {
    const built = [
      ...Object.values(FOLDER_TRUST_WARNING_PREFIX).map((p) => `${p}: /p/x: detail`),
      ...Object.values(FOLDER_TRUST_WARNING_PREFIX).map((p) => p),
      folderTrustMoreProblemsWarning(7),
    ]
    expect(folderTrustSplitWarnings(summary({ untrustable: true, warnings: built }))).toEqual({ blocking: built, notes: [] })
  })
})

describe('folderTrustTooLargeOnly', () => {
  const big = (what: string) => `${FOLDER_TRUST_WARNING_PREFIX.tooLarge} (more than ${what})`
  it('is true for one or two too-large notes', () => {
    expect(folderTrustTooLargeOnly([big('2000 settings files')])).toBe(true)
    expect(folderTrustTooLargeOnly([big('200000 entries'), big('32 MB of settings files')])).toBe(true)
  })
  it('is false for an empty list', () => {
    expect(folderTrustTooLargeOnly([])).toBe(false)
  })
  it('is false when any other reason is present', () => {
    expect(folderTrustTooLargeOnly([big('2000 settings files'), 'Cannot review this folder: /p/x: not a regular file'])).toBe(false)
  })
  it('is false with a "more problems not shown" line, whose hidden reasons are unknown', () => {
    expect(folderTrustTooLargeOnly([big('2000 settings files'), folderTrustMoreProblemsWarning(3)])).toBe(false)
  })
})

// --- worktrees that share their main folder's approval (#10311) ---

const COPY_DIGEST = 'c'.repeat(64)
const MAIN_DIGEST = 'd'.repeat(64)
const MAIN_COPY_DIGEST = 'e'.repeat(64)
const MAIN = '/Users/me/Projects/chroxy'
const copySummary = (copyRefusals: { reason: string }[] = []) => ({ counts: {}, copyRefusals })
const mainReview = (over: Record<string, unknown> = {}) => ({
  path: MAIN, digest: MAIN_DIGEST, copyDigest: MAIN_COPY_DIGEST, summary: summary(), copySummary: copySummary(), ...over,
})
const worktree = (
  reason: string,
  over: Partial<FolderTrustEntry> & { files?: { ns: 'rel'; path: string; change: 'changed' }[]; count?: number } = {},
): FolderTrustEntry => {
  const { files = [], count = files.length, ...rest } = over
  return {
    status: 'untrusted', appliesFrom: 'next_turn', summary: summary(), digest: DIGEST, copyDigest: COPY_DIGEST,
    copyOf: MAIN, copyMismatch: { reason, files, count } as FolderTrustEntry['copyMismatch'], mainReview: mainReview(),
    ...rest,
  } as FolderTrustEntry
}
const file = (path: string) => ({ ns: 'rel' as const, path, change: 'changed' as const })

describe('buildFolderTrustRequest with copy fields', () => {
  it('sends the copy digest of the same review, and omits it when the review had none', () => {
    expect(buildFolderTrustRequest('trust_folder', 's1', 'r1', DIGEST, { copyDigest: COPY_DIGEST }))
      .toEqual({ type: 'trust_folder', sessionId: 's1', requestId: 'r1', digest: DIGEST, copyDigest: COPY_DIGEST })
    expect(buildFolderTrustRequest('trust_folder', 's1', 'r1', DIGEST, {})).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: 'r1', digest: DIGEST })
  })
  it('targets the main folder with its own digest pair and never carries a path', () => {
    const msg = buildFolderTrustRequest('trust_folder', 's1', 'r1', MAIN_DIGEST, { target: 'main', copyDigest: MAIN_COPY_DIGEST })
    expect(msg).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: 'r1', digest: MAIN_DIGEST, copyDigest: MAIN_COPY_DIGEST, target: 'main' })
    expect(Object.keys(msg as object).some((k) => /path|cwd|folder$/i.test(k))).toBe(false)
  })
  it('carries the untrust scope and target, and nothing for an old-style untrust', () => {
    expect(buildFolderTrustRequest('untrust_folder', 's1', 'r1', undefined, { scope: 'copy' })).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: 'r1', scope: 'copy' })
    expect(buildFolderTrustRequest('untrust_folder', 's1', 'r1', undefined, { scope: 'main', target: 'main' })).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: 'r1', scope: 'main', target: 'main' })
    expect(buildFolderTrustRequest('untrust_folder', 's1', 'r1')).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: 'r1' })
  })
})

describe('folderTrustCopyTrustedText', () => {
  const trusted = (over: Partial<FolderTrustEntry> = {}): FolderTrustEntry =>
    ({ status: 'trusted', appliesFrom: 'next_turn', via: 'copy', copyOf: MAIN, approvedAt: '2026-12-31T12:00:00.000Z', ...over }) as FolderTrustEntry
  it('names the main folder and the approval date', () => {
    expect(folderTrustCopyTrustedText(trusted())).toBe('Trusted: matches chroxy (approved 2026-12-31)')
  })
  it("shows the reader's own day early and late in it", () => {
    for (const at of [new Date(2026, 11, 31, 0, 30), new Date(2026, 11, 31, 23, 30)]) {
      expect(folderTrustCopyTrustedText(trusted({ approvedAt: at.toISOString() }))).toBe('Trusted: matches chroxy (approved 2026-12-31)')
    }
  })
  it('drops the date when it is missing or unreadable', () => {
    expect(folderTrustCopyTrustedText(trusted({ approvedAt: undefined }))).toBe('Trusted: matches chroxy')
    expect(folderTrustCopyTrustedText(trusted({ approvedAt: 'not a date' }))).toBe('Trusted: matches chroxy')
  })
  it('is null for direct trust, an older daemon, an unknown via, or an untrusted folder', () => {
    expect(folderTrustCopyTrustedText(trusted({ via: 'direct' }))).toBeNull()
    expect(folderTrustCopyTrustedText({ status: 'trusted', appliesFrom: 'next_turn' })).toBeNull()
    expect(folderTrustCopyTrustedText(trusted({ via: 'future' as 'copy' }))).toBeNull()
    expect(folderTrustCopyTrustedText(trusted({ copyOf: undefined }))).toBeNull()
    expect(folderTrustCopyTrustedText(trusted({ status: 'untrusted' }))).toBeNull()
  })
  it('names both stop-trusting actions, with the full path in the main one', () => {
    expect(folderTrustCopyUntrustLabels(trusted())).toEqual({
      worktree: 'Stop trusting this worktree', main: 'Stop trusting chroxy', mainAria: `Stop trusting chroxy, main folder ${MAIN}`,
    })
    expect(folderTrustCopyUntrustLabels({ status: 'trusted', appliesFrom: 'next_turn' })).toBeNull()
  })
})

describe('folderTrustPathLabel', () => {
  it('takes the last segment of either separator style', () => {
    expect(folderTrustPathLabel('/a/b/main/')).toBe('main')
    expect(folderTrustPathLabel('C:\\a\\main')).toBe('main')
    expect(folderTrustPathLabel('/')).toBe('/')
  })
})

describe('folderTrustCopyNotice, by reason', () => {
  it('copy_differs names one file and counts the rest, and offers only the worktree', () => {
    const n = folderTrustCopyNotice(worktree('copy_differs', { files: [file('CLAUDE.md'), file('a.md')], count: 5 }))
    expect(n?.text).toBe('Not trusted: this worktree changes CLAUDE.md and 4 more')
    expect(n?.trustLabel).toBe('Trust this worktree')
    expect(n?.mainAction).toBeNull()
  })
  it('copy_differs with a single file says no "more"', () => {
    expect(folderTrustCopyNotice(worktree('copy_differs', { files: [file('CLAUDE.md')] }))?.text).toBe('Not trusted: this worktree changes CLAUDE.md')
  })
  it('copy_differs with no file list still says the worktree differs', () => {
    expect(folderTrustCopyNotice(worktree('copy_differs'))?.text).toBe('Not trusted: this worktree differs from chroxy')
  })
  it('approval_stale offers approving main again and trusting the worktree', () => {
    const n = folderTrustCopyNotice(worktree('approval_stale'))
    expect(n?.text).toBe("Not trusted: chroxy's rules changed since you approved them.")
    expect(n?.mainAction).toEqual({ label: 'Approve chroxy again' })
    expect(n?.trustLabel).toBe('Trust this worktree')
  })
  it('policy_old says to approve main again once', () => {
    const n = folderTrustCopyNotice(worktree('policy_old'))
    expect(n?.text).toBe("Not trusted: chroxy's approval does not cover worktrees yet. Approve chroxy again once to include them.")
    expect(n?.mainAction).toEqual({ label: 'Approve chroxy again' })
  })
  it('main_untrusted offers reviewing main', () => {
    const n = folderTrustCopyNotice(worktree('main_untrusted'))
    expect(n?.text).toBe('Not trusted: chroxy is not trusted. Review and approve it to include its worktrees.')
    expect(n?.mainAction).toEqual({ label: 'Review chroxy' })
  })
  it.each([
    ['runs_commands', "Not trusted automatically: this repo's settings run commands (hooks or MCP servers)."],
    ['unverifiable', 'Not trusted automatically: this repo has a setting that Chroxy cannot check.'],
  ])('%s never offers approving main, which cannot help', (reason, text) => {
    const n = folderTrustCopyNotice(worktree(reason))
    expect(n?.text).toBe(text)
    expect(n?.mainAction).toBeNull()
    expect(n?.trustLabel).toBe('Trust this worktree')
  })
  it('denied says so and offers Trust again', () => {
    const n = folderTrustCopyNotice(worktree('denied'))
    expect(n?.text).toBe('You stopped trusting this worktree.')
    expect(n?.trustLabel).toBe('Trust again')
    expect(n?.mainAction).toBeNull()
  })
  it('scan_error says it could not be checked', () => {
    const n = folderTrustCopyNotice(worktree('scan_error'))
    expect(n?.text).toBe('Not trusted: this worktree could not be checked.')
    expect(n?.mainAction).toBeNull()
  })
  it('offers no main action without a complete main review, or with one that cannot be approved', () => {
    expect(folderTrustCopyNotice(worktree('approval_stale', { mainReview: undefined }))?.mainAction).toBeNull()
    expect(folderTrustCopyNotice(worktree('approval_stale', { mainReview: mainReview({ summary: summary({ untrustable: true }) }) as FolderTrustEntry['mainReview'] }))?.mainAction).toBeNull()
  })
})

describe('dead ends and short names', () => {
  it.each(['approval_stale', 'policy_old', 'main_untrusted'])('%s tells the owner where to approve main when it cannot be approved from here', (reason) => {
    const gone = folderTrustCopyNotice(worktree(reason, { mainReview: undefined }))
    expect(gone?.mainAction).toBeNull()
    expect(gone?.text.endsWith(' Open a session in chroxy to approve it.')).toBe(true)
    const unapprovable = folderTrustCopyNotice(worktree(reason, { mainReview: mainReview({ summary: summary({ untrustable: true }) }) as FolderTrustEntry['mainReview'] }))
    expect(unapprovable?.text.endsWith(' chroxy could not be reviewed completely, so it cannot be approved from here.')).toBe(true)
    expect(unapprovable?.text).not.toContain('Open a session in')
    expect(folderTrustCopyNotice(worktree(reason))?.text).not.toContain('Open a session in')
  })
  it('other reasons never say it', () => {
    for (const reason of ['copy_differs', 'runs_commands', 'denied', 'scan_error']) {
      expect(folderTrustCopyNotice(worktree(reason, { mainReview: undefined }))?.text, reason).not.toContain('Open a session in')
    }
  })
  it('uses two segments of main when both folders end the same', () => {
    expect(folderTrustPathLabel('/a/work/app', '/b/trees/app')).toBe('work/app')
    expect(folderTrustPathLabel('/a/work/app', '/b/trees/other')).toBe('app')
    expect(folderTrustPathLabel('/app', '/b/app')).toBe('app')
    const trusted = { status: 'trusted', appliesFrom: 'next_turn', via: 'copy', copyOf: '/a/work/app' } as FolderTrustEntry
    expect(folderTrustCopyTrustedText(trusted, '/b/app')).toBe('Trusted: matches work/app')
    expect(folderTrustCopyUntrustLabels(trusted, '/b/app')).toEqual({
      worktree: 'Stop trusting this worktree', main: 'Stop trusting work/app', mainAria: 'Stop trusting work/app, main folder /a/work/app',
    })
    expect(folderTrustCopyNotice(worktree('approval_stale', { copyOf: '/a/work/app' }), '/b/app')?.mainAction?.label).toBe('Approve work/app again')
  })
  it('says plainly that main can no longer be reviewed', () => {
    expect(folderTrustMainGoneText(worktree('approval_stale'))).toBe("chroxy's state changed, so it can't be approved from here now. Close this and look again.")
    expect(folderTrustMainGoneText({ status: 'untrusted', appliesFrom: 'next_turn' })).toBe("The main folder's state changed, so it can't be approved from here now. Close this and look again.")
  })
})

describe('the note after stopping trust in main', () => {
  const entry = (status: 'trusted' | 'untrusted', via?: 'copy' | 'direct'): FolderTrustEntry => ({ status, appliesFrom: 'next_turn', ...(via ? { via } : {}) })
  it('is made only when worktrees are listed', () => {
    expect(folderTrustNoticeFromReply([])).toBeNull()
    expect(folderTrustNoticeFromReply(['/w/a'])).toEqual({ text: '1 worktree keeps its own approval:\n/w/a', baseline: null })
  })
  it('survives the frame that follows the change and frames of the same state', () => {
    const n = folderTrustNoticeFromReply(['/w/a'])
    const first = folderTrustNoticeAfterFrame(n, entry('untrusted'))
    expect(first?.baseline).toEqual({ status: 'untrusted', via: null })
    expect(folderTrustNoticeAfterFrame(first, entry('untrusted'))).toBe(first)
  })
  it('ends when the status or via changes afterwards', () => {
    const first = folderTrustNoticeAfterFrame(folderTrustNoticeFromReply(['/w/a']), entry('untrusted'))
    expect(folderTrustNoticeAfterFrame(first, entry('trusted'))).toBeNull()
    expect(folderTrustNoticeAfterFrame(first, entry('untrusted', 'copy'))).toBeNull()
    expect(folderTrustNoticeAfterFrame(null, entry('trusted'))).toBeNull()
  })
})

describe('folderTrustCopyNotice, older servers and unknown input', () => {
  it('is null without copyOf, whatever the reason', () => {
    for (const reason of ['copy_differs', 'denied', 'not_a_worktree', 'runs_commands']) {
      expect(folderTrustCopyNotice(worktree(reason, { copyOf: undefined }))).toBeNull()
    }
  })
  it('is null for not_a_worktree even with copyOf', () => {
    expect(folderTrustCopyNotice(worktree('not_a_worktree'))).toBeNull()
  })
  it('is null for a reason this client does not know', () => {
    expect(folderTrustCopyNotice(worktree('some_future_reason'))).toBeNull()
  })
  it('is null for an entry from an older server and for a trusted folder', () => {
    expect(folderTrustCopyNotice({ status: 'untrusted', appliesFrom: 'next_turn', summary: summary(), digest: DIGEST })).toBeNull()
    expect(folderTrustCopyNotice(worktree('copy_differs', { status: 'trusted' }))).toBeNull()
  })
})

describe('reviews of the worktree and of main', () => {
  it('the main review is shaped like an ordinary folder and carries main\'s pair', () => {
    const view = folderTrustMainReviewEntry(worktree('approval_stale'))
    expect(view).toMatchObject({ status: 'untrusted', digest: MAIN_DIGEST, copyDigest: MAIN_COPY_DIGEST })
    expect(view?.copyOf).toBeUndefined()
    expect(folderTrustMainReviewEntry(worktree('approval_stale', { mainReview: undefined }))).toBeNull()
  })
  it('approves exactly the review on screen: its digest, its copy digest, and the target', () => {
    const w = worktree('copy_differs')
    const w2 = worktree('approval_stale')
    expect(folderTrustApprovalOf(w, 'self')).toEqual({ digest: DIGEST, options: { copyDigest: COPY_DIGEST } })
    expect(folderTrustApprovalOf(w2, 'main')).toEqual({ digest: MAIN_DIGEST, options: { copyDigest: MAIN_COPY_DIGEST, target: 'main' } })
  })
  it('omits the copy digest when the review carried none', () => {
    expect(folderTrustApprovalOf({ status: 'untrusted', appliesFrom: 'next_turn', digest: DIGEST }, 'self')).toEqual({ digest: DIGEST, options: {} })
  })
  it('never builds main\'s approval from anything but main\'s review', () => {
    // No main review at all: the worktree's own pair must not stand in for it.
    expect(folderTrustApprovalOf(worktree('approval_stale', { mainReview: undefined }), 'main')).toBeNull()
    expect(folderTrustReviewEntry(worktree('approval_stale', { mainReview: undefined }), 'main')).toBeNull()
    // A review exists but this state does not offer approving main (it cannot help), or it cannot be approved.
    for (const reason of ['runs_commands', 'unverifiable', 'denied', 'copy_differs', 'scan_error']) {
      expect(folderTrustApprovalOf(worktree(reason), 'main'), reason).toBeNull()
    }
    expect(folderTrustApprovalOf(worktree('approval_stale', { mainReview: mainReview({ summary: summary({ untrustable: true }) }) as FolderTrustEntry['mainReview'] }), 'main')).toBeNull()
    expect(folderTrustApprovalOf({ status: 'untrusted', appliesFrom: 'next_turn', digest: DIGEST }, 'main')).toBeNull()
  })
  it('lists changed files in the worktree review for copy_differs only', () => {
    const w = worktree('copy_differs', { files: [file('a.md'), file('b.md')], count: 12 })
    expect(folderTrustReviewFiles(w, 'self')).toEqual({ heading: 'What this worktree changes from chroxy', lines: ['a.md (changed)', 'b.md (changed)'], more: 10 })
    expect(folderTrustReviewFiles(w, 'main')).toBeNull()
  })
  it('lists changed files in main\'s review for approval_stale only', () => {
    const w = worktree('approval_stale', { files: [file('CLAUDE.md')] })
    expect(folderTrustReviewFiles(w, 'main')).toEqual({ heading: 'What changed in chroxy since you approved it', lines: ['CLAUDE.md (changed)'], more: 0 })
    expect(folderTrustReviewFiles(w, 'self')).toBeNull()
  })
  it('review text names the worktree, the main folder, and an ordinary folder as today', () => {
    expect(folderTrustReviewText(worktree('copy_differs'), 'self')).toMatchObject({ title: "Trust this worktree's project settings?", confirmLabel: 'Trust this worktree' })
    expect(folderTrustReviewText(worktree('denied'), 'self').confirmLabel).toBe('Trust again')
    expect(folderTrustReviewText(worktree('approval_stale'), 'main')).toMatchObject({ title: "Trust chroxy's project settings?", confirmLabel: 'Approve chroxy again' })
    expect(folderTrustReviewText(worktree('main_untrusted'), 'main').confirmLabel).toBe('Approve chroxy')
    expect(folderTrustReviewText({ status: 'untrusted', appliesFrom: 'next_turn' }, 'self')).toEqual({
      title: "Trust this folder's project settings?",
      confirmLabel: 'Trust this folder',
      warning: 'Trusting this folder lets these settings run, along with the code they point to.',
    })
  })
})

describe('folderTrustReviewChanged', () => {
  const base = worktree('copy_differs')
  const stale = worktree('approval_stale')
  it('is false for the same snapshot', () => {
    expect(folderTrustReviewChanged(base, 'self', { ...base })).toBe(false)
    expect(folderTrustReviewChanged(base, 'main', { ...base })).toBe(false)
  })
  it('blocks when the digest changes', () => {
    expect(folderTrustReviewChanged(base, 'self', { ...base, digest: 'f'.repeat(64) })).toBe(true)
  })
  it('blocks when only the copy digest changes, or appears, or goes away', () => {
    expect(folderTrustReviewChanged(base, 'self', { ...base, copyDigest: 'f'.repeat(64) })).toBe(true)
    expect(folderTrustReviewChanged({ ...base, copyDigest: undefined }, 'self', base)).toBe(true)
    expect(folderTrustReviewChanged(base, 'self', { ...base, copyDigest: undefined })).toBe(true)
  })
  it('treats an older server (no copy digest on either side) as unchanged', () => {
    const old: FolderTrustEntry = { status: 'untrusted', appliesFrom: 'next_turn', summary: summary(), digest: DIGEST }
    expect(folderTrustReviewChanged(old, 'self', { ...old })).toBe(false)
  })
  it('compares main\'s pair in main\'s review: either half blocks', () => {
    expect(folderTrustReviewChanged(stale, 'main', { ...stale, mainReview: mainReview({ digest: 'f'.repeat(64) }) as FolderTrustEntry['mainReview'] })).toBe(true)
    expect(folderTrustReviewChanged(stale, 'main', { ...stale, mainReview: mainReview({ copyDigest: 'f'.repeat(64) }) as FolderTrustEntry['mainReview'] })).toBe(true)
  })
  it('blocks when main is a different folder, or its review is gone', () => {
    expect(folderTrustReviewChanged(stale, 'main', { ...stale, mainReview: mainReview({ path: '/other' }) as FolderTrustEntry['mainReview'] })).toBe(true)
    expect(folderTrustReviewChanged(stale, 'main', { ...stale, mainReview: undefined })).toBe(true)
  })
  it('ignores main\'s pair in the worktree\'s own review, and the worktree\'s pair in main\'s', () => {
    expect(folderTrustReviewChanged(base, 'self', { ...base, mainReview: mainReview({ digest: 'f'.repeat(64) }) as FolderTrustEntry['mainReview'] })).toBe(false)
    expect(folderTrustReviewChanged(stale, 'main', { ...stale, digest: 'f'.repeat(64), copyDigest: 'f'.repeat(64) })).toBe(false)
  })
})

describe('copy refusals and direct worktrees', () => {
  it('says worktrees still need approval when the copy summary has refusals', () => {
    const review: FolderTrustEntry = { status: 'untrusted', appliesFrom: 'next_turn', copySummary: copySummary([{ reason: 'hooks' }]) }
    expect(folderTrustCopyCoverage(review, 'self')?.note).toBe('Its worktrees will still need their own approval.')
    expect(folderTrustCopyCoverage({ ...review, copySummary: copySummary() }, 'self')?.note).toBeNull()
    expect(folderTrustCopyCoverage({ status: 'untrusted', appliesFrom: 'next_turn' }, 'self')).toBeNull()
  })
  it('says why worktrees cannot match a folder whose .git is a link', () => {
    const c = folderTrustCopyCoverage({ status: 'untrusted', appliesFrom: 'next_turn', copySummary: { counts: { claude: 1 }, copyRefusals: [{ reason: 'linked_git' }] } }, 'self')
    expect(c?.counts).toBeNull()
    expect(c?.refusals).toEqual(['This folder uses a link for its .git, so its worktrees cannot share this approval'])
    expect(c?.note).toBe('Its worktrees will still need their own approval.')
  })
  it('is not shown in a worktree\'s own review, but is in main\'s review', () => {
    const w = worktree('copy_differs', { copySummary: copySummary([{ reason: 'hooks' }]) })
    expect(folderTrustCopyCoverage(w, 'self')).toBeNull()
    expect(folderTrustCopyCoverage(folderTrustMainReviewEntry(worktree('x', { mainReview: mainReview({ copySummary: copySummary([{ reason: 'mcp' }]) }) as FolderTrustEntry['mainReview'] })) as FolderTrustEntry, 'main')?.note).not.toBeNull()
  })
  it('knows when the refusals include commands', () => {
    const of = (reasons: string[]): FolderTrustEntry => ({ status: 'untrusted', appliesFrom: 'next_turn', copySummary: copySummary(reasons.map((reason) => ({ reason }))) })
    expect(folderTrustCopyRunsCommands(of(['unverifiable', 'runs_commands']))).toBe(true)
    expect(folderTrustCopyRunsCommands(of(['unverifiable']))).toBe(false)
    expect(folderTrustCopyRunsCommands(of([]))).toBe(false)
    expect(folderTrustCopyRunsCommands({ status: 'untrusted', appliesFrom: 'next_turn' })).toBe(false)
  })
  it('says a folder whose own path is not in standard Unicode form is that folder', () => {
    const decomposed = '/p/Caf\u0065\u0301'
    const c = folderTrustCopyCoverage({ status: 'untrusted', appliesFrom: 'next_turn', copySummary: { counts: {}, copyRefusals: [
      { reason: 'unverifiable', path: decomposed }, { reason: 'unverifiable', path: `${decomposed}/CLAUDE.md` }, { reason: 'unverifiable', path: '/p/Caf\u00e9' },
    ] } }, 'self')
    expect(c?.refusals).toEqual([
      `${decomposed} is a folder whose name Chroxy cannot check, because its Unicode spelling is not the standard one`,
      `${decomposed}/CLAUDE.md has content that Chroxy cannot check, such as an import`,
      '/p/Caf\u00e9 has a setting that Chroxy cannot check',
    ])
  })
  it('names an instruction file whose import could not be checked, and a settings file separately', () => {
    const c = folderTrustCopyCoverage({ status: 'untrusted', appliesFrom: 'next_turn', copySummary: { counts: {}, copyRefusals: [
      { reason: 'unverifiable', path: '/p/CLAUDE.md' }, { reason: 'unverifiable', path: '/p/.mcp.json' },
    ] } }, 'self')
    expect(c?.refusals).toEqual([
      '/p/CLAUDE.md has content that Chroxy cannot check, such as an import',
      '/p/.mcp.json has a setting that Chroxy cannot check',
    ])
  })
  it('lists the worktrees that keep their own approval', () => {
    expect(folderTrustDirectWorktreesText(undefined)).toBeNull()
    expect(folderTrustDirectWorktreesText([])).toBeNull()
    expect(folderTrustDirectWorktreesText(['/w/a'])).toBe('1 worktree keeps its own approval:\n/w/a')
    expect(folderTrustDirectWorktreesText(['/w/a', '/w/b', '/w/c', '/w/d', '/w/e'])).toBe('5 worktrees keep their own approval:\n/w/a\n/w/b\n/w/c\nand 2 more')
  })
})

describe('what the copy digest covers', () => {
  const plain = (over: Partial<FolderTrustEntry> = {}): FolderTrustEntry => ({ status: 'untrusted', appliesFrom: 'next_turn', ...over })
  const counts = { claude: 3, instructions: 1, mcp: 0, imports: 2 }
  it('counts the compared set by group in plain words', () => {
    expect(folderTrustCopyCoverage(plain({ copySummary: { counts, copyRefusals: [] } }), 'self')).toEqual({
      counts: 'Its worktrees are compared on 3 Claude files, 1 instruction file, 0 MCP files, 2 imports.', refusals: [], note: null,
    })
  })
  it('lists each refusal with its path, plus the approval note', () => {
    const c = folderTrustCopyCoverage(plain({ copySummary: { counts, copyRefusals: [
      { reason: 'runs_commands', path: '/p/.claude/settings.json' }, { reason: 'unverifiable', path: '/p/.mcp.json' }, { reason: 'scan_error' }, { reason: 'novel', path: '/p/x' },
    ] } }), 'self')
    expect(c?.refusals).toEqual([
      '/p/.claude/settings.json runs commands (hooks, plugins or MCP servers)',
      '/p/.mcp.json has a setting that Chroxy cannot check',
      'This folder could not be checked',
      '/p/x cannot be shared with worktrees',
    ])
    expect(c?.note).toBe('Its worktrees will still need their own approval.')
  })
  it('ignores unknown groups, and says nothing for an older server or a worktree\'s own review', () => {
    expect(folderTrustCopyCoverage(plain({ copySummary: { counts: { other: 4 }, copyRefusals: [] } }), 'self')?.counts).toBeNull()
    expect(folderTrustCopyCoverage(plain(), 'self')).toBeNull()
    expect(folderTrustCopyCoverage(worktree('copy_differs', { copySummary: { counts, copyRefusals: [] } }), 'self')).toBeNull()
  })
  it('main\'s review shows it too', () => {
    const w = folderTrustMainReviewEntry(worktree('approval_stale', { mainReview: mainReview({ copySummary: { counts, copyRefusals: [] } }) as FolderTrustEntry['mainReview'] }))
    expect(folderTrustCopyCoverage(w as FolderTrustEntry, 'main')?.counts).toContain('3 Claude files')
  })
})

describe('main\'s approval promise', () => {
  const stale = (copyRefusals: { reason: string }[]) => worktree('approval_stale', { mainReview: mainReview({ copySummary: { counts: {}, copyRefusals } }) as FolderTrustEntry['mainReview'] })
  it('promises matching worktrees only when none is refused', () => {
    expect(folderTrustReviewText(stale([]), 'main').warning).toBe('Approving chroxy lets these settings run, along with the code they point to. Its matching worktrees are then trusted too.')
    expect(folderTrustReviewText(stale([{ reason: 'runs_commands' }]), 'main').warning).toBe('Approving chroxy lets these settings run, along with the code they point to.')
  })
})

describe('folderTrustStackActions', () => {
  it('keeps a short pair in a row and stacks three or long labels', () => {
    expect(folderTrustStackActions(['Cancel', 'Trust this folder'])).toBe(false)
    expect(folderTrustStackActions(['Cancel', 'Stop trusting'])).toBe(false)
    expect(folderTrustStackActions(['Cancel', 'Approve chroxy again', 'Trust this worktree'])).toBe(true)
    expect(folderTrustStackActions(['Cancel', 'Stop trusting this worktree'])).toBe(true)
  })
})
