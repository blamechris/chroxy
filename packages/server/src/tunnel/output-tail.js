import { homedir } from 'os'
import { redactSensitive } from '../logger.js'

// How much of cloudflared's recent output is kept: the last TAIL_MAX_LINES
// complete lines, and never more than TAIL_MAX_BYTES of text in total.
export const TAIL_MAX_LINES = 20
export const TAIL_MAX_BYTES = 4096

// Secrets, IDs, the tunnel's own hostname and the home directory are removed. Other
// hostnames, URLs and paths are left alone: the server already logs the tunnel URL on every
// connect, and error text such as `io.EOF`, `lookup api.cloudflare.com` or
// `dial tcp 198.41.200.13:7844` is exactly what a diagnosis needs.
const TRYCLOUDFLARE_PATTERN = /(?<![A-Za-z0-9-])(?:[a-z0-9-]+\.)*[a-z0-9-]+\.trycloudflare\.com\b/gi
const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi
const UUID_PATTERN = /\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/gi
const ACCOUNT_TAG_PATTERN = /(account[\s_-]?tag["']?\s*[:=]\s*["']?)[0-9a-f]{32}\b/gi
const HEX_32_PATTERN = /\b[0-9a-f]{32}\b/gi
const TOKEN_FLAG_PATTERN = /(--token(?:[\s=]+))\S+/gi
// TUNNEL_TOKEN in any case, followed by `=`, `:`, whitespace, or JSON-escaped quotes.
const TUNNEL_TOKEN_PATTERN = /(TUNNEL_TOKEN\\?["']?(?:\s*[:=]\s*|\s+)\\?["']?)[^\s"'\\]+/gi
// Secret-looking query/form parameters.
const SECRET_PARAM_PATTERN = /(\b(?:access_token|refresh_token|id_token|auth_token|api_key|apikey|client_secret|token|secret|password|passwd)=)[^&\s"'#]+/gi
// Credential-bearing headers: the whole rest of the line goes, whatever the scheme
// (Bearer, Basic, Digest, Negotiate, ...) and whether plain or JSON/JSON-escaped.
const HEADER_PATTERN = /((?:proxy-)?authorization|set-cookie|cookie)(\\?["']?\s*[:=]).*$/gim
const JWT_LIKE_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/_-]{40,}={0,2}/g
// A credentials-file / origin-cert style key and its separator. Only the key is found with a
// regex; the value is read by `redactCredentialValues`, a linear scanner, because a regex for
// quoted values with backslash escapes backtracks badly on hostile input.
const CREDENTIALS_KEY_PATTERN = /\b(?:cred(?:ential)?s?[\s_-]?file|origin[\s_-]?cert(?:ificate)?|cert[\s_-]?pem)\\?["']?(?:[ \t]*[:=][ \t]*|[ \t]+)/gi
// A bare credentials file or certificate path; it stops at whitespace so it cannot take text after it.
const CREDENTIALS_PATH_PATTERN = /(?:[A-Za-z]:)?[\\/~][^\s"'<>:|]*\.(?:json|pem)\b/gi

/** Index just past the end of the line that `from` is on. */
function endOfLine(text, from) {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 10 || c === 13) return i
  }
  return text.length
}

/**
 * Index just past the value that starts at `from` (after a credentials key). In a single pass:
 *  - `\"...\"` (JSON-escaped quotes): `\\` is an escaped backslash, `\"` ends the value;
 *  - `"..."` / `'...'`: a backslash skips the next character, the first other matching quote ends it;
 *  - anything else, or a quoted value with no end: the rest of the line.
 */
function valueEnd(text, from) {
  const eol = endOfLine(text, from)
  const c = text[from]
  if (c === '\\' && text[from + 1] === '"') {
    for (let i = from + 2; i < eol; i++) {
      if (text[i] !== '\\') continue
      const next = text[i + 1]
      if (next === '\\') i++ // an escaped backslash
      else if (next === '"') return i + 2 // the closing \"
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

/** Replace the value of every credentials-file style key; linear in the text length. */
function redactCredentialValues(text) {
  const key = new RegExp(CREDENTIALS_KEY_PATTERN.source, CREDENTIALS_KEY_PATTERN.flags)
  let out = ''
  let last = 0
  let m
  while ((m = key.exec(text)) !== null) {
    const valueStart = m.index + m[0].length
    const end = valueEnd(text, valueStart)
    out += `${text.slice(last, valueStart)}[redacted-path]`
    last = end
    key.lastIndex = Math.max(end, valueStart)
  }
  return last === 0 && out === '' ? text : out + text.slice(last)
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redact one chunk of cloudflared output so it can be logged or kept.
 *
 * Removes: secrets (`--token`, `TUNNEL_TOKEN`, auth and cookie headers, secret query
 * parameters, JWT-looking and long base64 values), credentials-file and origin-cert
 * values, tunnel/account IDs (UUIDs and 32-hex), the configured tunnel hostname
 * (with any subdomain) and `*.trycloudflare.com` hosts, and the home directory.
 * Everything else is left readable on purpose. The logger's generic secret patterns
 * run first.
 *
 * @param {string} text
 * @param {{ hostnames?: Array<string|null|undefined>, home?: string }} [opts]
 *   `hostnames`: the configured tunnel hostname(s), matched exactly (case-insensitive).
 *   `home`: the home directory to remove, matched exactly as given (defaults to the
 *   current user's); either path separator matches on Windows-style paths.
 * @returns {string}
 */
export function redactCloudflaredOutput(text, { hostnames = [], home } = {}) {
  let out = redactSensitive(String(text ?? ''))

  out = out.replace(HEADER_PATTERN, '$1$2 [redacted]')
  out = out.replace(TOKEN_FLAG_PATTERN, '$1[redacted]')
  out = out.replace(TUNNEL_TOKEN_PATTERN, '$1[redacted]')
  out = out.replace(SECRET_PARAM_PATTERN, '$1[redacted]')
  out = out.replace(URL_USERINFO_PATTERN, '$1[redacted]@')
  out = out.replace(JWT_LIKE_PATTERN, '[redacted-token]')

  out = redactCredentialValues(out)
  out = out.replace(CREDENTIALS_PATH_PATTERN, '[redacted-path]')

  const homeRe = homePattern(home ?? safeHomedir())
  if (homeRe) out = out.replace(homeRe, '~')

  for (const host of hostnames) {
    if (typeof host === 'string' && host.length > 0) {
      out = out.replace(hostPattern(host), '[redacted-host]')
    }
  }
  out = out.replace(TRYCLOUDFLARE_PATTERN, '[redacted-host]')

  out = out.replace(UUID_PATTERN, '[redacted-id]')
  out = out.replace(ACCOUNT_TAG_PATTERN, '$1[redacted-id]')
  out = out.replace(HEX_32_PATTERN, '[redacted-id]')
  out = out.replace(LONG_BASE64_PATTERN, '[redacted-token]')
  return out
}

/**
 * The configured hostname and any subdomain of it. Bounded on both sides: not inside a
 * longer name (`xhost.example.org`, `host.example.org.au`, `host.example.organization`),
 * but a match right after a percent-escape (`%2Fhost.example.org`) counts, and a
 * trailing dot, `:port` or `/path` still match.
 */
function hostPattern(host) {
  return new RegExp(
    `(?:(?<![A-Za-z0-9%-])|(?<=%[0-9A-Fa-f]{2}))(?:[a-z0-9-]+\\.)*${escapeRegExp(host)}(?![A-Za-z0-9-])(?!\\.[A-Za-z0-9-])`,
    'gi',
  )
}

/**
 * Exact-match pattern for a home directory: spaces are literal, a Windows-style path
 * matches with either separator (and any case), and the match must end the path
 * segment name: `/home/exampleuser2` is a different user, but whitespace, a quote or
 * punctuation after the name ends it (so `HOME=/home/x cmd` is redacted).
 */
function homePattern(home) {
  if (typeof home !== 'string' || home.length < 2) return null
  const trimmed = home.replace(/[\\/]+$/, '')
  if (trimmed.length < 2) return null
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
  const source = trimmed.split(/[\\/]/).map(escapeRegExp).join(windows ? '[\\\\/]' : '/')
  return new RegExp(`${source}(?![\\p{L}\\p{N}_.-])`, windows ? 'giu' : 'gu')
}

function safeHomedir() {
  try { return homedir() } catch { return '' }
}

const TRUNCATED_MARKER = '[line truncated]'
const OUTPUT_SEPARATOR = ' | '
const SEPARATOR_BYTES = Buffer.byteLength(OUTPUT_SEPARATOR)
// A stored line is clamped to this many UTF-8 bytes (after redaction).
export const TAIL_MAX_LINE = 1000

const byteLength = (str) => Buffer.byteLength(str)

/** Cut `str` to at most `max` UTF-8 bytes without splitting a character. */
function clampBytes(str, max) {
  if (byteLength(str) <= max) return str
  return Buffer.from(str).subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '')
}

/** Bytes the lines take when joined with the output separator. */
function joinedBytes(lines) {
  return lines.reduce((n, l) => n + byteLength(l), 0) + SEPARATOR_BYTES * Math.max(0, lines.length - 1)
}

function clampLine(line) {
  if (byteLength(line) <= TAIL_MAX_LINE) return line
  return `${clampBytes(line, TAIL_MAX_LINE - byteLength(TRUNCATED_MARKER) - 1)} ${TRUNCATED_MARKER}`
}

/**
 * Rolling, bounded tail of a child process's output. Text is kept only after
 * redaction: complete lines are redacted as they arrive (a token split across
 * `data` chunks is still whole within its line), and a line still in progress
 * is held, size-capped, and redacted whenever it is read or completed.
 *
 * A line that grows past the byte cap is cut: the part kept is redacted, and
 * everything after the cut up to the next newline is dropped, because a
 * continuation (say, the value after a `--token` that sat in the dropped part)
 * carries no marker that identifies it.
 *
 * The cap is in UTF-8 bytes over the stored lines plus the unfinished line and
 * the ` | ` separators of the joined output.
 */
export class OutputTail {
  constructor({ maxLines = TAIL_MAX_LINES, maxBytes = TAIL_MAX_BYTES, hostnames = [], home } = {}) {
    this.maxLines = maxLines
    this.maxBytes = maxBytes
    this._redactOpts = { hostnames, home }
    this._lines = []
    this._partial = ''
    this._discarding = false
  }

  push(chunk) {
    let text = String(chunk)
    if (this._discarding) {
      const nl = text.indexOf('\n')
      if (nl === -1) return
      this._discarding = false
      text = text.slice(nl + 1)
    }
    this._partial += text
    const parts = this._partial.split(/\r?\n/)
    this._partial = parts.pop()
    for (const line of parts) this._addLine(line)
    if (byteLength(this._partial) > this.maxBytes) {
      // Cut at a word boundary so a half-token at the cut is not kept.
      const head = clampBytes(this._partial, this.maxBytes)
      const cut = head.lastIndexOf(' ')
      this._partial = ''
      this._addLine(cut > 0 ? head.slice(0, cut) : '', { truncated: true })
      this._discarding = true
    }
    this._trim()
  }

  _addLine(raw, { truncated = false } = {}) {
    // Bound what the redactor sees: a complete line longer than the cap is cut like an
    // overlong unfinished one, so a hostile giant line cannot cost more than the cap.
    if (!truncated && byteLength(raw) > this.maxBytes) {
      const head = clampBytes(raw, this.maxBytes)
      const cut = head.lastIndexOf(' ')
      raw = cut > 0 ? head.slice(0, cut) : ''
      truncated = true
    }
    let line = redactCloudflaredOutput(raw, this._redactOpts).trim()
    if (line === '' && !truncated) return
    // A cut line always ends with the marker, so the reader knows text was dropped.
    line = truncated
      ? `${clampBytes(line, TAIL_MAX_LINE - byteLength(TRUNCATED_MARKER) - 1)} ${TRUNCATED_MARKER}`.trim()
      : clampLine(line)
    this._lines.push(line)
    this._trim()
  }

  // Enforce the budgets on what is stored: the stored lines AND the unfinished line
  // (counted raw, an upper bound of its eventual size) fit in maxBytes together.
  _trim() {
    if (this._lines.length > this.maxLines) this._lines.splice(0, this._lines.length - this.maxLines)
    const partialBytes = this._partial ? byteLength(this._partial) + SEPARATOR_BYTES : 0
    while (this._lines.length > 0 && joinedBytes(this._lines) + partialBytes > this.maxBytes) {
      this._lines.shift()
    }
  }

  /** The kept lines (redacted), oldest first, within the line and byte caps. */
  lines() {
    const all = [...this._lines]
    const partial = clampLine(redactCloudflaredOutput(this._partial, this._redactOpts).trim())
    if (partial) all.push(partial)
    let kept = all.slice(-this.maxLines)
    while (kept.length > 1 && joinedBytes(kept) > this.maxBytes) kept = kept.slice(1)
    if (kept.length === 1 && byteLength(kept[0]) > this.maxBytes) kept = [clampBytes(kept[0], this.maxBytes)]
    return kept
  }

  /** The tail as one redacted string, lines joined with `separator`. */
  text(separator = OUTPUT_SEPARATOR) {
    return this.lines().join(separator)
  }
}
