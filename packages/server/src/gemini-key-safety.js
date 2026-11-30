/**
 * Keeps the configured Gemini API key out of anything that leaves the provider
 * (turn-error text, logs, model-discovery diagnostics).
 *
 * Two jobs, shared by the request shim and the model-discovery probe:
 *   1. refuse a credential Node's header validation would reject, with a FIXED
 *      message (the runtime's own rejection quotes the whole header value);
 *   2. remove the configured value from an error by exact match, then apply the
 *      shared pattern redaction on top.
 */

import { redactBounded } from './redaction.js'

export const GEMINI_KEY_HEADER_UNSAFE_MESSAGE =
  'The Gemini API key contains characters that cannot be sent in a request header; re-enter it.'

const REDACTED = '[REDACTED]'
const ERROR_TEXT_MAX = 1000

// The same set Node's fetch accepts in a header value: HTAB, printable ASCII, and
// Latin-1 (0x80-0xFF). Anything else (CR, LF, NUL, other controls, DEL, code points
// above 0xFF) makes the request throw an exception that quotes the value.
const HEADER_VALUE_UNSAFE = /[^\t\x20-\x7e\x80-\xff]/

export const GEMINI_MALFORMED_JSON_MESSAGE = 'Gemini returned malformed JSON'

/**
 * The key as fetch will send it: fetch trims leading and trailing HTTP whitespace
 * (SP, HTAB, CR, LF) from a header value before validating it, so the key is
 * normalized the same way once, and the normalized form is what is validated and sent.
 */
export function normalizeGeminiKey(key) {
  if (typeof key !== 'string') return key
  // A linear scan from both ends: an anchored-alternation regex retries from every
  // position of an interior whitespace run (quadratic).
  const ws = (c) => c === 32 || c === 9 || c === 13 || c === 10
  let start = 0
  let end = key.length
  while (start < end && ws(key.charCodeAt(start))) start++
  while (end > start && ws(key.charCodeAt(end - 1))) end--
  return start === 0 && end === key.length ? key : key.slice(start, end)
}

/** Longest key (after normalization) that is sent. Real keys are about 40 characters. */
export const GEMINI_KEY_MAX_LENGTH = 1024

export const GEMINI_KEY_TOO_LONG_MESSAGE =
  'The Gemini API key is longer than the supported maximum; re-enter it.'

export const GEMINI_DETAILS_WITHHELD_MESSAGE = 'Gemini request failed; details withheld'

/** Why `key` cannot be used, as an error code, or null when it can. */
export function geminiKeyProblem(key) {
  const k = normalizeGeminiKey(key)
  if (typeof k !== 'string' || k.length === 0 || HEADER_VALUE_UNSAFE.test(k)) return 'GEMINI_KEY_HEADER_UNSAFE'
  if (k.length > GEMINI_KEY_MAX_LENGTH) return 'GEMINI_KEY_TOO_LONG'
  return null
}

/** True when `key`, as normalized, can be sent: header-safe and within the length cap. */
export function isHeaderSafeGeminiKey(key) {
  return geminiKeyProblem(key) === null
}

/**
 * Replace a JSON parse diagnostic (Node quotes a clipped part of the malformed
 * input in `SyntaxError.message`, which can be a key fragment) with a fixed message.
 * Other errors pass through unchanged.
 */
export function withoutParseDiagnostic(err) {
  if (err?.name === 'SyntaxError') return new Error(GEMINI_MALFORMED_JSON_MESSAGE)
  return err
}

/** Throw the fixed refusal when `key` is not header-safe. Never includes the value. */
export function assertHeaderSafeGeminiKey(key) {
  const code = geminiKeyProblem(key)
  if (code) {
    const err = new Error(code === 'GEMINI_KEY_TOO_LONG' ? GEMINI_KEY_TOO_LONG_MESSAGE : GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    err.code = code
    throw err
  }
}

const escapeRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Percent escapes of the key are matched case-insensitively; its own literal
// characters stay case-sensitive.
function percentPattern(enc) {
  return enc
    .split(/(%[0-9a-fA-F]{2})/)
    .map((part, i) => (i % 2 === 1
      ? part.replace(/[a-fA-F]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)
      : escapeRegex(part)))
    .join('')
}

// Encoded forms are only worth matching for a key long enough to be distinctive.
const MIN_ENCODED_LENGTH = 8

/** Literal spellings of the key: raw, trimmed, and base64 / base64url of each. */
function literalForms(key) {
  const forms = new Set()
  for (const k of new Set([key, normalizeGeminiKey(key)])) {
    if (k.length === 0) continue
    forms.add(k)
    for (const enc of ['utf8', 'latin1']) {
      const b64 = Buffer.from(k, enc).toString('base64')
      const url = Buffer.from(k, enc).toString('base64url')
      for (const f of [b64, b64.replace(/=+$/, ''), url]) {
        if (f.length >= MIN_ENCODED_LENGTH) forms.add(f)
      }
    }
  }
  return forms
}

function keyMatchers(key) {
  if (typeof key !== 'string' || key.length === 0) return []
  const literals = literalForms(key)
  const patterns = new Map()
  for (const k of new Set([key, normalizeGeminiKey(key)])) {
    if (k.length === 0) continue
    // A lone surrogate makes encodeURIComponent throw; the other forms still apply.
    try {
      const enc = encodeURIComponent(k)
      if (enc !== k) patterns.set(enc, percentPattern(enc))
    } catch { /* malformed UTF-16: skip the percent-encoded form */ }
    const json = JSON.stringify(k).slice(1, -1)
    if (json !== k && json.length > 0) literals.add(json)
  }
  return [
    ...[...literals].map((l) => ({ len: l.length, apply: (t) => t.split(l).join(REDACTED) })),
    ...[...patterns.entries()].map(([form, pat]) => {
      const re = new RegExp(pat, 'g')
      return { len: form.length, apply: (t) => t.replace(re, REDACTED) }
    }),
  ].sort((x, y) => y.len - x.len)
}

const percentDecodeOnce = (t) => t.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
  try { return decodeURIComponent(run) } catch { return run }
})
const unicodeDecode = (t) => t.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
const plusToSpace = (t) => t.replace(/\+/g, ' ')

/**
 * True when a decoded reading of `text` contains the key: one or two passes of
 * percent-decoding (catches fully-encoded and double-encoded forms), literal \uXXXX
 * escapes, and `+` read as a space (form encoding), alone and combined. Mapping a
 * hit back to offsets in the original is error-prone, so a hit withholds the whole
 * message instead.
 */
function decodedCopiesHoldKey(text, key) {
  const needles = [...literalForms(key)]
  if (needles.length === 0) return false
  const pass1 = percentDecodeOnce(text)
  const pass2 = percentDecodeOnce(pass1)
  const seen = new Set()
  for (const base of [text, pass1, pass2]) {
    for (const v of [base, unicodeDecode(base), plusToSpace(base), plusToSpace(unicodeDecode(base))]) {
      if (v === text || seen.has(v)) continue
      seen.add(v)
      if (needles.some((n) => v.includes(n))) return true
    }
  }
  return false
}

/**
 * Remove every occurrence of the configured key (raw and fetch-normalized forms, plus
 * its URL-encoded, JSON-escaped and base64 forms, percent escapes matched
 * case-insensitively) from `text`, then withhold the whole message if a decoded
 * reading of what is left still holds the key, then apply the shared pattern
 * redaction. Exact removal runs BEFORE any clipping so a cut can never leave a key
 * prefix. Fails closed: if anything here throws (a matcher too large to build, say),
 * the result is fixed text, never the thrown message, which can quote the key.
 *
 * @param {unknown} text
 * @param {string} key
 * @param {number} [max]
 */
export function scrubGeminiKey(text, key, max = ERROR_TEXT_MAX) {
  try {
    let s = typeof text === 'string' ? text : String(text ?? '')
    for (const m of keyMatchers(key)) s = m.apply(s)
    if (decodedCopiesHoldKey(s, key)) return GEMINI_DETAILS_WITHHELD_MESSAGE
    return redactBounded(s, max)
  } catch {
    return GEMINI_DETAILS_WITHHELD_MESSAGE
  }
}

function hasAbortOnCauseChain(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (e.name === 'AbortError') return true
  }
  return false
}

/**
 * Return a fresh error equivalent to `err` with the key removed from every text
 * field. Keeps name, HTTP status and code; drops the original (its message and
 * stack could still hold the key). An abort stays recognisable as one.
 */
export function sanitizeGeminiError(err, key) {
  // Everything here, including reading `code` and `message` off the error, sits inside
  // the guard: a getter that throws must not escape carrying key-derived text.
  try {
    // Our own refusals carry fixed text with no part of the key: pass them through as
    // they are, so they stay legible even when scrubbing a very large key would fail.
    const code = err?.code
    const fixed = { GEMINI_KEY_HEADER_UNSAFE: GEMINI_KEY_HEADER_UNSAFE_MESSAGE, GEMINI_KEY_TOO_LONG: GEMINI_KEY_TOO_LONG_MESSAGE }[code]
    if (fixed !== undefined && err.message === fixed) {
      const out = new Error(fixed)
      out.code = code
      return out
    }
    return sanitizeGeminiErrorUnchecked(err, key)
  } catch {
    return new Error(GEMINI_DETAILS_WITHHELD_MESSAGE)
  }
}

function sanitizeGeminiErrorUnchecked(err, key) {
  const message = scrubGeminiKey(err?.message ?? err, key)
  const out = new Error(message)
  if (typeof err?.name === 'string' && err.name !== 'Error') out.name = scrubGeminiKey(err.name, key, 100)
  if (Number.isInteger(err?.status)) out.status = err.status
  if (typeof err?.code === 'string') out.code = scrubGeminiKey(err.code, key, 100)
  else if (Number.isInteger(err?.code)) out.code = err.code
  if (err?.error && typeof err.error === 'object') {
    const e = err.error
    out.error = {
      code: Number.isInteger(e.code) ? e.code : undefined,
      status: typeof e.status === 'string' ? scrubGeminiKey(e.status, key, 100) : undefined,
      message: typeof e.message === 'string' ? scrubGeminiKey(e.message, key) : message,
    }
  }
  if (hasAbortOnCauseChain(err) && out.name !== 'AbortError') {
    const abort = new Error('The operation was aborted')
    abort.name = 'AbortError'
    out.cause = abort
  }
  return out
}
