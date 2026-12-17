/**
 * #7363 (part 1) — what is under the cursor in a chat message, for the
 * right-click "copy" menu.
 *
 * The token and path rules (`extractTokenSpan`, `classifyPath`, `classifyToken`)
 * are pure. The DOM-dependent parts are small and replaceable: `caretProbe.at`
 * maps a pointer position to a text node + offset (jsdom has neither
 * `caretPositionFromPoint` nor `caretRangeFromPoint`), and
 * `geometryProbe.pointInRange` answers whether the pointer is on a range's
 * client rectangles (jsdom has no layout). Scope text is read from the DOM
 * (`collectScopeText`) and `getComputedStyle` decides where a run of text ends.
 *
 * Nothing here opens a file or a URL: it only reports what is under the pointer
 * (`resolveChatTarget`; the caller decides whether a path can be opened, see
 * `chatOpenPath.ts`). Chat text is never rewritten or styled. The copied strings come from DOM text or an href; menu
 * labels are fixed strings.
 */
import { isRenderableLinkHref } from './links'

// ---- token extraction ------------------------------------------------------

const WS = /\s/
const QUOTES = '"\'`'
const OPENERS = '([{<'
const CLOSERS = ')]}>'
const TRAILING_PUNCT = '.,;:!?'
const MAX_TOKEN = 1024

export interface TokenSpan {
  token: string
  /** Offsets of the stripped token inside the text it was taken from. */
  start: number
  end: number
}

/**
 * Expand `offset` (a caret position between characters) to the
 * whitespace-delimited token it touches, then trim wrapping quotes, backticks,
 * brackets, emphasis markers and trailing sentence punctuation. Returns null
 * when the caret touches no non-whitespace character, or the raw token is
 * longer than 1024 characters (checked before any trimming work).
 */
export function extractTokenSpan(text: string, offset: number): TokenSpan | null {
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
  while (start > 0 && !WS.test(text.charAt(start - 1)) && probe - start < MAX_TOKEN) start--
  while (end < text.length && !WS.test(text.charAt(end)) && end - probe < MAX_TOKEN) end++
  if (end - start > MAX_TOKEN) return null
  const span = trimSpan(text, start, end)
  return span.end > span.start ? { token: text.slice(span.start, span.end), ...span } : null
}

export function extractToken(text: string, offset: number): string | null {
  return extractTokenSpan(text, offset)?.token ?? null
}

function count(text: string, ch: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) if (text.charAt(i) === ch) n++
  return n
}

/** True when the first character opens a bracket whose match is the last character. */
function isWrappingPair(t: string): boolean {
  const k = OPENERS.indexOf(t.charAt(0))
  if (k < 0 || t.length < 2 || t.charAt(t.length - 1) !== CLOSERS.charAt(k)) return false
  const open = OPENERS.charAt(k)
  const close = CLOSERS.charAt(k)
  let depth = 0
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i)
    if (c === open) depth++
    else if (c === close) depth--
    if (depth === 0 && i < t.length - 1) return false
  }
  return depth === 0
}

function trimSpan(text: string, s0: number, e0: number): { start: number; end: number } {
  let s = s0
  let e = e0
  for (;;) {
    const bs = s
    const be = e
    const t = () => text.slice(s, e)
    // Trailing possessive.
    if (e - s > 2 && /^['\u2019]s$/.test(text.slice(e - 2, e))) e -= 2
    while (s < e && QUOTES.includes(text.charAt(s))) s++
    while (s < e && (QUOTES.includes(text.charAt(e - 1)) || TRAILING_PUNCT.includes(text.charAt(e - 1)))) e--
    if (isWrappingPair(t())) { s++; e-- }
    // A closer is dropped only when nothing in the token opened it, and an
    // opener only when nothing in the token closes it (`./app/[id]` stays whole).
    for (;;) {
      const k = CLOSERS.indexOf(text.charAt(e - 1))
      if (s < e && k >= 0 && count(t(), CLOSERS.charAt(k)) > count(t(), OPENERS.charAt(k))) e--
      else break
    }
    for (;;) {
      const k = OPENERS.indexOf(text.charAt(s))
      if (s < e && k >= 0 && count(t(), OPENERS.charAt(k)) > count(t(), CLOSERS.charAt(k))) s++
      else break
    }
    // Emphasis markers only when BOTH ends carry one.
    if (e - s > 1 && /[*_]/.test(text.charAt(s)) && /[*_]/.test(text.charAt(e - 1))) {
      while (s < e && /[*_]/.test(text.charAt(s))) s++
      while (e > s && /[*_]/.test(text.charAt(e - 1))) e--
    }
    if (s === bs && e === be) return { start: s, end: e }
  }
}

// ---- classification --------------------------------------------------------

export type TokenKind =
  | { kind: 'path'; path: string; line?: string; withLine?: string }
  | { kind: 'url'; url: string }

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/
const LINE_REF = /^(.+?):(\d+)(?::(\d+))?$/
const SEGMENT = /^[A-Za-z0-9._@+-]+$/
const EXTENSION = /\.[A-Za-z0-9]{1,8}$/
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[*?|<>{}\u0000-\u001f\u007f\u2026\p{Cf}]|\.\.\./u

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
const FORBIDDEN_URL = /[\u0000-\u001f\u007f\p{Cf}]/u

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

// ---- pointer -> text, geometry ---------------------------------------------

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

/**
 * Replaceable in tests (jsdom has no layout): is the pointer inside one of the
 * range's client rectangles (1 px tolerance)? The caret APIs return the NEAREST
 * position, so without this a click in blank space would pick up a token.
 */
export const geometryProbe: { pointInRange: (range: Range, x: number, y: number) => boolean } = {
  pointInRange(range, x, y) {
    if (typeof range.getClientRects !== 'function') return false
    const rects = Array.from(range.getClientRects())
    return rects.some((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1)
  },
}

/** Is there a non-collapsed selection with the pointer inside one of its rectangles? */
export function selectionContainsPoint(x: number, y: number): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false
  for (let i = 0; i < sel.rangeCount; i++) {
    if (geometryProbe.pointInRange(sel.getRangeAt(i), x, y)) return true
  }
  return false
}

/** Identity of the current selection, to tell "the browser added one" from "unchanged". */
export function selectionSignature(): string {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null
  if (!sel || sel.rangeCount === 0) return ''
  const r = sel.getRangeAt(0)
  return `${sel.isCollapsed ? 'c' : 'r'}|${r.startOffset}|${r.endOffset}|${sel.toString()}`
}

// ---- scope text ------------------------------------------------------------

const BLOCK_SELECTOR = 'p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, pre'
/** Per-message chrome that is not message text. */
const CHROME_SELECTOR = '.msg-timestamp, .msg-queued, .msg-attachments, .sr-only'

interface ScopeText {
  text: string
  pieces: { node: Text; start: number }[]
}

// Phrasing elements, used only where there is no layout information at all
// (computed `display` is empty). Everything else is then a run boundary.
const PHRASING = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'mark',
  'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var',
])
const SVG_NS = 'http://www.w3.org/2000/svg'

function isSvgRoot(n: Node): boolean {
  return n.nodeType === 1 && (n as Element).namespaceURI === SVG_NS && (n as Element).localName === 'svg'
}

/**
 * Is `el` an inline box, i.e. text on either side of it belongs to the same
 * run? Goes by computed `display`, falling back to the phrasing list when there
 * is no layout information. Only HTML elements reach here: diagrams (`svg`) are
 * skipped by the scope walk and never offered a token at all.
 */
function isInlineBox(el: Element): boolean {
  const display = getComputedStyle(el).display
  if (display) return display.startsWith('inline') || display === 'contents'
  return PHRASING.has(el.localName)
}

/**
 * The element a text node's run hangs off: its nearest ancestor inside `scope`
 * that is not an inline box (or `scope` itself). Two text nodes are one run only
 * when they share it. Cached per element so one walk stays linear.
 */
function runKey(el: Element, scope: Element, cache: Map<Element, Element>): Element {
  const hit = cache.get(el)
  if (hit) return hit
  const key = el === scope || !isInlineBox(el) || !el.parentElement ? el : runKey(el.parentElement, scope, cache)
  cache.set(el, key)
  return key
}

function collectScopeText(scope: Element): ScopeText {
  let text = ''
  const pieces: { node: Text; start: number }[] = []
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      // Diagram text is never part of a token read from the HTML around it.
      if (isSvgRoot(n) || (n.nodeType === 1 && (n as Element).matches(CHROME_SELECTOR))) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })
  const cache = new Map<Element, Element>()
  let lastKey: Element | undefined
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 1) {
      if ((n as Element).tagName === 'BR') text += '\n'
      continue
    }
    const node = n as Text
    const parent = node.parentElement
    if (!parent) continue
    const key = runKey(parent, scope, cache)
    if (lastKey !== undefined && key !== lastKey) text += '\n'
    lastKey = key
    pieces.push({ node, start: text.length })
    text += node.data
  }
  return { text, pieces }
}

function locate(scope: ScopeText, index: number, preferEnd: boolean): { node: Text; offset: number } | null {
  for (const p of scope.pieces) {
    const len = p.node.data.length
    const inside = preferEnd ? index > p.start && index <= p.start + len : index >= p.start && index < p.start + len
    if (inside) return { node: p.node, offset: index - p.start }
  }
  return null
}

/**
 * The whole token under the pointer within `scope`, or null. The token is built
 * from the scope's visible text (not one text node), and accepted only when the
 * pointer lies inside its on-screen rectangles.
 */
function tokenUnderPointer(scope: Element, el: Element, x: number, y: number): string | null {
  const caret = caretProbe.at(x, y)
  // The caret's text node must be a direct child of the element under the pointer.
  // A miss here only means no "Copy path" item, never a wrong one.
  if (!caret || caret.node.parentElement !== el || !scope.contains(caret.node)) return null
  const st = collectScopeText(scope)
  const piece = st.pieces.find((p) => p.node === caret.node)
  if (!piece) return null
  const span = extractTokenSpan(st.text, piece.start + Math.min(caret.offset, caret.node.data.length))
  if (!span) return null
  const a = locate(st, span.start, false)
  const b = locate(st, span.end, true)
  if (!a || !b) return null
  const range = document.createRange()
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  return geometryProbe.pointInRange(range, x, y) ? span.token : null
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

function pathActions(kind: TokenKind | null, skipPath?: string): CopyAction[] {
  if (kind?.kind !== 'path' || kind.path === skipPath) return []
  const items = [action('copy-path', kind.path)]
  if (kind.withLine) items.push(action('copy-path-with-line', kind.withLine))
  return items
}

/** A path (and 1-based line, when the text carries one) under the pointer, as written in the message. */
export interface PathUnderPointer {
  path: string
  line?: string
}

export interface ChatTarget {
  /** The copy items, in menu order. May be empty when only {@link openPath} applies. */
  actions: CopyAction[]
  /** The path the pointer is on, or null. A rendered link never yields one. */
  openPath: PathUnderPointer | null
}

function pathOf(kind: TokenKind | null): PathUnderPointer | null {
  if (kind?.kind !== 'path') return null
  return kind.line === undefined ? { path: kind.path } : { path: kind.path, line: kind.line }
}

/**
 * Decide what the cursor is on. `target` is the event target; `x`/`y` the
 * pointer position. Returns null when nothing is recognised (the caller must
 * then leave the event alone). Links, inline code and code blocks are
 * recognised from the element alone; only a path and a bare-URL "Copy link"
 * need the token under the pointer. `openPath` is the path token itself, also
 * when it is the whole of an inline code span (which has no "Copy path" item,
 * since "Copy code" copies the same text).
 */
export function resolveChatTarget(target: EventTarget | null, x: number, y: number): ChatTarget | null {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
  if (!el) return null
  if (el.closest(NATIVE_MENU_SELECTOR)) return null
  const body = el.closest(COPY_MENU_BODY_SELECTOR)
  if (!body) return null

  const anchor = el.closest('a[href]')
  const href = anchor?.getAttribute('href') ?? null
  if (anchor && isRenderableLinkHref(href)) return { actions: [action('copy-link', (href as string).trim())], openPath: null }

  // Diagram text (a wrapped or split label has no reliable token) is left to the
  // browser's own menu.
  if (el.namespaceURI === SVG_NS || el.closest('svg')) return null

  const block = el.closest('pre')
  if (block) {
    const items: CopyAction[] = []
    const kind = classifyOrNull(tokenUnderPointer(block, el, x, y))
    items.push(...pathActions(kind).slice(0, 1))
    // Same source as the code-block copy button (lib/codeCopy.ts).
    const text = block.querySelector('code')?.textContent ?? block.textContent ?? ''
    if (text) items.push(action('copy-block', text))
    return items.length > 0 ? { actions: items, openPath: pathOf(kind) } : null
  }

  const inlineCode = el.closest('code')
  if (inlineCode) {
    const items: CopyAction[] = []
    const whole = inlineCode.textContent ?? ''
    const kind = classifyOrNull(tokenUnderPointer(inlineCode, el, x, y))
    items.push(...pathActions(kind, whole).slice(0, 1))
    if (whole) items.push(action('copy-code', whole))
    return items.length > 0 ? { actions: items, openPath: pathOf(kind) } : null
  }

  const nearest = el.closest(BLOCK_SELECTOR)
  const scope = nearest && body.contains(nearest) ? nearest : body
  const kind = classifyOrNull(tokenUnderPointer(scope, el, x, y))
  if (kind?.kind === 'path') return { actions: pathActions(kind), openPath: pathOf(kind) }
  if (kind?.kind === 'url') return { actions: [action('copy-link', kind.url)], openPath: null }
  return null
}

/** The copy items for the cursor position (see {@link resolveChatTarget}), or null. */
export function resolveCopyActions(target: EventTarget | null, x: number, y: number): CopyAction[] | null {
  return resolveChatTarget(target, x, y)?.actions ?? null
}

function classifyOrNull(token: string | null): TokenKind | null {
  return token ? classifyToken(token) : null
}
