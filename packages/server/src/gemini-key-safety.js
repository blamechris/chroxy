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
  return typeof key === 'string' ? key.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '') : key
}

/** True when `key`, as normalized, can be sent as a header value. */
export function isHeaderSafeGeminiKey(key) {
  const k = normalizeGeminiKey(key)
  return typeof k === 'string' && k.length > 0 && !HEADER_VALUE_UNSAFE.test(k)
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
  if (!isHeaderSafeGeminiKey(key)) {
    const err = new Error(GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    err.code = 'GEMINI_KEY_HEADER_UNSAFE'
    throw err
  }
}

const escapeRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A form's escape sequences (%XX, \uXXXX) are matched case-insensitively; the
// key's own literal characters stay case-sensitive.
function escapeAwarePattern(form, escapeRe) {
  return form
    .split(escapeRe)
    .map((part, i) => (i % 2 === 1
      ? part.replace(/[a-fA-F]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`).replace(/[\\]/g, '\\\\')
      : escapeRegex(part)))
    .join('')
}

function keyMatchers(key) {
  if (typeof key !== 'string' || key.length === 0) return []
  const literals = new Set()
  const patterns = new Map()
  for (const k of new Set([key, normalizeGeminiKey(key)])) {
    if (k.length === 0) continue
    literals.add(k)
    // A lone surrogate makes encodeURIComponent throw; the other forms still apply.
    try {
      const enc = encodeURIComponent(k)
      if (enc !== k) patterns.set(enc, escapeAwarePattern(enc, /(%[0-9a-fA-F]{2})/))
    } catch { /* malformed UTF-16: skip the percent-encoded form */ }
    const json = JSON.stringify(k).slice(1, -1)
    if (json !== k && json.length > 0) patterns.set(json, escapeAwarePattern(json, /(\\u[0-9a-fA-F]{4})/))
  }
  return [
    ...[...literals].map((l) => ({ len: l.length, apply: (t) => t.split(l).join(REDACTED) })),
    ...[...patterns.entries()].map(([form, pat]) => {
      const re = new RegExp(pat, 'g')
      return { len: form.length, apply: (t) => t.replace(re, REDACTED) }
    }),
  ].sort((x, y) => y.len - x.len)
}

/**
 * Remove every occurrence of the configured key (raw and fetch-normalized forms, plus
 * the URL-encoded and JSON-escaped forms, escapes matched case-insensitively) from
 * `text`, then apply the shared pattern redaction. Exact removal runs BEFORE any
 * clipping so a cut can never leave a key prefix.
 *
 * @param {unknown} text
 * @param {string} key
 * @param {number} [max]
 */
export function scrubGeminiKey(text, key, max = ERROR_TEXT_MAX) {
  let s = typeof text === 'string' ? text : String(text ?? '')
  for (const m of keyMatchers(key)) s = m.apply(s)
  return redactBounded(s, max)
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
