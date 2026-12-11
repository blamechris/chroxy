/**
 * useDeclaredStatusClock (#8706) — one shared wall clock for every visible
 * declared-status indicator (sidebar dots, tab dots, header strip).
 *
 * A single module-level interval runs while at least one component is
 * subscribed and is cleared when the last one unmounts, so N dots cost one
 * timer and one re-render pass per tick, not N timers. Ages are shown in
 * minutes, so a 15 s tick is ample. Display only.
 */
import { useSyncExternalStore } from 'react'

export const DECLARED_STATUS_TICK_MS = 15_000

let now = Date.now()
let timer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (timer === null) {
    now = Date.now()
    timer = setInterval(() => {
      now = Date.now()
      for (const l of Array.from(listeners)) l()
    }, DECLARED_STATUS_TICK_MS)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

const getSnapshot = () => now

/** Current epoch ms, refreshed every DECLARED_STATUS_TICK_MS while mounted. */
export function useDeclaredStatusClock(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Test seam: number of live subscribers. */
export function declaredStatusClockSubscriberCount(): number {
  return listeners.size
}
