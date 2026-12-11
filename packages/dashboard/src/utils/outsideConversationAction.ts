/**
 * #9649 — what activating a row for an outside conversation (a Claude
 * transcript or Codex thread on the daemon's machine) does.
 *
 * The server refuses to resume a conversation another app still has open, so a
 * row that carries an "Open in …" label opens the read-only transcript viewer
 * instead of sending a `resume_conversation` that is bound to fail. Any other
 * row resumes, as before. The sidebar and the Welcome screen share this one rule.
 */
import { conversationCanResume } from '../lib/conversation-provider'

export type OutsideConversationAction = 'view' | 'resume'

export function outsideConversationAction(row: { inUseLabel?: string | null; provider?: string | null }): OutsideConversationAction {
  // #7828: a conversation whose provider cannot be resumed from here is read-only too.
  return row.inUseLabel || !conversationCanResume(row.provider) ? 'view' : 'resume'
}

/**
 * Short visible cue for a row that opens the read-only viewer only because its
 * provider cannot be resumed from here. A row another app holds shows its own
 * "Open in …" label instead, so it gets no cue (null). Shared by the sidebar and
 * the Welcome screen.
 */
export function outsideConversationCue(row: { inUseLabel?: string | null; provider?: string | null }): string | null {
  return !row.inUseLabel && !conversationCanResume(row.provider) ? 'View only' : null
}
