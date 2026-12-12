/**
 * IDE follow-mode state (#7314): whether the navigator tracks the file the
 * agent is touching, and whether that is currently paused.
 *
 * `enabled` is the person's choice and is remembered per device. `paused` is
 * set when they navigate by hand while following; it lasts until they resume
 * (or turn Follow off), and a page load starts unpaused.
 */
import { create } from 'zustand'
import { loadPersistedIdeFollow, persistIdeFollow } from './persistence'

export interface FollowModeState {
  enabled: boolean
  paused: boolean
  /** Turn Follow on or off. Either way clears a pause. */
  setEnabled: (enabled: boolean) => void
  /** Manual navigation while following. A no-op when off or already paused. */
  pause: () => void
  /** Press the toggle while paused: follow again from the next tool call. */
  resume: () => void
}

export const useFollowModeStore = create<FollowModeState>((set, get) => ({
  enabled: loadPersistedIdeFollow(),
  paused: false,
  setEnabled: (enabled) => {
    persistIdeFollow(enabled)
    set({ enabled, paused: false })
  },
  pause: () => {
    const { enabled, paused } = get()
    if (enabled && !paused) set({ paused: true })
  },
  resume: () => {
    if (get().paused) set({ paused: false })
  },
}))
