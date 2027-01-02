import { ChildProcess, execFileSync } from 'child_process'
import { createLogger } from './logger.js'
import { fsyncForDurability as writerFsyncForDurability, confirmRenameDurable as writerConfirmRenameDurable, writeFileRestricted as writerWriteFileRestricted, writeFileRestrictedAsync as writerWriteFileRestrictedAsync } from './state-file-writer.js'
import { removeChroxySecretsFromEnv } from './utils/chroxy-secret-names.js'

const log = createLogger('platform')

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'
export const isLinux = process.platform === 'linux'

// Well-known SYSTEM SID — locale-independent (the NAME "SYSTEM" is localized, so
// icacls grants must use the SID form to work on non-English Windows).
const SID_SYSTEM = 'S-1-5-18'
// Absolute System32 dir so `whoami`/`icacls` resolve to the real Windows tools
// regardless of PATH order (a shell like Git Bash puts its own `whoami` first).
const WIN_SYSTEM32 = `${process.env.SystemRoot || process.env.windir || 'C:\\Windows'}\\System32`

let _cachedUserSid

/**
 * Shared core (#8983): resolve the current user's SID via `whoami /user`. THROWS on
 * any failure (tool error, no SID in the output); the best-effort and fail-closed
 * stampers differ only in what they do with that throw. `exec` is injectable.
 */
function lookupUserSid(exec) {
  const out = exec(`${WIN_SYSTEM32}\\whoami.exe`, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 5000,
    env: removeChroxySecretsFromEnv({ ...process.env }),
  })
  const m = String(out ?? '').match(/S-1-[0-9-]+/)
  if (!m) throw new Error('no SID in whoami output')
  return m[0]
}

/** Shared core (#8983): strip inheritance and grant Full control to ONLY `sid` + SYSTEM. THROWS on failure. */
function applyOwnerOnlyAcl(exec, filePath, sid, { inherit = false } = {}) {
  // A directory's grant carries to files created inside it only with (OI)(CI).
  const access = inherit ? '(OI)(CI)F' : 'F'
  exec(`${WIN_SYSTEM32}\\icacls.exe`, [
    filePath,
    '/inheritance:r',
    '/grant:r', `*${sid}:${access}`,
    '/grant:r', `*${SID_SYSTEM}:${access}`,
  ], { stdio: 'ignore', windowsHide: true, timeout: 5000, env: removeChroxySecretsFromEnv({ ...process.env }) })
}

/**
 * The current user's SID (e.g. `S-1-5-21-…`), resolved once via `whoami /user`
 * and cached for the process. SIDs (not account names) are used for icacls so
 * the grant is correct regardless of domain membership or OS display language.
 * Returns null if it can't be resolved (caller then leaves inherited ACLs).
 */
function currentUserSid() {
  if (_cachedUserSid !== undefined) return _cachedUserSid
  try {
    _cachedUserSid = lookupUserSid(execFileSync)
  } catch {
    // whoami unavailable / failed — leave null; the file keeps inherited ACLs.
    _cachedUserSid = null
  }
  return _cachedUserSid
}

/**
 * Stamp an owner-only DACL on a Windows file (#6644): strip inherited ACEs and
 * grant Full control to ONLY the current user + SYSTEM. This is the NTFS
 * analogue of POSIX 0o600 — without it, files under `%LOCALAPPDATA%` /
 * `~/.chroxy` inherit the parent directory's ACL, which the audit found could
 * include a secondary group able to read the secrets. Best-effort: an icacls
 * failure is logged, not thrown — the file is still written (just at inherited
 * perms), and the caller's write must not fail over a hardening step.
 */
export function stampWindowsAcl(filePath) {
  // Real-Windows only: icacls/whoami don't exist elsewhere. The `_isWindowsOverride`
  // seam drives the write/rename path on POSIX CI runners, but must NOT shell out
  // to Windows tools there — those tests inject `_stampAcl` to assert this call.
  if (!isWindows) return
  const sid = currentUserSid()
  if (!sid) {
    log.warn(`could not resolve current-user SID — leaving inherited ACL on ${filePath}`)
    return
  }
  try {
    applyOwnerOnlyAcl(execFileSync, filePath, sid)
  } catch (err) {
    log.warn(`icacls could not stamp owner-only ACL on ${filePath}: ${err.message}`)
  }
}

/**
 * FAIL-CLOSED variant of {@link stampWindowsAcl} (#8983). Throws when the SID cannot
 * be resolved or icacls fails, instead of leaving the file under the parent's
 * inherited ACL. For callers that rewrite a document which may carry credentials
 * and must not replace an already-restricted file with a broader one
 * (`updateClaudeConfig`). `stampWindowsAcl` keeps its best-effort contract for every
 * other caller. `_exec` / `_onWindows` are test seams so the REAL command assembly
 * and error handling run on a POSIX runner with the tool invocations mocked. An
 * injected `_exec` BYPASSES the process-wide SID cache (neither reads nor writes
 * it), so a mocked failure is never masked by an earlier real or mocked success.
 */
export function stampWindowsAclStrict(filePath, { _exec, _onWindows = isWindows, inherit = false } = {}) {
  if (!_onWindows) return
  const exec = _exec ?? execFileSync
  let sid = _exec ? null : (_cachedUserSid || null)
  if (!sid) {
    try {
      sid = lookupUserSid(exec)
    } catch (err) {
      throw new Error(`could not resolve the current-user SID to stamp an owner-only ACL on ${filePath}: ${err?.message || err}`)
    }
    if (!_exec) _cachedUserSid = sid
  }
  try {
    applyOwnerOnlyAcl(exec, filePath, sid, { inherit })
  } catch (err) {
    throw new Error(`icacls could not stamp the owner-only ACL on ${filePath}: ${err?.message || err}`)
  }
}

/**
 * Per-platform "how to install cloudflared" hint for user-facing errors:
 * Windows → winget, macOS → Homebrew, Linux → the Cloudflare package repo.
 * The tunnel adapter and doctor share this single source of truth; the desktop
 * app mirrors the same logic in Rust (`cloudflared_install_hint` in lib.rs), as
 * it can't call across the JS/Rust boundary (#6649).
 */
export function cloudflaredInstallHint() {
  if (isMac) return 'brew install cloudflared'
  if (isWindows) return 'winget install Cloudflare.cloudflared'
  return 'see https://pkg.cloudflare.com/ for installation'
}

/**
 * The OS default shell: Windows → `COMSPEC` (cmd.exe), POSIX → `$SHELL`
 * (falling back to zsh). `platform`/`env` are injectable so callers that resolve
 * a shell for a spawn (e.g. the embedded user-shell, #6646) can unit-test both
 * platform branches on any CI host; production calls pass no args.
 */
export function defaultShell({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') return env.COMSPEC || 'cmd.exe'
  return env.SHELL || '/bin/zsh'
}

export function fsyncForDurability(target, opts = {}) {
  return writerFsyncForDurability(target, { _log: log, ...opts })
}

export function confirmRenameDurable(filePath, opts = {}) {
  return writerConfirmRenameDurable(filePath, { fsync: fsyncForDurability, _log: log, ...opts })
}

export function writeFileRestricted(filePath, data, opts = {}) {
  return writerWriteFileRestricted(filePath, data, { _stampAcl: stampWindowsAcl, _log: log, ...opts })
}

export function writeFileRestrictedAsync(filePath, data, opts = {}) {
  return writerWriteFileRestrictedAsync(filePath, data, { _stampAcl: stampWindowsAcl, _log: log, ...opts })
}

/**
 * #7606: every descendant pid of `pid`, from a `ps -axo pid=,ppid=` table.
 * Pure; exported for tests. Order is parents-before-children so a caller that
 * wants to kill deepest-first reverses it. Cycles are impossible in a real
 * process table but a corrupt/odd line could fake one, so `seen` guards it.
 */
export function parseDescendantPids(pid, psOutput) {
  const childrenOf = new Map()
  for (const line of String(psOutput || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (!m) continue
    const p = Number(m[1])
    const pp = Number(m[2])
    if (!childrenOf.has(pp)) childrenOf.set(pp, [])
    childrenOf.get(pp).push(p)
  }
  const out = []
  const seen = new Set([pid])
  const stack = [pid]
  while (stack.length) {
    const cur = stack.pop()
    for (const c of childrenOf.get(cur) || []) {
      if (seen.has(c)) continue
      seen.add(c)
      out.push(c)
      stack.push(c)
    }
  }
  return out
}

/**
 * #7606: list every live descendant of `pid` on POSIX via one `ps` call.
 * Best-effort and bounded (5s): an unavailable or wedged `ps` yields `[]`, so
 * the caller degrades to the pre-#7606 direct-child kill rather than hanging a
 * teardown path. `deps.ps` is the test seam (returns the raw table).
 */
export function listDescendantPids(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return []
  let table
  try {
    table = deps.ps
      ? deps.ps()
      : execFileSync('ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      })
  } catch {
    return []
  }
  return parseDescendantPids(pid, table)
}

/**
 * Terminate `child` and its whole descendant TREE — `taskkill /T` on Windows,
 * a `ps`-enumerated walk on POSIX (#7606).
 *
 * POSIX: the tree is enumerated with {@link listDescendantPids} BEFORE the
 * direct child is signalled, because the moment the child dies its children
 * are reparented to pid 1 and the ppid links this walk depends on are gone.
 * Then `process.kill(pid, signal)` on every descendant, deepest-first, and
 * `child.kill(signal)` on the direct process last. `force:false` stays a graceful
 * SIGTERM so a caller's existing SIGTERM→SIGKILL escalation is unchanged.
 *
 * Why (#7606): before this, POSIX signalled ONLY the direct child. A provider
 * CLI (claude) that had spawned `bash -c` → `node --test` was killed on
 * respawn / destroy and its grandchildren survived, reparented to launchd —
 * four of them ran 7.5 days at 91% CPU and ~50 GB each before macOS ran out
 * of application memory. Enumerating first and signalling the whole tree is
 * what `detached` + negative-pid signalling was supposed to give callers, and
 * no caller had ever done it.
 *
 * `deps` — test seams: `ps` (raw table) and `kill` (`process.kill` shape).
 */
export function killProcessTree(child, { force = false, ...deps } = {}) {
  if (!child) return
  if (isWindows) {
    const pid = child.pid
    if (pid) {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          // Bound the teardown path: a wedged taskkill must not hang stop /
          // respawn. On timeout execFileSync throws and we fall back to the
          // direct child.kill() below (#6657 review).
          timeout: 5000,
        })
        return
      } catch {
        // pid already gone, or taskkill unavailable/failed — fall through to a
        // direct kill so teardown still makes progress.
      }
    }
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    return
  }
  // #10116: a real child whose launch failed has no pid and nothing to terminate; it is
  // not signalled at all (see `pidlessChildProcess`).
  if (pidlessChildProcess(child)) return
  const signal = force ? 'SIGKILL' : 'SIGTERM'
  const kill = deps.kill || process.kill
  // A child that has already exited is NOT walked: Node keeps `child.pid` set
  // after exit while the OS may have recycled it, so a walk would enumerate —
  // and signal — an unrelated process's children. `child.kill()` itself is
  // safe here (Node drops the handle on exit and it becomes a no-op), which
  // is why the pre-#7606 code never had this hazard. Force-kill escalation
  // timers fire in exactly this window (#7608 review).
  if (child.exitCode !== null && child.exitCode !== undefined || child.signalCode) {
    try { child.kill(signal) } catch { /* already gone */ }
    return
  }
  // Enumerate BEFORE signalling anything (see the docstring): once a process
  // exits the ppid links below it are gone and its subtree is unreachable.
  const descendants = listDescendantPids(child.pid, deps)
  // Deepest-first, and the direct child LAST: killing a parent first frees
  // its children's pids mid-loop and reopens the reuse window above.
  for (let i = descendants.length - 1; i >= 0; i--) {
    try { kill(descendants[i], signal) } catch { /* already gone */ }
  }
  try { child.kill(signal) } catch { /* already gone */ }
}

/**
 * #9267: the start wall-clock of `pid` (`ps -o lstart=`), or null when the
 * process is gone or unreadable. Fixed for a process's lifetime and different
 * for a recycled pid's new occupant, so equality is the "same incarnation"
 * check (the same one the user-shell orphan reaper uses). `deps.startTimeOf` is
 * the test seam.
 */
export function processStartTime(pid, deps = {}) {
  if (deps.startTimeOf) return deps.startTimeOf(pid) || null
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim() || null
  } catch {
    return null
  }
}

/**
 * #9267: one bounded snapshot of the process table, `pid ppid lstart`, parsed
 * once. Returns a Map pid -> { ppid, started } or null when `ps` is unavailable.
 * `lstart` is kept verbatim (never parsed as a date: it is locale-dependent) and
 * only ever compared for equality with the same `ps` formatting. `deps.ps` is the
 * test seam (returns the raw table).
 */
function processTableSnapshot(deps = {}) {
  let raw
  try {
    raw = deps.ps
      ? deps.ps()
      : execFileSync('ps', ['-axo', 'pid=,ppid=,lstart='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      })
  } catch {
    return null
  }
  const table = new Map()
  for (const line of String(raw || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line)
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), started: m[3] })
  }
  return table
}

/** Node has not reaped `child`: its pid is still ours and cannot have been recycled. */
function isLiveOwnedChild(child) {
  return !!child && child.exitCode == null && !child.signalCode
}

/**
 * #9267: snapshot `child`'s live descendants as `{ pid, started }` BEFORE
 * anything is signalled, so a later escalation can still reach a descendant
 * after its parent has exited and reparented it (a parent's exit erases the
 * ppid links the enumeration depends on).
 *
 * Ownership argument: the root is `child`, which Node has not reaped
 * (`exitCode`/`signalCode` unset), so its pid is still ours -- an unreaped child
 * holds its pid, it cannot have been recycled. A child already reaped records
 * NOTHING (its pid may belong to someone else now; the caller signals through
 * the handle only). The descendant set AND each descendant's start time come
 * from the SAME single process-table snapshot, so a pid reused between an
 * enumeration and a separate start-time lookup cannot be stored with the
 * replacement's identity. The root's own start time is not compared: a
 * handle-liveness check is stronger than comparing a locale-formatted string
 * against a spawn time we never recorded in that format. POSIX only (Windows
 * reaps the tree with `taskkill /T`). `deps.ps` is the test seam.
 */
export function recordProcessTree(child, deps = {}) {
  const win = deps.isWindows ?? isWindows
  if (win || !isLiveOwnedChild(child) || !Number.isInteger(child.pid) || child.pid <= 0) return []
  const table = processTableSnapshot(deps)
  if (!table || !table.has(child.pid)) return [] // the root is not demonstrably alive: record nothing
  const childrenOf = new Map()
  for (const [pid, { ppid }] of table) {
    if (!childrenOf.has(ppid)) childrenOf.set(ppid, [])
    childrenOf.get(ppid).push(pid)
  }
  const out = []
  const seen = new Set([child.pid])
  const stack = [child.pid]
  while (stack.length) {
    for (const pid of childrenOf.get(stack.pop()) || []) {
      if (seen.has(pid)) continue
      seen.add(pid)
      out.push({ pid, started: table.get(pid).started })
      stack.push(pid)
    }
  }
  return out
}

/**
 * #9267: signal `child` and the descendants recorded by {@link recordProcessTree}.
 * PID-reuse safe by construction: a recorded descendant is signalled only while
 * a process with that pid is alive AND still reports the start time recorded
 * for it, so a recycled pid is never touched. The direct child is signalled
 * through its handle (a no-op once Node has reaped it), never by pid. Deepest
 * descendant first, the parent last, as {@link killProcessTree} does. Does NOT
 * re-enumerate, which is the point: it works after the parent has exited.
 * `force` selects SIGKILL over SIGTERM; `deps.kill` is the `process.kill` seam.
 *
 * Windows: records no descendants, and a numeric-pid `taskkill` of a child that
 * may have exited (and whose pid may be recycled) is never acceptable. The tree
 * `taskkill` runs only for a child Node has not reaped and only when the caller
 * is not on a delayed path (`handleOnly` -- the escalation and destroy()); every
 * other case goes through the Node handle, a no-op once the child is reaped.
 * `deps.isWindows` forces the branch and `deps.taskkill(pid)` is the seam, so no
 * test reaches the real binary.
 */
export function killRecordedTree(child, recorded = [], { force = false, handleOnly = false, ...deps } = {}) {
  if (!child) return
  const win = deps.isWindows ?? isWindows
  if (win) {
    if (!handleOnly && isLiveOwnedChild(child) && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        const taskkill = deps.taskkill || ((pid) => execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000,
        }))
        taskkill(child.pid)
        return
      } catch { /* fall through to the handle */ }
    }
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    return
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM'
  const kill = deps.kill || process.kill
  // ONE bounded snapshot decides every descendant (not one `ps -p` per pid), which also
  // narrows the check-to-kill window. No snapshot: signal no descendant, the handle still runs.
  const table = recorded.length > 0 ? processTableSnapshot(deps) : null
  for (let i = recorded.length - 1; table && i >= 0; i--) {
    const { pid, started } = recorded[i]
    if (!started) continue // no identity, never signalled
    if (table.get(pid)?.started !== started) continue // gone, or a recycled pid
    try { kill(pid, signal) } catch { /* already gone */ }
  }
  // #10116: never the handle of a real child with no pid (see killProcessTree).
  if (!pidlessChildProcess(child)) {
    try { child.kill(signal) } catch { /* already gone */ }
  }
}

/**
 * #10116: a real ChildProcess with no pid, i.e. one whose launch failed. Before its
 * `error` tick, Node's `child.kill()` on it becomes `kill(0, signal)` on POSIX, which
 * signals this daemon's own process group, so it must never be signalled. A stand-in
 * object that is not a ChildProcess (a test double) is not covered.
 * @param {unknown} child
 * @returns {boolean}
 */
function pidlessChildProcess(child) {
  return child instanceof ChildProcess && !(Number.isInteger(child.pid) && child.pid > 0)
}

/**
 * Force-kill `child` and its whole descendant tree (#6643, #7606). POSIX
 * SIGKILLs the enumerated tree; Windows reaps it via taskkill. See
 * {@link killProcessTree}. `deps` are the same test seams.
 */
export function forceKill(child, deps = {}) {
  killProcessTree(child, { ...deps, force: true })
}
