/**
 * Normalise a configured session cap. A positive finite number is a cap, as is a
 * string holding one (`"12"`, from a hand-edited config); anything else (undefined,
 * null, 0, "0", Infinity, NaN, negative, other strings and non-numbers) means "no
 * limit" and is represented as `null`, so no Infinity ever reaches JSON or a log line.
 * @param {*} value
 * @returns {number|null}
 */
export function normalizeSessionLimit(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null
}

/** The count without the parentheses: `3` with no cap, `3/5` with one. */
export function formatSessionCountBare(size, limit) {
  return limit == null ? `${size}` : `${size}/${limit}`
}

/** `(3/5)` with a cap, `(3)` without one. */
export function formatSessionCount(size, limit) {
  return limit == null ? `(${size})` : `(${size}/${limit})`
}
