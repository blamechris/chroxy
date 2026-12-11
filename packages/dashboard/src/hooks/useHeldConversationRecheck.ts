/**
 * #9649 — keep the conversation list fresh while the read-only viewer shows a
 * conversation another app holds, so the viewer notices when the holder lets go
 * (the Take over control enables, the banner turns into "No longer open
 * elsewhere.").
 *
 * While `active`, `refresh` runs on window focus, when the document becomes
 * visible again, and every 15 s while it is visible. Inactive, or after unmount,
 * nothing is registered: listeners and the interval are removed on every exit
 * (and a StrictMode double-mount registers exactly one set).
 */
import { useEffect, useRef } from 'react'

export const HELD_CONVERSATION_RECHECK_MS = 15_000

export function useHeldConversationRecheck(active: boolean, refresh: () => void): void {
  // The latest refresh without re-arming the interval when its identity changes.
  const refreshRef = useRef(refresh)
  useEffect(() => { refreshRef.current = refresh })

  useEffect(() => {
    if (!active) return undefined
    const run = () => refreshRef.current()
    const onFocus = () => run()
    const onVisibility = () => { if (document.visibilityState === 'visible') run() }
    const onTick = () => { if (document.visibilityState === 'visible') run() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    const interval = setInterval(onTick, HELD_CONVERSATION_RECHECK_MS)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(interval)
    }
  }, [active])
}
