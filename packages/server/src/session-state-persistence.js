import fs from 'fs'
import { performance } from 'perf_hooks'
import { dirname, basename, join } from 'path'
import { isWindows, stampWindowsAcl } from './platform.js'
import { createStateFileWriter, rotateStateToBak } from './state-file-writer.js'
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
  constructor({ stateFilePath, stateTtlMs, persistDebounceMs = 2000, persistMaxWaitMs = 10_000, now = () => performance.now(), isWindowsOverride, asyncWriteOptions, writer, stateWriter, ackTimeoutMs = 30_000, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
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
    this._writer = writer ?? stateWriter ?? createStateFileWriter({ stateFilePath, onWindows: this._isWindows, stampAcl: stampWindowsAcl, log, asyncWriteOptions, rotate: (main, bak) => this._rotateToBak(main, bak) })
    this._ackTimeoutMs = ackTimeoutMs
    this._setTimeout = setTimeoutFn
    this._clearTimeout = clearTimeoutFn
    this._writeSeq = 0
    this._acceptedSeq = 0
    this._inFlight = null
    this._flights = new Set()
    this._pending = null
    this._finalRequest = null
    this._trailingFn = null
    this._persistInFlight = null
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

  /** Return the snapshot immediately; done answers only after publication. */
  serializeState(state, { durable = false, rebuild, final = false, seq, async = false } = {}) {
    this.lastDurabilityUnconfirmed = null
    const requestSeq = seq ?? ++this._writeSeq
    this._writeSeq = Math.max(this._writeSeq, requestSeq)
    const { waiter, done } = this._createWaiter(requestSeq)
    Object.defineProperty(state, 'done', { value: done, configurable: true, enumerable: false })
    if (requestSeq <= this._acceptedSeq || this._finalRequest) {
      this._answerWaiter(waiter, { seq: requestSeq, result: 'superseded', durabilityUnconfirmed: null })
      return state
    }
    this._acceptedSeq = requestSeq
    // Pending requests retain one rebuild function, not every caller's snapshot.
    const request = { seq: requestSeq, durable, rebuild: rebuild ?? (() => state), final, async, waiters: [waiter] }
    if (final) {
      request.bytes = JSON.stringify(state)
      request.sessionCount = state.sessions?.length ?? 0
      request.rebuild = null
      this._finalRequest = request
      this.cancelPersist({ cancelQueued: false })
    }
    if (this._inFlight && !(this._writer.synchronous && !async)) {
      if (this._pending) {
        request.durable ||= this._pending.durable
        request.waiters.unshift(...this._pending.waiters)
      }
      this._pending = request
      return state
    }
    if (this._pending) {
      request.durable ||= this._pending.durable
      request.waiters.unshift(...this._pending.waiters)
      this._pending = null
    }
    this._startRequest(request, true, state)
    return state
  }

  _createWaiter(seq) {
    let resolve
    const done = new Promise((answer) => { resolve = answer })
    const waiter = { resolve, deadline: this._now() + this._ackTimeoutMs, timer: null, settled: false }
    // The deadline closure must not retain serializeState's snapshot.
    waiter.timer = this._setTimeout(() => this._answerWaiter(waiter, { seq, result: 'unconfirmed', durabilityUnconfirmed: 'Acknowledgement deadline expired' }), this._ackTimeoutMs)
    waiter.timer?.unref?.()
    return { waiter, done }
  }

  _answerWaiter(waiter, ack) {
    if (waiter.settled) return
    waiter.settled = true
    this._clearTimeout(waiter.timer)
    if (ack.result !== 'unconfirmed' && this._now() >= waiter.deadline) {
      ack = { seq: ack.seq, result: 'unconfirmed', durabilityUnconfirmed: 'Acknowledgement deadline expired' }
    }
    waiter.resolve(ack)
  }

  _startRequest(request, rethrow = false, initialState = null) {
    const startedAt = performance.now()
    let sessionCount = request.sessionCount ?? 0
    let settleFlight
    const flight = new Promise((resolve) => { settleFlight = resolve })
    this._inFlight = flight
    this._flights.add(flight)
    const finish = (ack) => {
      ack = { seq: request.seq, durabilityUnconfirmed: null, ...ack }
      if (ack.result === 'published') {
        this.lastDurabilityUnconfirmed = ack.durabilityUnconfirmed
        log.info(`Serialized ${sessionCount} session(s) to ${this._stateFilePath} (${Buffer.byteLength(request.bytes)} bytes, ${Math.round(performance.now() - startedAt)}ms, ${request.async ? 'async' : 'sync'})`)
      }
      if (ack.result === 'failed') {
        log.error(`Failed to persist session state: ${ack.error?.stack || ack.error}`)
        if (this._lastPersistFn && !this._finalRequest) this.schedulePersist(this._lastPersistFn)
      }
      for (const waiter of request.waiters) this._answerWaiter(waiter, ack)
      this._flights.delete(flight)
      settleFlight()
      if (this._inFlight !== flight) return
      this._inFlight = this._flights.values().next().value ?? null
      if (this._inFlight) return
      const pending = this._pending
      this._pending = null
      if (pending) this._startRequest(pending)
      else {
        const next = this._trailingFn
        this._trailingFn = null
        if (next && !this._finalRequest) this._runPersist(next)
      }
    }
    try {
      if (request.bytes === undefined) {
        const state = initialState ?? request.rebuild()
        initialState = null
        if (state == null) {
          finish({ result: 'cancelled' })
          return
        }
        sessionCount = state.sessions?.length ?? 0
        request.bytes = JSON.stringify(state)
      }
      request.rebuild = null
      const result = this._writer({ seq: request.seq, durable: request.durable, bytes: request.bytes, async: request.async })
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).then(finish, (error) => finish({ result: 'failed', error }))
      } else finish(result)
    } catch (error) {
      finish({ result: 'failed', error })
      if (rethrow) throw error
    }
  }

  writeStateAsync(state, opts = {}) {
    const done = this.serializeState(state, { ...opts, async: true }).done
    state = null
    return done.then((ack) => {
      if (ack.result === 'failed') throw ack.error
      return { ...ack, written: ack.result === 'published' }
    })
  }

  async whenIdle() {
    while (this._flights.size || this._persistInFlight) await Promise.all([...this._flights, this._persistInFlight])
  }

  _rotateToBak(mainPath, bakPath) {
    return rotateStateToBak(mainPath, bakPath, { onWindows: this._isWindows, stampAcl: stampWindowsAcl, log })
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
    if (this._finalRequest) return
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
    if (this._finalRequest) return
    if (this._inFlight || this._persistInFlight) {
      this._trailingFn = serializeFn
      return
    }
    let result
    try { result = serializeFn() } catch (err) {
      log.error(`Failed to persist session state: ${err?.stack || err}`)
      return
    }
    if (result && typeof result.then === 'function') {
      this._persistInFlight = Promise.resolve(result)
        .catch((err) => { log.error(`Failed to persist session state: ${err?.stack || err}`) })
        .finally(() => {
          this._persistInFlight = null
          const next = this._trailingFn
          this._trailingFn = null
          if (next && !this._finalRequest) this._runPersist(next)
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
  cancelPersist({ cancelQueued = true } = {}) {
    this._trailingFn = null
    if (cancelQueued && this._pending && !this._pending.final) {
      for (const waiter of this._pending.waiters) this._answerWaiter(waiter, { seq: this._pending.seq, result: 'cancelled', durabilityUnconfirmed: null })
      this._pending = null
    }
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
    this.cancelPersist({ cancelQueued: false })
    try {
      return serializeFn() !== null
    } catch (err) {
      log.error(`Failed to flush session state: ${err?.stack || err}`)
      return false
    }
  }

  async flushPersistAsync(serializeFn, { durable = false } = {}) {
    this.cancelPersist({ cancelQueued: false })
    try {
      let snapshot = serializeFn()
      serializeFn = null
      if (snapshot == null) return false
      const done = snapshot.done ?? snapshot
      snapshot = null
      const ack = await done
      const confirmed = ack?.result === 'published' && (!durable || !ack.durabilityUnconfirmed)
      if (!confirmed) log.warn(`Session state write was not confirmed (${ack?.error?.message || ack?.durabilityUnconfirmed || ack?.result || 'no acknowledgement'})`)
      return confirmed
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
