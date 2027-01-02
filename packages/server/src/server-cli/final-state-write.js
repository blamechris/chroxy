// Reserve time for socket and process cleanup inside the existing 5s kill window.
export const FINAL_STATE_WRITE_TIMEOUT_MS = 3500
export const CRASH_STATE_WRITE_TIMEOUT_MS = 2000

export async function awaitFinalStateWrite(sessionManager, {
  timeoutMs = FINAL_STATE_WRITE_TIMEOUT_MS,
  log,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let timer
  try {
    const write = sessionManager?.destroyAll()
    const result = await Promise.race([
      Promise.resolve(write),
      new Promise(resolve => { timer = setTimer(() => resolve(false), timeoutMs) }),
    ])
    const confirmed = result === undefined || result === true
      || (result?.result === 'published' && !result.durabilityUnconfirmed)
    if (!confirmed) log?.error?.('Final session state write was not confirmed before shutdown')
    return confirmed
  } catch (err) {
    log?.error?.(`Final session state write failed: ${String(err?.stack || err)}`)
    return false
  } finally {
    if (timer !== undefined) clearTimer(timer)
  }
}
