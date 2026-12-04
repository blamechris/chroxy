/**
 * useExpiryTick (#9485, #9489) — re-render a component at a known future moment
 * with no store change. Shared by every display that reads the clock at render
 * (or inside a memo) and so goes stale when a permission prompt's `expiresAt`
 * passes while the dashboard is disconnected and no outcome frame arrives.
 *
 * Arms ONE timeout for `earliestExpiry` (epoch ms, or null for "nothing can
 * still expire", which arms nothing) and bumps the returned tick when it fires.
 * Read the tick (or use it as a memo dependency) so the consumer re-evaluates
 * its liveness predicate at that moment. Display only.
 *
 * StrictMode: effects mount, clean up and mount again, so the timeout is armed,
 * cleared and re-armed. Cleanup always clears it, so exactly one is live.
 */
import { useEffect, useState } from 'react'

// setTimeout's delay is a signed 32-bit int; a larger one fires immediately.
export const MAX_TIMEOUT_MS = 2 ** 31 - 1

export function useExpiryTick(earliestExpiry: number | null): number {
  const [tick, setTick] = useState(0)

  // `tick` is a dependency so the timer re-arms after it fires: if it fired a
  // hair early (or was clamped) the prompt is still live and `earliestExpiry`
  // is unchanged, which alone would leave nothing armed.
  useEffect(() => {
    if (earliestExpiry === null) return
    const delay = Math.min(Math.max(earliestExpiry - Date.now(), 0), MAX_TIMEOUT_MS)
    const id = setTimeout(() => setTick((n) => n + 1), delay)
    return () => clearTimeout(id)
  }, [earliestExpiry, tick])

  return tick
}
