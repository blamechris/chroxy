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

let lastPressed: Element | null = null
let installed = false

function install(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  document.addEventListener('mousedown', (e) => {
    const target = e.target
    lastPressed = target instanceof Element ? target.closest(PRESSABLE) : null
  }, true)
  // A keyboard press means the opener (if any) is the focused element, which the
  // dialog reads directly; an older pointer press must not outlive it.
  document.addEventListener('keydown', () => { lastPressed = null }, true)
}

install()

/**
 * Hand over, and forget, the last pressed control, or null when there is none or
 * it has left the document or cannot take focus now.
 */
export function takeLastPressedControl(): HTMLElement | null {
  const el = lastPressed
  lastPressed = null
  if (!(el instanceof HTMLElement) || !el.isConnected || el.matches(':disabled')) return null
  return el
}
