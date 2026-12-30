/**
 * HeaderOverflowMenu (#4974) — collapses the tertiary header icons
 * (Skills, Copy Transcript, Settings) behind a single "..." trigger so
 * the prominent `+ New Session` button (#4943) and the model selector
 * dropdown no longer collide at narrow desktop widths.
 *
 * Before #4974 the right zone laid out as:
 *   [+ New Session] [Skills] [Copy?] [Settings] [StatusBar]
 * which under ~1400px overlapped the model-selector chevron in the
 * center zone. After this PR:
 *   [+ New Session] [⋯] [StatusBar]
 *
 * The popover reuses the same dismiss pattern as SessionContextMenu —
 * outside click (capturing mousedown so we close before any underlying
 * row handler fires), Escape, window blur — and is positioned with CSS
 * relative to the trigger button rather than a runtime measurement so
 * SSR / first-paint stays simple.
 *
 * Caller provides the visible items via the `items[]` prop. Items with
 * a falsy `onClick` are filtered out (capability gate — e.g. "Copy
 * transcript" only shows up in chat view with at least one message).
 * This keeps the trigger from being a no-op three-dots when nothing
 * collapses into it.
 *
 * #4980 — full WAI-ARIA Authoring Practices menu keyboard pattern:
 *   - Initial focus moves into the first item when the menu opens
 *   - ArrowDown / ArrowUp move focus between items (wrap-around)
 *   - Home / End jump to first / last item
 *   - Enter / Space activate the focused item
 *   - Escape dismisses + returns focus to the trigger
 *   - Roving tabindex: only the currently-focused item is tabIndex={0}
 *   - Focus returns to the trigger after outside-click dismissal and
 *     after item activation
 *   - aria-controls on the trigger pointing at the menu id
 *
 * Mirrors the SessionContextMenu (#4248) pattern verbatim — both menus
 * now satisfy the same WAI-ARIA acceptance set.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { isEscapeConsumed } from '../hooks/useModalOverlay'

function isVisible(element: HTMLElement) {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node)
    if (node.hidden || node.inert || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
  }
  return element.isConnected
}

function availableControls(root: HTMLElement | null) {
  return Array.from(root?.querySelectorAll<HTMLElement>('select:not([disabled]), button:not([disabled])') ?? [])
    .filter(element => !element.matches(':disabled') && isVisible(element))
}

export interface HeaderOverflowItem {
  /** Stable id used as React key and `data-testid` suffix. */
  id: string
  /** Visible label inside the dropdown row. */
  label: string
  /** Optional glyph rendered alongside the label (decorative). */
  icon?: string
  /** Action — when falsy, the item is skipped entirely. */
  onClick?: () => void
  /** Optional title attribute (tooltip) for the row. */
  title?: string
}

export interface HeaderOverflowMenuProps {
  items: HeaderOverflowItem[]
  /**
   * #8629 — header controls that did not fit their column and are offered here
   * instead, as the real controls (selects, buttons), not as actions. Rendered
   * in a labelled group under the menu items; the menu items keep the whole
   * WAI-ARIA menu keyboard pattern, and the controls are reached with Tab like
   * any form control. `close` dismisses the menu (focus returns to the trigger).
   * Return `null` when there is nothing to offer: the menu then renders as it
   * always did.
   */
  controls?: (api: { close: () => void }) => ReactNode
  /** Accessible name of the controls group. */
  controlsLabel?: string
  /** True when `controls` has something to show; keeps the trigger alive with no menu items. */
  hasControls?: boolean
  /** Optional override for the trigger's aria-label / title. */
  triggerLabel?: string
  /** Separate settings and general-action instances in the same header. */
  testIdPrefix?: string
  /** Settings open beside their group; general actions align to the right edge. */
  align?: 'start' | 'end'
  /** Re-fit an open settings popover when the visible controls move its anchor. */
  anchorOffset?: number
  /** Inline counterparts share each setting's `data-kind`; used when the dialog empties during reflow. */
  inlineControlsRef?: RefObject<HTMLElement | null>
}

export function HeaderOverflowMenu({
  items,
  controls,
  controlsLabel = 'More header controls',
  hasControls = false,
  triggerLabel = 'More actions',
  testIdPrefix = 'header-overflow',
  align = 'end',
  anchorOffset = 0,
  inlineControlsRef,
}: HeaderOverflowMenuProps) {
  const [open, setOpen] = useState(false)
  // #4980 — roving tabindex requires tracking the currently-focused index.
  // Reset to 0 when the menu opens so re-opens always land on the first item.
  const [focusedIndex, setFocusedIndex] = useState(0)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLUListElement>(null)
  // #8629: the popover holds the menu AND the sibling controls group; "inside"
  // for dismissal and focus restore means inside the popover, not just the list.
  const popoverRef = useRef<HTMLDivElement>(null)
  const focusedControlRef = useRef<{ element: HTMLElement; kind?: string } | null>(null)
  const reflowFocusTargetRef = useRef<HTMLElement | null>(null)
  // #8629: the room under the trigger. The trigger's own height varies (the header's
  // right group wraps onto a second row on a narrow window), so the bound is measured
  // from where the trigger actually is rather than assumed from a header height.
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined)
  const [left, setLeft] = useState(0)
  useLayoutEffect(() => {
    if (!open) return
    const fit = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      // 6px below the trigger (the popover's `top`) and 8px of air at the bottom edge.
      // No floor (#9420): a floor taller than the room put the bottom of the menu
      // past the window edge, and the menu scrolls inside whatever height it gets.
      // With the trigger within 14px of the window's bottom this is `max-height: 0`: a menu
      // with no room at all, and nothing better is possible there.
      setMaxHeight(Math.max(0, Math.floor(window.innerHeight - trigger.getBoundingClientRect().bottom - 6 - 8)))
      if (align === 'start' && popoverRef.current) {
        const triggerLeft = trigger.getBoundingClientRect().left
        const width = popoverRef.current.getBoundingClientRect().width
        setLeft(Math.max(8, Math.min(triggerLeft, window.innerWidth - width - 8)) - triggerLeft)
      }
    }
    fit()
    window.addEventListener('resize', fit)
    // #9420: the trigger also moves with no window resize while the menu is open, e.g.
    // the header's right group wraps when the CI chip's text changes. The header row
    // changes size when that happens, so observe it. No ResizeObserver (a test DOM, an
    // old WebView): the window `resize` above is all there is.
    let rowObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      const row = triggerRef.current?.closest('.header-main, header')
      if (row) {
        rowObserver = new ResizeObserver(fit)
        rowObserver.observe(row)
      }
    }
    return () => {
      window.removeEventListener('resize', fit)
      rowObserver?.disconnect()
    }
  }, [open, align, anchorOffset])
  // #4980 — item refs for imperative focus; mirrors SessionContextMenu.
  // Using a ref array instead of querySelector keeps the API independent
  // of the data-testid contract and avoids DOM lookups on every focus shift.
  const itemRefs = useRef<(HTMLLIElement | null)[]>([])
  // #4980 — stable id for aria-controls wire-up between trigger and menu.
  // useId is React 18+ SSR-safe; matches the rest of the codebase pattern.
  const menuId = useId()
  const visibleItems = items.filter((i) => typeof i.onClick === 'function')
  useEffect(() => {
    if (visibleItems.length === 0 && !hasControls) setOpen(false)
  }, [visibleItems.length, hasControls])

  useEffect(() => {
    if (!open) return
    // Capturing-phase mousedown so an outside click dismisses the menu
    // BEFORE any underlying button handler fires. Matches the dismiss
    // pattern used by SessionContextMenu.
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (popoverRef.current && popoverRef.current.contains(target)) return
      if (triggerRef.current && triggerRef.current.contains(target)) return
      // #4980 — focus restoration is handled centrally by the cleanup
      // effect below; just flip `open` and let all dismiss paths
      // converge through the same restore branch.
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isEscapeConsumed(e)) {
        e.stopPropagation()
        setOpen(false)
      }
    }
    const onBlur = () => setOpen(false)
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [open])

  // #4980 — on open, reset focus to the first item AND imperatively
  // focus it. setFocusedIndex(0) covers the case where the menu was
  // last closed on a non-first item. The imperative focus() is
  // necessary because tabIndex={0} only governs Tab traversal, not
  // programmatic focus on mount.
  useEffect(() => {
    if (!open) return
    setFocusedIndex(0)
    const first = itemRefs.current[0]
    if (first) first.focus()
  }, [open])

  // #4980 (review feedback PR #4996) — single focus-restore cleanup that
  // runs whenever `open` transitions true → false so every dismiss path
  // (Escape, outside-click, window blur, item activation) converges
  // reliably. Without this, the window.blur path silently skipped focus
  // restore, and the per-branch `triggerRef.current?.focus()` calls
  // during mousedown could race the browser's own focus-on-click. This
  // mirrors SessionContextMenu's unmount focus-restore pattern (#4248).
  //
  // We snapshot whatever was focused at the moment the menu opens,
  // falling back to the trigger button (which is always how the menu
  // was opened from a user gesture, even if the click didn't move
  // browser focus). The `isConnected` guard handles the case where the
  // snapshot was removed from the DOM during the menu lifetime — e.g.
  // the parent re-rendered and unmounted the trigger.
  useEffect(() => {
    if (!open) return
    const active = document.activeElement as HTMLElement | null
    // If focus is on <body> or a still-mounted menu item from a prior
    // interaction, fall back to the trigger — that's the conventional
    // anchor a keyboard user expects to land back on.
    const previouslyFocused =
      active && active !== document.body && !popoverRef.current?.contains(active)
        ? active
        : triggerRef.current
    return () => {
      // The layout effect may already have returned focus to an inline setting
      // before this auto-close cleanup runs. Keep that deliberate destination.
      const reflowTarget = reflowFocusTargetRef.current
      reflowFocusTargetRef.current = null
      if (reflowTarget === document.activeElement) return
      // An outside control may have taken focus since opening (including when
      // Safari never focused the trigger). Auto-close must leave it there.
      const active = document.activeElement
      if (active !== document.body && active !== triggerRef.current && !popoverRef.current?.contains(active)) return
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [open])

  // #4980 — when focusedIndex changes (via arrow keys / Home / End),
  // imperatively move focus to the matching item. Same pattern as
  // SessionContextMenu.
  useEffect(() => {
    if (!open) return
    const target = itemRefs.current[focusedIndex] ?? availableControls(popoverRef.current)[0] ?? popoverRef.current
    if (target && document.activeElement !== target) {
      target.focus()
    }
  }, [focusedIndex, open])

  // A resize can unmount a focused setting without blurring it. Remember its
  // identity on focus, then repair only lost focus after the DOM has reflowed.
  // Running after every commit also covers changed controls with the same count.
  useLayoutEffect(() => {
    const focused = focusedControlRef.current
    if (!open || !focused) return
    if (document.activeElement !== document.body && document.activeElement !== focused.element) return
    if (isVisible(focused.element)) return
    const inlineRoot = inlineControlsRef?.current
    const inlineControls = availableControls(inlineRoot ?? null)
    const target = visibleItems.length === 0 && !hasControls
      ? inlineControls.find(element => focused.kind !== undefined && element.dataset.kind === focused.kind)
        ?? inlineControls[0] ?? (inlineRoot && isVisible(inlineRoot) ? inlineRoot : null)
      : itemRefs.current[focusedIndex] ?? availableControls(popoverRef.current)[0] ?? popoverRef.current
    focusedControlRef.current = null
    if (!target?.isConnected) return
    // A read-only dialog has no corresponding control, and its trigger is gone
    // on full reflow. Make the connected inline group a programmatic focus stop.
    if (target === inlineRoot && !target.hasAttribute('tabindex')) target.tabIndex = -1
    if (visibleItems.length === 0 && !hasControls) reflowFocusTargetRef.current = target
    target.focus()
  })

  // #4980 (review feedback PR #4996) — clamp `focusedIndex` when the
  // visible item set shrinks while the menu is open (e.g. App.tsx gates
  // Copy Transcript on viewMode/hasMessages, so the row can disappear
  // mid-interaction). If we don't clamp, no <li> ends up with
  // tabIndex={0} and the focus-sync effect above reads a null ref —
  // arrow nav silently stops working until the menu is re-opened.
  useEffect(() => {
    if (!open) return
    if (focusedIndex >= visibleItems.length && visibleItems.length > 0) {
      setFocusedIndex(visibleItems.length - 1)
    }
  }, [visibleItems.length, focusedIndex, open])

  if (visibleItems.length === 0 && !hasControls) return null

  const activate = (item: HeaderOverflowItem) => {
    try {
      item.onClick?.()
    } finally {
      // #4980 — focus restoration handled by the open-transition cleanup
      // effect above; just flip `open` here.
      setOpen(false)
    }
  }

  return (
    <div className="header-overflow">
      <button
        ref={triggerRef}
        type="button"
        className="header-icon-btn header-overflow-trigger"
        data-testid={`${testIdPrefix}-trigger`}
        onClick={() => setOpen((prev) => !prev)}
        aria-label={triggerLabel}
        aria-haspopup={visibleItems.length > 0 ? 'menu' : 'dialog'}
        aria-expanded={open}
        // #4980 — aria-controls wires the trigger to the menu's id so
        // assistive tech can announce the relationship. Only meaningful
        // when the menu is open (the popover doesn't exist otherwise),
        // but per WAI-ARIA the attribute is allowed regardless and most
        // ATs handle the closed case gracefully.
        aria-controls={menuId}
        title={triggerLabel}
      >
        &#x22EF;
      </button>
      {open && (
        <div ref={popoverRef} className="header-overflow-popover" data-testid={`${testIdPrefix}-popover`}
          role={visibleItems.length === 0 ? 'dialog' : undefined}
          tabIndex={visibleItems.length === 0 ? -1 : undefined}
          aria-label={visibleItems.length === 0 ? controlsLabel : undefined}
          id={visibleItems.length === 0 ? menuId : undefined}
          onFocusCapture={event => {
            const element = event.target as HTMLElement
            focusedControlRef.current = { element, kind: element.closest<HTMLElement>('[data-kind]')?.dataset.kind }
          }}
          onBlurCapture={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) focusedControlRef.current = null
          }}
          style={{ maxHeight, ...(align === 'start' ? { left, right: 'auto', maxWidth: 'calc(100vw - 16px)' } : {}) }}>
        {visibleItems.length > 0 && <ul
          ref={menuRef}
          id={menuId}
          className="header-overflow-menu"
          data-testid={`${testIdPrefix}-menu`}
          role="menu"
          aria-orientation="vertical"
        >
          {visibleItems.map((item, index) => (
            <li
              key={item.id}
              ref={(node) => {
                itemRefs.current[index] = node
              }}
              role="menuitem"
              // #4980 — roving tabindex: only the currently-focused item
              // is in the Tab order. The rest stay programmatically
              // focusable (we move focus via the arrow-key handler)
              // without polluting the surrounding header's Tab order.
              tabIndex={focusedIndex === index ? 0 : -1}
              data-testid={`header-overflow-item-${item.id}`}
              className="header-overflow-menu-item"
              title={item.title}
              onClick={() => activate(item)}
              onKeyDown={(e) => {
                switch (e.key) {
                  case 'ArrowDown': {
                    e.preventDefault()
                    e.stopPropagation()
                    setFocusedIndex((i) => (i + 1) % visibleItems.length)
                    break
                  }
                  case 'ArrowUp': {
                    e.preventDefault()
                    e.stopPropagation()
                    setFocusedIndex((i) => (i - 1 + visibleItems.length) % visibleItems.length)
                    break
                  }
                  case 'Home': {
                    e.preventDefault()
                    e.stopPropagation()
                    setFocusedIndex(0)
                    break
                  }
                  case 'End': {
                    e.preventDefault()
                    e.stopPropagation()
                    setFocusedIndex(visibleItems.length - 1)
                    break
                  }
                  case 'Enter':
                  case ' ': {
                    e.preventDefault()
                    e.stopPropagation()
                    activate(item)
                    break
                  }
                  // Escape is handled at the document level so it still
                  // fires when focus has drifted away from the menu.
                  default:
                    break
                }
              }}
            >
              {item.icon ? (
                <span className="header-overflow-menu-icon" aria-hidden="true">
                  {item.icon}
                </span>
              ) : null}
              <span className="header-overflow-menu-label">{item.label}</span>
            </li>
          ))}
        </ul>}
        {hasControls && controls && (
          // A sibling of the menu list, not a child: an ARIA menu holds only
          // menuitems. Tab reaches these controls; the arrow keys stay on the items.
          <div role="group" aria-label={controlsLabel} className="header-overflow-controls" data-testid={`${testIdPrefix}-controls`}>
            {controls({ close: () => setOpen(false) })}
          </div>
        )}
        </div>
      )}
    </div>
  )
}
