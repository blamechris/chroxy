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
 * #7363 (part 2) — with the IDE surface on, a path the Files viewer can open
 * (see `lib/chatOpenPath.ts`) is also opened by Cmd+click (Ctrl+click off
 * macOS, where Ctrl+click is a right-click) and by the menu's first entry,
 * "Open in Files". Both go through the store's `openFileInBrowser`, the same
 * route as Cmd+P quick-open. A path that is not openable offers nothing and the
 * click keeps the browser's behaviour.
 */
import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import { SessionContextMenu, type ContextMenuItem } from '../components/SessionContextMenu'
import {
  resolveChatTarget,
  selectionContainsPoint,
  selectionSignature,
  type CopyAction,
} from '../lib/chatCopyTargets'
import { resolveOpenableChatPath, type OpenTarget } from '../lib/chatOpenPath'
import { writeText } from '../utils/clipboard'
import { isMacPlatform } from '../utils/platform'
import { useConnectionStore } from '../store/connection'

/** The hint shown beside "Open in Files": the gesture that does the same. */
function openGestureHint(): string {
  return isMacPlatform() ? '\u2318-click' : 'Ctrl+click'
}

/**
 * What a chat path opens as, or null: the IDE surface must be on for this
 * connection and the path openable in the active session's working folder.
 * Read at the moment of the gesture, never cached.
 */
function openableAt(path: { path: string; line?: string } | null): ChatOpen | null {
  if (!path) return null
  const s = useConnectionStore.getState()
  if (s.serverCapabilities?.ide !== true) return null
  const cwd = s.sessions.find(sess => sess.sessionId === s.activeSessionId)?.cwd ?? null
  const target = resolveOpenableChatPath(path.path, path.line, cwd)
  return target ? { ...target, written: path.path } : null
}

/** An openable target plus the path exactly as the message wrote it (for the notice). */
type ChatOpen = OpenTarget & { written: string }

function openInFiles(target: ChatOpen): void {
  // Re-checked: the surface can be switched off between the gesture and here.
  if (useConnectionStore.getState().serverCapabilities?.ide !== true) return
  // Asks the server first and moves the view only if the read succeeds; a
  // missing file, a folder or a refused path gives one notice and changes nothing.
  useConnectionStore.getState().openFileFromChat(target.path, target.line, target.written)
}

/** The modifier that opens a path: Cmd on macOS (Ctrl+click is a right-click there), Ctrl elsewhere. */
function isOpenModifier(e: ReactMouseEvent): boolean {
  if (e.shiftKey || e.altKey) return false
  return isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
}

interface OpenMenu {
  x: number
  y: number
  actions: CopyAction[]
  /** Set when the path under the pointer can be opened in the Files viewer. */
  open: ChatOpen | null
}

/** A modified press that will open a path on the click that completes it. */
interface PendingOpen {
  x: number
  y: number
  t: number
  target: ChatOpen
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

export function useChatCopyMenu(options: { openPath?: boolean } = {}): {
  onContextMenu: (e: ReactMouseEvent) => void
  onMouseDown: (e: ReactMouseEvent) => void
  onClick: (e: ReactMouseEvent) => void
  menu: ReactElement | null
} {
  const [open, setOpen] = useState<OpenMenu | null>(null)
  // False in a view of some other conversation (the transcript viewer): there is
  // no open route at all, only the copy entries.
  const openPathEnabled = options.openPath !== false
  const sample = useRef<DownSample | null>(null)
  const pendingOpen = useRef<PendingOpen | null>(null)

  // Right button, or Ctrl + primary button (opens a context menu on macOS).
  // Browsers select the word under the pointer around a right-click, so the
  // "was the user right-clicking their own selection" question is answered
  // here, before that happens, and only for this gesture.
  const onMouseDown = useCallback((e: ReactMouseEvent) => {
    pendingOpen.current = null
    // Cmd/Ctrl+press on an openable path: claim the press (no text selection, no
    // focus change) and open on the click that completes it. Anything else, a
    // press inside the person's own selection included, behaves as before.
    if (e.button === 0 && isOpenModifier(e)) {
      try {
        if (!selectionContainsPoint(e.clientX, e.clientY)) {
          const target = openPathEnabled ? openableAt(resolveChatTarget(e.target, e.clientX, e.clientY)?.openPath ?? null) : null
          if (target) {
            e.preventDefault()
            sample.current = null
            pendingOpen.current = { x: e.clientX, y: e.clientY, t: Date.now(), target }
            return
          }
        }
      } catch (err) {
        console.warn('[chat-open-path] press handling failed; browser behaviour left alone', err)
      }
    }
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
  }, [openPathEnabled])

  const onClick = useCallback((e: ReactMouseEvent) => {
    const down = pendingOpen.current
    pendingOpen.current = null
    if (!down || e.button !== 0 || !isOpenModifier(e)) return
    if (
      Math.abs(down.x - e.clientX) > SAME_GESTURE_PX ||
      Math.abs(down.y - e.clientY) > SAME_GESTURE_PX ||
      Date.now() - down.t > SAME_GESTURE_MS
    ) return
    e.preventDefault()
    openInFiles(down.target)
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
      const found = resolveChatTarget(e.target, e.clientX, e.clientY)
      const actions = found?.actions ?? []
      const openTarget = openPathEnabled ? openableAt(found?.openPath ?? null) : null
      if (actions.length === 0 && !openTarget) return
      e.preventDefault()
      setOpen({ x: e.clientX, y: e.clientY, actions, open: openTarget })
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
  }, [openPathEnabled])

  const dismiss = useCallback(() => setOpen(null), [])

  let menu: ReactElement | null = null
  if (open) {
    const openItem: ContextMenuItem[] = open.open
      ? [{ id: 'open-in-files', label: 'Open in Files', hint: openGestureHint(), onClick: () => openInFiles(open.open as ChatOpen) }]
      : []
    const items: ContextMenuItem[] = [...openItem, ...open.actions.map((a) => ({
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
    }))]
    menu = <SessionContextMenu x={open.x} y={open.y} items={items} onDismiss={dismiss} />
  }
  return { onContextMenu, onMouseDown, onClick, menu }
}
