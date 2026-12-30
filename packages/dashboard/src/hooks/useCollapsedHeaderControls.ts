import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { decideHeaderCaptions, isCollapsibleHeaderKind, sameKinds } from '../utils/header-collapse'

const NONE: ReadonlySet<string> = new Set()

/**
 * #8629 — the `data-kind`s of the controls in `.header-center` that do not fit
 * its column, to be offered from the overflow menu instead.
 *
 * Every control stays mounted in the row (a collapsed one is hidden with
 * `visibility`, which keeps its box), so each control's NATURAL width is always
 * readable and the decision depends only on the column's width and those
 * natural widths. Collapsing therefore never changes the measurement that
 * caused it: there is no collapse/expand cycle to damp at a boundary, and no
 * hysteresis is needed. (The previous design had nothing to oscillate with
 * either — `overflow: hidden` just cut the last control.)
 *
 * Re-measures when the column or any control resizes (a window resize, a longer
 * model label, a font that finished loading) and when controls are added or
 * removed. Returns sets whose identity changes only when their members do.
 *
 * #9076: the permission and thinking selects carry a caption. A control with a
 * caption has a CAPTIONED and a BARE natural width, and both are read from boxes
 * that do not depend on whether the caption is currently shown, so a decision
 * never changes the measurement that caused it (the same invariant as above):
 *   - bare width = the width of its `.header-select-fit-cell` (the select plus
 *     its roster sizers), which is in the flow in every state;
 *   - captioned width = bare + the root's column-gap + the caption's own width.
 *     A shed caption is taken out of the flow but stays `visibility: hidden`
 *     (components.css, `[data-caption-shed]`), so its box keeps its intrinsic
 *     max-content width and is still readable.
 * A control without a caption uses its root's width for both. The decision is
 * `decideHeaderCaptions`: which controls leave the row, and which captions give
 * way first so that no control leaves earlier than it would without captions.
 */
export interface CollapsedHeaderState {
  /** `data-kind`s offered from the overflow menu. */
  collapsed: ReadonlySet<string>
  /** `data-kind`s of inline controls whose caption is not shown. */
  shedCaptions: ReadonlySet<string>
  /** Position of the settings overflow, immediately after the last inline control. */
  overflowOffset: number
}

export function useCollapsedHeaderControls(centerRef: RefObject<HTMLElement | null>): CollapsedHeaderState {
  const [state, setState] = useState<CollapsedHeaderState>({ collapsed: NONE, shedCaptions: NONE, overflowOffset: 0 })
  // The latest state, so `measure` can compare without re-subscribing observers.
  const latest = useRef<CollapsedHeaderState>(state)

  useLayoutEffect(() => {
    const center = centerRef.current
    if (!center) return
    // Always mounted at its natural width, even when no controls are collapsed.
    // Measuring a conditional trigger would make the decision depend on itself.
    const overflow = center.parentElement?.querySelector<HTMLElement>('[data-header-settings-overflow]')
    const controls = () => Array.from(center.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && isCollapsibleHeaderKind(el.dataset.kind),
    )
    const widths = (el: HTMLElement) => {
      const rootWidth = el.getBoundingClientRect().width
      const children = Array.from(el.children)
      const caption = children.find(c => c.classList.contains('header-control-caption'))
      const cell = children.find(c => c.classList.contains('header-select-fit-cell'))
      if (!caption || !cell) return { width: rootWidth, bareWidth: rootWidth }
      const bareWidth = cell.getBoundingClientRect().width
      const rootGap = parseFloat(getComputedStyle(el).columnGap) || 0
      return { width: bareWidth + rootGap + caption.getBoundingClientRect().width, bareWidth }
    }
    const measure = () => {
      const kids = controls()
      const gap = parseFloat(getComputedStyle(center).columnGap) || 0
      const measured = kids.map(el => ({ kind: el.dataset.kind as string, ...widths(el) }))
      const available = center.getBoundingClientRect().width
      let decision = decideHeaderCaptions(measured, gap, available)
      // Reserve room only when an overflow is needed. Try the whole row first so
      // the affordance never causes a control to collapse when everything fits.
      if (decision.collapsed.length > 0 && overflow) {
        decision = decideHeaderCaptions(measured, gap, Math.max(0, available - overflow.getBoundingClientRect().width - gap))
      }
      const next = { collapsed: new Set(decision.collapsed), shedCaptions: new Set(decision.shedCaptions), overflowOffset: 0 }
      const inline = measured.filter(c => !next.collapsed.has(c.kind))
      next.overflowOffset = inline.reduce((used, c) => used + (next.shedCaptions.has(c.kind) ? c.bareWidth : c.width) + gap, 0)
      const same = sameKinds(latest.current.collapsed, next.collapsed) && sameKinds(latest.current.shedCaptions, next.shedCaptions)
        && latest.current.overflowOffset === next.overflowOffset
      if (same) return
      // Keep the identity of a set whose members did not change.
      const merged = {
        collapsed: sameKinds(latest.current.collapsed, next.collapsed) ? latest.current.collapsed : next.collapsed,
        shedCaptions: sameKinds(latest.current.shedCaptions, next.shedCaptions) ? latest.current.shedCaptions : next.shedCaptions,
        overflowOffset: next.overflowOffset,
      }
      latest.current = merged
      setState(merged)
    }

    measure()
    // No layout engine (an old WebView, a test DOM): the controls simply stay inline.
    if (typeof ResizeObserver === 'undefined') return

    const resize = new ResizeObserver(measure)
    const observe = () => {
      resize.disconnect()
      resize.observe(center)
      if (overflow) resize.observe(overflow)
      for (const el of controls()) resize.observe(el)
    }
    observe()
    const mutations = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => { observe(); measure() })
    mutations?.observe(center, { childList: true })
    return () => {
      resize.disconnect()
      mutations?.disconnect()
    }
  }, [centerRef])

  return state
}
