import fs from 'fs'
import { performance } from 'perf_hooks'
import { dirname, basename, join } from 'path'
import { isWindows, writeFileRestricted, writeFileRestrictedAsync } from './platform.js'
import { createLogger } from './logger.js'
import { savedHasHistory } from './session-archive-limits.js'

const log = createLogger('session-state-persistence')

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

// Codes we treat as "destination is temporarily locked" on Windows.
// EPERM/EACCES: antivirus or another process holds a handle.
// EBUSY: destination is in use.
// EEXIST: destination already exists and rename won't atomically replace (NTFS).
const WINDOWS_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST'])

/**
 * Handles serialization/deserialization of session state to/from disk.
 * Extracted from SessionManager to separate persistence concerns.
 */
export class SessionStatePersistence {
  /**
   * @param {Object} options
   * @param {string} options.stateFilePath - Path to session state JSON file
   * @param {number} [options.stateTtlMs=86400000] - Max age of persisted state before discard (default: 24 hours)
   * @param {number} [options.persistDebounceMs=2000] - Debounce interval for state file writes
   * @param {number} [options.persistMaxWaitMs=10000] - Upper bound on how long a pending write may be postponed by a continuous stream of schedulePersist calls
   * @param {() => number} [options.now] - Monotonic millisecond clock for the max-wait window (default: performance.now). Must not be wall-clock time: setTimeout is monotonic, so a wall-clock rollback would otherwise stretch the window
   * @param {boolean} [options.isWindowsOverride] - Test-only: force Windows-specific branches regardless of host platform
   * @param {object} [options.asyncWriteOptions] - Test-only: seams forwarded to writeFileRestrictedAsync (`_fs`, `_rename`)
   */
  constructor({ stateFilePath, stateTtlMs, persistDebounceMs = 2000, persistMaxWaitMs = 10_000, now = () => performance.now(), isWindowsOverride, asyncWriteOptions } = {}) {
    this._stateFilePath = stateFilePath
    this._stateTtlMs = stateTtlMs ?? 24 * 60 * 60 * 1000
    this._persistDebounceMs = persistDebounceMs
    this._persistMaxWaitMs = persistMaxWaitMs
    this._now = now
    this._persistTimer = null
    /** @type {number|null} monotonic time at which the armed timer is due */
    this._persistDueAt = null
    /** @type {number|null} when the oldest unwritten schedulePersist call arrived (max-wait anchor) */
    this._persistPendingSince = null
    this._isWindows = isWindowsOverride ?? isWindows
    /** @type {string|null} the last write's unconfirmed-durability verdict (see serializeState) */
    this.lastDurabilityUnconfirmed = null
    this._asyncWriteOptions = asyncWriteOptions ?? {}
    /**
     * #9928 — bumped by every synchronous write. An async write snapshots it
     * when it starts and refuses to publish if it moved: a synchronous write
     * (session-list mutation, shutdown flush) holds newer state, and a stale
     * rename landing after it would silently roll it back.
     */
    this._writeGen = 0
    /** @type {Promise<void>|null} the one async write in flight, if any */
    this._inFlight = null
    /** @type {(() => unknown)|null} serializeFn queued while a write was in flight (coalesced: only the latest) */
    this._trailingFn = null
    /** @type {(() => unknown)|null} most recent debounced serializeFn, to re-arm after a failed sync write */
    this._lastPersistFn = null
  }

  /** Path of this process's async temp file. */
  _asyncTmpPath() {
    return `${this._stateFilePath}.tmp-${process.pid}-async`
  }

  /**
   * Best-effort removal of this process's async temp (shutdown, after the final
   * synchronous write). An in-flight write that loses its temp fails harmlessly:
   * its generation is already stale, so it would not have published anyway.
   */
  discardAsyncTemp() {
    try { fs.unlinkSync(this._asyncTmpPath()) } catch { /* absent or locked: best effort */ }
  }

  /**
   * Remove temp files left by writers that died mid-write (SIGKILL, OOM, power
   * loss). They are up to ~30 MB each and hold session data, and the pid in the
   * name is unique so nothing else ever reclaims them. Policy: delete
   * `<state>.tmp-<pid>` and `<state>.tmp-<pid>-async` only when `<pid>` is not
   * this process and not a live process (`kill(pid, 0)` fails with ESRCH). A live
   * pid (another daemon on the same file, or EPERM) is left alone. Age is not
   * used: a live writer can legitimately hold a temp for a long time.
   * @param {(pid: number) => boolean} [isAlive] test seam
   */
  sweepStaleTemps(isAlive = pidIsAlive) {
    const dir = dirname(this._stateFilePath)
    const base = basename(this._stateFilePath)
    let names
    try { names = fs.readdirSync(dir) } catch { return }
    for (const name of names) {
      if (!name.startsWith(base + '.tmp-')) continue
      const m = /^\.tmp-(\d+)(?:-async)?$/.exec(name.slice(base.length))
      if (!m) continue
      const pid = Number(m[1])
      if (pid === process.pid || isAlive(pid)) continue
      try { fs.unlinkSync(join(dir, name)); log.info(`Removed stale state temp ${name}`) } catch { /* best effort */ }
    }
  }

  /**
   * Serialize session state to disk.
   *
   * Write order (audited in #4908): rotate the current file to `.bak` FIRST,
   * then call `writeFileRestricted(mainPath, data)` which atomically writes
   * via its own internal `.tmp` + rename on POSIX (and direct `writeFileSync`
   * on Windows — see {@link writeFileRestricted}).
   *
   * Why rotate-then-write (not write-then-rotate)? Both orders are crash-safe,
   * but rotate-first lets us reuse the shared atomic-write helper rather than
   * hand-rolling a second `.tmp` + rename layer (the bespoke wrapper that
   * #4874 collapsed elsewhere — this file was deferred per the #4874 issue
   * body and audited separately in #4908):
   *   - If we crash AFTER rotate but BEFORE the write completes, `restoreState`
   *     falls back to `.bak` (see {@link restoreState} — when the main file is
   *     missing or unparseable it reads from `.bak`) which still holds the
   *     prior generation.
   *   - `writeFileRestricted` is atomic on POSIX (internal rename replaces the
   *     destination), so a partial write of the new generation cannot leave
   *     half-written bytes at `mainPath`.
   *   - On Windows, `writeFileRestricted` also writes to a temp file then
   *     `renameSync`s it into place (#4913) — the `renameSync` is the atomic
   *     step (it depends on the OS), and the temp write itself uses
   *     `writeFileSync` (no POSIX mode bits apply). Same temp+rename shape as
   *     POSIX since #4913; only the mode handling differs.
   *
   * `_rotateToBak`'s Windows retry-and-restore-`.bak` flow stays intact under
   * the new order: the snapshot-and-restore happens before the main write, so
   * a failed rotation leaves `.bak` holding whichever generation it held
   * before serialize ran. The Windows `unlinkSync(mainPath)` step (NTFS
   * EEXIST workaround) is no longer needed — after rotation, `mainPath`
   * either does not exist (rotate succeeded) or holds the same bytes as
   * `.bak` (rotate failed). `writeFileSync` on Windows overwrites either way.
   *
   * @param {object} state - The complete state object to write (version, timestamp, sessions, costs, etc.)
   * @param {{ durable?: boolean }} [opts] - `durable` fsyncs the temp file before the rename, for
   *   a caller about to drop its only other copy of the data (#8866)
   * @returns {object} The state that was written
   */
  serializeState(state, { durable = false } = {}) {
    // Reset first: a throw before the write must not leave a previous verdict.
    this.lastDurabilityUnconfirmed = null
    // Supersede any async write in flight (#9928): this write carries newer state.
    this._writeGen++
    try {
      return this._serializeStateSync(state, { durable })
    } catch (err) {
      // The generation bump above invalidated any good in-flight async write, and
      // this write failed too: re-arm a debounced persist so the data is retried.
      if (this._lastPersistFn) this.schedulePersist(this._lastPersistFn)
      throw err
    }
  }

  /** @private */
  _serializeStateSync(state, { durable }) {
    const startedAt = performance.now()
    const dir = dirname(this._stateFilePath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const bakPath = this._stateFilePath + '.bak'
    // Rotate the current file to .bak BEFORE writing the new generation so
    // one generation survives a crash mid-write. Best-effort — a missing
    // source file (first write) or rename failure must not block the new write.
    if (fs.existsSync(this._stateFilePath)) {
      this._rotateToBak(this._stateFilePath, bakPath)
    }
    // writeFileRestricted does an atomic temp+rename on both POSIX and Windows
    // (#4913); cleanup of the orphan temp on rename failure is handled inside.
    // #5309 (WP-0.3) — pass a per-pid tmpSuffix so two processes writing the
    // SAME state file (e.g. an accidental second `chroxy start` against
    // ~/.chroxy/session-state.json, or a test runner + the daemon) don't race
    // on a shared intermediate `.tmp` and clobber each other mid-write,
    // corrupting the file. PIDs are unique among live processes, so the temp
    // paths can't collide. Mirrors the models-cache precedent (models.js:488).
    // Trade-off vs. the bare `.tmp`: the shared `.tmp` was self-healing (the
    // next write O_TRUNC-reused it), whereas a per-pid temp orphaned by a
    // hard-kill mid-write (between writeFileSync and renameSync) is never
    // reused by a later process and no sweeper reclaims it. Accepted: such
    // mid-write hard-kills are rare and the sidecar is tiny (matches models.js).
    const json = JSON.stringify(state)
    const written = writeFileRestricted(this._stateFilePath, json, { tmpSuffix: `.tmp-${process.pid}`, durable })
    // A post-rename directory-fsync failure does NOT throw: the file is live but
    // its durability is unproven. Keep the verdict for callers that drop another
    // copy on the strength of this write (`SessionManager._flushPersistConfirmedDurable`).
    this.lastDurabilityUnconfirmed = written?.durabilityUnconfirmed ?? null
    log.info(`Serialized ${state.sessions?.length ?? 0} session(s) to ${this._stateFilePath} (${Buffer.byteLength(json)} bytes, ${Math.round(performance.now() - startedAt)}ms, sync)`)
    return state
  }

  /**
   * #9928 — asynchronous counterpart of {@link serializeState} for the hot,
   * debounced path. `JSON.stringify` still runs on the event loop (it cannot be
   * moved off it), but the file write, the dominant cost on a ~30 MB state, does
   * not. The JSON is produced synchronously BEFORE the first await, so the write
   * is a consistent snapshot of `state` however the caller mutates it afterwards.
   *
   * Same crash-safety contract as the sync path: the new generation is written to
   * its own temp file, and only then, in one synchronous tick, is the current
   * file rotated to `.bak` and the temp renamed over it. A crash at any point
   * leaves the old or the new complete file (or `.bak` between rotate and rename,
   * which `restoreState` falls back to). The temp name differs from the sync
   * path's so a concurrent synchronous write never shares a temp file with it.
   *
   * Non-durable by design: no fsync, and `lastDurabilityUnconfirmed` is neither
   * read nor set. Callers needing a durability verdict use the sync path.
   *
   * @param {object} state
   * @returns {Promise<{ written: boolean }>} `written: false` when a synchronous
   *   write superseded this one before it could publish.
   */
  async writeStateAsync(state) {
    const gen = this._writeGen
    const startedAt = performance.now()
    const json = JSON.stringify(state)
    const stringifyMs = performance.now() - startedAt
    const dir = dirname(this._stateFilePath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const bakPath = this._stateFilePath + '.bak'
    const result = await writeFileRestrictedAsync(this._stateFilePath, json, {
      tmpSuffix: this._asyncTmpPath().slice(this._stateFilePath.length),
      _isWindowsOverride: this._isWindows,
      ...this._asyncWriteOptions,
      beforeCommit: () => {
        if (gen !== this._writeGen) return false
        if (fs.existsSync(this._stateFilePath)) this._rotateToBak(this._stateFilePath, bakPath)
        return true
      },
    })
    const bytes = Buffer.byteLength(json)
    if (result.written) {
      log.info(`Serialized ${state.sessions?.length ?? 0} session(s) to ${this._stateFilePath} (${bytes} bytes, ${Math.round(stringifyMs)}ms blocking stringify, ${Math.round(performance.now() - startedAt)}ms total, async)`)
    } else {
      log.info(`Async state write superseded by a synchronous write; discarded (${bytes} bytes)`)
    }
    return { written: result.written }
  }

  /**
   * Resolves once no async write is in flight (including a coalesced trailing
   * one it spawns). Does not flush a pending debounce timer.
   * @returns {Promise<void>}
   */
  async whenIdle() {
    while (this._inFlight) await this._inFlight
  }

  /**
   * Rotate the current state file to `.bak`. On POSIX `rename` atomically
   * replaces the destination, but on Windows a pre-existing or locked `.bak`
   * (antivirus / open handle) causes EPERM/EACCES/EBUSY/EEXIST. When that
   * happens, remove the stale `.bak` and retry once before giving up — a
   * missing rotation is acceptable (the write still proceeds) but silently
   * skipping it leaves no prior-generation file to recover from.
   *
   * Subtlety: EPERM/EACCES/EBUSY are ambiguous — they can indicate either a
   * locked *destination* (which our unlink+retry fixes) or a locked *source*
   * (which our retry cannot fix). If we unlinked `.bak` on a source-locked
   * error and the retry then failed, we would have silently deleted the prior
   * generation for nothing. To stay crash-safe we snapshot the `.bak` bytes
   * before unlinking and restore them if the retry fails, so the caller is
   * never worse off than if rotation had simply been skipped.
   * @private
   */
  _rotateToBak(mainPath, bakPath) {
    try {
      fs.renameSync(mainPath, bakPath)
      return
    } catch (err) {
      if (!this._isWindows || !err || !WINDOWS_LOCK_CODES.has(err.code)) {
        log.warn(`Failed to rotate state file to .bak: ${err?.message || err}`)
        return
      }
      log.warn(`Rotation to .bak failed with ${err.code}; clearing stale .bak and retrying`)
    }
    // Snapshot the prior-generation .bak so we can restore it if the retry
    // still fails (e.g. when the source file was actually the locked one).
    let priorBak = null
    try {
      priorBak = fs.readFileSync(bakPath)
    } catch (readErr) {
      if (readErr && readErr.code !== 'ENOENT') {
        log.warn(`Failed to snapshot existing .bak before retry: ${readErr.message}`)
      }
    }
    try { fs.unlinkSync(bakPath) } catch (unlinkErr) {
      if (unlinkErr && unlinkErr.code !== 'ENOENT') {
        log.warn(`Failed to clear stale .bak: ${unlinkErr.message}`)
      }
    }
    try {
      fs.renameSync(mainPath, bakPath)
    } catch (retryErr) {
      // Still locked — give up on rotation; the primary write below will
      // still proceed so the user's state is not lost. Restore the prior
      // generation bytes (if any) so a recovery path remains available.
      log.warn(`Retry of .bak rotation failed: ${retryErr?.message || retryErr}`)
      if (priorBak !== null) {
        try {
          writeFileRestricted(bakPath, priorBak)
        } catch (restoreErr) {
          log.warn(`Failed to restore prior .bak after retry failure: ${restoreErr?.message || restoreErr}`)
        }
      }
    }
  }

  /**
   * Restore session state from disk.
   * @returns {object|null} The parsed state object, or null if unavailable/stale/invalid
   */
  restoreState() {
    this.sweepStaleTemps()
    const mainPath = this._stateFilePath
    const bakPath = this._stateFilePath + '.bak'
    // If the main file is missing or unreadable, fall back to the rotated
    // .bak copy (written by serializeState before every successful write).
    const sourcePath = fs.existsSync(mainPath) ? mainPath : (fs.existsSync(bakPath) ? bakPath : null)
    if (!sourcePath) return null

    let state
    try {
      state = JSON.parse(fs.readFileSync(sourcePath, 'utf-8'))
    } catch (err) {
      log.error(`Failed to parse session state at ${sourcePath}: ${err.message}`)
      // Only unlink the main file; preserve .bak as last-resort recovery
      if (sourcePath === mainPath) {
        try { fs.unlinkSync(mainPath) } catch {}
        // Try the backup before giving up
        if (fs.existsSync(bakPath)) {
          try {
            state = JSON.parse(fs.readFileSync(bakPath, 'utf-8'))
            log.info(`Recovered session state from ${bakPath}`)
          } catch (bakErr) {
            log.error(`Failed to parse backup state: ${bakErr.message}`)
            return null
          }
        } else {
          return null
        }
      } else {
        return null
      }
    }

    if (!Array.isArray(state.sessions) || state.sessions.length === 0) {
      log.info('No sessions to restore')
      return null
    }

    // Reject stale sessions PER ENTRY (older than TTL, default 24h). A single
    // whole-file `state.timestamp` check used to discard EVERY session + its
    // history the moment the file aged past the TTL — a user returning after a
    // weekend lost the entire list. Each entry already persists its own
    // `lastActivityAt` (#5309), so filter individually and fall back to the
    // file timestamp only for an entry that predates that field. (audit P2-12)
    const now = Date.now()
    const fresh = []
    const dropped = []
    // #7627 — the stale ENTRIES, not just their names. They are SET ASIDE, not
    // deleted: the log below says so, because "Dropped" described the old
    // behaviour and reading it as deletion is what made this defect invisible. A stale session is still
    // not restored (that is the policy this filter exists for), but this layer
    // cannot tell a session that would restore fine from one whose restore will
    // REFUSE and whose history the #2954 contract promises to preserve. Only
    // SessionManager knows that, so hand the entries over instead of deleting
    // them here and let it decide. Deleting them here made the failed-restore
    // TTL (30 days) unreachable for anything last active more than 24h ago.
    const stale = []
    for (const saved of state.sessions) {
      const activityAt = (typeof saved.lastActivityAt === 'number' && saved.lastActivityAt > 0)
        ? saved.lastActivityAt
        : state.timestamp
      // #8870 — a session with no history is restored at any age. Setting it
      // aside would end in the archive skipping it (nothing to read), so it
      // left the list with no record: the startup "Default" vanished after a
      // restart. It holds only its name, cwd, provider and settings, so it is
      // restored like a recent session and leaves the way any live one does.
      if (activityAt && now - activityAt > this._stateTtlMs && savedHasHistory(saved)) {
        dropped.push(saved.name || saved.id || '<unknown>')
        stale.push(saved)
      } else {
        fresh.push(saved)
      }
    }
    if (dropped.length > 0) {
      // Bound + escape the name list: session names are user-controlled
      // (renameSession), so a newline-bearing name could inject log lines and
      // a large drop could blow the line length. Cap to a small sample and
      // JSON-stringify each so control chars are escaped. (Copilot review)
      const MAX_NAMES = 10
      const sample = dropped.slice(0, MAX_NAMES).map((n) => JSON.stringify(String(n)))
      const more = dropped.length > MAX_NAMES ? `, …+${dropped.length - MAX_NAMES} more` : ''
      log.warn(`Set aside ${dropped.length} stale session(s), not restored (>${Math.round(this._stateTtlMs / 60000)}min since last activity): ${sample.join(', ')}${more}`)
    }
    // NOTE: there is deliberately no `fresh.length === 0` early return here.
    // #7627 made one unreachable — the guard above returns for an empty
    // `state.sessions`, and the loop partitions a non-empty one into
    // `fresh ∪ stale` — so it would have been dead code, and the all-stale case
    // is now a legitimate result carrying entries for SessionManager to
    // adjudicate. The warn above already reports it.
    state.sessions = fresh
    // #7627: carried separately so the normal restore path sees EXACTLY what it
    // saw before — `state.sessions` is still the fresh set and nothing downstream
    // has to learn about staleness to keep working.
    state.staleSessions = stale
    return state
  }

  /**
   * Schedule a debounced persist with a max-wait. Calls arriving within
   * persistDebounceMs of each other coalesce into one trailing write, but the
   * write is never postponed past persistMaxWaitMs after the FIRST unwritten
   * call (#8954). Without the max-wait a pure trailing debounce was reset by
   * every append, so a long continuously-streaming turn wrote nothing until it
   * ended.
   *
   * #5309 (WP-0.3) — durability boundary, by design: this debounce backs
   * high-frequency message-history appends only. Session-LIST mutations
   * (create/destroy/rename) use flushPersist() and are never debounced, and
   * every CLEAN exit path serializes immediately — SIGINT/SIGTERM (server-cli.js)
   * and the supervised IPC shutdown + crash handlers (server-cli-child.js, #5308)
   * all call serializeState() directly (followed by destroyAll(), which cancels
   * this timer and no-ops any stray fire). So the only way to lose message
   * history is an abrupt kill that runs NO handler at all — SIGKILL, OOM-kill,
   * or power loss. The real bound on that loss is persistMaxWaitMs (default 10s)
   * of history, NOT persistDebounceMs: during a continuous stream the debounce
   * alone never fires, and the max-wait is what forces a write. That window is
   * accepted as best-effort: shrinking it further trades constant write
   * amplification on every token for protection against a kill we can't flush
   * before anyway.
   *
   * Implemented with a single timer (delay = min(debounce, time left until the
   * max-wait deadline), clamped at 0), so clearing `_persistTimer` cancels
   * everything.
   * Elapsed time comes from a MONOTONIC clock (`now`), the same time base as
   * setTimeout, so a wall-clock rollback cannot stretch the window. A timer
   * that is already due is never cancelled and re-armed: a call that runs
   * before the overdue callback would otherwise keep pushing it back by Node's
   * minimum delay and starve the write.
   *
   * The max-wait bounds postponement BY SCHEDULING CALLS only. It is not an
   * absolute data-loss bound: the write still depends on the event loop running
   * the callback and on serializeFn succeeding.
   *
   * @param {() => void} serializeFn - Function to call when the debounce fires
   */
  schedulePersist(serializeFn) {
    this._lastPersistFn = serializeFn
    const now = this._now()
    if (this._persistTimer === null || this._persistPendingSince === null) {
      this._persistPendingSince = now
      this._persistDueAt = null
    }
    // Already due (or due at/after the deadline): leave it alone.
    if (this._persistTimer !== null && this._persistDueAt !== null && this._persistDueAt <= now) return
    const deadline = this._persistPendingSince + this._persistMaxWaitMs
    if (this._persistTimer !== null && now >= deadline) return
    clearTimeout(this._persistTimer)
    const delay = Math.max(0, Math.min(this._persistDebounceMs, deadline - now))
    this._persistDueAt = now + delay
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      this._persistPendingSince = null
      this._persistDueAt = null
      this._runPersist(serializeFn)
    }, delay)
  }

  /**
   * Run a debounced persist, allowing only ONE async write in flight (#9928).
   * `serializeFn` may return a promise (async write) or nothing (sync). If a
   * write is already in flight the call is queued as a single trailing write
   * (latest wins): it runs when the current one settles and rebuilds state at
   * that moment, so a change that arrived mid-write is never lost.
   * @private
   */
  _runPersist(serializeFn) {
    if (this._inFlight) {
      this._trailingFn = serializeFn
      return
    }
    let result
    try {
      result = serializeFn()
    } catch (err) {
      log.error(`Failed to persist session state: ${err?.stack || err}`)
      return
    }
    if (result && typeof result.then === 'function') {
      this._inFlight = Promise.resolve(result)
        .catch((err) => { log.error(`Failed to persist session state: ${err?.stack || err}`) })
        .finally(() => {
          this._inFlight = null
          const next = this._trailingFn
          this._trailingFn = null
          if (next) this._runPersist(next)
        })
    }
  }

  /**
   * #9802: write now through the same one-in-flight, coalescing path the debounce
   * uses, without waiting out the debounce. For a change that is rare and whose loss
   * on a crash matters (a follow-up entering or leaving the outgoing queue), never for
   * a per-delta event. A pending debounce is left alone: it adds one later write.
   * @param {() => (Promise<unknown>|void)} serializeFn
   */
  persistNow(serializeFn) {
    this._lastPersistFn = serializeFn
    this._runPersist(serializeFn)
  }

  /**
   * Cancel any pending debounced persist.
   */
  cancelPersist() {
    this._trailingFn = null
    clearTimeout(this._persistTimer)
    this._persistTimer = null
    this._persistPendingSince = null
    this._persistDueAt = null
  }

  /**
   * Persist immediately, bypassing (and cancelling) any pending debounce.
   * Used for session-list mutations that must survive an abrupt shutdown —
   * callers include createSession / destroySession / renameSession, where
   * losing the write would erase a user's session from the sidebar.
   *
   * #5701: returns whether the write succeeded so callers can surface the
   * failure instead of silently losing the mutation on disk-full / locked-file
   * / read-only-home conditions. (The write itself is still atomic — see
   * serializeState — so a failure leaves the prior good file intact; the risk
   * being signalled is the lost mutation, not corruption.)
   * @param {() => object|null|void} serializeFn - Returns null when the write is skipped.
   * @returns {boolean} false if the write was skipped or threw, true otherwise.
   */
  flushPersist(serializeFn) {
    this.cancelPersist()
    try {
      return serializeFn() !== null
    } catch (err) {
      log.error(`Failed to flush session state: ${err?.stack || err}`)
      return false
    }
  }

  /**
   * Clean up resources (cancel pending timer).
   */
  destroy() {
    this.cancelPersist()
  }
}
