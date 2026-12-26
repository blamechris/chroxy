import { homedir } from 'os'
import { redactSensitive } from '../logger.js'

// How much of cloudflared's recent output is kept: the last TAIL_MAX_LINES
// complete lines, and never more than TAIL_MAX_BYTES of text in total.
export const TAIL_MAX_LINES = 20
export const TAIL_MAX_BYTES = 4096

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi
const TRYCLOUDFLARE_PATTERN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.trycloudflare\.com\b/gi
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const ACCOUNT_TAG_PATTERN = /(account[\s_-]?tag["']?\s*[:=]\s*["']?)[0-9a-f]{32}\b/gi
const HEX_32_PATTERN = /\b[0-9a-f]{32}\b/gi
const TOKEN_FLAG_PATTERN = /(--token(?:[\s=]+))\S+/gi
const TUNNEL_TOKEN_PATTERN = /(TUNNEL_TOKEN["']?\s*[:=]\s*["']?)[^\s"']+/gi
// Credential-bearing headers: the whole rest of the line goes, whatever the scheme
// (Bearer, Basic, Digest, Negotiate, ...) and whether plain or JSON/JSON-escaped.
const HEADER_PATTERN = /((?:proxy-)?authorization|set-cookie|cookie)(\\?["']?\s*[:=]).*$/gim
const JWT_LIKE_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/_-]{40,}={0,2}/g
// The value of a credentials-file / origin-cert style key, whatever shape the file name has:
// `credentials-file:/x`, `credentials file creds.json`, `origincert=/y`, `cred-file: z`.
const CREDENTIALS_KEY_PATTERN = /\b(cred(?:ential)?s?[\s_-]?file|origin[\s_-]?cert(?:ificate)?|cert[\s_-]?pem)(\\?["']?(?:\s*[:=]\s*|\s+))\\?["']?[^\s"'\]\\,}]+/gi
// A credentials file or origin certificate: any path-like word ending in .json / .pem.
const CREDENTIALS_PATH_PATTERN = /(?:[A-Za-z]:)?[\\/~][^\s"'<>:|]*\.(?:json|pem)\b/gi
// A user's directory: everything up to the next separator, so a name with a space is covered.
const HOME_PATH_PATTERN = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\"'<>\r\n]+/gi
// Hostnames named by a key, or looked up / dialled.
const HOST_KEY_PATTERN = /(\\?["']?(?:hostname|host|service|origin(?:url)?)\\?["']?\s*[:=]\s*\\?["']?)[^\s"',}\]\\]+/gi
const LOOKUP_PATTERN = /\b(lookup|dial tcp:?|dial udp:?|resolving)(\s+)[^\s:,"']+/gi
// Any other dotted DNS name. Cloudflare's own edge names and file names are kept.
const DNS_NAME_PATTERN = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi
const KEEP_DNS_SUFFIXES = ['argotunnel.com', 'cloudflare.com', 'cloudflareresearch.com', 'cloudflare-dns.com']
const FILE_EXTENSIONS = new Set(['yml', 'yaml', 'json', 'pem', 'log', 'txt', 'conf', 'toml', 'go', 'sh', 'js', 'exe', 'pid', 'crt', 'key', 'db', 'sock'])

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redact one chunk of cloudflared output so it can be logged or kept.
 *
 * Removes URLs, tunnel hostnames (`*.trycloudflare.com` and the configured
 * ones), tunnel IDs/UUIDs, account tags, tokens (`--token`, `TUNNEL_TOKEN`,
 * `Authorization` values, JWT-looking and other long base64 runs),
 * credentials-file paths and home-directory paths. The logger's generic secret
 * patterns run first.
 *
 * @param {string} text
 * @param {{ hostnames?: Array<string|null|undefined>, home?: string }} [opts]
 *   `hostnames`: extra hostnames to remove (the configured tunnel hostname).
 *   `home`: the home directory to remove (defaults to the current user's).
 * @returns {string}
 */
export function redactCloudflaredOutput(text, { hostnames = [], home } = {}) {
  let out = redactSensitive(String(text ?? ''))

  out = out.replace(HEADER_PATTERN, '$1$2 [redacted]')
  out = out.replace(TOKEN_FLAG_PATTERN, '$1[redacted]')
  out = out.replace(TUNNEL_TOKEN_PATTERN, '$1[redacted]')
  out = out.replace(JWT_LIKE_PATTERN, '[redacted-token]')

  out = out.replace(URL_PATTERN, '[redacted-url]')

  // Home directories before path rules, so a name with a space is removed whole.
  const homeDir = home ?? safeHomedir()
  if (homeDir && homeDir.length > 1) {
    out = out.replace(new RegExp(escapeRegExp(homeDir), 'g'), '~')
  }
  out = out.replace(HOME_PATH_PATTERN, '~')

  out = out.replace(CREDENTIALS_KEY_PATTERN, '$1$2[redacted-path]')
  out = out.replace(CREDENTIALS_PATH_PATTERN, '[redacted-path]')

  for (const host of hostnames) {
    if (typeof host === 'string' && host.length > 0) {
      out = out.replace(new RegExp(escapeRegExp(host), 'gi'), '[redacted-host]')
    }
  }
  out = out.replace(TRYCLOUDFLARE_PATTERN, '[redacted-host]')
  out = out.replace(HOST_KEY_PATTERN, '$1[redacted-host]')
  out = out.replace(LOOKUP_PATTERN, '$1$2[redacted-host]')
  out = out.replace(DNS_NAME_PATTERN, (name) => {
    const lower = name.toLowerCase()
    if (KEEP_DNS_SUFFIXES.some((d) => lower === d || lower.endsWith(`.${d}`))) return name
    if (FILE_EXTENSIONS.has(lower.slice(lower.lastIndexOf('.') + 1))) return name
    return '[redacted-host]'
  })

  out = out.replace(UUID_PATTERN, '[redacted-id]')
  out = out.replace(ACCOUNT_TAG_PATTERN, '$1[redacted-id]')
  out = out.replace(HEX_32_PATTERN, '[redacted-id]')
  out = out.replace(LONG_BASE64_PATTERN, '[redacted-token]')
  return out
}

function safeHomedir() {
  try { return homedir() } catch { return '' }
}

const TRUNCATED_MARKER = '[line truncated]'
// A stored line is clamped to this many characters (after redaction).
export const TAIL_MAX_LINE = 1000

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
    if (this._partial.length > this.maxBytes) {
      // Cut at a word boundary so a half-token at the cut is not kept.
      const head = this._partial.slice(0, this.maxBytes)
      const cut = head.lastIndexOf(' ')
      this._addLine(`${cut > 0 ? head.slice(0, cut) : ''} ${TRUNCATED_MARKER}`, { alreadyCut: true })
      this._partial = ''
      this._discarding = true
    }
  }

  _addLine(raw, { alreadyCut = false } = {}) {
    let line = redactCloudflaredOutput(raw, this._redactOpts).trim()
    if (line === '') return
    if (!alreadyCut && line.length > TAIL_MAX_LINE) line = `${line.slice(0, TAIL_MAX_LINE)} ${TRUNCATED_MARKER}`
    else if (line.length > TAIL_MAX_LINE + TRUNCATED_MARKER.length + 1) line = `${line.slice(0, TAIL_MAX_LINE)} ${TRUNCATED_MARKER}`
    this._lines.push(line)
    this._trim()
  }

  // Enforce both budgets on what is stored, not just on what is read.
  _trim() {
    if (this._lines.length > this.maxLines) this._lines.splice(0, this._lines.length - this.maxLines)
    let total = this._lines.reduce((n, l) => n + l.length + 1, 0)
    while (this._lines.length > 1 && total > this.maxBytes) {
      total -= this._lines[0].length + 1
      this._lines.shift()
    }
  }

  /** The kept lines (redacted), oldest first, within the line and byte caps. */
  lines() {
    const all = [...this._lines]
    let partial = redactCloudflaredOutput(this._partial, this._redactOpts).trim()
    if (partial.length > TAIL_MAX_LINE) partial = `${partial.slice(0, TAIL_MAX_LINE)} ${TRUNCATED_MARKER}`
    if (partial) all.push(partial)
    let kept = all.slice(-this.maxLines)
    let total = kept.reduce((n, l) => n + l.length + 1, 0)
    while (kept.length > 1 && total > this.maxBytes) {
      total -= kept[0].length + 1
      kept = kept.slice(1)
    }
    return kept
  }

  /** The tail as one redacted string, lines joined with `separator`. */
  text(separator = ' | ') {
    return this.lines().join(separator)
  }
}
