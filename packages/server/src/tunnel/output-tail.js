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
const AUTHORIZATION_PATTERN = /(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',;]+/gi
const JWT_LIKE_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/_-]{40,}={0,2}/g
// A credentials file or origin certificate: any path-like word ending in .json / .pem.
const CREDENTIALS_PATH_PATTERN = /(?:[A-Za-z]:)?[\\/~][^\s"'<>:|]*\.(?:json|pem)\b/gi
const HOME_PATH_PATTERN = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s/\\"'<>]+/gi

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

  out = out.replace(AUTHORIZATION_PATTERN, '$1[redacted]')
  out = out.replace(TOKEN_FLAG_PATTERN, '$1[redacted]')
  out = out.replace(TUNNEL_TOKEN_PATTERN, '$1[redacted]')
  out = out.replace(JWT_LIKE_PATTERN, '[redacted-token]')

  out = out.replace(URL_PATTERN, '[redacted-url]')
  for (const host of hostnames) {
    if (typeof host === 'string' && host.length > 0) {
      out = out.replace(new RegExp(escapeRegExp(host), 'gi'), '[redacted-host]')
    }
  }
  out = out.replace(TRYCLOUDFLARE_PATTERN, '[redacted-host]')

  out = out.replace(CREDENTIALS_PATH_PATTERN, '[redacted-path]')
  const homeDir = home ?? safeHomedir()
  if (homeDir && homeDir.length > 1) {
    out = out.replace(new RegExp(escapeRegExp(homeDir), 'g'), '~')
  }
  out = out.replace(HOME_PATH_PATTERN, '~')

  out = out.replace(UUID_PATTERN, '[redacted-id]')
  out = out.replace(ACCOUNT_TAG_PATTERN, '$1[redacted-id]')
  out = out.replace(HEX_32_PATTERN, '[redacted-id]')
  out = out.replace(LONG_BASE64_PATTERN, '[redacted-token]')
  return out
}

function safeHomedir() {
  try { return homedir() } catch { return '' }
}

/**
 * Rolling, bounded tail of a child process's output. Text is kept only after
 * redaction: complete lines are redacted as they arrive (a token split across
 * `data` chunks is still whole within its line), and a line still in progress
 * is held, size-capped, and redacted whenever it is read or completed.
 */
export class OutputTail {
  constructor({ maxLines = TAIL_MAX_LINES, maxBytes = TAIL_MAX_BYTES, hostnames = [], home } = {}) {
    this.maxLines = maxLines
    this.maxBytes = maxBytes
    this._redactOpts = { hostnames, home }
    this._lines = []
    this._partial = ''
  }

  push(chunk) {
    this._partial += String(chunk)
    const parts = this._partial.split(/\r?\n/)
    this._partial = parts.pop()
    for (const line of parts) this._addLine(line)
    // A line that never ends must not grow without bound.
    if (this._partial.length > this.maxBytes) {
      this._addLine(this._partial.slice(0, this.maxBytes))
      this._partial = ''
    }
  }

  _addLine(raw) {
    const line = redactCloudflaredOutput(raw, this._redactOpts).trim()
    if (line === '') return
    this._lines.push(line)
    if (this._lines.length > this.maxLines) this._lines.splice(0, this._lines.length - this.maxLines)
  }

  /** The kept lines (redacted), oldest first, within the line and byte caps. */
  lines() {
    const all = [...this._lines]
    const partial = redactCloudflaredOutput(this._partial, this._redactOpts).trim()
    if (partial) all.push(partial)
    let kept = all.slice(-this.maxLines)
    let total = kept.reduce((n, l) => n + l.length + 1, 0)
    while (kept.length > 1 && total > this.maxBytes) {
      total -= kept[0].length + 1
      kept = kept.slice(1)
    }
    if (kept.length === 1 && kept[0].length > this.maxBytes) {
      kept = [kept[0].slice(-this.maxBytes)]
    }
    return kept
  }

  /** The tail as one redacted string, lines joined with `separator`. */
  text(separator = ' | ') {
    return this.lines().join(separator)
  }
}
