/**
 * Normalise a configured session cap. A positive finite number is a cap; anything
 * else (undefined, null, 0, Infinity, NaN, negative, non-number) means "no limit"
 * and is represented as `null`, so no Infinity ever reaches JSON or a log line.
 * @param {*} value
 * @returns {number|null}
 */
export function normalizeSessionLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** `(3/5)` with a cap, `(3)` without one. */
export function formatSessionCount(size, limit) {
  return limit == null ? `(${size})` : `(${size}/${limit})`
}
