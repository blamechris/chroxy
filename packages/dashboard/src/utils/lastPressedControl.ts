/**
 * The control a person last pressed with a pointer (#9766).
 *
 * WebKit does not focus a button on click, so a dialog opened with the mouse
 * finds the page body as the active element and has no opener to return focus
 * to. This records the pressed control instead. It is installed once, when the
 * module is first imported: one capture-phase listener per kind of event on the
 * document, never added again, so mounting and unmounting dialogs (or a test
 * file mounting hundreds) cannot stack listeners.
 */

// The same idea of "something a person can press or focus" as the focus trap,
// plus an explicit ARIA button.
const PRESSABLE = 'button, a[href], summary, input, select, textarea, [role="button"], [tabindex]'

/**
 * How long a pointer press stays usable as a dialog's opener, in milliseconds.
 * The press must have happened just before the dialog opened: a control clicked
 * minutes ago that opened nothing must not receive focus when a later dialog
 * (opened without a click of the person's) closes.
 */
export const LAST_PRESSED_MAX_AGE_MS = 1000

let lastPressed: Element | null = null
let pressedAt = 0
let installed = false

function install(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  // `click` refreshes the time, so a long press still counts when it is released.
  const record = (e: Event) => {
    const target = e.target
    lastPressed = target instanceof Element ? target.closest(PRESSABLE) : null
    pressedAt = Date.now()
  }
  document.addEventListener('mousedown', record, true)
  document.addEventListener('click', record, true)
  // A keyboard press means the opener (if any) is the focused element, which the
  // dialog reads directly; an older pointer press must not outlive it.
  document.addEventListener('keydown', () => { lastPressed = null }, true)
}

install()

/**
 * Hand over, and forget, the last pressed control, or null when there is none,
 * the press is older than LAST_PRESSED_MAX_AGE_MS, or it has left the document
 * or cannot take focus now.
 */
export function takeLastPressedControl(): HTMLElement | null {
  const el = lastPressed
  const age = Date.now() - pressedAt
  lastPressed = null
  // A clock stepped back gives a negative age: that press is not recent.
  if (age < 0 || age > LAST_PRESSED_MAX_AGE_MS || !(el instanceof HTMLElement) || !el.isConnected || el.matches(':disabled')) return null
  return el
}
