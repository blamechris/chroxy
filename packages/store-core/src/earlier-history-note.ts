/**
 * The two notes around a taken-over conversation's earlier turns (#9541).
 *
 * The server seeds a resumed Claude conversation's session with a leading note
 * ("Earlier in this conversation ...") and a trailing one ("Taken over in Chroxy.
 * New turns follow."), as `system` rows tagged `subtype: 'earlier_history'`. A bare
 * `system` row belongs to the System tab, away from the turns it brackets, and
 * when the earlier turns could not be loaded the note is the only thing the
 * conversation holds -- so these rows, and only these, are shown in the chat flow.
 *
 * One predicate for both clients and for the System-tab selector, so the chat
 * pipeline, mobile's own chat filter and the System tab cannot disagree.
 */
import type { ChatMessage } from './types'

/** Test id both clients put on the note, so one smoke script drives either. */
export const EARLIER_HISTORY_NOTE_TESTID = 'earlier-history-note'

/** True for a `system` row the server tagged as an earlier-history note. */
export function isEarlierHistoryNote(m: ChatMessage): boolean {
  return m.type === 'system' && m.earlierHistory === true
}
