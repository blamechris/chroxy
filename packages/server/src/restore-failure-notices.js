/**
 * #9927 — the restore-failure notices a connecting client is sent.
 *
 * Every connect used to send one `session_restore_failed` frame per parked failed
 * restore (27 on one daemon). The phone renders each as its own banner and keeps
 * the last 10, so the notices came back on every reconnect and most were never
 * visible. A connecting client now gets AT MOST ONE frame: the failure itself when
 * there is one, or a single summary frame when there are several.
 *
 * The summary is a `session_restore_failed` frame on purpose: an installed app
 * renders it with no update as "Failed to restore 27 sessions: <reason>". Its
 * `sessionId` is a stable digest of the failures it stands for, so the phone's
 * existing per-device dismissal (keyed by session id and text) holds across
 * reconnects and lapses as soon as the set of failures changes. It is never a
 * real session id (the `restore-summary-` prefix is not hex) and carries no cwd.
 *
 * The caller decides which failures a client may see before calling this (a
 * session-bound client only ever sees its own session's failure, so it is never
 * sent a summary).
 */
import { createHash } from 'node:crypto'

/** `errorCode` of the summary frame, so a newer client can tell it from a single failure. */
export const RESTORE_SUMMARY_ERROR_CODE = 'RESTORE_FAILURES_SUMMARY'
/** Prefix of the summary frame's synthetic `sessionId`. */
export const RESTORE_SUMMARY_ID_PREFIX = 'restore-summary-'

/** The per-failure frame (the shape `session_restore_failed` has always had). */
export function restoreFailedFrame(failed) {
  return {
    type: 'session_restore_failed',
    sessionId: failed.sessionId,
    name: failed.name,
    provider: failed.provider,
    agentConnection: failed.agentConnection,
    cwd: failed.cwd,
    model: failed.model,
    permissionMode: failed.permissionMode,
    errorCode: failed.errorCode,
    errorMessage: failed.errorMessage,
    originalHistoryPreserved: true,
    historyLength: failed.historyLength,
  }
}

/** One frame standing for two or more failures. */
export function restoreFailureSummaryFrame(failures) {
  const identity = failures.map((f) => String(f.failureId || f.sessionId)).sort().join('\n')
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 32)
  const providers = new Set(failures.map((f) => f.provider))
  const reasons = new Set(failures.map((f) => String(f.errorMessage ?? '').replace(/[.\s]+$/, '')))
  const [onlyReason] = reasons
  const shared = reasons.size === 1 && onlyReason ? `${onlyReason}. ` : ''
  return {
    type: 'session_restore_failed',
    sessionId: `${RESTORE_SUMMARY_ID_PREFIX}${digest}`,
    name: `${failures.length} sessions`,
    provider: providers.size === 1 ? String([...providers][0]) : 'multiple',
    errorCode: RESTORE_SUMMARY_ERROR_CODE,
    errorMessage: `${shared}Their history is kept. Review them under Failed restores in the dashboard's Control Room.`,
    originalHistoryPreserved: true,
  }
}

/**
 * The frames for one connect: none, the single failure, or one summary.
 * @param {Array<object>} failures - the failures this client may see, unacknowledged
 * @returns {Array<object>}
 */
export function restoreFailureNoticeFrames(failures) {
  if (failures.length > 1) return [restoreFailureSummaryFrame(failures)]
  return failures.map(restoreFailedFrame)
}
