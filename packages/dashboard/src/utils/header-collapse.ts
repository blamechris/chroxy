/**
 * #8629 — which of the header's center controls stay inline and which move into
 * the overflow menu when the center column cannot hold them all.
 *
 * Pure on purpose: the browser measures (hooks/useCollapsedHeaderControls.ts),
 * this decides, and jsdom — which lays nothing out — can test the decision.
 *
 * Priority is the ORDER OF THE LIST: the first control is the last to leave. A
 * control stays inline only if it AND every control before it fit, so the
 * collapsed set is always a suffix of the list. A narrow control later in the
 * row never keeps a slot that a wider, more important one was refused: that
 * would reorder the row's priorities by accident of width.
 */

/** A control's natural (never-shrunk) width, in layout order = priority order. */
export interface HeaderControlWidth {
  kind: string
  width: number
}

/** Sub-pixel layout noise: a control 0.4px past the edge is not cut off. */
const FIT_TOLERANCE_PX = 0.5

/**
 * The kinds that do not fit in `available` px, given `gap` px between controls.
 *
 * Returns `[]` when nothing could be measured (every width is 0: jsdom, or a
 * subtree that is not displayed). That is "cannot tell", and rendering every
 * control inline is the behaviour before this existed; an unmeasured header
 * must not be reported as one where everything has to collapse.
 */
export function collapsedHeaderControls(
  controls: readonly HeaderControlWidth[],
  gap: number,
  available: number,
): string[] {
  if (controls.length === 0 || controls.every(c => !(c.width > 0))) return []
  let used = 0
  let fitting = 0
  for (const control of controls) {
    const next = used + (fitting > 0 ? gap : 0) + control.width
    if (next > available + FIT_TOLERANCE_PX) break
    used = next
    fitting += 1
  }
  return controls.slice(fitting).map(c => c.kind)
}

/** Same members regardless of order — the guard that stops a re-measure from re-rendering. */
export function sameKinds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const kind of a) if (!b.has(kind)) return false
  return true
}
