/**
 * usePendingPermissionCounts (#9485) — the per-session pending-permission counts
 * behind the header "N pending" badge, the session-tab marker, the jump-to-next
 * control and the dock badge, kept CURRENT as prompts expire.
 *
 * The counts come from `isLivePermissionPrompt(m, now)`, and `now` is read when
 * the selector runs. Nothing else re-runs it when a prompt's `expiresAt` simply
 * passes: while connected the server's outcome frame changes the store at about
 * that moment, but while disconnected no frame arrives, so the count kept
 * including a prompt whose card had already retired itself.
 *
 * Fix: arm ONE timeout for the earliest future expiry among live prompts and
 * bump a tick when it fires, which re-renders and re-runs the selector. Nothing
 * is armed when no live prompt can still expire, so an idle dashboard runs no
 * timer. Display only: the decision logic is untouched.
 *
 * StrictMode: effects mount, clean up and mount again, so the timeout is armed,
 * cleared and re-armed. Cleanup always clears it, so exactly one is live.
 */
import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { earliestPendingPermissionExpiry } from '@chroxy/store-core'
import { useConnectionStore } from '../store/connection'
import { derivePendingPermissionCounts, withDecisionCounts } from '../utils/pendingPermissions'

// setTimeout's delay is a signed 32-bit int; a larger one fires immediately.
export const MAX_TIMEOUT_MS = 2 ** 31 - 1

export function usePendingPermissionCounts(): Record<string, number> {
  const [tick, setTick] = useState(0)
  const counts = useConnectionStore(
    useShallow((s) => withDecisionCounts(derivePendingPermissionCounts(s.sessionStates, Date.now()), s.activity)),
  )
  const earliestExpiry = useConnectionStore((s) => earliestPendingPermissionExpiry(s.sessionStates, Date.now()))

  // `tick` is a dependency so the timer re-arms after it fires: if it fired a
  // hair early the prompt is still live and `earliestExpiry` is unchanged, which
  // alone would leave nothing armed.
  useEffect(() => {
    if (earliestExpiry === null) return
    const delay = Math.min(Math.max(earliestExpiry - Date.now(), 0), MAX_TIMEOUT_MS)
    const id = setTimeout(() => setTick((n) => n + 1), delay)
    return () => clearTimeout(id)
  }, [earliestExpiry, tick])

  return counts
}
