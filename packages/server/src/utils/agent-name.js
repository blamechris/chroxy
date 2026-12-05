/**
 * #9533: the agent name a push notification shows, taken from the session's
 * provider. Push text used to say "Claude" for every provider, so a question
 * from a Codex session read as one from Claude.
 *
 * Uses the provider class's own `displayLabel` (the runtime driver's, as a live
 * session reports it) with its trailing parenthetical dropped, so
 * "OpenAI Codex (app-server)" becomes "OpenAI Codex" and "Claude Code (SDK)"
 * becomes "Claude Code". Reads only the session object, never the provider
 * registry, so this module has no import that could form a cycle.
 *
 * @param {{ session?: object } | null | undefined} entry - a SessionManager entry
 * @param {string} [fallback] - the name to use when the entry has no label
 * @returns {string}
 */
export function agentNameForSession(entry, fallback = 'The agent') {
  const label = entry?.session?.constructor?.displayLabel
  if (typeof label !== 'string') return fallback
  const short = label.replace(/\s*\([^)]*\)\s*$/, '').trim()
  return short.length > 0 ? short : fallback
}
