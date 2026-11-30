import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { collapsedHeaderControls, isCollapsibleHeaderKind, sameKinds } from '../utils/header-collapse'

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
 * removed. Returns a set whose identity changes only when its members do.
 */
export function useCollapsedHeaderControls(centerRef: RefObject<HTMLElement | null>): ReadonlySet<string> {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(NONE)
  // The latest set, so `measure` can compare without re-subscribing observers.
  const latest = useRef<ReadonlySet<string>>(NONE)

  useLayoutEffect(() => {
    const center = centerRef.current
    if (!center) return
    const controls = () => Array.from(center.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && isCollapsibleHeaderKind(el.dataset.kind),
    )
    const measure = () => {
      const kids = controls()
      const gap = parseFloat(getComputedStyle(center).columnGap) || 0
      const kinds = collapsedHeaderControls(
        kids.map(el => ({ kind: el.dataset.kind as string, width: el.getBoundingClientRect().width })),
        gap,
        center.getBoundingClientRect().width,
      )
      const next = new Set(kinds)
      if (sameKinds(latest.current, next)) return
      latest.current = next
      setCollapsed(next)
    }

    measure()
    // No layout engine (an old WebView, a test DOM): the controls simply stay inline.
    if (typeof ResizeObserver === 'undefined') return

    const resize = new ResizeObserver(measure)
    const observe = () => {
      resize.disconnect()
      resize.observe(center)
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

  return collapsed
}
