import { useState, useEffect, useCallback } from 'react'
import type { ControlRoomTab } from '../components/ControlRoomView'
import type { SplitDirection } from '../components/SplitPane'
import { persistSplitMode, loadPersistedSplitMode } from '../store/persistence'

export interface ControlRoomState {
  /** Whether the pinned Control Room tab exists in the SessionBar strip. */
  controlRoomOpen: boolean
  /** Whether the Control Room is the focused view. */
  controlRoomActive: boolean
  setControlRoomActive: (active: boolean) => void
  /** Redirect target and version for an already-visible Control Room. */
  controlRoomRedirect: { tab: ControlRoomTab; nonce: number } | null
  /** One-shot initial tab seed for a fresh Control Room mount. */
  controlRoomInitialTab: ControlRoomTab | undefined
  /** Legacy slide-out settings modal open flag (?settings=1 deep-link). */
  settingsOpen: boolean
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>
  /** Keyboard-shortcut cheat-sheet open flag. */
  shortcutHelpOpen: boolean
  setShortcutHelpOpen: React.Dispatch<React.SetStateAction<boolean>>
  /** Split-view direction (persisted), or null when not split. */
  splitMode: SplitDirection | null
  setSplitMode: React.Dispatch<React.SetStateAction<SplitDirection | null>>
  openControlRoom: () => void
  openControlRoomAt: (tab: ControlRoomTab) => void
  openSettings: () => void
  closeControlRoom: () => void
}

/**
 * Owns the Control Room top-level tab (#5204), the converged Settings redirect
 * (#5544), the legacy settings modal + shortcut-help flags, and the split-view
 * mode (#5560). Split-view lives here because `openControlRoom` clears it.
 */
export function useControlRoomState(): ControlRoomState {
  const [settingsOpen, setSettingsOpen] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get('settings') === '1'
  })
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
  const [splitMode, setSplitMode] = useState<SplitDirection | null>(() => loadPersistedSplitMode())
  // #5204 — Control Room top-level tab. `controlRoomOpen` is whether the
  // pinned tab exists in the SessionBar strip; `controlRoomActive` is whether
  // it's the focused view. Both are local (not persisted) — opening the CR is
  // cheap (the host/repo snapshot lives in the store, so closing/reopening
  // doesn't wipe it) and it should not survive a reload. Switching to a
  // session deactivates it; switching back re-activates without re-fetching.
  const [controlRoomOpen, setControlRoomOpen] = useState(false)
  const [controlRoomActive, setControlRoomActive] = useState(false)
  const openControlRoom = useCallback(() => {
    setControlRoomOpen(true)
    setControlRoomActive(true)
    setSplitMode(null)
    persistSplitMode(null)
  }, [])
  // A visible view follows the redirect nonce. A view being mounted uses
  // initialTab so it can render the requested tab immediately.
  const [controlRoomRedirect, setControlRoomRedirect] = useState<{ tab: ControlRoomTab; nonce: number } | null>(null)
  const [controlRoomInitialTab, setControlRoomInitialTab] = useState<ControlRoomTab | undefined>(undefined)
  const openControlRoomAt = useCallback((tab: ControlRoomTab) => {
    if (controlRoomActive) {
      setControlRoomRedirect(current => ({ tab, nonce: (current?.nonce ?? 0) + 1 }))
    } else {
      setControlRoomInitialTab(tab)
    }
    openControlRoom()
  }, [controlRoomActive, openControlRoom])
  const openSettings = useCallback(() => {
    setSettingsOpen(false)
    openControlRoomAt('settings')
  }, [openControlRoomAt])
  // #5544 — clear the one-shot initial-tab seed after the Control Room has
  // mounted with it. ControlRoomView only reads `initialTab` in its mount
  // initializer, so clearing it now is invisible to the live view but ensures
  // a later reopen (e.g. sidebar "Control Room") starts on the persisted tab.
  useEffect(() => {
    if (controlRoomActive && controlRoomInitialTab !== undefined) {
      setControlRoomInitialTab(undefined)
    }
  }, [controlRoomActive, controlRoomInitialTab])
  const closeControlRoom = useCallback(() => {
    // Closing is non-destructive: the tab disappears and we fall back to the
    // prior session (activeSessionId is untouched). The store-held snapshot
    // survives, so reopening re-renders from cache.
    setControlRoomOpen(false)
    setControlRoomActive(false)
  }, [])

  return {
    controlRoomOpen,
    controlRoomActive,
    setControlRoomActive,
    controlRoomRedirect,
    controlRoomInitialTab,
    settingsOpen,
    setSettingsOpen,
    shortcutHelpOpen,
    setShortcutHelpOpen,
    splitMode,
    setSplitMode,
    openControlRoom,
    openControlRoomAt,
    openSettings,
    closeControlRoom,
  }
}
