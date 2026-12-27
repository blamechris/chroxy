/**
 * #9924 — a small deterministic clock for pacing tests.
 *
 * Replaces the global `setTimeout` / `setImmediate` (and their clear functions)
 * and `Date.now` with a virtual queue that runs only when the test advances it,
 * in (due time, scheduling order) order. node:test's MockTimers was tried first
 * and re-ran a `setTimeout` callback that had scheduled a `setImmediate` during
 * `tick()` (the drain poll then kept firing after its loop had finished), so
 * these tests own their scheduler outright. Nothing here touches real time, so
 * a loaded machine cannot change an outcome.
 *
 * Usage: `const clock = installVirtualClock()` in `beforeEach`,
 * `clock.uninstall()` in `afterEach`; `clock.advance(ms)` runs everything due
 * up to now + ms (immediates scheduled meanwhile included), `clock.flush()` runs
 * what is due now.
 */
export function installVirtualClock({ now = 1_700_000_000_000 } = {}) {
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setImmediate: globalThis.setImmediate,
    clearImmediate: globalThis.clearImmediate,
    dateNow: Date.now,
  }
  let current = now
  let seq = 0
  const queue = []
  const handle = (entry) => ({
    _entry: entry,
    unref() { return this },
    ref() { return this },
    hasRef() { return false },
  })
  const schedule = (fn, delay, args) => {
    const entry = { at: current + Math.max(0, Number(delay) || 0), seq: seq++, fn, args, cancelled: false }
    queue.push(entry)
    return handle(entry)
  }
  const cancel = (h) => { if (h && h._entry) h._entry.cancelled = true }
  globalThis.setTimeout = (fn, delay, ...args) => schedule(fn, delay, args)
  globalThis.setImmediate = (fn, ...args) => schedule(fn, 0, args)
  globalThis.clearTimeout = cancel
  globalThis.clearImmediate = cancel
  Date.now = () => current

  const runDue = (until) => {
    let ran = 0
    for (;;) {
      let next = null
      for (const e of queue) {
        if (e.cancelled || e.at > until) continue
        if (!next || e.at < next.at || (e.at === next.at && e.seq < next.seq)) next = e
      }
      if (!next) break
      queue.splice(queue.indexOf(next), 1)
      if (next.at > current) current = next.at
      next.fn(...next.args)
      ran++
      if (ran > 1_000_000) throw new Error('virtual clock: runaway scheduling (over 1,000,000 callbacks in one advance)')
    }
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].cancelled) queue.splice(i, 1)
  }

  return {
    now: () => current,
    pending: () => queue.filter((e) => !e.cancelled).length,
    /** The due time of the next scheduled callback, or Infinity. */
    nextDue: () => queue.reduce((at, e) => (e.cancelled ? at : Math.min(at, e.at)), Infinity),
    flush() { runDue(current) },
    advance(ms) {
      const target = current + ms
      runDue(target)
      current = target
    },
    uninstall() {
      globalThis.setTimeout = saved.setTimeout
      globalThis.clearTimeout = saved.clearTimeout
      globalThis.setImmediate = saved.setImmediate
      globalThis.clearImmediate = saved.clearImmediate
      Date.now = saved.dateNow
    },
  }
}
