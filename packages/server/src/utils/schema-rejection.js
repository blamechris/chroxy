/**
 * Human-readable reason for a client message the schema check rejected (#9785).
 * The frame goes only to the authenticated client that sent the message.
 *
 * Built from field names and the schema library's own messages. What this
 * guarantees: an unrecognized key and an invalid key are replaced by a fixed
 * sentence, a record key that is not a short identifier is left out of the
 * field name, and a wrong-typed or oversized value is never echoed because the
 * library names types and limits, not values.
 *
 * What it does not guarantee: a custom check's own sentence is used as written,
 * and one of them (the duplicate context item check) names the repeated item id
 * the client sent, which is bounded to 128 characters of letters, digits, `_`
 * and `-`. An identifier-shaped record key of up to 40 characters also stays
 * in the field name.
 */

export const MAX_REJECTION_ISSUES = 3
export const MAX_REJECTION_MESSAGE_LENGTH = 300

// An identifier-shaped key is kept on purpose: it makes the field name useful, and the
// text returns only to the client that sent it.
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/

function fieldName(path) {
  if (!Array.isArray(path)) return ''
  let out = ''
  for (const seg of path) {
    if (typeof seg === 'number') {
      out += `[${seg}]`
    } else if (typeof seg === 'string' && SAFE_SEGMENT.test(seg)) {
      out += out ? `.${seg}` : seg
    }
  }
  return out
}

function issueText(issue) {
  if (issue.code === 'unrecognized_keys') return 'unrecognized field'
  if (issue.code === 'invalid_key') return 'invalid key'
  // The discriminator's message lists every message type the daemon knows.
  if (issue.code === 'invalid_union' && Array.isArray(issue.path) && issue.path[issue.path.length - 1] === 'type') {
    return 'missing or unknown message type'
  }
  return typeof issue.message === 'string' ? issue.message : 'invalid value'
}

/**
 * @param {Array<{ path?: unknown[], message?: string, code?: string }>} issues
 * @returns {string} e.g. `name: Too big: expected string to have <=200 characters`
 */
export function describeSchemaRejection(issues) {
  const list = Array.isArray(issues) ? issues : []
  const parts = list.slice(0, MAX_REJECTION_ISSUES).map((issue) => {
    const field = fieldName(issue && issue.path)
    const text = issueText(issue || {})
    return field ? `${field}: ${text}` : text
  })
  let out = parts.join('; ')
  if (list.length > MAX_REJECTION_ISSUES) out += `; and ${list.length - MAX_REJECTION_ISSUES} more`
  if (!out) out = 'Message failed validation'
  if (out.length > MAX_REJECTION_MESSAGE_LENGTH) out = `${out.slice(0, MAX_REJECTION_MESSAGE_LENGTH - 3)}...`
  return out
}
