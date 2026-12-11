/**
 * #7363 (part 1) — right-click inside a chat message offers to copy what is
 * under the cursor (path, link, inline code, code block).
 *
 * ONE delegated `contextmenu` handler for the whole message list, so no row
 * gets a per-message closure and the memoised rows (#5516) and the windowed
 * range are untouched. The browser's own menu is left alone unless something
 * is recognised (and when the pointer is inside the user's own selection,
 * Shift is held, or the target is a form control), so spellcheck / translate /
 * inspect keep working.
 *
 * Copy only — nothing is opened and nothing is sent to the server.
 */
import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import { SessionContextMenu, type ContextMenuItem } from '../components/SessionContextMenu'
import {
  resolveCopyActions,
  selectionContainsPoint,
  selectionSignature,
  type CopyAction,
} from '../lib/chatCopyTargets'
import { writeText } from '../utils/clipboard'
import { useConnectionStore } from '../store/connection'

interface OpenMenu {
  x: number
  y: number
  actions: CopyAction[]
}

/** What was true when the button went down, for one possible context-menu gesture. */
interface DownSample {
  x: number
  y: number
  t: number
  /** The pointer was inside the user's own selection. */
  inSelection: boolean
  /** Selection identity at that moment. */
  signature: string
}

const SAME_GESTURE_PX = 4
const SAME_GESTURE_MS = 1500

export function useChatCopyMenu(): {
  onContextMenu: (e: ReactMouseEvent) => void
  onMouseDown: (e: ReactMouseEvent) => void
  menu: ReactElement | null
} {
  const [open, setOpen] = useState<OpenMenu | null>(null)
  const sample = useRef<DownSample | null>(null)

  // Right button, or Ctrl + primary button (opens a context menu on macOS).
  // Browsers select the word under the pointer around a right-click, so the
  // "was the user right-clicking their own selection" question is answered
  // here, before that happens, and only for this gesture.
  const onMouseDown = useCallback((e: ReactMouseEvent) => {
    const opensMenu = e.button === 2 || (e.button === 0 && e.ctrlKey)
    sample.current = opensMenu
      ? {
          x: e.clientX,
          y: e.clientY,
          t: Date.now(),
          inSelection: selectionContainsPoint(e.clientX, e.clientY),
          signature: selectionSignature(),
        }
      : null
  }, [])

  const onContextMenu = useCallback((e: ReactMouseEvent) => {
    const down = sample.current
    sample.current = null
    try {
      if (e.shiftKey) return
      const sameGesture =
        down !== null &&
        Math.abs(down.x - e.clientX) <= SAME_GESTURE_PX &&
        Math.abs(down.y - e.clientY) <= SAME_GESTURE_PX &&
        Date.now() - down.t <= SAME_GESTURE_MS
      const rightClickingSelection = sameGesture
        ? down.inSelection
        : selectionContainsPoint(e.clientX, e.clientY)
      if (rightClickingSelection) return
      const actions = resolveCopyActions(e.target, e.clientX, e.clientY)
      if (!actions || actions.length === 0) return
      e.preventDefault()
      setOpen({ x: e.clientX, y: e.clientY, actions })
      // The browser selected the word under the pointer for this click: drop it
      // so it cannot make the next right-click look like a user selection.
      if (sameGesture) {
        const reconcile = () => {
          if (selectionSignature() !== down.signature) window.getSelection()?.removeAllRanges()
        }
        reconcile()
        setTimeout(reconcile, 0)
      }
    } catch (err) {
      // Never break the chat over a convenience menu: leave the browser menu alone.
      console.warn('[chat-copy-menu] right-click handling failed; browser menu left alone', err)
    }
  }, [])

  const dismiss = useCallback(() => setOpen(null), [])

  let menu: ReactElement | null = null
  if (open) {
    const items: ContextMenuItem[] = open.actions.map((a) => ({
      id: a.id,
      label: a.label,
      onClick: () => {
        void writeText(a.text).then((ok) => {
          if (!ok) {
            // Same wording and severity as the sidebar's "Copy path" (App.tsx).
            useConnectionStore.getState().addServerError(
              'Failed to copy to clipboard. Please try again.',
              undefined,
              'warning',
            )
          }
        })
      },
    }))
    menu = <SessionContextMenu x={open.x} y={open.y} items={items} onDismiss={dismiss} />
  }
  return { onContextMenu, onMouseDown, menu }
}
