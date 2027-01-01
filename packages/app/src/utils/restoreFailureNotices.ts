import type { ServerError } from '../store/types';

/** Only the wire code identifies a snapshot; a session's name is arbitrary text. */
export function isRestoreFailureSummary(error: ServerError): boolean {
  return error.errorCode === 'RESTORE_FAILURES_SUMMARY';
}

/** The ten-entry display ring holds at most one server summary snapshot. */
export function appendServerError(errors: readonly ServerError[], error: ServerError): ServerError[] {
  if (isRestoreFailureSummary(error)) {
    const previous = errors.find(isRestoreFailureSummary);
    // Reconnect replay is the same notice, including its first arrival and local id.
    if (previous && previous.sessionId === error.sessionId && previous.message === error.message) return [...errors];
    return [...errors.filter((e) => !isRestoreFailureSummary(e)), error].slice(-10);
  }
  return [...errors, error].slice(-10);
}
