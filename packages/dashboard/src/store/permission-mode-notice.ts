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
 * daemon's `session_action_ack` for that request releases it.
 *
 * Each pending notice belongs to its request id and expires after
 * `PERMISSION_MODE_NOTICE_BOUND_MS`. Switching sessions cancels them all.
 * Refusing one request leaves other presses pending; accepting one replaces
 * the displayed notice in daemon reply order. Broadcasts from the select or
 * another client cannot settle a cycle request.
 *
 * Shown notices replace the previous cycle notice instead of stacking.
 */

export const PERMISSION_MODE_NOTICE_BOUND_MS = 8000

interface PendingNotice {
  message: string
  armedAt: number
}

const pending = new Map<string, PendingNotice>()
let lastNoticeId: string | null = null

/** A press sent this request; show `message` if the daemon accepts it. */
export function armPermissionModeNotice(requestId: string, message: string, now: number = Date.now()): void {
  for (const [id, notice] of pending) {
    if (now - notice.armedAt > PERMISSION_MODE_NOTICE_BOUND_MS) pending.delete(id)
  }
  pending.set(requestId, { message, armedAt: now })
}

/** The change was not sent, was refused, or the session changed. */
export function cancelPermissionModeNotice(requestId?: string): void {
  if (requestId !== undefined) pending.delete(requestId)
  else pending.clear()
}

/** Whether a notice is waiting on the daemon (test seam). */
export function _testPermissionModeNoticePending(): boolean {
  return pending.size > 0
}

export interface PermissionModeNoticeSink {
  requestId: string
  /** The session the acceptance frame is for (frame sessionId, else active). */
  frameSessionId: string | null
  /** The session on screen now (named so it is not read as a store write). */
  viewedSessionId: string | null
  now?: number
  addInfoNotification: (message: string) => void
  /** Current notices, newest last, to find the id of the one just added. */
  getInfoNotifications: () => ReadonlyArray<{ id: string }>
  dismissInfoNotification: (id: string) => void
}

/**
 * The daemon acknowledged this request. Show its notice once on the session
 * still on screen and within its bound. The current optimistic mode may
 * already belong to a later press, so it cannot decide this request's outcome.
 */
export function settlePermissionModeNotice(s: PermissionModeNoticeSink): void {
  const p = pending.get(s.requestId)
  if (!p) return
  pending.delete(s.requestId)
  if (s.frameSessionId !== s.viewedSessionId) return
  if ((s.now ?? Date.now()) - p.armedAt > PERMISSION_MODE_NOTICE_BOUND_MS) return
  if (lastNoticeId !== null && s.getInfoNotifications().some(n => n.id === lastNoticeId)) {
    s.dismissInfoNotification(lastNoticeId)
  }
  s.addInfoNotification(p.message)
  const list = s.getInfoNotifications()
  lastNoticeId = list.length > 0 ? list[list.length - 1]!.id : null
}
