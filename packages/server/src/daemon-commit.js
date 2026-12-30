import { spawnWithGitConfigSync } from './git-hardening.js'
/**
 * The commit this daemon was started from (#8324).
 *
 * The idle-only auto-deploy (`scripts/deploy-daemon.mjs`) must know what the
 * RUNNING process is, not infer it from pids and journals: after a restart it
 * counts only if the daemon itself reports the desired commit. So the daemon
 * resolves it once, at startup, from its own checkout.
 *
 * `git rev-parse HEAD` is run at the repo root derived from this file's
 * location, and the answer is accepted only if git says that directory IS the
 * top level of a checkout: a server installed under `node_modules` inside some
 * other project would otherwise report THAT project's HEAD. If git is refused
 * or fails, read only that root's git metadata as bounded text (#10191).
 * An unresolvable checkout is `null`; this never throws.
 * A writer to this checkout's .git can choose the fallback's 40-hex SHA; the
 * git probe trusts the same mutable metadata, and that writer could change the
 * code anyway. Neither method attests to code integrity.
 */
import { lstatSync, realpathSync } from 'node:fs'
import path, { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHROXY_INHERITED_SESSION_ENV, CHROXY_SECRET_DENYLIST, stripInheritedChroxySecrets } from './utils/spawn-env.js'
import { isPathWithin } from './utils/path-containment.js'
import { readBoundedFile } from './utils/small-file.js'

const FULL_SHA = /^[0-9a-f]{40}$/
const METADATA_CAP = 4096
const PACKED_REFS_CAP = 1024 * 1024

/**
 * @param {string} dir - the directory that must be the root of a git checkout
 * @param {{ spawn?: Function }} [deps]
 * @returns {string|null} 40-hex HEAD, or null
 */
export function resolveRepoCommit(dir, { spawn = spawnWithGitConfigSync } = {}) {
  // One retry: a CPU spike at restart can time a single attempt out, and a good
  // build that reports `commit: null` is judged unverified and rolled back.
  return attempt(dir, spawn) ?? attempt(dir, spawn) ?? resolveRepoCommitFromFiles(dir)
}

// Realpath every existing ancestor even when a loose ref is absent: a missing
// file below an escaping symlink must not authorize trying packed-refs instead.
function readGitText(root, name, cap = METADATA_CAP) {
  const file = resolve(root, name)
  if (!isPathWithin(file, root)) throw new Error('Git metadata escapes its directory')
  let existing = file
  let real
  for (;;) {
    try { real = realpathSync.native(existing); break } catch (err) {
      if (err.code !== 'ENOENT') throw err
      // Walk missing ancestors to catch dangling symlinks before treating a ref as absent.
      try {
        if (lstatSync(existing).isSymbolicLink()) throw new Error('Dangling git metadata link')
      } catch (statError) { if (statError.code !== 'ENOENT') throw statError }
      existing = dirname(existing)
    }
  }
  if (!isPathWithin(real, root)) throw new Error('Git metadata escapes its directory')
  if (existing !== file) return null
  const result = readBoundedFile(real, { cap })
  if (result.state !== 'ok') throw new Error('Git metadata is not bounded regular text')
  return result.raw
}

function singleLine(text) {
  if (text === null) return null
  const value = text.replace(/\r?\n$/, '')
  if (!value || /[\0\r\n]/.test(value)) throw new Error('Invalid git metadata line')
  return value
}

function validRef(ref) {
  return ref.startsWith('refs/') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(ref) &&
    !ref.includes('..') && !ref.includes('@{') &&
    ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

/**
 * Resolve only this checkout root, without executing git or reading config.
 * A linked worktree must have both a reciprocal gitdir pointer and the standard
 * common-dir/worktrees/<id> layout before its shared refs can be read.
 * Reads require bounded regular files; realpath checks containment at read time.
 * O_NOFOLLOW covers the final component; an ancestor swap between check and open
 * remains a race, but can yield only a validated SHA or null.
 * @returns {string|null} 40 lowercase hex characters, or null on any failure
 */
export function resolveRepoCommitFromFiles(dir) {
  try {
    const root = realpathSync.native(dir)
    const dotGit = resolve(root, '.git')
    const stat = lstatSync(dotGit)
    let gitDir = dotGit
    let commonDir = dotGit
    if (stat.isFile()) {
      const pointer = singleLine(readGitText(root, '.git'))
      if (!pointer?.startsWith('gitdir: ') || !pointer.slice(8)) return null
      gitDir = realpathSync.native(resolve(root, pointer.slice(8)))
      if (!lstatSync(gitDir).isDirectory()) return null
      const backlink = singleLine(readGitText(gitDir, 'gitdir'))
      if (!backlink || !isSameDirectory(resolve(gitDir, backlink), dotGit)) return null
      const common = singleLine(readGitText(gitDir, 'commondir'))
      if (!common) return null
      commonDir = realpathSync.native(resolve(gitDir, common))
      if (!isSameDirectory(dirname(dirname(gitDir)), commonDir) ||
          !isSameDirectory(dirname(gitDir), resolve(commonDir, 'worktrees'))) return null
    } else if (!stat.isDirectory() || stat.isSymbolicLink()) return null

    const head = singleLine(readGitText(gitDir, 'HEAD'))
    if (FULL_SHA.test(head ?? '')) return head
    if (!head?.startsWith('ref: ')) return null
    const ref = head.slice(5)
    if (!validRef(ref)) return null
    // These namespaces are per-worktree in Git; ordinary branches are shared.
    const refDir = /^refs\/(?:bisect|worktree|rewritten)\//.test(ref) ? gitDir : commonDir
    const loose = singleLine(readGitText(refDir, ref))
    if (loose !== null) return FULL_SHA.test(loose) ? loose : null
    const packed = readGitText(refDir, 'packed-refs', PACKED_REFS_CAP)
    if (packed === null) return null
    let sha = null
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue
      if (line.startsWith('^')) {
        if (!FULL_SHA.test(line.slice(1))) return null
        continue
      }
      const parts = line.split(' ')
      if (parts.length !== 2 || !FULL_SHA.test(parts[0]) || !validRef(parts[1])) return null
      if (parts[1] === ref) {
        if (sha !== null) return null
        sha = parts[0]
      }
    }
    return sha
  } catch {
    return null
  }
}

/**
 * Are these two paths the same directory? `git rev-parse --show-toplevel` prints
 * forward slashes even on Windows (`A:/runners/x`), and a CI runner's temp path
 * can be an 8.3 short name, so a string compare of the two is wrong there.
 * Both sides go through `realpath.native` (which expands short names) and the
 * platform's own `resolve` (which normalises the separators), then compare
 * case-insensitively on Windows only. Pure: the platform, `path` module and
 * realpath are parameters so Windows-shaped inputs are testable anywhere.
 *
 * @param {string} a
 * @param {string} b
 * @param {{ path?: typeof path, realpath?: (p: string) => string, windows?: boolean }} [deps]
 */
export function isSameDirectory(a, b, { path: p = path, realpath = realpathSync.native, windows = process.platform === 'win32' } = {}) {
  try {
    const norm = (x) => {
      const r = p.resolve(realpath(p.resolve(x)))
      return windows ? r.toLowerCase() : r
    }
    return norm(a) === norm(b)
  } catch {
    return false
  }
}

// The environment git is spawned with. EVERY GIT_* variable goes, not a
// hand-picked few: GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES,
// GIT_CONFIG_* ... each can point git at some other repository or change what it
// prints. And git has no use for the daemon's own secrets (API_TOKEN, the hook
// and ingest secrets), so those are stripped too.
function buildGitEnv() {
  // Keys are compared case-INSENSITIVELY: Windows treats `Git_Dir` as `GIT_DIR`.
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v
  stripInheritedChroxySecrets(env)
  const secret = new Set([...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV].map((k) => k.toUpperCase()))
  for (const k of Object.keys(env)) if (secret.has(k.toUpperCase())) delete env[k]
  return env
}

function attempt(dir, spawn) {
  try {
    const r = spawn('git', ['rev-parse', '--show-toplevel', 'HEAD'], {
      cwd: dir, encoding: 'utf8', timeout: 5000, env: buildGitEnv(), stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (!r || r.error || r.status !== 0 || typeof r.stdout !== 'string') return null
    const [top, sha, ...extra] = r.stdout.trim().split('\n')
    if (extra.length > 0 || !FULL_SHA.test(sha ?? '')) return null
    if (!isSameDirectory(top, dir)) return null
    return sha
  } catch {
    return null
  }
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Resolved once, when the daemon loads this module. */
export const DAEMON_COMMIT = resolveRepoCommit(REPO_ROOT)
