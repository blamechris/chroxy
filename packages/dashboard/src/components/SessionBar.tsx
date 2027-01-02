/**
 * SessionBar — horizontal tab strip for session management.
 *
 * Features: active highlight, status dot, close/rename, cwd badge, model badge, provider badge.
 *
 * #4831 — tabs are drag-and-drop reorderable. Native HTML5 DnD (no new deps).
 * Reordering also supports keyboard: focus a tab, press Space (or Shift+Space)
 * to "lift" it into reorder mode, then Arrow Left / Right to move it, then
 * Space / Enter / Escape to drop. Plain Space is the WAI-ARIA grid pattern
 * and matches the #4831 acceptance criteria; Shift+Space is retained as an
 * alias. The `+` (new session) button is anchored at the right edge and is
 * NOT draggable / not a drop target.
 *
 * #4951 — accessibility follow-up to #4831 / PR #4945. `aria-grabbed` is
 * deprecated in WAI-ARIA 1.1+ (and never had reliable screen-reader
 * support); the modern pattern is a visually-hidden polite live region
 * that announces drag-state transitions ("Picked up X", "Over Y",
 * "Dropped X at position 2 of 3", "Cancelled"). Each draggable tab also
 * carries `aria-describedby` pointing at a hidden hint that explains the
 * reorder shortcut, so SR users discover it on focus.
 *
 * #7329 — rename was double-click-only. Right-clicking a tab (or pressing the
 * ContextMenu key / Shift+F10 on a focused tab) now opens the shared
 * `SessionContextMenu` with Rename and Close; Rename starts the same inline
 * editor as double-click. The sidebar's session-row menu reaches that editor
 * through the `renameRequest` prop.
 */
import { useState, useCallback, useRef, useEffect, useId, useMemo } from 'react'
import type { SessionVisualStatus } from '@chroxy/store-core'
import { SESSION_STARTING_REASON, SESSION_STARTING_TEXT } from '@chroxy/store-core'
import type { DeclaredStatus } from '@chroxy/protocol'
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol'
import { DeclaredStatusDot } from './DeclaredStatusDot'
import { getProviderInfo } from '../lib/provider-labels'
import { isImeComposing } from '../utils/ime'
import { repoDisplayName } from '../utils/repoLabel'
import { SessionContextMenu, type ContextMenuItem } from './SessionContextMenu'

export type SessionStatus = SessionVisualStatus

const STATUS_LABELS: Record<SessionStatus, string> = {
  idle: 'Session idle — ready for input',
  working: 'Session working — response, tool, or agent active',
  stale: 'Session stale — idle for 1 hour or more',
}

export interface SessionTabData {
  sessionId: string
  name: string
  isBusy: boolean
  isActive: boolean
  // #8875: the provider's start has not settled (`SessionInfo.starting`,
  // #8874). The tab renders dimmed + aria-disabled and does not call onSwitch —
  // the same "not openable" treatment as the sidebar row (#8872).
  starting?: boolean
  cwd?: string
  // #7328: the original repo directory for a worktree-isolated session
  // (mirrors `SessionInfo.repoCwd` in @chroxy/store-core — see there for the
  // full wire provenance). `null`/`undefined` for a plain session or an old
  // server; the tab-cwd badge falls back to `abbreviateCwd(cwd)` in that case.
  repoCwd?: string | null
  model?: string
  provider?: string
  status?: SessionStatus
  // #3567: latched stdin-forwarding-disabled flag from session_list
  // metadata. Renders an inline badge on the tab so the disabled state
  // is visible even when another session is active and the bigger
  // banner isn't shown.
  stdinForwardingDisabled?: boolean
  // #5667: this session has an unanswered permission prompt. Renders an
  // attention indicator on the tab so a background session's request is
  // visible without switching to it.
  pendingPermission?: boolean
  // #5693 (PR-3): how many live unanswered permission prompts this session has.
  // Renders as a count on the tab (`!2`) when > 1.
  pendingPermissionCount?: number
  // #8706: the agent's declared status + the daemon's last-activity time,
  // drawn as a ring on the tab dot.
  declaredStatus?: DeclaredStatus
  lastActivityAt?: number
  // #8706: the last event this client saw for the session (`lastClientActivityAt`).
  clientActivityAt?: number | null
  // #9808: the last turn ended with background work stopped; no turn since.
  backgroundStopped?: boolean
}

/**
 * #5204 — the Control Room is a special, session-independent top-level tab
 * that lives in the same strip as the session pills. It is NOT a session:
 * it can't be renamed, dragged, or reordered, and its close is always
 * available (and exempt from the session close-confirmation, #5206). When
 * `open`, it renders as a pinned tab at the left of the strip; clicking it
 * activates the host/repo table view, clicking its × closes it.
 */
export interface ControlRoomTabState {
  /** Whether the Control Room tab exists in the strip. */
  open: boolean
  /** Whether the Control Room tab is the focused view. */
  active: boolean
  /** Focus the Control Room tab (show the host/repo table). */
  onActivate: () => void
  /** Close the Control Room tab (returns to the prior session; no confirm). */
  onClose: () => void
}

export interface SessionBarProps {
  sessions: SessionTabData[]
  onSwitch: (sessionId: string) => void
  onClose: (sessionId: string) => void
  onRename: (sessionId: string, newName: string) => void
  onNewSession: () => void
  /**
   * #4831 — invoked when the user drops a tab in a new position.
   * `nextOrder` is the full array of sessionIds in the new visual order
   * (same membership as `sessions`, just permuted). Optional so existing
   * callers continue to compile without reorder support.
   */
  onReorder?: (nextOrder: string[]) => void
  /**
   * #5204 — optional Control Room top-level tab. When provided and
   * `open`, a pinned non-session tab renders at the left of the strip.
   */
  controlRoom?: ControlRoomTabState
  /**
   * #5693 (PR-3) — total live pending permissions across ALL sessions. When
   * > 0, an aggregate "N pending" badge renders in the bar; clicking it calls
   * `onJumpToPending` to focus the next waiting session.
   */
  pendingPermissionTotal?: number
  /** #5693 (PR-3) — focus the next session with a pending permission. */
  onJumpToPending?: () => void
  /**
   * #7329 — ask the bar to start the inline rename on a tab from outside it
   * (the sidebar session row's context menu). `nonce` makes repeat requests
   * for the same session distinct. The bar consumes the request and calls
   * `onRenameRequestHandled` so the owner can clear it.
   */
  renameRequest?: { sessionId: string; nonce: number } | null
  onRenameRequestHandled?: () => void
}

/** #7329 — the tooltip on a tab name; rename was previously undiscoverable. */
const RENAME_HINT = 'Double-click or right-click to rename'

/** #7329 — ContextMenu key / Shift+F10: the keyboard way to open a context menu. */
function isContextMenuKey(e: { key: string; shiftKey: boolean }): boolean {
  return e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)
}

function shortenModel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d.*$/, '')
}

function shortenProvider(provider: string): string {
  return getProviderInfo(provider).short
}

/**
 * #4951 — visually-hidden style for the drag-state live region and the
 * reorder-shortcut hint. Mirrors the "1px clipped box" recipe used by
 * `ConnectionAnnouncer` so screen readers still announce the content
 * (unlike `display: none` / `visibility: hidden`).
 */
const SR_ONLY_STYLE: React.CSSProperties = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  padding: 0,
  margin: '-1px',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

/**
 * #4831 — pure reorder helper, exported for tests. Moves the entry at
 * `fromIndex` to `toIndex` (insert-before semantics; matches typical drop
 * UX where the dragged tab takes the dropped-on tab's slot and pushes it
 * one over). Never mutates the input.
 *
 * Return-reference contract:
 * - On a successful move (the indices are in range and not a no-op), returns
 *   a NEW array (the result of `slice() + splice()`).
 * - On a no-op (`fromIndex === toIndex`) or out-of-range indices, returns the
 *   ORIGINAL `ids` reference unchanged. Callers using referential equality to
 *   detect "nothing changed" can rely on this; callers that always want a new
 *   reference must clone explicitly.
 */
export function reorderTabs(ids: string[], fromIndex: number, toIndex: number): string[] {
  if (fromIndex === toIndex) return ids
  if (fromIndex < 0 || fromIndex >= ids.length) return ids
  if (toIndex < 0 || toIndex > ids.length) return ids
  const next = ids.slice()
  const [moved] = next.splice(fromIndex, 1)
  if (moved === undefined) return ids
  // After removal the indices to the right shift left by one; clamp the
  // insertion point so a drop on the far right lands at the new array's end.
  const adjusted = toIndex > fromIndex ? toIndex - 1 : toIndex
  next.splice(adjusted, 0, moved)
  return next
}

// #9774 — how long after focus returns to a tab being closed a removal of that
// session still moves focus (covers the daemon's round trip after a confirm).
const CLOSE_FOCUS_WINDOW_MS = 8000

export function SessionBar({ sessions, onSwitch, onClose, onRename, onNewSession, onReorder, controlRoom, pendingPermissionTotal = 0, onJumpToPending, renameRequest, onRenameRequestHandled }: SessionBarProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const cancelledRef = useRef(false)
  const showClose = sessions.length > 1

  // #4831 — drag state. `draggingId` is the sessionId of the tab being
  // dragged (set on dragstart, cleared on dragend); `dragOverId` is the
  // sessionId of the tab currently under the cursor (set on dragover,
  // cleared on dragleave / drop). Both are used purely for visual
  // affordance — the actual reorder is computed on drop from index lookups.
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  // #4831 — keyboard reorder. When non-null, arrows move the tab without
  // a pointer; Space / Enter commits, Escape cancels.
  const [keyboardLiftId, setKeyboardLiftId] = useState<string | null>(null)

  // #4951 — live-region announcement string. Replaces deprecated
  // `aria-grabbed`. We coalesce all drag-state transitions into a single
  // polite live region so SR users get a narrative ("Picked up Alpha. …
  // Dropped Alpha at position 2 of 3.") rather than silent state changes.
  // Starts empty so the initial mount doesn't announce anything.
  const [reorderAnnouncement, setReorderAnnouncement] = useState('')
  // Stable id for the hidden reorder-shortcut hint that draggable tabs
  // reference via `aria-describedby`. `useId` keeps it unique per render
  // tree (important if multiple SessionBars are mounted in tests).
  const reorderHintId = useId()

  // #9774 — a session closed from the keyboard (Delete on its tab, or Enter /
  // Space on its close button). Once it has left the list, focus moves to the
  // selected tab, because the tab that held it is gone and the page body would
  // otherwise get it. `at` is when focus was last put on that tab: pressing
  // the key sets it, and the confirmation dialog gives focus back on confirm or
  // cancel, which sets it again (so a dialog left open for a long time uses up
  // none of the window, and while it is open focus is in the dialog, never on
  // the body). A later key or pointer press in the tab bar means the person
  // moved on and drops the request; so does a removal more than
  // CLOSE_FOCUS_WINDOW_MS after focus came back (a cancelled close whose
  // session is removed by some other route much later). The pointer path never
  // arms this: a mouse user keeps the browser's own focus behaviour.
  const pendingCloseFocusRef = useRef<{ id: string; at: number } | null>(null)
  // `onClose` can block (a busy session asks through the browser's own confirm
  // box), so a slow answer must not use up the window: take the stamp again
  // once it returns. A declined answer leaves the request armed, but only for
  // the same window, after which a later unrelated removal moves nothing.
  const restampCloseFocus = (id: string) => {
    const p = pendingCloseFocusRef.current
    if (p && p.id === id) p.at = Date.now()
  }
  const tabListRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const pending = pendingCloseFocusRef.current
    if (!pending || sessions.some(s => s.sessionId === pending.id)) return
    pendingCloseFocusRef.current = null
    if (Date.now() - pending.at > CLOSE_FOCUS_WINDOW_MS) return
    // Only when focus is on the page body: never take it from a control the
    // person has moved to.
    const active = document.activeElement
    if (active && active !== document.body && active !== document.documentElement) return
    const next = tabListRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?? tabListRef.current?.querySelector<HTMLElement>('[role="tab"]')
    next?.focus()
  }, [sessions])

  useEffect(() => {
    if (renamingId && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [renamingId])

  const startRename = useCallback((session: SessionTabData) => {
    cancelledRef.current = false
    setRenamingId(session.sessionId)
    setRenameValue(session.name)
  }, [])

  const commitRename = useCallback((sessionId: string) => {
    if (cancelledRef.current) return
    const trimmed = renameValue.trim()
    const session = sessions.find(s => s.sessionId === sessionId)
    if (trimmed && session && trimmed !== session.name.trim()) {
      onRename(sessionId, trimmed)
    }
    setRenamingId(null)
  }, [renameValue, onRename, sessions])

  const cancelRename = useCallback(() => {
    cancelledRef.current = true
    setRenamingId(null)
  }, [])

  // #7329 — per-tab context menu (right-click, ContextMenu key, Shift+F10).
  const [tabMenu, setTabMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null)
  const dismissTabMenu = useCallback(() => setTabMenu(null), [])
  const tabMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!tabMenu) return []
    const session = sessions.find(s => s.sessionId === tabMenu.sessionId)
    if (!session) return []
    return [
      { id: 'rename', label: 'Rename', onClick: () => startRename(session) },
      {
        // Mirrors the tab's × button: only offered while there is more than
        // one session. The close-confirmation stays with the caller.
        id: 'close',
        label: 'Close',
        destructive: true,
        separatorAbove: true,
        onClick: showClose ? via => {
          const keyboard = via?.keyboard === true
          // #9794 — a close chosen from the menu with the keyboard is remembered
          // exactly like Delete on the tab (see pendingCloseFocusRef), so focus
          // lands on the selected tab once the session is gone. A mouse choice
          // arms nothing: the browser's own focus behaviour stays.
          if (keyboard) pendingCloseFocusRef.current = { id: session.sessionId, at: Date.now() }
          onClose(session.sessionId)
          if (keyboard) restampCloseFocus(session.sessionId)
        } : undefined,
      },
    ]
  }, [tabMenu, sessions, showClose, startRename, onClose])

  // #7329 — an outside request (sidebar row → Rename) starts the same inline
  // editor. Consumed once; an unknown session id is dropped, not queued.
  useEffect(() => {
    if (!renameRequest) return
    const target = sessions.find(s => s.sessionId === renameRequest.sessionId)
    if (target) startRename(target)
    onRenameRequestHandled?.()
    // Keyed on the request object: a new request is a new object (nonce).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameRequest])

  // #4831 — emit a reorder. `from` and `to` are sessionIds, not indices,
  // so we look up indices from the live `sessions` array (which already
  // reflects the user's current order, since App.tsx feeds it back in via
  // `onReorder`). No-ops when `onReorder` isn't wired.
  //
  // #4951 — also pushes a "Dropped …" announcement into the live region
  // describing the final position so SR users hear where the tab landed.
  const emitReorder = useCallback((from: string, to: string) => {
    if (!onReorder) return
    if (from === to) return
    const ids = sessions.map(s => s.sessionId)
    const fromIdx = ids.indexOf(from)
    const toIdx = ids.indexOf(to)
    if (fromIdx === -1 || toIdx === -1) return
    const next = reorderTabs(ids, fromIdx, toIdx)
    onReorder(next)
    const movedSession = sessions.find(s => s.sessionId === from)
    if (movedSession) {
      // 1-indexed position so the announcement reads naturally
      // ("position 2 of 3", not "position 1 of 3" for the second slot).
      const landed = next.indexOf(from) + 1
      setReorderAnnouncement(
        `Dropped ${movedSession.name} at position ${landed} of ${next.length}.`
      )
    }
  }, [sessions, onReorder])

  // #4831 — keyboard step. `dir` is +1 (right) / -1 (left). Calls
  // `onReorder` directly with the result of `reorderTabs` (insert-before
  // semantics: stepping right swaps with the next neighbor by inserting
  // after it). We don't go through `emitReorder` here because the
  // sessionId → sessionId lookup of that helper is built for the pointer
  // drop path; the keyboard step already knows the moved tab's index.
  //
  // #4951 — also pushes a "Dropped … at position N of M" announcement
  // into the live region inline (each keyboard step is a settled state
  // worth narrating, so SR users hear the new position after every
  // ArrowLeft / ArrowRight).
  const stepKeyboard = useCallback((sessionId: string, dir: 1 | -1) => {
    if (!onReorder) return
    const ids = sessions.map(s => s.sessionId)
    const idx = ids.indexOf(sessionId)
    if (idx === -1) return
    const target = idx + dir
    if (target < 0 || target >= ids.length) return
    // For insert-before semantics, swapping with the right neighbor means
    // inserting at (idx+2) so the dragged tab lands after the neighbor.
    const insertAt = dir > 0 ? idx + 2 : idx - 1
    const next = reorderTabs(ids, idx, insertAt)
    onReorder(next)
    const movedSession = sessions.find(s => s.sessionId === sessionId)
    if (movedSession) {
      const landed = next.indexOf(sessionId) + 1
      setReorderAnnouncement(
        `Dropped ${movedSession.name} at position ${landed} of ${next.length}.`
      )
    }
  }, [sessions, onReorder])

  return (
    <div className="session-bar" data-testid="session-bar">
      <div
        className="session-tabs"
        role="tablist"
        ref={tabListRef}
        // #9774 — a later key or pointer press in the tab bar means the person
        // moved on from a close they started. Capture phase: runs before the
        // tab's own handler, which re-arms for the press that starts a close.
        onKeyDownCapture={() => { pendingCloseFocusRef.current = null }}
        onPointerDownCapture={() => { pendingCloseFocusRef.current = null }}
      >
        {/* #5204 — pinned, session-independent Control Room tab. Rendered
            first so it sits at the left edge; not draggable / not renamable /
            not a drop target, and its close is always shown (exempt from the
            session close-confirmation). */}
        {controlRoom?.open && (
          <div
            className={`session-tab control-room-tab${controlRoom.active ? ' active' : ''}`}
            data-testid="control-room-tab"
            role="tab"
            aria-selected={controlRoom.active}
            tabIndex={0}
            onClick={() => { if (!controlRoom.active) controlRoom.onActivate() }}
            onKeyDown={e => {
              // Only act on key events that originate on the tab itself, not
              // ones bubbling up from the close × button — otherwise pressing
              // Enter/Space to close the tab would also re-activate it.
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                if (!controlRoom.active) controlRoom.onActivate()
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                // #5210 — mirror the session tabs' roving-tabindex arrow ladder
                // so a keyboard user who arrows onto the CR tab can arrow back
                // off it (it shares role="tab" with the session pills). Without
                // this, focus would be stranded here.
                e.preventDefault()
                const tabs = (e.currentTarget.parentElement as HTMLElement)?.querySelectorAll<HTMLElement>('[role="tab"]')
                if (!tabs) return
                const idx = Array.from(tabs).indexOf(e.currentTarget)
                const next = e.key === 'ArrowRight'
                  ? (idx + 1) % tabs.length
                  : (idx - 1 + tabs.length) % tabs.length
                tabs[next]?.focus()
              }
            }}
          >
            <span className="control-room-tab-icon" aria-hidden="true">⌘</span>
            <span className="tab-name">Control Room</span>
            <button
              className="tab-close"
              data-testid="control-room-tab-close"
              aria-label="Close Control Room"
              onClick={e => {
                e.stopPropagation()
                controlRoom.onClose()
              }}
              type="button"
            >
              &times;
            </button>
          </div>
        )}
        {sessions.map(session => {
          const isDragging = draggingId === session.sessionId
          const isDragOver = dragOverId === session.sessionId && draggingId !== null && draggingId !== session.sessionId
          const isLifted = keyboardLiftId === session.sessionId
          const reorderDisabled = !onReorder
          // #5204 — while the Control Room tab is the focused view, it is the
          // single selected tab in the tablist. Suppress the active session's
          // selected state so we never report two aria-selected tabs (and the
          // dual-active highlight) at once.
          const isActive = session.isActive && !controlRoom?.active
          return (
          <div
            key={session.sessionId}
            className={
              `session-tab${isActive ? ' active' : ''}` +
              `${session.starting ? ' starting' : ''}` +
              `${isDragging ? ' dragging' : ''}` +
              `${isDragOver ? ' drag-over' : ''}` +
              `${isLifted ? ' lifted' : ''}`
            }
            data-testid={`session-tab-${session.sessionId}`}
            role="tab"
            aria-selected={isActive}
            aria-disabled={session.starting ? true : undefined}
            // #4951 — aria-grabbed (and aria-dropeffect) were removed in
            // WAI-ARIA 1.1; the lift state is conveyed via the `lifted`
            // CSS class (visual) + the live-region announcement (SR).
            // aria-describedby points SR users at the hidden reorder hint
            // so they discover the Space / Arrow shortcut on focus.
            aria-describedby={reorderDisabled ? undefined : reorderHintId}
            tabIndex={0}
            // #9774 — the confirmation dialog takes focus off the tab and gives
            // it back on confirm or cancel; see pendingCloseFocusRef.
            onFocus={() => {
              const p = pendingCloseFocusRef.current
              if (p && p.id === session.sessionId) p.at = Date.now()
            }}
            // #4949 — surface the keyboard reorder ladder on the tab
            // itself. The `title` is hover-discoverable for mouse
            // users; `aria-keyshortcuts` is the canonical a11y
            // attribute for screen readers. Both stay omitted when
            // reorder is not wired (consumers that don't pass
            // onReorder shouldn't see a tooltip pointing at a no-op).
            // Each token in aria-keyshortcuts is space-separated per
            // the WAI-ARIA 1.2 spec; we list every key the keydown
            // ladder below actually consumes (Space + Shift+Space to
            // lift, Arrow keys to step, Enter/Escape to commit/cancel)
            // so the SR announcement matches the implementation. The
            // tooltip stays in lockstep so mouse + SR users see the
            // same ladder.
            // #9422 — the name is also here in full: a narrow strip shortens it with an ellipsis.
            title={reorderDisabled ? session.name : `${session.name} — Space (or Shift+Space) to reorder (Arrow Left/Right to move, Enter/Escape to commit/cancel)`}
            aria-keyshortcuts={reorderDisabled ? undefined : 'Space Shift+Space ArrowLeft ArrowRight Enter Escape'}
            // #4831 — native HTML5 DnD attributes. `draggable` is only enabled
            // when a reorder callback is wired (so consumers that don't opt
            // in don't get an unexpected interaction). Rename mode suppresses
            // dragging so the user can select text inside the input.
            draggable={!reorderDisabled && renamingId !== session.sessionId}
            onDragStart={e => {
              if (reorderDisabled) return
              setDraggingId(session.sessionId)
              // setData is required for Firefox to actually start the drag;
              // the payload isn't read on drop (we resolve from state).
              try { e.dataTransfer.setData('text/plain', session.sessionId) } catch { /* jsdom */ }
              if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
              // #4951 — narrate the pickup so SR users know the drag started.
              setReorderAnnouncement(
                `Picked up ${session.name}. Use Arrow Left or Arrow Right to move, Space or Enter to drop, Escape to cancel.`
              )
            }}
            onDragEnd={() => {
              setDraggingId(null)
              setDragOverId(null)
            }}
            onDragOver={e => {
              if (reorderDisabled || !draggingId || draggingId === session.sessionId) return
              // Calling preventDefault is what makes this element a valid
              // drop target — without it the drop event never fires.
              e.preventDefault()
              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
              if (dragOverId !== session.sessionId) {
                setDragOverId(session.sessionId)
                // #4951 — announce hover-over so SR users hear which tab
                // they're about to displace. We only announce on the FIRST
                // entry into a given target (not every dragover tick) by
                // guarding with the `dragOverId !== sessionId` check above.
                setReorderAnnouncement(`Over ${session.name}.`)
              }
            }}
            onDragLeave={e => {
              // #4946 — native dragleave fires when the cursor crosses into a
              // child element (status dot, cwd / model / provider chips, close
              // button), even though the user hasn't actually left the tab.
              // Without this guard the drop-target affordance flickers as the
              // cursor moves over inner chips. Skip the clear when relatedTarget
              // is still contained within this tab; only clear on a genuine
              // boundary exit (relatedTarget is null, the document, or another
              // tab / sibling element).
              const next = e.relatedTarget as Node | null
              if (next && e.currentTarget.contains(next)) return
              if (dragOverId === session.sessionId) setDragOverId(null)
            }}
            onDrop={e => {
              if (reorderDisabled || !draggingId) return
              e.preventDefault()
              emitReorder(draggingId, session.sessionId)
              setDraggingId(null)
              setDragOverId(null)
            }}
            onContextMenu={e => {
              // #7329 — leave the native text menu alone while this tab's
              // name is being edited.
              if (renamingId === session.sessionId) return
              e.preventDefault()
              // Focus the tab first so the menu's focus-return lands here.
              e.currentTarget.focus()
              setTabMenu({ sessionId: session.sessionId, x: e.clientX, y: e.clientY })
            }}
            // #9789 — the name span has `pointer-events: none` (so a press on it
            // is a press on the tab: it switches and drags), so a double-click
            // lands here, on the tab. Controls inside the tab (the close button,
            // the rename input) keep their own double-clicks.
            onDoubleClick={e => {
              if (renamingId === session.sessionId) return
              if (e.target instanceof Element && e.target.closest('button, input, a, [role="button"]')) return
              e.preventDefault()
              startRename(session)
            }}
            onClick={() => {
              // Use the CR-aware `isActive`: while the Control Room is the
              // focused view, even the underlying-active session should fire
              // onSwitch so clicking it returns from the CR to that session.
              // #8875 — a starting tab is not a way INTO its session, but the
              // underlying-active one (the creating client lands on its own
              // starting session) is still the way back out of the CR, so the
              // starting guard only applies to a session that is not active.
              if (!isActive && (session.isActive || !session.starting)) onSwitch(session.sessionId)
            }}
            onKeyDown={e => {
              // #9774 — a key bubbling up from a control inside the tab belongs
              // to that control. The rename input keeps its own handling. On
              // the close button, Enter and Space are the button's own click
              // (the tab must not preventDefault them or switch / lift), and a
              // close started that way is remembered for the focus landing;
              // every other key there behaves as it did before.
              const closeBtn = e.target instanceof Element ? e.target.closest('button.tab-close') : null
              const onCloseButton = e.target !== e.currentTarget && closeBtn !== null && e.currentTarget.contains(closeBtn)
              if (e.target !== e.currentTarget && !onCloseButton) return
              if (onCloseButton && (e.key === 'Enter' || e.key === ' ')) {
                pendingCloseFocusRef.current = { id: session.sessionId, at: Date.now() }
                return
              }
              if (renamingId === session.sessionId) return
              // #9774 — Delete on a focused tab starts the same close flow as
              // its close button (the optional Delete key of the WAI-ARIA tabs
              // pattern), for engines where the button is not a Tab stop. Only
              // for a closable tab, with no modifier, and not while the tab is
              // lifted for reorder. Focus is restored once the session is gone
              // (see the effect above); a cancelled confirmation returns focus
              // to this tab through the dialog's own focus restore.
              if (
                e.key === 'Delete' && showClose && keyboardLiftId !== session.sessionId &&
                !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
              ) {
                e.preventDefault()
                pendingCloseFocusRef.current = { id: session.sessionId, at: Date.now() }
                onClose(session.sessionId)
                restampCloseFocus(session.sessionId)
                return
              }
              // #7329 — keyboard route to the context menu (ContextMenu key /
              // Shift+F10). Not while the tab is lifted for reorder.
              if (isContextMenuKey(e) && keyboardLiftId !== session.sessionId) {
                e.preventDefault()
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                setTabMenu({ sessionId: session.sessionId, x: rect.left, y: rect.bottom })
                return
              }
              // #4831 — keyboard reorder ladder. Both Space (matches the
              // #4831 acceptance criteria + WAI-ARIA grid pattern) and
              // Shift+Space toggle "lift" mode when reorder is wired.
              // While lifted, ArrowLeft / ArrowRight step the tab, and
              // Enter / Space / Escape commit / cancel the lift.
              // When reorder is NOT wired (or while not lifted), plain
              // Space falls through to the tab-activate handler below so
              // role="tab" semantics are preserved; Enter always activates.
              if (e.key === ' ' && !reorderDisabled) {
                e.preventDefault()
                // #4951 — announce the lift / commit transitions in the
                // live region. Plain Space toggles the lift state, so the
                // narration depends on whether we're entering or leaving
                // reorder mode for THIS tab. On commit (toggling lift off)
                // we deliberately do NOT overwrite the live region — each
                // prior ArrowLeft / ArrowRight already pushed a precise
                // "Dropped X at position N of M" via `stepKeyboard`, and
                // that's the settled narration we want SR users to hear
                // (#4963 follow-up: a bare "Dropped X." here would clobber
                // the position information).
                setKeyboardLiftId(prev => {
                  if (prev === session.sessionId) {
                    return null
                  }
                  setReorderAnnouncement(
                    `Picked up ${session.name}. Use Arrow Left or Arrow Right to move, Space or Enter to drop, Escape to cancel.`
                  )
                  return session.sessionId
                })
                return
              }
              if (keyboardLiftId === session.sessionId) {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setKeyboardLiftId(null)
                  // #4951 — narrate cancel so SR users know nothing moved.
                  setReorderAnnouncement(`Cancelled reorder of ${session.name}.`)
                  return
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  setKeyboardLiftId(null)
                  // #4951 — Enter is the "commit" alias. Each prior
                  // ArrowLeft / ArrowRight already announced the new
                  // position via `stepKeyboard`'s inline
                  // `setReorderAnnouncement`, so we don't re-narrate
                  // the resting state here (that would risk reading a
                  // stale position if the parent has not yet
                  // propagated the new order back through the
                  // `sessions` prop). Leaving the last
                  // "Dropped X at position N of M" announcement in
                  // the live region is the settled narration.
                  return
                }
                if (e.key === 'ArrowRight') {
                  e.preventDefault()
                  stepKeyboard(session.sessionId, 1)
                  return
                }
                if (e.key === 'ArrowLeft') {
                  e.preventDefault()
                  stepKeyboard(session.sessionId, -1)
                  return
                }
                if (e.key === 'Home' || e.key === 'End') return
              }
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                if (!isActive && (session.isActive || !session.starting)) onSwitch(session.sessionId)
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
                e.preventDefault()
                const tabs = (e.currentTarget.parentElement as HTMLElement)?.querySelectorAll<HTMLElement>('[role="tab"]')
                if (!tabs) return
                const idx = Array.from(tabs).indexOf(e.currentTarget)
                const next = e.key === 'Home' ? 0
                  : e.key === 'End' ? tabs.length - 1
                  : e.key === 'ArrowRight' ? (idx + 1) % tabs.length
                  : (idx - 1 + tabs.length) % tabs.length
                tabs[next]?.focus()
              }
            }}
          >
            {(() => {
              const effectiveStatus = session.status ?? (session.isBusy ? 'working' : 'idle')
              // #4630 — the dot already had `title` for browser hover, but
              // screen readers ignore `title` on a bare span. `aria-label`
              // duplicates the same human-readable string so SR users hear
              // "session working" / "session idle" rather than nothing.
              // #4873 — the dot intentionally does NOT carry
              // `role="status"`. With N tabs and frequent busy/idle
              // churn from background agents, a polite live region per
              // tab would make the chat unusable on a screen reader.
              // aria-label keeps the dot discoverable on focus/hover
              // without flooding the SR queue.
              // #8875 — a starting tab reuses the sidebar's wording (#8872).
              const dotStatus = session.starting ? 'starting' : effectiveStatus
              const dotLabel = session.starting
                ? SESSION_STARTING_REASON
                : STATUS_LABELS[effectiveStatus]
              return (
                <DeclaredStatusDot
                  className={`tab-status-dot status-${dotStatus}`}
                  testId="status-dot"
                  observedLabel={dotLabel}
                  declaredStatus={session.declaredStatus}
                  lastActivityAt={session.lastActivityAt}
                  clientActivityAt={session.clientActivityAt}
                  working={effectiveStatus === 'working'}
                  backgroundStopped={session.backgroundStopped}
                />
              )
            })()}

            {/* #5667 / #5693 — unanswered permission prompt(s) waiting in this
                session. Shows the count when more than one is pending. */}
            {session.pendingPermission && (() => {
              const count = session.pendingPermissionCount ?? 1
              return (
                <span
                  className="tab-pending-permission"
                  data-testid="tab-pending-permission"
                  title={`${count} item${count === 1 ? '' : 's'} needing your attention`}
                  aria-label={`${count} item${count === 1 ? '' : 's'} needing your attention`}
                >
                  {count > 1 ? `!${count}` : '!'}
                </span>
              )
            })()}

            {renamingId === session.sessionId ? (
              <input
                ref={inputRef}
                className="tab-rename-input"
                value={renameValue}
                maxLength={SESSION_NAME_MAX_LENGTH}
                onChange={e => setRenameValue(e.target.value)}
                onKeyDown={e => {
                  // #8064 — don't let an IME composition's commit key
                  // (usually Enter) get read as "commit the rename".
                  // `keyCode === 229` is the Safari fallback for browsers
                  // that don't set `isComposing` reliably.
                  if (isImeComposing(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitRename(session.sessionId)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    cancelRename()
                  }
                }}
                onBlur={() => commitRename(session.sessionId)}
                onClick={e => e.stopPropagation()}
              />
            ) : (
              <span
                className="tab-name"
                title={RENAME_HINT}
              >
                {session.name}
              </span>
            )}

            {/* #4630 — cwd/model/provider chips had at most a `title` (and
                tab-model had nothing). Pair each with `aria-label` so the
                browser hover tooltip and the screen-reader announcement
                stay in lockstep. */}
            {/* #8222 — a starting session says so where its working directory
                would be: same slot, same type size, so the tab does not change
                height, and the chip is shown at phone width too (the cwd is not).
                aria-hidden: the tab's accessible name already carries the full
                sentence, from the status dot's label (read once, not twice). That label is
                the ONLY carrier of the reason for assistive technology (there is no
                description), so a change to the status dot must keep it. */}
            {session.starting ? (
              <span className="tab-starting" data-testid="tab-starting" aria-hidden="true">
                {SESSION_STARTING_TEXT}
              </span>
            ) : session.cwd && (
              <span
                className="tab-cwd"
                title={session.cwd}
                aria-label={`Working directory: ${session.cwd}`}
              >
                {repoDisplayName(session.cwd, session.repoCwd)}
              </span>
            )}

            {/* #9580: the active tab's model is named in the header's model
                button; repeating it here (as a bare alias like "sonnet") was a
                second, differently-spelled copy. Background tabs keep the chip. */}
            {session.model && !session.isActive && (
              <span
                className="tab-model"
                title={`Model: ${session.model}`}
                aria-label={`Model: ${session.model}`}
              >
                {shortenModel(session.model)}
              </span>
            )}

            {session.provider && (
              <span
                className="tab-provider"
                data-provider={getProviderInfo(session.provider).type}
                title={getProviderInfo(session.provider).tooltip}
                aria-label={getProviderInfo(session.provider).tooltip}
              >
                {shortenProvider(session.provider)}
              </span>
            )}

            {session.stdinForwardingDisabled && (
              <span
                className="tab-stdin-disabled-badge"
                data-testid="tab-stdin-disabled-badge"
                title="This session can no longer receive messages. Start a new session to continue."
                aria-label="This session can no longer receive messages"
              >
                Input lost
              </span>
            )}

            {showClose && (
              <button
                className="tab-close"
                data-testid="tab-close"
                aria-label={`Close session ${session.name}`}
                onClick={e => {
                  e.stopPropagation()
                  onClose(session.sessionId)
                  // A close started from the keyboard has a pending request; a
                  // mouse click does not (the press cleared it) and stays so.
                  restampCloseFocus(session.sessionId)
                }}
                type="button"
              >
                &times;
              </button>
            )}
          </div>
          )
        })}
      </div>

      <button
        className="btn-new-session"
        data-testid="new-session-btn"
        onClick={onNewSession}
        aria-label="Create new session"
        title="New session (Ctrl+N)"
        type="button"
      >
        +
      </button>

      {/* #5693 (PR-3) — aggregate "N pending" badge across all sessions. One
          place to see the total, and clicking it jumps to the next waiting
          session (cyclically) so prompts stay contained in their own tab while
          remaining one click away. */}
      {pendingPermissionTotal > 0 && (
        <button
          className="session-bar-pending-total"
          data-testid="pending-permission-total"
          onClick={onJumpToPending}
          aria-label={`${pendingPermissionTotal} item${pendingPermissionTotal === 1 ? '' : 's'} needing attention — go to the next`}
          title={`${pendingPermissionTotal} item${pendingPermissionTotal === 1 ? '' : 's'} needing attention — click to go to the next`}
          type="button"
        >
          <span aria-hidden="true">⚠ {pendingPermissionTotal} pending</span>
        </button>
      )}

      {/* #4951 — visually-hidden hint referenced via `aria-describedby`
          on each draggable tab. Renders unconditionally so the id stays
          stable; tabs only point at it when `onReorder` is wired. */}
      <span id={reorderHintId} style={SR_ONLY_STYLE}>
        Press Space to pick up this tab for reorder, then use Arrow Left or
        Arrow Right to move it. Press Space or Enter to drop, Escape to
        cancel.
      </span>

      {/* #4951 — polite live region that narrates drag-state transitions
          (pickup, hover-over, drop, cancel). Replaces the deprecated
          `aria-grabbed` attribute. `aria-atomic="true"` so the entire
          message is re-read on each change, not just the diff. */}
      <div
        data-testid="session-bar-reorder-announcer"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={SR_ONLY_STYLE}
      >
        {reorderAnnouncement}
      </div>

      {/* #7329 — position:fixed overlay, so the bar's overflow:hidden does
          not clip it. */}
      {tabMenu && (
        <SessionContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          items={tabMenuItems}
          onDismiss={dismissTabMenu}
        />
      )}
    </div>
  )
}
