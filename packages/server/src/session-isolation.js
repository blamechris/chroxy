import { realpathSync, readFileSync, statSync, lstatSync, fstatSync, constants, mkdirSync, openSync, writeFileSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { resolve, dirname, basename, join, isAbsolute, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { configPath, configDir, canonicalPath } from './config-dir.js'
import { createLogger } from './logger.js'
import { isPathWithin } from './utils/path-containment.js'

const log = createLogger('git-isolation')
const refusalNotices = new Set()
const REGISTRY_LOCK_TIMEOUT_MS = 5000
const REGISTRY_LOCK_INITIAL_BACKOFF_MS = 5
const REGISTRY_LOCK_MAX_BACKOFF_MS = 50

export const ISOLATED_GIT_ERROR = 'Git actions from the dashboard are unavailable for isolated sessions'
export const ISOLATED_ROOT_CONTAINS_CONFIG = 'ISOLATED_ROOT_CONTAINS_CONFIG'

// POSIX shells close and reopen the quote around a single quote; PowerShell doubles
// it, and also treats the typographic single quotes as quote characters.
export const shellQuote = value => process.platform === 'win32'
  ? `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, ch => ch + ch)}'`
  : `'${value.replaceAll("'", "'\\''")}'`

// The quoting above targets PowerShell on Windows, so the hint names the shell.
const runHint = () => process.platform === 'win32' ? 'in PowerShell run' : 'run'

export function isolatedGitError(cwd) {
  return `${ISOLATED_GIT_ERROR}. To release registrations, ${runHint()}: chroxy isolation release ${typeof cwd === 'string' && cwd ? shellQuote(cwd) : '<path>'}`
}

/** Worktree placement does not change the provider's execution boundary. */
export function sessionRunsIsolated(entry) {
  const capabilities = entry?.session?.constructor?.capabilities
  let nativeSandbox = false
  if (capabilities?.nativeSandbox) {
    try {
      nativeSandbox = (entry.session.getCodexSandbox?.() ?? entry.codexSandbox) !== 'danger-full-access'
    } catch { nativeSandbox = true }
  }
  return Boolean(entry && (
    capabilities?.containerized || nativeSandbox ||
    (entry.codexSandbox && entry.codexSandbox !== 'danger-full-access') ||
    entry.sandbox || entry.isolation === 'sandbox' || entry.isolation === 'container' ||
    entry.environmentId
  ))
}

function canonical(path) {
  // Let the filesystem follow symlinks BEFORE interpreting '..', just as a
  // provider using this cwd does. resolve()/join() would collapse it too early.
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`
  try { return realpathSync.native(absolute) } catch (err) {
    if (err.code === 'ENOENT') {
      const parent = dirname(absolute)
      return parent === absolute ? absolute : join(canonical(parent), basename(absolute))
    }
    throw err
  }
}

/** Read metadata only from regular files, including after opening the descriptor. */
function readRegularFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('Git metadata must be a regular file')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Git metadata must be a regular file')
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}

/** Resolve the containing repository and common directory without invoking git. */
export function gitRepositoryLayout(cwd) {
  let path = canonical(cwd)
  for (;;) {
    const dotGit = join(path, '.git')
    let gitDir
    try {
      const target = canonical(dotGit)
      const stat = lstatSync(target)
      if (stat.isDirectory()) gitDir = target
      else if (stat.isFile()) {
        const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readRegularFile(target))
        if (!match) throw new Error('Cannot resolve repository directory')
        gitDir = resolve(path, match[1])
      } else throw new Error('Git metadata must be a regular file or directory')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    // A bare common directory has no .git child.
    if (!gitDir) {
      try {
        if (statSync(join(path, 'HEAD')).isFile() && statSync(join(path, 'objects')).isDirectory() && statSync(join(path, 'refs')).isDirectory()) gitDir = path
      } catch (err) { if (err.code !== 'ENOENT') throw err }
    }
    if (gitDir) {
      let commonDir = gitDir
      try {
        const value = readRegularFile(join(gitDir, 'commondir')).trim()
        if (!value || /[\r\n]/.test(value)) throw new Error('Cannot resolve repository common directory')
        commonDir = resolve(gitDir, value)
      } catch (err) { if (err.code !== 'ENOENT') throw err }
      return { root: path, gitDir: canonical(gitDir), commonDir: canonical(commonDir), linked: canonical(gitDir) !== canonical(commonDir) }
    }
    const parent = dirname(path)
    if (parent === path) return null
    path = parent
  }
}

// Every read refreshes the file so the supervisor sees roots registered by the
// daemon since it started. Registrations persist until explicitly released.
// Folders used before registration are not discovered retrospectively.
function readRoots() {
  let state
  try { state = JSON.parse(readRegularFile(configPath('isolated-git-roots.json'))) } catch (err) {
    if (err.code === 'ENOENT') return []
    throw new Error('Isolated git roots could not be loaded; host git is unavailable')
  }
  if (state?.version !== 1 || !Array.isArray(state.roots) || state.roots.some(root =>
    typeof root?.path !== 'string' || !isAbsolute(root.path) ||
    (root.commonDir !== null && (typeof root.commonDir !== 'string' || !isAbsolute(root.commonDir))) ||
    (root.gitDir != null && (typeof root.gitDir !== 'string' || !isAbsolute(root.gitDir))) ||
    (root.dev != null && !/^\d+$/.test(String(root.dev))) ||
    (root.ino != null && !/^\d+$/.test(String(root.ino))) ||
    (root.birthtimeNs != null && !/^\d+$/.test(String(root.birthtimeNs))))) {
    throw new Error('Isolated git roots are invalid; host git is unavailable')
  }
  return state.roots
}

function compactRoots(roots) {
  // A descendant can carry a distinct repository boundary or directory identity.
  // Keep its complete registration; only identical records are redundant.
  return [...new Map(roots.map(root => [JSON.stringify(root), root])).values()]
}

export function listIsolatedRoots() {
  return compactRoots(readRoots())
}

function registryLockTimeout(lock) {
  let holder, timestamp
  try {
    timestamp = lstatSync(lock).mtimeMs
    holder = JSON.parse(readRegularFile(lock))
    if (Number.isFinite(holder?.timestamp) && holder.timestamp > 0) timestamp = holder.timestamp
  } catch { /* Metadata is diagnostic; an unreadable lock still blocks updates. */ }
  const pid = Number.isSafeInteger(holder?.pid) && holder.pid > 0 ? holder.pid : 'unknown'
  const age = Number.isFinite(timestamp) ? `${Math.max(0, Math.floor(Date.now() - timestamp))}ms` : 'unknown'
  return new Error(`Isolation registry lock timed out at ${shellQuote(lock)} (holder pid: ${pid}, age: ${age}; the pid may belong to the daemon or a chroxy isolation CLI process); retry later; if no chroxy process is running, remove ${shellQuote(lock)}`)
}

function withRegistryLock(fn) {
  const lock = configPath('isolated-git-roots.json.lock')
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + REGISTRY_LOCK_TIMEOUT_MS
  const wait = new Int32Array(new SharedArrayBuffer(4))
  let backoffMs = REGISTRY_LOCK_INITIAL_BACKOFF_MS
  let fd
  for (;;) {
    try { fd = openSync(lock, 'wx', 0o600); break } catch (err) {
      // On Windows a lock file another process has just removed stays
      // "delete pending" until that process closes it, and creating it
      // meanwhile fails with EPERM; that is the same wait as EEXIST.
      const busy = err.code === 'EEXIST' || (process.platform === 'win32' && err.code === 'EPERM')
      if (!busy) throw err
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) throw err.code === 'EEXIST' ? registryLockTimeout(lock) : err
      // Equal jitter spreads contenders out as the capped backoff grows.
      const delayMs = backoffMs * (0.5 + Math.random() / 2)
      Atomics.wait(wait, 0, 0, Math.min(delayMs, remainingMs))
      backoffMs = Math.min(backoffMs * 2, REGISTRY_LOCK_MAX_BACKOFF_MS)
    }
  }
  try {
    const metadata = Buffer.from(JSON.stringify({ pid: process.pid, timestamp: Date.now() }))
    let offset = 0
    while (offset < metadata.length) offset += writeSync(fd, metadata, offset, metadata.length - offset)
    return fn()
  } finally {
    try {
      const owned = fstatSync(fd)
      const current = lstatSync(lock)
      if (owned.dev === current.dev && owned.ino === current.ino) unlinkSync(lock)
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`Isolation registry lock cleanup failed at ${shellQuote(lock)}: ${err.message}`)
    } finally {
      try { closeSync(fd) } catch (err) { log.warn(`Isolation registry lock close failed: ${err.message}`) }
    }
  }
}

function writeRoots(roots) {
  const file = configPath('isolated-git-roots.json')
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  let fd
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, roots }), { flag: 'wx', mode: 0o600 })
    // A read-only handle cannot be flushed on Windows (EPERM).
    fd = openSync(temp, 'r+')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temp) } catch (err) { if (err.code !== 'ENOENT') throw err }
  }
}

export function rememberSessionGitBoundary(entry, { environmentCwd } = {}) {
  if (!sessionRunsIsolated(entry)) return
  // Validate every spelling before taking the lock or recording any folder.
  const folders = new Set()
  const privateRoots = new Set([resolve(configDir()), canonicalPath(configDir(), realpathSync.native)])
  for (const path of [entry.cwd, entry.worktreePath, environmentCwd, entry.environmentCwd]) {
    if (typeof path !== 'string' || !path) continue
    const absolute = resolve(path)
    let real = absolute
    try { real = canonical(path) } catch { /* Keep the path even when it cannot be resolved. */ }
    // Retain the lexical alias as well as its physical target: host git must
    // still refuse that spelling after a symlink is removed or repointed.
    for (const value of new Set([absolute, real])) {
      if ([...privateRoots].some(root => isPathWithin(root, value))) {
        const err = new Error(`Cannot open an isolated session in ${JSON.stringify(path)} because it contains the Chroxy config directory. Open the session in the project folder instead.`)
        err.code = ISOLATED_ROOT_CONTAINS_CONFIG
        throw err
      }
      folders.add(value)
    }
  }
  return withRegistryLock(() => {
    const roots = readRoots()
    for (const value of folders) {
      let stat, layout
      try { stat = statSync(value, { bigint: true }) } catch { /* Identity is optional. */ }
      try { layout = gitRepositoryLayout(value) } catch { /* Registration does not require readable git metadata. */ }
      roots.push({ path: value, commonDir: layout?.commonDir || null, gitDir: layout?.gitDir || null,
        dev: stat ? String(stat.dev) : null, ino: stat ? String(stat.ino) : null,
        birthtimeNs: birthtime(stat) })
    }
    writeRoots(compactRoots(roots))
  })
}

function birthtime(stat) {
  return stat?.birthtimeNs > 0n ? String(stat.birthtimeNs) : null
}

function rootMissing(root) {
  try { lstatSync(root.path); return false } catch (err) { return err.code === 'ENOENT' || err.code === 'ENOTDIR' }
}

function matchesIdentity(root, stat) {
  return root.dev != null && root.ino != null && root.dev === String(stat.dev) && root.ino === String(stat.ino) &&
    (!birthtime(stat) || root.birthtimeNs === birthtime(stat))
}

/**
 * Whether a missing recorded folder is provably the folder being released. Release
 * is stricter than refusal: without a real inode and a creation time on both sides,
 * a reused inode could belong to another folder, so the record is kept.
 */
export function missingRootIsSameFolder(root, stat) {
  const born = birthtime(stat)
  return root.dev != null && root.ino != null && root.ino !== '0' && stat.ino !== 0n && born !== null &&
    root.birthtimeNs != null && root.dev === String(stat.dev) && root.ino === String(stat.ino) && root.birthtimeNs === born
}

/** Folder trust releases an exact canonical root; the CLI can release descendants. */
export function releaseIsolatedRoot(cwd, { descendants = false } = {}) {
  return withRegistryLock(() => {
    const paths = [resolve(cwd)]
    try { paths.push(canonical(cwd)) } catch { /* The recorded spelling is still releasable. */ }
    let identity
    try { identity = statSync(cwd, { bigint: true }) } catch { /* Missing folders can still be released. */ }
    const roots = readRoots()
    const recordedPaths = new Map(roots.map(root => [root, canonicalPath(root.path, realpathSync.native)]))
    const remaining = roots.filter(root => {
      const recorded = recordedPaths.get(root)
      let recordedIdentity
      try { recordedIdentity = statSync(root.path, { bigint: true }) } catch { /* Missing folders may still match their saved identity. */ }
      const sameIdentity = identity && (recordedIdentity
        ? identity.ino !== 0n && recordedIdentity.ino !== 0n && identity.dev === recordedIdentity.dev && identity.ino === recordedIdentity.ino
        : rootMissing(root) && missingRootIsSameFolder(root, identity))
      return !paths.some(path => descendants ? isPathWithin(recorded, path) : recorded === path) &&
        !sameIdentity
    })
    writeRoots(compactRoots(remaining))
    for (const root of roots) {
      if (!remaining.includes(root)) refusalNotices.delete(`${configPath('isolated-git-roots.json')}:${root.path}`)
    }
    const ancestor = remaining.find(root => paths.some(path => isPathWithin(path, recordedPaths.get(root))))
    return { removed: roots.length - remaining.length, ancestorCovered: Boolean(ancestor), ancestorPath: ancestor?.path ?? null }
  })
}

function directoryIdentities(paths) {
  const identities = []
  const seen = new Set()
  for (let path of paths) {
    for (;;) {
      if (seen.has(path)) break
      seen.add(path)
      try {
        const stat = statSync(path, { bigint: true })
        if (stat.isDirectory()) identities.push(stat)
      } catch { /* Missing or unreadable ancestors have no observable identity. */ }
      const parent = dirname(path)
      if (parent === path) break
      path = parent
    }
  }
  return identities
}

function refuseRegisteredRoot(root) {
  const notice = `${configPath('isolated-git-roots.json')}:${root.path}`
  if (!refusalNotices.has(notice)) {
    refusalNotices.add(notice)
    log.warn(`Daemon git refused for registered root ${JSON.stringify(root.path)}. To trust it again, ${runHint()}: chroxy isolation release ${shellQuote(root.path)}`)
  }
  throw new Error(isolatedGitError(root.path))
}

export function assertHostGitAllowed(cwd) {
  if (typeof cwd !== 'string' || !cwd) throw new Error('Git requires a working directory')
  const paths = [resolve(cwd), canonical(cwd)]
  const roots = readRoots()
  const privateRoot = canonicalPath(configDir(), realpathSync.native)
  if (roots.some(root => isPathWithin(privateRoot, canonicalPath(root.path, realpathSync.native)))) {
    throw new Error('The config directory is inside an isolated root; move the config directory outside isolated roots before using host git')
  }
  // A registered path remains unavailable even when its git metadata cannot be read.
  for (const root of roots) {
    if (paths.some(path => isPathWithin(path, root.path) || isPathWithin(root.path, path))) refuseRegisteredRoot(root)
  }
  const repository = gitRepositoryLayout(cwd)
  const identities = directoryIdentities([...paths, ...(repository ? [repository.gitDir, repository.commonDir] : [])])
  for (const root of roots) {
    let blocked = false
    try {
      const rootPaths = [root.path]
      try { rootPaths.push(canonical(root.path)) } catch { /* Retain the recorded boundary. */ }
      blocked = (rootMissing(root) && identities.some(stat => matchesIdentity(root, stat))) ||
        paths.some(path => rootPaths.some(value => isPathWithin(path, value) || isPathWithin(value, path))) ||
        (repository && (rootPaths.some(value => isPathWithin(value, repository.root) ||
          isPathWithin(repository.gitDir, value) || isPathWithin(repository.commonDir, value)) ||
          [root.commonDir, root.gitDir].some(value => value &&
            (repository.commonDir === value || repository.gitDir === value))))
    } catch { /* A root's unavailable metadata must not interrupt unrelated checks. */ }
    if (blocked) refuseRegisteredRoot(root)
  }
}
