import { redactBounded } from './redaction.js'

export const NEUTRAL_SESSION_NAME = 'Session'

/** Session names are current-state metadata. Unknown provenance uses the neutral label. */
export function principalSessionName(entry) {
  if (!['declared', 'explicit', 'project', 'default'].includes(entry?.nameOrigin)) return NEUTRAL_SESSION_NAME
  return typeof entry.name === 'string' ? redactBounded(entry.name, 200) : null
}

/** Rebuild session-name metadata without sharing or changing the source event. */
export function projectPrincipalSessionNames(data, name = NEUTRAL_SESSION_NAME) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data
  const out = { ...data }
  for (const key of ['name', 'sessionName']) {
    if (Object.hasOwn(out, key)) out[key] = name
  }
  return out
}
