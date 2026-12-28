/**
 * #10116: the one retry routine for a daemon wake that a continued session could not take
 * because its archived transcript could not be claimed (`seed-pending`: another input's
 * claim is open, or the claim could not be recorded durably), or that it could not take yet
 * while it was settling (`busy`, an admission still pending). Both the CI watcher's parked
 * wakes and the mailbox's owed nudges use it.
 *
 * A bounded backoff: attempts after 15 s, 30 s and 60 s, then every 5 minutes, and it gives
 * up 30 minutes after it started (the owner logs that and records it where it records its
 * other outcomes). An attempt reports `done` (delivered, or dropped for a reason that
 * retrying cannot fix), `signal` (waiting on something the owner hears about: another
 * input's seed claim, a driver's release) or `wait` (the session refused or has not
 * answered yet: only the next tick tries again).
 *
 * `poke()` makes an attempt now, when the owner hears that signal
 * (`continuation_seed_settled`, `turn_driven_released`). It does nothing unless the last
 * attempt was waiting on one (a new retry is): a send this routine made and the session
 * refused returns its own seed claim, and that settle must not retry it again at once, or
 * a busy session would be retried in a loop.
 *
 * Timers are unref'd: a pending retry never keeps the daemon alive, and `cancel()` clears
 * it on delivery, session destroy, a newer head, or shutdown.
 */
import { createLogger } from './logger.js'

const log = createLogger('seed-wake-retry')

export const SEED_WAKE_RETRY_DELAYS_MS = Object.freeze([15_000, 30_000, 60_000])
export const SEED_WAKE_RETRY_EVERY_MS = 5 * 60_000
export const SEED_WAKE_RETRY_GIVE_UP_MS = 30 * 60_000

/**
 * @param {object} opts
 * @param {() => 'done'|'signal'|'wait'} opts.attempt - one delivery attempt; a throw reads as `wait`.
 * @param {() => void} [opts.onGiveUp] - called once when the time is up and it is not done.
 * @param {string} [opts.label] - for the log line of a throwing attempt.
 * @returns {{ start: () => void, poke: () => void, cancel: () => void, readonly finished: boolean }}
 */
export function createSeedWakeRetry({ attempt, onGiveUp, label = 'wake' }) {
  const startedAt = Date.now()
  let timer = null
  let tries = 0
  let finished = false
  let running = false
  let pokable = true

  const clear = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const finish = () => {
    finished = true
    clear()
  }
  const arm = () => {
    if (finished || timer) return
    const elapsed = Date.now() - startedAt
    if (elapsed >= SEED_WAKE_RETRY_GIVE_UP_MS) {
      finish()
      try { onGiveUp?.() } catch (err) { log.warn(`${label}: give-up handler threw: ${err?.message || err}`) }
      return
    }
    const step = tries < SEED_WAKE_RETRY_DELAYS_MS.length ? SEED_WAKE_RETRY_DELAYS_MS[tries] : SEED_WAKE_RETRY_EVERY_MS
    // The last attempt lands on the give-up time, not after it.
    timer = setTimeout(run, Math.min(step, SEED_WAKE_RETRY_GIVE_UP_MS - elapsed))
    timer?.unref?.()
  }
  function run() {
    timer = null
    if (finished || running) return
    tries++
    running = true
    let result
    try {
      result = attempt()
    } catch (err) {
      log.warn(`${label}: retry attempt threw: ${err?.message || err}`)
      result = 'wait'
    } finally {
      running = false
    }
    if (result === 'done') return finish()
    pokable = result === 'signal'
    arm()
  }

  return {
    start: arm,
    poke() {
      if (finished || running || !pokable) return
      clear()
      run()
    },
    cancel: finish,
    get finished() { return finished },
  }
}
