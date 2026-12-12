/**
 * permission-mode-cycle — which permission modes the header's permission select
 * lets a person pick, and which one the keyboard cycle moves to next (#6761).
 *
 * `isPermissionModeDisabled` is the ONE decision about whether an option is
 * selectable. `ChatSettingsDropdown` renders `disabled` from it and the
 * keyboard cycle skips what it rejects, so the two can never offer different
 * sets: a mode the provider cannot honour (`supported: false`) and an Auto the
 * server has gated off (`allowAutoPermissionMode` unset) are neither selectable
 * in the select nor reachable by the key.
 */
import type { PermissionMode } from '@chroxy/store-core'

/** True when the select shows this option disabled (the person cannot pick it). */
export function isPermissionModeDisabled(
  mode: Pick<PermissionMode, 'id' | 'supported'>,
  autoPermissionModeAllowed: boolean | undefined,
): boolean {
  if (mode.supported === false) return true
  // Only an otherwise-supported Auto is "gated"; the adapter reason wins above.
  return mode.id === 'auto' && autoPermissionModeAllowed === false
}

/**
 * The mode the cycle should move to, or null when it should do nothing.
 *
 * Walks the roster in the order the select lists it, starting just AFTER the
 * current mode and wrapping, and returns the first mode the select would let a
 * person pick. A current mode that is itself unselectable (Plan kept on screen
 * on a provider with no plan mode) or absent from the roster still has a
 * position (or, if absent, the start of the list), so the first selectable mode
 * after it is chosen. The current mode is never returned: when it is the only
 * selectable mode there is nothing to move to.
 */
export function nextPermissionMode(
  roster: ReadonlyArray<Pick<PermissionMode, 'id' | 'supported'>>,
  currentMode: string | null | undefined,
  autoPermissionModeAllowed: boolean | undefined,
): string | null {
  const n = roster.length
  if (n === 0) return null
  const currentIdx = roster.findIndex(m => m.id === currentMode)
  // Not in the roster: start before the first entry so index 0 is tried first.
  const start = currentIdx < 0 ? -1 : currentIdx
  for (let step = 1; step <= n; step++) {
    const candidate = roster[(((start + step) % n) + n) % n]!
    if (candidate.id === currentMode) continue
    if (!isPermissionModeDisabled(candidate, autoPermissionModeAllowed)) return candidate.id
  }
  return null
}

export interface CyclePermissionModeArgs {
  /** The roster the header select renders, in list order. */
  roster: ReadonlyArray<Pick<PermissionMode, 'id' | 'label' | 'supported'>>
  autoPermissionModeAllowed: boolean | undefined
  /** False when the select is not usable right now: nothing is sent. */
  enabled: boolean | undefined
  /** Read at call time (the live mode, not a render-time snapshot). */
  getCurrentMode: () => string | null | undefined
  /** The select's own change handler: its confirmation and rollback apply. */
  setPermissionMode: (mode: string) => void
  /** Status line for a change that took effect. */
  announce?: (message: string) => void
}

/**
 * Advance the session one step through the select's modes. Shared by the
 * keyboard shortcut and the desktop menu item so the two cannot drift.
 *
 * The change goes through `setPermissionMode`, the function the select's
 * onChange calls, so a confirmation for Auto, the optimistic update and its
 * rollback behave identically. The status line is announced only when the live
 * mode is the target afterwards: a declined confirmation or a failed send
 * leaves the mode alone and says nothing.
 */
export function cyclePermissionMode(args: CyclePermissionModeArgs): void {
  if (!args.enabled) return
  const target = nextPermissionMode(args.roster, args.getCurrentMode(), args.autoPermissionModeAllowed)
  if (target === null) return
  args.setPermissionMode(target)
  if (args.getCurrentMode() === target) {
    const label = args.roster.find(m => m.id === target)?.label ?? target
    args.announce?.(`Permission mode: ${label}`)
  }
}
