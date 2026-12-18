/**
 * #9808 — the one line a claude-sdk session hands its model after a turn that
 * ended with background subagents or background shells still running.
 *
 * On that provider background work cannot outlive the turn that started it: the
 * turn's end stops it (sdk-session.js, `background_task_ended_with_turn`). The
 * stop used to reach clients only; the model was never told, nothing resumed the
 * session, and it sat idle while its own declared status still read `running`.
 * This line is the daemon telling the model, once, as one daemon-authored turn.
 *
 * The text names what was stopped (kind and description of each) and says what to
 * do. Descriptions are model-authored (a shell's description is its command line),
 * so each is redacted and clipped here; the whole line is also scrubbed and capped
 * by `sanitizeWakeText` on its way through the turn-input seam, which would cut
 * the END of an over-long line, so the budget below keeps the instruction clear
 * of that cap.
 */

import { redactBounded } from './redaction.js'
import { MAX_WAKE_TEXT_CHARS, sanitizeWakeText } from './session-wake.js'

/** How many stopped items are named; the rest are counted. */
export const MAX_NAMED_STOPPED_ITEMS = 3

/** How much of each description is shown. */
export const MAX_STOPPED_DESCRIPTION_CHARS = 50

/** Prefix of the daemon-minted message id; it never leaves the daemon. */
export const BACKGROUND_STOP_FOLLOWUP_ID_PREFIX = 'chroxy-bg-stop-'

const LEAD = 'Background work does not survive a turn in this session, and your last turn ended with some still running, so it was stopped:'
const TAIL = 'If it still matters, run it in the foreground now and wait for it inside the turn.'

function describeItem({ kind, description, stopped }) {
  const clean = redactBounded(typeof description === 'string' ? description : '', 512)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/"/g, "'")
    .trim()
  const shown = clean.length > MAX_STOPPED_DESCRIPTION_CHARS
    ? `${clean.slice(0, MAX_STOPPED_DESCRIPTION_CHARS - 1)}…`
    : clean
  const named = shown.length > 0 ? `${kind} "${shown}"` : kind
  return stopped === false ? `${named} (stop not confirmed)` : named
}

/**
 * @param {Array<{ kind: 'subagent'|'shell', description: string, stopped: boolean }>} items
 * @returns {string} one line, or '' when there is nothing to say
 */
export function buildBackgroundStopFollowupText(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const named = items.slice(0, MAX_NAMED_STOPPED_ITEMS).map(describeItem)
  const more = items.length - named.length
  const list = `${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}.`
  const text = sanitizeWakeText(`${LEAD} ${list} ${TAIL}`)
  // sanitizeWakeText cuts the end of a line past its cap; the instruction is the
  // part that must survive, so a line that would be cut is not sent.
  return text.length < MAX_WAKE_TEXT_CHARS && text.endsWith(TAIL) ? text : ''
}
