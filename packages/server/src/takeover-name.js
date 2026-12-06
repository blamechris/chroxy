import { basename } from 'path'

/** Longest tab label a taken-over session gets; the app truncates further to fit. */
export const TAKEOVER_NAME_MAX = 40

function clean(text) {
  if (typeof text !== 'string') return null
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return null
  return flat.length > TAKEOVER_NAME_MAX ? `${flat.slice(0, TAKEOVER_NAME_MAX - 1).trimEnd()}…` : flat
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
  return clean(explicit)
    ?? clean(firstPrompt)
    ?? clean(preview)
    ?? clean(cwd ? basename(String(cwd).replace(/[\\/]+$/, '')) : null)
    ?? 'Resumed'
}
