/**
 * permission-mode-notice — the status line the permission-mode cycle shows
 * ("Permission mode: Accept edits"), tied to the DAEMON accepting the change
 * rather than to the optimistic local write (#6761).
 *
 * `setPermissionMode` flips the mode locally before the daemon answers, and the
 * daemon refuses every non-Auto change while a turn is running
 * (PERMISSION_MODE_NOT_APPLIED), after which the client rolls the mode back. A
 * notice shown at press time would therefore be false in exactly the state the
 * key is most likely pressed in. So a press ARMS a pending notice and only the
 * daemon's `permission_mode_changed` frame for that session and mode releases it.
 *
 * The acceptance frame carries `{ sessionId, mode }` and no request id (the
 * daemon broadcasts it to the session), so the pending notice is tied to the
 * session (the active one: switching sessions cancels it) and the target mode,
 * and it expires after `PERMISSION_MODE_NOTICE_BOUND_MS`. Only one is pending
 * at a time: the latest press replaces the earlier one. A mode change that did
 * not come from the cycle (the select, another client) finds nothing armed for
 * its mode and shows nothing.
 *
 * Shown notices replace the previous cycle notice instead of stacking.
 */

export const PERMISSION_MODE_NOTICE_BOUND_MS = 8000

interface PendingNotice {
  mode: string
  message: string
  armedAt: number
}

let pending: PendingNotice | null = null
let lastNoticeId: string | null = null

/** A press sent `mode`; show `message` if the daemon accepts it. */
export function armPermissionModeNotice(mode: string, message: string, now: number = Date.now()): void {
  pending = { mode, message, armedAt: now }
}

/** The change was not sent, was refused, or the session changed. */
export function cancelPermissionModeNotice(): void {
  pending = null
}

/** Whether a notice is waiting on the daemon (test seam). */
export function _testPermissionModeNoticePending(): boolean {
  return pending !== null
}

export interface PermissionModeNoticeSink {
  /** The session the acceptance frame is for (frame sessionId, else active). */
  frameSessionId: string | null
  /** The session on screen now (named so it is not read as a store write). */
  viewedSessionId: string | null
  /** Mode the daemon reports. */
  mode: string | null | undefined
  now?: number
  addInfoNotification: (message: string) => void
  /** Current notices, newest last, to find the id of the one just added. */
  getInfoNotifications: () => ReadonlyArray<{ id: string }>
  dismissInfoNotification: (id: string) => void
}

/**
 * The daemon accepted a mode change. Show the armed notice once if it is for
 * this mode, on the session still on screen, and not past its bound.
 */
export function settlePermissionModeNotice(s: PermissionModeNoticeSink): void {
  const p = pending
  if (!p || p.mode !== s.mode) return
  pending = null
  if (s.frameSessionId !== s.viewedSessionId) return
  if ((s.now ?? Date.now()) - p.armedAt > PERMISSION_MODE_NOTICE_BOUND_MS) return
  if (lastNoticeId !== null && s.getInfoNotifications().some(n => n.id === lastNoticeId)) {
    s.dismissInfoNotification(lastNoticeId)
  }
  s.addInfoNotification(p.message)
  const list = s.getInfoNotifications()
  lastNoticeId = list.length > 0 ? list[list.length - 1]!.id : null
}
