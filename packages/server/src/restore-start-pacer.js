/**
 * Paces provider start() calls for sessions restored at boot.
 *
 * With no default session cap, a state file can hold dozens of sessions, and
 * starting them all at once would launch dozens of provider processes together.
 * The sessions are all registered immediately (the roster is complete, each shows
 * `starting`); only the provider start() is paced, `limit` in flight at a time,
 * in saved order. A start counts as in flight until its promise settles or its
 * deadline passes, so a start() that never settles cannot hold a slot forever.
 * A start() that returns synchronously never occupies a slot.
 */

/** How many boot-restored provider starts may be in flight at once. */
export const RESTORE_START_CONCURRENCY = 4

export class RestoreStartPacer {
  /** @param {number} [limit] */
  constructor(limit = RESTORE_START_CONCURRENCY) {
    this._limit = limit
    this._inflight = 0
    this._queue = []
  }

  get inflight() { return this._inflight }
  get queued() { return this._queue.length }

  /**
   * Start `session` now if a slot is free, otherwise when one frees up.
   * Immediate path: returns start()'s own result and propagates a sync throw,
   * exactly as an unpaced call. Queued path: returns a promise (with a `begun`
   * promise that resolves when start() has actually been called) that settles
   * with start()'s outcome. `isLive` is checked at start time; a session that
   * was destroyed while waiting is never started.
   *
   * @param {{ start: () => any }} session
   * @param {{ deadlineMs?: number|null, isLive?: () => boolean }} [opts]
   */
  run(session, { deadlineMs = null, isLive = () => true } = {}) {
    if (this._inflight < this._limit && this._queue.length === 0) {
      return this._begin(session, deadlineMs)
    }
    let resolveBegun
    const begun = new Promise((r) => { resolveBegun = r })
    const result = new Promise((resolve, reject) => {
      this._queue.push({ session, deadlineMs, isLive, resolve, reject, resolveBegun })
    })
    result.begun = begun
    return result
  }

  /**
   * Start a queued session ahead of its turn (a user is waiting on it),
   * bypassing the bound. A no-op, returning false, if it is not queued.
   * @param {object} session
   * @returns {boolean}
   */
  promote(session) {
    const idx = this._queue.findIndex((item) => item.session === session)
    if (idx === -1) return false
    const [item] = this._queue.splice(idx, 1)
    this._startQueued(item)
    return true
  }

  _begin(session, deadlineMs) {
    const result = session.start()
    if (result && typeof result.then === 'function') {
      this._inflight++
      let released = false
      let timer = null
      const release = () => {
        if (released) return
        released = true
        if (timer) clearTimeout(timer)
        this._inflight--
        this._drain()
      }
      if (typeof deadlineMs === 'number' && deadlineMs > 0) {
        timer = setTimeout(release, deadlineMs)
        timer.unref?.()
      }
      result.then(release, release)
    }
    return result
  }

  _startQueued(item) {
    if (!item.isLive()) {
      item.resolveBegun()
      item.resolve(undefined)
      return
    }
    item.resolveBegun()
    try {
      item.resolve(this._begin(item.session, item.deadlineMs))
    } catch (err) {
      item.reject(err)
    }
  }

  _drain() {
    while (this._inflight < this._limit && this._queue.length > 0) {
      this._startQueued(this._queue.shift())
    }
  }
}
