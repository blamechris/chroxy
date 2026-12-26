/**
 * Normalise a configured session cap. A positive finite number is a cap, as is a
 * string of plain decimal digits (`"12"`, which can only arrive from direct
 * construction or an environment value before parsing: a string in config.json is
 * rejected at startup by the CLI's type check). Anything else (undefined, null, 0,
 * "0", Infinity, NaN, negative, any other string such as `"1e2"`, `"0x10"`, `"2.5"`,
 * and non-numbers) means "no limit" and is represented as `null`, so no Infinity
 * ever reaches JSON or a log line.
 * @param {*} value
 * @returns {number|null}
 */
export function normalizeSessionLimit(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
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
