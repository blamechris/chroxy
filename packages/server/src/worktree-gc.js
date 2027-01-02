import { execFileWithGitConfigSync } from './git-hardening.js'
import { assertHostGitAllowed } from './session-isolation.js'
// Worktree garbage-collector core (#5158).
//
// Reclaims git worktrees that were created + locked by an agent/orchestrator
// (e.g. Claude Code's `.claude/worktrees/agent-XXX`, locked with a reason like
// `claude agent agent-XXX (pid 45492)`) and then orphaned when that process
// died without cleaning up. Such locks survive the process forever, so without
// a reaper they pile up across runs (the issue observed 162 worktrees / ~15 GB
// in one repo).
//
// Safety contract (do NOT relax — these are the guardrails from #5158):
//   - Never `git worktree remove --force`. A worktree with uncommitted /
//     untracked / gitignored content is preserved (skipped), never deleted —
//     `git worktree remove` (no --force) still deletes the whole directory
//     INCLUDING gitignored files (node_modules, build/, a local .env), so the
//     clean check counts ignored entries as not-clean (#5244).
//   - Only auto-unlock locks held by a VERIFIED-DEAD pid. A live pid, or a
//     lock whose reason has no parseable pid, is skipped (could be the user's
//     own deliberate lock).
//   - Never touch the main worktree (the primary checkout).
//   - Removing a worktree only deletes its working directory + admin refs; it
//     never deletes commits or branches. We still log a manifest of what was
//     reclaimed.
//
// This module is pure + dependency-injected (git exec, process.kill, fs) so it
// is fully testable against real temp repos without poking the real home dir.

import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join as joinPath, resolve as resolvePath } from 'node:path'
import { chroxyWorktreeRepoPath } from '@chroxy/protocol/project'
import { GIT } from './git.js'
import { writeDurableFile } from './durable-write.js'

// #5706: age can flag a possibly recycled PID for inspection. Directory mtime
// misses nested and in-place writes, so age alone cannot establish writer exit.
const DEFAULT_MAX_LOCK_AGE_MS = 0

// The removal guard's own runner: a status listing can be large, and a hung git must
// read as "keep" (the throw lands in isClean's / the caller's catch), not stall the
// scheduler. Worktree GC keeps defaultGit (1 MB default buffer, no timeout).
function strictGit(cwd, args) {
  return execFileWithGitConfigSync(GIT, ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })
}

function defaultGit(cwd, args) {
  return execFileWithGitConfigSync(GIT, ['-C', cwd, ...args], { encoding: 'utf8' })
}

/**
 * Existence check for a pid without sending a real signal.
 * Signal 0 only probes for the process; EPERM means it exists but we can't
 * signal it (still alive), ESRCH means it's gone.
 */
export function isPidAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

/**
 * Extract a pid from a worktree lock reason. Handles the agent format
 * `... (pid 45492)` and a looser `pid: 45492` / `pid 45492` fallback.
 * Returns a positive integer or null when no pid is present.
 */
export function parsePid(reason) {
  if (!reason || typeof reason !== 'string') return null
  const m = /\(pid\s+(\d+)\)/i.exec(reason) || /\bpid[\s:=]+(\d+)/i.exec(reason)
  if (!m) return null
  const pid = Number(m[1])
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 * The first entry is always the main worktree. `locked`/`prunable` may carry
 * an inline reason (git >= ~2.36); older git emits the bare keyword, in which
 * case the lock reason is read from the admin file as a fallback.
 */
export function parseWorktreeList(porcelain) {
  const entries = []
  let cur = null
  const flush = () => { if (cur) entries.push(cur) }
  for (const raw of String(porcelain == null ? '' : porcelain).split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.startsWith('worktree ')) {
      flush()
      cur = { path: line.slice('worktree '.length), locked: false, lockReason: '', prunable: false, detached: false }
    } else if (!cur) {
      continue
    } else if (line === 'bare') {
      cur.bare = true
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length)
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length)
    } else if (line === 'detached') {
      cur.detached = true
    } else if (line === 'locked') {
      cur.locked = true
    } else if (line.startsWith('locked ')) {
      cur.locked = true
      cur.lockReason = line.slice('locked '.length)
    } else if (line === 'prunable') {
      cur.prunable = true
    } else if (line.startsWith('prunable ')) {
      cur.prunable = true
      cur.prunableReason = line.slice('prunable '.length)
    }
  }
  flush()
  return entries
}

/**
 * Fallback lock-reason reader for older git that omits the inline reason in
 * porcelain output. A linked worktree's `<path>/.git` is a file containing
 * `gitdir: <maindir>/.git/worktrees/<id>`; the lock reason lives in
 * `<that dir>/locked`. Returns '' when unavailable.
 */
export function readLockReasonFromAdmin(worktreePath, deps = {}) {
  const { exists = existsSync, read = readFileSync } = deps
  try {
    const dotGit = `${worktreePath}/.git`
    if (!exists(dotGit)) return ''
    const pointer = String(read(dotGit, 'utf8')).trim()
    const m = /^gitdir:\s*(.+)$/m.exec(pointer)
    if (!m) return ''
    // git may write the gitdir pointer as a path RELATIVE to the worktree dir
    // (e.g. with extensions.relativeWorktrees); resolve it against worktreePath
    // so we read the right `locked` file rather than one off the cwd.
    const gitdir = m[1].trim()
    const adminDir = isAbsolute(gitdir) ? gitdir : resolvePath(worktreePath, gitdir)
    const lockedFile = `${adminDir}/locked`
    if (!exists(lockedFile)) return ''
    return String(read(lockedFile, 'utf8')).trim()
  } catch {
    return ''
  }
}

/**
 * Decide what to do with every linked worktree of `repoPath`. Returns a plan:
 *   { repo, error?, items: [{ path, action, ... }] }
 * where action is one of:
 *   - 'remove' : dead-pid lock, dir present, clean   → unlock + `worktree remove` (no --force)
 *   - 'prune'  : dir gone (dead-pid lock or unlocked) → unlock if needed + `worktree prune`
 *   - 'skip'   : anything we must not touch (live pid, dirty, no pid, unlocked-present, main)
 *
 * Pure aside from the injected `git`/`kill`/`exists` seams.
 */
export function planRepoGc(repoPath, deps = {}) {
  const {
    git = defaultGit,
    kill = process.kill,
    exists = existsSync,
    readLockReason = (wtPath) => readLockReasonFromAdmin(wtPath),
    // Optional age diagnostic for a live or unverifiable PID.
    now = () => Date.now(),
    mtimeMs = (p) => { try { return statSync(p).mtimeMs } catch { return null } },
    maxLockAgeMs = DEFAULT_MAX_LOCK_AGE_MS,
  } = deps

  let porcelain
  try {
    assertHostGitAllowed(repoPath)
    porcelain = git(repoPath, ['worktree', 'list', '--porcelain'])
  } catch (err) {
    return { repo: repoPath, error: (err && err.message) || String(err), items: [] }
  }

  const entries = parseWorktreeList(porcelain)
  const items = []

  entries.forEach((e, i) => {
    if (i === 0) return // main worktree — never GC the primary checkout
    try { assertHostGitAllowed(e.path) } catch (err) {
      items.push({ path: e.path, action: 'skip', skipReason: err.message })
      return
    }
    if (hasWorktreeRetentionMarker(e.path, deps)) {
      items.push({ path: e.path, action: 'skip', skipReason: 'retention marker present or unreadable' })
      return
    }
    const dirGone = e.prunable || !exists(e.path)
    if (dirGone) {
      const skipReason = pruneBlocker(repoPath, e, deps)
      if (skipReason) {
        items.push({ path: e.path, action: 'skip', skipReason })
        return
      }
    }

    if (e.locked) {
      const reason = e.lockReason || readLockReason(e.path) || ''
      const pid = parsePid(reason)
      if (pid == null) {
        items.push({ path: e.path, action: 'skip', skipReason: 'locked with no pid in reason (not an abandoned agent worktree)', lockReason: reason })
        return
      }
      if (isPidAlive(pid, kill)) {
        const m = maxLockAgeMs > 0 ? mtimeMs(e.path) : null
        const note = m != null && now() - m > maxLockAgeMs ? '; stale age cannot confirm exit' : ''
        items.push({ path: e.path, action: 'skip', skipReason: `possibly locked by a live process (pid ${pid})${note}`, pid, lockReason: reason })
        return
      }
      const pidNote = 'lock held by dead pid'
      if (dirGone) {
        items.push({ path: e.path, action: 'prune', pid, lockReason: reason, reason: `directory gone; ${pidNote}`, locked: true })
        return
      }
      const skipReason = removalBlocker(e.path, deps)
      if (skipReason) {
        items.push({ path: e.path, action: 'skip', skipReason, pid, lockReason: reason })
        return
      }
      items.push({ path: e.path, action: 'remove', pid, lockReason: reason, reason: `clean worktree; ${pidNote}`, locked: true })
      return
    }

    // Not locked.
    if (dirGone) {
      items.push({ path: e.path, action: 'prune', reason: 'directory gone (stale admin ref)', locked: false })
      return
    }
    items.push({ path: e.path, action: 'skip', skipReason: 'present and unlocked (not an abandoned agent worktree)' })
  })

  return { repo: repoPath, items }
}

// `--ignored=matching` lists an ignored DIRECTORY once (a populated node_modules
// is one line, not thousands) while `--untracked-files=all` still enumerates
// every untracked file; any ignored entry at all still reads as not clean.
const STRICT_STATUS_ARGS = ['-c', 'status.showUntrackedFiles=all', 'status', '--porcelain', '--ignored=matching', '--untracked-files=all']

/**
 * `git -C <worktree> status --porcelain --ignored` → clean? null when it can't
 * be run. The `--ignored` flag is load-bearing (#5244): `git worktree remove`
 * (run here WITHOUT --force) deletes the entire worktree directory including
 * gitignored content — node_modules, build artifacts, a local `.env` — so a
 * worktree that reads clean by tracked status alone can still hold precious
 * un-versioned files. Treating any ignored entry (`!! ...`) as not-clean keeps
 * such worktrees in the skip set instead of silently deleting their contents.
 */
function isClean(git, worktreePath, { strict = false } = {}) {
  try {
    assertHostGitAllowed(worktreePath)
    // #9242 (strict): the removal guard must not depend on the user's or repo's git
    // configuration. `status.showUntrackedFiles=no` hides untracked AND ignored
    // entries. Populated submodules are kept by the filesystem check below.
    // Keep the historical status gate in addition to strict checks.
    const args = strict ? STRICT_STATUS_ARGS : ['status', '--porcelain', '--ignored']
    return git(worktreePath, args).trim().length === 0
  } catch {
    return null
  }
}


/**
 * #9242: could removing this worktree lose work? True when its working tree is
 * not clean (tracked edits, untracked files, and gitignored ones — see isClean),
 * when HEAD holds a commit no branch, tag or remote ref reaches (a session
 * worktree is DETACHED, so a commit made in it is reachable from nothing else and
 * `git worktree remove` makes it unreachable), or when either question cannot be
 * answered. Fails SAFE: unknown reads as "has work".
 *
 * Deliberately conservative, and accepted: in a SPARSE checkout every skip-worktree file
 * carries the `S` tag, so such a session always reads as having work and is kept.
 *
 * @param {string} worktreePath
 * @param {{ git?: (cwd: string, args: string[]) => string }} [deps]
 * @returns {boolean}
 */
export function worktreeHasUnsavedWork(worktreePath, deps = {}) {
  return scanUnsavedWork(worktreePath, deps, { firstOnly: true }).has
}

/** Most sample paths reported per kind (#9286). */
const UNSAVED_SAMPLE_PER_KIND = 5

/**
 * #9286: WHAT would be lost, not just whether anything would. Same checks, same
 * order and same fail-safe as worktreeHasUnsavedWork (which is this scan stopped at
 * the first finding), but every kind is collected so a person can see why a session
 * was kept.
 *
 * kinds (each present once, in discovery order): `modified` (tracked edits),
 * `untracked`, `ignored` (a `.env`, `node_modules`...), `hidden-index`
 * (assume-unchanged / skip-worktree tracked files), `submodule` (a populated gitlink
 * directory), `unreachable-commits` (HEAD holds a commit no ref reaches),
 * `unreadable` (a question git or the filesystem could not answer: kept, fail safe).
 * `samples` maps a kind to at most 5 paths (none for `unreachable-commits`/`unreadable`).
 *
 * @param {string} worktreePath
 * @param {{ git?: Function, lstat?: Function, readdir?: Function }} [deps]
 * @returns {{ has: boolean, kinds: string[], samples: Record<string, string[]> }}
 */
export function worktreeUnsavedWorkReport(worktreePath, deps = {}) {
  return scanUnsavedWork(worktreePath, deps)
}

// One scan, driven synchronously for ordinary close or asynchronously for reclaim.
function scanUnsavedWork(worktreePath, deps, options) {
  const scan = unsavedWorkSteps(worktreePath, deps, options)
  let step = scan.next()
  while (!step.done) {
    try { step = scan.next(step.value()) } catch (err) { step = scan.throw(err) }
  }
  return step.value
}

export async function worktreeUnsavedWorkReportAsync(worktreePath, deps) {
  const scan = unsavedWorkSteps(worktreePath, deps)
  let step = scan.next()
  while (!step.done) {
    try { step = scan.next(await step.value()) } catch (err) { step = scan.throw(err) }
  }
  return step.value
}

function* unsavedWorkSteps(worktreePath, deps, { firstOnly = false, requirePresent = false } = {}) {
  const { git = strictGit, lstat = lstatSync, readdir = readdirSync } = deps
  const kinds = []
  const samples = {}
  const found = (kind, path) => {
    if (!kinds.includes(kind)) kinds.push(kind)
    if (path === undefined) return
    const list = (samples[kind] ||= [])
    if (list.length < UNSAVED_SAMPLE_PER_KIND) list.push(path)
  }
  const done = () => ({ has: kinds.length > 0, kinds, samples })
  try { assertHostGitAllowed(worktreePath) } catch { found('unreadable'); return done() }
  // ENOENT can allow closing a session whose directory is already gone.
  // A removal plan, however, needs positive evidence it is still present.
  try {
    const stat = lstat(worktreePath)
    if (requirePresent && !stat.isDirectory()) found('unreadable')
  } catch (err) {
    if (requirePresent || err?.code !== 'ENOENT') found('unreadable')
    return done()
  }
  if (kinds.length) return done()
  let status
  try { status = yield () => git(worktreePath, STRICT_STATUS_ARGS) } catch { status = null }
  if (typeof status !== 'string') {
    found('unreadable')
    return done()
  }
  if (status.trim().length > 0) {
    for (const line of status.split('\n')) {
      if (!line) continue
      const code = line.slice(0, 2)
      const kind = code === '??' ? 'untracked' : code === '!!' ? 'ignored' : 'modified'
      found(kind, line.slice(3))
    }
    // An unparseable non-empty status is still unsaved work.
    if (kinds.length === 0) found('modified')
    if (firstOnly) return done()
  }
  try {
    if ((yield () => git(worktreePath, ['rev-list', '-n', '1', 'HEAD', '--not', '--branches', '--tags', '--remotes'])).trim().length > 0) {
      found('unreachable-commits')
      if (firstOnly) return done()
    }
    // Work `status` cannot see. (1) A tracked file flagged assume-unchanged (lowercase
    // tag; also what `core.ignoreStat` effectively does) or skip-worktree (`S`) can be
    // edited without any status line. (2) A submodule's own status probe runs without
    // `--ignored`, so a populated submodule can hold ignored files (a `.env`) while the
    // parent reads clean. An UNINITIALISED submodule directory is not a submodule at all
    // to git: a hand-made file in it is invisible to status. So ANY gitlink whose
    // directory has any entry is kept, initialised or not. Both are the simple fail-safe
    // (keep) rather than recursing into each submodule.
    for (const rec of (yield () => git(worktreePath, ['ls-files', '-v', '-z'])).split('\0')) {
      if (/^[a-zS] /.test(rec)) {
        found('hidden-index', rec.slice(2))
        if (firstOnly) return done()
      }
    }
    for (const rec of (yield () => git(worktreePath, ['ls-files', '-s', '-z'])).split('\0')) {
      const m = /^160000 [0-9a-f]+ \d\t(.+)$/s.exec(rec)
      if (!m) continue
      let entries
      try {
        entries = readdir(joinPath(worktreePath, m[1]))
      } catch (err) {
        if (err?.code === 'ENOENT') continue // the gitlink's directory is absent: nothing there
        found('unreadable') // cannot tell (EACCES, ENOTDIR, ...): keep
        if (firstOnly) return done()
        continue
      }
      if (entries.length > 0) {
        found('submodule', m[1])
        if (firstOnly) return done()
      }
    }
  } catch {
    found('unreadable')
  }
  return done()
}

const UNSAVED_KIND_LABELS = {
  modified: 'uncommitted changes to tracked files',
  untracked: 'untracked files',
  ignored: 'ignored files (build output, node_modules, a local .env...)',
  'hidden-index': 'tracked files hidden from status (assume-unchanged / skip-worktree)',
  submodule: 'a populated submodule directory',
  'unreachable-commits': 'commits no branch, tag or remote reaches',
  unreadable: 'state that could not be read (kept to be safe)',
}

// Control characters, bidi overrides/isolates and zero-width characters: text from git
// or the filesystem must not be able to reorder or hide what the notice shows.
const NOTICE_STRIP = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

/** Strip spoofing characters, then cap at `max` code points (never splitting a surrogate pair). */
export function sanitizeNoticeText(text, max) {
  const chars = Array.from(String(text).replace(NOTICE_STRIP, ''))
  return chars.length > max ? `${chars.slice(0, max - 3).join('')}...` : chars.join('')
}

/**
 * #9286: one human-readable line for a worktreeUnsavedWorkReport(), kinds in the
 * report's order, each with its sample paths. Paths come from git and the
 * filesystem, so control characters are stripped and each is length-capped.
 * @param {{ kinds: string[], samples: Record<string, string[]> }} report
 * @returns {string}
 */
export function describeUnsavedWork(report) {
  const kinds = Array.isArray(report?.kinds) ? report.kinds : []
  return kinds.map((kind) => {
    const label = UNSAVED_KIND_LABELS[kind] || kind
    const paths = (report.samples?.[kind] || []).map((p) => sanitizeNoticeText(p, 120))
    return paths.length > 0 ? `${label}: ${paths.join(', ')}` : label
  }).join('; ')
}

// A sibling of the checkout, never a file in it. Presence alone means keep,
// independent of session restore, archive expiry or a damaged marker body.
const retentionMarker = id => `.keep-${id}`

function hasUnreachableCommits(git, cwd, head) {
  return git(cwd, ['rev-list', '-n', '1', head, '--not', '--branches', '--tags', '--remotes']).trim().length > 0
}

// A missing directory can still have the only registration for a detached
// commit. Verify absence and reachability from the repository before pruning.
function pruneBlocker(repo, entry, deps) {
  const { lstat = lstatSync, git = strictGit } = deps
  try {
    lstat(entry.path)
    return 'worktree directory still present'
  } catch (err) {
    if (err?.code !== 'ENOENT') return 'worktree directory state unknown'
  }
  try {
    if (!/^[a-f0-9]+$/i.test(entry.head || '') || hasUnreachableCommits(git, repo, entry.head)) {
      return 'unreachable or unknown worktree HEAD'
    }
  } catch {
    return 'could not verify worktree HEAD'
  }
  if (hasWorktreeRetentionMarker(entry.path, deps)) return 'retention marker present or unreadable'
  return null
}

export function hasWorktreeRetentionMarker(worktreePath, { lstat = lstatSync } = {}) {
  const id = basename(worktreePath)
  // Interrupted removals are retained even without a marker, in every GC path.
  if (/^\.removing-[a-f0-9]{32}$/.test(id)) return true
  if (!/^[a-f0-9]{32}$/.test(id)) return false
  try {
    lstat(joinPath(dirname(worktreePath), retentionMarker(id)))
    return true
  } catch (err) {
    return err?.code !== 'ENOENT'
  }
}

// Keep the original status gate as well as the strict scan. A vanished path
// during a scan cannot establish that the checkout we planned is still clean.
function removalBlocker(path, deps, { final = false } = {}) {
  const clean = isClean(deps.git || defaultGit, path)
  if (clean === null) return 'could not determine working-tree state; left untouched for safety'
  if (!clean) return 'has uncommitted/untracked/gitignored content (preserved)'
  if (scanUnsavedWork(path, deps, { firstOnly: true, requirePresent: true }).has) return 'unsaved work or uncertain state'
  // The index and reachability scans take time. Git's own non-forced remove
  // will not protect an ignored file written during those checks.
  if (final && !isClean(deps.git || strictGit, path, { strict: true })) return 'status changed or unknown'
  if (hasWorktreeRetentionMarker(path, deps)) return 'retention marker present or unreadable'
  return null
}

export function markWorktreeRetained(worktreeBase, sessionId, write = writeDurableFile) {
  if (!/^[a-f0-9]{32}$/.test(sessionId)) throw new Error('Invalid worktree session ID')
  const result = write(joinPath(worktreeBase, retentionMarker(sessionId)), 'keep\n')
  if (result?.durable !== true) throw new Error('Worktree retention unconfirmed')
}

/**
 * #5859 (audit P1-7): boot-time sweep of ORPHANED chroxy session worktrees.
 *
 * Unlike the agent worktrees this module's reaper handles, chroxy's OWN session
 * worktrees (`<configDir>/worktrees/<sessionId>` — `~/.chroxy/worktrees/<id>` by
 * default, relocated by `CHROXY_CONFIG_DIR`; created `git worktree add
 * --detach`, NO lock) are never reclaimed by the lock/dead-pid reaper. When a
 * session vanishes without a clean destroy (SIGKILL, crash, or a dropped
 * state file) its worktree dir leaks forever.
 *
 * Skip retained and live sessions. Report dirty or unreadable orphans, but
 * keep even clean ones: absence from restored state is not evidence that an
 * external writer exited. These checkouts have no recorded lock owner.
 *
 * Pure + dependency-injected.
 *
 * @param {object} args
 * @param {string} args.worktreeBase - the session-worktree root, e.g.
 *   `configPath('worktrees')` (`~/.chroxy/worktrees` with no override). Injected
 *   rather than resolved here, so a caller must not hardcode a home-rooted path:
 *   `defaultWorktreeBase()` in session-manager.js is the production resolver and
 *   it goes through `configPath` (#7052).
 * @param {Set<string>} args.liveSessionIds - currently-live session ids (off-limits)
 * @param {object} [args.deps] - { git, readdir, exists, lstat }
 * @returns {{ removed: string[], skippedDirty: object[], skippedError: object[], scanned: number }}
 */
export function sweepOrphanChroxyWorktrees({ worktreeBase, liveSessionIds, deps = {} } = {}) {
  const {
    git = defaultGit,
    readdir = (p) => readdirSync(p, { withFileTypes: true }),
    exists = existsSync,
  } = deps
  const report = { removed: [], skippedDirty: [], skippedError: [], scanned: 0 }
  if (!worktreeBase || !exists(worktreeBase)) return report
  const live = liveSessionIds instanceof Set ? liveSessionIds : new Set(liveSessionIds || [])
  let entries
  try { entries = readdir(worktreeBase) } catch (err) { report.skippedError.push({ path: worktreeBase, error: (err && err.message) || String(err) }); return report }
  const names = new Set(entries.map(ent => ent?.name))
  for (const ent of entries) {
    if (!ent || typeof ent.isDirectory !== 'function' || !ent.isDirectory()) continue
    const id = ent.name
    // Defense-in-depth: chroxy session ids are 32 lowercase hex (matching the
    // /^[a-f0-9]{32}$/ constraint in session-manager.js). A dir under the base
    // whose name isn't that shape was never created by chroxy (e.g. a user-placed
    // directory) — never a removal candidate, even if it somehow looked clean.
    if (!/^[a-f0-9]{32}$/.test(id)) continue
    if (live.has(id) || names.has(retentionMarker(id))) continue
    report.scanned++
    const wtPath = joinPath(worktreeBase, id)
    const clean = isClean(git, wtPath)
    if (clean !== true) {
      report.skippedDirty.push({ path: wtPath, reason: clean === null ? 'status-unknown' : 'dirty' })
      continue
    }
    const repo = chroxyWorktreeRepoPath(wtPath)
    if (!repo) { report.skippedError.push({ path: wtPath, error: 'repo-unrecoverable' }); continue }
    // Keep the original status gate too. A clean default status can conceal
    // ignored/untracked files, index flags, populated gitlinks or detached work.
    if (worktreeHasUnsavedWork(wtPath, deps)) {
      report.skippedDirty.push({ path: wtPath, reason: 'unsaved-or-unknown' })
      continue
    }
    report.skippedError.push({ path: wtPath, error: 'writer-exit-unconfirmed' })
  }
  return report
}

/**
 * Execute a plan's reclaimable items. Returns per-item results
 * ({ path, action, ok, error? }). `git worktree remove` is run WITHOUT
 * --force. A plan is a snapshot: verify the lock and actual state before
 * unlocking, then recheck after unlock. Prune operates on repo-wide admin refs.
 */
export function applyPlan(repoPath, plan, deps = {}) {
  const { git = defaultGit, kill = process.kill, readLockReason = readLockReasonFromAdmin, exists = existsSync } = deps
  const results = []
  const pruneItems = []
  const unlockErrors = new Map() // item.path -> error message when its pre-prune unlock failed
  function linked() {
    const entries = parseWorktreeList(git(repoPath, ['worktree', 'list', '--porcelain']))
    if (!entries.length) throw new Error('worktree list unavailable')
    return entries.slice(1)
  }
  function verifyLock(item) {
    const current = linked().find(e => e.path === item.path)
    if (!item.locked || !current?.locked || (current.lockReason || readLockReason(item.path)) !== item.lockReason ||
        !item.pid || parsePid(item.lockReason) !== item.pid || isPidAlive(item.pid, kill)) {
      throw new Error('cannot confirm the original dead writer lock')
    }
    return current
  }
  function relock(item) {
    // #5245: best effort, never mask the original error.
    try { git(repoPath, ['worktree', 'lock', '--reason', item.lockReason, item.path]) } catch {}
  }

  for (const item of plan.items) {
    if (item.action === 'skip') continue
    try {
      assertHostGitAllowed(repoPath)
      assertHostGitAllowed(item.path)
      if (hasWorktreeRetentionMarker(item.path, deps)) throw new Error('retention marker present or unreadable')
    } catch (err) {
      results.push({ path: item.path, action: item.action, ok: false, error: err.message })
      continue
    }
    if (item.action === 'remove') {
      let unlocked = false
      try {
        const before = removalBlocker(item.path, deps)
        if (before) throw new Error(before)
        if (verifyLock(item).prunable) throw new Error('worktree registration changed')
        git(repoPath, ['worktree', 'unlock', item.path])
        unlocked = true
        if (isPidAlive(item.pid, kill)) throw new Error('writer exit unconfirmed')
        const after = removalBlocker(item.path, deps, { final: true })
        if (after) throw new Error(after)
        git(repoPath, ['worktree', 'remove', item.path]) // NO --force
        results.push({ path: item.path, action: 'remove', ok: true })
      } catch (err) {
        if (unlocked) relock(item)
        results.push({ path: item.path, action: 'remove', ok: false, error: (err && err.message) || String(err) })
      }
    } else if (item.action === 'prune') {
      // A locked, dir-gone worktree must be unlocked before prune will reclaim
      // it. If the unlock fails the entry stays locked and prune cannot reclaim
      // it, so record the failure and report this item as not-ok rather than
      // claiming success off the back of a prune that skipped it.
      if (item.locked) {
        try {
          const blocker = pruneBlocker(repoPath, verifyLock(item), deps)
          if (blocker) throw new Error(blocker)
          git(repoPath, ['worktree', 'unlock', item.path])
        } catch (err) {
          unlockErrors.set(item.path, (err && err.message) || String(err))
        }
      }
      pruneItems.push(item)
    }
  }

  if (pruneItems.length > 0) {
    let pruneError = null
    try {
      // Git prunes repo-wide, including entries omitted from the caller's plan.
      for (const entry of linked()) {
        if (entry.locked) continue
        assertHostGitAllowed(entry.path)
        if (!entry.prunable && exists(joinPath(entry.path, '.git'))) continue
        const blocker = pruneBlocker(repoPath, entry, deps)
        if (blocker) throw new Error(blocker)
      }
      git(repoPath, ['worktree', 'prune'])
    } catch (err) {
      pruneError = (err && err.message) || String(err)
    }

    // #5246: verify per-entry that prune actually reclaimed the worktree. The
    // plan classifies an unlocked worktree as 'prune' when `dirGone` is true,
    // and `dirGone` includes `!exists(e.path)` — but `existsSync` returns false
    // on ANY stat error (an unmounted/temporarily-unavailable mount, a TOCTOU
    // race), not only genuine absence. `git worktree prune` correctly leaves a
    // still-present worktree intact, so reporting ok:true off the back of the
    // single global prune would over-count reclamations. Re-list the worktrees
    // and only claim success for items whose admin ref is genuinely gone.
    let remaining = null
    if (!pruneError) {
      try {
        remaining = new Set(parseWorktreeList(git(repoPath, ['worktree', 'list', '--porcelain'])).map(e => e.path))
      } catch {
        // Can't verify — fall back to best-effort (the prune call succeeded).
        remaining = null
      }
    }

    for (const item of pruneItems) {
      const unlockErr = unlockErrors.get(item.path)
      if (unlockErr) {
        results.push({ path: item.path, action: 'prune', ok: false, error: `unlock failed (entry still locked): ${unlockErr}` })
      } else if (pruneError) {
        if (item.locked) relock(item)
        results.push({ path: item.path, action: 'prune', ok: false, error: pruneError })
      } else if (remaining && remaining.has(item.path)) {
        if (item.locked) relock(item)
        results.push({
          path: item.path,
          action: 'prune',
          ok: false,
          error: 'still present after prune (not reclaimed) — a transient stat failure likely misclassified a present worktree as dir-gone',
        })
      } else {
        results.push({ path: item.path, action: 'prune', ok: true })
      }
    }
  }

  return results
}
