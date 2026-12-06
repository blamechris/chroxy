/** Longest tab label a taken-over session gets; the app truncates further to fit. */
export const TAKEOVER_NAME_MAX = 40

/** Derived text only: control characters out, whitespace flattened, bounded by code points. */
function clean(text) {
  if (typeof text !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!flat) return null
  const chars = Array.from(flat)
  return chars.length > TAKEOVER_NAME_MAX ? `${chars.slice(0, TAKEOVER_NAME_MAX - 1).join('').trimEnd()}…` : flat
}

/** First user prompt of a transcript slice (`entries` oldest first), or null. */
export function firstPromptOf(entries) {
  if (!Array.isArray(entries)) return null
  const first = entries.find((e) => e && e.type === 'user_input' && typeof e.content === 'string' && e.content.trim())
  return first ? first.content : null
}

/**
 * Name for a session taken over from outside Chroxy. Tabs read as the
 * conversation they are: the client's name, else the first prompt, else the
 * thread's own title/preview, else the folder, and only then the generic word.
 */
export function deriveTakeoverName({ explicit, firstPrompt, preview, cwd } = {}) {
  // A name the client chose is used as sent; only derived names are cleaned and bounded.
  const chosen = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : null
  return chosen
    ?? clean(firstPrompt)
    ?? clean(preview)
    ?? clean(cwd ? String(cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop() : null)
    ?? 'Resumed'
}
