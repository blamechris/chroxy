#!/usr/bin/env node
/**
 * deploy-daemon.mjs — idle-only automatic deploy of `main` to the daily daemon
 * (#8324).
 *
 * The daily daemon is `node packages/server/src/cli.js start --no-supervisor`
 * under launchd (KeepAlive=true), running out of a dedicated checkout. The
 * existing `chroxy deploy` command drives a SUPERVISOR over SIGUSR2 and runs
 * the full test suite; neither exists here.
 *
 * THE MODEL IS CONVERGENCE, NOT A JOURNAL. Every tick compares what IS with
 * what SHOULD BE and does whatever closes the gap. An interrupted run retains
 * the attempt and protocol floor until verified.
 *
 *   the daemon runs `desired`  — read back from the daemon itself
 *                                (GET /api/daemon/idle -> commit), never
 *                                inferred from pids or a record of what we did
 *   the checkout HEAD is `desired`
 *   the dashboard build is from `desired`  — `<configDir>/deploy-build.json`,
 *                                written only after a successful build and
 *                                deleted before any change to the tree
 *
 * `desired` is the owed rollback if there is one (`rollbackTo` in
 * deploy-state.json), else the remote branch tip, except a tip that already
 * failed is skipped until main moves or --retry. `rollbackTo` is set before
 * every ordinary forward restart and cleared only (a) when a restart is verified,
 * (b) when the tree is converged back WITHOUT a restart because the signal never
 * went out (failed-restart), (c) when the daemon already runs it and the tree is
 * repaired, or the owed rollback is found already satisfied, and (d) when the
 * daemon cannot report a commit, so a restart could never be certified: the tree
 * is restored and a manual restart is requested.
 *
 * Three promises:
 *   1. Nothing is mutated (tree, build, daemon) while the daemon is busy,
 *      uncertain, or cannot say what it runs. Every uncertainty is "do not",
 *      never "probably fine". The one exception is an owed rollback against a
 *      daemon that is DOWN, including forward recovery after a refusal or interrupted build.
 *   2. A restart counts only when the daemon itself reports `desired`, with a
 *      pid other than the one signalled, healthy locally, and still the same
 *      pid/commit/health after a settle window and again after the tunnel wait.
 *   3. It is quiet. A tick with nothing to do prints one console line and writes
 *      nothing to deploy.log; a repeated condition is logged once.
 *
 * The dashboard banner (#8331) talks to this script through three small files in
 * <configDir>, every one of them BEST EFFORT (a failure to write or delete one
 * never aborts a deploy or changes its outcome):
 *   pending-update.json   written here while a forward deploy is deferred (busy /
 *                         unknown / postponed) or underway (applying, stamped with
 *                         applyingSince so a crashed tick's marker ages out);
 *                         removed when it deploys, is up to date, fails or is refused
 *   deploy-postpone.json  written by the daemon; defers a FORWARD deploy of that
 *                         target until its deadline (never a rollback or repair)
 *   deploy-request.json   written by the daemon; "restart now" for the forward
 *                         target (older than 20 min or another target: ignored and
 *                         deleted; force:true skips the BUSY gates only). CLAIMED
 *                         atomically (renamed to a private name, read, deleted); a
 *                         newer file that appears at the live path is drained by
 *                         one more tick.
 * Reads of these files are bounded and regular-files-only, writes use a random
 * O_EXCL temp name (../packages/server/src/utils/small-file.js).
 *
 * Mutual exclusion is a kernel-held TCP port (`--lock-port`), not a file: it
 * cannot go stale, needs no reclaim protocol, and dies with the process.
 *
 * Everything outside this file's own logic is injected (`run`, `fetch`, `fs`,
 * `now`, `sleep`, `log`, `acquireLock`, ...) so scripts/__tests__/
 * deploy-daemon.test.mjs drives the flow with temporary git repositories and
 * mocked services. Imports are all STATIC and resolved at process start: a fast-forward
 * of this very checkout mid-run cannot change what is already loaded.
 *
 * Usage:  node scripts/deploy-daemon.mjs [options]   (see --help)
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isEntryPoint } from './lib/is-entry-point.mjs'
import { parseWrapperExecTarget, hasServiceOptions, SERVICE_OPTIONS_NOTICE } from '../packages/server/src/service.js'
import { probeRuntimeSync, probeNodeVersionSync, formatRuntimeRefusal } from '../packages/server/src/runtime-preflight.js'
import { checkRollbackTarget } from '../packages/server/src/state-lock-protocol.js'
import { isGitShaRef } from '../packages/server/src/utils/argv-safety.js'
// The ONE bounded reader / atomic writer for the banner's small files; the daemon
// imports the same module, so both sides agree on what a hostile file looks like.
import { readBoundedFile, readBoundedJson, writeFileAtomic } from '../packages/server/src/utils/small-file.js'
import {
  REQUEST_TTL_MS, POSTPONE_MAX_MS, REQUEST_SKEW_MS, isIso, parseRequest, parsePostpone, isRequestFresh, isApplyingFresh,
} from '../packages/server/src/utils/deploy-control-files.js'

export const DEFAULT_PORT = 8765
export const DEFAULT_LOCK_PORT = 47651
const FULL_SHA = /^[0-9a-f]{40}$/i
// A ref/remote name that git would parse as an option, or that smuggles a
// revision expression, is refused before it reaches an argv (#7295's lesson:
// quoting stops the shell, not git's own option parser).
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const LOCKFILE = /^(package-lock\.json|packages\/[^/]+\/package-lock\.json)$/
// The files the dashboard banner (#8331) exchanges with the daemon's server through
// <configDir>. What counts as a valid request or postpone, how old a request may be and
// how far a postpone may reach are decided in ONE module the daemon imports too
// (utils/deploy-control-files.js); re-exported here for the tests and docs.
export { REQUEST_TTL_MS, POSTPONE_MAX_MS, REQUEST_SKEW_MS }
// connection.json and the stamp are bigger than the banner files but still tiny.
const STATE_FILE_CAP = 64 * 1024

export const USAGE = `Usage: node scripts/deploy-daemon.mjs [options]

  --checkout <path>      daemon checkout (default ~/Projects/chroxy-daemon)
  --config-dir <path>    chroxy config dir (default $CHROXY_CONFIG_DIR or ~/.chroxy)
  --label <label>        launchd label (default com.chroxy.server)
  --branch <name>        branch to follow (default main)
  --remote <name>        remote to fetch (default origin)
  --port <n>             daemon's local HTTP port. REQUIRED when the daemon is tunnelled
                         on a non-default port: connection.json then carries only the
                         tunnel URL, so the port cannot be read from it (default: a port
                         in connection.json, else 8765)
  --lock-port <n>        loopback TCP port held for the run as the mutual-exclusion lock
                         (default ${DEFAULT_LOCK_PORT})
  --health-timeout <s>   seconds to wait for the daemon to come back (default 90)
  --settle <s>           seconds to wait after the daemon reports the new commit, then
                         re-confirm the same pid, commit and health (default 15)
  --npm <path>           npm binary (default: npm, found via a PATH that starts with this node's directory)
  --dry-run              fetch, then report what would happen; change and write nothing
  --force                skip the idle checks and the need for the daemon to report its
                         commit (still does everything else). Use it to bootstrap onto a
                         daemon that predates /api/daemon/idle or its commit field
  --retry                try a target that already rolled back (it is skipped otherwise)
  --no-tunnel-check      do not require the tunnel URL to answer /health
  --help
`

/**
 * Parse argv into options. Throws an Error whose message is user-facing.
 * @param {string[]} argv - arguments after the script name
 * @param {object} [env]
 * @param {string} [home]
 */
export function parseArgs(argv, env = process.env, home = homedir()) {
  const opts = {
    checkout: join(home, 'Projects', 'chroxy-daemon'),
    configDir: env.CHROXY_CONFIG_DIR ? resolve(env.CHROXY_CONFIG_DIR) : join(home, '.chroxy'),
    label: 'com.chroxy.server',
    branch: 'main',
    remote: 'origin',
    port: null,
    lockPort: DEFAULT_LOCK_PORT,
    healthTimeoutS: 90,
    settleS: 15,
    retry: false,
    npm: null,
    dryRun: false,
    force: false,
    tunnelCheck: true,
    help: false,
  }
  const valueOf = (i, flag) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`)
    return v
  }
  const portOf = (i, flag) => {
    const n = Number(valueOf(i, flag))
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${flag} must be 1-65535`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '--checkout': opts.checkout = resolve(valueOf(i++, a)); break
      case '--config-dir': opts.configDir = resolve(valueOf(i++, a)); break
      case '--label': opts.label = valueOf(i++, a); break
      case '--branch': opts.branch = valueOf(i++, a); break
      case '--remote': opts.remote = valueOf(i++, a); break
      case '--npm': opts.npm = valueOf(i++, a); break
      case '--port': opts.port = portOf(i++, a); break
      case '--lock-port': opts.lockPort = portOf(i++, a); break
      case '--health-timeout': {
        const n = Number(valueOf(i++, a))
        if (!Number.isFinite(n) || n <= 0) throw new Error('--health-timeout must be a positive number of seconds')
        opts.healthTimeoutS = n
        break
      }
      case '--settle': {
        const n = Number(valueOf(i++, a))
        if (!Number.isFinite(n) || n < 0) throw new Error('--settle must be a non-negative number of seconds')
        opts.settleS = n
        break
      }
      case '--dry-run': opts.dryRun = true; break
      case '--force': opts.force = true; break
      case '--retry': opts.retry = true; break
      case '--no-tunnel-check': opts.tunnelCheck = false; break
      case '--help': case '-h': opts.help = true; break
      default: throw new Error(`unknown option: ${a}`)
    }
  }
  if (!SAFE_REF.test(opts.branch) || opts.branch.includes('..')) throw new Error(`unsafe --branch: ${opts.branch}`)
  if (!SAFE_REF.test(opts.remote) || opts.remote.includes('..')) throw new Error(`unsafe --remote: ${opts.remote}`)
  if (!SAFE_LABEL.test(opts.label)) throw new Error(`unsafe --label: ${opts.label}`)
  return opts
}

/** Default (real) dependencies. Tests pass their own. */
export function defaultDeps() {
  const nodeDir = dirname(process.execPath)
  return {
    // argv-array only, never a shell string. PATH gets the running node's own
    // directory first so `npm` finds the same node under launchd's bare PATH.
    // GIT_TERMINAL_PROMPT=0: an unattended fetch must fail, never wait for a
    // credential nobody is there to type.
    run(cmd, args, { cwd, timeoutMs, env, maxBuffer, killSignal, windowsHide } = {}) {
      const r = spawnSync(cmd, args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: maxBuffer ?? 64 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal,
        windowsHide,
        env: env ?? { ...process.env, PATH: `${nodeDir}:${process.env.PATH || '/usr/bin:/bin'}`, GIT_TERMINAL_PROMPT: '0' },
      })
      return {
        status: r.status,
        stdout: r.stdout ?? '',
        stderr: r.stderr ?? '',
        error: r.error || null,
        signal: r.signal,
      }
    },
    fetch: globalThis.fetch,
    fs: {
      appendFileSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
      renameSync, unlinkSync, writeFileSync, writeSync,
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    pid: process.pid,
    isPidAlive(pid) {
      try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
    },
    // The mutual-exclusion lock: a listening socket the kernel hands to exactly
    // one process and takes back when it exits. Resolves { ok, release } or
    // { ok: false, inUse, reason }.
    acquireLock(port) {
      return new Promise((done) => {
        const srv = createServer((sock) => sock.destroy())
        srv.once('error', (e) => done({ ok: false, inUse: e.code === 'EADDRINUSE', reason: e.code || e.message }))
        srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          srv.on('error', () => {})
          done({ ok: true, release: () => new Promise((r) => srv.close(() => r())) })
        })
      })
    },
  }
}

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 12) : '?')
const tail = (text, n = 12) => String(text || '').trim().split('\n').slice(-n).join('\n')

// #8743: how long each session's provider had been silent, from the
// /api/daemon/idle answer, for the line logged before every restart, so a
// restart that cuts work off can be traced to the verdict that allowed it.
// Bounded: there may be many sessions, and their names are user-chosen.
// `ageMs` is a duration, null (the daemon says no output yet), or undefined: the
// daemon did not report one (it predates the field), which must never read as
// silence it measured.
const LOGGED_SESSIONS_MAX = 20
function sessionActivityOf(sessions) {
  if (!Array.isArray(sessions)) return { total: 0, rows: [] }
  return {
    total: sessions.length,
    rows: sessions.slice(0, LOGGED_SESSIONS_MAX).map((s) => {
      const age = s?.providerActivityAgeMs
      return {
        name: String(s?.name || s?.sessionId || '?').slice(0, 60),
        ageMs: age === null || (Number.isSafeInteger(age) && age >= 0) ? age : undefined,
      }
    }),
  }
}
const agoText = (ms) => (ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`)
const activityText = (ageMs) => (ageMs === undefined ? 'provider activity not reported'
  : ageMs === null ? 'no provider output' : `last provider output ${agoText(ageMs)} ago`)
function describeSessionActivity({ total, rows }) {
  if (!total) return 'no sessions'
  const each = rows.map((r) => `${JSON.stringify(r.name)} ${activityText(r.ageMs)}`)
  if (total > rows.length) each.push(`+${total - rows.length} more`)
  return `${total} session(s): ${each.join(', ')}`
}
// What a failed command says, for deploy.log: the first few lines that look like
// an error (vite and npm end with stack frames, which say where, not what), else
// the tail.
const explain = (r, n = 4) => {
  const text = `${r.stderr || ''}\n${r.stdout || ''}`
  const hits = text.split('\n').map((l) => l.trim()).filter((l) => /error/i.test(l) && !/^at\s/.test(l))
  const body = hits.length ? hits.slice(0, n).join('\n') : tail(r.stderr || r.stdout)
  // A timeout or a spawn error has no output of its own: say it.
  return r.error ? `(${r.error}) ${body}`.trim() : body
}

// Thrown wherever a write or delete carries SAFETY (rollbackTo, failedTarget,
// the build stamp): the run aborts before its next mutation rather than carry
// on with a record it could not keep.
class StateWriteError extends Error {}

/**
 * Run one deploy tick.
 * @returns {Promise<{ exitCode: number, outcome: string }>}
 *   outcome is one of: up-to-date, repaired, deployed, deployed-tunnel-unverified,
 *   dry-run, deferred-busy, deferred-unavailable, deferred-busy-after-build, postponed,
 *   skipped-failed-target, locked, refused, refused-runtime, fetch-failed, rolled-back-build,
 *   rolled-back-health, rollback-completed, rollback-manual-restart, rollback-owed, rollback-failed,
 *   failed-restart, repair-failed, state-write-failed, waiting-for-lock, rollback-refused, restore-refused, failed.
 */
export async function deploy(opts, deps = defaultDeps()) {
  const d = { ...defaultDeps(), ...deps }
  const meta = { reached: false }
  const first = await deployOnce(opts, d, meta)
  // A request that arrived while the tick ran (its WatchPaths firing was
  // swallowed by the lock, or came before the tick read the file) is drained by
  // ONE more tick, never a loop: whatever it finds, the next WatchPaths firing or
  // timer tick is the backstop.
  if (opts.dryRun || !meta.reached) return first
  // The tick CLAIMED any request it saw (renamed it away), so a request file that
  // exists now arrived after the claim.
  // A request put back after a transient read error is for a LATER tick: draining would just meet the same error.
  if (meta.requestRetry || !hasValidRequest(d.fs, join(opts.configDir, REQUEST_FILE))) return first
  d.log(`a newer deploy request arrived during the run; running once more to apply it`)
  const second = await deployOnce(opts, d, { reached: false })
  return { ...first, exitCode: Math.max(first.exitCode, second.exitCode), drained: second.outcome }
}

export const PENDING_FILE = 'pending-update.json'
export const POSTPONE_FILE = 'deploy-postpone.json'
export const REQUEST_FILE = 'deploy-request.json'

/** Is a well-formed request sitting at the live path right now? */
function hasValidRequest(fs, file) {
  const r = readBoundedJson(file, { fs })
  return r.state === 'ok' && parseRequest(r.value) !== null
}

async function deployOnce(opts, d, meta) {
  const { fs } = d
  const p = {
    log: join(opts.configDir, 'logs', 'deploy.log'),
    last: join(opts.configDir, 'last-deploy.json'),
    state: join(opts.configDir, 'deploy-state.json'),
    stamp: join(opts.configDir, 'deploy-build.json'),
    conn: join(opts.configDir, 'connection.json'),
    // Retired by earlier designs; only ever deleted.
    pending: join(opts.configDir, PENDING_FILE),
    postpone: join(opts.configDir, POSTPONE_FILE),
    request: join(opts.configDir, REQUEST_FILE),
    legacy: ['deploy.lock', 'deploy.lock.reclaim', 'deploy-pending-restart.json'].map((f) => join(opts.configDir, f)),
  }
  const npmBin = opts.npm || 'npm'
  const iso = () => new Date(d.now()).toISOString()

  // ---- small helpers ------------------------------------------------------
  const git = (args, o = {}) => d.run('git', args, { cwd: opts.checkout, ...o })
  const gitOut = (args) => {
    const r = git(args)
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${tail(r.stderr || r.error)}`)
    return r.stdout.trim()
  }
  // Bounded and regular-files-only (never a symlink, never blocks on a FIFO): see
  // utils/small-file.js. A refused file reads as absent.
  const readJson = (file) => {
    const r = readBoundedJson(file, { fs, cap: STATE_FILE_CAP })
    return r.state === 'ok' ? r.value : null
  }
  // Atomic: a reader (or a crash) sees the old file or the new one, never half of
  // either. The temp name is random and opened O_EXCL, so a planted file or symlink
  // at a guessable name cannot be followed (utils/small-file.js).
  const writeJson = (file, value) => {
    fs.mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', { fs, mode: 0o666 })
  }
  const rangeOf = (a, b) => `${short(a)}..${short(b)}`

  // ---- banner files (#8331) -----------------------------------------------
  // pending-update.json, deploy-postpone.json and deploy-request.json are how the
  // dashboard sees and steers this script. All of it is BEST EFFORT: a failure to
  // write or delete any of them never aborts a deploy or changes its outcome.
  // What the tick wants done to pending-update.json, applied once at the end:
  //   undefined  leave it alone
  //   'remove'   the update is no longer waiting (deployed, up to date, failed, refused)
  //   { reason, target, from }  a forward deploy is deferred (busy | unknown | postponed)
  //                             or underway (applying)
  let pendingWant
  const removeQuietly = (file) => { try { fs.unlinkSync(file) } catch { /* absent or unremovable: best effort */ } }
  function applyPending() { writePendingWant(pendingWant) }
  function writePendingWant(want) {
    try {
      if (want === 'remove') { removeQuietly(p.pending); return }
      if (!want) return
      const { reason, target: to, from } = want
      // queuedAt is when the update FIRST started waiting: a re-written file for
      // the same target keeps it, so the banner does not restart its clock every tick.
      const prev = readBoundedJson(p.pending, { fs })
      const kept = prev.state === 'ok' && prev.value.target === to && isIso(prev.value.queuedAt)
        ? prev.value.queuedAt : iso()
      let subject = ''
      try { subject = gitOut(['log', '-1', '--format=%s', to]).slice(0, 200) } catch { /* cosmetic */ }
      let commitsAhead = null
      try {
        const n = gitOut(['log', '--format=%h %s', `${from}..${to}`]).split('\n').filter(Boolean).length
        commitsAhead = n
      } catch { /* unrelated histories: unknown */ }
      writeJson(p.pending, { target: to, from, subject, commitsAhead, queuedAt: kept, reason, ...(reason === 'applying' ? { applyingSince: iso() } : {}) })
    } catch { /* best effort */ }
  }
  // Claim the request ATOMICALLY: rename the live file to a private name, read the
  // claimed file, delete it. Whatever sits at the live path afterwards is a NEWER
  // request (the daemon renames its files into place), so it can never be deleted
  // by this tick; the wrapper drains it with one more tick. A dry run only looks.
  function claimRequest() {
    if (opts.dryRun) return readBoundedJson(p.request, { fs })
    // A claim that a crashed tick left behind (this tick holds the lock, so nobody
    // else owns it) is removed once it is older than the TTL.
    try {
      for (const name of fs.readdirSync(opts.configDir)) {
        if (!name.startsWith(`${REQUEST_FILE}.claimed-`)) continue
        const leftover = join(opts.configDir, name)
        try { if (d.now() - fs.lstatSync(leftover).mtimeMs > REQUEST_TTL_MS) fs.unlinkSync(leftover) } catch { /* best effort */ }
      }
    } catch { /* a directory that cannot be listed has nothing to clean */ }
    const claimed = `${p.request}.claimed-${randomBytes(8).toString('hex')}`
    try {
      fs.renameSync(p.request, claimed)
    } catch (e) {
      return e.code === 'ENOENT' ? { state: 'none' } : { state: 'bad', reason: e.code || String(e.message || e) }
    }
    const r = readBoundedJson(claimed, { fs })
    if (r.state === 'error') {
      // A transient I/O error (EAGAIN, EIO, ...) says nothing about the request's
      // CONTENT: it must not be consumed. Put it back at the live path with a
      // no-clobber link, so a NEWER request that arrived meanwhile wins and this one is
      // dropped; then the claim goes. Any other failure leaves the claim for the TTL cleanup.
      //
      // But a request that can NEVER be read must not be retried for ever: its mtime is
      // when the daemon wrote it (a rename and a link keep it), so one older than the
      // request TTL could not be honoured anyway and is dropped instead of put back.
      let aged = false
      try { aged = d.now() - fs.lstatSync(claimed).mtimeMs > REQUEST_TTL_MS } catch { /* cannot tell: keep it */ }
      if (aged) {
        removeQuietly(claimed)
        return { ...r, aged: true }
      }
      meta.requestRetry = true
      try {
        fs.linkSync(claimed, p.request)
        removeQuietly(claimed)
      } catch (e) {
        if (e.code === 'EEXIST') removeQuietly(claimed)
      }
      return r
    }
    removeQuietly(claimed)
    return r
  }

  // ---- state: { failedTarget, failedOutcome, rollbackTo, lastKey } --------
  // Read and written ONLY while holding the lock (a dry run takes none and reads
  // only). Writes that carry safety are mandatory: see StateWriteError.
  let held = false
  let state = {}
  function loadState() {
    // Bounded, regular files only (a FIFO here would block the whole tick while it
    // holds the lock).
    const read = readBoundedFile(p.state, { fs, cap: STATE_FILE_CAP })
    if (read.state === 'none') return { ok: true }
    // Unreadable is not absent: `rollbackTo` may be in there.
    // Not read is not absent, and not corrupt either: an I/O error or a refused kind of file aborts the tick.
    if (read.state !== 'ok') return { ok: false, reason: `cannot read deploy-state.json: ${read.reason}` }
    const raw = read.raw
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      // A file that PARSES but whose safety fields are malformed is not "corrupt,
      // start empty": an owed rollback must not silently become up-to-date.
      for (const k of ['failedTarget', 'rollbackTo', 'previous']) {
        if (parsed[k] !== undefined && !(typeof parsed[k] === 'string' && FULL_SHA.test(parsed[k]))) {
          return { ok: false, reason: `deploy-state.json is malformed (${k} is not a commit); fix or delete it by hand` }
        }
      }
      const validProtocols = value => Array.isArray(value) && value.every(sha => typeof sha === 'string' && FULL_SHA.test(sha))
      const a = parsed.attempt
      const r = parsed.refusal
      const validSha = value => typeof value === 'string' && FULL_SHA.test(value)
      const validWait = value => value.uncertainTicks === undefined ||
        (Number.isSafeInteger(value.uncertainTicks) && value.uncertainTicks >= 0 && value.uncertainTicks <= 4)
      if (r !== undefined && (!r || !['rollback-refused', 'restore-refused'].includes(r.outcome) ||
          !['target-predates-lock', 'cannot-tell'].includes(r.reason) || !validSha(r.target) || !validSha(r.previous) || !validWait(r))) {
        return { ok: false, reason: 'deploy-state.json has malformed recovery state; fix it by hand' }
      }
      const validPrevious = a && Array.isArray(a.protocols) && (a.previous === null
        ? parsed.rollbackTo === undefined
        : validSha(a.previous) && parsed.rollbackTo === a.previous && a.protocols?.includes(a.previous))
      if ((parsed.protocols !== undefined && !validProtocols(parsed.protocols)) ||
          (a !== undefined && (!a || typeof a.id !== 'string' || !a.id || !validSha(a.target) || !validPrevious ||
          !(isIso(a.signalledAt) || (a.signalledAt === null && a.signal !== undefined && a.signal !== 'sent')) ||
          (a.signal !== undefined && !['not-sent', 'unknown', 'sent'].includes(a.signal)) || !validProtocols(a.protocols) || !a.protocols.includes(a.target) || !validWait(a) ||
          (a.deferred !== undefined && typeof a.deferred !== 'boolean')))) {
        return { ok: false, reason: 'deploy-state.json has a malformed attempt or protocol floor; fix it by hand' }
      }
      state = {}
      for (const k of ['attempt', 'protocols', 'previous', 'refusal', 'failedTarget', 'failedOutcome', 'rollbackTo', 'lastKey', 'deferredSince', 'deferredLoggedAt']) {
        if (parsed[k] !== undefined) state[k] = parsed[k]
      }
      return { ok: true }
    } catch {
      const keep = `${p.state}.corrupt-${d.now()}`
      if (opts.dryRun) {
        d.log(`deploy-state.json unreadable; a real run would keep a copy at ${keep}`)
        return { ok: true }
      }
      try { fs.renameSync(p.state, keep) } catch { /* best effort */ }
      state = {}
      event(`deploy-state.json unreadable; keeping a copy at ${keep}`)
      return { ok: true }
    }
  }
  function persist({ mandatory }) {
    if (!held || opts.dryRun) return
    try {
      writeJson(p.state, state)
    } catch (e) {
      if (mandatory) throw new StateWriteError(`cannot write deploy-state.json: ${e.message}`)
    }
  }
  const markFailed = (target, outcome) => { state.failedTarget = target; state.failedOutcome = outcome; pendingWant = 'remove'; persist({ mandatory: true }) }
  const clearFailed = () => { if (state.failedTarget) { delete state.failedTarget; delete state.failedOutcome; persist({ mandatory: true }) } }
  const setRollbackTo = (sha) => { state.rollbackTo = sha; persist({ mandatory: true }) }
  const clearRollbackTo = () => {
    delete state.rollbackTo
    delete state.attempt
    persist({ mandatory: true })
  }
  function settled({ clearFailure = false } = {}) {
    if (clearFailure) { delete state.failedTarget; delete state.failedOutcome }
    delete state.protocols
    delete state.previous
    delete state.refusal
    clearRollbackTo()
  }
  // Keep commit witnesses, since the checker reads the protocol at each commit.
  function rememberProtocols(...shas) {
    state.protocols = [...new Set([...(state.protocols || []), ...(state.attempt?.protocols || []), ...shas.filter(Boolean)])]
    persist({ mandatory: true })
  }
  function rollbackCheck(toSha) {
    try {
      const head = gitOut(['rev-parse', 'HEAD'])
      const sources = new Set([...(state.protocols || []), ...(state.attempt?.protocols || []), head])
      if (head === toSha || [...sources].every(from => isAncestor(from, toSha))) return { ok: true }
      for (const fromSha of sources) {
        const check = checkRollbackTarget({ fromSha, toSha, git: gitOut })
        if (!check.ok) return check
      }
      return { ok: true }
    } catch { return { ok: false, reason: 'cannot-tell' } }
  }
  function refuseRollback(to, cause, { restore = false, target = state.attempt?.target || state.failedTarget } = {}) {
    if (cause.reason === 'cannot-tell') throw new Error('cannot check rollback protocol; next tick retries')
    const outcome = restore ? 'restore-refused' : 'rollback-refused'
    if (!restore) { state.failedTarget = target || gitOut(['rev-parse', 'HEAD']); state.failedOutcome = outcome }
    // A restore refusal must not erase an earlier recovery permission.
    if (state.refusal?.outcome !== 'rollback-refused' || !restore) state.refusal = { outcome, reason: cause.reason, target, previous: to }
    clearRollbackTo()
    pendingWant = 'remove'
    recordResult(to, target || to, outcome)
    event(`${outcome}: ${cause.reason}; leaving the checkout in place, no rollback signal sent`, { key: `${outcome}:${target}:${to}:${cause.reason}` })
    return { exitCode: 1, outcome }
  }

  // Receipts only buy time. Success still comes from the daemon and settle check.
  let uncertainCounted = false
  function waitingReceipt(target, { anyTarget = false, track = true } = {}) {
    const now = d.now()
    let uncertain = false
    let names = []
    try { names = fs.readdirSync(opts.configDir) } catch { /* no readable receipt */ }
    let contended = false
    for (const name of names) {
      const match = /^state-lock-waiting\.([1-9][0-9]*)\.json$/.exec(name)
      if (!match || !d.isPidAlive(Number(match[1]))) continue
      const read = readBoundedFile(join(opts.configDir, name), { fs })
      if (read.state === 'none') continue
      if (read.state !== 'ok') { uncertain = true; continue }
      let r
      try { r = JSON.parse(read.raw) } catch { uncertain = true; continue }
      if (!r || !Number.isSafeInteger(r.pid) || String(r.pid) !== match[1] || typeof r.commit !== 'string' || !FULL_SHA.test(r.commit) || (!anyTarget && r.commit !== target) ||
          !['contended', 'unsupported', 'error'].includes(r.kind) || !isIso(r.startedAt) || !isIso(r.updatedAt) ||
          typeof r.instance !== 'string' || !r.instance) continue
      const updated = Date.parse(r.updatedAt)
      if (updated > now || Date.parse(r.startedAt) > now) { uncertain = true; continue }
      if (Date.parse(r.startedAt) > updated || now - updated >= 90_000) continue
      if (r.kind === 'contended') contended = true
    }
    const owner = track && (state.attempt || state.refusal)
    if (owner) {
      if (!uncertain || contended) owner.uncertainTicks = 0
      else if (!uncertainCounted) {
        owner.uncertainTicks = Math.min((owner.uncertainTicks || 0) + 1, 4)
        uncertainCounted = true
      }
      persist({ mandatory: true })
    }
    return contended ? 'contended' : uncertain && owner && owner.uncertainTicks <= 3 ? 'uncertain' : 'none'
  }
  function deferWaiting(target, receipt) {
    if (state.attempt) { state.attempt.deferred = true; persist({ mandatory: true }) }
    pendingWant = { reason: 'unknown', target, from: state.attempt?.previous || state.refusal?.previous }
    deferral(`waiting-for-lock: ${short(target)} (${receipt === 'contended' ? 'live contended waiter' : 'cannot read waiter or future timestamp'})`,
      { key: `waiting-for-lock:${target}`, reasons: 'waiting for the state lock' })
    return { exitCode: 0, outcome: 'waiting-for-lock' }
  }

  // deploy.log gets one line per EVENT. `key` dedupes a repeating event (the
  // same deferral on every ten-minute tick) against the previous logged key.
  const runtimeNotices = new Set()
  function event(msg, { range = null, key = null, force = false } = {}) {
    const line = range ? `${range} ${msg}` : msg
    d.log(line)
    if (opts.dryRun) return
    if (key) {
      if (state.lastKey === key && !force) return
      state.lastKey = key
    } else {
      state.lastKey = null
    }
    persist({ mandatory: false })
    try {
      fs.mkdirSync(dirname(p.log), { recursive: true })
      // One event per line: a multi-line reason (an npm error tail) is folded
      // so deploy.log stays greppable by timestamp.
      for (const message of [...runtimeNotices, msg]) {
        const flat = String(message).trim().split(/\s*\n\s*/).filter(Boolean).join(' | ')
        fs.appendFileSync(p.log, `${iso()} ${range || '-'} ${flat}\n`)
      }
      runtimeNotices.clear()
    } catch { /* a log that cannot be written must not abort a deploy */ }
  }
  // A deferral that never ends (a leaked background agent, an always-open shell
  // PTY) would otherwise be one log line for ever and look like nothing is
  // wrong. It is remembered from its first tick, and once it has lasted more
  // than 24h it logs again, once per 24h, bypassing the dedupe.
  const DAY_MS = 24 * 60 * 60 * 1000
  // Set only on outcomes that mean the deferred condition is GONE (up to date,
  // deployed, repaired, rollback completed). A tick that failed for some other
  // reason (fetch-failed, refused, failed) says nothing about it.
  let deferralOver = false
  function deferral(msg, { range = null, key, reasons }) {
    if (!state.deferredSince) { state.deferredSince = iso(); persist({ mandatory: false }) }
    const since = Date.parse(state.deferredSince)
    const lastLogged = state.deferredLoggedAt ?? since
    if (Number.isFinite(since) && d.now() - since > DAY_MS && d.now() - lastLogged > DAY_MS) {
      state.deferredLoggedAt = d.now()
      event(`still deferred since ${state.deferredSince}: ${reasons}`, { range, key, force: true })
      return
    }
    event(msg, { range, key })
  }
  function recordResult(from, to, result) {
    if (opts.dryRun) return
    let subject = ''
    try { subject = gitOut(['log', '-1', '--format=%s', to]).slice(0, 200) } catch { /* cosmetic */ }
    try { writeJson(p.last, { from, to, at: iso(), result, subject }) } catch { /* best effort */ }
  }

  // ---- build stamp: { sha, lockHash } -------------------------------------
  function readStamp() {
    const s = readJson(p.stamp)
    return s && FULL_SHA.test(s.sha || '') && typeof s.lockHash === 'string' ? s : null
  }
  // Deleted BEFORE any change to the tree or the build, mandatory: a stamp that
  // survived an interrupted change would certify a build that no longer exists.
  function deleteStamp() {
    try { fs.unlinkSync(p.stamp) } catch (e) {
      if (e.code !== 'ENOENT') throw new StateWriteError(`cannot delete deploy-build.json: ${e.message}`)
    }
  }
  function writeStamp(sha, lockHash) {
    try { writeJson(p.stamp, { sha, lockHash }) } catch (e) {
      throw new StateWriteError(`cannot write deploy-build.json: ${e.message}`)
    }
  }
  // sha256 over every package-lock.json in the working tree, in sorted path order.
  function computeLockHash() {
    const files = gitOut(['ls-files']).split('\n').filter((f) => LOCKFILE.test(f)).sort()
    const h = createHash('sha256')
    for (const f of files) {
      h.update(f)
      h.update('\0')
      h.update(fs.readFileSync(join(opts.checkout, f)))
      h.update('\0')
    }
    return h.digest('hex')
  }

  // ---- daemon probes ------------------------------------------------------
  function readConn() {
    const info = readJson(p.conn)
    return info && typeof info === 'object' ? info : null
  }
  function portOf(conn) {
    if (opts.port) return opts.port
    for (const u of [conn?.httpUrl, conn?.wsUrl]) {
      const m = typeof u === 'string' ? u.match(/:(\d+)(?:\/|$)/) : null
      if (m) return Number(m[1])
    }
    return DEFAULT_PORT
  }
  async function getJson(url, headers = {}) {
    const res = await d.fetch(url, { headers, signal: AbortSignal.timeout(5000) })
    let body = null
    try { body = await res.json() } catch { /* not JSON */ }
    return { status: res.status, body }
  }
  async function localHealthy(conn) {
    try {
      const r = await d.fetch(`http://127.0.0.1:${portOf(conn)}/health`, { signal: AbortSignal.timeout(5000) })
      return r.status === 200
    } catch { return false }
  }

  // Only a REFUSED connection proves nothing is listening. A reset, a timeout or
  // any answer at all means something is there.
  const isRefused = (e) => /ECONNREFUSED/.test(`${e?.cause?.code || ''} ${e?.code || ''} ${e?.message || ''}`)
  // -> { kind, reasons, commit, pid, noRoute, activity }
  //   idle / busy  the daemon answered and said so
  //   down         NOTHING is listening: the daemon's port REFUSED a connection (also
  //                checked when connection.json is missing or stale). The only kind
  //                that has nothing to lose.
  //   unknown      something may be listening but cannot answer: a 404 (the route is
  //                missing), any other non-200, a timeout, an unreadable body. It may well
  //                be busy, so everywhere it is treated like busy.
  // `commit` is what the DAEMON says it started from (null when it cannot say).
  async function probe() {
    const conn = readConn()
    const make = (kind, why, extra = {}) => ({ kind, reasons: [why], commit: null, pid: null, noRoute: false, activity: sessionActivityOf(null), ...extra })
    // `down` is PROOF that nothing is listening: the daemon's port refused a
    // connection. connection.json is NOT that proof. A second chroxy process
    // sharing the config dir deletes or overwrites it on exit, and a stale or
    // unreadable one says nothing about whether the real launchd daemon is alive
    // and busy on its port. So a missing, stale or unreadable connection.json
    // sends us to the port, and can be at most `unknown` unless the port refuses.
    if (!conn || (conn.pid && !d.isPidAlive(conn.pid))) {
      const why = !conn ? 'no (or unreadable) connection.json' : `connection.json names pid ${conn.pid}, which is not running`
      const port = portOf(conn)
      try {
        await d.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })
      } catch (e) {
        if (isRefused(e)) return make('down', `${why}, and nothing is listening on port ${port}`)
        return make('unknown', `${why}, and port ${port} did not answer cleanly: ${e?.message || e}`)
      }
      return make('unknown', `${why}, but something answers on port ${port}: it may be the daemon, busy`)
    }
    if (!conn.apiToken) return make('unknown', 'connection.json has no apiToken')
    let r
    try {
      r = await getJson(`http://127.0.0.1:${portOf(conn)}/api/daemon/idle`, { Authorization: `Bearer ${conn.apiToken}` })
    } catch (e) {
      return make(isRefused(e) ? 'down' : 'unknown', `daemon unreachable: ${e?.message || e}`)
    }
    if (r.status === 404) return make('unknown', 'daemon has no /api/daemon/idle (it predates the route; deploy once by hand or with --force)', { noRoute: true })
    if (r.status !== 200) return make('unknown', `/api/daemon/idle answered HTTP ${r.status}`)
    if (!r.body || typeof r.body !== 'object' || typeof r.body.idle !== 'boolean') return make('unknown', '/api/daemon/idle returned an unreadable body')
    const reasons = Array.isArray(r.body.reasons) ? r.body.reasons.map(String) : []
    const commit = typeof r.body.commit === 'string' && FULL_SHA.test(r.body.commit) ? r.body.commit.toLowerCase() : null
    const pid = Number.isInteger(r.body.pid) ? r.body.pid : null
    return { kind: r.body.idle === true ? 'idle' : 'busy', reasons: r.body.idle === true ? reasons : (reasons.length ? reasons : ['busy']), commit, pid, noRoute: false, activity: sessionActivityOf(r.body.sessions) }
  }
  const describe = (pr) => `${pr.kind}${pr.reasons.length ? ` (${pr.reasons.join('; ')})` : ''}`

  // ---- tree, build, restart: ONE implementation each ----------------------
  const LONG = 20 * 60 * 1000
  function npmCi() {
    const r = d.run(npmBin, ['ci', '--no-audit', '--no-fund'], { cwd: opts.checkout, timeoutMs: LONG })
    return r.status === 0 ? { ok: true } : { ok: false, reason: `npm ci failed: ${explain(r)}` }
  }
  function buildDashboard() {
    const r = d.run(npmBin, ['run', 'build', '-w', '@chroxy/dashboard'], { cwd: opts.checkout, timeoutMs: LONG })
    return r.status === 0 ? { ok: true } : { ok: false, reason: `dashboard build failed: ${explain(r)}` }
  }
  // git merge-base --is-ancestor: true / false, anything else is an error.
  function isAncestor(a, b) {
    const r = git(['merge-base', '--is-ancestor', a, b])
    if (r.status === 0) return true
    if (r.status === 1) return false
    throw new Error(`git merge-base failed: ${tail(r.stderr || r.error)}`)
  }

  /**
   * Make the checkout, node_modules and dashboard build all be `desired`.
   * `allowReset` is false for a forward deploy, so a checkout that is AHEAD of
   * the remote (local commits) is refused rather than reset away.
   * @returns {{ ok: boolean, refused?: boolean, reason?: string }}
   */
  function convergeTree(desired, { allowReset, forward = false, previous = null }) {
    if (!isGitShaRef(desired)) return { ok: false, refused: true, reason: 'desired is not a SHA' }
    const head = gitOut(['rev-parse', 'HEAD'])
    let how = 'none'
    if (head !== desired) {
      if (isAncestor(head, desired)) how = 'ff'
      else if (!allowReset) return { ok: false, refused: true, reason: `local ${short(head)} is not an ancestor of ${short(desired)} (diverged or ahead); fast-forward only` }
      else if (isAncestor(desired, head)) how = 'reset'
      else return { ok: false, refused: true, reason: `${short(desired)} is neither HEAD, an ancestor nor a descendant of ${short(head)}` }
    }
    if (allowReset) {
      const check = rollbackCheck(desired)
      if (!check.ok) return { ok: false, rollbackRefusal: check }
    }
    const buildRuntime = probeNodeVersionSync({ exe: process.execPath, spawnSync: runtimeRun })
    if (!buildRuntime.ok) return { ok: false, refusedRuntime: buildRuntime, reason: `The deploy job's own Node.js at ${process.execPath} is too old or unavailable; select its Node.js executable in the deploy job configuration.` }
    if (forward) {
      if (previous) state.previous = previous
      rememberProtocols(head, previous, desired)
    }
    const prev = readStamp()
    deleteStamp() // mandatory, before ANY change
    if (how === 'ff') {
      const m = git(['merge', '--ff-only', desired])
      if (m.status !== 0) return { ok: false, reason: `merge --ff-only failed: ${tail(m.stderr || m.stdout || m.error, 3)}` }
    } else if (how === 'reset') {
      const m = git(['reset', '--hard', desired])
      if (m.status !== 0) return { ok: false, reason: `git reset --hard failed: ${tail(m.stderr || m.error)}` }
    }
    const lockHash = computeLockHash()
    if (!prev || prev.lockHash !== lockHash) {
      const ci = npmCi()
      if (!ci.ok) return ci
    }
    const b = buildDashboard()
    if (!b.ok) return b
    writeStamp(desired, lockHash)
    return { ok: true }
  }

  function putBack(to) {
    if (!to) return { ok: true }
    setRollbackTo(to)
    const back = convergeTree(to, { allowReset: true })
    if (back.ok) settled()
    return back
  }

  function probeReplacement(desired, { beforeBuild = false } = {}) {
    const job = d.run('launchctl', ['print', `gui/${d.uid}/${opts.label}`], { timeoutMs: 5000, maxBuffer: 64 * 1024, killSignal: 'SIGKILL' })
    if (job.status !== 0) return { ok: false, code: 'service-unresolved', tree: opts.checkout }
    const args = job.stdout.match(/^\s*arguments = \{\r?\n([\s\S]*?)^\s*\}/m)?.[1]?.split(/\r?\n/).map(s => s.trim()).filter(Boolean) || []
    const program = job.stdout.match(/^\s*program = (.+)$/m)?.[1]?.trim() || args[0]
    if (!program?.startsWith('/')) return { ok: false, code: 'service-unresolved', tree: opts.checkout }
    let optionsUnchecked = hasServiceOptions(job.stdout)
    let target = { nodePath: program }
    if (!/\/node(?:js)?$/.test(program)) {
      const wrapper = ['/bin/sh', '/bin/bash', '/bin/zsh'].includes(program) ? args[1] : program
      let canonical
      try { canonical = fs.realpathSync(wrapper) } catch { return { ok: false, code: 'wrapper-unreadable', wrapper } }
      const content = readBoundedFile(canonical, { fs, cap: STATE_FILE_CAP })
      if (content.state !== 'ok') return { ok: false, code: 'wrapper-unreadable', wrapper }
      optionsUnchecked ||= hasServiceOptions(content.raw)
      target = parseWrapperExecTarget(content.raw, { requireAbsoluteCli: false })
      if (!target) return { ok: false, code: 'wrapper-unparseable', wrapper }
    }
    if (optionsUnchecked && !optionsNoticeLogged) {
      d.log(SERVICE_OPTIONS_NOTICE)
      runtimeNotices.add(SERVICE_OPTIONS_NOTICE)
      optionsNoticeLogged = true
    }
    const launch = { exe: target.nodePath, spawnSync: runtimeRun }
    const path = 'packages/server/src/state-keeper.js'
    const keeper = join(opts.checkout, path)
    const entry = git(['ls-tree', desired, '--', path])
    if (entry.status !== 0) return { ok: false, code: 'probe-script-missing', exe: launch.exe, keeper }
    if (!entry.stdout.trim()) {
      const report = probeNodeVersionSync(launch)
      if (report.ok && !legacyNoticeLogged) {
        const notice = `runtime: target ${short(desired)} contains no state-keeper.js; checked Node.js version only.`
        d.log(notice)
        runtimeNotices.add(notice)
        legacyNoticeLogged = true
      }
      return report
    }
    if (!beforeBuild) return probeRuntimeSync({ ...launch, keeper })
    const source = git(['show', `${desired}:${path}`], { maxBuffer: 256 * 1024 })
    if (source.status !== 0) return { ok: false, code: 'probe-script-missing', exe: launch.exe, keeper }
    let dir
    try {
      dir = fs.mkdtempSync(join(tmpdir(), 'chroxy-deploy-probe-'))
      const script = join(dir, 'state-keeper.mjs')
      fs.writeFileSync(script, source.stdout, { mode: 0o600 })
      return { ...probeRuntimeSync({ ...launch, keeper: script }), keeper }
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  let optionsNoticeLogged = false, legacyNoticeLogged = false
  const runtimeRun = (cmd, args, options) => d.run(cmd, args, { ...options, timeoutMs: options.timeout })

  function signalDaemon() {
    const r = d.run('launchctl', ['kill', 'SIGTERM', `gui/${d.uid}/${opts.label}`])
    return r.status === 0 ? { ok: true } : { ok: false, reason: `launchctl kill failed: ${tail(r.stderr || r.error)}` }
  }
  // The daemon is confirmed only when IT says it runs `desired`, with the pid
  // we expect, alive, and answering /health. Never inferred from a pid alone.
  async function confirmLocal(desired, pid) {
    const pr = await probe()
    if (pr.kind === 'down' || pr.kind === 'unknown') return { ok: false, reason: `daemon not answering: ${pr.reasons.join('; ')}` }
    if (pr.commit !== desired) return { ok: false, reason: `daemon reports commit ${pr.commit ? short(pr.commit) : 'none'}, expected ${short(desired)}` }
    if (pid != null && pr.pid !== pid) return { ok: false, reason: `daemon pid is ${pr.pid}, expected ${pid} (it restarted or exited)` }
    if (pr.pid != null && !d.isPidAlive(pr.pid)) return { ok: false, reason: `pid ${pr.pid} is no longer running` }
    if (!(await localHealthy(readConn()))) return { ok: false, reason: 'local /health is not 200' }
    return { ok: true, pid: pr.pid }
  }
  // The tunnel answers 530 for several seconds after a restart; retry through
  // that and through connection errors until the budget runs out. A tunnel is
  // not the daemon: a failure here is reported, never a reason to roll back.
  // -> { ok: true, skipped?: why } | { ok: false, reason }. A skipped check says
  // so, so a success line can admit the tunnel was never looked at.
  async function checkTunnel() {
    if (!opts.tunnelCheck) return { ok: true, skipped: '--no-tunnel-check' }
    const conn = readConn()
    if (!conn) return { ok: true, skipped: 'no connection.json' }
    const mode = conn.tunnelMode
    if (!mode) return { ok: true, skipped: 'connection.json has no tunnelMode' }
    if (mode === 'none') return { ok: true, skipped: 'tunnel mode is none' }
    let host = null
    try { host = conn.httpUrl ? new URL(conn.httpUrl).hostname : null } catch { /* unparseable: skip */ }
    if (!host || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return { ok: true, skipped: 'connection.json has no tunnel URL (a local URL)' }
    const deadline = d.now() + opts.healthTimeoutS * 1000
    let lastWhy = 'tunnel never answered'
    while (d.now() < deadline) {
      try {
        const r = await d.fetch(`${conn.httpUrl.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(8000) })
        if (r.status === 200) return { ok: true }
        lastWhy = `tunnel /health answered HTTP ${r.status}`
      } catch (e) { lastWhy = `tunnel /health: ${e?.message || e}` }
      await d.sleep(2000)
    }
    return { ok: false, reason: lastWhy }
  }
  /**
   * SIGTERM the daemon and wait for it to come back running `desired`.
   * -> { ok, signalled, tunnelUnverified?, reason? }.
   * ok:false with signalled:true is a LOCAL failure (never the tunnel's fault).
   */
  async function restartAndVerify(desired, prevPid, { tolerateSignalFailure, beforeSignal }) {
    const runtime = probeReplacement(desired)
    if (!runtime.ok) return { ok: false, signalled: false, refusedRuntime: runtime }
    const ready = await beforeSignal()
    if (ready.result) return { ok: false, signalled: false, beforeSignalResult: ready.result }
    prevPid = ready.prevPid
    // A crash during the command leaves its result unknown.
    if (state.attempt) {
      state.attempt.signal = 'unknown'
      persist({ mandatory: true })
    }
    const sig = signalDaemon()
    if (state.attempt) {
      state.attempt.signal = sig.ok ? 'sent' : 'not-sent'
      state.attempt.signalledAt = sig.ok ? iso() : null
      // The signal is already out: a failed save must not skip the health check.
      persist({ mandatory: false })
    }
    if (!sig.ok && !tolerateSignalFailure) return { ok: false, signalled: false, reason: sig.reason }
    // Up: the daemon reports `desired`, from a pid other than the one signalled.
    const deadline = d.now() + opts.healthTimeoutS * 1000
    let why = 'daemon did not restart'
    let up = null
    while (d.now() < deadline) {
      const pr = await probe()
      if (pr.kind === 'down' || pr.kind === 'unknown') why = `daemon not answering: ${pr.reasons.join('; ')}`
      else if (pr.commit !== desired) why = `daemon reports commit ${pr.commit ? short(pr.commit) : 'none'}, expected ${short(desired)}`
      else if (prevPid != null && pr.pid === prevPid) why = `daemon still has the pre-signal pid ${prevPid}`
      else if (!(await localHealthy(readConn()))) why = 'local /health is not 200'
      else { up = pr; break }
      await d.sleep(1000)
    }
    if (!up) return { ok: false, signalled: sig.ok, reason: why + (sig.ok ? '' : ` (${sig.reason})`) }
    return settleAndVerify(desired, up.pid)
  }
  async function settleAndVerify(desired, pid) {
    // A build that reports the right commit and then dies seconds later is not a
    // deploy: settle, then confirm the same pid, commit and health.
    await d.sleep(opts.settleS * 1000)
    const settled = await confirmLocal(desired, pid)
    if (!settled.ok) return { ok: false, signalled: true, reason: `after settling ${opts.settleS}s: ${settled.reason}` }
    const tunnel = await checkTunnel()
    // The tunnel wait can be long, and the daemon can die inside it: a tunnel
    // verdict is only ever reported on top of a CURRENT local one.
    const after = await confirmLocal(desired, pid)
    if (!after.ok) return { ok: false, signalled: true, reason: `after the tunnel check: ${after.reason}` }
    if (!tunnel.ok) return { ok: true, signalled: true, tunnelUnverified: tunnel.reason }
    return { ok: true, signalled: true, tunnelSkipped: tunnel.skipped }
  }

  // ======================================================================
  // main flow
  // ======================================================================
  if (opts.dryRun) d.log('[dry-run] no merge, build, restart, state or log write will happen')

  let lock = null
  if (!opts.dryRun) {
    lock = await d.acquireLock(opts.lockPort)
    if (!lock.ok) {
      // Console only: a run that lost the lock owns neither deploy-state.json
      // nor the dedupe key, so it touches neither.
      if (lock.inUse) {
        d.log(`another deploy is running (or port ${opts.lockPort} is in use); skipping this run`)
        return { exitCode: 0, outcome: 'locked' }
      }
      d.log(`cannot take the deploy lock on 127.0.0.1:${opts.lockPort} (${lock.reason}); not deploying`)
      return { exitCode: 1, outcome: 'failed' }
    }
    held = true
  }

  try {
    const loaded = loadState()
    if (!loaded.ok) {
      d.log(`ABORTED: ${loaded.reason}. Nothing was changed.`)
      return { exitCode: 1, outcome: 'state-write-failed' }
    }
    if (!opts.dryRun) for (const f of p.legacy) { try { fs.unlinkSync(f) } catch { /* none */ } }

    // -- 1. the checkout must be clean and on the branch ------------------------
    if (!fs.existsSync(join(opts.checkout, '.git'))) {
      pendingWant = 'remove'
      event(`refused: ${opts.checkout} is not a git checkout`, { key: 'not-a-checkout' })
      return { exitCode: 1, outcome: 'refused' }
    }
    const porcelain = git(['status', '--porcelain'])
    if (porcelain.status !== 0) {
      pendingWant = 'remove'
      event(`refused: git status failed: ${tail(porcelain.stderr || porcelain.error)}`, { key: 'status-failed' })
      return { exitCode: 1, outcome: 'refused' }
    }
    if (porcelain.stdout.trim() !== '') {
      pendingWant = 'remove'
      const h = (git(['rev-parse', 'HEAD']).stdout || '').trim()
      event(`refused: checkout has uncommitted changes (${porcelain.stdout.trim().split('\n').length} path(s)); not deploying over them`, { key: `dirty:${h}` })
      return { exitCode: 1, outcome: 'refused' }
    }
    const branchNow = git(['rev-parse', '--abbrev-ref', 'HEAD'])
    if (branchNow.status !== 0 || branchNow.stdout.trim() !== opts.branch) {
      pendingWant = 'remove'
      event(`refused: checkout is on '${branchNow.stdout.trim() || '?'}', not '${opts.branch}'`, { key: `branch:${branchNow.stdout.trim()}` })
      return { exitCode: 1, outcome: 'refused' }
    }
    const fetched = git(['fetch', opts.remote, opts.branch], { timeoutMs: 5 * 60 * 1000 })
    if (fetched.status !== 0) {
      event(`fetch failed: ${tail(fetched.stderr || fetched.error, 3)}`, { key: 'fetch-failed' })
      return { exitCode: 1, outcome: 'fetch-failed' }
    }
    const head = gitOut(['rev-parse', 'HEAD'])
    const target = gitOut(['rev-parse', '--verify', `refs/remotes/${opts.remote}/${opts.branch}^{commit}`])
    if (!FULL_SHA.test(head) || !FULL_SHA.test(target)) {
      event(`refused: could not resolve HEAD / ${opts.remote}/${opts.branch} to commit SHAs`, { key: 'unresolved' })
      return { exitCode: 1, outcome: 'refused' }
    }
    // -- 2. what is, and what should be ------------------------------------------
    const rollbackTarget = state.attempt?.target || state.failedTarget || state.protocols?.at(-1) || head
    let pr = await probe()
    let reachable = pr.kind === 'idle' || pr.kind === 'busy'
    let running = reachable ? pr.commit : null // what the DAEMON says; null = cannot say
    // Keep a failed mark while that version could become the rollback destination.
    if (state.failedTarget && ![target, running, head, state.previous].includes(state.failedTarget) && !opts.dryRun) clearFailed()
    const attempt = state.attempt
    if (attempt && !opts.dryRun) {
      if (running === attempt.target && (await confirmLocal(attempt.target, pr.pid)).ok) {
        const verified = await settleAndVerify(attempt.target, pr.pid)
        if (verified.ok) {
          settled({ clearFailure: true })
          pendingWant = 'remove'
          recordResult(attempt.previous, attempt.target, verified.tunnelUnverified ? 'deployed-tunnel-unverified' : 'ok')
          event(verified.tunnelUnverified ? `DEPLOYED-TUNNEL-UNVERIFIED: ${verified.tunnelUnverified}` : 'ok (interrupted attempt settled)')
          deferralOver = true
          return { exitCode: verified.tunnelUnverified ? 1 : 0, outcome: verified.tunnelUnverified ? 'deployed-tunnel-unverified' : 'deployed' }
        }
        pr = await probe()
        reachable = pr.kind === 'idle' || pr.kind === 'busy'
        running = reachable ? pr.commit : null
      }
      const waiting = waitingReceipt(attempt.target)
      if (waiting !== 'none') return deferWaiting(attempt.target, waiting)
      rememberProtocols(...attempt.protocols)
      delete state.attempt
      if (attempt.signal === 'not-sent' && !attempt.deferred && running === attempt.previous &&
          (await confirmLocal(running, pr.pid)).ok) {
        delete state.rollbackTo
        persist({ mandatory: true })
      } else if (attempt.deferred || attempt.previous === null) markFailed(attempt.target, 'rolled-back-health')
      else persist({ mandatory: true })
    }
    // A version that runs and stays healthy replaces saved state about it or an older one.
    const healing = running !== null && (state.refusal?.target === running ||
      (!state.rollbackTo && ((Boolean(state.previous) && running !== state.previous) ||
        state.protocols?.at(-1) === running && running !== state.previous ||
        (state.failedTarget === running && target !== running))))
    if (!attempt && healing && !opts.dryRun && (await confirmLocal(running, pr.pid)).ok) {
      const verified = await settleAndVerify(running, pr.pid)
      if (verified.ok) settled({ clearFailure: state.failedTarget === running })
      pr = await probe()
      reachable = pr.kind === 'idle' || pr.kind === 'busy'
      running = reachable ? pr.commit : null
    }
    const stamp = readStamp()
    const owed = state.rollbackTo || null
    const failedHere = !owed && state.failedTarget === target && !opts.retry
    let desired
    if (owed) desired = owed
    else if (failedHere) desired = running ?? head
    else desired = target
    const forward = !owed && !failedHere && desired !== running
    let recovery = !owed && !failedHere && Boolean(state.refusal)
    // Saved witnesses also survive an interrupted build before any refusal exists.
    if (!owed && !failedHere && (state.refusal || state.protocols?.length) && pr.kind === 'down') {
      const waiting = waitingReceipt(state.refusal?.target || target, { anyTarget: true })
      if (!opts.dryRun && !opts.force && waiting !== 'none') return deferWaiting(state.refusal?.target || target, waiting)
      recovery = opts.force || waiting === 'none'
    }
    // The saved commit belongs to one interrupted deploy. Ignore it if the server was moved by hand since.
    const inPlace = running || head
    const earlier = state.previous && state.protocols?.includes(inPlace) ? state.previous : inPlace
    const oldForRollback = state.refusal || earlier === state.failedTarget ? null : earlier
    const treeOk = head === desired && stamp?.sha === desired
    const needsWork = !(running === desired && treeOk)
    const skipMsg = `skipped: ${short(target)} already rolled back (${state.failedOutcome || 'unknown'}); waiting for a newer main or --retry`

    if (failedHere) pendingWant = 'remove' // a target that rolled back is not "waiting"

    // -- 2b. a deploy request and a postpone from the dashboard (#8331) ---------
    // Both live in <configDir>, written by the daemon's server. The request is
    // CLAIMED (renamed to a private name) under the lock, then read and deleted.
    meta.reached = true
    // An `applying` marker a crashed tick left behind is cleared; one this tick is about
    // to write (accepted request, converge) replaces it, and a tick that defers rewrites it.
    if (!opts.dryRun) {
      const cur = readBoundedJson(p.pending, { fs })
      if (cur.state === 'ok' && cur.value.reason === 'applying' && !isApplyingFresh(cur.value.applyingSince, d.now())) {
        pendingWant = 'remove'
        event('cleared a stale "applying" marker in pending-update.json (no live tick owns it)')
      }
    }
    const reqRead = claimRequest()
    const reqParsed = reqRead.state === 'ok' ? parseRequest(reqRead.value) : null
    let reqAccepted = null // the request this tick acts on: fresh, for the forward target
    let reqForce = false
    let reqNote = null
    if (reqRead.state === 'error') {
      // Could not READ it (not: it is invalid). It stays for the next tick, unless it is already too old to honour.
      reqNote = reqRead.aged
        ? `dropped an unreadable deploy-request.json (${reqRead.reason}): it is older than the request TTL`
        : `could not read deploy-request.json (${reqRead.reason}); it is kept for the next tick`
      if (!opts.dryRun) event(reqNote)
    } else if (reqRead.state !== 'none') {
      if (!reqParsed) reqNote = 'ignored a malformed deploy-request.json'
      else if (!isRequestFresh(reqParsed, d.now())) reqNote = `ignored a stale deploy request for ${short(reqParsed.target)} (requested ${reqParsed.requestedAt})`
      else if (!forward || reqParsed.target !== target) reqNote = `ignored a deploy request for ${short(reqParsed.target)}: ${forward ? `the target now is ${short(target)}` : 'there is no forward deploy to apply'}`
      else {
        reqAccepted = reqParsed
        reqForce = reqParsed.force === true
        reqNote = `deploy request ${reqParsed.nonce} accepted for ${short(target)}${reqForce ? ': skipping the idle check, the owner confirmed' : ''}`
        // From the moment a request is ACCEPTED the update is being applied: say so on disk
        // now, before the probe and the build, so the daemon refuses a Postpone that can
        // no longer take effect. Whatever the tick then defers to replaces this in `finally`.
        if (!opts.dryRun) { writePendingWant({ reason: 'applying', target, from: oldForRollback }); pendingWant = 'remove' }
      }
      if (!opts.dryRun) event(reqNote, { range: reqAccepted ? rangeOf(head, target) : null })
    }
    // `forceBusy` is what a force request buys: the BUSY gates of the forward
    // deploy to the requested target. It never covers an unreachable daemon, a
    // rollback, a repair or --retry; only --force does that.
    const forceBusy = opts.force || reqForce
    // The postpone that applies to the forward target RIGHT NOW (re-read after the
    // build too, since a Postpone can land while it runs).
    const currentPostpone = () => {
      const r = readBoundedJson(p.postpone, { fs })
      if (r.state === 'none') return { none: true }
      const pp = r.state === 'ok' ? parsePostpone(r.value, d.now()) : null
      // Stale: malformed or out of bounds, expired, for a commit main has moved past, or already running.
      const stale = !pp || !(Date.parse(pp.until) > d.now()) || pp.target !== target || running === pp.target
      return { pp, stale }
    }
    let postponed = null
    const cp = currentPostpone()
    if (!cp.none) {
      if (!cp.stale && forward && !reqAccepted && !opts.force) postponed = { until: cp.pp.until } // --force is the operator overriding by hand
      else if (cp.stale || reqAccepted) {
        if (!opts.dryRun) {
          removeQuietly(p.postpone)
          if (cp.stale) event(`removed ${cp.pp ? 'an expired or superseded' : 'an invalid'} deploy-postpone.json`)
        }
      }
    }

    if (opts.dryRun) {
      if (reqNote) d.log(`[dry-run] deploy request: ${reqNote}`)
      if (postponed) d.log(`[dry-run] a real run would defer ${short(target)}: postponed until ${postponed.until}`)
      d.log(`[dry-run] daemon runs: ${running ? short(running) : `unknown (${reachable ? 'it reports no commit' : pr.reasons.join('; ')})`}`)
      d.log(`[dry-run] checkout HEAD: ${short(head)}; build stamp: ${stamp ? short(stamp.sha) : 'none'}; ${opts.remote}/${opts.branch}: ${short(target)}`)
      d.log(`[dry-run] owed rollback: ${owed ? short(owed) : 'none'}; failed target: ${state.failedTarget ? `${short(state.failedTarget)} (${state.failedOutcome})` : 'none'}`)
      if (failedHere) d.log(`[dry-run] a real run would SKIP this target: ${skipMsg}`)
      d.log(`[dry-run] desired: ${short(desired)} (${owed ? 'owed rollback' : failedHere ? 'the running commit; target already failed' : 'the remote tip'})`)
      d.log(`[dry-run] idle verdict: ${describe(pr)}`)
      if (!needsWork) { d.log('[dry-run] nothing to do'); return { exitCode: 0, outcome: 'dry-run' } }
      if (forward) {
        let commits = ''
        try { commits = gitOut(['log', '--format=%h %s', `${head}..${desired}`]) } catch { /* unrelated */ }
        d.log(`[dry-run] ${commits.split('\n').filter(Boolean).length} commit(s) ahead:`)
        if (commits) d.log(commits.split('\n').map((l) => `  ${l}`).join('\n'))
      }
      const runtime = probeReplacement(desired, { beforeBuild: true })
      d.log(`[dry-run] replacement runtime: ${runtime.ok ? 'passed' : formatRuntimeRefusal(runtime, 'doctor')}`)
      if (!runtime.ok) return { exitCode: 1, outcome: 'refused-runtime' }
      d.log('[dry-run] steps, in order:')
      const steps = ['check the build Node.js version before dependency installation', `delete ${p.stamp}`, `git -C ${opts.checkout} ${head === desired ? '(HEAD already there)' : `move HEAD to ${desired}`}`,
        `${npmBin} ci --no-audit --no-fund   (only if the package-lock.json hash differs from the stamp's)`, `${npmBin} run build -w @chroxy/dashboard`, `write ${p.stamp}`]
      if (running !== desired) {
        steps.push(!oldForRollback ? 'idle check again; if busy now: leave the tree in place and defer' : 'idle check again; if busy now: converge the tree back to what the daemon runs and defer')
        if (forward) steps.push(oldForRollback ? `record rollbackTo=${short(oldForRollback)} and attempt in deploy-state.json` : 'record attempt with previous=null and no rollbackTo in deploy-state.json')
        steps.push('check the launchd replacement Node.js version and SQLite lock support')
        steps.push(`launchctl kill SIGTERM gui/${d.uid}/${opts.label}`)
        steps.push(`verify: the daemon reports ${short(desired)} from a NEW pid, healthy; settle ${opts.settleS}s; tunnel${opts.tunnelCheck ? '' : ' (skipped)'}; confirm again`)
        steps.push(!oldForRollback ? 'on a local failure: mark the target failed, keep the floor and any refusal; restore nothing' : 'on a local failure: mark the target failed and roll back the same way')
      }
      for (const s of steps) d.log(`  ${s}`)
      return { exitCode: 0, outcome: 'dry-run' }
    }

    if (forward && !opts.force) {
      const waiting = waitingReceipt(target, { anyTarget: true, track: false })
      if (waiting === 'contended') return deferWaiting(target, waiting)
    }

    // -- 3. can anything be done at all -------------------------------------------
    if (!owed) {
      // An owed rollback against a DOWN daemon proceeds (nothing is listening:
      // nothing to lose). Everything else needs a daemon that can say what it runs.
      if (!opts.force && ((pr.kind === 'down' && !recovery) || pr.kind === 'unknown')) {
        if (forward) pendingWant = { reason: 'unknown', target, from: oldForRollback }
        deferral(`deferred: cannot confirm idle (${pr.reasons.join('; ')})`, { range: rangeOf(head, target), key: `unavailable:${target}`, reasons: pr.reasons.join('; ') })
        return { exitCode: 0, outcome: 'deferred-unavailable' }
      }
      if (!opts.force && reachable && pr.commit === null) {
        if (forward) pendingWant = { reason: 'unknown', target, from: oldForRollback }
        deferral('deferred: the daemon does not report the commit it runs (it predates the commit field; bootstrap once with --force)', { range: rangeOf(head, target), key: `no-commit:${target}`, reasons: 'no commit reported' })
        return { exitCode: 0, outcome: 'deferred-unavailable' }
      }
    }
    if (failedHere && state.refusal?.outcome !== 'rollback-refused') event(skipMsg, { range: rangeOf(head, target), key: `skipped:${target}` })
    const skippedOutcome = (outcome) => (failedHere ? 'skipped-failed-target' : outcome)

    // -- 4. nothing to do ------------------------------------------------------------
    if (!needsWork) {
      if (owed) {
        const check = rollbackCheck(desired)
        if (!check.ok) return refuseRollback(desired, check, { target: rollbackTarget })
      }
      pendingWant = 'remove'
      if (owed) { settled(); event(`owed rollback to ${short(owed)} is already satisfied`) } else if (!failedHere) {
        // A genuinely healthy tick: forget the last logged condition so a repeat
        // of it later is news again.
        if (state.lastKey) { state.lastKey = null; persist({ mandatory: false }) }
      }
      d.log(`up to date at ${short(desired)}`)
      deferralOver = true
      return { exitCode: 0, outcome: skippedOutcome('up-to-date') }
    }

    // -- 5. the busy gate, before ANY mutation ------------------------------------
    // `unknown` (a timeout, a 500, an unreadable body) may well be busy and is
    // treated exactly like busy; only `down` has nothing to lose. A 404 on an
    // owed rollback is the one exception: that daemon cannot report a commit at
    // all, and is handled below by restoring the tree without touching it.
    const owedNoRoute = owed && pr.noRoute
    // A postponed target waits out its deadline even on an idle daemon. Only a
    // forward deploy can be postponed: `postponed` is null for a rollback or a repair.
    if (postponed) {
      pendingWant = { reason: 'postponed', target, from: oldForRollback }
      deferral(`deferred: ${short(target)} postponed until ${postponed.until}`,
        { range: rangeOf(head, desired), key: `postponed:${target}:${postponed.until}`, reasons: `postponed until ${postponed.until}` })
      return { exitCode: 0, outcome: 'postponed' }
    }
    if ((pr.kind === 'busy' && !forceBusy) || (pr.kind === 'unknown' && !owedNoRoute && !opts.force)) {
      if (forward) pendingWant = { reason: pr.kind === 'busy' ? 'busy' : 'unknown', target, from: oldForRollback }
      const owedNote = owed ? ` (rollback to ${short(owed)} is owed)` : ''
      deferral(pr.kind === 'busy' ? `deferred${owedNote}: busy (${pr.reasons.join('; ')})` : `deferred${owedNote}: cannot confirm idle (${pr.reasons.join('; ')})`,
        { range: rangeOf(head, desired), key: `busy:${desired}`, reasons: pr.reasons.join('; ') })
      return { exitCode: 0, outcome: skippedOutcome('deferred-busy') }
    }

    // -- 6. the daemon already runs `desired`: only the checkout is behind ---------
    if (running === desired) {
      pendingWant = 'remove'
      const fix = convergeTree(desired, { allowReset: true })
      if (fix.rollbackRefusal) return refuseRollback(desired, fix.rollbackRefusal, { target: rollbackTarget })
      if (!fix.ok) {
        event(`repair failed: ${fix.reason}`, { range: rangeOf(head, desired), key: `repair-failed:${desired}` })
        return { exitCode: 1, outcome: 'repair-failed' }
      }
      settled()
      event(`repaired checkout to ${short(desired)} (no restart needed)`, { range: rangeOf(head, desired) })
      deferralOver = true
      return { exitCode: 0, outcome: skippedOutcome('repaired') }
    }

    // An owed rollback to a daemon that cannot report a commit (it answers 404, or
    // says commit: null — it predates the field): the tree can be restored, but a
    // restart could never be certified, so none is attempted. `rollbackTo` is
    // cleared, which is what stops this from looping: the next tick is not owed,
    // sees the same daemon, and only defers.
    if (owed && (owedNoRoute || (reachable && pr.commit === null)) && !opts.force) {
      const fix = convergeTree(desired, { allowReset: true })
      if (fix.rollbackRefusal) return refuseRollback(desired, fix.rollbackRefusal, { target: rollbackTarget })
      if (!fix.ok) { event(`ROLLBACK-FAILED: ${fix.reason}`, { range: rangeOf(head, desired) }); return { exitCode: 1, outcome: 'rollback-failed' } }
      settled()
      // NOT a success: the checkout is restored, but the daemon may still be
      // running the bad build and a human has to restart it.
      recordResult(pr.commit ?? head, desired, 'rollback-manual-restart')
      event(`restored the checkout to ${short(desired)}; the daemon ${owedNoRoute ? 'has no /api/daemon/idle route' : 'reports no commit'}, so a restart could not be certified and was NOT attempted. The running daemon may still be on the bad build: restart it by hand (or run once with --force).`, { range: rangeOf(head, desired) })
      return { exitCode: 1, outcome: 'rollback-manual-restart' }
    }

    return await converge({ desired, kind: owed ? 'rollback' : 'forward', old: oldForRollback, pr, initiator: owed ? 'tick' : 'forward', target: owed ? rollbackTarget : target, forceBusy: !owed && forceBusy, recovery })

    // ---------------------------------------------------------------------
    // The one path that moves the daemon to `desired`: tree, re-check, restart,
    // verify. The forward deploy, the rollback after a failed one, and an owed
    // rollback on a later tick all run THIS code.
    // ---------------------------------------------------------------------
    async function converge({ desired: want, kind, old, pr: pre, initiator, target: fwdTarget, forceBusy: skipBusy = false, recovery = false }) {
      const isForward = kind === 'forward'
      // A rollback's range reads bad..good, not good..good.
      const range = isForward ? rangeOf(head, want) : rangeOf(fwdTarget || pre.commit || head, want)

      const runtimeRefusal = report => {
        const text = formatRuntimeRefusal(report, 'deploy')
        return !isForward && initiator === 'forward'
          ? text.replace('This attempt stopped no running Chroxy server.', 'The rollback sent no restart signal.')
          : text
      }
      function refuseRuntime(report, prefix = '') {
        const why = `${prefix ? prefix + ' ' : ''}${runtimeRefusal(report)}`
        const owedNote = !isForward ? ` Rollback to ${short(want)} is still owed.${initiator === 'forward' ? ' The running server failed its health check.' : ''}` : ''
        if (isForward) pendingWant = { reason: 'unknown', target: fwdTarget || want, from: old || pre.commit }
        deferral(`refused-runtime: ${why}${owedNote}`, { range, key: `runtime:${want}:${report.exe}:${report.code}`, reasons: why + owedNote })
        return { exitCode: 1, outcome: 'refused-runtime' }
      }

      // The gates are passed: this forward deploy is now BUILDING and about to
      // restart. Say so on disk at once (the build takes minutes) so the banner stops
      // offering Restart now / Postpone, which can no longer take effect, and the
      // daemon refuses them (APPLYING). `finally` removes the file, or replaces it
      // with whatever this tick ends up deferring to.
      if (isForward) {
        writePendingWant({ reason: 'applying', target: fwdTarget, from: old })
        pendingWant = 'remove'
      }

      // A Postpone that lands while the tick is working is honoured by putting the
      // tree back and deferring, exactly like a daemon that turned busy. An accepted
      // restart request outranks it, as does --force. -> a result, or null.
      const holdForPostpone = (when) => {
        if (!isForward || opts.force || reqAccepted) return null
        const again = currentPostpone()
        if (again.none || again.stale) return null
        const back = putBack(old)
        if (back.rollbackRefusal) return refuseRollback(old, back.rollbackRefusal, { restore: true, target: fwdTarget })
        if (!back.ok) {
          event(`ROLLBACK-FAILED after a postpone arrived ${when}; restoring the checkout failed (${back.reason}). Rollback to ${short(old)} is owed.`, { range })
          return { exitCode: 1, outcome: 'rollback-failed' }
        }
        pendingWant = { reason: 'postponed', target: fwdTarget, from: old }
        deferral(`deferred after build: ${short(fwdTarget)} postponed until ${again.pp.until}`,
          { range, key: `postponed:${fwdTarget}:${again.pp.until}`, reasons: `postponed until ${again.pp.until}` })
        return { exitCode: 0, outcome: 'postponed' }
      }

      const runtime = probeReplacement(want, { beforeBuild: true })
      // A booted-out job cannot be restarted. Restore an owed rollback for a
      // down daemon, then leave the existing manual-restart outcome in charge.
      const bootedOut = !isForward && pre.kind === 'down' && runtime.code === 'service-unresolved'
      if (!runtime.ok && !bootedOut) return refuseRuntime(runtime)
      const stamp = bootedOut ? readStamp() : null
      const alreadyRestored = bootedOut && gitOut(['rev-parse', 'HEAD']) === want && stamp?.sha === want && stamp.lockHash === computeLockHash()
      const built = alreadyRestored ? { ok: true } : convergeTree(want, { allowReset: !isForward, forward: isForward, previous: old })
      if (built.rollbackRefusal) return refuseRollback(want, built.rollbackRefusal, { target: fwdTarget || state.failedTarget || head })
      if (built.refusedRuntime) return refuseRuntime(built.refusedRuntime, built.reason)
      if (!built.ok) {
        if (built.refused) {
          pendingWant = 'remove'
          event(`refused: ${built.reason}`, { range, key: `refused:${want}` })
          return { exitCode: 1, outcome: 'refused' }
        }
        if (!isForward) {
          event(`ROLLBACK-FAILED (${built.reason}). Rollback to ${short(want)} stays owed; the next tick retries.`, { range })
          return { exitCode: 1, outcome: 'rollback-failed' }
        }
        // A service manager may already have started this tree. Restore only
        // when the saved protocol floor permits it.
        if (old) state.rollbackTo = old
        markFailed(fwdTarget, 'rolled-back-build')
        if (!old) {
          recordResult(null, want, 'failed')
          event(`failed recovery: ${built.reason}; no earlier build may run`, { range })
          return { exitCode: 1, outcome: 'failed' }
        }
        const back = putBack(old)
        if (back.rollbackRefusal) return refuseRollback(old, back.rollbackRefusal, { restore: true, target: fwdTarget })
        if (back.ok) {
          recordResult(old, fwdTarget, 'rolled-back-build')
          event(`rolled-back (build failed: ${built.reason})`, { range })
          return { exitCode: 1, outcome: 'rolled-back-build' }
        }
        recordResult(old, fwdTarget, 'rollback-failed')
        event(`ROLLBACK-FAILED after a failed build (${built.reason}); restoring the checkout failed too (${back.reason}). Rollback to ${short(old)} is owed. node_modules may be replaced under the running daemon until the tree is converged back.`, { range })
        return { exitCode: 1, outcome: 'rollback-failed' }
      }

      // The build took time: a Postpone pressed while it ran was acknowledged.
      const heldAfterBuild = holdForPostpone('during the build')
      if (heldAfterBuild) return heldAfterBuild

      if (bootedOut) {
        event(`restored checkout to ${short(want)}; service is not loaded, no signal sent. Rollback stays owed until a manual restart.`, { range, key: `rollback-manual-restart:${want}` })
        return { exitCode: 1, outcome: 'rollback-manual-restart' }
      }
      const v = await restartAndVerify(want, pre.pid ?? null, {
        tolerateSignalFailure: !isForward || recovery,
        async beforeSignal() {
          // The build and runtime check took time: the daemon may be busy now.
          let prevPid = pre.pid ?? null
          // #8743: the verdict the signal goes out on, logged just before it.
          let verdict = 'idle checks skipped (--force)'
          // ALWAYS re-probe after the build. A daemon that was down when the tick
          // began may have been relaunched by launchd and be busy by now; only a
          // rollback or permitted recovery that is STILL down needs no idle verdict.
          if (!opts.force) {
            const again = await probe()
            const stillDown = (!isForward || recovery) && again.kind === 'down'
            const busyButForced = skipBusy && isForward && again.kind === 'busy'
            if (!stillDown && again.kind !== 'idle' && !busyButForced) {
              const why = `${again.kind === 'busy' ? 'busy' : 'cannot confirm idle'} (${again.reasons.join('; ')})`
              if (isForward) {
                const back = putBack(old)
                if (back.rollbackRefusal) return { result: refuseRollback(old, back.rollbackRefusal, { restore: true, target: fwdTarget }) }
                if (!back.ok) {
                  event(`ROLLBACK-FAILED after the daemon turned ${why}; restoring the checkout failed (${back.reason}). Rollback to ${short(old)} is owed.`, { range })
                  return { result: { exitCode: 1, outcome: 'rollback-failed' } }
                }
                pendingWant = { reason: again.kind === 'busy' ? 'busy' : 'unknown', target: fwdTarget, from: old }
                deferral(`deferred after build: ${why}`, { range, key: `busy-after-build:${want}`, reasons: why })
                return { result: { exitCode: 0, outcome: 'deferred-busy-after-build' } }
              }
              deferral(`rollback restart deferred: ${why}; the checkout is already at ${short(want)} and the rollback stays owed`, { range, key: `rollback-busy:${want}`, reasons: why })
              return { result: { exitCode: 0, outcome: 'deferred-busy' } }
            }
            prevPid = again.pid
            verdict = stillDown
              ? 'daemon down'
              : `${busyButForced ? `busy, restart confirmed by the owner (${again.reasons.join('; ')})` : 'idle'}; ${describeSessionActivity(again.activity)}`
          }

          // The idle probe above was asynchronous too: look at the postpone one last
          // time, immediately before committing to the signal.
          const heldBeforeSignal = holdForPostpone('during the final idle check')
          if (heldBeforeSignal) return { result: heldBeforeSignal }

          if (isForward && !opts.force) {
            const waiting = waitingReceipt(want, { anyTarget: true, track: recovery })
            if (waiting !== 'none') return { result: deferWaiting(want, waiting) }
          }

          // Owed before the signal so an interruption leaves the rollback owed.
          if (isForward) {
            state.attempt = { id: randomBytes(16).toString('hex'), target: want, previous: old, signal: 'not-sent', signalledAt: null, protocols: [...state.protocols] }
            if (old) setRollbackTo(old)
            else persist({ mandatory: true })
          }
          event(`restarting: ${verdict}`, { range })
          return { prevPid }
        },
      })
      if (v.beforeSignalResult) return v.beforeSignalResult

      if (v.refusedRuntime) {
        const restore = isForward ? old : pre.commit
        if (restore && restore !== want) {
          const back = isForward ? putBack(restore) : convergeTree(restore, { allowReset: true })
          if (back.rollbackRefusal) return refuseRollback(restore, back.rollbackRefusal, { restore: true, target: fwdTarget || want })
          if (!back.ok) {
            event(`ROLLBACK-FAILED after runtime refusal: ${runtimeRefusal(v.refusedRuntime)} Restoring the checkout failed: ${back.reason}. Rollback to ${short(isForward ? old : want)} stays owed.`, { range })
            return { exitCode: 1, outcome: 'rollback-failed' }
          }
        }
        return refuseRuntime(v.refusedRuntime)
      }

      if (v.ok) {
        settled({ clearFailure: isForward })
        if (isForward) {
          pendingWant = 'remove'
          if (v.tunnelUnverified) {
            recordResult(old, want, 'deployed-tunnel-unverified')
            event(`DEPLOYED-TUNNEL-UNVERIFIED: the new daemon is healthy locally but the tunnel never answered 200 (${v.tunnelUnverified}). Not rolled back: the daemon is serving and a rollback would not fix a tunnel. Check the tunnel.`, { range })
            return { exitCode: 1, outcome: 'deployed-tunnel-unverified' }
          }
          recordResult(old, want, 'ok')
          event(`ok${v.tunnelSkipped ? ` (tunnel not checked: ${v.tunnelSkipped})` : ''}`, { range })
          deferralOver = true
          return { exitCode: 0, outcome: 'deployed' }
        }
        recordResult(fwdTarget || pre.commit || head, want, 'rolled-back')
        event(`${initiator === 'forward' ? 'rolled-back' : 'rollback completed'} to ${short(want)}${v.tunnelUnverified ? `; the tunnel is unverified (${v.tunnelUnverified})` : v.tunnelSkipped ? ` (tunnel not checked: ${v.tunnelSkipped})` : ''}`, { range })
        if (initiator !== 'forward') deferralOver = true
        return { exitCode: initiator === 'forward' ? 1 : 0, outcome: initiator === 'forward' ? 'rolled-back-health' : 'rollback-completed' }
      }

      // ---- failure -------------------------------------------------------------
      if (!isForward) {
        event(`ROLLBACK-FAILED (${v.reason}). Rollback to ${short(want)} stays owed; the next tick retries. The daemon may be down; check launchd and ${p.log}.`, { range })
        return { exitCode: 1, outcome: 'rollback-failed' }
      }
      if ((v.signalled || recovery) && state.attempt) {
        const waiting = waitingReceipt(state.attempt.target)
        if (waiting !== 'none') return deferWaiting(state.attempt.target, waiting)
      }
      if (v.signalled || recovery) delete state.attempt
      if (!old) {
        markFailed(fwdTarget, 'failed')
        recordResult(null, want, 'failed')
        event(`failed recovery: ${v.reason}; no earlier build may run`, { range })
        return { exitCode: 1, outcome: 'failed' }
      }
      markFailed(fwdTarget, v.signalled ? 'rolled-back-health' : 'failed-restart')
      if (!v.signalled) {
        // A failed signal does not prove which tree the service manager started.
        const back = putBack(old)
        if (back.rollbackRefusal) return refuseRollback(old, back.rollbackRefusal, { restore: true, target: fwdTarget })
        if (back.ok) {
          recordResult(old, want, 'rolled-back-restart')
          event(`rolled-back (restart failed: ${v.reason})`, { range })
          return { exitCode: 1, outcome: 'failed-restart' }
        }
        event(`ROLLBACK-FAILED (restart failed: ${v.reason}; restoring the checkout failed: ${back.reason}). Rollback to ${short(old)} is owed.`, { range })
        return { exitCode: 1, outcome: 'rollback-failed' }
      }
      event(`health failed: ${v.reason}. Rolling back to ${short(old)}.`, { range })
      // The running code is known-bad, but a health failure does not make its
      // accepted work disposable: if it is reachable and still busy, wait for
      // idle, and if it never is, leave the rollback owed for a later tick.
      const left = await waitForIdleOrGiveUp()
      if (left.busy) {
        event(`ROLLBACK-OWED to ${short(old)}: the daemon is still not idle after ${opts.healthTimeoutS}s (${left.reasons.join('; ')}); the next idle tick completes it`, { range })
        return { exitCode: 1, outcome: 'rollback-owed' }
      }
      const rb = await converge({ desired: old, kind: 'rollback', old: null, pr: left.pr, initiator: 'forward', target: fwdTarget })
      return rb
    }

    async function waitForIdleOrGiveUp() {
      if (opts.force) return { busy: false, pr: await probe() }
      const t0 = d.now()
      const deadline = t0 + opts.healthTimeoutS * 1000
      let waited = false
      for (;;) {
        const now = await probe()
        // Only an IDLE answer, or nothing listening at all, lets the rollback
        // restart. busy and unknown (a timeout, a 500, ...) both wait.
        if (now.kind === 'idle' || now.kind === 'down') {
          if (waited) event(`rollback waited ${Math.round((d.now() - t0) / 1000)}s for the daemon to go idle`)
          return { busy: false, pr: now }
        }
        waited = true
        if (d.now() >= deadline) return { busy: true, reasons: now.reasons }
        await d.sleep(5000)
      }
    }
  } catch (e) {
    if (e instanceof StateWriteError) {
      d.log(`ABORTED: ${e.message}. This run stopped before its next change.`)
      return { exitCode: 1, outcome: 'state-write-failed' }
    }
    event(`failed: ${e?.message || e}`, { key: `error:${e?.message}` })
    return { exitCode: 1, outcome: 'failed' }
  } finally {
    if (held && !opts.dryRun) applyPending()
    if (held && deferralOver && (state.deferredSince || state.deferredLoggedAt)) {
      delete state.deferredSince
      delete state.deferredLoggedAt
      try { persist({ mandatory: false }) } catch { /* best effort */ }
    }
    if (lock?.ok) { try { await lock.release() } catch { /* process exit frees it */ } }
  }
}

export async function main(argv = process.argv.slice(2)) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (e) {
    console.error(`deploy-daemon: ${e.message}\n\n${USAGE}`)
    return 2
  }
  if (opts.help) { console.log(USAGE); return 0 }
  const { exitCode } = await deploy(opts)
  return exitCode
}

if (isEntryPoint(import.meta.url)) {
  main().then((code) => { process.exitCode = code }, (e) => {
    console.error(`deploy-daemon: ${e?.stack || e}`)
    process.exitCode = 1
  })
}
