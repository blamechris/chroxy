// Linear-time scanners used to redact cloudflared output. cloudflared's output is untrusted
// and redaction runs synchronously on the server's event loop, so nothing here may backtrack:
// every character is visited a bounded number of times, whatever the line looks like.

const CH_DOT = 46
const CH_PERCENT = 37

const isLabelCode = (c) => (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 // [a-z0-9-] (lowercased)
const isHexCode = (c) => (c >= 48 && c <= 57) || (c >= 97 && c <= 102)
const isWordCode = (c) => (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 // [a-z0-9_] (lowercased)

/** Lowercase ASCII letters only, so every index in the result matches the original. */
export function asciiLower(s) {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
}

// --- hostnames ---------------------------------------------------------------------------

/** For each position: where the run of `label.label.` immediately before it starts. */
function buildChains(lower) {
  const n = lower.length
  const run = new Int32Array(n + 1)
  const chain = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) {
    run[i] = i > 0 && isLabelCode(lower.charCodeAt(i - 1)) ? run[i - 1] : i
  }
  for (let i = 0; i <= n; i++) {
    chain[i] = i >= 2 && lower.charCodeAt(i - 1) === CH_DOT && isLabelCode(lower.charCodeAt(i - 2))
      ? chain[run[i - 2]]
      : i
  }
  return { run, chain }
}

/**
 * Where a hostname match whose core begins at `idx` starts, counting any dotted subdomain
 * labels before it: the leftmost position (not before `floor`, not after `maxP`) that is not
 * inside a longer name. A start right after a percent-escape (`%2F`) counts. -1 if none.
 */
function hostStart(lower, chain, idx, maxP, floor) {
  const ok = (p) => {
    if (p < floor || p > maxP) return false
    if (p !== idx && !isLabelCode(lower.charCodeAt(p))) return false
    if (p === 0) return true
    const prev = lower.charCodeAt(p - 1)
    if (!isLabelCode(prev) && prev !== CH_PERCENT) return true
    // Right after a `%`: a start unless it would take the two hex digits of a percent-escape.
    if (prev === CH_PERCENT && !(isHexCode(lower.charCodeAt(p)) && isHexCode(lower.charCodeAt(p + 1)))) return true
    return p >= 3 && lower.charCodeAt(p - 3) === CH_PERCENT
      && isHexCode(lower.charCodeAt(p - 2)) && isHexCode(lower.charCodeAt(p - 1))
  }
  const s0 = Math.max(chain[idx], floor)
  for (let p = s0; p <= s0 + 2 && p <= maxP; p++) if (ok(p)) return p
  for (let q = s0; q < idx; q++) {
    if (lower.charCodeAt(q) === CH_DOT) {
      if (ok(q + 1)) return q + 1
      break
    }
  }
  return ok(idx) ? idx : -1
}

/** Replace the configured hostname (and subdomains of it), case-insensitively, with `mark`. */
export function replaceHostname(text, host, mark) {
  const h = asciiLower(host)
  if (h === '' || text.length < h.length) return text
  const lower = asciiLower(text)
  const { chain } = buildChains(lower)
  let out = ''
  let last = 0
  let from = 0
  let idx
  while ((idx = lower.indexOf(h, from)) !== -1) {
    const end = idx + h.length
    const c = lower.charCodeAt(end)
    const rightBlocked = isLabelCode(c) || (c === CH_DOT && isLabelCode(lower.charCodeAt(end + 1)))
    const start = rightBlocked ? -1 : hostStart(lower, chain, idx, idx, last)
    if (start < 0) { from = idx + 1; continue }
    out += text.slice(last, start) + mark
    last = end
    from = end
  }
  return last === 0 ? text : out + text.slice(last)
}

const TRYCLOUDFLARE_SUFFIX = '.trycloudflare.com'

/** Replace `<label>(.<label>)*.trycloudflare.com` hosts with `mark`. */
export function replaceTryCloudflare(text, mark) {
  const lower = asciiLower(text)
  let t = lower.indexOf(TRYCLOUDFLARE_SUFFIX)
  if (t === -1) return text
  const { run, chain } = buildChains(lower)
  const spans = []
  for (; t !== -1; t = lower.indexOf(TRYCLOUDFLARE_SUFFIX, t + 1)) {
    const end = t + TRYCLOUDFLARE_SUFFIX.length
    if (t === 0 || !isLabelCode(lower.charCodeAt(t - 1))) continue
    if (isWordCode(lower.charCodeAt(end))) continue
    const prev = spans.length > 0 ? spans[spans.length - 1] : null
    // Another suffix reached through dotted labels from the previous match belongs to it.
    if (prev && chain[run[t - 1]] < prev[1]) { prev[1] = end; continue }
    const start = hostStart(lower, chain, run[t - 1], t - 1, prev ? prev[1] : 0)
    if (start >= 0) spans.push([start, end])
  }
  if (spans.length === 0) return text
  let out = ''
  let last = 0
  for (const [s, e] of spans) {
    out += text.slice(last, s) + mark
    last = e
  }
  return out + text.slice(last)
}

// --- credentials paths ---------------------------------------------------------------------

const isDelimiter = (c) => c === 34 || c === 39 || c === 60 || c === 62 || c === 58 || c === 124 // " ' < > : |
  || c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x2028 || c === 0x2029 || c === 0xfeff
  || (c >= 0x2000 && c <= 0x200a) || c === 0x1680 || c === 0x202f || c === 0x205f || c === 0x3000
const isSeparator = (c) => c === 92 || c === 47 || c === 126 // \ / ~
const isAsciiLetter = (c) => (c >= 97 && c <= 122)

/**
 * Replace a path to a `.json` / `.pem` file with `mark`: from the first path separator
 * (`/`, `\`, `~`, with an optional `C:` before it) of a space-free run to the end of the last
 * such extension in that run. Text after the extension is left alone.
 */
export function replaceCredentialPaths(text, mark) {
  const lower = asciiLower(text)
  const n = lower.length
  const exts = ['.json', '.pem']
  const found = []
  for (const ext of exts) {
    for (let i = lower.indexOf(ext); i !== -1; i = lower.indexOf(ext, i + 1)) {
      if (!isWordCode(lower.charCodeAt(i + ext.length))) found.push([i, i + ext.length])
    }
  }
  if (found.length === 0) return text

  const runStart = new Int32Array(n)
  const firstSep = new Int32Array(n).fill(-1)
  let cur = -1
  for (let i = 0; i < n; i++) {
    const c = lower.charCodeAt(i)
    if (isDelimiter(c)) { cur = -1; runStart[i] = -1; continue }
    if (cur === -1) cur = i
    runStart[i] = cur
    if (firstSep[cur] === -1 && isSeparator(c)) firstSep[cur] = i
  }

  const spans = new Map() // run start -> [start, end]
  for (const [idx, end] of found) {
    const rs = runStart[idx]
    if (rs === -1) continue
    const s = firstSep[rs]
    if (s === -1 || s >= idx) continue
    // `C:` before the separator is part of the path unless an earlier match already took it.
    const drive = s === rs && rs >= 2 && lower.charCodeAt(rs - 1) === 58 && isAsciiLetter(lower.charCodeAt(rs - 2)) ? rs - 2 : s
    const prev = spans.get(rs)
    spans.set(rs, prev ? [prev[0], prev[1], Math.max(prev[2], end)] : [s, drive, end])
  }
  if (spans.size === 0) return text
  let out = ''
  let last = 0
  for (const [sep, drive, e] of [...spans.values()].sort((a, b) => a[0] - b[0])) {
    const s = drive >= last ? drive : sep
    if (s < last) continue
    out += text.slice(last, s) + mark
    last = e
  }
  return out + text.slice(last)
}

// --- URL userinfo ---------------------------------------------------------------------------

const isSchemeChar = (c) => (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46

/** `scheme://user:pass@host` -> `scheme://<mark>@host`. */
export function replaceUrlUserinfo(text, mark) {
  let i = text.indexOf('://')
  if (i === -1) return text
  const lower = asciiLower(text)
  let out = ''
  let last = 0
  for (; i !== -1; i = text.indexOf('://', i + 1)) {
    if (i < last) continue
    // a scheme: a letter, then letters, digits, + - . (looked at over a short window)
    let j = i
    while (j > 0 && i - j < 64 && isSchemeChar(lower.charCodeAt(j - 1))) j--
    let hasLetter = false
    for (let k = j; k < i; k++) {
      // a letter that starts a word: not glued to a preceding letter, digit or underscore
      if (isAsciiLetter(lower.charCodeAt(k)) && (k === 0 || !isWordCode(lower.charCodeAt(k - 1)))) { hasLetter = true; break }
    }
    if (!hasLetter) continue
    const from = i + 3
    let k = from
    while (k < text.length) {
      const c = text.charCodeAt(k)
      if (c === 47 || c === 64 || isDelimiter(c) && (c === 32 || (c >= 9 && c <= 13))) break
      k++
    }
    if (text.charCodeAt(k) === 64 && k > from) {
      out += `${text.slice(last, from)}${mark}`
      last = k // keeps the `@`
    }
  }
  return last === 0 ? text : out + text.slice(last)
}

// --- credentials-file values -----------------------------------------------------------------

/** Index of the line terminator at or after `from` (the text length if none). */
function endOfLine(text, from) {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 10 || c === 13) return i
  }
  return text.length
}

/**
 * Index just past the value that starts at `from`, on a line that ends at `eol`:
 *  - `\"...\"` (a JSON string that was serialized again): read the text as the outer layer
 *    decodes it (`\\` is one backslash, `\"` is one quote), then by the inner string's rules:
 *    a backslash escapes the next decoded character and the first other decoded quote ends it.
 *    So `\"a\\\"b\"` (three backslashes before the inner quote) holds an embedded quote, and
 *    `\"C:\\\\dir\\\\\"` (four, then `\"`) closes after an escaped backslash;
 *  - `"..."` / `'...'`: a backslash escapes the next character, the first other matching quote ends it;
 *  - anything else, or a quoted value with no end: the rest of the line.
 */
function valueEnd(text, from, eol) {
  const c = text[from]
  if (c === '\\' && text[from + 1] === '"') {
    let innerEscaped = false
    for (let i = from + 2; i < eol; i++) {
      let decoded = text[i]
      let width = 1
      if (decoded === '\\') {
        const next = text[i + 1]
        if (next === '\\' || next === '"') { decoded = next; width = 2 }
      }
      if (innerEscaped) innerEscaped = false
      else if (decoded === '\\') innerEscaped = true
      else if (decoded === '"') return i + width
      i += width - 1
    }
    return eol
  }
  if (c === '"' || c === "'") {
    for (let i = from + 1; i < eol; i++) {
      if (text[i] === '\\') i++
      else if (text[i] === c) return i + 1
    }
    return eol
  }
  return eol
}

/**
 * Replace the value of every credentials-file style key, found by `keyPattern` (a global
 * regex matching the key and its separator), with `mark`. Linear in the text length.
 */
export function replaceCredentialValues(text, keyPattern, mark) {
  const key = new RegExp(keyPattern.source, keyPattern.flags)
  let out = ''
  let last = 0
  let eol = -1
  let m
  while ((m = key.exec(text)) !== null) {
    const valueStart = m.index + m[0].length
    if (valueStart > eol) eol = endOfLine(text, valueStart)
    const end = valueEnd(text, valueStart, eol)
    out += `${text.slice(last, valueStart)}${mark}`
    last = end
    key.lastIndex = Math.max(end, valueStart)
  }
  return last === 0 && out === '' ? text : out + text.slice(last)
}
