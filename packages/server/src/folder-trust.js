/**
 * Per-folder trust for project settings.
 *
 * Project settings (`.mcp.json`, `.claude/settings.json`, project `CLAUDE.md`,
 * skills, agents, commands) load ONLY after an explicit owner trust decision for
 * the folder, or a verified linked copy of an approved main folder. Direct v2
 * approvals and their digest below are unchanged; copy checks are separate.
 *
 * Trusting a folder trusts that repository: while trusted, Claude Code loads the
 * folder's project settings and picks up changes made to them during the session.
 * chroxy re-checks the files listed below at each launch and when the status line
 * runs, and asks again when they change. The digest is a change detector, not a
 * containment boundary.
 *
 * Files considered (absolute paths, hashed by full content):
 *   - `.mcp.json` and `.claude/settings.json` in the folder's real path and in every
 *     ancestor directory up to the filesystem root.
 *   - `.claude/skills`, `.claude/agents` and `.claude/commands` in the folder and in
 *     every ancestor (recursively, following symlinks with cycle detection).
 *   - the same three directories in every nested `.claude` below the folder, found
 *     by a bounded walk (symlinked directories followed, cycles refused) that skips
 *     `.git` and `node_modules`.
 *   - in a linked git worktree, the main checkout's `.claude/skills|agents|commands`.
 *   - the user's own Claude config directory is skipped wherever it appears, and
 *     `.claude/settings.local.json` is never considered.
 *
 * Incompleteness is always HARD and fails closed: any error other than "absent",
 * a non-regular file, a dangling or circular link, a file over the per-file limit,
 * or any budget exceeded (bytes, files, directories, entries, depth; a display scan
 * has a wall-clock budget for the nested search, and so does every scan run in this
 * thread (the status line's, trust and untrust's), which an over-budget walk leaves
 * incomplete. Only a launch scan in the worker has none: its walk is bounded by entries
 * and depth, and the worker's overall timeout can still end it, which fails closed). The folder is untrusted and cannot be
 * trusted. What is NOT covered by the digest: files that settings merely refer to
 * (hook scripts, for example), `CLAUDE.md` and rules. Trusting a folder trusts its code.
 *
 * Each file is read ONCE, with `O_NONBLOCK` and an `fstat` that rejects anything
 * that is not a regular file; the digest and the summary come from the same bytes.
 * Nothing here throws.
 *
 * The store lock's guarantees and their limit are described above `LOCK_LEASE_MS`.
 */

import {
  closeSync, constants as fsConstants, existsSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync,
  readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { Worker, SHARE_ENV } from 'node:worker_threads'
import { configPath } from './config-dir.js'
import { releaseIsolatedRoot } from './session-isolation.js'
import { claudeConfigDir } from './utils/claude-config-dir.js'
import { canonicalJson, sha256Hex, withTrustStoreLock, writeFileAtomic0600 } from './byok-mcp-trust.js'
import { redactMcpUrl } from './byok-mcp-config.js'
import { createLogger } from './logger.js'
// Zod-free subpath: the scan worker's import graph stays free of Zod, as with mcp-validation (#9519).
import { FOLDER_TRUST_WARNING_PREFIX, folderTrustMoreProblemsWarning } from '@chroxy/protocol/folder-trust-warnings'

import { scanFolderTrust, resolveFolderTrust, decideWithoutScan } from './folder-trust-resolver.js'
import { validCopyRecord, recordKey } from './folder-trust-copy-records.js'
import { denyRecordState, hasWorktreeDeny, denyFor } from './folder-trust-worktree.js'
export { resolveFolderTrust, scanFolderTrust } from './folder-trust-resolver.js'

const TOO_LARGE = FOLDER_TRUST_WARNING_PREFIX.tooLarge

const log = createLogger('folder-trust')
/** Direct approval version. Version 3 copy-set and deny siblings are separate. */
export const FOLDER_TRUST_RECORD_VERSION = 2

/** Most files hashed in content directories before the scan is HARD-incomplete. */
export const MAX_SCANNED_FILES = 2000
/** Largest single file; a larger one is HARD. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024
/** Total bytes read across one scan; more is HARD. */
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024
/** Deepest directory level inside a content directory (HARD beyond). */
export const MAX_DEPTH = 16
/** Directories and entries read by all content traversals of one scan (HARD beyond). */
export const MAX_CONTENT_DIRS = 2000
export const MAX_CONTENT_ENTRIES = 20_000
/** Directories visited by the nested `.claude` search (HARD beyond). */
export const MAX_NESTED_DIRS = 20_000
/** Directory entries read by the nested search (HARD beyond). */
export const MAX_NESTED_ENTRIES = 200_000
/** Deepest level of the nested search (HARD beyond). */
export const MAX_NESTED_DEPTH = 32
/** Wall-clock budget of the nested search in every scan run in the daemon's own thread, and in display scans (HARD beyond). Worker launch scans have none. */
export const NESTED_BUDGET_MS = 1500
/** Limits of a display scan or an in-thread scan: the entry and depth bounds plus the wall-clock budget. */
const DISPLAY_LIMITS = Object.freeze({ nestedBudgetMs: NESTED_BUDGET_MS })
/** Largest config file parsed for the summary; a larger one is still hashed. */
export const MAX_PARSE_BYTES = 256 * 1024
/** Cache lifetime of a scan, for display and for the status line's folder-level check. */
export const SCAN_CACHE_TTL_MS = 2000

const CONTENT_DIRS = ['agents', 'skills', 'commands']
const MAX_SUMMARY_ITEMS = 50
const MAX_SUMMARY_STRING = 500
const SKIP_NESTED = new Set(['.git', 'node_modules'])
const O_READ = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)

export function folderTrustStorePath() {
  return configPath('folder-trust.json')
}

const isAbsentCode = (err) => err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/**
 * Real path of `p`. Only ENOENT falls back to the raw (resolved) path; any other
 * error is reported as `error` so the caller can refuse instead of guessing.
 * @returns {{ path: string, error?: string }}
 */
export function resolveRealPath(p) {
  try {
    return { path: realpathSync.native(p) }
  } catch (err) {
    if (err?.code === 'ENOENT') return { path: resolve(p) }
    return { path: resolve(p), error: err?.code || 'error' }
  }
}

/** Text that did not decode, or characters this Unicode version does not know. */
export const UNKNOWN_TEXT = /[\ufffd\p{Cn}\p{Cs}]/u

/**
 * Whether a real path has a name that programs may read differently: text that did not
 * decode, a character this Unicode version does not know, or a part that is not in its
 * composed (NFC) form, unless this filesystem gives both forms the same entry (macOS).
 */
export function hasUnsettledName(real) {
  if (UNKNOWN_TEXT.test(real)) return true
  if (real === real.normalize('NFC')) return false
  const entryAt = (path) => {
    try {
      const st = lstatSync(path, { bigint: true })
      return `${st.dev}:${st.ino}`
    } catch (err) { return isAbsentCode(err) ? 'absent' : null }
  }
  for (let path = real; ; path = dirname(path)) {
    const composed = path.normalize('NFC')
    if (composed === path) return false
    const entry = entryAt(path)
    if (entry === null || entry !== entryAt(composed)) return true
  }
}
const UNSETTLED_NAME = 'a name in its path can be read in more than one way'

/** Mutable state of one scan. */
export function newScan(limits = {}) {
  return {
    limits: {
      maxFileBytes: limits.maxFileBytes ?? MAX_FILE_BYTES,
      maxTotalBytes: limits.maxTotalBytes ?? MAX_TOTAL_BYTES,
      maxFiles: limits.maxFiles ?? MAX_SCANNED_FILES,
      nestedBudgetMs: limits.nestedBudgetMs ?? Infinity,
    },
    // Directory-enumeration budgets: every directory and entry is counted as it is read.
    content: { dirs: 0, entries: 0, maxDirs: limits.maxContentDirs ?? MAX_CONTENT_DIRS, maxEntries: limits.maxContentEntries ?? MAX_CONTENT_ENTRIES },
    nested: { dirs: 0, entries: 0, maxDirs: limits.maxNestedDirs ?? MAX_NESTED_DIRS, maxEntries: limits.maxNestedEntries ?? MAX_NESTED_ENTRIES },
    bytes: 0,
    files: 0,
    // Set once the scan-wide file or byte budget has been reported (#9528): the budget is
    // spent for the WHOLE scan, so it is one note, and nothing more is read after it.
    fileBudgetSpent: false,
    byteBudgetSpent: false,
    hard: [],
    entries: [],
    config: [],
    counts: { agents: 0, skills: 0, commands: 0 },
  }
}

const hard = (scan, path, why) => { scan.hard.push(`${path}: ${why}`) }
/** A whole-scan refusal whose text stands alone. */
const hardNote = (scan, text) => { scan.hard.push(text) }

/** `32 MB` for the default budget; a sub-megabyte test limit reads as bytes. */
function budgetSizeText(bytes) {
  const MB = 1024 * 1024
  if (bytes < MB) return `${bytes} bytes`
  return `${Number((bytes / MB).toFixed(2))} MB`
}

/** Real path inside a scan: any error but ENOENT is HARD, and so is an unsettled name. */
function realOf(p, scan) {
  const r = resolveRealPath(p)
  if (r.error) hard(scan, p, r.error)
  else if (hasUnsettledName(r.path)) hard(scan, p, UNSETTLED_NAME)
  return r.path
}

/**
 * List one directory incrementally (`opendir`), counting each entry as it is read
 * and stopping at the budget BEFORE anything more is allocated.
 * @returns {{ absent: true } | { hard: string } | { entries: import('node:fs').Dirent[] }}
 */
export function listDir(path, counter, deadline) {
  let dir
  try {
    dir = opendirSync(path)
  } catch (err) {
    return isAbsentCode(err) ? { absent: true } : { hard: err?.code || 'unreadable' }
  }
  const out = []
  try {
    counter.dirs += 1
    if (counter.dirs > counter.maxDirs) return { hard: `${TOO_LARGE} (more than ${counter.maxDirs} directories)` }
    for (;;) {
      const d = dir.readSync()
      if (!d) break
      counter.entries += 1
      if (counter.entries > counter.maxEntries) return { hard: `${TOO_LARGE} (more than ${counter.maxEntries} entries)` }
      if (deadline !== undefined && (counter.entries & 255) === 0 && Date.now() > deadline) {
        return { hard: `${TOO_LARGE} (the search took too long)` }
      }
      out.push(d)
    }
  } catch (err) {
    return { hard: err?.code || 'unreadable' }
  } finally {
    try { dir.closeSync() } catch { /* nothing to do */ }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { entries: out }
}

/** Record a listDir refusal: budget notes stand alone, errors carry the path. */
function listingHard(scan, path, listing) {
  if (listing.hard.startsWith(TOO_LARGE)) hardNote(scan, listing.hard)
  else hard(scan, path, listing.hard)
}

/**
 * Read one file, once. Returns null when absent, `{ hard: true }` when it could not
 * be read faithfully (already recorded), else `{ buf, linkTarget }`. A symlink is
 * followed: the bytes are the target's.
 */
export function readRegular(path, scan) {
  let lst
  try {
    lst = lstatSync(path)
  } catch (err) {
    if (isAbsentCode(err)) return null
    hard(scan, path, err?.code || 'unreadable')
    return { hard: true }
  }
  let linkTarget
  if (lst.isSymbolicLink()) {
    try { linkTarget = realpathSync.native(path) } catch { linkTarget = undefined }
    if (linkTarget && hasUnsettledName(linkTarget)) {
      hard(scan, path, UNSETTLED_NAME)
      return { hard: true }
    }
  }
  let fd
  try {
    fd = openSync(path, O_READ)
  } catch (err) {
    // The path exists (lstat saw it), so ENOENT here is a dangling link.
    hard(scan, path, err?.code === 'ENOENT' ? 'dangling symlink' : (err?.code || 'unreadable'))
    return { hard: true }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      hard(scan, path, 'not a regular file')
      return { hard: true }
    }
    if (st.size > scan.limits.maxFileBytes) {
      hard(scan, path, 'file too large to review')
      return { hard: true }
    }
    if (scan.byteBudgetSpent || scan.bytes + st.size > scan.limits.maxTotalBytes) {
      // The byte budget belongs to the whole scan, not to this file: one note, then no more
      // files are read (the folder is untrustable already).
      if (!scan.byteBudgetSpent) {
        scan.byteBudgetSpent = true
        hardNote(scan, `${TOO_LARGE} (more than ${budgetSizeText(scan.limits.maxTotalBytes)} of settings files)`)
      }
      return { hard: true }
    }
    const buf = Buffer.allocUnsafe(Math.min(st.size, scan.limits.maxFileBytes) + 1)
    let n = 0
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n >= buf.length) break
    }
    if (n > scan.limits.maxFileBytes || n > st.size) {
      hard(scan, path, 'file changed while it was read')
      return { hard: true }
    }
    scan.bytes += n
    return { buf: buf.subarray(0, n), linkTarget }
  } catch (err) {
    hard(scan, path, err?.code || 'unreadable')
    return { hard: true }
  } finally {
    try { closeSync(fd) } catch { /* nothing to do */ }
  }
}

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex')

/** A settings-style file (`.mcp.json`, `settings.json`). */
function addConfigFile(path, kind, scan) {
  const r = readRegular(path, scan)
  if (!r || r.hard) return
  scan.entries.push({ path, sha256: sha256Buf(r.buf), ...(r.linkTarget ? { linkTarget: r.linkTarget } : {}) })
  scan.config.push({ path, kind, buf: r.buf })
}

/** Every file under one content directory. */
function walkContent(dir, sub, scan, stack, visited, depth) {
  const listing = listDir(dir, scan.content)
  if (listing.absent) return
  if (listing.hard) {
    listingHard(scan, dir, listing)
    return
  }
  for (const dirent of listing.entries) {
    // The file budget is spent and reported (once): the scan is untrustable, read nothing more.
    if (scan.fileBudgetSpent) return
    const full = join(dir, dirent.name)
    if (dirent.name.includes('\ufffd')) {
      hard(scan, full, UNSETTLED_NAME)
      continue
    }
    let lst
    try {
      lst = lstatSync(full)
    } catch (err) {
      if (!isAbsentCode(err)) hard(scan, full, err?.code || 'unreadable')
      continue
    }
    let isDir = lst.isDirectory()
    let linkTarget
    if (lst.isSymbolicLink()) {
      let st
      try {
        st = statSync(full)
      } catch (err) {
        hard(scan, full, err?.code === 'ENOENT' ? 'dangling symlink' : (err?.code || 'unreadable'))
        continue
      }
      isDir = st.isDirectory()
      if (isDir) {
        const real = realOf(full, scan)
        if (stack.has(real)) {
          hard(scan, full, 'symlink cycle')
          continue
        }
        if (visited.has(real)) continue
        linkTarget = real
        scan.entries.push({ path: full, sha256: sha256Hex(`dirlink:${real}`), linkTarget })
      }
    }
    if (isDir) {
      if (depth >= MAX_DEPTH) {
        hard(scan, full, 'directory nesting too deep')
        continue
      }
      const real = realOf(full, scan)
      visited.add(real)
      stack.add(real)
      walkContent(full, sub, scan, stack, visited, depth + 1)
      stack.delete(real)
      continue
    }
    if (scan.files >= scan.limits.maxFiles) {
      // A budget for the whole scan, not a fault of this directory: one standalone note.
      scan.fileBudgetSpent = true
      hardNote(scan, `${TOO_LARGE} (more than ${scan.limits.maxFiles} settings files)`)
      return
    }
    scan.files += 1
    const r = readRegular(full, scan)
    if (!r || r.hard) continue
    scan.counts[sub] += 1
    scan.entries.push({ path: full, sha256: sha256Buf(r.buf), ...(r.linkTarget ? { linkTarget: r.linkTarget } : {}) })
  }
}

/** One content root (`.claude/skills|agents|commands`): lstat it first, so a link to nowhere is HARD, not "absent". */
function scanContentRoot(dir, sub, scan) {
  let lst
  try {
    lst = lstatSync(dir)
  } catch (err) {
    if (!isAbsentCode(err)) hard(scan, dir, err?.code || 'unreadable')
    return
  }
  if (lst.isSymbolicLink()) {
    let st
    try {
      st = statSync(dir)
    } catch (err) {
      hard(scan, dir, err?.code === 'ENOENT' ? 'dangling symlink' : (err?.code || 'unreadable'))
      return
    }
    if (!st.isDirectory()) return
  } else if (!lst.isDirectory()) {
    return
  }
  const real = realOf(dir, scan)
  walkContent(dir, sub, scan, new Set([real]), new Set([real]), 0)
}

function scanContentLocation(dotClaude, scan) {
  for (const sub of CONTENT_DIRS) scanContentRoot(join(dotClaude, sub), sub, scan)
}

function ancestorsOf(realPath) {
  const dirs = []
  let current = realPath
  for (;;) {
    dirs.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

/**
 * The main checkouts whose `.claude` a session in `realPath` also loads: none unless it sits in a
 * linked git worktree. Claude follows the worktree's `commondir` file; for a repository without a
 * `.git` folder of its own (a bare one, or a submodule) it uses the repository folder itself. The
 * folder the usual layout implies is reviewed too, and so is a main checkout whose content the
 * worktree replaces with its own: an extra folder can only make a review refuse, never miss a file.
 * A `.git` link to a directory is read as the repository folder. A link that leads nowhere
 * cannot be reviewed.
 */
function mainCheckouts(realPath, scan) {
  const fromGitdir = (dir, gitdir) => {
    const found = new Set()
    const implied = dirname(dirname(gitdir))
    if (basename(dirname(gitdir)) === 'worktrees' && basename(implied) === '.git') found.add(dirname(implied))
    const common = readRegular(join(gitdir, 'commondir'), scan)
    if (common && !common.hard) {
      const target = resolve(gitdir, common.buf.toString('utf8').trim())
      found.add(basename(target) === '.git' ? dirname(target) : target)
    }
    found.delete(dir)
    return [...found]
  }
  for (const dir of ancestorsOf(realPath)) {
    const git = join(dir, '.git')
    let lst
    try {
      lst = lstatSync(git)
    } catch (err) {
      if (!isAbsentCode(err)) hard(scan, git, err?.code || 'unreadable')
      continue
    }
    if (lst.isDirectory()) return [] // the folder's own repository, not a linked worktree
    if (lst.isSymbolicLink()) {
      let st
      try {
        st = statSync(git)
      } catch (err) {
        hard(scan, git, err?.code === 'ENOENT' ? 'dangling symlink' : (err?.code || 'unreadable'))
        return []
      }
      if (st.isDirectory()) {
        let gitdir
        try {
          gitdir = realpathSync.native(git)
        } catch (err) {
          hard(scan, git, err?.code || 'unreadable')
          return []
        }
        if (hasUnsettledName(gitdir)) hard(scan, git, UNSETTLED_NAME)
        return fromGitdir(dir, gitdir)
      }
    }
    const r = readRegular(git, scan)
    if (!r || r.hard) return []
    const pointer = r.buf.toString('utf8').trim()
    if (!/^gitdir:[^\r\n\0]+$/.test(pointer)) {
      hard(scan, git, 'unparsable .git file')
      return []
    }
    const gitdir = resolve(dir, pointer.slice('gitdir:'.length).trim())
    return fromGitdir(dir, gitdir)
  }
  return []
}

/**
 * Nested `.claude` directories below `root`, by a bounded breadth-first walk.
 * Symlinked directories are followed, with realpath cycle detection. Any budget
 * (directories, entries, depth, wall clock) running out is HARD.
 */
function findNestedDotClaude(root, rootReal, scan) {
  const found = []
  const queue = [[root, rootReal, 0]]
  const visited = new Set([rootReal])
  const deadline = Date.now() + scan.limits.nestedBudgetMs
  for (let head = 0; head < queue.length; head += 1) {
    const [dir, real, depth] = queue[head]
    if (Date.now() > deadline) {
      hardNote(scan, `${TOO_LARGE} (the search took too long)`)
      return found
    }
    const listing = listDir(dir, scan.nested, deadline)
    if (listing.absent) continue
    if (listing.hard) {
      listingHard(scan, dir, listing)
      if (listing.hard.startsWith(TOO_LARGE)) return found
      continue
    }
    for (const d of listing.entries) {
      const child = join(dir, d.name)
      let isDir = d.isDirectory()
      let childReal = join(real, d.name)
      if (d.isSymbolicLink()) {
        let st
        try {
          st = statSync(child)
        } catch (err) {
          hard(scan, child, err?.code === 'ENOENT' ? 'dangling symlink' : (err?.code || 'unreadable'))
          continue
        }
        isDir = st.isDirectory()
        if (!isDir) continue
        childReal = realOf(child, scan)
        if (real === childReal || real.startsWith(childReal.endsWith(sep) ? childReal : childReal + sep)) {
          hard(scan, child, 'symlink cycle')
          continue
        }
      }
      if (!isDir) continue
      if (d.name.includes('\ufffd')) {
        hard(scan, child, UNSETTLED_NAME)
        continue
      }
      if (d.name === '.claude') {
        if (dir !== root) found.push(child)
        continue
      }
      if (SKIP_NESTED.has(d.name)) continue
      if (visited.has(childReal)) continue
      visited.add(childReal)
      if (depth + 1 > MAX_NESTED_DEPTH) {
        hardNote(scan, `${TOO_LARGE} (more than ${MAX_NESTED_DEPTH} levels deep)`)
        return found
      }
      queue.push([child, childReal, depth + 1])
    }
  }
  return found
}

const clip = (value) => {
  const s = typeof value === 'string' ? value : String(value ?? '')
  return s.length > MAX_SUMMARY_STRING ? `${s.slice(0, MAX_SUMMARY_STRING)}…` : s
}

/** Take at most MAX_SUMMARY_ITEMS of `items`, noting what was left out. */
function capped(items, what, warnings) {
  if (items.length > MAX_SUMMARY_ITEMS) {
    warnings.push(`${items.length - MAX_SUMMARY_ITEMS} more ${what} not shown`)
    return items.slice(0, MAX_SUMMARY_ITEMS)
  }
  return items
}

function summarizeConfig(config, summary) {
  const { warnings } = summary
  let clipped = false
  const c = (v) => {
    const s = clip(v)
    if (s.length < String(v).length) clipped = true
    return s
  }
  for (const { path, kind, buf } of config) {
    if (buf.length > MAX_PARSE_BYTES) {
      warnings.push(`${path}: too large to summarize; it is still covered by the trust check`)
      continue
    }
    let doc
    try {
      doc = JSON.parse(buf.toString('utf8'))
    } catch {
      warnings.push(`${path}: not valid JSON`)
      continue
    }
    if (!doc || typeof doc !== 'object') continue
    if (kind === 'mcp') {
      const servers = doc.mcpServers
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const name of capped(Object.keys(servers), 'MCP servers', warnings)) {
        const s = servers[name]
        if (!s || typeof s !== 'object') continue
        const item = { file: path, name: c(name) }
        if (typeof s.command === 'string') item.command = c(s.command)
        if (Array.isArray(s.args)) item.args = capped(s.args, 'arguments', warnings).map(c)
        if (typeof s.url === 'string') item.url = redactMcpUrl(s.url)
        if (typeof s.type === 'string') item.type = c(s.type)
        // Environment VALUES routinely hold credentials: only the keys are listed.
        if (s.env && typeof s.env === 'object' && !Array.isArray(s.env)) item.envKeys = capped(Object.keys(s.env), 'environment keys', warnings).map(c)
        summary.mcpServers.push(item)
      }
      continue
    }
    if (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)) {
      for (const event of capped(Object.keys(doc.hooks), 'hook events', warnings)) {
        const commands = []
        for (const group of Array.isArray(doc.hooks[event]) ? doc.hooks[event] : []) {
          for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
            if (typeof hook?.command === 'string') commands.push(hook.command)
          }
        }
        summary.hooks.push({ file: path, event: c(event), commands: capped(commands, 'hook commands', warnings).map(c) })
      }
    }
    const sl = doc.statusLine
    if (sl && typeof sl === 'object' && typeof sl.command === 'string') summary.statusLine.push({ file: path, command: c(sl.command) })
    if (doc.enabledPlugins && typeof doc.enabledPlugins === 'object' && !Array.isArray(doc.enabledPlugins)) {
      for (const key of capped(Object.keys(doc.enabledPlugins), 'plugins', warnings)) summary.enabledPlugins.push({ file: path, plugin: c(key) })
    }
  }
  if (clipped) warnings.push(`Some values longer than ${MAX_SUMMARY_STRING} characters were shortened`)
}

/**
 * Scan the command-bearing settings files that apply to `cwd`.
 *
 * @param {string} cwd
 * @param {object} [limits] - maxFileBytes, maxTotalBytes, maxFiles, maxNestedDirs, ...; `nestedBudgetMs`
 *   (wall clock of the nested search) is unset by default, so the walk is bounded by entries and depth only
 * @returns {{
 *   realPath: string,
 *   files: { path: string, sha256: string }[],
 *   digest: string,
 *   summary: object,
 *   hasCommandBearingFiles: boolean,
 *   hardIncomplete: boolean,
 * }}
 */
let scanCount = 0
/** Test seam: how many scans have run in this process. */
export function scanCountForTest() {
  return scanCount
}

export function scanFolderSettings(cwd, limits) {
  scanCount += 1
  const scan = newScan(limits)
  const summary = {
    files: [],
    mcpServers: [],
    hooks: [],
    statusLine: [],
    enabledPlugins: [],
    counts: scan.counts,
    warnings: [],
    hasCommandBearingFiles: false,
    untrustable: false,
  }
  let realPath = ''
  if (typeof cwd === 'string' && cwd !== '') {
    try {
      const root = resolveRealPath(cwd)
      realPath = root.path
      if (root.error) hard(scan, realPath, root.error)
      if (hasUnsettledName(realPath)) hard(scan, realPath, UNSETTLED_NAME)
      // The user's own Claude dir, resolved once through any dotfile symlinks, so it
      // compares equal to the real path of a `.claude` found anywhere below.
      let userDir = null
      try {
        const u = resolveRealPath(claudeConfigDir())
        userDir = u.error ? null : u.path
        if (u.error) hard(scan, claudeConfigDir(), u.error)
      } catch { userDir = null }
      const isUserDir = (dotClaude) => {
        if (userDir === null) return false
        const r = resolveRealPath(dotClaude)
        if (r.error) {
          hard(scan, dotClaude, r.error)
          return false
        }
        if (r.path !== userDir && hasUnsettledName(r.path)) hard(scan, dotClaude, UNSETTLED_NAME)
        return r.path === userDir
      }
      const seen = new Set()
      const location = (dotClaude) => {
        if (seen.has(dotClaude) || isUserDir(dotClaude)) return
        seen.add(dotClaude)
        scanContentLocation(dotClaude, scan)
      }

      for (const dir of ancestorsOf(realPath)) {
        addConfigFile(join(dir, '.mcp.json'), 'mcp', scan)
        const dotClaude = join(dir, '.claude')
        if (!isUserDir(dotClaude)) addConfigFile(join(dotClaude, 'settings.json'), 'settings', scan)
        location(dotClaude)
      }
      for (const nested of findNestedDotClaude(realPath, realPath, scan)) location(nested)
      for (const main of mainCheckouts(realPath, scan)) {
        // Both as the git files write it and where that leads.
        if (hasUnsettledName(main)) hard(scan, main, UNSETTLED_NAME)
        realOf(main, scan)
        location(join(main, '.claude'))
      }
    } catch (err) {
      // The scan must never throw into a launch path; an unfinished scan cannot be approved.
      hard(scan, realPath || String(cwd), err?.code || err?.message || 'scan failed')
    }
  } else {
    hard(scan, String(cwd), 'no folder')
  }

  const files = scan.entries.map(({ path, sha256 }) => ({ path, sha256 })).sort(byPath)
  summary.files = scan.entries.map(({ path, linkTarget }) => ({ path, ...(linkTarget ? { linkTarget } : {}) })).sort(byPath)
  summary.hasCommandBearingFiles = files.length > 0
  try {
    summarizeConfig(scan.config.sort(byPath), summary)
  } catch (err) {
    summary.warnings.push(`summary incomplete: ${err?.message || 'error'}`)
  }
  const hardIncomplete = scan.hard.length > 0
  if (hardIncomplete) {
    summary.untrustable = true
    for (const h of scan.hard.slice(0, 10)) summary.warnings.push(h.startsWith(TOO_LARGE) ? h : `${FOLDER_TRUST_WARNING_PREFIX.cannotReview}: ${h}`)
    if (scan.hard.length > 10) summary.warnings.push(folderTrustMoreProblemsWarning(scan.hard.length - 10))
  }
  return {
    realPath: realPath || resolve(String(cwd ?? '')),
    files,
    digest: sha256Hex(canonicalJson(files)),
    summary,
    hasCommandBearingFiles: files.length > 0,
    hardIncomplete,
  }
}

// ── Store ────────────────────────────────────────────────────────────────

const HEX64 = /^[0-9a-f]{64}$/

function isRecord(r) {
  if (r?.v === 3) return validCopyRecord(r)
  if (!r || typeof r !== 'object' || r.v !== FOLDER_TRUST_RECORD_VERSION) return false
  if (typeof r.path !== 'string' || r.path === '' || typeof r.trustedAt !== 'string') return false
  if (typeof r.digest !== 'string' || !HEX64.test(r.digest) || !Array.isArray(r.files)) return false
  if (!r.files.every((f) => f && typeof f.path === 'string' && typeof f.sha256 === 'string' && HEX64.test(f.sha256))) return false
  // The digest is a function of the file list; a record that disagrees was edited.
  const files = r.files.map(({ path, sha256 }) => ({ path, sha256 })).sort(byPath)
  return sha256Hex(canonicalJson(files)) === r.digest
}

/** Read validated records without proving worktrees. A failed proof must never
 * erase a deny. Only a locked write may prune a positively obsolete identity. */
export function loadFolderTrustRecords(filePath = folderTrustStorePath()) {
  if (!existsSync(filePath)) return []
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    const list = Array.isArray(raw?.records) ? raw.records : []
    const seen = new Set()
    const records = []
    for (const r of list) {
      if (!isRecord(r) || seen.has(recordKey(r))) continue
      seen.add(recordKey(r))
      if (r.v === 3) {
        records.push(r)
        continue
      }
      records.push({
        v: r.v,
        path: r.path,
        digest: r.digest,
        files: r.files.map(({ path, sha256 }) => ({ path, sha256 })),
        trustedAt: r.trustedAt,
      })
    }
    return records
  } catch (err) {
    log.warn(`folder trust store unreadable: ${err?.message || err}`)
    return []
  }
}

function saveFolderTrustRecords(records, filePath = folderTrustStorePath()) {
  // Fenced: the lock must still be ours at the last moment before the rename.
  writeFileAtomic0600(filePath, JSON.stringify({ records }, null, 2), () => assertStoreLockHeld(filePath))
}

// ── Cross-process lock ───────────────────────────────────────────────────

/**
 * The store lock is a file created whole and atomically (the full body is written to a unique
 * temp file, then hard-linked to the lock path; where linking is unsupported, `O_EXCL` create
 * plus write). Its holder refreshes the file's mtime while it works (a lease). A lock is stale
 * when its lease has expired, whatever its pid says, or, when it was written under the same
 * hostname (and, on Linux, PID namespace) as this process, as soon as its holder is known to be
 * gone. A lock that is neither is live and is never reclaimed.
 *
 * Accepted limit: a process suspended for longer than the lease while holding, reclaiming or
 * creating the lock can overlap with another holder. Writes re-check ownership before the rename
 * (`assertStoreLockHeld`), which narrows but does not remove this. Specifically: a holder suspended
 * between that check and the rename; a reclaimer suspended between its guarded checks and the
 * unlink after its guard's lease expired; a creator suspended between creating and writing the lock
 * on the `O_EXCL` fallback path. A file lock without operating-system primitives cannot close them.
 */
const LOCK_LEASE_MS = 15_000
const LOCK_HEARTBEAT_MS = LOCK_LEASE_MS / 4
/** A guard is held for the length of one synchronous reclaim; this long without a refresh and it is abandoned. */
const GUARD_LEASE_MS = 15_000
/** Long enough to outlast one lease after a holder crashes. */
const LOCK_WAIT_MS = LOCK_LEASE_MS + 5_000
let lockWaitMs = LOCK_WAIT_MS
/** Test seam: how long a caller waits for the store lock. Call with no argument to restore. */
export function setLockWaitForTest(ms) {
  lockWaitMs = ms ?? LOCK_WAIT_MS
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** `readLock` that tells an unreadable file (undefined) from an absent one (null). */
const readLockForOwnership = (lockPath) => {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch (err) {
    return err?.code === 'ENOENT' ? null : undefined
  }
}

/** Test seam: replaces the read-back of a just-written lock, to make it fail. */
let lockReadBackHook = null
export function setLockReadBackHookForTest(fn) {
  lockReadBackHook = fn ?? null
}

/** The read seam covers every ownership read of the protocol, so a test can make each of them fail. */
const ownershipRead = (path) => (lockReadBackHook ? lockReadBackHook(path, readLockForOwnership) : readLockForOwnership(path))

/** Random per process: a pid alone does not tell this process from an earlier one that had the same pid. */
const PROCESS_NONCE = randomBytes(8).toString('hex')

/**
 * Where a pid is meaningful: the hostname plus, on Linux, the PID namespace. Null (unknown) when it
 * cannot be determined, which disables the fast path below.
 */
function computeDiscriminator() {
  try {
    let d = hostname()
    if (process.platform === 'linux') d += `|${readlinkSync('/proc/self/ns/pid')}`
    d = d.replace(/[\r\n]/g, '')
    return d || null
  } catch {
    return null
  }
}
let localDiscriminator = computeDiscriminator()
/** Test seam: replaces this process's discriminator (null for unknown). No argument restores. */
export function setLockDiscriminatorForTest(d) {
  localDiscriminator = d === undefined ? computeDiscriminator() : d
}

/** The mtime (ns) and size of a lock-protocol file, taken when it is judged and compared again before it is removed. */
export function statLockIdentity(path) {
  try {
    const st = statSync(path, { bigint: true })
    return { mtimeNs: st.mtimeNs, size: st.size }
  } catch {
    return null
  }
}
const sameIdentity = (a, b) => a !== null && b !== null && a !== undefined && b !== undefined && a.mtimeNs === b.mtimeNs && a.size === b.size

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

/**
 * Expired: older than the lease, or dated in the future by more than one lease. The second case
 * tolerates clock steps and skewed network file systems: such a lock is treated as expired. A live
 * holder recovers its lease at its next beat (the heartbeat sets the mtime to its own clock) only if
 * no reclaimer removed the lock first: a beat never recreates a lock file.
 */
function leaseExpired(path, leaseMs) {
  try {
    const age = Date.now() - statSync(path).mtimeMs
    return age > leaseMs || age < -leaseMs
  } catch {
    return false
  }
}

/**
 * The fast path: the holder named in a lock or guard body is known to be gone. Only for a body
 * written under this process's discriminator; any other (or none: the previous format) is left to the lease.
 * Lock bodies are `pid, token, time, nonce, discriminator`; guard bodies `pid, token, nonce, discriminator`.
 */
function holderGone(content, nonceLine, discLine, inFlight) {
  const lines = content.split('\n')
  const pid = Number.parseInt(lines[0], 10)
  if (!Number.isInteger(pid) || pid <= 0) return false
  const disc = lines[discLine]
  if (!disc || !localDiscriminator || disc !== localDiscriminator) return false
  if (pid === process.pid) {
    const nonce = lines[nonceLine]
    if (!nonce) return false
    if (nonce !== PROCESS_NONCE) return true // an earlier process that had our pid
    return !inFlight(lines[1]) // ours, and no call of ours owns it: a release that failed
  }
  return !pidAlive(pid)
}

/** Tokens of the lock calls in flight in this process (waiting or holding). */
const liveTokens = new Set()
/** Tokens of the guards this process's reclaims hold right now. */
const heldGuardTokens = new Set()

/** Stale: the lease expired, or the holder is known to be gone. Anything else is live. */
export function lockIsStale(lockPath, content) {
  if (content === null || content === undefined) return false
  return leaseExpired(lockPath, LOCK_LEASE_MS) || holderGone(content, 3, 4, (t) => liveTokens.has(t))
}

let unlinkImpl = unlinkSync
/** Test seam: replaces the unlink used to release lock-protocol files. No argument restores. */
export function setLockUnlinkForTest(fn) {
  unlinkImpl = fn ?? unlinkSync
}

let linkImpl = linkSync
/** Test seam: replaces the hard link that creates the lock. No argument restores. */
export function setLockLinkForTest(fn) {
  linkImpl = fn ?? linkSync
}

let openImpl = openSync
/** Test seam: replaces the open of the lock for the heartbeat's descriptor. No argument restores. */
export function setLockOpenForTest(fn) {
  openImpl = fn ?? openSync
}
let futimesImpl = futimesSync
/** Test seam: replaces the descriptor-based mtime refresh of the heartbeat. No argument restores. */
export function setLockFutimesForTest(fn) {
  futimesImpl = fn ?? futimesSync
}

let createHook = null
/** Test seam: called after the lock's temp file is written and before it is linked into place. */
export function setLockCreateHookForTest(fn) {
  createHook = fn ?? null
}

/**
 * Remove a lock-protocol file we own. On Windows a reader that has it open makes the
 * unlink fail transiently, and leaving our own file behind would hold everyone else off
 * for as long as this process lives, so retry briefly. Gone already is success.
 */
function unlinkOwned(path, platform = process.platform) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      unlinkImpl(path)
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      if (!isTransientLockError(err, platform) || err?.code === 'EEXIST') return false
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  return false
}

const RELEASE_RETRY_MAX_DELAY_MS = 5_000

/**
 * The release could not be done (the unlink kept failing, or the file could not be read to
 * check it): keep trying in the background, with capped backoff, without blocking the caller.
 * Stops when the file is gone or no longer matches `owned`; an unreadable file is retried.
 */
function releaseInBackground(path, owned, delayMs = 50) {
  const timer = setTimeout(() => {
    const held = readLockForOwnership(path)
    if (held === null) return
    let removed = false
    if (typeof held === 'string') {
      if (!owned(held)) return
      try { unlinkImpl(path); removed = true } catch (err) { removed = err?.code === 'ENOENT' }
    }
    if (!removed) releaseInBackground(path, owned, Math.min(delayMs * 2, RELEASE_RETRY_MAX_DELAY_MS))
  }, delayMs)
  timer.unref?.()
}

/** A guard is abandoned when its lease expired, or its holder is known to be gone. */
function guardIsAbandoned(guard, content) {
  return leaseExpired(guard, GUARD_LEASE_MS) || holderGone(content, 2, 3, (t) => heldGuardTokens.has(t))
}

const hasToken = (content) => {
  const t = content.split('\n')[1]
  return Boolean(t) && /^[\w.-]+$/.test(t) && !t.includes('-')
}
const tokenOf = (content) => (hasToken(content) ? content.split('\n')[1] : `u${sha256Hex(content).slice(0, 16)}`)
/**
 * What a guard is named for: the token of a lock that has one. A lock without a token
 * (the previous format's residue) is named by its content hash, mtime and size.
 */
const lockKey = (content, identity) => {
  if (typeof content !== 'string') return identity ? `unreadablem${identity.mtimeNs}s${identity.size}` : 'unreadable'
  return hasToken(content) || !identity ? tokenOf(content) : `${tokenOf(content)}m${identity.mtimeNs}s${identity.size}`
}

/** Test seam: called while a reclaim holds its guard, before it re-reads the lock. */
let reclaimHook = null
export function setReclaimHookForTest(fn) {
  reclaimHook = fn ?? null
}

/**
 * Remove guards left for a lock other than the current one, once their lease has expired. Only
 * called with a lock that was read successfully; their holders, if any are still alive, re-read
 * the lock and find it changed.
 */
function collectGuards(lockPath, currentKey) {
  const dir = dirname(lockPath)
  const prefix = `${basename(lockPath)}.reclaim-`
  let names
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.startsWith(prefix) || name.slice(prefix.length).split('-')[0] === currentKey) continue
    try {
      if (leaseExpired(join(dir, name), GUARD_LEASE_MS)) unlinkSync(join(dir, name))
    } catch { /* gone, or not ours to judge */ }
  }
}

/** Remove lock temp files left by a creator that died between writing and linking. */
function collectTempFiles(lockPath) {
  const dir = dirname(lockPath)
  const prefix = `${basename(lockPath)}.tmp-`
  let names
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    try {
      if (leaseExpired(join(dir, name), LOCK_LEASE_MS)) unlinkSync(join(dir, name))
    } catch { /* gone */ }
  }
}

/**
 * Remove a lock that was judged stale, without ever vacating a live one. Reclaiming is guarded
 * by a file named for the lock it is about (`<lock>.reclaim-<token of the judged lock>`), created
 * `O_EXCL` and holding its holder's pid, a token, a nonce and a discriminator. Under it the lock
 * is re-read and removed only if it is still the judged file: the same content, mtime and size
 * (a live holder refreshes the mtime). The guard is then released only if it still holds this
 * reclaim's token.
 *
 * No process deletes a guard another may hold. If a guard exists and is abandoned (its lease
 * expired, or its holder is known to be gone) it is left where it is and this reclaim escalates
 * to a guard named after that guard's token, to the same rule, to a bounded depth. Tokens are
 * random and never reused, so a name is only ever created once and removed by its own holder.
 * Leftover guards for a lock that is no longer current are collected once their lease has expired,
 * and only after a successful read of the current lock.
 * @param {string} lockPath
 * @param {string|undefined} judged the content that was judged stale; undefined when the file could not
 *   be read but its lease had expired (it is then removed only if it still cannot be read, and is still the judged file)
 * @param {{ mtimeNs: bigint, size: bigint }} identity the file's `statLockIdentity` when it was judged
 * @returns {boolean} true when this call removed the lock
 */
export function reclaimStale(lockPath, judged, identity) {
  if (!identity) return false
  const current = ownershipRead(lockPath)
  if (current === null) collectGuards(lockPath, '')
  else if (typeof current === 'string' && hasToken(current)) collectGuards(lockPath, tokenOf(current))
  let guard = `${lockPath}.reclaim-${lockKey(judged, identity)}`
  const guardToken = `${process.pid}.${randomBytes(8).toString('hex')}`
  const guardBody = `${process.pid}\n${guardToken}\n${PROCESS_NONCE}\n${localDiscriminator ?? ''}\n`
  for (let depth = 0; ; depth += 1) {
    try {
      writeFileSync(guard, guardBody, { mode: 0o600, flag: 'wx' })
      heldGuardTokens.add(guardToken)
      break
    } catch (err) {
      if (err?.code !== 'EEXIST' || depth >= RECLAIM_MAX_DEPTH) return false
      const held = ownershipRead(guard)
      if (typeof held !== 'string' || !guardIsAbandoned(guard, held)) return false
      guard = `${guard}-${tokenOf(held)}`
    }
  }
  let removed = false
  try {
    if (reclaimHook) reclaimHook()
    if (ownershipRead(lockPath) === judged && sameIdentity(statLockIdentity(lockPath), identity)) {
      try {
        unlinkSync(lockPath)
        removed = true
      } catch { /* already gone */ }
    }
  } finally {
    const back = ownershipRead(guard)
    const ours = (c) => c === guardBody
    if (back === undefined) releaseInBackground(guard, ours)
    else if (ours(back) && !unlinkOwned(guard)) releaseInBackground(guard, ours)
    heldGuardTokens.delete(guardToken)
  }
  return removed
}

/**
 * How many abandoned guards one reclaim will step over before giving up and waiting. It bounds the
 * walk down an escalation chain (one file operation per step), so a reclaim always ends; past it the
 * caller waits and retries within its own deadline, and each guard in the chain is only ever passed
 * over once its lease expired or its holder is known to be gone.
 */
const RECLAIM_MAX_DEPTH = 4

/**
 * On Windows, creating a file that another process is deleting, or has open, fails with
 * EPERM / EACCES / EBUSY instead of EEXIST. That is contention, not a fault: the caller
 * waits and retries within its deadline. Elsewhere those codes are real errors.
 */
export function isTransientLockError(err, platform = process.platform) {
  if (err?.code === 'EEXIST') return true
  return platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY')
}

/** The lock call whose critical section is running, for `assertStoreLockHeld`. */
const lockContext = new AsyncLocalStorage()

/**
 * Throws unless the store lock the running call took is still ours. The writes the lock protects
 * call it immediately before their final rename (see the note above `LOCK_LEASE_MS`).
 */
export function assertStoreLockHeld(storePath) {
  const ctx = lockContext.getStore()
  if (!ctx) throw new Error('folder trust store lock is not held')
  if (resolve(storePath) !== resolve(ctx.storePath)) throw new Error('folder trust store lock does not protect this file')
  if (fenceHook) fenceHook(ctx.lockPath)
  const back = readLockForOwnership(ctx.lockPath)
  if (typeof back !== 'string' || !back.includes(`\n${ctx.token}\n`)) throw new Error('folder trust store lock was lost')
}
let fenceHook = null
/** Test seam: called at the start of the fence check, with the lock path. */
export function setLockFenceHookForTest(fn) {
  fenceHook = fn ?? null
}

/**
 * Create the lock whole: a full body in a temp file, linked into place. EEXIST is contention
 * (thrown). Where the link is unsupported (or fails for any other reason) the lock is created
 * with `O_EXCL` and written, and the caller must confirm it.
 * @returns {'linked'|'written'}
 */
function createLock(lockPath, body, token) {
  const tmp = `${lockPath}.tmp-${token}`
  let linked = false
  try {
    writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' })
    if (createHook) createHook(lockPath, tmp)
    linkImpl(tmp, lockPath)
    linked = true
  } catch (err) {
    if (err?.code === 'EEXIST') throw err
  } finally {
    try { unlinkSync(tmp) } catch { /* never created, or collected by age */ }
  }
  if (linked) return 'linked'
  const fd = openSync(lockPath, 'wx', 0o600)
  try {
    fallbackWriteImpl(fd, body)
  } catch (err) {
    // The file is ours (we just created it) and is empty or partial: take it away before failing.
    try { closeSync(fd) } catch { /* closed below if not */ }
    try { unlinkSync(lockPath) } catch { /* gone */ }
    throw err
  }
  closeSync(fd)
  return 'written'
}

let fallbackWriteImpl = (fd, body) => { writeSync(fd, body) }
/** Test seam: replaces the write of the lock body on the `O_EXCL` fallback. No argument restores. */
export function setLockFallbackWriteForTest(fn) {
  fallbackWriteImpl = fn ?? ((fd, body) => { writeSync(fd, body) })
}

export async function withInterprocessLock(storePath, fn) {
  const lockPath = `${storePath}.lock`
  const dir = dirname(lockPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const deadline = Date.now() + lockWaitMs
  const token = `${process.pid}.${randomBytes(8).toString('hex')}`
  liveTokens.add(token)
  try {
    return await acquireAndRun(lockPath, token, deadline, fn, storePath)
  } finally {
    liveTokens.delete(token)
  }
}

async function acquireAndRun(lockPath, token, deadline, fn, storePath) {
  const body = `${process.pid}\n${token}\n${Date.now()}\n${PROCESS_NONCE}\n${localDiscriminator ?? ''}\n`
  const isOurs = (content) => typeof content === 'string' && content.includes(`\n${token}\n`)
  let wrote = false
  // Giving up: our file may still be on disk (a failed release, reads that kept failing), so keep
  // trying to remove it in the background rather than leave it to block everyone else.
  const timedOut = () => {
    if (wrote) releaseInBackground(lockPath, isOurs)
    return new Error('folder trust store is locked by another process')
  }
  collectTempFiles(lockPath)
  // A reclaim that frees the lock just as the wait runs out still earns one more acquire. One in
  // total, not one per reclaim: locks that keep reappearing stale must still end at the deadline.
  let pastDeadlineAttemptUsed = false
  for (;;) {
    try {
      const how = createLock(lockPath, body, token)
      wrote = true
      if (how === 'linked') break
      // Written in place (the fallback): read it back. A read that fails (a transient Windows
      // error, a scanner holding the file) is retried; if ownership still cannot be confirmed,
      // our own just-written file is removed (its token is known) rather than left to block us.
      let confirmed = false
      for (let attempt = 0; attempt < 5 && !confirmed; attempt += 1) {
        const back = ownershipRead(lockPath)
        // A bounded (10 ms, at most 5 times) synchronous pause: this retry sits between two
        // synchronous steps of the protocol and must not yield, and the bound keeps the event loop
        // from being held for more than about 50 ms.
        if (back === undefined) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue }
        if (isOurs(back)) confirmed = true
        break
      }
      if (confirmed) break
      // Only an absent or our own file is removed; an unreadable one is not known to be ours.
      const now = ownershipRead(lockPath)
      if (now === null || isOurs(now)) unlinkOwned(lockPath)
    } catch (err) {
      if (!isTransientLockError(err)) throw err
      // Stat before reading: a file replaced in between then fails the identity comparison under the guard.
      const identity = statLockIdentity(lockPath)
      const content = ownershipRead(lockPath)
      if (isOurs(content)) {
        // Our own file from an earlier pass whose read-back failed: ours to run under.
        break
      }
      // An unreadable lock is judged by its lease alone.
      const stale = content === undefined ? leaseExpired(lockPath, LOCK_LEASE_MS) : lockIsStale(lockPath, content)
      if (identity && stale && reclaimStale(lockPath, content, identity)) {
        // Progress was made and the lock is free: go round again. Past the deadline that is a
        // single further attempt (`createLock` still refuses under contention); a held lock never
        // gets here, and the next failure ends at the deadline check below.
        if (Date.now() > deadline) {
          if (pastDeadlineAttemptUsed) throw timedOut()
          pastDeadlineAttemptUsed = true
        }
        continue
      }
    }
    if (Date.now() > deadline) throw timedOut()
    await sleep(20)
  }
  // The lease: refresh the lock's mtime while we hold it, so a live holder is never judged stale.
  // Through a descriptor opened on our own file, so a replacement at the path is never refreshed.
  let fd = null
  let notOurs = false
  // Keep a descriptor only for a file that is ours. A failed open or read (a scanner holding the
  // file, say) is retried on the next beat; a file that is not ours is never refreshed or retried.
  const openOwn = () => {
    let opened = null
    try {
      opened = openImpl(lockPath, 'r+')
      if (isOurs(readFileSync(opened, 'utf8'))) { fd = opened; return }
      notOurs = true
    } catch { /* retried at the next beat */ }
    if (opened !== null) { try { closeSync(opened) } catch { /* already closed */ } }
  }
  openOwn()
  const heartbeat = setInterval(() => {
    try {
      if (fd === null && !notOurs) openOwn()
      if (fd !== null) {
        const t = new Date()
        futimesImpl(fd, t, t)
      }
    } catch { /* the next beat tries again */ }
  }, LOCK_HEARTBEAT_MS)
  heartbeat.unref?.()
  try {
    return await lockContext.run({ lockPath, token, storePath }, fn)
  } finally {
    clearInterval(heartbeat)
    // Closed before the unlink: an open descriptor can make the unlink fail on Windows.
    if (fd !== null) { try { closeSync(fd) } catch { /* nothing to release */ } }
    const back = ownershipRead(lockPath)
    if (back === undefined) releaseInBackground(lockPath, isOurs)
    else if (isOurs(back) && !unlinkOwned(lockPath)) releaseInBackground(lockPath, isOurs)
  }
}

function withStoreLock(storePath, fn) {
  return withTrustStoreLock(storePath, () => withInterprocessLock(storePath, fn))
}

// ── Cache (display only) ─────────────────────────────────────────────────

const scanCache = new Map()
// Scans without a copy review, for the status line only. Never shown as a review.
const directCache = new Map()
let cacheGeneration = 0

/** Drop every cached scan. Called on any trust change so it takes effect at once. */
export function invalidateFolderTrustCache() {
  cacheGeneration += 1
  inflight.clear()
  scanCache.clear()
  directCache.clear()
}

const freshHit = (realPath) => {
  const hit = scanCache.get(realPath)
  return hit && Date.now() - hit.at <= SCAN_CACHE_TTL_MS ? hit.scan : null
}

function scanCached(cwd, useCache) {
  if (useCache) {
    const r = resolveRealPath(cwd)
    const hit = r.error ? null : freshHit(r.path)
    if (hit) return hit
  }
  // A launch decision never reads the cache; its scan does feed it for display callers.
  const scan = scanFolderTrust(cwd, DISPLAY_LIMITS)
  scanCache.set(scan.realPath, { at: Date.now(), scan })
  return scan
}

// ── Off-thread scans ─────────────────────────────────────────────────────
//
// Two lanes, each with its own worker thread and one scan at a time: `display`
// (cacheable, shared per folder) and `launch` (a fresh scan per decision, never
// cached or shared). A scan that does not answer within WORKER_SCAN_TIMEOUT_MS has
// its worker terminated; the next request gets a fresh worker.

/** Longest one off-thread scan may run before its worker is terminated. */
export const WORKER_SCAN_TIMEOUT_MS = 5000

let workerUrl = new URL('./folder-trust-worker.js', import.meta.url)
let workerTimeoutMs = WORKER_SCAN_TIMEOUT_MS
let workerFactory = null
/** Test seam: the worker script, the per-scan timeout (a number, or a function of the folder), and a factory standing in for `new Worker`. No argument restores. */
export function setWorkerForTest({ url, timeoutMs, factory } = {}) {
  workerUrl = url ?? new URL('./folder-trust-worker.js', import.meta.url)
  workerTimeoutMs = timeoutMs ?? WORKER_SCAN_TIMEOUT_MS
  workerFactory = factory ?? null
  for (const lane of [displayLane, launchLane]) {
    const rec = lane.rec
    lane.rec = null
    if (rec) {
      rec.w.terminate().catch(() => {})
      settleActive(rec, new Error('scan worker replaced'))
    }
  }
}

const START_FAILURES = new Set(['ERR_MODULE_NOT_FOUND', 'ERR_WORKER_PATH', 'ERR_WORKER_INIT_FAILED', 'ERR_WORKER_UNSUPPORTED_OPERATION'])
const workerError = (code, message) => Object.assign(new Error(message), { code })

const newLane = () => ({ rec: null, queue: [] })
const displayLane = newLane()
const launchLane = newLane()

let workerScans = 0
/** Test seam: how many scans have been handed to a worker. */
export function workerScanCountForTest() {
  return workerScans
}

/** Settle the request a worker record is running, once. */
function settleActive(rec, err, scan) {
  const req = rec.active
  if (!req) return
  rec.active = null
  clearTimeout(req.timer)
  if (err) req.reject(err)
  else req.resolve(scan)
}

/**
 * A worker record has stopped (error, exit, timeout). It rejects ITS OWN request
 * only, and replaces the lane's worker only if it is still the lane's current one:
 * a late event from an older worker cannot touch its replacement.
 */
function retire(lane, rec, err) {
  if (lane.rec === rec) lane.rec = null
  settleActive(rec, err)
  pump(lane)
}

function startWorker(lane) {
  const w = workerFactory ? workerFactory() : new Worker(workerUrl, { env: SHARE_ENV })
  const rec = { w, active: null }
  w.on('message', ({ id, scan }) => {
    if (!rec.active || rec.active.id !== id) return
    if (lane.rec === rec) w.unref() // idle: never keeps the process alive
    settleActive(rec, scan ? null : workerError('WORKER_SCAN_FAILED', 'scan failed'), scan)
    pump(lane)
  })
  // A worker that could not even start (its script cannot be loaded) is "unavailable"; any other
  // error or exit, after it started, is a crash.
  w.on('error', (err) => retire(lane, rec, START_FAILURES.has(err?.code) ? workerError('WORKER_UNAVAILABLE', err.message) : err))
  w.on('exit', () => retire(lane, rec, new Error('scan worker exited')))
  // After the listeners: adding a 'message' listener would otherwise re-ref the worker's port.
  w.unref()
  lane.rec = rec
  return rec
}

let nextId = 1
/** Hand the next queued request to the lane's worker when it is idle. */
function pump(lane) {
  if (lane.queue.length === 0) return
  if (lane.rec?.active) return
  let rec = lane.rec
  const req = lane.queue.shift()
  try {
    rec ??= startWorker(lane)
  } catch (err) {
    req.reject(workerError('WORKER_UNAVAILABLE', err?.message || 'scan worker could not be created'))
    pump(lane)
    return
  }
  workerScans += 1
  rec.active = req
  req.id = nextId++
  const timeoutMs = typeof workerTimeoutMs === 'function' ? workerTimeoutMs(req.cwd) : workerTimeoutMs
  req.timer = setTimeout(() => {
    // Only this worker is stopped; whatever is queued behind runs on a fresh one.
    rec.w.terminate().catch(() => {})
    retire(lane, rec, workerError('WORKER_TIMEOUT', 'scan timed out'))
  }, timeoutMs)
  rec.w.ref() // a scan in flight keeps the process alive until it answers
  rec.w.postMessage({ id: req.id, cwd: req.cwd, limits: req.limits, purpose: lane === launchLane ? 'launch' : 'display' })
}

/**
 * Run one scan in the lane's worker. Rejects with `code` WORKER_TIMEOUT when it does
 * not answer in time, WORKER_SCAN_FAILED when the scan itself failed, otherwise (the
 * worker could not be created, or died) with a plain error.
 */
function scanInWorker(lane, cwd, limits) {
  return new Promise((resolve, reject) => {
    lane.queue.push({ cwd, limits, resolve, reject, id: 0, timer: null })
    pump(lane)
  })
}

/** What a display caller sees for a scan that timed out: not reviewable, never trusted. */
export function incompleteScan(cwd, why, timedOut = true) {
  const files = []
  return {
    realPath: resolveRealPath(cwd).path,
    files,
    digest: sha256Hex(canonicalJson(files)),
    summary: {
      files: [], mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [],
      counts: { agents: 0, skills: 0, commands: 0 },
      warnings: [why], hasCommandBearingFiles: false, untrustable: true,
    },
    hasCommandBearingFiles: false,
    hardIncomplete: true,
    // The scan did not answer in time: the folder was not reviewed, which says nothing
    // about whether it changed. Display only.
    timedOut,
  }
}

const inflight = new Map()

/**
 * Scan for DISPLAY without blocking the main thread: a fresh cached scan, else one
 * run in a worker thread (the in-thread scan only if the worker is unavailable or
 * died; a scan that TIMED OUT is shown as not reviewable, never re-run here).
 * Concurrent requests for one folder share one scan. Any result, an incomplete one
 * included, is cached for SCAN_CACHE_TTL_MS. Never used for a launch decision.
 */
async function scanForDisplay(cwd) {
  const r = resolveRealPath(cwd)
  const hit = r.error ? null : freshHit(r.path)
  if (hit) return hit
  let pendingScan = inflight.get(r.path)
  if (!pendingScan) {
    const generation = cacheGeneration
    const promise = scanInWorker(displayLane, cwd, DISPLAY_LIMITS)
      .catch((err) => (err?.code === 'WORKER_TIMEOUT'
        ? incompleteScan(cwd, `${TOO_LARGE} (the search took too long)`)
        : scanFolderTrust(cwd, DISPLAY_LIMITS)))
      .then((scan) => {
        // A trust change while this ran invalidated the cache: do not store a stale scan.
        if (generation === cacheGeneration) scanCache.set(scan.realPath, { at: Date.now(), scan })
        return scan
      })
      .finally(() => { if (inflight.get(r.path) === promise) inflight.delete(r.path) })
    pendingScan = promise
    inflight.set(r.path, promise)
  }
  return pendingScan
}

/**
 * The trust state of `cwd` for a LAUNCH decision, computed off the main thread: a
 * fresh scan started now, in the launch lane. It never reads or writes the display
 * cache and is never shared with another request. A timeout, a failed scan, or a worker
 * that errored or exited is reported as `untrusted` (fail closed); the in-thread scan
 * runs only when the worker cannot be created at all, and then with the display budget.
 * That budget bounds the nested walk, not every synchronous filesystem call: a limit we accept.
 * @returns {Promise<{ status: 'trusted'|'untrusted', realPath: string, digest: string, summary: object }>}
 */
export async function getFolderTrustStateForLaunch(cwd) {
  // A plainly unrelated, unrecorded folder needs no walk. A possible copy does.
  const real = resolveRealPath(cwd)
  if (real.error || decideWithoutScan(cwd) === false) {
    const none = incompleteScan(cwd, FOLDER_TRUST_WARNING_PREFIX.notTrusted, false)
    return { status: 'untrusted', realPath: none.realPath, digest: none.digest, summary: none.summary }
  }
  let scan
  try {
    scan = await scanInWorker(launchLane, cwd, {})
  } catch (err) {
    if (err?.code === 'WORKER_UNAVAILABLE') {
      // The worker could not be created at all: scan here, with the display wall-clock
      // budget so a slow folder is incomplete (untrusted) rather than a stalled daemon.
      scan = scanFolderTrust(cwd, DISPLAY_LIMITS, { purpose: 'launch' })
    } else {
      // A timeout, a failed scan, or a worker that errored or exited mid-scan: not allowed.
      scan = incompleteScan(cwd, FOLDER_TRUST_WARNING_PREFIX.couldNotReview)
    }
  }
  return resolveFolderTrust(cwd, { purpose: 'launch', scan })
}

/** The trust state of `cwd` for display, computed off-thread. Same shape as getFolderTrustState. */
export async function getFolderTrustStateForDisplay(cwd) {
  const scan = await scanForDisplay(cwd)
  return resolveFolderTrust(cwd, { scan })
}

/**
 * The state if a fresh scan is cached, else null (and a worker scan is started to
 * warm the cache). For emitters that must answer synchronously.
 */
export function getFolderTrustStateIfCached(cwd) {
  const r = resolveRealPath(cwd)
  const hit = r.error ? null : freshHit(r.path)
  if (hit) {
    return resolveFolderTrust(cwd, { scan: hit })
  }
  scanForDisplay(cwd).catch(() => {})
  return null
}

function statusOf(scan) {
  return resolveFolderTrust(scan.realPath, { scan }).status
}

/**
 * The resolved trust state of `cwd`: direct approval or verified copy trust,
 * otherwise `untrusted`. Nothing loads without `trusted`.
 *
 * @param {string} cwd
 * @param {{ cached?: boolean }} [opts] - `cached` reuses a scan up to 2 s old (display only)
 * @returns {{ status: 'trusted'|'untrusted', realPath: string, digest: string, summary: object }}
 */
export function getFolderTrustState(cwd, { cached = false } = {}) {
  const scan = scanCached(cwd, cached)
  return resolveFolderTrust(cwd, { scan })
}

/** True only when the resolver authorizes direct or verified copy trust. */
export function isFolderTrusted(cwd, opts) {
  if (typeof cwd !== 'string' || cwd === '') return false
  return getFolderTrustState(cwd, opts).status === 'trusted'
}

/**
 * Record trust for the folder's CURRENT settings, but only if they are still the
 * ones the owner reviewed (`expectedDigest`). Returns the new state, or
 * `{ ok: false, code, error }`.
 *
 * @param {string} cwd
 * @param {string} expectedDigest - the digest of the summary the owner saw
 * @param {string} [expectedCopyDigest] - the separately reviewed copy-set digest
 */
export async function trustFolder(cwd, expectedDigest, expectedCopyDigest) {
  if (typeof cwd !== 'string' || cwd === '') return { ok: false, status: 'untrusted', code: 'FOLDER_TRUST_NOT_APPLIED', error: 'no folder' }
  return withStoreLock(folderTrustStorePath(), async () => {
    let scan = scanFolderTrust(cwd, DISPLAY_LIMITS, { purpose: 'direct' })
    // The copy walks are needed only to check and save a copy approval, and only when the
    // reviewed files are still the same: this runs on the main thread.
    if (expectedCopyDigest !== undefined && !scan.hardIncomplete && scan.digest === expectedDigest) {
      scan = scanFolderTrust(cwd, DISPLAY_LIMITS, { purpose: 'display' })
    }
    const base = resolveFolderTrust(cwd, { scan })
    if (scan.hardIncomplete) {
      return { ok: false, ...base, status: 'untrusted', code: 'FOLDER_TRUST_UNTRUSTABLE', error: 'This folder could not be fully reviewed' }
    }
    if (typeof expectedDigest !== 'string' || expectedDigest !== scan.digest || (expectedCopyDigest !== undefined && expectedCopyDigest !== scan.copyReview?.copySet.digest)) {
      return { ok: false, ...base, status: statusOf(scan), code: 'FOLDER_TRUST_CHANGED', error: 'The folder changed since it was reviewed' }
    }
    const records = loadFolderTrustRecords().filter((r) => r.path !== scan.realPath && !hasWorktreeDeny([r], scan.realPath, scan.proof))
    records.push({
      v: FOLDER_TRUST_RECORD_VERSION,
      path: scan.realPath,
      digest: scan.digest,
      files: scan.files,
      trustedAt: new Date().toISOString(),
    })
    if (expectedCopyDigest !== undefined && scan.copyReview?.copyRefusals.length === 0) {
      records.push({ v: 3, kind: 'copyset', path: scan.realPath, directDigest: scan.digest, copyPolicy: scan.copyReview.copyPolicy, copySet: scan.copyReview.copySet })
    }
    let warning
    try {
      saveFolderTrustRecords(records)
      try { releaseIsolatedRoot(scan.realPath) } catch (err) {
        warning = `Folder trust saved, but isolation release failed: ${err.message}`
        log.warn(warning)
      }
    } finally {
      invalidateFolderTrustCache()
    }
    return { ok: true, ...resolveFolderTrust(cwd, { scan, records }), ...(warning ? { warning } : {}) }
  })
}

/** Revoke direct approval and save a deny in the same locked write, so no later check can
 * bring trust back by itself. `scope: 'main'` revokes a main folder on behalf of a worktree:
 * removing its approval already ends every copy, so it needs no deny. */
export async function untrustFolder(cwd, { scope } = {}) {
  if (typeof cwd !== 'string' || cwd === '') return { ok: false, status: 'untrusted', code: 'FOLDER_TRUST_NOT_APPLIED', error: 'no folder' }
  return withStoreLock(folderTrustStorePath(), async () => {
    const rp = resolveRealPath(cwd)
    if (rp.error) return { ok: false, status: 'untrusted', code: 'FOLDER_TRUST_NOT_APPLIED', error: 'The folder could not be resolved' }
    const realPath = rp.path
    const before = loadFolderTrustRecords()
    const after = before.filter((r) => r.kind === 'deny' ? !denyRecordState(r).obsolete : r.path !== realPath)
    if (scope !== 'main') {
      const deny = denyFor(realPath)
      if (!after.some((r) => recordKey(r) === recordKey(deny))) after.push(deny)
    }
    try {
      if (JSON.stringify(after) !== JSON.stringify(before)) saveFolderTrustRecords(after)
    } finally {
      invalidateFolderTrustCache()
    }
    return { ok: true, status: 'untrusted', realPath }
  })
}

/**
 * The text of `<folder>/.claude/settings.json` if, and only if, (1) the folder is
 * currently trusted (a record matches its real path and its CURRENT full digest, and
 * the scan is complete) and (2) this file's bytes hash to exactly what the record
 * holds. Read once; the caller parses and acts on these same bytes.
 *
 * The folder-level part (1) uses the scan cache, so after the owner stops trusting
 * a folder, or a file elsewhere in it changes, the status line can keep running a
 * file that still matches its record for up to SCAN_CACHE_TTL_MS (2 s). Trust and
 * untrust invalidate the cache at once. The file hash (2) is never cached.
 *
 * @param {string} cwd
 * @returns {string|null}
 */
export function readTrustedProjectSettings(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null
  const rp = resolveRealPath(cwd)
  if (rp.error) return null
  const record = loadFolderTrustRecords().find((r) => r.v === 2 && r.path === rp.path)
  if (!record) return null
  // Runs on the main thread, and only a direct approval counts here: no copy walk.
  const kept = directCache.get(rp.path)
  let scan = freshHit(rp.path) ?? (kept && Date.now() - kept.at <= SCAN_CACHE_TTL_MS ? kept.scan : null)
  if (!scan) {
    scan = scanFolderTrust(cwd, DISPLAY_LIMITS, { purpose: 'direct' })
    directCache.set(rp.path, { at: Date.now(), scan })
  }
  if (resolveFolderTrust(cwd, { purpose: 'statusline', scan }).status !== 'trusted') return null
  const target = join(rp.path, '.claude', 'settings.json')
  const want = record.files.find((f) => f.path === target)?.sha256
  if (!want) return null
  const r = readRegular(target, newScan())
  if (!r || r.hard) return null
  return sha256Buf(r.buf) === want ? r.buf.toString('utf8') : null
}

/**
 * The trust status and real path to report after a change failed. A folder with no
 * record and no possible worktree proof is untrusted without a scan; others use a worker.
 * @returns {Promise<{ status: 'trusted'|'untrusted', realPath: string }>}
 */
export async function getFolderTrustStatusForReply(cwd) {
  const r = resolveRealPath(cwd)
  if (r.error || decideWithoutScan(cwd) === false) return { status: 'untrusted', realPath: r.path }
  const state = await getFolderTrustStateForDisplay(cwd)
  return { status: state.status, realPath: state.realPath }
}
