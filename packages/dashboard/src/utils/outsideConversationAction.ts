/**
 * #9649 — what activating a row for an outside conversation (a Claude
 * transcript or Codex thread on the daemon's machine) does.
 *
 * The server refuses to resume a conversation another app still has open, so a
 * row that carries an "Open in …" label opens the read-only transcript viewer
 * instead of sending a `resume_conversation` that is bound to fail. Any other
 * row resumes, as before. The sidebar and the Welcome screen share this one rule.
 */
export type OutsideConversationAction = 'view' | 'resume'

export function outsideConversationAction(row: { inUseLabel?: string | null }): OutsideConversationAction {
  return row.inUseLabel ? 'view' : 'resume'
}
