/**
 * Chat message + tool-render types shared by the app and dashboard chat views.
 *
 * Re-exported via ../types (barrel) — see ./index.ts.
 */
import type { MarkedTurnOutcome, AuthRequiredCause } from '@chroxy/protocol';

/** Attachment metadata stored on a ChatMessage (base64 data cleared after send) */
export interface MessageAttachment {
  id: string;
  type: 'image' | 'document';
  uri: string;
  name: string;
  mediaType: string;
  size: number;
}

/** Base64 image from a tool result (e.g. computer use screenshots) */
export interface ToolResultImage {
  mediaType: string;
  data: string;
}

/**
 * #3188 — auto-evaluator rewrite metadata. Attached to a `system` ChatMessage
 * pushed by the dashboard's `evaluator_rewrite` handler so the rewrite-
 * explanation banner can render the original draft + reasoning when the
 * operator clicks the "see why" affordance. Persisted via session_messages
 * so reconnect/replay re-renders the banner without re-firing the
 * (transient) `evaluator_rewrite` event.
 *
 * `evaluatorIterationId` is the server-generated id used to dedup the
 * system message — receiving the same id twice (e.g. local handler +
 * history replay) must NOT insert a duplicate banner.
 */
export interface EvaluatorRewriteMeta {
  kind: 'rewrite';
  evaluatorIterationId: string;
  originalDraft: string;
  rewritten: string;
  reasoning: string;
}

/**
 * #6768 — structured compaction-boundary marker payload, attached to a
 * `type: 'system'` ChatMessage when the server parses a `compact_boundary`
 * SDK/CLI event into a dedicated marker (instead of falling through to a
 * generic muted system bubble showing the literal string `compact_boundary`).
 * Mirrors `ServerCompactMetadataSchema` on the wire (`@chroxy/protocol`).
 * `preTokens`/`postTokens`/`durationMs` are `null` — not absent — when the
 * SDK/CLI itself omitted that sub-field, giving renderers a stable shape to
 * pattern-match without per-field `in` checks.
 */
export interface CompactBoundaryMeta {
  trigger: 'manual' | 'auto';
  preTokens: number | null;
  postTokens: number | null;
  durationMs: number | null;
}

/**
 * #6845 — structured payload for an MCP-prompt expansion marker, attached to a
 * `type: 'system'` ChatMessage when the server parsed an `mcp_prompt_expansion`
 * event. When a user sends `/mcp__<server>__<prompt>`, the server expands it via
 * the MCP server's `prompts/get` and injects the returned SERVER-CONTROLLED text
 * as the user turn — but the transcript only shows the raw slash command. This
 * marker surfaces the actual injected text with explicit provenance so the
 * transcript is honest about what the model received. Mirrors
 * `ServerMcpPromptExpansionSchema` on the wire (`@chroxy/protocol`).
 *
 * `server`/`prompt` name the source (rendered as an "expanded from" attribution
 * so the content is never mistaken for user-typed text); `text` is the (bounded)
 * injected content; `truncated` is `true` when the server capped a larger
 * expansion for display (the FULL text still reached the model).
 */
export interface McpPromptExpansionMeta {
  server: string;
  prompt: string;
  text: string;
  truncated: boolean;
}

/**
 * #4604 Chunk B — one entry per question in a multi-question
 * AskUserQuestion form. `questions[0]` always mirrors the legacy
 * top-level `content` + `options` on the ChatMessage so single-question
 * renderers stay byte-compatible; renderers that handle multi-question
 * forms iterate `questions[]` directly and call `onSelect(answersMap)`
 * with one entry per question.
 */
export interface ChatMessageQuestion {
  question: string;
  options: { label: string; value: string }[];
  /** `true` for multi-select questions (renderer shows checkboxes, server emits Tab between digits) */
  multiSelect?: boolean;
}

/**
 * #8348 — how a permission prompt ended, as the server records it in history:
 * answered `allowed` / `denied`, `stopped` (#8374: the user pressed Stop while it
 * was open), or `expired` (no decision: it timed out, the turn ended, or the
 * session cleared it). `stopped` and `expired` are both decision-less: neither
 * carries an `answered` token. Mirrors `PermissionOutcomeSchema` on the wire
 * (`@chroxy/protocol`).
 */
export type PermissionOutcomeKind = 'allowed' | 'denied' | 'expired' | 'stopped';

/** Where a tool call interrupted a reply's text (#9024). Mirrors the protocol's `splits` item. */
export interface ResponseSplit {
  /** Characters of the reply that came before the call. */
  at: number;
  /** The tool row (`toolUseId`) the text above belongs before. */
  toolUseId: string;
  /**
   * #9370: the text lengths the live client re-checked the sentence rule at after this call:
   * each later delta's arrival, strictly increasing, before the next recorded call. Absent on an
   * older server's entry (the replay then checks `at` only).
   */
  boundaries?: number[];
}

export interface ChatMessage {
  id: string;
  type: 'response' | 'user_input' | 'tool_use' | 'thinking' | 'prompt' | 'error' | 'system';
  content: string;
  tool?: string;
  options?: { label: string; value: string }[];
  /**
   * #4604 Chunk B — full N-question payload for AskUserQuestion `prompt`
   * messages. Always populated for `type === 'prompt'` messages produced
   * by `handleUserQuestion`; `questions[0].question` always equals the
   * top-level `content` and `questions[0].options` always equals the
   * top-level `options` so legacy single-question renderers keep
   * working without consulting this field. Renderers that drive
   * multi-question forms iterate this array.
   */
  questions?: ChatMessageQuestion[];
  requestId?: string;
  /**
   * #5667: the chroxy session that originated this message, captured at
   * creation time. Set on permission `prompt` messages so the renderer can
   * label *which* session is asking — without this, a prompt routed to a
   * background session is indistinguishable from the active session's own
   * prompts once the operator switches tabs. Distinct from the message's
   * physical location (`sessionStates[id].messages`): this is self-describing
   * data that survives independent of which array the message lives in, and
   * mirrors the on-the-fly lookup `PermissionHistoryScreen` already does.
   * Undefined for messages with no owning session (top-level fallback) and for
   * pre-#5667 messages.
   */
  originSessionId?: string;
  /**
   * #7974: the permission floor's verdict for a permission `prompt` (#7971) --
   * `true` when the protected-path / secret-read floor forced this prompt to a
   * human. Renderers show a "protected path" marker only for `true`; absent
   * (an older server, or a prompt not built from a live `permission_request`)
   * and `false` show nothing.
   */
  floored?: boolean;
  toolInput?: Record<string, unknown>;
  toolUseId?: string;
  toolResult?: string;
  toolResultTruncated?: boolean;
  /**
   * #6712: whether the tool_result represents a FAILED tool execution (a failed
   * codex `mcpToolCall`, or a synthetic orphan-sweep result). Renderers surface
   * an error affordance (red tint / warning icon) when `true`. Optional: only
   * `true` is meaningful — a missing/`false` value is a normal result. store-core
   * defaults a missing wire `isError` to `false`.
   */
  toolResultIsError?: boolean;
  /**
   * #7376: set when the tool was cut off because the TURN it belonged to was
   * terminated underneath it (a permission-mode switch, Stop, a crash, a
   * watchdog, a daemon restart) rather than the command running and failing.
   * Holds the server's `terminatedReason` (a `TURN_TERMINATION_REASONS` value,
   * though typed `string` so a newer server's reason degrades to the generic
   * copy). Renderers show a distinct "turn ended before a result" state INSTEAD
   * of the `toolResultIsError` failure styling when this is present; absent on
   * a genuine result and from older servers. The patch builder CLEARS it when an
   * authoritative result without a reason replaces a synthetic one (a stall or
   * timeout does not kill the child, so the real result can still arrive).
   */
  toolResultTerminatedReason?: string;
  /**
   * #4476: structured error code for `type: 'error'` bubbles. Mirrors the
   * `code` field on `ServerMessageSchema` — populated when the server tags
   * an error with a known machine-readable identifier (e.g. `'stream_stall'`
   * from #4475). Renderers can switch on this to surface a distinct
   * affordance (chip + retry button) instead of the generic red bubble.
   * Undefined for legacy errors that carry no code.
   */
  code?: string;
  /**
   * #4947 / #5006: only set on `type: 'error'` bubbles whose `code` is one
   * of the two resume-failure codes emitted by CliSession's
   * `_handleChildClose` resume-failure path:
   *   - `'resume_unknown'` (server PR #4944) — recoverable: the CLI
   *     rejected `--resume <id>` and chroxy has already auto-fallen-back
   *     to a fresh conversation.
   *   - `'resume_unknown_exhausted'` (server PR #5004) — terminal: the
   *     post-fallback retry ALSO matched the unknown-resume pattern; the
   *     server has stopped auto-respawning and the user must start a
   *     fresh session manually.
   *
   * Carries the conversation id chroxy passed to `claude --resume <id>`
   * before the CLI rejected it. The dashboard / mobile
   * `ResumeUnknownChip` surfaces this as small mono-spaced subtext under
   * the headline so operators investigating a recurring resume failure
   * can correlate against the persisted state file
   * (`resumeConversationId` in `~/.chroxy/session-state.json`) without
   * grepping logs. Undefined for every other error code and for
   * pre-#4944 servers that don't emit the field.
   */
  attemptedResumeId?: string;
  /**
   * #8223: only set on `type: 'error'` bubbles whose `code` is `'stream_stall'`.
   * The silence window, in ms, of the watchdog that actually fired — claude-tui
   * has two that share the code (90s before the first output, 5 minutes
   * mid-turn). Renderers prefer it over the connection-wide `streamStallTimeoutMs`
   * from `auth_ok` (the mid-turn window) when wording the stall chip. Undefined
   * for older servers and for the other providers' stalls, which fall back to
   * the `auth_ok` value.
   */
  timeoutMs?: number;
  /**
   * #7881: only set on `stream_stall` error bubbles. `false` means a resend is
   * not safe (the prompt was written and nothing confirmed it was received), so
   * the stall chip offers no one-tap Retry. Undefined for older servers: the chip
   * keeps its plain retry affordance.
   */
  retrySafe?: boolean;
  /** #7881: `'uncertain'` alongside `retrySafe: false`; informational for renderers. */
  delivery?: string;
  /**
   * #8273: only set on `type: 'error'` bubbles whose `code` is `'AUTH_REQUIRED'`.
   * Which credential the failure concerns, so the sign-in chip names the real
   * remedy: `login` (a host `claude auth login`), `api_key` (ANTHROPIC_API_KEY was
   * rejected) or `container` (the session container needs ANTHROPIC_API_KEY), or one of the
   * non-login mechanisms (`bedrock`, `vertex`, `auth_token`, `api_key_helper`, #8970).
   * The roster is `AUTH_REQUIRED_CAUSES` in @chroxy/protocol.
   * Undefined for older servers and where the cause is unknown; renderers then
   * show the login remedy.
   */
  authCause?: AuthRequiredCause;
  /** Base64 images from tool results (e.g. computer use screenshots) */
  toolResultImages?: ToolResultImage[];
  /**
   * #4081: accumulated partial JSON streamed via `tool_input_delta`
   * (server PR #4080). Concatenated string of every `partialJson` chunk
   * the server has emitted for this tool_use, in arrival order. Set on
   * `tool_use` ChatMessages only; remains undefined on bubbles whose
   * server-emitted input arrived in one shot (legacy non-streaming
   * providers, or short inputs that the SDK never split into deltas).
   *
   * Renderers show this as a code block while streaming. Best-effort
   * JSON.parse — partial JSON mid-stream is inherently unparseable, so
   * unparseable chunks render verbatim rather than as an error. Once
   * `toolResult` is populated the bubble switches to the standard
   * result view and `toolInputPartial` becomes informational only
   * (preserved for history/replay).
   */
  toolInputPartial?: string;
  /**
   * #4263 — set to `true` exactly once when `tool_input_delta`
   * accumulation hits {@link MAX_TOOL_INPUT_PARTIAL_LEN} and subsequent
   * chunks are dropped. The boolean is the canonical "truncated"
   * indicator on a `tool_use` bubble; pre-#4263 code relied on the
   * literal `...[truncated]` suffix appended to `toolInputPartial`,
   * which mis-fired on the rare case where a legitimate input ended
   * with that 14-char string at a chunk boundary. Renderers MAY surface
   * a "truncated" affordance from this flag; consumers checking for
   * the terminal state (e.g. handleToolInputDelta's idempotent drop)
   * MUST prefer this boolean and fall back to the legacy suffix check
   * only for backwards compatibility with rehydrated state.
   */
  toolInputPartialTruncated?: boolean;
  /**
   * #6756 — set on a `type: 'thinking'` bubble while its reasoning content is
   * still streaming from the provider (extended-thinking `thinking_delta`
   * chunks are arriving). Flipped to `false` on the thinking block's
   * `stream_end`. Renderers show a "Thinking…" label while `true` and "Thought"
   * once `false`. Distinct from the connection-wide `streamingMessageId` (which
   * tracks the visible response text), so a thinking bubble finalises its label
   * independently of the response stream. Undefined on non-thinking bubbles and
   * on the ephemeral `'thinking'` placeholder.
   */
  thinkingStreaming?: boolean;
  /**
   * #10113 — set only on the ephemeral `'thinking'` placeholder a client arms for a pending
   * turn. `token` is distinct per arming, so the send's own safety-net timer can tell whether the
   * placeholder it armed is still the current one; `fromFlush` marks one re-armed for a revived
   * CLI start (see `QueuedSessionMessage.awaitingTurnStart`).
   */
  pendingArm?: { token: number; fromFlush?: true };
  /**
   * #6756 — set to `true` once a thinking bubble's accumulated reasoning
   * content hits {@link MAX_THINKING_CONTENT_LEN} and subsequent
   * `thinking_delta` chunks are dropped. Mirrors `toolInputPartialTruncated`;
   * a defence-in-depth bound so a runaway/adversarial thinking stream can't
   * balloon client `messages` state. Renderers MAY surface a "truncated"
   * affordance.
   */
  thinkingTruncated?: boolean;
  /**
   * #9024 — on a REPLAYED response only, and only until the replay ends: where tool
   * calls interrupted its text. The reply is appended whole while the replay runs (so the
   * replay's ordering and dedup see the one entry they always did) and laid out around
   * its tool cards once, when the replay ends; that pass removes this field.
   */
  responseSplits?: ResponseSplit[];
  /**
   * #6391 (chat-redesign footer-stat) — on a `type: 'thinking'` bubble, the
   * server-measured elapsed wall time (ms) the reasoning block took, from its
   * first streamed token to its close. Threaded off the thinking `stream_end`
   * by {@link handleThinkingStreamEnd}. Renderers show it as a quiet
   * `thought for 4.2s` turn footer in place of the plain "Thought" label.
   * Undefined on old sessions / servers and on the synchronous fallback path
   * (no measurable elapsed time) — the footer degrades to "Thought".
   */
  thinkingDurationMs?: number;
  /**
   * #6391 (chat-redesign footer-stat) — on a `type: 'thinking'` bubble, the
   * reasoning block's token count, rendered as ` · N tokens` after the
   * duration. Optional and NOT populated by the claude SDK/BYOK providers:
   * Anthropic's usage folds thinking tokens into `output_tokens` with no
   * per-block breakdown, so there is nothing clean to report (tracked follow-up).
   * Present only for a provider that cleanly separates reasoning tokens; the
   * footer omits the token clause when absent rather than fabricating a number.
   */
  thinkingTokens?: number;
  answered?: string;
  /**
   * #4973 — structured per-question answers map recorded when the user
   * submits a multi-question AskUserQuestion form. Keyed by question text,
   * with single-select values as a `string` and multi-select values as a
   * `string[]` of chosen option values. The flat `answered` field still
   * holds the comma-joined human-readable summary (for chat history /
   * legacy renderers); this field lets the multi-question summary chip
   * map chosen values back to their option labels per question without
   * re-parsing the delimited summary string.
   */
  answeredAnswers?: Record<string, string | string[]>;
  /** Timestamp when the user answered a permission prompt */
  answeredAt?: number;
  /**
   * #9582 — on a question card, `true` once the SERVER has announced that an
   * answer to this question landed (`permission_resolved { toolUseId, reason:
   * 'answered' }`, broadcast to every client watching the session). `answered`
   * then holds the answer that landed, whichever device sent it, and a later
   * `QUESTION_NOT_DELIVERED` for a losing concurrent answer from this client
   * does not retract it.
   */
  answerConfirmed?: boolean;
  expiresAt?: number;
  /**
   * #8348 — set on a `type: 'prompt'` message that is the DURABLE RECORD of how a
   * permission prompt ended, rebuilt from a history replay rather than raised
   * live. Such a message carries the prompt's `requestId`, `tool` and `content`
   * (`"<tool>: <description>"`, as the live card does) but no `options` and no
   * `expiresAt`: it is a transcript line, never an actionable or pending card.
   * `allowed` / `denied` also set `answered` to the matching decision token;
   * `expired` (no decision was made) leaves it unset. Renderers show the compact
   * record on this field.
   */
  permissionOutcome?: PermissionOutcomeKind;
  /**
   * #8357 — on a PERMISSION prompt (one with a `requestId`): the provider's id for
   * the tool call it is for. For an AskUserQuestion it equals the `toolUseId` of
   * the question card it belongs to, which is how the card's consent gate finds
   * ITS permission instead of guessing from arrival order. Deliberately NOT named
   * `toolUseId`: several paths match a `prompt` by `toolUseId` to find a question
   * (a re-delivered `user_question` revives the card carrying it), and a
   * permission prompt must never be matched there. Absent when the server did not
   * send one (an older daemon, or a hook payload that names no call).
   */
  permissionToolUseId?: string;
  /**
   * #9072 — on a QUESTION card: the server said a permission prompt for this same
   * call is on its way (set from `user_question.awaitingPermission`). The card's
   * consent gate holds it back until that permission is decided, even before the
   * permission itself has arrived. Absent when no permission will follow.
   */
  awaitingPermission?: boolean;
  timestamp: number;
  /** Attachments on user_input messages (images, documents) */
  attachments?: MessageAttachment[];
  /** MCP server name (for tool_use messages from MCP tools) */
  serverName?: string;
  /**
   * #3188 — auto-evaluator metadata for `system` messages produced by the
   * `evaluator_rewrite` handler. Optional; only present on system entries
   * that should render the rewrite-explanation banner. The `system`
   * message persists via session_messages so reconnect/replay re-renders
   * the banner from the cached metadata.
   */
  evaluator?: EvaluatorRewriteMeta;
  /**
   * #6768 — set on a `type: 'system'` ChatMessage when the server parsed a
   * `compact_boundary` event into a distinct marker. Renderers show a
   * "Context compacted" divider/callout with the token delta and
   * manual-vs-auto trigger instead of the generic muted system bubble.
   * Undefined for every other system message and for pre-#6768 servers.
   */
  compactMetadata?: CompactBoundaryMeta;
  /**
   * #6845 — set on a `type: 'system'` ChatMessage when the server parsed an
   * `mcp_prompt_expansion` event into a distinct marker. Renderers show an
   * "expanded from MCP prompt <server>:<prompt>" block with the actual
   * server-controlled text injected as the user turn, so the transcript is
   * honest about what the model received. Undefined for every other system
   * message and for pre-#6845 servers.
   */
  mcpPromptExpansion?: McpPromptExpansionMeta;
  /**
   * #5016 — Task subagent child progress, attached to the parent's
   * `tool_use` (Task) bubble. Each entry is one wire event the child
   * emitted (re-emitted by the parent as `agent_event` and routed back
   * to the parent bubble by `handleAgentEvent`). Renderers iterate this
   * list to surface nested sub-bubbles inside the Task tool_call.
   *
   * Only set on `type: 'tool_use'` bubbles whose `toolUseId` matches a
   * Task tool_use whose subagent emitted at least one progress event.
   * Undefined for all other bubbles and for Task tool_use bubbles whose
   * child finished without intermediate output (rare — child went
   * straight from spawn to final text in one shot).
   */
  childAgentEvents?: ChildAgentEvent[];
  /**
   * #7365 (review follow-up) — set to `true` on whichever message is LAST in
   * `messages` at the moment a `result` frame is processed (`case 'result'`
   * in message-handler.ts, both the live and replay path — the handler makes
   * no distinction, so this is reconstructed identically after a reconnect).
   * Marks a POSITION-INDEPENDENT turn-end: unlike a `user_input` row (which a
   * mid-turn queued send can plant anywhere, permanently, at its ENQUEUE
   * position — see `markTurnBoundary`'s doc), this only ever lands on
   * whatever is chronologically last when the turn genuinely finishes.
   * Never explicitly `false`; absent everywhere else. Set via
   * `markTurnBoundary` (`turn-boundaries.ts`) — never written directly.
   */
  turnBoundary?: boolean;
  /**
   * #7326 — set on the `type: 'system'` ChatMessage that marks a turn which did
   * not end cleanly: `truncated` (a token / turn / budget limit), `refused` (the
   * model declined) or `stopped`. Built from the `result` frame's `turnOutcome`
   * by `appendTurnOutcomeMarker` (`turn-outcome-marker.ts`) -- never written
   * directly. `completed` and an absent outcome produce no message at all.
   * Renderers show a small labelled chip (`content` carries the label).
   */
  turnOutcome?: MarkedTurnOutcome;
  /**
   * #9541 — set on the `type: 'system'` notes a taken-over conversation opens and
   * closes its earlier turns with ("Earlier in this conversation ...", "Taken over
   * in Chroxy. New turns follow."). Read from the frame's `subtype`; `content`
   * carries the words. Lets the chat show them where a bare `system` row would be
   * left to the System tab (see `isEarlierHistoryNote`).
   */
  earlierHistory?: true;
  /**
   * #9069 — set on the `type: 'system'` "Not sent" notice a Stop leaves when it
   * discards queued follow-ups: the entries it names, in order. Lets later
   * `message_dequeued{interrupted}` frames from the same Stop extend the one
   * notice instead of adding another. Built by `handleMessageDequeued`.
   */
  discardedFollowUps?: { id?: string; preview: string }[];
  /** #9069 — when that notice was last extended; the coalescing window slides from it. */
  discardedLastAt?: number;
  /**
   * #9793 — why that notice names its follow-ups when it is not a Stop's: `'start_failed'`
   * (the agent exited or failed to start) or `'daemon_restarted'` (the daemon restarted with it queued). Absent on a Stop's notice. Notices of different
   * causes are never merged.
   */
  discardedCause?: string;
  /**
   * #9795 — set on a `user_input` follow-up a Stop discarded before it reached the
   * provider: why it was not sent (today only `'interrupted'`). The bubble keeps the
   * whole text and shows a "Not sent" label where a queued one shows "Queued".
   */
  notSent?: string;
  /**
   * #10004 — newest replayed attempt for this user id. Sequence numbers keep an
   * overlapping older replay from changing its state. `supersedesRefusal` means
   * a distinct newer unmarked row proved a resend was admitted; a single queued
   * row alone cannot disprove a later client refusal. Seq-less history uses row order.
   */
  userInputReplay?: {
    seq?: number;
    notSent?: string;
    supersedesRefusal: boolean;
    /** A live refusal after this seq cannot be undone by replaying that same old history. */
    refusedAfterSeq?: number;
  };

  /**
   * #9793 — set when `notSent` was written from a reconnect snapshot's dropped ids, which
   * do not say whether the daemon refused the follow-up or its start failed. Such a bubble
   * keeps its "Not sent" mark and is never named in a "could not send" notice.
   */
  notSentUnattributed?: boolean;
}

/**
 * #5016 — One nested wire event emitted by a Task subagent. Kept
 * shape-loose because the underlying payload mirrors the server's
 * `tool_start` / `tool_result` / `tool_input_delta` / `stream_delta`
 * event shapes, and a strict union here would duplicate that surface.
 * Renderers switch on `type` and access the fields they recognise.
 */
export interface ChildAgentEvent {
  /** Wire event name (`'tool_start'`, `'tool_result'`, `'tool_input_delta'`, `'stream_delta'`). */
  type: string;
  /** Verbatim payload from the child's event (shape depends on `type`). */
  payload: Record<string, unknown>;
}
