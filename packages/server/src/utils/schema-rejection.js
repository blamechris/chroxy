/**
 * Human-readable reason for a client message the schema check rejected (#9785).
 *
 * Built only from field names and the schema library's own messages, so a value
 * the client sent is never echoed back. Two issue kinds are the exception to
 * "the library's own message": an unrecognized key carries the key the client
 * sent in its text, and an invalid-key issue carries the offending key, so
 * those get a fixed sentence instead. Path segments are likewise client text
 * where the schema is a record, so a segment that is not a short identifier is
 * left out of the field name.
 */

export const MAX_REJECTION_ISSUES = 3
export const MAX_REJECTION_MESSAGE_LENGTH = 300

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
    return 'unknown message type'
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
