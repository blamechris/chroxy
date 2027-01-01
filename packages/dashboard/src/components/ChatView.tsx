/**
 * ChatView — scrollable message list with auto-scroll and thinking indicator.
 *
 * Ports auto-scroll logic from dashboard-app.js (lines 449-460):
 * - Detects user scroll-up, pauses auto-scroll
 * - Shows scroll-to-bottom button when scrolled up
 * - Deduplicates messages by id for reconnect replay
 *
 * #5561 — the message list is windowed (virtualized) above a row-count
 * threshold. Long sessions previously mapped the ENTIRE deduped array to the
 * DOM (the responsiveness wall the issue names); now only the rows intersecting
 * the viewport (plus a small overscan) mount, with top/bottom spacer divs
 * preserving scroll geometry. Below the threshold every row renders exactly as
 * before — no behaviour change for short histories. Mirrors the mobile #5534
 * patterns: pinned-to-bottom while streaming, scroll position preserved when
 * scrolled up, and an id-keyed expand registry so tool-bubble expand state
 * survives a row scrolling out of and back into the window.
 */
import { memo, useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo, type ReactNode, type CSSProperties } from 'react'
import { UNCERTAIN_DELIVERY_NOTICE, daemonQueuedMessages, queuedMessagePositions, type QueuedSessionMessage, bumpRenderCount, formatThinkingFooter, lastThinkingLines, THINKING_WINDOW_LINES, type ChatActivityState, type MessageAttachment } from '@chroxy/store-core'
import { WorkingIndicator } from './WorkingIndicator'
import { MarkdownBody } from './MarkdownBody'
import { CopyButton } from './CopyButton'
import { isRenderableImageUri } from '../utils/attachment-preview'
import { displayFileName } from '../utils/document-utils'
import { MessageRowShell } from './MeasuredRow'
import { ChatExpandContext, type ChatExpandRegistry } from './chatExpandRegistry'
import { useWindowedRange } from './useWindowedRange'
import { useToastBottomOffset } from './useToastBottomOffset'
import { TranscriptSearchBar } from './TranscriptSearchBar'
import { useTranscriptSearch } from '../hooks/useTranscriptSearch'
import { useChatCopyMenu } from '../hooks/useChatCopyMenu'
import type { SearchableRow } from '../lib/transcriptSearch'
import { EDIT_QUEUED_UNAVAILABLE_NOTICE } from '../lib/edit-queued'

/* ---- Sender Icons ---- */

const iconCircle: CSSProperties = {
  width: 24,
  height: 24,
  borderRadius: '50%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  fontSize: 13,
  lineHeight: 1,
}

/** Sparkle icon for assistant messages */
function AssistantIcon() {
  return (
    <span
      className="sender-icon sender-icon-assistant"
      style={{ ...iconCircle, background: 'var(--accent-blue-subtle, rgba(96, 165, 250, 0.15))', color: 'var(--accent-blue, #60a5fa)' }}
      aria-hidden="true"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 2L14.09 8.26L20 9.27L15.55 13.97L16.91 20L12 16.9L7.09 20L8.45 13.97L4 9.27L9.91 8.26L12 2Z" />
      </svg>
    </span>
  )
}

/** User silhouette icon for user messages */
function UserIcon() {
  return (
    <span
      className="sender-icon sender-icon-user"
      style={{ ...iconCircle, background: 'var(--accent-green-subtle, rgba(74, 222, 128, 0.15))', color: 'var(--accent-green, #4ade80)' }}
      aria-hidden="true"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z" />
      </svg>
    </span>
  )
}

/** Gear icon for system messages */
function SystemIcon() {
  return (
    <span
      className="sender-icon sender-icon-system"
      style={{ ...iconCircle, background: 'var(--bg-secondary, rgba(148, 163, 184, 0.15))', color: 'var(--text-dim, #94a3b8)' }}
      aria-hidden="true"
    >
      <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
        <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.49.49 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 00-.48-.41h-3.84a.48.48 0 00-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 00-.59.22L2.74 8.87a.48.48 0 00.12.61l2.03 1.58c-.05.3-.07.63-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.26.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1112 8.4a3.6 3.6 0 010 7.2z" />
      </svg>
    </span>
  )
}

/** Returns the appropriate icon for a message type, or null if none needed */
function senderIconFor(type: string): ReactNode | null {
  switch (type) {
    case 'response': return <AssistantIcon />
    case 'user_input': return <UserIcon />
    case 'system': return <SystemIcon />
    default: return null
  }
}

export interface ChatViewMessage {
  id: string
  /**
   * Discriminator for rendering. `tool_group` (#3747) is a synthetic type
   * emitted by the App.tsx grouping pass — it has no store-side equivalent
   * and is always rendered through the `renderMessage` callback.
   * `permission-expired-summary` (#7365) is likewise synthetic — spliced in
   * by `useChatMessages.ts` (`utils/permissionExpiredSummaryRows.ts`) and
   * always rendered through `renderMessage` via a payload lookup, the same
   * shape `tool_group` uses.
   * `permission-group` (#6894) is synthetic too: one compact line for a run of
   * identical resolved permission prompts, spliced in by `useChatMessages.ts`
   * (`utils/permissionGroupRows.ts`) and rendered through `renderMessage`.
   */
  type: 'response' | 'user_input' | 'system' | 'error' | 'thinking' | 'tool_use' | 'tool_group' | 'permission-expired-summary' | 'permission-group'
  content: string
  timestamp: number
  isStreaming?: boolean
  /**
   * #6756: on a `thinking` row, whether reasoning content is still streaming
   * (drives ThinkingBody's "Thinking…" vs "Thought" label). Mirrored from the
   * store ChatMessage; distinct from `isStreaming` (the response text stream).
   */
  thinkingStreaming?: boolean
  /**
   * #6756: on a `thinking` row, the accumulated reasoning hit the size cap and
   * further deltas were dropped — ThinkingBody appends a "[thinking truncated]"
   * marker so the cut is never silent.
   */
  thinkingTruncated?: boolean
  /**
   * #6391 (chat-redesign footer-stat): on a `thinking` row, the reasoning
   * block's measured elapsed time (ms) — ThinkingBody renders it as
   * `thought for Xs`. Undefined on old sessions → the label stays "Thought".
   */
  thinkingDurationMs?: number
  /**
   * #6391 (chat-redesign footer-stat): on a `thinking` row, the reasoning
   * block's token count — appended as ` · N tokens`. Undefined for providers
   * that don't separate reasoning tokens (claude SDK/BYOK) → clause omitted.
   */
  thinkingTokens?: number
  /**
   * #4476: structured error code mirrored from the store ChatMessage.
   * Renderers may switch on this to surface a distinct variant for known
   * error categories (e.g. `'stream_stall'` → chip + retry). Undefined
   * for legacy errors without a structured code.
   */
  code?: string
  /** #6632: attachments on a user_input message, for transcript previews. */
  attachments?: MessageAttachment[]
  /** #9795: a follow-up a Stop discarded before it was sent (the reason); drawn as "Not sent". */
  notSent?: string
}

export interface ChatViewProps {
  messages: ChatViewMessage[]
  isStreaming: boolean
  /**
   * #7363 (part 2) — Cmd/Ctrl+click and "Open in Files" on a path in a message.
   * Default on. A view of some OTHER conversation (the transcript viewer) must
   * pass false: its paths belong to another folder, not the active session's.
   */
  openPathInFiles?: boolean
  /** Show thinking indicator during pre-streaming busy state */
  isBusy?: boolean
  /**
   * Chat redesign #6392 (presence rail): the canonical chat-activity state
   * ('idle'|'thinking'|'busy'|'waiting'|'error') from store-core's
   * `deriveChatActivity`. Drives the colour + motion of the left-edge presence
   * rail via a `data-activity-state` attribute — the same wiring the Phase 1
   * composer hairline uses. Undefined → the rail stays idle (neutral).
   */
  chatActivityState?: ChatActivityState
  /** #6392 — a `var(--token)` colour (from the shared tool-presentation registry)
   *  for the presence rail when a tool is mid-flight, so the rail reflects WHICH
   *  tool is running. undefined → the rail keeps its activity-state colour. */
  inFlightToolColor?: string
  /**
   * #8231 — true while the connection is not settled (connecting, reconnecting,
   * restarting, down). An empty list then means "history has not arrived", not
   * "nothing was said". Session switches are NOT covered here: the parent shows
   * a skeleton instead of ChatView for those, and the replay that follows the
   * switch is covered by `replaying` + `settleKey`.
   */
  loading?: boolean
  /**
   * #8231 — true between a `history_replay_start` and its `history_replay_end`
   * for the active session. Messages stay `[]` for that whole window, so the
   * first-run hint must not show in it.
   */
  replaying?: boolean
  /**
   * #8231 — opt-in for the first-run hint. Only the main chat (which has an
   * input box below it) passes this; the System pane and the read-only
   * transcript viewer mount ChatView too and must never show it.
   */
  showEmptyHint?: boolean
  /**
   * #8231 — identity of the (session, connection phase) the transcript belongs
   * to. Whenever it changes the hint is held back for `EMPTY_HINT_SETTLE_MS`
   * again: an EMPTY session may receive no replay frames at all, so the absence
   * of a replay alone can never prove "nothing here", and a pure delay fails
   * for long histories — the two are combined.
   */
  settleKey?: string
  /** Optional custom renderer. Return a node to override default rendering, or null to fall back. */
  renderMessage?: (msg: ChatViewMessage) => ReactNode | null
  /**
   * #4398 — when true, the ChatView is mounted but hidden via a parent
   * `display:none` wrapper (sibling-tab kept-alive pattern from #4305).
   * The memo wrapper below uses this flag to skip re-renders entirely
   * while hidden: parent prop changes from store updates won't trigger
   * markdown re-parsing or renderMessage invocations. On the first render
   * after `hidden` flips back to false, React applies the latest props
   * in a single batch, so user-visible state is up-to-date instantly.
   *
   * Hook-local state (`userScrolledUp`, scroll position, child
   * `ToolGroup`/`ToolBubble` expand state) is preserved across the
   * hidden window because the component instance never unmounts.
   */
  hidden?: boolean
  /**
   * #5780 — monotonically-increasing nonce the parent bumps when the user
   * performs an explicit "jump to the latest" action. Today that is sending a
   * message; wiring approve/answer flows is tracked in #5786. Unlike the
   * count-change auto-follow — which deliberately leaves a scrolled-up reader in place —
   * a bump here ALWAYS snaps the view to the bottom and clears
   * `userScrolledUp`, because the user just acted on the conversation and
   * expects to see their input plus the incoming response. A nonce (rather
   * than an imperative ref handle) keeps ChatView's memo wrapper intact and
   * is robust to rapid sends: each distinct value fires the effect exactly
   * once. The initial value is ignored (the mount effect already lands at
   * the bottom); only changes trigger a scroll.
   */
  scrollToBottomSignal?: number
  /** An explicit jump to a pending permission, including one outside the rendered window. */
  revealMessage?: { id: string }
  /** Entries in authoritative queue order, including daemon wakes. */
  queuedMessages?: readonly QueuedSessionMessage[]
  /**
   * #5939 (epic #5935 ④): ids of `user_input` messages currently held in the
   * server's outgoing queue (send-while-busy). A row whose id is in this set
   * renders a "Queued" badge + a cancel affordance instead of a plain sent
   * bubble; the badge clears when the id leaves the set (flush / cancel /
   * interrupt). A `Set` of scalars keeps the per-row prop a stable boolean so
   * the row memo still skips unaffected rows.
   */
  queuedIds?: ReadonlySet<string>
  /** #5939: cancel a single queued follow-up by its message id (cancel_queued). */
  onCancelQueued?: (id: string) => void
  /**
   * #6628: edit a still-queued follow-up before it flushes. The parent reopens
   * the message text in the composer for editing and cancels the queued entry
   * (cancel + re-send, reusing `cancel_queued`); the caller supplies both the id
   * and the current text so the composer can be pre-filled.
   */
  onEditQueued?: (id: string, text: string) => void
  /**
   * Refs #6907: queued messages this client positively knows are text-only. Edit
   * (cancel-and-reopen) restores text alone, so any other queued message (files,
   * a peer's, replayed) gets no Edit, only Cancel.
   */
  queuedEditableIds?: ReadonlySet<string>
  /** #10088: put a not-sent message's text back in the composer (only when it is empty). */
  onRestoreNotSent?: (id: string, text: string) => void
  /** #10324: user bubbles whose delivery remains uncertain. */
  uncertainDeliveryIds?: ReadonlySet<string>
  /** #10088: the not-sent bubbles this client may offer Edit on (its own queued sends turned away retry-safe). */
  restorableNotSentIds?: ReadonlySet<string>
  /**
   * #5953 (epic #5951): label for the in-chat "Agent is working" indicator
   * shown at the streaming tail. The parent derives it from the active session's
   * in-flight tool ("Running Bash…") or passes nothing for the generic default
   * ("Agent is working…"). A stable string so it doesn't churn per token.
   */
  workingLabel?: string
  /**
   * #6788 — monotonically-increasing nonce the parent bumps to summon the
   * in-session find bar (Cmd/Ctrl+F). A nonce (rather than a boolean) keeps
   * ChatView's memo wrapper intact and re-opens the bar reliably even if it
   * was already open. The initial value is ignored; only changes open it.
   * Undefined → the find affordance is never summoned (e.g. the System tab).
   */
  openSearchSignal?: number
  /**
   * #6788 — optional per-row searchable-text extractor for in-session find.
   * The parent supplies it so collapsed `tool_group` rows (whose ChatViewMessage
   * `content` is empty) still match on their inner tool summaries + results.
   * When omitted, find matches against each row's `content`. Must be stable
   * (memoized) — it feeds a memoized searchable-row list.
   */
  getSearchText?: (msg: ChatViewMessage) => string
}

const TYPE_CLASS: Record<string, string> = {
  response: 'assistant',
  user_input: 'user',
  system: 'system',
  error: 'error',
  thinking: 'thinking',
  tool_use: 'tool',
}

/**
 * #5780 — "near the bottom" tolerance (px). A new incoming message/tool result
 * auto-follows ONLY when the viewport is within this distance of the bottom, so
 * a user who has scrolled up to read history keeps their position. Widened from
 * 60 to 100 to match the standard chat affordance (a small manual nudge off the
 * very bottom still counts as "following the conversation").
 */
const SCROLL_THRESHOLD = 100

/**
 * #7399 — minimum ACCUMULATED finger travel (px) that counts as a deliberate
 * touch drag rather than the jitter of a finger resting on the list.
 *
 * Accumulated, not per-event: a slow drag on a 120Hz panel delivers ~3px per
 * `touchmove`, so a per-event comparison rejected every one of them and the
 * reader stayed pinned for the whole gesture — this bug, unfixed, on touch.
 *
 * The accumulator is plain NET signed travel since `touchstart`, with no
 * reversal reset. A reset was written first and then removed: a symmetric
 * wobble nets ~zero with or without it, and an asymmetric one is real travel
 * that should register — so no test could tell the two implementations apart,
 * and a mutant that deleted the reset survived the whole suite. An untestable
 * refinement is not a guard.
 */
const TOUCH_INTENT_SLOP = 4

/**
 * #7399 — keys that scroll the list toward history, and toward the tail. A key
 * press is read as INTENT directly, because the position it produces is not
 * usable evidence while the streaming re-pin loop is running (see
 * `handleWheel`). `Space`/`Shift+Space` are deliberately absent: Space
 * activates a focused control, and every reachable target here (a row's copy
 * button, an expandable tool row) is one.
 */
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])
const SCROLL_DOWN_KEYS = new Set(['ArrowDown', 'PageDown', 'End'])

/** Sub-pixel slack when comparing scroll geometry. */
const SCROLL_EPSILON = 1

/**
 * #7399 review — hard ceiling on the pin pause a held pointer opens. The
 * release listeners below cover every ordinary ending, but a `pointerdown`
 * whose `pointerup` never arrives (a context menu that runs a nested event
 * loop, a drag released outside the window, an engine that dispatches the
 * press but not the release) would otherwise pause the pin FOREVER — and
 * silently, since `userScrolledUp` stays false so no scroll-to-bottom button
 * appears. A pause that cannot latch is worth more than one that is merely
 * unlikely to.
 */
const POINTER_PAUSE_MAX_MS = 10_000

/**
 * #7399 — how close to the bottom (px) the viewport must get before a reader
 * who scrolled up is considered to be FOLLOWING again.
 *
 * Deliberately much tighter than SCROLL_THRESHOLD: the two directions cannot
 * share a threshold. Leaving the follow uses the wide band (a small nudge off
 * the bottom is still "following the conversation"), but resuming it on the
 * same band re-opens this bug at small scale — a 40px scroll-up lands INSIDE
 * the band, so the next scroll event would classify the reader as at-bottom,
 * hand them back to the re-pin loop, and they could never accumulate enough
 * movement to escape. A few px of slack absorbs sub-pixel scrollTop rounding;
 * anything more is a user who has not actually returned to the bottom.
 */
const RESUME_FOLLOW_THRESHOLD = 8

/**
 * #7399 review — did a scroller INSIDE the list consume this gesture?
 *
 * `.chat-messages` contains scrollable descendants: `.question-prompt--multi`
 * (`max-height: 60vh; overflow-y: auto; overscroll-behavior: contain`) and
 * `ToolGroup`'s result `<pre>` (`max-height: 180px; overflow: auto`). A wheel
 * or touch inside one of those moves that element, not the list — but the
 * event still bubbles to the list's handlers. Reading it as list-scroll intent
 * killed the auto-follow while the list had not moved a pixel, and
 * `overscroll-behavior: contain` means no outer `scroll` event ever arrives to
 * correct the mistake. That is worst in exactly the #4652 scenario: reading an
 * AskUserQuestion form mid-stream.
 *
 * A nested scroller only consumes the gesture while it can still move in that
 * direction; once it is at its own end the event legitimately belongs to the
 * list, which is why the check is direction-aware rather than a blanket
 * "is there a scroller in the path".
 */
function consumedByNestedScroller(target: EventTarget | null, container: HTMLElement, up: boolean): boolean {
  let node = target instanceof Element ? target : null
  while (node && node !== container) {
    if (node.scrollHeight - node.clientHeight > SCROLL_EPSILON) {
      const overflowY = getComputedStyle(node).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll') {
        const room = up
          ? node.scrollTop > SCROLL_EPSILON
          : node.scrollTop < node.scrollHeight - node.clientHeight - SCROLL_EPSILON
        if (room) return true
      }
    }
    node = node.parentElement
  }
  return false
}

/**
 * #7399 review — ArrowUp is caret movement, not scrolling, inside a text entry
 * or a widget that owns arrow-key navigation.
 */
function isTextEntryTarget(el: HTMLElement | null): boolean {
  if (!el) return false
  if (el.isContentEditable) return true
  if (/^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true
  const role = el.getAttribute('role')
  return role === 'textbox' || role === 'combobox' || role === 'listbox' || role === 'menu' || role === 'menuitem'
}

/**
 * #6788 — headroom (px) left above a search match when the list scrolls to it,
 * so the matched row lands just below the top edge rather than flush against it
 * (mirrors the mobile `y - 80` headroom / `viewPosition: 0` landing).
 */
const SEARCH_SCROLL_HEADROOM = 80

/**
 * #6788 — stable empty searchable-row list handed to the search hook until the
 * find bar is first summoned, so the per-row text extraction never runs (and
 * never churns memo identity) for sessions that never open find.
 */
const NO_SEARCH_ROWS: SearchableRow[] = []

/**
 * #5561 — fallback `gap` between rows in `.chat-messages` (theme/components.css).
 * Folded into the windowing height math so the spacer heights match the real
 * scroll geometry. The live value is read from `getComputedStyle().rowGap` at
 * runtime (it drops to 8px under the narrow-viewport media query in
 * components.css), so this constant is only the fallback used when computed
 * style is unavailable (jsdom) or unparseable. Keep in sync with the CSS base
 * rule (`.chat-messages { gap: 12px }`).
 */
const CHAT_MESSAGES_ROW_GAP = 12

/**
 * Read the live row gap (px) from the scroll container's computed style so the
 * windowing math tracks the responsive `.chat-messages` gap (12px desktop / 8px
 * narrow). Falls back to {@link CHAT_MESSAGES_ROW_GAP} when computed style is
 * unavailable (jsdom returns `''`) or yields a non-finite value.
 */
function readRowGap(el: HTMLElement | null): number {
  if (!el || typeof getComputedStyle !== 'function') return CHAT_MESSAGES_ROW_GAP
  const raw = getComputedStyle(el).rowGap
  const parsed = parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : CHAT_MESSAGES_ROW_GAP
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  let h = d.getHours()
  const m = d.getMinutes().toString().padStart(2, '0')
  const ampm = h >= 12 ? 'PM' : 'AM'
  h = h % 12 || 12
  return `${h}:${m} ${ampm}`
}

const IS_DEV = typeof import.meta !== 'undefined' && Boolean(import.meta.env?.DEV)

/**
 * #5516 (epic #5514): the default (non-renderMessage) message row, extracted
 * into a memoized component so a streaming delta flush only re-runs the
 * markdown parse (`renderMarkdown`) for the ONE message whose content changed.
 *
 * Before #5516 every store update re-ran the whole `dedupedMessages.map`,
 * calling `renderMarkdown(msg.content)` inline for EVERY response/tool_use row
 * — an O(conversation) markdown re-parse ~10×/sec while streaming. By keying
 * the memo on the render-affecting scalars (id/type/content/timestamp), only
 * the tail bubble (whose content is appended each flush) re-parses; the rest of
 * the transcript is skipped entirely. The store hands each row a fresh object
 * per render, so a shallow scalar compare — not reference equality — is what
 * makes the skip fire.
 */
/** Row container class for a message type (was computed inline in the map). */
function rowClassFor(type: string, hasIcon: boolean): string {
  if (type === 'user_input') return 'msg-row msg-row-user'
  if (type === 'system') return 'msg-row msg-row-system'
  return hasIcon ? 'msg-row' : ''
}

/**
 * Chat redesign #6391 (slice 6 + footer-stat): thinking renders as a quiet,
 * collapsed disclosure instead of a standing wall of reasoning text — "▸
 * Thinking…" while it streams, and once done a compact turn-footer stat
 * "▸ thought for 4.2s · 128 tokens" (the signature-moment §5 footnote). Click
 * reveals the full reasoning. The footer degrades gracefully: the server stamps
 * `durationMs` on the thinking stream_end, but old sessions (and the token
 * count, which the claude SDK/BYOK providers can't cleanly separate) may be
 * absent — with neither stat the label falls back to a bare "Thought". The
 * row's MeasuredRow ResizeObserver re-measures on toggle, so the virtualized
 * list stays correct.
 */
function ThinkingBody({ content, streaming, truncated, durationMs, tokens }: { content: string; streaming: boolean; truncated?: boolean; durationMs?: number; tokens?: number }) {
  const [expanded, setExpanded] = useState(false)
  // Compose the footer text from whatever stats arrived; empty when none, so we
  // fall back to the bare "Thought" label (old sessions / no measured stats).
  const footer = formatThinkingFooter({ durationMs, tokens })
  const label = streaming ? 'Thinking…' : (footer || 'Thought')
  return (
    <div className="thinking-body">
      <button
        type="button"
        className="thinking-toggle"
        data-testid="thinking-toggle"
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation()
          setExpanded(v => !v)
        }}
      >
        {expanded ? '▾' : '▸'} {label}
      </button>
      {/* #8514: while the block streams (and is not expanded) show a fixed-height
          window of its last lines; it is gone once the block ends, leaving only
          the "thought for" line. Replayed blocks are never streaming. */}
      {streaming && !expanded && content.trim() !== '' && (
        <div className="thinking-window" data-testid="thinking-window" style={{ ['--thinking-window-lines' as string]: THINKING_WINDOW_LINES }}>
          {lastThinkingLines(content)}
        </div>
      )}
      {expanded && (
        <div className="thinking-full">
          {content}
          {/* #6756 — the store bounded this bubble at MAX_THINKING_CONTENT_LEN
              and dropped further deltas; say so instead of cutting silently. */}
          {truncated && (
            <div className="thinking-truncated" data-testid="thinking-truncated">
              … [thinking truncated]
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const DefaultMessageRow = memo(function DefaultMessageRow({
  id,
  type,
  content,
  timestamp,
  isStreaming,
  thinkingStreaming,
  thinkingTruncated,
  thinkingDurationMs,
  thinkingTokens,
  attachments,
  queued,
  notSent,
  deliveryUncertain,
  onCancelQueued,
  onEditQueued,
  editQueuedUnavailable,
  onRestoreNotSent,
  queuePosition,
}: {
  id: string
  type: ChatViewMessage['type']
  content: string
  timestamp: number
  isStreaming?: boolean
  /** #6756: on a `thinking` row, whether reasoning content is still streaming
   *  (drives the ThinkingBody "Thinking…" vs "Thought" label). */
  thinkingStreaming?: boolean
  /** #6756: on a `thinking` row, the reasoning content hit the size cap —
   *  ThinkingBody appends a "[thinking truncated]" marker. */
  thinkingTruncated?: boolean
  /** #6391: on a `thinking` row, the reasoning block's elapsed time (ms) →
   *  ThinkingBody's `thought for Xs` footer. */
  thinkingDurationMs?: number
  /** #6391: on a `thinking` row, the reasoning block's token count →
   *  appended as ` · N tokens`. */
  thinkingTokens?: number
  /** #6632: user-message attachments (images/documents) to preview. */
  attachments?: ChatViewMessage['attachments']
  /** #5939: this user_input is held in the server's outgoing queue. */
  queued?: boolean
  deliveryUncertain?: boolean
  /** #9795: this user_input was discarded by a Stop before it was sent. Wins over `queued`. */
  notSent?: boolean
  /** #5939: cancel this queued follow-up (stable callback from ChatView). */
  onCancelQueued?: (id: string) => void
  /** #6628: edit this queued follow-up — reopen its text in the composer and
   *  cancel the queued entry (stable callback from ChatView). */
  onEditQueued?: (id: string, text: string) => void
  /** Refs #6907: Edit is withheld for this queued message (it has files, or this client cannot tell); say so and keep Cancel. */
  editQueuedUnavailable?: boolean
  /** #10088: put a not-sent message's text back in the composer (only when it is empty). */
  onRestoreNotSent?: (id: string, text: string) => void
  /** #6392: 1-based send position among queued follow-ups, shown only when more
   *  than one is queued (so a lone queued message stays a plain "Queued"). */
  queuePosition?: number
}) {
  // Dev-only render tally — proves (in the memoization test + ad-hoc
  // profiling) non-tail rows don't re-render on a delta flush. Never read on
  // the hot path.
  if (IS_DEV) bumpRenderCount(`ChatMessageRow:${id}`)

  // Derive icon from `type` INSIDE the memo. Computing it in the parent map
  // would hand the memo a fresh `icon` JSX element identity every render and
  // defeat the skip — every prop must be a stable scalar. The outer `.msg-row`
  // container (class + data-testid) is now rendered by ChatView's row shell
  // (`MessageRowShell`, #5561) so the measurement ResizeObserver can attach to
  // the same element that carries the flex layout; this memo renders only the
  // inner content.
  const icon = senderIconFor(type)

  const body =
    type === 'response' || type === 'tool_use'
      // #6625: modifier-click opens a rendered link; plain click keeps selection.
      // #6793: same container also owns the per-code-block copy button click.
      // #6754: MarkdownBody renders ```mermaid fences as diagrams (and keeps the
      // single-innerHTML fast path + delegated click handler for everything else).
      ? <MarkdownBody content={content} />
      : type === 'thinking'
        ? <ThinkingBody content={content} streaming={!!thinkingStreaming} truncated={thinkingTruncated} durationMs={thinkingDurationMs} tokens={thinkingTokens} />
        : content

  return (
    <>
      {type !== 'user_input' && icon}
      <div className={`msg ${TYPE_CLASS[type] || 'assistant'}${isStreaming ? ' streaming' : ''}${queued && !notSent ? ' queued' : ''}`}>
        {/* #6631: a subtle copy control on assistant responses (not while still
            streaming — copy the finished text). Room for future per-response
            actions alongside it. */}
        {type === 'response' && !isStreaming && content.trim() !== '' && <CopyButton content={content} />}
        {body}
        {/* #6632: preview what the user attached — image thumbnails (only for a
            renderable, safe image URI), otherwise a filename chip. A resumed
            session's stripped `data:` URI, or a non-image document, falls back to
            the chip so the user still sees WHAT was attached. */}
        {type === 'user_input' && attachments && attachments.length > 0 && (
          <div className="msg-attachments" data-testid={`msg-attachments-${id}`}>
            {attachments.map((att) =>
              att.type === 'image' && isRenderableImageUri(att.uri) ? (
                <img
                  key={att.id}
                  className="msg-attachment-image"
                  src={att.uri}
                  alt={att.name}
                  title={att.name}
                  loading="lazy"
                  decoding="async"
                  data-testid={`msg-attachment-image-${att.id}`}
                />
              ) : (
                <span key={att.id} className="msg-attachment-doc" title={displayFileName(att.name)} data-testid={`msg-attachment-doc-${att.id}`}>
                  <span aria-hidden="true">{att.type === 'image' ? '🖼' : '📄'}</span> {displayFileName(att.name)}
                </span>
              ),
            )}
          </div>
        )}
        {deliveryUncertain && type === 'user_input' && (
          <div className="msg-delivery-uncertain" data-testid={`msg-delivery-uncertain-${id}`}>
            <span>{UNCERTAIN_DELIVERY_NOTICE}</span>
          </div>
        )}
        {notSent && type === 'user_input' && (
          <span className="msg-queued" data-testid={`msg-not-sent-${id}`}>
            <span className="msg-queued-label msg-queued-label--not-sent">Not sent</span>
            {onRestoreNotSent && (
              <button
                type="button"
                className="msg-queued-edit"
                aria-label="Put the unsent message back in the composer"
                title="Put the unsent message back in the composer"
                data-testid={`msg-not-sent-restore-${id}`}
                onClick={() => onRestoreNotSent(id, content)}
              >
                Edit
              </button>
            )}
          </span>
        )}
        {queued && !notSent && (
          <span className="msg-queued" data-testid={`msg-queued-${id}`}>
            <span className="msg-queued-label">Queued</span>
            {queuePosition != null && (
              <span className="msg-queued-position" data-testid={`msg-queued-position-${id}`}>#{queuePosition}</span>
            )}
            {onEditQueued && type === 'user_input' && (
              <button
                type="button"
                className="msg-queued-edit"
                aria-label="Edit queued message"
                title="Edit queued message"
                data-testid={`msg-queued-edit-${id}`}
                onClick={() => onEditQueued(id, content)}
              >
                Edit
              </button>
            )}
            {editQueuedUnavailable && type === 'user_input' && (
              <span className="msg-queued-edit-unavailable" data-testid={`msg-queued-edit-unavailable-${id}`}>
                {EDIT_QUEUED_UNAVAILABLE_NOTICE}
              </span>
            )}
            {onCancelQueued && (
              <button
                type="button"
                className="msg-queued-cancel"
                aria-label={type === 'system' ? 'Cancel daemon wake' : 'Cancel queued message'}
                title={type === 'system' ? 'Cancel daemon wake' : 'Cancel queued message'}
                data-testid={`msg-queued-cancel-${id}`}
                onClick={() => onCancelQueued(id)}
              >
                ✕
              </button>
            )}
          </span>
        )}
        {timestamp > 0 && <span className="msg-timestamp">{formatTime(timestamp)}</span>}
      </div>
      {type === 'user_input' && icon}
    </>
  )
})

/** #8231 — how long after a session/phase change an empty list is believed. */
export const EMPTY_HINT_SETTLE_MS = 500

function ChatViewImpl({ messages: transcriptMessages, queuedMessages, isStreaming, openPathInFiles = true, isBusy, loading, replaying, showEmptyHint, settleKey, chatActivityState, inFlightToolColor, renderMessage, scrollToBottomSignal, revealMessage, queuedIds, onCancelQueued, onEditQueued, queuedEditableIds, onRestoreNotSent, restorableNotSentIds, uncertainDeliveryIds, workingLabel, openSearchSignal, getSearchText }: ChatViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  // #8231 — settle window for the first-run hint: restarts whenever the
  // (session, phase) identity changes, and is torn down on change/unmount.
  // DERIVED from the key the timer last fired for, not reset in an effect: an
  // effect-reset would leave `settled` true for the one render in which the key
  // changed, painting the hint for a commit.
  // Boxed so an undefined `settleKey` (no prop) can still settle.
  const [settledFor, setSettledFor] = useState<{ key: string | undefined } | null>(null)
  const settled = settledFor !== null && settledFor.key === settleKey
  useEffect(() => {
    const timer = setTimeout(() => setSettledFor({ key: settleKey }), EMPTY_HINT_SETTLE_MS)
    // Clearing on cleanup (not just on mismatch) means a round trip A -> B -> A
    // inside the window cannot resurrect A's old settled state.
    return () => {
      clearTimeout(timer)
      setSettledFor(null)
    }
  }, [settleKey])

  const messages = useMemo<ChatViewMessage[]>(() => {
    const daemonRows = daemonQueuedMessages(queuedMessages)
    if (!queuedMessages?.length) return transcriptMessages
    const rows = new Map([...transcriptMessages, ...daemonRows].map((row) => [row.id, row]))
    const ids = new Set(queuedMessages.map((entry) => entry.clientMessageId))
    return [...transcriptMessages.filter((row) => !ids.has(row.id)),
      ...queuedMessages.flatMap((entry) => {
        const row = entry.clientMessageId ? rows.get(entry.clientMessageId) : undefined
        return row ? [row] : []
      })]
  }, [transcriptMessages, queuedMessages])

  // #6392 — 1-based send position for each queued follow-up, derived from the
  // authoritative queue (queuedIds is an unordered Set). Only built when 2+ are
  // queued, so a single queued message stays a plain "Queued" (no "#1").
  const queuePositions = useMemo(
    () => queuedMessagePositions(messages, queuedMessages, queuedIds),
    [messages, queuedIds, queuedMessages],
  )

  const [userScrolledUp, setUserScrolledUpState] = useState(false)
  const programmaticScrollRef = useRef(false)
  // #5954 — a ref mirror of `userScrolledUp` so the ResizeObserver callback can
  // read the live follow-state without re-subscribing the observer every time
  // the user crosses the bottom threshold.
  //
  // #7399 — the mirror is now also the SYNCHRONOUS source of truth for the
  // streaming re-pin loop, which has to stop within the same tick the user's
  // gesture arrives: a `setState` only lands a render later, and the loop pins
  // to the bottom on every frame in between. `setScrolledUp` below is the ONLY
  // writer of either — a write to one without the other is how the two drift.
  const userScrolledUpRef = useRef(false)
  // #8514 — the last scroll position this component knows (read back from the
  // element after its own writes, so clamping is accounted for) and how many
  // deferred bottom writes are scheduled but have not run. Both feed the rule in
  // `handleScroll` that tells list growth from the reader moving up.
  const lastScrollTopRef = useRef<number | null>(null)
  const pendingBottomWritesRef = useRef(0)
  // #8514 — the scrollable range when the component last looked (a scroll event
  // or a write of its own), kept next to `lastScrollTopRef`: an upward event only
  // resumes the follow when the list got shorter, i.e. this range shrank.
  const lastRangeRef = useRef<number | null>(null)
  // #8514 — the scrollable range (scrollHeight - clientHeight) at the moment the
  // view was last known to be at the bottom, or null when the next stream pin
  // should catch up unconditionally. The stream pin writes only when the range
  // GREW since then: a taller list, or a shorter viewport. A change that left the
  // range alone (the live thinking window rewriting its own lines at a constant
  // height) must not drag back a reader who is mid-way through a smooth scroll
  // up that began inside the follow band.
  const knownRangeRef = useRef<number | null>(null)
  // `scrollToBottomNow` is defined below `handleScroll`; the handler reaches it here.
  const scrollToBottomNowRef = useRef<() => void>(() => {})
  const setScrolledUp = useCallback((next: boolean) => {
    userScrolledUpRef.current = next
    setUserScrolledUpState(next)
  }, [])

  // #5561 — scroll-anchor compensation state. WKWebView (the Tauri desktop's
  // engine, and the dashboard's PRIMARY consumer) does NOT implement default
  // CSS scroll anchoring (no `overflow-anchor` support), so when a height-cache
  // correction changes the height of content ABOVE the viewport, the browser
  // does NOT keep the visible rows pinned the way Blink/Gecko would — the
  // content visibly jumps. We compensate by hand: track the windowing anchor
  // (the first visible row + its content-space top offset) and, when that
  // offset shifts for the SAME anchor row, add the delta back to `scrollTop`
  // before paint (useLayoutEffect). See the compensation effect below.
  const anchorRef = useRef<{ index: number; offset: number } | null>(null)
  // The scrollTop value we just wrote during compensation. The resulting
  // `scroll` event must NOT be treated as a user scroll (it would otherwise
  // re-seed `scrollTop` state with a value the next render's anchor math has
  // already accounted for, and could flip `userScrolledUp`). The handler clears
  // this once it sees the matching offset — an expected-scrollTop guard against
  // a compensation→scroll→recompute feedback loop.
  const expectedScrollTopRef = useRef<number | null>(null)

  // #5561 — scroll/viewport geometry that drives the windowing hook. Kept in
  // state (not just the DOM) so a scroll or resize recomputes the visible
  // range. Seeded to 0 and synced on mount + every scroll/resize.
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  // #5561 — live row gap from the container's computed style, re-read on resize
  // (the same geometry sync that tracks viewport height) so the windowing math
  // follows the responsive `.chat-messages` gap instead of a hard-coded 12px.
  const [rowGap, setRowGap] = useState(CHAT_MESSAGES_ROW_GAP)

  // Deduplicate by id — keep first occurrence
  const dedupedMessages = useMemo(() => {
    const seen = new Set<string>()
    return messages.filter(m => {
      if (seen.has(m.id)) return false
      seen.add(m.id)
      return true
    })
  }, [messages])

  // #5561 — id-keyed expand-state registry (mirror of mobile #5534). Lives in a
  // ref so a tool bubble persisting its expand flag never re-renders ChatView;
  // a row that scrolled out and back re-reads its flag on remount via
  // `useInitialExpanded`. The Provider value is memoized so the context
  // identity is stable across renders.
  const expandedStateRef = useRef<Map<string, boolean>>(new Map())
  const expandRegistry = useMemo<ChatExpandRegistry>(
    () => ({
      get: (key) => expandedStateRef.current.get(key),
      set: (key, expanded) => {
        if (expanded) expandedStateRef.current.set(key, true)
        else expandedStateRef.current.delete(key)
      },
    }),
    [],
  )

  // #5561 — stable per-row key lookup for the height cache. Rows key by message
  // id (the dedup pass already guarantees uniqueness), matching the React
  // `key` used in the map so a row's measured height tracks the row, not its
  // index, across windowing churn.
  const keyAt = useCallback(
    (index: number) => dedupedMessages[index]?.id ?? `__row_${index}`,
    [dedupedMessages],
  )

  const range = useWindowedRange({
    itemCount: dedupedMessages.length,
    scrollTop,
    viewportHeight,
    // Live `.chat-messages` row gap (12px desktop / 8px narrow), re-read on
    // resize via syncGeometry, so the windowing spacers reserve the same total
    // height the real responsive flex column occupies (rows + inter-row gaps).
    rowGap,
    keyAt,
  })

  // #6788 — in-session find. Build the searchable-row list from the deduped
  // messages (the same rows the windowed list renders, so a match maps 1:1 to a
  // scroll target). `getSearchText` lets the parent surface collapsed tool-group
  // text; otherwise we match on the row's own `content`.
  //
  // Gated behind the bar having been summoned at least once (#6811 review):
  // the map is O(N) and invokes `getSearchText` per row on every
  // dedupedMessages change — i.e. every streaming flush — which is avoidable
  // work on multi-thousand-message sessions that never open find. Until the
  // first summon we hand the hook a stable empty list (query is '' anyway, so
  // no matches are lost); after that it stays live so close → reopen is instant.
  const [searchEverOpened, setSearchEverOpened] = useState(false)
  const searchRows = useMemo<SearchableRow[]>(
    () => {
      if (!searchEverOpened) return NO_SEARCH_ROWS
      return dedupedMessages.map((m) => ({
        id: m.id,
        type: m.type,
        text: getSearchText ? getSearchText(m) : m.content,
      }))
    },
    [dedupedMessages, getSearchText, searchEverOpened],
  )
  const search = useTranscriptSearch(searchRows)
  const { open: searchOpen, currentMatchId: searchMatchId, matchIdSet: searchMatchIdSet, openSearch, closeSearch } = search

  // Latest windowed range + deduped list read imperatively by the scroll-to-match
  // effect (both change identity across renders; a ref keeps the effect keyed on
  // just the active match id rather than re-firing on every windowing recompute).
  const rangeRef = useRef(range)
  rangeRef.current = range
  const dedupRef = useRef(dedupedMessages)
  dedupRef.current = dedupedMessages

  const syncGeometry = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    // Functional updates that bail when unchanged — a no-op sync (e.g. the
    // mount sync in jsdom where scrollTop/clientHeight are both 0) must not
    // schedule a spurious re-render. This keeps the #4398 hidden-memoization
    // contract (renderMessage invoked exactly once on first mount) intact.
    setScrollTop(prev => (prev === el.scrollTop ? prev : el.scrollTop))
    setViewportHeight(prev => (prev === el.clientHeight ? prev : el.clientHeight))
    // Re-read the responsive row gap from computed style — a viewport resize can
    // cross the narrow-viewport media query and flip 12px↔8px. Same bail-when-
    // unchanged pattern so a no-op sync doesn't churn a re-render.
    const liveGap = readRowGap(el)
    setRowGap(prev => (prev === liveGap ? prev : liveGap))
  }, [])

  const handleScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    // #5561 — ignore the synthetic `scroll` event our own compensation write
    // produced. `el.scrollTop` already equals the value the layout effect set,
    // and the anchor math that produced it is consistent with the current
    // `scrollTop` state, so re-seeding state (or re-evaluating `userScrolledUp`)
    // here would either be a no-op churn or, worse, feed the delta back in.
    if (expectedScrollTopRef.current !== null && Math.abs(el.scrollTop - expectedScrollTopRef.current) < 1) {
      expectedScrollTopRef.current = null
      lastScrollTopRef.current = el.scrollTop
      lastRangeRef.current = el.scrollHeight - el.clientHeight
      return
    }
    // A real user scroll invalidates any pending expected value.
    expectedScrollTopRef.current = null
    // #5561 — feed the windowing hook the live scroll offset so the visible
    // slice tracks the viewport. clientHeight is stable per scroll but cheap
    // to read here, keeping the range correct if a scroll coincides with a
    // layout change.
    setScrollTop(el.scrollTop)
    setViewportHeight(el.clientHeight)
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distanceFromBottom < SCROLL_THRESHOLD
    // #8514 — while this component is itself keeping the view at the bottom, a
    // scroll event that did not move the view UP is the list growing under it
    // (a row appeared, the working strip shrank the viewport), not the reader.
    // Judged by distance alone it would end the follow, and nothing would write
    // again. The follow stays and the view goes to the new bottom. Position
    // moves that go up (Shift+Space, find, an anchor jump, the scrollbar track
    // or thumb) fall through to the position logic below, exactly as before.
    // Outside "keeping" (nothing streaming, no write in flight or scheduled)
    // the handler is unchanged.
    const prevTop = lastScrollTopRef.current
    const prevRange = lastRangeRef.current
    lastScrollTopRef.current = el.scrollTop
    lastRangeRef.current = el.scrollHeight - el.clientHeight
    if (distanceFromBottom < SCROLL_EPSILON) knownRangeRef.current = el.scrollHeight - el.clientHeight
    if (
      prevTop !== null &&
      !userScrolledUpRef.current &&
      el.scrollTop >= prevTop - SCROLL_EPSILON &&
      (streamPinRef.current !== null || programmaticScrollRef.current || pendingBottomWritesRef.current > 0)
    ) {
      if (distanceFromBottom > SCROLL_EPSILON && !pointerDownRef.current) {
        if (streamPinRef.current) streamPinRef.current()
        else scrollToBottomNowRef.current()
      }
      return
    }
    // During programmatic scrolls, only update if we're at bottom (don't falsely set scrolledUp)
    if (programmaticScrollRef.current && atBottom) return
    // #7399 — asymmetric thresholds (see RESUME_FOLLOW_THRESHOLD). A reader who
    // has already left the bottom only rejoins the follow by actually reaching
    // it; the wide band decides the leaving direction only.
    if (userScrolledUpRef.current) {
      // Two ways back into the follow, and the second one is why gestures are
      // tracked in both directions. Reaching the bottom is the position proof;
      // a deliberate tail-ward gesture that lands inside the follow band is the
      // INTENT proof, and it is needed because the stream can append content
      // between the reader's gesture and this event — leaving them a few px
      // short of a bottom that moved, and stranded for the rest of the turn.
      //
      // #8514 — "reaching" the bottom is a move TOWARD it. The first step of an
      // upward smooth scroll lands a hair above the bottom, inside
      // RESUME_FOLLOW_THRESHOLD: measured at 2 px in Chromium and at exactly 1 px
      // in WebKit, and a fractional position can report less than 1 px. So an
      // event that moved the view up by ANY amount (no tolerance) never resumes,
      // with one exception: the list got shorter and the browser clamped the
      // position, which is at the bottom with a scrollable range smaller than the
      // one this component last saw. Every other event keeps the older rules.
      const movedUp = prevTop !== null && el.scrollTop < prevTop
      const range = el.scrollHeight - el.clientHeight
      const clampedToBottom = distanceFromBottom < SCROLL_EPSILON && prevRange !== null && range < prevRange
      const resume = movedUp
        ? clampedToBottom
        : (distanceFromBottom <= RESUME_FOLLOW_THRESHOLD || (followIntentRef.current && atBottom))
      if (resume) {
        followIntentRef.current = false
        setScrolledUp(false)
      }
      return
    }
    setScrolledUp(!atBottom)
  }, [setScrolledUp])

  // #7399 — read the user's scroll INTENT from the input gesture, not from the
  // scroll position the gesture produced.
  //
  // Position is not usable evidence while streaming. The re-pin loop below runs
  // every frame, so by the time a gesture's `scroll` event is dispatched the
  // view is already back at the bottom and `programmaticScrollRef` is still
  // held — and a trackpad flick only moves ~10-40px per frame, an order of
  // magnitude inside SCROLL_THRESHOLD. `handleScroll` therefore reads
  // `programmatic && atBottom` and discards a genuine user gesture, and the
  // user can never accumulate enough movement in a single frame to escape the
  // threshold. That is the reported "I can't scroll up, it's forcing me to the
  // bottom": the guard is not wrong, it is unreachable.
  //
  // A wheel / touch / key event with an upward delta is unambiguously the user
  // whatever position it lands on, so it is the ground truth. It writes through
  // `setScrolledUp`, which stops the loop in the SAME tick via the ref — a
  // render later would be too late, because the frames in between would pin the
  // reader's position away before the effect could tear the loop down.
  // #7399 review — the mirror image, and the reason it exists: a reader who
  // deliberately scrolls back toward the tail is ASKING to follow again.
  // Position alone cannot tell "stopped 8px short" from "reached the bottom and
  // the stream appended 30px between the gesture and this event", and the
  // second case stranded them for the rest of the turn. Recorded as intent and
  // consumed by `handleScroll`, which still requires the position to be inside
  // the follow band before it acts on it.
  const followIntentRef = useRef(false)
  const markFollowIntentByGesture = useCallback(() => {
    followIntentRef.current = true
  }, [])

  // #7399 review — a gesture only means "stop following" on a list that can
  // actually scroll. On a short conversation the wheel moves nothing, but
  // latching the flag would kill the follow for the rest of the session with no
  // scroll event able to clear it — and pre-fix these gestures were plain
  // no-ops, so that would be a regression invented by the fix.
  const markScrolledUpByGesture = useCallback(() => {
    const el = containerRef.current
    if (!el || el.scrollHeight - el.clientHeight <= SCROLL_EPSILON) return
    followIntentRef.current = false
    if (userScrolledUpRef.current) return
    setScrolledUp(true)
  }, [setScrolledUp])

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY === 0) return
    const el = containerRef.current
    if (!el) return
    const up = e.deltaY < 0
    if (consumedByNestedScroller(e.target, el, up)) return
    if (up) markScrolledUpByGesture()
    else markFollowIntentByGesture()
  }, [markScrolledUpByGesture, markFollowIntentByGesture])

  // A finger dragging DOWN the screen scrolls the content UP toward history.
  // Travel is ACCUMULATED across moves (see TOUCH_INTENT_SLOP), so a slow
  // deliberate drag registers while a resting finger's wobble never does.
  const touchYRef = useRef<number | null>(null)
  const touchTravelRef = useRef(0)
  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    touchYRef.current = e.touches[0]?.clientY ?? null
    touchTravelRef.current = 0
  }, [])
  const handleTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const y = e.touches[0]?.clientY
    if (y === undefined) return
    const last = touchYRef.current
    touchYRef.current = y
    if (last === null) return
    const dy = y - last
    if (dy === 0) return
    touchTravelRef.current += dy
    const el = containerRef.current
    if (!el) return
    const up = touchTravelRef.current > 0
    if (consumedByNestedScroller(e.target, el, up)) return
    if (touchTravelRef.current > TOUCH_INTENT_SLOP) markScrolledUpByGesture()
    else if (touchTravelRef.current < -TOUCH_INTENT_SLOP) markFollowIntentByGesture()
  }, [markScrolledUpByGesture, markFollowIntentByGesture])

  // Keys only count when they did not come from a text entry or an arrow-key
  // widget inside the list — that is caret movement, not scrolling.
  //
  // #7406 — the container itself is now in the tab order (`tabIndex={0}` on
  // `.chat-messages` below), so a keydown can target the container DIRECTLY as
  // well as a focused descendant. Both are exactly the states in which the
  // browser natively scrolls this element on Arrow/PageUp/PageDown/Home/End —
  // a focused scrollable element scrolls itself; a focused descendant's
  // keydown bubbles here while the nearest scrollable ancestor (this
  // container) is what the browser moves — so this handler's job is unchanged
  // either way: read the gesture and update the follow/scrolled-up intent that
  // the auto-follow re-pin loop reads, never drive `scrollTop` itself. Before
  // #7406, `body`-focused keys reached neither the browser's native scroll nor
  // this handler at all — the gap the issue closes.
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const up = SCROLL_UP_KEYS.has(e.key)
    if (!up && !SCROLL_DOWN_KEYS.has(e.key)) return
    const target = e.target as HTMLElement | null
    if (isTextEntryTarget(target)) return
    const el = containerRef.current
    if (!el) return
    if (consumedByNestedScroller(e.target, el, up)) return
    if (up) markScrolledUpByGesture()
    else markFollowIntentByGesture()
  }, [markScrolledUpByGesture, markFollowIntentByGesture])

  // #7399 — a native scrollbar-thumb drag emits no wheel/touch/key event, so
  // the handlers above cannot see it; the loop and the user just fight over
  // `scrollTop` every frame and the user loses. While a pointer is held down on
  // the scroller we therefore PAUSE the pin instead of classifying anything.
  // With no writes in flight `programmaticScrollRef` clears, `handleScroll`'s
  // position logic becomes reachable again, and the drag accumulates until it
  // crosses SCROLL_THRESHOLD and registers normally. Deliberately not a
  // classification: a plain click that moves nothing simply resumes following
  // when the button comes back up.
  //
  // This is BEST EFFORT and is written down as such rather than asserted:
  // whether an engine dispatches pointer events for a press on a native
  // scrollbar is engine-specific, and WKWebView — the Tauri desktop's engine —
  // is the one this is least certain of. Where it does not fire, the thumb drag
  // falls back to the pre-existing position path (a drag crossing
  // SCROLL_THRESHOLD in one frame still registers), exactly as it did before
  // this PR. It can only add coverage; it cannot take any away. The bounded
  // pause (POINTER_PAUSE_MAX_MS) is what makes "can only add" true.
  const pointerDownRef = useRef(false)
  const pointerPauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // #7405 — the live streaming pin (see the effect below), or null while no
  // stream is being followed. The pin is event-driven now, so nothing is looping
  // to notice a pause ending: the release has to run it. Without that, content
  // that arrived during the hold would sit below the fold until the next delta.
  const streamPinRef = useRef<((force?: boolean) => void) | null>(null)
  const releasePointerPause = useCallback(() => {
    const wasHeld = pointerDownRef.current
    pointerDownRef.current = false
    if (pointerPauseTimerRef.current !== null) {
      clearTimeout(pointerPauseTimerRef.current)
      pointerPauseTimerRef.current = null
    }
    if (wasHeld) streamPinRef.current?.(true)
  }, [])
  const handlePointerDown = useCallback(() => {
    pointerDownRef.current = true
    if (pointerPauseTimerRef.current !== null) clearTimeout(pointerPauseTimerRef.current)
    pointerPauseTimerRef.current = setTimeout(releasePointerPause, POINTER_PAUSE_MAX_MS)
  }, [releasePointerPause])
  useEffect(() => {
    const release = () => { releasePointerPause() }
    const onVisibility = () => { if (document.visibilityState === 'hidden') releasePointerPause() }
    // Capture phase: a `stopPropagation` anywhere in the app must not be able to
    // hide the release from us — that is precisely how the pause would latch.
    // `mouseup` is listed alongside `pointerup` as the fallback for an engine
    // that dispatches the compatibility mouse event but not the pointer one.
    const events = ['pointerup', 'pointercancel', 'mouseup', 'blur', 'contextmenu'] as const
    for (const type of events) window.addEventListener(type, release, true)
    document.addEventListener('visibilitychange', onVisibility, true)
    return () => {
      for (const type of events) window.removeEventListener(type, release, true)
      document.removeEventListener('visibilitychange', onVisibility, true)
      releasePointerPause()
    }
  }, [releasePointerPause])

  // The bare "snap to bottom" primitive shared by the mount, count-follow, and
  // scrollToBottomSignal effects: flag the write as programmatic (so the
  // resulting synthetic scroll event isn't misread as a user scroll-up), write
  // scrollTop to scrollHeight, then clear the flag on the next frame. Reads the
  // container ref itself and no-ops when unmounted, so callers don't repeat the
  // null guard. Does NOT touch userScrolledUp — that's the caller's contract
  // (the signal effect clears it; the count-follow effect only runs when already
  // at bottom). Keeping the suppression contract in one place is the #5786 DRY
  // ask — do not change its behavior.
  const scrollToBottomNow = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    programmaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
    lastRangeRef.current = el.scrollHeight - el.clientHeight
    knownRangeRef.current = el.scrollHeight - el.clientHeight
    requestAnimationFrame(() => { programmaticScrollRef.current = false })
  }, [])

  scrollToBottomNowRef.current = scrollToBottomNow

  // #8514 — the deferred "go to the bottom next frame" write shared by the
  // count-change and jump-to-latest effects. It records that a write is pending
  // until it runs, which is what lets `handleScroll` treat the scroll events that
  // arrive in between (a frame's scroll events run before its animation-frame
  // callbacks) as growth.
  const scheduleBottomWrite = useCallback((run: () => void) => {
    pendingBottomWritesRef.current++
    requestAnimationFrame(() => {
      pendingBottomWritesRef.current--
      run()
    })
  }, [])

  const scrollToBottom = useCallback(() => {
    scrollToBottomNow()
    setScrolledUp(false)
  }, [scrollToBottomNow, setScrolledUp])

  // Scroll to the bottom on initial mount so switching back to the chat
  // tab always lands on the most-recent message above the input bar.
  // Empty dep array — fires once per mount; React unmounts/remounts the
  // ChatView when the parent toggles viewMode away and back, so this
  // effect re-runs naturally on every tab return.
  useEffect(() => {
    if (!containerRef.current) return
    scrollToBottomNow()
    // #5561 — seed the windowing geometry from the real container size on mount
    // so the first render after layout has an accurate viewport height.
    syncGeometry()
  }, [syncGeometry, scrollToBottomNow])

  // #5561 — keep the windowed range correct when the container resizes (panel
  // split drag, window resize, sidebar toggle) without a scroll event firing.
  //
  // #5954 — also re-pin to the tail on a container resize. The motivating case
  // is a SHRINK because the input area grew (a multi-line textarea, attachments,
  // or the activity / check-in chips appearing all push `.chat-messages`
  // shorter), which slides a previously bottom-pinned tail below the now-shorter
  // fold so it renders *behind* the input bar. ResizeObserver also fires on
  // width changes (split-pane drag, sidebar toggle) and on grow — re-pinning
  // there while following is harmless-to-helpful (it keeps the tail in view on
  // any geometry change), so we don't try to distinguish the trigger. What this
  // observer does NOT see is streamed content growth: that changes `scrollHeight`,
  // not the container's own box size, so it never fires here — the streaming pin
  // (below; #7405) owns that path, off its own observer on the rows. Gated on following (`!userScrolledUpRef`) so
  // a user reading history is never yanked down (#4652 / AC3). `scrollToBottomNow`
  // keeps the programmatic-scroll suppression contract (#5957) intact, and only
  // ever runs when the #5561 anchor compensation is dormant (it bails unless
  // `userScrolledUp`), so the two never fight.
  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncGeometry()
      // #7399 review — yield to a held pointer for the same reason the streaming
      // tick does: a thumb drag held while the input area grows would otherwise
      // be yanked to the bottom mid-drag, which is the one case the pause exists
      // to prevent.
      if (!userScrolledUpRef.current && !pointerDownRef.current) scrollToBottomNow()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [syncGeometry, scrollToBottomNow])

  // #5561 — engine-independent scroll-position compensation.
  //
  // WHY: Browsers with CSS scroll anchoring (Blink/Gecko) automatically keep
  // the visible content fixed when above-viewport content changes height — the
  // approve rationale for #5561 relied on that. But the Tauri desktop, the
  // dashboard's PRIMARY consumer, renders in WKWebView (Safari's engine), which
  // ships NO default scroll anchoring and does not honour `overflow-anchor`.
  // There, scrolling UP through history — where freshly-mounted top rows
  // re-measure away from their estimated heights and the top spacer is
  // recalculated — would visibly jump/jitter. We restore the missing behaviour
  // by hand for ALL engines (cheap and idempotent where anchoring already
  // works, since the offset delta is 0 once heights are correct).
  //
  // HOW: each render we remember the first-visible row (`firstVisibleIndex`) and
  // its content-space top offset (`firstVisibleOffset`). On the NEXT render we
  // re-read that SAME row's offset via `range.offsetAt(prevIndex)` — anchoring on
  // the fixed row identity, not on "whatever is first-visible now", because a
  // remeasure above the viewport shifts which row is first-visible at a fixed
  // scrollTop. The change in that fixed row's offset is exactly how far the
  // content under the viewport moved; we add it to `scrollTop` synchronously
  // (useLayoutEffect → before paint) so the anchor row stays under the same
  // pixel. The pinned-to-bottom path is left alone — the streaming /
  // count-change effects already force it to the bottom, and compensating there
  // would fight them.
  useLayoutEffect(() => {
    const el = containerRef.current
    const prev = anchorRef.current
    // The anchor we remember for NEXT render is the current first-visible row.
    const next = { index: range.firstVisibleIndex, offset: range.firstVisibleOffset }

    if (!el || !range.virtualized) {
      anchorRef.current = next
      return
    }
    // Only compensate while the user is reading history. When pinned to bottom
    // (and especially while streaming) the dedicated effects own scrollTop.
    if (!userScrolledUp || programmaticScrollRef.current || !prev) {
      anchorRef.current = next
      return
    }

    // KEY POINT: a re-measure of a row ABOVE the viewport shifts which row is
    // first-visible *at a fixed scrollTop* (more content above the same pixel),
    // so we must NOT compare first-visible-row to first-visible-row. Instead we
    // re-read the offset of the SAME anchor row we recorded last render (its
    // index is stable — the row did not move in the array). If that fixed row's
    // content-space top edge moved, the delta is exactly how far the content
    // under the viewport shifted, and we add it back to scrollTop so the anchor
    // stays under the same pixel. WKWebView (the Tauri desktop's engine) has no
    // native scroll anchoring, so without this the content visibly jumps.
    const prevAnchorNowOffset = range.offsetAt(prev.index)
    const delta = prevAnchorNowOffset - prev.offset
    if (delta === 0) {
      anchorRef.current = next
      return
    }
    const target = el.scrollTop + delta
    // Record the value we're about to write so the synthetic scroll event the
    // assignment fires is recognised and ignored (feedback-loop guard).
    expectedScrollTopRef.current = target
    el.scrollTop = target
    lastScrollTopRef.current = el.scrollTop
    lastRangeRef.current = el.scrollHeight - el.clientHeight
    // Keep `scrollTop` state consistent with the DOM so the next windowing
    // recompute starts from the compensated position rather than re-deriving the
    // pre-shift one (which would re-introduce the jump on the following render).
    // The settling render restores the original anchor row as first-visible at
    // its new offset, so store THAT as the anchor for the next round.
    anchorRef.current = { index: prev.index, offset: prevAnchorNowOffset }
    setScrollTop(target)
  }, [range, userScrolledUp])

  // #4652: previously a separate streaming-end effect reset
  // `userScrolledUp` to false — that snapped the user back to the
  // bottom the moment an AskUserQuestion arrived (the question flips
  // `isStreaming` from true to false), making it impossible to read
  // history while a prompt was visible. The reset is no longer needed:
  // the count-change effect below handles the "follow latest" path
  // when the user is at the bottom, and the scroll-to-bottom button
  // gives a one-click return when they're scrolled up.

  // #4652: auto-scroll on new messages (stable count-based trigger) only
  // when the user is at the bottom. Previously we unconditionally snapped
  // to bottom on every count change, which made scrolling up through
  // history while an AskUserQuestion form was open impossible — any
  // downstream tool_use / tool_result event would yank the viewport back
  // down. The scroll-to-bottom button (already rendered when
  // `userScrolledUp`) is the user's one-click escape hatch.
  const prevCountRef = useRef(dedupedMessages.length)
  useEffect(() => {
    const countChanged = dedupedMessages.length !== prevCountRef.current
    prevCountRef.current = dedupedMessages.length
    if (countChanged && !userScrolledUp) {
      // Re-check the follow when the write runs: this one only follows a reader
      // who is already following, so one who left in between is not pulled back.
      scheduleBottomWrite(() => { if (!userScrolledUpRef.current) scrollToBottomNow() })
    }
  }, [dedupedMessages.length, userScrolledUp, isBusy, scrollToBottomNow, scheduleBottomWrite])

  // #5780 / #5786 — explicit "jump to latest" on a user action: send, approving
  // a permission/plan, or answering an AskUserQuestion (the parent bumps the
  // nonce for all three). Watches the parent's `scrollToBottomSignal` nonce:
  // whenever it changes we force the view to the bottom and clear
  // `userScrolledUp`, even if the user had scrolled up to read history. This is
  // the deliberate exception to the count-change auto-follow above — those
  // actions are the user asking to see the resulting response, so we always
  // follow. Seeded
  // with the initial value so the first render (and mount) is a no-op; only a
  // genuine bump scrolls. Robust to rapid sends: each distinct nonce fires
  // once, and the RAF defers the write until after the new row has laid out so
  // `scrollHeight` already includes it.
  const lastScrollSignalRef = useRef(scrollToBottomSignal)
  useEffect(() => {
    if (scrollToBottomSignal === lastScrollSignalRef.current) return
    lastScrollSignalRef.current = scrollToBottomSignal
    setScrolledUp(false)
    // An explicit jump to latest ends in the following state, whatever scroll
    // events arrived between the signal and this write.
    scheduleBottomWrite(() => { setScrolledUp(false); scrollToBottomNow() })
  }, [scrollToBottomSignal, scrollToBottomNow, setScrolledUp, scheduleBottomWrite])

  // During streaming, keep the growing tail in view.
  //
  // #5954: pin through `scrollToBottomNow()` rather than an inline
  // `scrollTop = scrollHeight` with a SYNCHRONOUS `programmaticScrollRef` clear.
  // The synchronous clear violated the suppression contract (the flag was
  // already false by the time the write's async `scroll` event reached
  // `handleScroll`), so a streaming scroll event landing in a transient
  // not-quite-at-bottom window (windowing churn / content growth between the
  // write and the event) was misread as a user scroll-up — which flipped
  // `userScrolledUp` and KILLED the auto-follow effect, dropping the live tail
  // below the fold ("doesn't consistently stay at the bottom"). `scrollToBottomNow`
  // holds the flag until the next frame, so `handleScroll`'s
  // `programmaticScrollRef.current && atBottom` guard reliably ignores the
  // self-induced events.
  //
  // #7399 — user intent comes from the GESTURE handlers above, not from the
  // position, and the pin re-reads the REF so a gesture stops it in the same
  // tick rather than a render later.
  //
  // #7405 — WHEN it runs. This used to re-arm `requestAnimationFrame` for the
  // whole stream: ~3600 `scrollTop = scrollHeight` writes a minute, almost all
  // of them writing the value already there. It now runs only when something
  // that can move the tail has changed:
  //   - a row's box changed (ResizeObserver on the list's children). This is the
  //     precise signal and the one that fires before paint, so the tail is never
  //     a frame late. It covers text streaming, a tool card or thinking block
  //     expanding, an image decoding, a font swap — anything that makes a row
  //     taller, whether or not React rendered. The container's OWN observer
  //     (above) cannot see these: growing content changes `scrollHeight`, not
  //     the container's box.
  //   - the list's DOM changed (MutationObserver), which also keeps the row
  //     observer's targets current as windowing mounts and unmounts rows, and is
  //     the net for growth that no row's box reports (overflowing content);
  //   - an image inside a row finished loading (`load` does not bubble, hence
  //     the capture listener).
  // Mutation and load signals are coalesced to one pin per frame; the observer
  // callback pins directly.
  //
  // The pin itself is a no-op when the view is already at the bottom, so a
  // change that did not make the list taller costs a read and no write. It
  // yields to a held pointer exactly as the old loop did (`releasePointerPause`
  // runs it again on release), and re-checks the follow state at the moment it
  // runs rather than when it was scheduled, so a gesture that lands between a
  // content change and its pin wins. Anything the loop did NOT do for free —
  // the initial catch-up when following (re)starts — is the `schedulePin()` at
  // setup.
  useEffect(() => {
    if (!isStreaming || userScrolledUp) return
    const el = containerRef.current
    if (!el) return
    // Start of a follow: the first pin catches up whatever the tail is short by.
    knownRangeRef.current = null
    const pin = (force = false) => {
      // A gesture flipped the ref; the state update that tears this effect down
      // is still a render away.
      if (userScrolledUpRef.current) return
      // Held pointer (thumb drag): `releasePointerPause` re-runs this.
      if (pointerDownRef.current) return
      // Already there: no write, no programmatic-scroll flag, no scroll event.
      if (el.scrollHeight - el.clientHeight - el.scrollTop < SCROLL_EPSILON) {
        knownRangeRef.current = el.scrollHeight - el.clientHeight
        return
      }
      // #8514 — the pin exists for GROWTH. Unless forced (a released pointer), a
      // change that left the scrollable range alone writes nothing; a shrunk
      // range lowers the baseline so later growth is measured from it.
      const range = el.scrollHeight - el.clientHeight
      const known = knownRangeRef.current
      if (!force && known !== null) {
        if (range < known) knownRangeRef.current = range
        if (range <= known + SCROLL_EPSILON) return
      }
      scrollToBottomNow()
    }
    streamPinRef.current = pin
    let rafId: number | null = null
    const schedulePin = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        pin()
      })
    }
    const rowObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => pin()) : null
    const watchRows = () => {
      if (!rowObserver) return
      // `observe` on an already-watched element is a no-op.
      for (const row of Array.from(el.children)) rowObserver.observe(row)
    }
    watchRows()
    const mutations = new MutationObserver(records => {
      let rowsChanged = false
      for (const record of records) {
        if (record.target !== el) continue
        rowsChanged = true
        // Windowing unmounts rows continuously over a long stream; an observer
        // that kept them would hold every row the turn ever rendered.
        for (const node of Array.from(record.removedNodes)) {
          if (node.nodeType === 1) rowObserver?.unobserve(node as Element)
        }
      }
      if (rowsChanged) watchRows()
      schedulePin()
    })
    mutations.observe(el, { childList: true, characterData: true, subtree: true })
    el.addEventListener('load', schedulePin, true)
    // Catch up once on (re)start — e.g. the reader just scrolled back to within
    // the follow band, or the stream began with the tail short of the bottom.
    schedulePin()
    return () => {
      if (streamPinRef.current === pin) streamPinRef.current = null
      if (rafId !== null) cancelAnimationFrame(rafId)
      el.removeEventListener('load', schedulePin, true)
      mutations.disconnect()
      rowObserver?.disconnect()
    }
  }, [isStreaming, userScrolledUp, scrollToBottomNow])

  // #6788 — summon the find bar when the parent bumps the nonce. Seeded with the
  // initial value so mount is a no-op; only a genuine bump opens (mirrors the
  // scrollToBottomSignal pattern). Undefined nonce → never fires (System tab).
  const lastOpenSearchSignalRef = useRef(openSearchSignal)
  useEffect(() => {
    if (openSearchSignal === lastOpenSearchSignalRef.current) return
    lastOpenSearchSignalRef.current = openSearchSignal
    // First summon unlocks the searchable-row scan (see the searchRows gate).
    setSearchEverOpened(true)
    openSearch()
  }, [openSearchSignal, openSearch])

  // #6788 — scroll the (virtualized) list to a row by index. Uses the windowing
  // hook's `offsetAt` to compute the row's content-space top edge — which works
  // for rows currently WINDOWED OUT (off-screen), the case the issue calls out:
  // native browser find can't reach an unmounted row, but `offsetAt` sums the
  // cached/estimated heights above it, so we can jump straight there without the
  // user scrolling first. Writing `scrollTop` (and re-seeding the windowing
  // state) mounts the target row in the same commit. Flagged programmatic so the
  // resulting scroll event isn't misread as a user scroll-up.
  // #6811 review — the programmatic-flag-clear RAF is tracked in a ref so a
  // superseding jump (fast typing / rapid next-next) cancels the stale clear
  // before scheduling its own, and the scroll-to-match effect's cleanup can
  // cancel + flush it on unmount/match-change instead of leaking it.
  const searchFlagClearRafRef = useRef<number | null>(null)
  const scrollToRowIndex = useCallback((index: number) => {
    const el = containerRef.current
    if (!el || index < 0) return
    const target = Math.max(0, rangeRef.current.offsetAt(index) - SEARCH_SCROLL_HEADROOM)
    programmaticScrollRef.current = true
    el.scrollTop = target
    lastScrollTopRef.current = el.scrollTop
    lastRangeRef.current = el.scrollHeight - el.clientHeight
    setScrollTop(target)
    setViewportHeight(el.clientHeight)
    if (searchFlagClearRafRef.current !== null) cancelAnimationFrame(searchFlagClearRafRef.current)
    searchFlagClearRafRef.current = requestAnimationFrame(() => {
      searchFlagClearRafRef.current = null
      programmaticScrollRef.current = false
    })
  }, [])

  // #6788 — keep the active find match in view. On each match change: mark the
  // reader as scrolled-up (so the streaming/count auto-follow doesn't yank them
  // off the match), jump to the match's estimated offset (mounting it if it was
  // windowed out), then re-run on the next frame once the row + its neighbours
  // have measured so the landing is corrected from estimates to real heights.
  const jumpToRow = useCallback((id: string) => {
    const index = dedupRef.current.findIndex((m) => m.id === id)
    if (index < 0) return
    setScrolledUp(true)
    scrollToRowIndex(index)
    const raf = requestAnimationFrame(() => {
      const idx2 = dedupRef.current.findIndex((m) => m.id === id)
      if (idx2 >= 0) scrollToRowIndex(idx2)
    })
    return () => {
      cancelAnimationFrame(raf)
      // Cancel + flush any pending flag-clear so the programmatic-scroll flag
      // can't be left stuck true past this effect's lifetime (#6811 review).
      if (searchFlagClearRafRef.current !== null) {
        cancelAnimationFrame(searchFlagClearRafRef.current)
        searchFlagClearRafRef.current = null
        programmaticScrollRef.current = false
      }
    }
  }, [scrollToRowIndex, setScrolledUp])

  useEffect(() => {
    if (searchMatchId) return jumpToRow(searchMatchId)
  }, [searchMatchId, jumpToRow])
  const canRevealMessage = !!revealMessage && dedupedMessages.some(m => m.id === revealMessage.id)
  useEffect(() => {
    if (canRevealMessage && revealMessage) return jumpToRow(revealMessage.id)
  }, [canRevealMessage, revealMessage, jumpToRow])

  // #5561 — the windowed slice. Only rows in [startIndex, endIndex) mount; the
  // top/bottom spacers reserve the height of the skipped rows so the scrollbar
  // geometry (and therefore scroll position when content appends above the
  // viewport) is preserved. Below the threshold `range` covers the whole list
  // and both spacers are 0, so short conversations render exactly as before.
  const visible = dedupedMessages.slice(range.startIndex, range.endIndex)

  // #8596 — publish this transcript's bottom edge so the toast stack rests on it.
  const chatViewRef = useRef<HTMLDivElement>(null)
  useToastBottomOffset(chatViewRef)
  // #7363: right-click copy menu, one delegated handler on the message list.
  const chatCopyMenu = useChatCopyMenu({ openPath: openPathInFiles })

  return (
    <div ref={chatViewRef} className="chat-view" data-testid="chat-view">
      {/*
        Chat redesign #6392 (presence rail): ONE left-edge spine per pane,
        absolutely positioned against this non-scrolling .chat-view parent — NOT
        inside the virtualized .chat-messages scroller — so it's continuous and
        independent of the windowed row slice and the WKWebView scroll-anchor
        math. Colour + motion come from data-activity-state (the same pattern as
        the Phase 1 composer hairline). aria-hidden: ambient decoration, not
        content. Motion choreography is intentionally restrained pending design
        tuning (see the .presence-rail CSS).
      */}
      <div
        className="presence-rail"
        data-activity-state={chatActivityState ?? 'idle'}
        style={inFlightToolColor ? ({ '--rail-color': inFlightToolColor } as CSSProperties) : undefined}
        data-testid="presence-rail"
        aria-hidden="true"
      />
      <ChatExpandContext.Provider value={expandRegistry}>
        <div
          ref={containerRef}
          className="chat-messages"
          data-testid="chat-messages"
          // #7406 (axe `scrollable-region-focusable`, WCAG 2.1.1) — a
          // scrollable region with no way to reach it by keyboard. `tabIndex={0}`
          // puts the container itself in the tab order so a keyboard-only
          // reader can Tab to it and then Arrow/PageUp/PageDown/Home/End scroll
          // it directly (see `handleKeyDown` above). `role="region"` +
          // `aria-label` gives it an exposed landmark name — a bare `aria-label`
          // on a generic div is not reliably announced. Deliberately NOT
          // `role="log"`: that role's implicit `aria-live="polite"` would make
          // a screen reader announce every streamed token.
          role="region"
          aria-label="Conversation"
          tabIndex={0}
          onScroll={handleScroll}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onMouseDown={chatCopyMenu.onMouseDown}
          onClick={chatCopyMenu.onClick}
          onContextMenu={chatCopyMenu.onContextMenu}
        >
          {/* Top spacer — reserves the height of windowed-out leading rows. The
              `flex: 0 0 auto` style keeps it from being squeezed by the flex
              column the way a normal flex child would be. */}
          {range.topSpacer > 0 && (
            <div
              aria-hidden="true"
              data-testid="chat-window-top-spacer"
              style={{ flex: '0 0 auto', height: range.topSpacer }}
            />
          )}
          {visible.map(msg => {
            const icon = senderIconFor(msg.type)
            const rowClass = rowClassFor(msg.type, icon !== null)
            const custom = renderMessage?.(msg)
            // #6788 — per-row find highlight. `searchMatch` tints every hit;
            // `searchActive` marks the one the list is scrolled to. Passing
            // primitives keeps the row memo skipping unaffected rows.
            const searchMatch = searchMatchIdSet.has(msg.id)
            const searchActive = searchMatchId === msg.id
            if (custom !== undefined && custom !== null) {
              return (
                <MessageRowShell
                  key={msg.id}
                  rowKey={msg.id}
                  measureRow={range.measureRow}
                  className={rowClass}
                  testId={`msg-${msg.id}`}
                  searchMatch={searchMatch}
                  searchActive={searchActive}
                >
                  {msg.type !== 'user_input' && icon}
                  <div style={{ display: 'contents' }}>{custom}</div>
                  {msg.type === 'user_input' && icon}
                </MessageRowShell>
              )
            }
            return (
              <MessageRowShell
                key={msg.id}
                rowKey={msg.id}
                measureRow={range.measureRow}
                className={rowClass}
                testId={`msg-${msg.id}`}
                searchMatch={searchMatch}
                searchActive={searchActive}
              >
                <DefaultMessageRow
                  id={msg.id}
                  type={msg.type}
                  content={msg.content}
                  timestamp={msg.timestamp}
                  isStreaming={msg.isStreaming}
                  thinkingStreaming={msg.thinkingStreaming}
                  thinkingTruncated={msg.thinkingTruncated}
                  thinkingDurationMs={msg.thinkingDurationMs}
                  thinkingTokens={msg.thinkingTokens}
                  attachments={msg.attachments}
                  queued={queuedIds?.has(msg.id) ?? false}
                  deliveryUncertain={uncertainDeliveryIds?.has(msg.id)}
                  notSent={msg.type === 'user_input' && msg.notSent !== undefined}
                  queuePosition={queuePositions?.get(msg.id)}
                  onCancelQueued={onCancelQueued}
                  onEditQueued={queuedEditableIds?.has(msg.id) && !msg.attachments?.length ? onEditQueued : undefined}
                  editQueuedUnavailable={!!onEditQueued && !(queuedEditableIds?.has(msg.id) && !msg.attachments?.length)}
                  onRestoreNotSent={msg.type === 'user_input' && restorableNotSentIds?.has(msg.id) ? onRestoreNotSent : undefined}
                />
              </MessageRowShell>
            )
          })}
          {/* Bottom spacer — reserves the height of windowed-out trailing rows. */}
          {range.bottomSpacer > 0 && (
            <div
              aria-hidden="true"
              data-testid="chat-window-bottom-spacer"
              style={{ flex: '0 0 auto', height: range.bottomSpacer }}
            />
          )}
          {/* #8231 — first-run hint: one calm, non-interactive line for a session
              with nothing in it yet. Hidden while history is loading and the
              moment any row, streaming bubble or working indicator exists. */}
          {showEmptyHint && messages.length === 0 && !loading && !replaying && settled && !isStreaming && !isBusy && (
            <p className="chat-empty-hint" data-testid="chat-empty-hint">
              Nothing here yet. Type a message below to start; / opens commands.
            </p>
          )}
          {(isStreaming || isBusy) && <WorkingIndicator label={workingLabel} />}
        </div>
      </ChatExpandContext.Provider>
      {chatCopyMenu.menu}

      {/* #6788 — in-session find bar, overlaid on the (non-scrolling) .chat-view
          parent so it stays pinned while the .chat-messages list scrolls under
          it. Mounted only while open; its own mount effect grabs focus.
          Keyed by the summon nonce (#6811 review): a repeat Cmd+F while the bar
          is already open remounts it, re-running the mount focus+select so
          every summon lands the caret in the field with the query selected —
          the query itself lives in the hook, so the text survives the remount. */}
      {searchOpen && (
        <TranscriptSearchBar
          key={openSearchSignal}
          query={search.query}
          currentIndex={search.currentIndex}
          matchCount={search.matchCount}
          onQueryChange={search.setQuery}
          onNext={search.next}
          onPrev={search.prev}
          onClose={closeSearch}
        />
      )}

      {userScrolledUp && (
        <button
          className="scroll-to-bottom"
          data-testid="scroll-to-bottom"
          onClick={scrollToBottom}
          type="button"
          aria-label="Scroll to bottom"
        >
          ↓
        </button>
      )}
    </div>
  )
}

/**
 * #4398 — skip re-rendering while the parent has hidden us. After #4305
 * (Bug B) we stay mounted across tab switches so user-set expand state
 * survives the round-trip, but the trade-off was that every store
 * update still flowed in and re-rendered the off-screen ChatView. On
 * long sessions that doubled the per-update render cost (markdown
 * re-parse, dedup pass, renderMessage callbacks for every tool group)
 * for work nobody could see.
 *
 * This comparator returns `true` (skip re-render) only when we were
 * hidden AND we're still hidden. The first render where `hidden` flips
 * to `false` always proceeds — at that point React has already
 * committed the latest props, so the user sees an up-to-date view in
 * the very same frame they switched tabs. Going from visible → hidden
 * still renders once so the wrapper transition completes cleanly.
 *
 * Note: a parent that wants the hidden ChatView to skip work MUST pass
 * `hidden={true}`. Without the prop (e.g. SplitPane path), every render
 * proceeds — the optimization is opt-in.
 */
export const ChatView = memo(ChatViewImpl, (prev, next) => {
  return Boolean(prev.hidden) && Boolean(next.hidden)
})

