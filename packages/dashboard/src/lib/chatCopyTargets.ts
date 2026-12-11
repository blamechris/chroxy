/**
 * #7363 (part 1) — what is under the cursor in a chat message, for the
 * right-click "copy" menu.
 *
 * Everything here is pure except `caretProbe.at`, the one DOM call that maps a
 * pointer position to a text node + offset (jsdom has neither
 * `caretPositionFromPoint` nor `caretRangeFromPoint`, so tests replace it).
 *
 * Copy only: nothing here opens a file or a URL, and chat text is never
 * rewritten or styled. The copied strings come from DOM text or an href; menu
 * labels are fixed strings.
 */
import { isRenderableLinkHref } from './links'

// ---- token extraction ------------------------------------------------------

const WS = /\s/
const WRAP_CHARS = '"\'`()[]{}<>'
const TRAILING_PUNCT = '.,;:!?'

/**
 * Expand `offset` (a caret position between characters) to the
 * whitespace-delimited token it touches, then strip wrapping quotes, backticks
 * and brackets, emphasis markers (`*`/`_`, only when BOTH ends carry one) and
 * trailing sentence punctuation. Returns null when the caret touches no
 * non-whitespace character.
 */
export function extractToken(text: string, offset: number): string | null {
  if (!text || !Number.isFinite(offset)) return null
  const at = Math.min(Math.max(Math.trunc(offset), 0), text.length)
  // A caret sits BETWEEN characters: prefer the character after it, else the
  // one before it (pointer on the right half of a token's last character).
  let probe = -1
  if (at < text.length && !WS.test(text.charAt(at))) probe = at
  else if (at > 0 && !WS.test(text.charAt(at - 1))) probe = at - 1
  if (probe < 0) return null
  let start = probe
  let end = probe + 1
  while (start > 0 && !WS.test(text.charAt(start - 1))) start--
  while (end < text.length && !WS.test(text.charAt(end))) end++
  return stripToken(text.slice(start, end)) || null
}

function stripToken(raw: string): string {
  let t = raw
  for (;;) {
    const before = t
    while (t.length > 0 && WRAP_CHARS.includes(t.charAt(0))) t = t.slice(1)
    while (t.length > 0 && (WRAP_CHARS.includes(t.charAt(t.length - 1)) || TRAILING_PUNCT.includes(t.charAt(t.length - 1)))) {
      t = t.slice(0, -1)
    }
    // Emphasis left by markdown: only when both ends carry a marker.
    if (t.length > 1 && /^[*_]/.test(t) && /[*_]$/.test(t)) {
      t = t.replace(/^[*_]+/, '').replace(/[*_]+$/, '')
    }
    if (t === before) return t
  }
}

// ---- classification --------------------------------------------------------

export type TokenKind =
  | { kind: 'path'; path: string; line?: string; withLine?: string }
  | { kind: 'url'; url: string }

const MAX_TOKEN = 1024
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/
const LINE_REF = /^(.+?):(\d+)(?::(\d+))?$/
const SEGMENT = /^[A-Za-z0-9._@+-]+$/
const EXTENSION = /\.[A-Za-z0-9]{1,8}$/
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[*?|<>{}\u0000-\u001f\u007f…]|\.\.\./

/**
 * Classify a token (already stripped by {@link extractToken}) as a path, a bare
 * http(s) URL, or nothing. The path rules are the contract pinned by
 * chatCopyTargets.test.ts.
 */
export function classifyToken(token: string): TokenKind | null {
  if (!token || token.length > MAX_TOKEN) return null
  if (/^https?:\/\/[^\s/]/i.test(token)) {
    return FORBIDDEN_URL.test(token) ? null : { kind: 'url', url: token }
  }
  const asPath = classifyPath(token)
  return asPath ? { kind: 'path', ...asPath } : null
}

// A URL may legitimately contain `?`, `*`, `|`, `{`..., so only control
// characters disqualify a URL token.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_URL = /[\u0000-\u001f\u007f]/

/** Pure path classifier; null when the token is not a path. */
export function classifyPath(token: string): { path: string; line?: string; withLine?: string } | null {
  if (!token || token.length > MAX_TOKEN) return null
  if (FORBIDDEN.test(token)) return null
  if (!token.includes('/') && !token.includes('\\')) return null

  let path = token
  let line: string | undefined
  let withLine: string | undefined
  const ref = LINE_REF.exec(token)
  if (ref) {
    path = ref[1] ?? token
    line = ref[2]
    withLine = token
  }

  if (WINDOWS_DRIVE.test(path)) return result(path, line, withLine)

  if (!path.includes('/')) return null // backslash-only, not a drive

  // Anchored forms.
  if (path.startsWith('//') || path === '/') return null
  if (path.startsWith('/') || path.startsWith('~/') || path.startsWith('./') || path.startsWith('../')) {
    return result(path, line, withLine)
  }

  // Bare relative: needs structure beyond "a slash". A scheme-like prefix
  // (`node:fs/promises`, `git@host:owner/repo`) is excluded because `:` is not
  // in SEGMENT, so no separate scheme check is needed (it could not fail).
  const endsWithSlash = path.endsWith('/')
  const segments = (endsWithSlash ? path.slice(0, -1) : path).split('/')
  if (segments.some((s) => s === '' || !SEGMENT.test(s))) return null
  if (!segments.some((s) => /[A-Za-z]/.test(s))) return null
  const last = segments[segments.length - 1] ?? ''
  const ext = EXTENSION.exec(last)
  const hasExtension = !endsWithSlash && ext !== null && /[A-Za-z]/.test(ext[0])
  const slashCount = path.split('/').length - 1
  if (hasExtension || slashCount >= 2 || endsWithSlash) return result(path, line, withLine)
  return null
}

function result(path: string, line?: string, withLine?: string) {
  return line === undefined ? { path } : { path, line, withLine }
}

// ---- pointer -> text -------------------------------------------------------

export interface CaretText {
  node: Text
  offset: number
}

/** Replaceable in tests (jsdom has neither caret API). */
export const caretProbe: { at: (x: number, y: number) => CaretText | null } = {
  at(x, y) {
    if (typeof document === 'undefined') return null
    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
      caretRangeFromPoint?: (x: number, y: number) => Range | null
    }
    let node: Node | null = null
    let offset = 0
    if (typeof doc.caretPositionFromPoint === 'function') {
      const pos = doc.caretPositionFromPoint(x, y)
      if (pos) { node = pos.offsetNode; offset = pos.offset }
    } else if (typeof doc.caretRangeFromPoint === 'function') {
      const range = doc.caretRangeFromPoint(x, y)
      if (range) { node = range.startContainer; offset = range.startOffset }
    }
    if (!node || node.nodeType !== 3) return null
    return { node: node as Text, offset }
  },
}

// ---- resolving actions -----------------------------------------------------

export type CopyActionId = 'copy-link' | 'copy-path' | 'copy-path-with-line' | 'copy-block' | 'copy-code'

export interface CopyAction {
  id: CopyActionId
  /** One of five fixed labels; never message content. */
  label: string
  /** Exactly the string to write to the clipboard. */
  text: string
}

const LABEL: Record<CopyActionId, string> = {
  'copy-link': 'Copy link',
  'copy-path': 'Copy path',
  'copy-path-with-line': 'Copy path with line',
  'copy-block': 'Copy block',
  'copy-code': 'Copy code',
}

function action(id: CopyActionId, text: string): CopyAction {
  return { id, label: LABEL[id], text }
}

/** Selector for elements that must keep the browser's own menu. */
const NATIVE_MENU_SELECTOR = 'input, textarea, select, button, [contenteditable]:not([contenteditable="false"])'
/** Message bodies that get the menu: assistant and user text. */
export const COPY_MENU_BODY_SELECTOR = '.msg.assistant, .msg.user'

/**
 * Decide what the cursor is on. `target` is the event target; `x`/`y` the
 * pointer position. Returns the ordered items, or null when nothing is
 * recognised (the caller must then leave the event alone).
 */
export function resolveCopyActions(target: EventTarget | null, x: number, y: number): CopyAction[] | null {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
  if (!el) return null
  if (el.closest(NATIVE_MENU_SELECTOR)) return null
  if (!el.closest(COPY_MENU_BODY_SELECTOR)) return null

  // A rendered link wins regardless of where inside it the pointer is.
  const anchor = el.closest('a[href]')
  const href = anchor?.getAttribute('href') ?? null
  if (anchor && isRenderableLinkHref(href)) return [action('copy-link', (href as string).trim())]

  const block = el.closest('pre')
  const inlineCode = block ? null : el.closest('code')

  // The token under the pointer, only from the text node the pointer is on.
  let token: string | null = null
  const caret = caretProbe.at(x, y)
  if (caret && caret.node.parentElement === el) token = extractToken(caret.node.data, caret.offset)
  const kind = token ? classifyToken(token) : null

  if (block) {
    const items: CopyAction[] = []
    if (kind?.kind === 'path') items.push(action('copy-path', kind.path))
    // Same source as the code-block copy button (lib/codeCopy.ts).
    const text = block.querySelector('code')?.textContent ?? block.textContent ?? ''
    if (text) items.push(action('copy-block', text))
    return items.length > 0 ? items : null
  }

  if (inlineCode) {
    const items: CopyAction[] = []
    const whole = inlineCode.textContent ?? ''
    if (kind?.kind === 'path' && kind.path !== whole) items.push(action('copy-path', kind.path))
    if (whole) items.push(action('copy-code', whole))
    return items.length > 0 ? items : null
  }

  if (kind?.kind === 'path') {
    const items = [action('copy-path', kind.path)]
    if (kind.withLine) items.push(action('copy-path-with-line', kind.withLine))
    return items
  }
  if (kind?.kind === 'url') return [action('copy-link', kind.url)]
  return null
}
