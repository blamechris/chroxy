/**
 * #7363 (part 1) — right-click inside a chat message offers to copy what is
 * under the cursor (path, link, inline code, code block).
 *
 * ONE delegated `contextmenu` handler for the whole message list, so no row
 * gets a per-message closure and the memoised rows (#5516) and the windowed
 * range are untouched. The browser's own menu is left alone unless something
 * is recognised (and when text is selected, Shift is held, or the target is a
 * form control), so spellcheck / translate / inspect keep working.
 *
 * Copy only — nothing is opened and nothing is sent to the server.
 */
import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import { SessionContextMenu, type ContextMenuItem } from '../components/SessionContextMenu'
import { resolveCopyActions, type CopyAction } from '../lib/chatCopyTargets'
import { writeText } from '../utils/clipboard'
import { useConnectionStore } from '../store/connection'

interface OpenMenu {
  x: number
  y: number
  actions: CopyAction[]
}

function hasSelection(): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null
  return !!sel && !sel.isCollapsed && sel.toString() !== ''
}

export function useChatCopyMenu(): {
  onContextMenu: (e: ReactMouseEvent) => void
  onMouseDown: (e: ReactMouseEvent) => void
  menu: ReactElement | null
} {
  const [open, setOpen] = useState<OpenMenu | null>(null)
  // Some browsers select the word under the pointer when the right button goes
  // down, which would make every right-click look like "the user selected
  // something". Remember whether text was selected BEFORE that mousedown.
  const selectedBeforeRightDown = useRef<boolean | null>(null)

  const onMouseDown = useCallback((e: ReactMouseEvent) => {
    selectedBeforeRightDown.current = e.button === 2 ? hasSelection() : null
  }, [])

  const onContextMenu = useCallback((e: ReactMouseEvent) => {
    const before = selectedBeforeRightDown.current
    selectedBeforeRightDown.current = null
    if (e.shiftKey) return
    const userHadSelection = before === null ? hasSelection() : before
    if (userHadSelection) return
    const actions = resolveCopyActions(e.target, e.clientX, e.clientY)
    if (!actions || actions.length === 0) return
    e.preventDefault()
    setOpen({ x: e.clientX, y: e.clientY, actions })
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
