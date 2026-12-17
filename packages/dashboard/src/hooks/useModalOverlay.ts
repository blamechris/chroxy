/**
 * Single source for "this element is a modal overlay" (#9168).
 *
 * The `data-modal-overlay` attribute is what Escape / focus-trap code uses to
 * find the topmost overlay, and what the toast stack uses to know it must draw
 * beneath one and pause its timers. Both come from here: an overlay element
 * spreads `overlayProps`, which carries the attribute AND a ref callback that
 * registers the element for exactly as long as it is mounted. An overlay
 * therefore cannot carry the attribute without registering.
 *
 * The registry is a Set of elements, so React StrictMode's attach/detach/attach
 * ref cycle and double-mount cannot leak or underflow a count.
 */
import { useCallback, useRef, useSyncExternalStore, type MutableRefObject } from 'react'

const overlays = new Set<Element>()
const listeners = new Set<() => void>()
// useSyncExternalStore needs a snapshot that only changes when the value does.
let snapshot = false

function emit(): void {
  const next = overlays.size > 0
  if (next === snapshot) return
  snapshot = next
  for (const l of [...listeners]) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** True while at least one modal overlay element is mounted. */
export function useAnyModalOverlayOpen(): boolean {
  return useSyncExternalStore(subscribe, () => snapshot, () => false)
}

/** Number of registered overlay elements (test/diagnostic use). */
export function getModalOverlayCount(): number {
  return overlays.size
}

export interface ModalOverlayHandle<T extends HTMLElement> {
  /** The overlay element, for topmost-overlay comparisons. */
  overlayRef: MutableRefObject<T | null>
  /** Spread onto the overlay element. */
  overlayProps: { ref: (node: T | null) => void; 'data-modal-overlay': true }
}

export function useModalOverlay<T extends HTMLElement = HTMLDivElement>(): ModalOverlayHandle<T> {
  const overlayRef = useRef<T | null>(null)
  const ref = useCallback((node: T | null) => {
    const prev = overlayRef.current
    if (prev && prev !== node) overlays.delete(prev)
    overlayRef.current = node
    if (node) overlays.add(node)
    emit()
  }, [])
  return { overlayRef, overlayProps: { ref, 'data-modal-overlay': true } }
}

/** Focusable descendants of a modal: the focus trap and focus restore share it. */
export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), details > summary, [tabindex]:not([tabindex="-1"])'

// Tab order is DOM order. A browser's querySelectorAll already returns it; jsdom's
// selector engine can group matches by the selector list's alternatives instead, so
// the order is made explicit rather than assumed.
function byDocumentOrder(a: Element, b: Element): number {
  if (a === b) return 0
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
}

/**
 * The controls Tab can reach inside `container`, in DOM order, computed when
 * called (a control may have appeared, vanished or been disabled since the
 * dialog opened). Starts from FOCUSABLE_SELECTOR and drops what a person
 * cannot reach: disabled controls, hidden inputs, anything not rendered
 * (`display: none` on it or an ancestor, `visibility: hidden`, the `hidden`
 * attribute), a radio that is not its group's one stop, anything inside an `inert` subtree or a closed `<details>` (but
 * not that details' own summary), and any other negative tabindex.
 */
export function getTabbables(container: HTMLElement): HTMLElement[] {
  const reachable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).sort(byDocumentOrder).filter((el) => {
    if (el.matches(':disabled') || el.hidden) return false
    if (el instanceof HTMLInputElement && el.type === 'hidden') return false
    const tabindex = el.getAttribute('tabindex')
    if (tabindex !== null && Number(tabindex) < 0) return false
    const visibility = getComputedStyle(el).visibility
    if (visibility === 'hidden' || visibility === 'collapse') return false
    for (let node: HTMLElement | null = el; node && node !== container.parentElement; node = node.parentElement) {
      if (node.hidden || node.hasAttribute('inert') || getComputedStyle(node).display === 'none') return false
      if (node instanceof HTMLDetailsElement && !node.open && !(el.tagName === 'SUMMARY' && el.parentElement === node)) return false
    }
    return true
  })
  // A radio group (same form, same name) is one Tab stop: the checked radio, or the first
  // when none is checked. Not modelled: a browser's Shift+Tab into a group with nothing
  // checked lands on its last radio, here it lands on the first.
  const groupKey = (el: HTMLInputElement) => el.form
  const stopFor = new Map<HTMLFormElement | null, Map<string, HTMLInputElement>>()
  for (const el of reachable) {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name) continue
    let names = stopFor.get(groupKey(el))
    if (!names) stopFor.set(groupKey(el), names = new Map())
    const seen = names.get(el.name)
    if (!seen || (el.checked && !seen.checked)) names.set(el.name, el)
  }
  return reachable.filter(el => !(el instanceof HTMLInputElement && el.type === 'radio' && el.name) || stopFor.get(groupKey(el))?.get(el.name) === el)
}

const consumedEscapes = new WeakSet<Event>()

/**
 * Mark an Escape keydown as already handled by an overlay (#9206). React
 * flushes a discrete event's state update (unmounting that overlay) before the
 * event reaches `document`, where the overlays below it re-check "am I
 * topmost?" and would wrongly answer yes. The document-level Escape handlers
 * therefore skip an event for which this was called.
 */
export function consumeEscape(e: Event): void {
  consumedEscapes.add(e)
}

export function isEscapeConsumed(e: Event): boolean {
  return consumedEscapes.has(e)
}

/** The topmost (last in DOM order) registered overlay element, if any. */
export function getTopmostOverlay(): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>('[data-modal-overlay]')
  return all.length > 0 ? (all[all.length - 1] ?? null) : null
}

/**
 * Put focus back after an overlay stacked on a modal closes (#9206).
 *
 * Rule: act only when focus is lost (on body, or gone with the removed
 * overlay); never steal focus an action already placed somewhere else (e.g. a
 * newly opened modal's field). `saved` is restored when it is still connected
 * and inside the topmost remaining overlay (so the trap still holds it);
 * otherwise the topmost overlay's first focusable, else its container. With no
 * overlay left there is nothing to restore into and focus is left alone.
 */
export function restoreFocusToTopmostOverlay(saved: HTMLElement | null): void {
  const active = document.activeElement
  if (active && active !== document.body) return
  const top = getTopmostOverlay()
  if (!top) return
  if (saved && saved.isConnected && top.contains(saved) && typeof saved.focus === 'function') {
    saved.focus()
    return
  }
  const first = top.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
  if (first) {
    first.focus()
    return
  }
  const container = top.querySelector<HTMLElement>('[role="dialog"]') ?? top
  if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')
  container.focus()
}
