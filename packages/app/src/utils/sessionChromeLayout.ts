/**
 * #8236 — cap for the scrollable chrome region of SessionScreen.
 *
 * Everything between the mode toggle and the chat (tools row, search, settings
 * bar, banners) lives in a ScrollView that shrinks when space runs out. While
 * the keyboard is up we additionally cap it to a fraction of the space above the
 * keyboard so the chat keeps some room. Returns undefined (no cap) when the
 * keyboard is hidden or the container is not measured yet; the cap is only an
 * upper bound and never a minimum, so the composer always wins.
 */
export const CHROME_KEYBOARD_FRACTION = 0.4

export function chromeMaxHeight({
  containerHeight,
  keyboardHeight,
  bottomPadding,
}: {
  containerHeight: number
  keyboardHeight: number
  bottomPadding: number
}): number | undefined {
  if (!(keyboardHeight > 0) || !(containerHeight > 0)) return undefined
  // bottomPadding includes keyboardHeight (+ Android suggestion buffer); the
  // room above the keyboard is what remains of the container.
  const pad = Math.max(bottomPadding, keyboardHeight)
  const available = Math.max(0, containerHeight - pad)
  return Math.floor(available * CHROME_KEYBOARD_FRACTION)
}

/** Maximum width for compact session chrome, including large portrait phones (#9904). */
export const NARROW_WIDTH_DP = 430

export function isNarrowWidth(width: number): boolean {
  return width > 0 && width <= NARROW_WIDTH_DP
}

/** Which edges of a horizontal strip hide more content (a 2dp slop absorbs rounding). */
export function scrollEdges({
  offset,
  viewport,
  content,
}: {
  offset: number
  viewport: number
  content: number
}): { left: boolean; right: boolean } {
  if (!(viewport > 0) || !(content > viewport + 2)) return { left: false, right: false }
  return { left: offset > 2, right: offset + viewport < content - 2 }
}

/** One-line composer placeholder: the long wording wraps beside four buttons at 360dp. */
export function composerPlaceholder({
  disabled,
  disabledPlaceholder,
  claudeReady,
  turnActive,
  narrow,
}: {
  disabled: boolean
  disabledPlaceholder?: string
  claudeReady: boolean
  turnActive: boolean
  narrow: boolean
}): string {
  if (disabled) return disabledPlaceholder || (narrow ? 'Reconnecting…' : 'Reconnecting...')
  if (!claudeReady) return narrow ? 'Connecting…' : 'Connecting to Claude...'
  if (turnActive) return narrow ? 'Follow-up…' : 'Type to send follow-up…'
  return narrow ? 'Message…' : 'Message Claude...'
}
