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
