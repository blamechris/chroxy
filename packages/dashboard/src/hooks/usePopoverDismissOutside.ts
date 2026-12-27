import { useEffect, type RefObject } from 'react'

/** Share the activity popover's outside-pointer dismissal with other popovers.
 * Focus moved elsewhere (e.g. by a dashboard shortcut) also dismisses. Listen
 * for mousedown as well as focusin: WebKit clicks need not focus their target,
 * and a focusout's relatedTarget can be null. Neither path restores focus.
 */
export function usePopoverDismissOutside(
  active: boolean,
  popoverRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  disclosureRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!active) return
    const dismissOutside = (event: Event) => {
      const popover = popoverRef.current
      if (!popover) return
      const target = event.target
      if (!(target instanceof Node)) return
      if (popover.contains(target)) return
      if (disclosureRef?.current?.contains(target)) return
      onDismiss()
    }
    document.addEventListener('mousedown', dismissOutside)
    document.addEventListener('focusin', dismissOutside)
    return () => {
      document.removeEventListener('mousedown', dismissOutside)
      document.removeEventListener('focusin', dismissOutside)
    }
  }, [active, popoverRef, disclosureRef, onDismiss])
}
