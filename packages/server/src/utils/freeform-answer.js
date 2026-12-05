/**
 * #9531: the text an agent should receive for an AskUserQuestion answer.
 *
 * Clients send an "Other" answer as `{ answer: <otherLabel>, freeformText:
 * <typed> }` (#4651), and the WS handler forwards `freeformText` as
 * `opts.freeformText`. Only the claude-tui form driver needs the label as well,
 * because it selects the Other row before typing. Every other provider answers
 * with a single string, and that string must be what the person typed, not the
 * label "Other".
 *
 * @param {string} text - the `answer` field from the wire
 * @param {{ freeformText?: unknown }} [opts]
 * @returns {string} `opts.freeformText` when it is a non-empty string, else `text`
 */
export function freeformAnswerText(text, opts) {
  const typed = opts?.freeformText
  return typeof typed === 'string' && typed.length > 0 ? typed : text
}
