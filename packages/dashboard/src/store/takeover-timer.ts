/**
 * #9649 — the safety timer behind the transcript viewer's "Take over" request.
 *
 * Kept in its own module because three places must be able to disarm it (the
 * store action that arms it, `message-handler.ts` when an outcome arrives, and
 * every full-reset of the transcript viewer slice), and `message-handler.ts`
 * and `connection.ts` cannot import each other.
 */

/** How long a takeover may go unanswered before the viewer stops waiting. */
export const TAKEOVER_TIMEOUT_MS = 30_000

let timer: ReturnType<typeof setTimeout> | undefined

/** Arm the timer, replacing any earlier one. */
export function armTakeoverTimer(onTimeout: () => void): void {
  clearTakeoverTimer()
  timer = setTimeout(() => {
    timer = undefined
    onTimeout()
  }, TAKEOVER_TIMEOUT_MS)
}

export function clearTakeoverTimer(): void {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
}
