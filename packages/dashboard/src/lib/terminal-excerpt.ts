/**
 * Terminal excerpts (#8312, epic #8306).
 *
 * "Send to agent" turns the operator's xterm selection into a composer excerpt
 * chip. The text travels inside the operator's own message, so it works on every
 * provider and writes nothing to any PTY. This module is the pure part: building
 * the labelled excerpt, refusing an oversize one, picking the target composer and
 * flagging secret-shaped text. It reads no DOM and sends nothing.
 */
import { redactValue } from '@chroxy/protocol/redaction'
import { INPUT_DATA_MAX_CHARS } from '@chroxy/protocol'
import { utf16Prefix } from '@chroxy/store-core'

/**
 * The most selected characters one excerpt may carry.
 *
 * The server accepts at most 100,000 characters in one `input` message's `data`
 * (`InputSchema` in @chroxy/protocol, pinned by a test that parses against the
 * real schema). Half of that leaves room for the header line, whatever the
 * operator types around the excerpt, and other chips in the same message. The
 * composer also checks the sum (`SERVER_INPUT_MAX_CHARS`) so several excerpts
 * cannot add up to a message the server would reject.
 */
export const TERMINAL_EXCERPT_MAX_CHARS = 50_000

/** The server's per-message `data` cap (`InputSchema.data`). Pinned by a test. */
export const SERVER_INPUT_MAX_CHARS = INPUT_DATA_MAX_CHARS

/** The longest terminal name kept in an excerpt header. */
const NAME_MAX = 80

export type ExcerptRefusal = {
  ok: false
  /** Why nothing was added. Shown to the operator as is. */
  reason: string
}

export type ExcerptBuilt = {
  ok: true
  /** What the message carries once the chip is expanded: header line, newline, selection. */
  content: string
  /** Short chip label: terminal name and capture time. */
  label: string
  /** The selection contains text shaped like a credential. Advisory only. */
  secretShaped: boolean
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** `YYYY-MM-DD HH:MM:SS` in local time. Fixed shape so the header reads the same everywhere. */
export function formatCaptureTime(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

/** A terminal name that cannot break the one-line header: no line breaks or quotes, bounded. */
export function sanitizeTerminalName(name: string): string {
  const flat = name.replace(/[\r\n\t"]+/g, ' ').replace(/\s+/g, ' ').trim()
  const bounded = flat.length > NAME_MAX ? `${utf16Prefix(flat, NAME_MAX - 1)}…` : flat
  return bounded || 'terminal'
}

/** True when the selection has something to send. */
export function hasSelectionText(selection: string | null | undefined): selection is string {
  return typeof selection === 'string' && selection.trim().length > 0
}

/** Best-effort, advisory: does the text contain something the shared redaction rules would mask? */
export function looksSecretShaped(text: string): boolean {
  return redactValue(text) !== text
}

/**
 * Build the excerpt for a selection, or refuse it. An empty or whitespace-only
 * selection is not an excerpt at all and yields `null` (the caller shows nothing).
 * `usedChars` is what the composer's draft already expands to, so the total stays
 * inside the server's cap.
 */
export function buildTerminalExcerpt(args: {
  selection: string | null | undefined
  terminalName: string
  capturedAt: Date
  usedChars?: number
}): ExcerptBuilt | ExcerptRefusal | null {
  const { selection, terminalName, capturedAt, usedChars = 0 } = args
  if (!hasSelectionText(selection)) return null
  const text = selection.trimEnd()
  if (text.length > TERMINAL_EXCERPT_MAX_CHARS) {
    return {
      ok: false,
      reason: `Selection is too large to send (${text.length.toLocaleString('en-US')} characters; the limit is ${TERMINAL_EXCERPT_MAX_CHARS.toLocaleString('en-US')}). Select less and try again.`,
    }
  }
  const name = sanitizeTerminalName(terminalName)
  const time = formatCaptureTime(capturedAt)
  const header = `[Terminal output from "${name}", captured ${time}]`
  const content = `${header}\n${text}`
  if (usedChars + content.length > SERVER_INPUT_MAX_CHARS) {
    return {
      ok: false,
      reason: 'This would make the message too large to send. Send the current message first, or select less.',
    }
  }
  return { ok: true, content, label: `${name} · ${time}`, secretShaped: looksSecretShaped(text) }
}

export interface ExcerptCandidate {
  sessionId: string
  name: string
  provider?: string
  starting?: boolean
  lastActivityAt?: number
  createdAt?: number
}

export type ExcerptTargets =
  /** The source has its own composer: the excerpt goes there, no choice. */
  | { kind: 'own'; sessionId: string }
  /** One or more chat sessions can take it, most recently active first. */
  | { kind: 'choose'; candidates: ExcerptCandidate[] }
  /** Nothing can take it. `reason` says what to do. */
  | { kind: 'none'; reason: string }

export const NO_TARGET_REASON = 'Open a chat session to send this to'

/**
 * Where an excerpt from `source` may land. A terminal-only session (a user shell)
 * has no composer, so the operator picks among the open sessions that do; a
 * session with its own composer is its own target. A session still starting
 * cannot be switched to, so it is not a candidate.
 */
export function resolveExcerptTargets(
  source: ExcerptCandidate,
  sessions: ExcerptCandidate[],
  terminalOnlyProvider: string,
): ExcerptTargets {
  if (source.provider !== terminalOnlyProvider) return { kind: 'own', sessionId: source.sessionId }
  const candidates = sessions
    .filter(s => s.sessionId !== source.sessionId && s.provider !== terminalOnlyProvider && !s.starting)
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt ?? 0) - (a.lastActivityAt ?? a.createdAt ?? 0))
  if (candidates.length === 0) return { kind: 'none', reason: NO_TARGET_REASON }
  return { kind: 'choose', candidates }
}
