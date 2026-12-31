/**
 * Shared ChatView message pipeline (#4806).
 *
 * Pure function lifted from dashboard's `useChatMessages` hook so both the
 * web dashboard and the mobile app derive the chat-view representation
 * from the same code. Eliminates the silent #4615 mobile gap where the
 * inline mobile pipeline never computed `stalledPromptIds` and rendered
 * interactive QuestionPrompt for ASK_USER_QUESTION_STALL-invalidated
 * prompts.
 *
 * Pipeline:
 *   storeMessages
 *     -> filter(m => m.type !== 'system')   // System events render on
 *                                           //   the System tab (#7326: except
 *                                           //   a turn-outcome marker).
 *     -> groupMessages                      // (#3747) collapse contiguous
 *                                           //   tool_use runs into
 *                                           //   ActivityGroups (#6756:
 *                                           //   thinking stays standalone).
 *     -> applyStreamingOverlay              // mark trailing activity group
 *                                           //   as active during streaming.
 *     -> ChatViewMessage[]                  // flatten to chat-view rows.
 *
 * Singleton activity groups (1 message) pass through as the original
 * `tool_use` row so the existing ToolBubble path stays
 * reachable. Runs of 2+ messages collapse to a synthetic `tool_group`
 * row whose `id` is the group key `activity-<firstId>`. The full payload
 * is exposed via `chatToolGroupPayloads: Map<groupId, { messages, isActive }>`
 * so the renderer can look it up when emitting `<ToolGroup>`.
 *
 * `chatTailMessageId` is provided so renderers can detect the trailing
 * row without re-deriving it.
 *
 * `displayGroups` is exposed too — the mobile ChatView renders groups
 * directly (no flatten) while the dashboard consumes `chatMessages`. Both
 * surfaces get derivation parity from a single call.
 *
 * `stalledPromptIds` (#4615) carries the set of `type: 'prompt'` message
 * ids that have been invalidated by a subsequent ASK_USER_QUESTION_STALL
 * error so renderers can suppress the interactive prompt UI.
 *
 * This function is intentionally pure (no hooks, no refs, no I/O) — React
 * memoisation lives in the calling hook / component.
 */
import { isServerAssignedMessageId } from './server-assigned-message-id'
import {
  groupMessages,
  applyStreamingOverlay,
  type DisplayGroup,
} from './group-messages'
import { isRetryableAskUserQuestionError } from './ask-user-question-errors'
import type { ChatMessage, MessageAttachment } from './types'
import { isTurnOutcomeMarker } from './turn-outcome-marker'
import { isDiscardNotice } from './handlers/outgoing-queue'
import { isEarlierHistoryNote } from './earlier-history-note'
import { isMissingWorkspaceNotice } from './missing-workspace'

/**
 * Flattened chat-view row.
 *
 * `tool_group` is a synthetic discriminator emitted by the grouping pass —
 * it has no store-side equivalent and consumers always render it via a
 * custom renderer that looks the payload up in `chatToolGroupPayloads`.
 *
 * `permission-expired-summary` (#7365) is likewise synthetic and has no
 * store-side equivalent — `buildChatViewMessages` below never constructs one.
 * It exists on this SHARED type only so the dashboard's local `ChatViewMessage`
 * (packages/dashboard/src/components/ChatView.tsx) can carry it without
 * tripping `useChatMessages.ts`'s structural-compatibility assertion between
 * the two types. The row is spliced in dashboard-only, downstream of this
 * pipeline (`useChatMessages.ts` + `utils/permissionExpiredSummaryRows.ts`) —
 * mobile calls this same pure function but never sees the type constructed,
 * since mobile consumes `displayGroups`, not the dashboard's spliced
 * `chatMessages`.
 *
 * `permission-group` (#6894) is synthetic in the same way: one compact line for a
 * run of identical resolved permission prompts, spliced in dashboard-only by
 * `useChatMessages.ts` (`utils/permissionGroupRows.ts`).
 */
export interface ChatViewMessage {
  id: string
  type: 'response' | 'user_input' | 'system' | 'error' | 'thinking' | 'tool_use' | 'tool_group' | 'permission-expired-summary' | 'permission-group'
  content: string
  timestamp: number
  isStreaming?: boolean
  /**
   * #6756 — mirrored from the store ChatMessage on `thinking` rows: `true`
   * while reasoning content is still streaming (label "Thinking…"), `false`
   * once the thinking block ended (label "Thought"). Distinct from
   * `isStreaming` (which tracks the response text via `streamingMessageId`).
   */
  thinkingStreaming?: boolean
  /**
   * #6756 — mirrored from the store ChatMessage on `thinking` rows: the
   * accumulated reasoning content hit MAX_THINKING_CONTENT_LEN and further
   * deltas were dropped. Renderers append a small "[thinking truncated]"
   * marker so the cut is never silent.
   */
  thinkingTruncated?: boolean
  /**
   * #6391 (chat-redesign footer-stat) — mirrored from the store ChatMessage on
   * `thinking` rows: the reasoning block's measured elapsed time (ms). Drives
   * the `thought for Xs` turn footer; renderers compose it via
   * {@link formatThinkingFooter}. Undefined on old sessions → footer falls back
   * to "Thought".
   */
  thinkingDurationMs?: number
  /**
   * #6391 (chat-redesign footer-stat) — mirrored from the store ChatMessage on
   * `thinking` rows: the reasoning block's token count, rendered as ` · N
   * tokens` after the duration. Undefined for providers that don't separate
   * reasoning tokens (claude SDK/BYOK) → the token clause is omitted.
   */
  thinkingTokens?: number
  /**
   * #4476 — structured error code mirrored from the store ChatMessage so
   * renderers can switch on it (e.g. `'stream_stall'` → chip + retry).
   */
  code?: string
  /**
   * #6632 — attachments on a `user_input` message (images / documents), mirrored
   * from the store ChatMessage so the transcript can render a thumbnail/chip of
   * what the user sent (confirming the attachment after submit / on resume).
   */
  attachments?: MessageAttachment[]
  /** #9795 — mirrored from the store ChatMessage on a `user_input` follow-up a Stop discarded. */
  notSent?: string
}

/**
 * Options for the chat-view derivation.
 */
export interface BuildChatViewMessagesOptions {
  /**
   * #6799 — global "compact" chat filter (mobile parity). When true, drop
   * every `tool_use` and `thinking` message from the transcript session-wide,
   * so the chat pane shows only the assistant's responses (and anything needing
   * action). Mirrors mobile's `chatFilterCompact` (SessionScreen.tsx), which
   * pre-filters via `isHiddenInCompactMode` (#6882) rather than a hand-rolled
   * duplicate check. Additive on top of the per-item ToolBubble/ToolGroup
   * collapse — those stay untouched when this is off (the hidden types never
   * reach the grouping pass, so no `tool_group` rows form). Default `false`.
   */
  hideToolAndThinking?: boolean
}

/**
 * #6799 — predicate for the global compact chat filter: which message types
 * vanish entirely when the filter is on. `tool_use` and `thinking` are the two
 * "noise" categories the mobile app already hides session-wide; the dashboard
 * toggle narrows off this single predicate. It is the shared definition other
 * clients adopt so every surface agrees on WHAT compact mode hides — mobile's
 * SessionScreen.tsx converged onto this predicate in #6882 (was previously a
 * hand-rolled inline duplicate). Pure — safe to call per row.
 */
export function isHiddenInCompactMode(type: ChatMessage['type']): boolean {
  return type === 'tool_use' || type === 'thinking'
}

export interface ChatViewPipelineResult {
  /** Chat-view rows with contiguous tool runs collapsed to `tool_group`. */
  chatMessages: ChatViewMessage[]
  /**
   * Display groups after filter + group + streaming overlay. Mobile
   * renders these directly; dashboard consumes `chatMessages` instead.
   * Both come from the same source pass.
   */
  displayGroups: DisplayGroup[]
  /** Group key -> original messages + isActive overlay, for `<ToolGroup>`. */
  chatToolGroupPayloads: Map<string, { messages: ChatMessage[]; isActive: boolean }>
  /** Id of the last chat row, or null when empty. */
  chatTailMessageId: string | null
  /** O(1) lookup map `id -> storeMessage` for renderMessage. */
  storeMsgMap: Map<string, ChatMessage>
  /**
   * #4615 — set of `type: 'prompt'` message ids invalidated by a
   * subsequent ASK_USER_QUESTION_STALL error. Renderers suppress these
   * prompts; the stall chip carries the retry affordance instead.
   */
  stalledPromptIds: Set<string>
}

/** Map store ChatMessage to ChatViewMessage. Exported so callers can map
 *  derived lists (e.g. systemMessages on the System tab) using the same
 *  conversion as the chat pipeline. */
export function toChatViewMessage(msg: ChatMessage): ChatViewMessage {
  return {
    id: msg.id,
    type: msg.type === 'prompt' ? 'response' : msg.type,
    content: msg.content,
    timestamp: msg.timestamp,
    // #4476: propagate the structured error code so the chat-view
    // renderMessage path can switch error bubbles into the
    // StreamStallChip variant.
    ...(msg.code ? { code: msg.code } : {}),
    // #6756: carry the thinking streaming flag through on thinking rows so the
    // ThinkingBody disclosure can label "Thinking…" vs "Thought". Gated to
    // `thinking` to match the contract (the field lives only on thinking bubbles).
    ...(msg.type === 'thinking' && msg.thinkingStreaming !== undefined
      ? { thinkingStreaming: msg.thinkingStreaming }
      : {}),
    // #6756: surface a hit size cap — renderers append a "[thinking truncated]"
    // marker so the cut is never silent. Same thinking-row gate as above.
    ...(msg.type === 'thinking' && msg.thinkingTruncated
      ? { thinkingTruncated: true }
      : {}),
    // #6391 footer-stat: carry the reasoning block's duration (+ token count
    // when a provider reports one) through on thinking rows so ThinkingBody /
    // ThinkingBubble can render `thought for Xs · N tokens`. Gated to `thinking`
    // to match the contract (these live only on thinking bubbles).
    ...(msg.type === 'thinking' && typeof msg.thinkingDurationMs === 'number'
      ? { thinkingDurationMs: msg.thinkingDurationMs }
      : {}),
    ...(msg.type === 'thinking' && typeof msg.thinkingTokens === 'number'
      ? { thinkingTokens: msg.thinkingTokens }
      : {}),
    // #6632: carry user-message attachments through so the transcript can
    // preview them (dropped previously → no thumbnail on the sent message).
    // Gated to `user_input` to match the contract (attachments live only on user
    // messages) — don't thread attachment data onto non-user bubbles.
    ...(msg.type === 'user_input' && msg.attachments?.length ? { attachments: msg.attachments } : {}),
    // #9795: a follow-up a Stop discarded says so on its bubble.
    ...(msg.type === 'user_input' && typeof msg.notSent === 'string' ? { notSent: msg.notSent } : {}),
  }
}

/**
 * #6391 (chat-redesign footer-stat) — format a reasoning block's elapsed time
 * for the `thought for Xs` footer. Sub-10s durations keep one decimal
 * (`4.2s`, `0.3s`) so short thoughts stay legible; ≥10s rounds to whole
 * seconds (`19s`) since the decimal is noise at that scale. Pure; shared by
 * both clients so the dashboard and mobile footers never drift.
 */
export function formatThinkingDuration(ms: number): string {
  const s = ms / 1000
  return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`
}

/**
 * #6391 — compose the thinking footer-stat text (WITHOUT the leading spark/caret,
 * which each client owns) from the optional duration + token stats:
 *   - both present → `thought for 4.2s · 128 tokens`
 *   - duration only → `thought for 4.2s`
 *   - neither (old session / token-less provider with no duration) → `''`
 * Callers fall back to a bare "Thought" label on an empty string, so the footer
 * degrades gracefully. Guards each input so a malformed value is dropped rather
 * than rendered.
 */
export function formatThinkingFooter(opts: { durationMs?: number; tokens?: number }): string {
  const parts: string[] = []
  const { durationMs, tokens } = opts
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    parts.push(`thought for ${formatThinkingDuration(durationMs)}`)
  }
  if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
    parts.push(`${tokens} tokens`)
  }
  return parts.join(' · ')
}

/**
 * #8514 — how many trailing lines of a streaming reasoning block the live
 * window shows, and the hard cap on characters handed to the renderer (so one
 * enormous unbroken line cannot make every delta re-lay-out a huge string).
 * Both clients size their fixed-height region from THIS line count.
 */
export const THINKING_WINDOW_LINES = 5
export const THINKING_WINDOW_MAX_CHARS = 600

/**
 * #8514 — the text the live thinking window shows: the last `maxLines` lines of
 * `text`, further trimmed to its last `maxChars` characters. A trailing newline
 * does not count as an empty last line. Pure; shared by both clients.
 */
export function lastThinkingLines(
  text: string,
  maxLines: number = THINKING_WINDOW_LINES,
  maxChars: number = THINKING_WINDOW_MAX_CHARS,
): string {
  if (typeof text !== 'string' || text === '' || maxLines < 1) return ''
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const lines = body.split('\n')
  let out = lines.length > maxLines ? lines.slice(lines.length - maxLines).join('\n') : body
  if (maxChars > 0 && out.length > maxChars) {
    out = out.slice(out.length - maxChars)
    // A cut that lands between the halves of a surrogate pair leaves a lone low
    // surrogate at the start; drop it rather than render a broken character.
    const first = out.charCodeAt(0)
    if (first >= 0xdc00 && first <= 0xdfff) out = out.slice(1)
  }
  return out
}

/**
 * Build the full chat-view derivation set from a list of store messages.
 *
 * Pure — same inputs yield identical outputs. Callers wrap this in
 * `useMemo` (or equivalent) to avoid recomputation on unrelated renders.
 *
 * @param storeMessages full message list from BaseSessionState.messages
 * @param streamingMessageId currently-streaming message id (drives the
 *   trailing activity group's `isActive` overlay); `null` when idle.
 * @param options derivation options — `hideToolAndThinking` (#6799) drops
 *   `tool_use` + `thinking` rows session-wide for the compact chat filter.
 */
export function buildChatViewMessages(
  storeMessages: ChatMessage[],
  streamingMessageId: string | null,
  options: BuildChatViewMessagesOptions = {},
): ChatViewPipelineResult {
  const { hideToolAndThinking = false } = options
  // A full replay keeps its cached prefix until replay_end while appending the
  // authoritative tail. Project one row per id, preferring the latest copy at
  // its latest position, without changing the array reconciliation will swap.
  const lastIndexById = new Map(storeMessages.map((message, index) => [message.id, index]))
  const visibleMessages = storeMessages.filter((message, index) => lastIndexById.get(message.id) === index)
  // Filter out `system` events — they belong on the System tab. When the #6799
  // compact filter is on, also drop tool_use + thinking session-wide (before
  // grouping, so no `tool_group` collapse row forms for a run of hidden tools).
  const chatFilteredMessages = visibleMessages.filter(m => {
    if (m.type === 'user_input' && isServerAssignedMessageId(m.id)) return false
    // #7326: a turn-outcome marker is the one `system` row that belongs in the
    // chat flow -- "this reply was cut off" means nothing on a separate tab,
    // away from the turn it describes.
    // #9069: so is the "Not sent" notice a Stop leaves where the queued bubbles were.
    // #9541: and so are the notes around a taken-over conversation's earlier turns.
    if (m.type === 'system') return isTurnOutcomeMarker(m) || isDiscardNotice(m) || isEarlierHistoryNote(m) || isMissingWorkspaceNotice(m)
    if (hideToolAndThinking && isHiddenInCompactMode(m.type)) return false
    // #8271: a `stream_start` opens an empty response slot; a turn that ends with
    // no text (first-output stall, AUTH_REQUIRED teardown) never fills it, and the
    // slot rendered as a bare avatar + timestamp above the error chip. Hide a
    // contentless response once it is no longer the live streaming target. Tool
    // and thinking rows are separate messages, so they are unaffected. View-only:
    // the store keeps the slot, so a late delta still lands on it and reappears.
    if (m.type === 'response' && m.content.trim() === '' && m.id !== streamingMessageId) return false
    return true
  })

  // Group contiguous tool_use runs (#6756: thinking stays standalone), then
  // apply the streaming overlay so the trailing group flips to isActive while
  // streaming.
  const baseGroups = groupMessages(chatFilteredMessages)
  const displayGroups = applyStreamingOverlay(
    baseGroups,
    chatFilteredMessages,
    streamingMessageId ?? null,
  )

  // Map of synthetic group id -> original messages + isActive. Only
  // populated for runs of 2+ messages (#3794 review) — singleton activity
  // groups render as the original `tool_use` row through ToolBubble, so
  // they don't need a payload lookup.
  const chatToolGroupPayloads = new Map<
    string,
    { messages: ChatMessage[]; isActive: boolean }
  >()
  for (const g of displayGroups) {
    if (g.type === 'activity' && g.messages.length >= 2) {
      chatToolGroupPayloads.set(g.key, { messages: g.messages, isActive: g.isActive })
    }
  }

  // Flatten to ChatViewMessage[] — singleton activity groups (1 msg)
  // pass through as `tool_use`; runs of 2+ collapse to a single
  // synthetic `tool_group` row keyed by the group key.
  const chatMessages: ChatViewMessage[] = displayGroups.map((g) => {
    if (g.type === 'single') return toChatViewMessage(g.message)
    if (g.messages.length < 2) {
      // Singleton — emit as the original tool_use row.
      return toChatViewMessage(g.messages[0]!)
    }
    const last = g.messages[g.messages.length - 1]
    return {
      id: g.key,
      type: 'tool_group',
      content: '',
      timestamp: last?.timestamp ?? 0,
    }
  })

  // #7326: the tail is the last REAL row. A turn-outcome marker trails every
  // truncated / refused / stopped turn, and counting it would move the tail off
  // a final tool run, collapsing the group #4305/#4309 keep expanded.
  const markerIds = new Set(visibleMessages.filter((m) => isTurnOutcomeMarker(m) || isDiscardNotice(m) || isEarlierHistoryNote(m) || isMissingWorkspaceNotice(m)).map((m) => m.id))
  let chatTailMessageId: string | null = null
  for (let i = chatMessages.length - 1; i >= 0; i--) {
    if (!markerIds.has(chatMessages[i]!.id)) {
      chatTailMessageId = chatMessages[i]!.id
      break
    }
  }

  // O(1) lookup map for renderMessage — keyed by store id, value is the
  // original ChatMessage so the renderer can inspect fields the
  // ChatViewMessage shape doesn't carry (toolInput, requestId,
  // questions, etc.). Include hidden system events in the same latest-position
  // order as the visible rows: downstream grouping uses iteration order to
  // locate hidden turn boundaries, and mobile reinserts compaction markers.
  const storeMsgMap = new Map(visibleMessages.map(message => [message.id, message]))

  // #4615 / #5793: track which `type: 'prompt'` bubbles have been
  // invalidated by a subsequent retryable AskUserQuestion teardown error.
  // The server emits one of these codes (ASK_USER_QUESTION_STALL plus the
  // five MULTISELECT/MULTI_QUESTION codes — see
  // `isRetryableAskUserQuestionError`) when the Claude TUI never
  // acknowledges an AskUserQuestion answer or denies a multi-select /
  // multi-question form. The pending QuestionPrompt is now dead, so
  // submitting it would fire keystrokes into a session that already
  // discarded the prompt context. We suppress the interactive prompt
  // render (the AskUserQuestionStallChip rendered for the error bubble
  // below it carries the retry affordance).
  const stalledPromptIds = new Set<string>()
  // Index of the most recent retryable AskUserQuestion teardown error (STALL
  // plus the multi-select / multi-question codes — see
  // isRetryableAskUserQuestionError); prompts before it are dead and suppressed.
  let lastRetryableErrorIndex = -1
  for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
    const m = visibleMessages[i]!
    if (m.type === 'error' && isRetryableAskUserQuestionError(m.code)) {
      lastRetryableErrorIndex = i
      break
    }
  }
  if (lastRetryableErrorIndex >= 0) {
    for (let i = 0; i < lastRetryableErrorIndex; i += 1) {
      const m = visibleMessages[i]!
      if (m.type === 'prompt' && !m.answered) stalledPromptIds.add(m.id)
    }
  }

  return {
    chatMessages,
    displayGroups,
    chatToolGroupPayloads,
    chatTailMessageId,
    storeMsgMap,
    stalledPromptIds,
  }
}
