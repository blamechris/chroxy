/**
 * #8236 — cap for the scrollable chrome region of SessionScreen.
 *
 * Everything between the mode toggle and the chat (tools row, search, settings
 * bar, banners) lives in a ScrollView that shrinks when space runs out. While
 * the keyboard is up it is capped to a fraction of the space above the keyboard
 * so the chat keeps some room. #9906: with the keyboard hidden it is capped to a
 * smaller fraction of the whole container, so banners scroll instead of pushing
 * the chat off-screen. Returns undefined (no cap) only while the container is not
 * measured yet; the cap is an upper bound and never a minimum, so the composer
 * always wins.
 */
export const CHROME_KEYBOARD_FRACTION = 0.4
/** #9906: share of the container the chrome may take with the keyboard hidden. */
export const CHROME_IDLE_FRACTION = 0.3

export function chromeMaxHeight({
  containerHeight,
  keyboardHeight,
  bottomPadding,
}: {
  containerHeight: number
  keyboardHeight: number
  bottomPadding: number
}): number | undefined {
  if (!(containerHeight > 0)) return undefined
  if (!(keyboardHeight > 0)) return Math.floor(containerHeight * CHROME_IDLE_FRACTION)
  // bottomPadding includes keyboardHeight (+ Android suggestion buffer); the
  // room above the keyboard is what remains of the container.
  const pad = Math.max(bottomPadding, keyboardHeight)
  const available = Math.max(0, containerHeight - pad)
  return Math.floor(available * CHROME_KEYBOARD_FRACTION)
}

/**
 * #9906 — the phone's collapsed notices bar. Its visible height is what the chat budget
 * pays; the hit slop reaches up into the view-mode row's bottom padding (8pt, no
 * controls there), so the tap target is 44pt without taking height from the chat or
 * overlapping the chat below.
 */
export const NOTICES_BAR_HEIGHT = 36;
export const NOTICES_BAR_HIT_SLOP_TOP = 8;
/** The view-mode row's vertical padding the slop reaches into (styles.modeToggle padding). */
export const MODE_ROW_PADDING = 8;

/** The composer's bottom padding with the keyboard hidden: max(safe-area inset, this). */
export const MIN_COMPOSER_BOTTOM_PADDING = 12;

/**
 * The scrolling region's cap once the notices bar sits above it (#8236 / #8902 / #9906).
 *
 * - cap >= bar: the region gets `cap - bar`, so bar + region stay within
 *   `chromeMaxHeight`, keyboard up or hidden.
 * - cap < bar (only with the keyboard up and under 90pt of room above it, since the
 *   keyboard-open cap is 40% of that room): the bar keeps its full height, because it is
 *   the only way to the folded notices and a shorter bar is no tap target; the region
 *   gets 0, so the chrome is exactly the bar and overruns the cap by `bar - cap`. The
 *   chat loses nothing it had: in that room the fixed rows inside the container (session
 *   tab row, view-mode row, composer) already take more than 90pt, so the chat is 0 with
 *   or without the bar (pinned in sessionChromeLayout.test.ts).
 */
export function chromeRegionMaxHeight(cap: number | undefined, barHeight: number): number | undefined {
  if (cap === undefined) return undefined;
  return Math.max(0, cap - Math.max(0, barHeight));
}

/** The share of a screen the chat gets once every other region has its height. */
export function chatShare({
  screenHeight,
  fixedHeights,
  chromeHeight,
}: {
  screenHeight: number;
  /** Status bar, header, tab row, view-mode row, composer, bottom inset... */
  fixedHeights: readonly number[];
  chromeHeight: number;
}): { chat: number; share: number } {
  if (!(screenHeight > 0)) return { chat: 0, share: 0 };
  const used = fixedHeights.reduce((a, b) => a + b, 0) + chromeHeight;
  const chat = Math.max(0, screenHeight - used);
  return { chat, share: chat / screenHeight };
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

/**
 * One-line composer placeholder: the long wording wraps beside the composer's
 * buttons on a phone, so narrow screens get the short forms. Wide screens name
 * the session's provider (#9909), never a hard-coded "Claude".
 */
export function composerPlaceholder({
  disabled,
  disabledPlaceholder,
  claudeReady,
  turnActive,
  narrow,
  providerName,
}: {
  disabled: boolean
  disabledPlaceholder?: string
  claudeReady: boolean
  turnActive: boolean
  narrow: boolean
  /** The session's provider as the user knows it ("Claude", "Codex"); see providerPlaceholderName. */
  providerName?: string | null
}): string {
  if (disabled) return disabledPlaceholder || (narrow ? 'Reconnecting…' : 'Reconnecting...')
  const name = narrow ? null : providerName
  if (!claudeReady) return name ? `Connecting to ${name}…` : 'Connecting…'
  if (turnActive) return narrow ? 'Follow-up…' : 'Type to send follow-up…'
  return name ? `Message ${name}…` : 'Message…'
}
