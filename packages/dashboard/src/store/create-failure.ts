/**
 * #9740 -- which refusal belongs to which `create_session`.
 *
 * The notice list (`serverErrors`) is shared with client-side warnings and with
 * every other refusal, so the create dialog never reads its failure off it. The
 * store keeps this client's recent create ids, the ones still unanswered, and
 * the refusals attributed to them; the dialog asks `findCreateFailure` for the
 * one that is about the create it sent.
 *
 * A refusal is attributed in one of two ways:
 *  - it echoes the id of one of this client's creates (the daemon does, on every
 *    refusal from the create handler);
 *  - it is a daemon frame with no request id and no session id that arrives while
 *    a create is unanswered: a create the daemon's schema check rejects is answered
 *    with an id-less `error`, a handler throw with an id-less `server_error`, and
 *    a daemon older than the id echo sends an id-less `session_error`.
 * The fallback can still mistake an unrelated daemon-wide error with no ids that
 * arrives during a create for that create's failure; that is the accepted trade.
 * Client-side notices never pass through here.
 */

/** Keep eight recent creates, plus at most one pinned dialog create. */
export const CREATE_WINDOW = 8

export interface CreateFailure {
  /** The creates this refusal can be about: its echoed id, or every unanswered one. */
  ids: string[]
  message: string
  /** An id-less error can inform the dialog, but cannot confirm a specific refusal. */
  inferred?: boolean
}

export interface CreateTrackingState {
  createDialogId: string | null
  createRecentIds: string[]
  createInFlight: string[]
  createConfirmedSessions: Record<string, string>
  createFailures: CreateFailure[]
}

/** The tracking fields of a store state; a partial state (a test double) reads as empty. */
function tracked(state: Partial<CreateTrackingState>): CreateTrackingState {
  return {
    createDialogId: state.createDialogId ?? null,
    createRecentIds: state.createRecentIds ?? [],
    createInFlight: state.createInFlight ?? [],
    createConfirmedSessions: state.createConfirmedSessions ?? {},
    createFailures: state.createFailures ?? [],
  }
}

const keepWithDialog = <T,>(list: T[], isDialog: (entry: T) => boolean): T[] => [
  ...list.filter(isDialog).slice(-1),
  ...list.filter((entry) => !isDialog(entry)).slice(-CREATE_WINDOW),
]

/** State after a create with `id` went on the wire. */
export function afterCreateSent(current: Partial<CreateTrackingState>, id: string): CreateTrackingState {
  const state = tracked(current)
  const createRecentIds = keepWithDialog([...state.createRecentIds, id], (entry) => entry === state.createDialogId)
  return {
    createDialogId: state.createDialogId,
    createRecentIds,
    createInFlight: [...state.createInFlight, id].filter((entry) => createRecentIds.includes(entry)),
    createConfirmedSessions: Object.fromEntries(Object.entries(state.createConfirmedSessions).filter(([requestId]) => createRecentIds.includes(requestId))),
    // Refusals about creates that have aged out of the window are dropped.
    createFailures: state.createFailures.filter((f) => f.ids.some((x) => createRecentIds.includes(x))),
  }
}

/** State after the daemon confirmed the create with `id` and named its session (its `session_switched` echoed it). */
export function afterCreateConfirmed(current: Partial<CreateTrackingState>, id: string, sessionId: string): Partial<CreateTrackingState> | null {
  const state = tracked(current)
  // An id-less daemon error may already have ended "in flight". The echoed
  // success still confirms this client's create, independently of that error.
  if (!state.createRecentIds.includes(id)) return null
  return {
    createInFlight: state.createInFlight.filter((x) => x !== id),
    createConfirmedSessions: { ...state.createConfirmedSessions, [id]: sessionId },
  }
}

/**
 * What a refusal frame changes, or null when it is not about a create.
 * `message` is the text the toast shows for the frame; `isError` is false for a
 * warning or info frame, which is never a failure.
 */
export function afterRefusalFrame(
  current: Partial<CreateTrackingState>,
  frame: { requestId?: unknown; sessionId?: unknown },
  message: string,
  isError: boolean,
): Partial<CreateTrackingState> | null {
  const state = tracked(current)
  if (!isError || !message) return null
  if (frame.requestId !== undefined && frame.requestId !== null) {
    const id = frame.requestId
    // Names a request: it is ours only when it is the id of one of our creates.
    if (typeof id !== 'string' || !state.createRecentIds.includes(id)) return null
    return {
      createInFlight: state.createInFlight.filter((x) => x !== id),
      createFailures: keepWithDialog([...state.createFailures, { ids: [id], message }], (failure) => failure.ids.includes(state.createDialogId ?? '')),
    }
  }
  // About an existing session, not a create.
  if (frame.sessionId !== undefined && frame.sessionId !== null) return null
  if (state.createInFlight.length === 0) return null
  return {
    createInFlight: [],
    createFailures: keepWithDialog([...state.createFailures, { ids: [...state.createInFlight], message, inferred: true }], (failure) => failure.ids.includes(state.createDialogId ?? '')),
  }
}

/** The refusal text for the create with `id`, if one was recorded. */
export function findCreateFailure(failures: CreateFailure[], id: string | null): string | null {
  if (!id) return null
  for (let i = failures.length - 1; i >= 0; i--) {
    const f = failures[i]
    if (f && f.ids.includes(id)) return f.message
  }
  return null
}
