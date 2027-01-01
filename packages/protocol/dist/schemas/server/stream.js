/**
 * Streaming + tool-call wire: stream start/delta/end, tool start/result/input-delta, model/evaluator/preamble changes, agent lifecycle, background-work snapshots.
 *
 * Domain slice of the server→client schema surface; re-exported verbatim by
 * ../server.ts (barrel). Split per #6201 Tier-3.
 */
import { z } from 'zod';
import { MAX_SANE_DURATION_MS } from "./connection.js";
import { TURN_OUTCOMES } from "../../turn-outcome.js";
import { PermissionScopeSchema, CreateSessionRequestIdSchema, UserQuestionAnswerValueSchema } from "../client.js";
// #5515 (epic #5514): optional, additive wall-clock (ms epoch) timestamp
// stamped on stream messages and the pong reply at broadcast time. Clients use
// it to measure server→render latency (token-to-render) and to split RTT into
// uplink/downlink. Wall-clock (not monotonic) because it crosses machines;
// consumers MUST treat raw cross-machine subtraction as skew-prone and derive
// one-way numbers from the RTT-split method instead (see app/dashboard
// latency-stats). Always optional so older servers/clients interop unchanged.
const ServerTsSchema = z.number().int().nonnegative().finite().optional();
// #6756: an optional flag marking a stream_start/delta/end as carrying the
// model's extended-thinking (reasoning) content rather than the visible
// response text. Providers that surface thinking (claude SDK, BYOK) emit these
// with a DISTINCT `messageId` (e.g. `<turnId>-thinking-<n>`) so a thinking
// stream never collides with the response stream, and clients route them to a
// `type: 'thinking'` chat bubble instead of the response slot. Always optional
// so older servers/clients interop unchanged (absent === not thinking). Because
// the id is distinct from the ephemeral placeholder id `'thinking'`, the
// client's `filterThinking` still only strips the placeholder.
const ThinkingFlagSchema = z.boolean().optional();
// Chat-redesign footer-stat (#6391, part of epic #6389). On a THINKING
// `stream_end` (one tagged `thinking: true`), the server stamps the reasoning
// block's measured elapsed wall time — ms from its first streamed token to its
// close — so the client can render a quiet `thought for 4.2s` turn footer
// instead of a standing "Thought" block. Bounded by the shared sane-duration
// ceiling; `.int().nonnegative()` matches the millisecond wire convention.
// Always optional + additive: absent on response streams, on old servers, and
// on the synchronous fallback path where no real time elapsed. Clients degrade
// to a bare "Thought" when it is missing.
const ThinkingDurationMsSchema = z
    .number()
    .int()
    .nonnegative()
    .finite()
    .max(MAX_SANE_DURATION_MS)
    .optional();
// Chat-redesign footer-stat (#6391) — the reasoning block's token count, shown
// as ` · N tokens` after the duration. Optional and NOT populated by the claude
// SDK/BYOK providers: Anthropic's usage folds thinking tokens into
// `output_tokens` with no per-block breakdown, so there is nothing clean to
// report (tracked as a follow-up). The field exists so a future provider that
// DOES separate reasoning tokens (e.g. an OpenAI-compatible `reasoning_tokens`)
// can populate it without a wire change; the footer omits the token clause when
// it is absent rather than fabricating a number.
const ThinkingTokensSchema = z.number().int().nonnegative().finite().optional();
// #8518: an optional ORDERING HINT on a thinking `stream_start` (and on the
// replayed history entry for it). claude-tui learns the model's reasoning from the
// session transcript, which Claude Code writes after the PreToolUse hook and after
// the Stop hook, so a block can reach the wire after the tool row (or the answer)
// it was thought BEFORE. The hint is the transcript's own order, so a client can
// put the bubble back where it belongs instead of appending it:
//   { kind: 'tool_use', toolUseId }  - above the tool row with that toolUseId
//   { kind: 'response', messageId }  - above the response message with that id
// A client that cannot find the target (or does not know the hint) appends, which
// is what every client did before the field existed. `kind` is a plain bounded
// string, not an enum, so a kind a newer server adds does not make an older client
// reject the frame (the `kind` field on a replayed message does the same); the
// ids are optional for the same reason, a reader that needs one checks for it.
// Always optional and additive: absent on a block that arrived in order, on every
// other provider, and from an older server.
const ThinkingPrecedesSchema = z
    .object({
    kind: z.string().max(32),
    toolUseId: z.string().max(256).optional(),
    messageId: z.string().max(256).optional(),
})
    .optional();
export const ServerStreamStartSchema = z.object({
    type: z.literal('stream_start'),
    messageId: z.string(),
    // Exact input correlation; same 128-character bound as client input ids.
    clientMessageId: z.string().max(128).optional(),
    serverTs: ServerTsSchema,
    thinking: ThinkingFlagSchema,
    // #8518: where a THINKING stream belongs when it arrives after the tool row or
    // the answer it precedes. See ThinkingPrecedesSchema.
    thinkingPrecedes: ThinkingPrecedesSchema,
});
export const ServerStreamDeltaSchema = z.object({
    type: z.literal('stream_delta'),
    messageId: z.string(),
    delta: z.string(),
    serverTs: ServerTsSchema,
    thinking: ThinkingFlagSchema,
});
export const ServerStreamEndSchema = z.object({
    type: z.literal('stream_end'),
    messageId: z.string(),
    serverTs: ServerTsSchema,
    thinking: ThinkingFlagSchema,
    // #6391 footer-stat — the reasoning block's elapsed time + (when a provider
    // separates it) token count, carried on the THINKING stream_end so the client
    // renders `thought for Xs · N tokens`. Both optional; see the schema
    // definitions above for why `thinkingTokens` is absent on claude SDK/BYOK.
    thinkingDurationMs: ThinkingDurationMsSchema,
    thinkingTokens: ThinkingTokensSchema,
});
/**
 * #6768 — structured payload for a `compact_boundary` system event (the
 * Agent SDK/CLI's compaction-boundary marker, emitted on both auto-compact
 * near the context limit and a manual `/compact`). By producer convention
 * (not a schema-enforced constraint — see the sibling `subtype` field's
 * comment on `ServerMessageSchema`), carried on
 * `ServerMessageSchema.compactMetadata` alongside `messageType === 'system'`
 * and `subtype === 'compact_boundary'`. Mirrors
 * the SDK's `SDKCompactBoundaryMessage.compact_metadata` shape (camelCased),
 * minus `preserved_segment` (an internal resume-relink detail with no
 * client-facing use).
 *
 * `preTokens`/`postTokens`/`durationMs` are nullable rather than optional:
 * the server always emits the field once it recognizes a compact_boundary
 * event, using `null` for any sub-field the SDK/CLI itself omitted, so
 * clients get a stable shape to pattern-match against instead of needing an
 * `in` check per field.
 */
export const ServerCompactMetadataSchema = z.object({
    trigger: z.enum(['manual', 'auto']),
    preTokens: z.number().nullable(),
    postTokens: z.number().nullable(),
    durationMs: z.number().nullable(),
});
/**
 * #6845 — structured payload for an `mcp_prompt_expansion` system event. When a
 * user sends `/mcp__<server>__<prompt>`, the server intercepts it, calls the
 * MCP server's `prompts/get`, and injects the returned SERVER-CONTROLLED
 * messages as the user turn to the model — but the transcript only shows the
 * raw slash command the user typed. This marker surfaces what was ACTUALLY sent
 * so the transcript is honest, with explicit provenance (`server`/`prompt`) so
 * the content is never mistaken for user-typed text (a trusted-but-verbose, or
 * later-compromised, MCP server could inject surprising content).
 *
 * Carried on `ServerMessageSchema.mcpPromptExpansion` alongside
 * `messageType === 'system'` and `subtype === 'mcp_prompt_expansion'` — the
 * same optional-field-on-the-existing-`message`-envelope convention as
 * `compactMetadata` (no new wire message type). `text` is the (bounded) injected
 * content; `truncated` flags that the producer capped a larger expansion for
 * display (the FULL text still reached the model). Name fields are length-capped
 * and `text` bounded so a malformed producer can't flood the wire.
 */
export const ServerMcpPromptExpansionSchema = z.object({
    server: z.string().max(256),
    prompt: z.string().max(256),
    text: z.string().max(8192),
    truncated: z.boolean(),
});
export const ServerMessageSchema = z.object({
    type: z.literal('message'),
    messageType: z.string(),
    content: z.string(),
    tool: z.string().nullable().optional(),
    options: z.any().optional(),
    timestamp: z.number(),
    // The server-assigned id of the stream a REPLAYED response was recorded from
    // (history `message` entries carry it; live `message` frames do not).
    messageId: z.string().optional(),
    code: z.string().max(64).optional(),
    // #6768: by producer convention (NOT enforced by this schema — like the
    // `code`/`attemptedResumeId` pairing below, `subtype` and
    // `compactMetadata` are both independently optional/unconstrained here;
    // nothing in this object cross-validates `messageType`), the server only
    // populates `subtype`/`compactMetadata` on `messageType: 'system'`
    // envelopes whose `subtype` is `'compact_boundary'` — the structured
    // compaction marker (see ServerCompactMetadataSchema). Distinct from
    // `code` (error-envelope classification) — `subtype` mirrors the SDK/CLI's
    // own system-event subtype field so a future second structured system
    // event doesn't have to hijack `code`'s error-only semantics.
    // `subtype: 'earlier_history'` (#9541) is the other value in use: the two notes
    // around a taken-over conversation's seeded earlier turns. It is a plain
    // `system` message (no `compactMetadata`); clients keep it in the chat flow.
    subtype: z.string().max(64).optional(),
    compactMetadata: ServerCompactMetadataSchema.optional(),
    // #6845: by the same producer convention as `subtype`/`compactMetadata`
    // above, the server only populates `mcpPromptExpansion` on
    // `messageType: 'system'` envelopes whose `subtype` is
    // `'mcp_prompt_expansion'` — the honesty marker for a server-controlled
    // `/mcp__server__prompt` expansion injected as the user turn (see
    // ServerMcpPromptExpansionSchema).
    mcpPromptExpansion: ServerMcpPromptExpansionSchema.optional(),
    // #4947 / #5006: only set on `messageType: 'error'` envelopes whose
    // `code` is one of the two resume-failure codes emitted by CliSession's
    // `_handleChildClose` resume-failure path:
    //   - `'resume_unknown'` (server PR #4944) — recoverable; CliSession has
    //     already auto-fallen-back to a fresh conversation.
    //   - `'resume_unknown_exhausted'` (server PR #5004) — terminal; the
    //     post-fallback retry ALSO matched the unknown-resume pattern, the
    //     server has stopped auto-respawning, and the user must start a
    //     fresh session manually.
    //   - `'cli_respawn_exhausted'` (#5698) — terminal; CliSession's bounded
    //     auto-respawn budget (rolling rate cap or the consecutive max of 5) is
    //     spent, the server has stopped respawning, and the session is being
    //     dropped. Distinct from a transient error toast so the client can
    //     render a final "session ended (flapping)" state. DockerSession (the
    //     only CliSession subclass) inherits it; the other subprocess providers
    //     have no auto-respawn loop, and the claude-tui PTY mirror emits the
    //     sibling `pty_respawn_exhausted` / `resume_unknown_exhausted` codes for
    //     the same terminal condition.
    // Carries the conversation id chroxy passed to `claude --resume <id>`
    // before the CLI rejected it; dashboards surface it under the affordance
    // for operator correlation against the persisted state file
    // (`resumeConversationId` in `~/.chroxy/session-state.json`). Optional +
    // length-capped so a malformed producer can't pollute the wire with
    // megabyte payloads.
    attemptedResumeId: z.string().max(256).optional(),
    // #5067: captured stdout/stderr from a failed docker-byok
    // postCreateCommand. Only set on `messageType: 'error'` envelopes
    // whose `code` is `'post_create_command_failed'`; the session layer
    // (docker-byok-session.js) tail-caps each stream to 4 KiB before
    // emitting, and event-normalizer.js re-caps at 8 KiB at the wire
    // boundary. The 8192 ceiling here is the wire-schema bound;
    // producers (the session layer) apply a tighter cap. Optional so
    // existing error envelopes (resume_unknown, generic crashes) stay
    // shape-compatible.
    stdout: z.string().max(8192).optional(),
    stderr: z.string().max(8192).optional(),
    // #8223: the silence window that actually fired, in ms. Only set on
    // `messageType: 'error'` envelopes whose `code` is `'stream_stall'`; by the same
    // producer convention as `attemptedResumeId` above, this schema does not
    // cross-validate that pairing. claude-tui has two watchdogs that share the code
    // (90s before the first output, 5 minutes mid-turn), so the code alone cannot
    // tell a client which window to name; without this field it falls back to the
    // `auth_ok` stall window (5 minutes), which is wrong for the first-output one.
    // zod strips unknown keys, so a schema that omits it would drop it silently.
    // Optional so older servers' envelopes stay valid.
    timeoutMs: z.number().int().positive().optional(),
    // #7881: on a `stream_stall` error, whether re-sending the same input is safe.
    // `retrySafe: false` + `delivery: 'uncertain'` mean the prompt was written to
    // the provider and nothing confirmed it was received (claude-tui's first-output
    // watchdog), so a one-tap resend could duplicate a turn. Same producer
    // convention as `timeoutMs`: no cross-validation with `code`. A plain string for
    // `delivery` so a value a newer server adds does not reject the frame. Absent
    // from older servers, and clients then keep the plain retry affordance.
    delivery: z.string().max(32).optional(),
    retrySafe: z.boolean().optional(),
    // #8273: which credential an `AUTH_REQUIRED` error concerns, so the clients show
    // the matching remedy: `login` (a host `claude auth login`), `api_key` (the
    // ANTHROPIC_API_KEY was rejected) or `container` (the session container needs
    // ANTHROPIC_API_KEY; a host login does not reach it). Only set on
    // `messageType: 'error'` envelopes whose `code` is `'AUTH_REQUIRED'`, by the same
    // producer convention as `timeoutMs` above. Absent from older servers and where
    // the cause is unknown, and clients then show the login remedy. A plain string
    // (not an enum) so a cause a newer server adds does not make an older client
    // reject the whole frame; clients ignore a value they do not know.
    authCause: z.string().max(32).optional(),
    // #6630 / #8282: present on a REPLAYED `messageType: 'response'` frame that was a
    // reasoning (extended-thinking) stream rather than a reply. A live reasoning
    // stream is its own `thinking: true` stream_start/_delta/_end, which the
    // clients render as a thinking bubble; the history records it as one message,
    // and this field is how the replay says what it was so the client rebuilds the
    // same bubble. Absent on a reply and on every live frame. A plain string-literal
    // so a kind a newer server adds does not make an older client reject the frame.
    kind: z.string().max(32).optional(),
    // #6630: on a replayed reasoning frame, the elapsed time the live stream_end
    // carried (`thought for Xs`). Same bound as the stream_end field.
    thinkingDurationMs: ThinkingDurationMsSchema,
    // #6630: and the token count the live stream_end carried (` · N tokens`).
    thinkingTokens: ThinkingTokensSchema,
    // #8518: and the ordering hint the live stream_start carried, so a reload puts
    // the bubble where the live client did.
    thinkingPrecedes: ThinkingPrecedesSchema,
    // #9024: on a REPLAYED `messageType: 'response'` frame (and on the snapshot of a reply
    // still streaming), where tool calls interrupted the text: `at` is how many characters
    // of the reply came before the call, `toolUseId` names its tool row. A reply is one
    // history entry recorded after its tool rows, so this is how a reload lays the text
    // out around them again. Absent on a reply no tool interrupted and on every live
    // frame; a client that does not read it shows the one entry, as before.
    // #9370: a split may also list `boundaries` -- the text length each later delta arrived at
    // (up to the next call), the points at which the live client re-checked the sentence rule
    // while the card sat below the reply. Absent from an older server's entries.
    splits: z.array(z.object({
        at: z.number().int().nonnegative(),
        toolUseId: z.string().min(1).max(256),
        boundaries: z.array(z.number().int().positive()).max(64).optional(),
    })).max(64).optional(),
    // #7454/#7458: present on REPLAYED frames only (both replay paths map the
    // server-internal `_seq` onto the wire; absent on live broadcasts). The
    // #5555.3 delta-replay cursor — and for user_question the #7420
    // live-vs-replayed guard — key on this field's presence.
    historySeq: z.number().optional(),
    // #9795: on a REPLAYED `messageType: 'user_input'` frame, why the follow-up never
    // reached the provider: `'interrupted'` (a Stop discarded it from the queue), and
    // (#9824) `'start_failed'` (its turn failed to start) or `'refused'` (its admission was
    // refused when it came to be sent) or (#10063) `'daemon_restarted'` (it was still queued when the
    // daemon stopped). A follow-up cancelled or edited by hand is kept in the
    // daemon's history (reason `'cancelled'`) but is never replayed.
    // The daemon recorded the user message when it admitted it, so without this a
    // rebuild reads it as an ordinary message that was sent and never answered.
    // Absent on every message that was delivered and on every live frame. A plain
    // string so a reason a newer server adds does not make an older client reject the
    // frame. A client treats ANY non-empty reason as "not sent", so a reason must never
    // be added for a message that reached the provider. An older client ignores the
    // field and shows the message as it always did.
    notSentReason: z.string().max(32).optional(),
    attempt: z.number().int().positive().safe().optional(),
    supersededByAttempt: z.number().int().positive().safe().optional(),
});
export const ServerToolStartSchema = z.object({
    type: z.literal('tool_start'),
    messageId: z.string(),
    toolUseId: z.string(),
    tool: z.string(),
    input: z.any(),
    serverName: z.string().optional(),
    // When the server recorded the entry. REPLAYED frames only (the history entry's
    // stamp); a live broadcast omits it and the client uses its own clock.
    timestamp: z.number().optional(),
    // #7454/#7458: present on REPLAYED frames only (both replay paths map the
    // server-internal `_seq` onto the wire; absent on live broadcasts). The
    // #5555.3 delta-replay cursor — and for user_question the #7420
    // live-vs-replayed guard — key on this field's presence.
    historySeq: z.number().optional(),
});
export const ServerToolResultSchema = z.object({
    type: z.literal('tool_result'),
    toolUseId: z.string(),
    result: z.any(),
    truncated: z.boolean().optional(),
    // #6712: whether the result represents a FAILED tool execution (a failed codex
    // mcpToolCall, or a synthetic orphan-sweep result), so clients can render an
    // error affordance. Optional: only `true` is meaningful — clients treat a
    // missing value as false. Older servers and non-mcp tools omit it; codex
    // mcpToolCall emits it explicitly (`false` on success).
    isError: z.boolean().optional(),
    // #7376: present when the tool was cut off because the TURN it belonged to was
    // terminated underneath it (a permission-mode switch, Stop, a crash, a
    // watchdog, a daemon restart) -- the command did not report, which is not the
    // same as the command failing. One of `TURN_TERMINATION_REASONS`
    // (turn-termination.ts), but deliberately a plain string: a reason added by a
    // newer server must not make an older client reject the whole `tool_result`.
    // Optional and additive -- older servers never send it, older clients strip it
    // and fall back to the `isError` styling they already have.
    terminatedReason: z.string().optional(),
    // Base64 images the tool returned (computer-use screenshots), attached by the event
    // normalizer only when there is at least one; allow-listed media types, each capped
    // server-side. Absent otherwise, and on a replayed entry (history keeps no images).
    images: z.array(z.object({ mediaType: z.string(), data: z.string() })).optional(),
    // #7346: the finalized tool input, backfilled by CliSession (parsed from
    // the buffered `content_block_stop` input_json_delta chunks) / SdkSession
    // (the full assistant-message `block.input`, already parsed) — see
    // base-session.js's `_getTrackedToolInput` / tool-result.js's
    // `emitToolResults`. `tool_start`'s own `input` is `null` for both
    // providers (neither's `content_block_start` carries the real value), so
    // this is how the client and persisted history (session-message-
    // history.js backfills the matching `tool_start` entry) ever see it.
    // Optional and absent on BYOK, which never populates it.
    input: z.any().optional(),
    // #7454/#7458: present on REPLAYED frames only (both replay paths map the
    // server-internal `_seq` onto the wire; absent on live broadcasts). The
    // #5555.3 delta-replay cursor — and for user_question the #7420
    // live-vs-replayed guard — key on this field's presence.
    // When the server recorded the entry. REPLAYED frames only; live omits it.
    timestamp: z.number().optional(),
    historySeq: z.number().optional(),
});
// #4080 / #4081: incremental partial-JSON chunk for a streaming tool_use
// `input`. Emitted between `tool_start` and `tool_result` while the
// SDK's `input_json_delta` chunks arrive. `partialJson` is the raw
// JSON fragment from that single SDK chunk — clients concatenate it
// onto a per-toolUseId accumulator. Mid-stream partials are inherently
// unparseable JSON; clients render verbatim until a chunk completes
// the document or `tool_result` lands.
export const ServerToolInputDeltaSchema = z.object({
    type: z.literal('tool_input_delta'),
    messageId: z.string(),
    toolUseId: z.string(),
    partialJson: z.string(),
});
// #8415: the input of a tool card the client already holds without it. The server
// learns some inputs after the `tool_start` is recorded (#7346 on the result, #8371
// before the tool runs) and fills the recorded entry in place, without a new seq, so
// a delta replay (which starts after the client's cursor) would never carry it. A
// delta replay sends this frame instead, only to a client that advertised
// `history_tool_input_backfill_v1`. It is reconcile-only: the client fills the input
// of the held card whose id is `messageId` if that card has none, and otherwise does
// nothing (no new card, no running tool, no terminal line). No `historySeq`, so no
// cursor moves; sending it again is a no-op.
export const ServerToolInputBackfillSchema = z.object({
    type: z.literal('tool_input_backfill'),
    sessionId: z.string(),
    messageId: z.string(),
    toolUseId: z.string().optional(),
    input: z.record(z.string(), z.unknown()),
});
/**
 * #6769: end-of-turn context-window OCCUPANCY snapshot — how many tokens the
 * conversation currently occupies in the model's context window.
 *
 * Named `contextOccupancy` on the wire deliberately: the sibling `usage`
 * field (client-side `contextUsage` state) is the per-turn BILLING aggregate
 * summed across every agent-loop round (a 5-round tool-use turn re-reads the
 * history from cache 5×, so its `cache_read` is ≈5× the real window fill —
 * see byok-session.js #4056). `contextOccupancy` is a snapshot of the window
 * state after the turn, safe to meter against the window; sharing the
 * `contextUsage` name across those two different quantities was a naming trap
 * (#6816 review).
 *
 * Sources (`source`):
 *   - 'context-usage-api'   — claude-sdk: the Agent SDK's `getContextUsage()`
 *     control response (the same number Claude Code's own /context shows).
 *     Carries `maxTokens` (raw window) and the real `autoCompactThreshold`
 *     (in TOKENS) + `isAutoCompactEnabled`.
 *   - 'final-round-prompt'  — the byok agent loop: the FINAL round's
 *     individual `input_tokens + cache_read_input_tokens +
 *     cache_creation_input_tokens`, which is that round's true prompt size
 *     (= conversation size). No threshold — clients apply a documented
 *     presentation reserve and label the value as estimated. Emitted by
 *     ClaudeByokSession AND the subclasses that reuse its agent loop
 *     (docker-byok, deepseek, ollama, anthropic-compatible) WHENEVER their
 *     endpoint reports per-round usage — an endpoint that reports none
 *     omits the field.
 *   - (no `source`)          — codex's app-server driver (#7794): the
 *     binary's own `tokenUsage.last.totalTokens` (the size the NEXT turn
 *     starts from — NOT the thread-cumulative `total`, which never steps
 *     down after a compaction) plus `modelContextWindow` as `maxTokens`. No
 *     enum value fits — `source` is omitted, which parses as `null`
 *     client-side and renders un-flagged rather than labelled an estimate,
 *     since these are the binary's own figures.
 *
 * Providers with no occupancy signal at all (claude-cli, claude-tui, gemini,
 * the legacy codex `exec` driver [`CHROXY_CODEX_APPSERVER=0`], …) omit the
 * field entirely; clients render their unknown/dash state rather than a
 * fabricated number.
 */
export const ServerContextOccupancySnapshotSchema = z.object({
    totalTokens: z.number().nonnegative(),
    maxTokens: z.number().positive().nullable().optional(),
    autoCompactThreshold: z.number().positive().nullable().optional(),
    isAutoCompactEnabled: z.boolean().nullable().optional(),
    source: z.enum(['context-usage-api', 'final-round-prompt']).optional(),
});
export const ServerResultSchema = z.object({
    type: z.literal('result'),
    clientMessageId: z.string().max(128).optional(),
    // Dispatch identity for matching delivery evidence after reconnect/restart.
    attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    // #5630: `null` means "cost unknown" (pricing/usage couldn't be computed) —
    // distinct from a genuine $0 turn. Subscription runs and any turn whose model
    // pricing is unknown emit `null`; the dashboard renders "n/a" for it.
    cost: z.number().nullable().optional(),
    // #7093: NULLABLE, like `cost` above and `sessionId` below. FIVE senders emit
    // `duration: null` — codex-app-server-session.js:629 (the DEFAULT codex driver,
    // via `turn?.durationMs ?? null`), codex-session.js:638 (the legacy
    // CHROXY_CODEX_APPSERVER=0 path), gemini-session.js:423 and :495, and
    // jsonl-subprocess-session.js:231, which sends cost/duration/usage/sessionId all
    // null in one object — three of those four were already nullable, so `duration` was
    // the only field making that frame illegal. event-normalizer.js:684 forwards it
    // verbatim, so null has always been on the wire, and store-core already models it
    // that way (`typeof msg.duration === 'number' ? … : null`). Same reasoning as
    // `cost`: null means "unknown", distinct from 0.
    //
    // #7095: `.int().nonnegative()` now that every producer is normalised. This was
    // deliberately withheld in #7093 because each constraint would then have rejected a
    // value a real sender emits; the blockers are now closed at the SENDER rather than
    // waved through here:
    //   - `.int()`         — #7083 integer-coerced the CONFIG route, and BaseSession's
    //                        emit() override now rounds the three third-party routes
    //                        (CLI `duration_ms`, SDK `duration_ms`, codex `durationMs`).
    //   - `.nonnegative()` — the same override clamps byok-session.js's
    //                        `Date.now() - turnStartedAt`, which goes negative on a
    //                        backwards clock jump, to 0.
    // Normalising on `emit()` covers both consumers at once: the live wire path in
    // event-normalizer.js and the persisted replay path in session-message-history.js
    // read the same emitted object.
    //
    // `.max(MAX_SANE_DURATION_MS)` is STILL not applied, and that is not an oversight: a
    // turn legitimately longer than 24h would become unrepresentable, and unlike the
    // other two there is no sender-side normalisation that makes it safe without
    // misreporting a real measurement. Clamping a genuine 25h turn to 24h would be a
    // quiet lie in a field operators read. See #7095.
    //
    // `.finite()` is kept for convention conformance, not protection: on Zod 4 `z.number()`
    // already rejects Infinity/-Infinity/NaN, so it is a no-op today (measured in #7093).
    duration: z.number().int().nonnegative().finite().nullable().optional(),
    usage: z.any().optional(),
    sessionId: z.string().nullable().optional(),
    // #6627: the session's authoritative outgoing-queue length at turn end, so
    // clients reconcile a stale "Queued" bubble on the turn boundary (self-heals a
    // dropped/late message_dequeued). Absent from older servers.
    queueLength: z.number().int().nonnegative().optional(),
    // #6769: occupancy snapshot (see ServerContextOccupancySnapshotSchema).
    // Absent from older servers and from providers with no occupancy signal.
    contextOccupancy: ServerContextOccupancySnapshotSchema.nullable().optional(),
    // #7326: how the turn ended -- `completed` | `truncated` (a token / turn /
    // budget limit) | `refused` | `stopped` -- mapped from each provider's own
    // signal (ACP StopReason, Anthropic stop_reason, Agent SDK result subtype).
    // OMITTED when the provider said nothing we map; clients read an absent field
    // like `completed`: no marker. Absent from older servers. Vocabulary and
    // wording live in ../../turn-outcome.ts, shared with both clients.
    turnOutcome: z.enum(TURN_OUTCOMES).optional(),
    // #10061: `true` on a result that ended its turn early without a `turnOutcome`
    // (the SDK stall recovery's synthetic result). Clients word a background
    // notice from it. Absent on a normal result and from older servers.
    interrupted: z.boolean().optional(),
    // #10061: `true` when a Stop the user asked for ended the turn and the chip is
    // suppressed (no `turnOutcome`). Absent otherwise and from older servers.
    endedByStop: z.boolean().optional(),
    // #7326: the server's stamp for the moment the turn ended, present when
    // `turnOutcome` is a marked one (`truncated` / `refused` / `stopped`). The live
    // frame and the history entry a replay re-sends carry the SAME value, which is
    // how a client tells a replayed result from one it already holds and shows the
    // turn's marker once. (Replayed frames carry the entry timestamp in any case.)
    timestamp: z.number().optional(),
    // #7454/#7458: present on REPLAYED frames only (both replay paths map the
    // server-internal `_seq` onto the wire; absent on live broadcasts). The
    // #5555.3 delta-replay cursor — and for user_question the #7420
    // live-vs-replayed guard — key on this field's presence.
    historySeq: z.number().optional(),
    // #8965: `true` on a result the server is REPLAYING from history. The JSONL
    // full-history slice carries no `historySeq` (its `_seq` is stripped), so
    // `historySeq` alone cannot tell a client that this result is an old turn's
    // end rather than the live turn's. Absent on live broadcasts.
    replayed: z.boolean().optional(),
});
export const ServerModelChangedSchema = z.object({
    type: z.literal('model_changed'),
    model: z.string().nullable(),
});
// #3185: per-session promptEvaluator toggle changed. Broadcast to every
// client bound to `sessionId` whenever the value actually flips. Clients
// re-render the toggle and can refetch session_list for confirmation.
export const ServerPromptEvaluatorChangedSchema = z.object({
    type: z.literal('prompt_evaluator_changed'),
    sessionId: z.string(),
    value: z.boolean(),
});
// #3639: per-session promptEvaluatorSkipPattern changed. Broadcast to
// every client bound to `sessionId` whenever the stored source string
// actually changes (set, cleared, or rewritten). `value` is the
// normalised stored value: a non-empty string source, or `null` when
// the override is cleared. Empty string is normalised to null on the
// server before broadcast.
export const ServerPromptEvaluatorSkipPatternChangedSchema = z.object({
    type: z.literal('prompt_evaluator_skip_pattern_changed'),
    sessionId: z.string(),
    value: z.union([z.string(), z.null()]),
});
// #3805: per-session Chroxy context hint toggle changed. Broadcast to
// every client bound to `sessionId` whenever the value actually flips.
// Mirrors ServerPromptEvaluatorChangedSchema — clients re-render the
// toggle and may refetch session_list for confirmation.
export const ServerChroxyContextHintChangedSchema = z.object({
    type: z.literal('chroxy_context_hint_changed'),
    sessionId: z.string(),
    value: z.boolean(),
});
// #4660: per-session preamble changed. Broadcast to every client bound to
// `sessionId` whenever the trimmed value actually differs from the
// previous stored value. Multi-client UIs use this to keep their text
// areas in sync without re-fetching session_list. Value is the stored
// (post-trim) string the server actually injects, not the raw input —
// matters when the client typed leading/trailing whitespace.
export const ServerSessionPreambleChangedSchema = z.object({
    type: z.literal('session_preamble_changed'),
    sessionId: z.string(),
    value: z.string(),
});
/**
 * Schema for one entry of `available_models.models` (#3138).
 *
 * Matches the inferred `ModelInfo` type used by the dashboard / app model
 * picker. `id`, `label`, and `fullId` are required strings; `contextWindow`
 * is an optional positive number. The handler in `@chroxy/store-core` does
 * additional empty-string rejection / capitalisation; this schema is the
 * minimum well-formed shape for a wire-level `passthrough()` parse.
 *
 * **Established Zod-handler pattern (#3138)** — first migrated handler that
 * pulls its element validation up to `@chroxy/protocol`. Future handler
 * migrations should mirror this layout: declare a Zod schema next to the
 * other server schemas, parse with `safeParse` inside the store-core
 * handler, drop malformed entries fail-soft, and retain the handler's
 * existing return shape so call sites need no changes.
 */
export const ServerAvailableModelsEntrySchema = z.object({
    id: z.string(),
    label: z.string(),
    fullId: z.string(),
    // `contextWindow` accepts any value at the schema level — the handler
    // applies an additional `typeof === 'number' && > 0` filter so a bad
    // value drops the field but does NOT reject the whole entry. Preserves
    // prior behaviour: malformed `contextWindow` is tolerated, not fatal.
    contextWindow: z.unknown().optional(),
    // #7723 — additive optional metadata. Same fail-soft contract as
    // `contextWindow`: `z.unknown()` here so a value of an unexpected shape
    // (or a `provenance` string a NEWER server invented) can never reject the
    // whole entry on an OLDER client; the handler narrows each field and drops
    // only the field it cannot use. See MODEL_ENTRY_METADATA_KEYS.
    provenance: z.unknown().optional(),
    reasoningLevels: z.unknown().optional(),
    defaultReasoningLevel: z.unknown().optional(),
    // #9013 — `false` marks a row the server keeps only because a live session
    // still uses it after a live refresh stopped reporting it (#8967). Absent
    // means "offered" (every row that is not retained carries no key). `z.unknown()`
    // for the same fail-soft reason as the fields above: the handler keeps only
    // the boolean `false` and drops anything else without rejecting the entry.
    offered: z.unknown().optional(),
});
/**
 * How a model row got into the registry (#7723, epic #7721).
 *
 * - `discovered` — reported by the provider at runtime (a live model list).
 * - `catalogued` — read from a static in-repo catalogue for that provider.
 * - `manual` — supplied by the operator (the `~/.chroxy/models.json` overlay).
 *
 * Carried so a hand-maintained row can stay in the picker while being
 * LABELLED as hand-maintained, instead of masquerading as provider truth
 * (the #7348 class). Producers only ever STAMP a value they know; nothing
 * infers one, so an entry with no `provenance` means "not recorded", never
 * "manual".
 *
 * The wire schema deliberately does NOT `z.enum()` this: a value outside the
 * union must drop the FIELD, not the model, so an older client keeps working
 * against a newer server. `handleAvailableModels` in `@chroxy/store-core` is
 * the one place that narrows against this list.
 */
export const MODEL_PROVENANCE_VALUES = Object.freeze([
    'discovered',
    'catalogued',
    'manual',
]);
/**
 * The optional metadata keys an `available_models` entry may carry ON TOP of
 * the `{id,label,fullId}` identity and `contextWindow` (#7723).
 *
 * One roster, consumed by every layer that has to move these fields as a
 * GROUP rather than individually: the server registry copies them through
 * `updateModels`/`loadCache` with it, and the protocol test asserts it stays
 * equal to the schema's own optional-metadata keys — so adding a field to
 * `ServerAvailableModelsEntrySchema` without adding it here goes red instead
 * of being silently dropped on the way to the wire.
 */
export const MODEL_ENTRY_METADATA_KEYS = Object.freeze([
    'provenance',
    'reasoningLevels',
    'defaultReasoningLevel',
    'offered',
]);
export const ServerAvailableModelsSchema = z.object({
    type: z.literal('available_models'),
    models: z.array(z.unknown()).optional(),
    // #7089: NULLABLE, not just optional. `registry.getDefaultModelId()` returns null
    // when no default is set, and every sender passes it straight through
    // (ws-history.js multi/legacy/refresh, the server-cli overlay re-broadcast,
    // session-handlers), so `defaultModel: null` is what has always been on the wire.
    // The consumer contract already models it that way — store-core's
    // `AvailableModelsPayload.defaultModelId` is `string | null` and `parseStringField`
    // maps anything non-string to null — so the schema was the outlier, and this is the
    // same reasoning `provider` below was given.
    defaultModel: z.string().nullable().optional(),
    // #6370: every `available_models` sender tags the roster with the provider it
    // came from (ws-history multi/legacy/refresh/switch, server-cli overlay
    // re-broadcast, ws-forwarding, session-handlers) and the wire contract
    // documents it — declare it so the schema matches. Non-breaking — the handler
    // reads models/defaultModel off the envelope and ignored the undeclared key
    // before.
    //
    // NULLABLE FOR BACK-COMPAT ONLY (#7759). It used to say "several senders pass
    // an explicit `provider: null` for the default/unscoped roster"; since #7759
    // none do — the four that fell back to `|| null` when they had no session to
    // read a provider off now resolve the daemon's own default and tag with that,
    // so the complete sender list emits a concrete string. A pre-provider daemon
    // is still a real client, so the schema keeps accepting null; but a null tag
    // FROM A CURRENT BUILD is a regression, not the documented unscoped case, and
    // a new sender must not reintroduce one. Clients file an untagged roster in
    // store-core's `UNTAGGED_MODELS_PROVIDER` bucket, which no named provider can
    // ever read — that is the leak #7759 closed.
    provider: z.string().nullable().optional(),
});
export const ServerPermissionModeChangedSchema = z.object({
    type: z.literal('permission_mode_changed'),
    mode: z.string(),
});
// #7792: the session's thinking / reasoning-effort level changed, or is being
// synced to a (re)connecting client. Emitted from THREE server sites, all of
// which put the same shape on the wire:
//   - `event-normalizer.js`'s `ready` burst (the booted effort a fresh codex
//     app-server session resolved at `thread/start`, which the creating
//     client's replay runs too early to see),
//   - `ws-history.js`'s `sendSessionInfo` replay (reconnect / tab switch),
//   - `handlers/settings-handlers.js` after an accepted `set_thinking_level`.
//
// `level` is an OPEN string, deliberately — NOT `ThinkingLevelValueSchema`.
// #7730 replaced the frozen `default | high | max` roster with a per-model
// catalog (codex advertises `supportedReasoningEfforts` per model and the set
// moves with releases), and the value pushed by the `ready` burst is whatever
// codex echoed at `thread/start` — captured verbatim by
// `_captureBootedReasoningEffort` with no roster or charset check. A refined
// schema here would declare a contract no producer enforces and would go red
// on a level the operator's own binary actually offers. The charset/length
// guard belongs on the INBOUND `set_thinking_level` (client.ts), where the
// value is about to become a JSON-RPC param, and it is applied there.
//
// `sessionId` is optional for the same reason as ServerPermissionRequestSchema:
// the multi-session broadcaster stamps it (`_broadcastToSession`), and
// single-session mode has none.
//
// #8700: `effective` is the level the provider REPORTS it applied, as opposed
// to `level`, which is the level the operator asked for (`default` = let the
// provider decide). Present only from a provider that declares the
// `thinkingLevelEffective` capability (claude-sdk: Claude Code's
// `get_settings` → `applied.effort`); `null` there means "not reported yet" —
// before the first turn starts, after a model change, or on a CLI that cannot
// answer. Absent means the provider has no such report, which is not the same
// thing as unknown. Open string for the same reason as `level`.
export const ServerThinkingLevelChangedSchema = z.object({
    type: z.literal('thinking_level_changed'),
    level: z.string(),
    effective: z.string().nullable().optional(),
    sessionId: z.string().optional(),
});
export const ServerPermissionRequestSchema = z.object({
    type: z.literal('permission_request'),
    requestId: z.string(),
    tool: z.string(),
    description: z.string().optional(),
    input: z.any(),
    remainingMs: z.number().int().nonnegative().finite().max(MAX_SANE_DURATION_MS).optional(),
    // #2832/#2905: server includes the chroxy sessionId on permission_request
    // payloads so the dashboard can route the prompt to the right session tab.
    // Emitted by ws-permissions.js (resendPendingPermissions + HTTP fallback).
    sessionId: z.string().optional(),
    // #7968: the protected-path / secret-read permission-floor verdict (see
    // docs/security/permission-floor.md) for THIS prompt — true when the floor
    // forced it to a human, regardless of permission mode or an `allow` rule.
    // A NEW server always sends it on every emit site, both pipelines
    // (buildPermissionRequestMessage requires it in TS and, because its callers
    // are plain JS, also defaults a missing value to `true` at runtime). Kept OPTIONAL
    // here — rather than required — so a client parsing a permission_request
    // from an OLDER server (pre-#7968, which never sends this key at all) still
    // parses successfully; it just sees the field absent and must not assume
    // `false` from that absence (an external consumer such as the agent-control
    // MCP, #7854, should treat "field missing" as "cannot tell — do not allow
    // unattended", not as "not floored").
    floored: z.boolean().optional(),
    explicitConsent: z.boolean().optional(),
    nonDelegable: z.boolean().optional(),
    // #8357: the provider's id for the tool call this prompt is for -- the SAME
    // value the `user_question` frame carries as `toolUseId` for an AskUserQuestion,
    // so a client can tell which question card a permission belongs to instead of
    // guessing from arrival order. Sent by the hook-routed pipeline when the hook
    // payload names the call; absent for every other emit site and for an older
    // server, in which case a client must not assume which card it belongs to.
    toolUseId: z.string().optional(),
});
/**
 * #7939: which of the three MCP config scopes a spawn-trust request's server
 * was resolved from — mirrors `MCP_SERVER_SOURCE` in
 * packages/server/src/byok-mcp-config.js (the single source of truth for the
 * value set; this schema is the wire-side bound on it). A closed `z.enum`,
 * not `z.string()`: the whole point of carrying this field is to let a
 * client tell "your own machine-local config" apart from "a repository you
 * just cloned" ('project-mcp-json' — checked into the repo, so
 * attacker-influenceable), and a free-form string would let a future server
 * bug (or a compromised/legacy server) smuggle arbitrary display text into a
 * security-relevant prompt. See permission-manager.js `requestMcpTrust`,
 * which validates against the matching `MCP_SERVER_SOURCE_VALUES` roster
 * server-side and drops (never passes through) an unrecognized value before
 * it ever reaches this schema.
 */
export const McpServerSourceSchema = z.enum(['local', 'project-mcp-json', 'user']);
/**
 * #7939: the structured `input.mcpServer` shape `requestMcpTrust` builds for
 * a `tool: 'mcp_spawn'` permission_request (see permission-manager.js). NOT
 * enforced by `ServerPermissionRequestSchema.input` above — that field stays
 * `z.any()` because `permission_request` carries a different input shape per
 * `tool` and validating the union at the envelope level would mean updating
 * this schema for every existing tool's input shape, not just new ones. This
 * schema instead documents + validates the mcp_spawn sub-shape on its own, so
 * a client (or a test) that specifically cares about MCP-trust fields has
 * something narrower than `z.any()` to parse against.
 *
 * Two variants (stdio vs remote), discriminated the same way the server
 * builds them: a remote server carries `url`/`headerKeys` and never
 * `command`/`args`/`envKeys`, and vice versa. `source` is OPTIONAL on both —
 * an older server (pre-#7939) omits it entirely, and a client must degrade to
 * "no source shown" rather than treat a missing field as a parse failure, so
 * an old client/new server (or new client/old server) pairing never breaks.
 */
export const McpTrustServerInputSchema = z.union([
    z.object({
        name: z.string(),
        url: z.string(),
        headerKeys: z.array(z.string()),
        resolvedAddress: z
            .object({
            resolved: z.boolean(),
            addresses: z.array(z.string()),
            classification: z.string(),
            display: z.string(),
        })
            .nullable()
            .optional(),
        source: McpServerSourceSchema.optional(),
    }),
    z.object({
        name: z.string(),
        command: z.string(),
        args: z.array(z.string()),
        envKeys: z.array(z.string()),
        source: McpServerSourceSchema.optional(),
    }),
]);
// #6891: a pending permission prompt expired (session hard-cap / SDK timeout)
// and can no longer be answered — the client clears the stale prompt bubble and
// dismisses the matching notification banner. Emitted by the event-normalizer
// `permission_expired` mapping (event-normalizer.js) from the session layer's
// `permission_expired` event (cli-session / sdk-session fire it for every
// outstanding permission when a turn is force-cleared).
//   - `requestId` — the expired permission's id (always present).
//   - `sessionId` — the owning chroxy session; the normalizer stamps it from
//     `ctx.sessionId`, which is absent in single-session mode, so OPTIONAL
//     (mirrors ServerPermissionRequestSchema.sessionId).
//   - `message` — the human-readable expiry reason the client surfaces
//     (e.g. "Permission request expired (session timeout)").
export const ServerPermissionExpiredSchema = z.object({
    type: z.literal('permission_expired'),
    requestId: z.string(),
    sessionId: z.string().optional(),
    message: z.string(),
});
// #6891: a permission prompt was RESOLVED (via any path — user response, abort,
// timeout, auto-mode, clearAll); the client dismisses the prompt on every
// connected client and marks the bubble answered. Emitted by the
// event-normalizer `permission_resolved` mapping (event-normalizer.js) for the
// `requestId` (permission-prompt) variant, and, since #8470, for ONE
// AskUserQuestion case: a question a newer one superseded (`toolUseId` set,
// `reason: 'superseded'`), because nobody answered it and no round-trip is coming
// to dismiss its card. Every other question resolution (answered / timeout /
// aborted / cleared) still emits NO wire message (routing-map cleanup only).
//   - `requestId` — the resolved permission's id; present on the permission-prompt
//     variant, absent on the question variant.
//   - `toolUseId` (#8470) — the resolved QUESTION's id (the `ask-...` id on its
//     `user_question` frame); present only on the question variant. Exactly one of
//     `requestId` / `toolUseId` is set, and a client keys the card off whichever
//     it finds.
//   - `decision` — the resolution outcome, a free-form string that varies by
//     path/provider ('allow' / 'deny' / the user's raw choice); a PLAIN string,
//     NOT a closed enum, so a new decision value can't fail the parse. Always
//     present in the requestId variant.
//   - `scope` (#8517) — `session` when the answer was "Allow for Session": the
//     `decision` stays `allow` (so nothing keyed on it changes) and this says which
//     allow the user chose. Absent on any other resolution.
//   - `sessionId` — the owning chroxy session (stamped from `ctx.sessionId`;
//     absent in single-session mode → OPTIONAL).
//   - `reason` (#8374) — WHY it was resolved, when the server knows: `'user'`
//     (someone answered), `'timeout'`, `'stopped'` (the user pressed Stop), `'aborted'` (the
//     turn's controller was aborted for any other reason),
//     `'cleared'`, `'auto_mode'`, ... A PLAIN string, like `decision`, so a new
//     reason can't fail the parse; OPTIONAL because the hook-route and
//     other-client broadcasts carry none. Clients read exactly one value:
//     `'stopped'` marks the prompt Stopped rather than Denied, because Stop
//     resolves the prompt as `decision: 'deny'` and nothing else tells the two
//     apart.
// #9119 (S4 of #9112): WHO or WHAT resolved the prompt, as a class. Never a token, a client id
// or a device name. `label` is the operator-authored label of an agent principal and is present
// only for `kind: 'agent'`, which no daemon produces yet (principals cannot answer before S15).
// `rule` is part of the vocabulary but rules resolve before a prompt exists, so no frame carries
// it today. `kind` is a PLAIN string (like `decision` and `reason`), not the closed enum, so a
// kind a newer daemon adds cannot fail the whole frame; the values the daemon sends today are
// PERMISSION_RESOLVED_BY_KIND_VALUES and a consumer treats any other as "unknown".
export const PERMISSION_RESOLVED_BY_KIND_VALUES = ['user', 'agent', 'rule', 'timeout', 'auto_mode', 'abort', 'cleared'];
export const PermissionResolvedBySchema = z.object({
    kind: z.string().min(1).max(32),
    label: z.string().max(64).optional(),
});
export const ServerPermissionResolvedSchema = z.object({
    type: z.literal('permission_resolved'),
    requestId: z.string().optional(),
    toolUseId: z.string().optional(),
    decision: z.string(),
    reason: z.string().optional(),
    // #8517: `session` when the answer was "Allow for Session" (the `decision` is then
    // `allow`). Absent otherwise, and from a daemon older than this field; a client
    // then reads the decision alone. A label: it changes nothing the server did.
    scope: PermissionScopeSchema.optional(),
    // #9119: absent from a daemon older than this field, and from a producer that has not been
    // taught to say; a client reads the decision and `reason` as before.
    resolvedBy: PermissionResolvedBySchema.optional(),
    sessionId: z.string().optional(),
    // #9582: on the ANSWERED question variant only, what was answered, so a client
    // that did not answer shows the same answer the answering one does. `answer` is
    // the flat summary (the typed text for an "Other" answer); `answers` is the
    // multi-question map, when the answer carried one. Same caps as the inbound
    // `user_question_response`.
    answer: z.string().max(100_000).optional(),
    answers: z.record(z.string(), UserQuestionAnswerValueSchema).refine((obj) => Object.keys(obj).length <= 100, { message: 'Too many answers (max 100)' }).optional(),
}).superRefine((m, ctx) => {
    // Exactly one non-empty id: a permission prompt names a `requestId`, a
    // superseded question a `toolUseId`, and a frame naming both (or an empty one)
    // is neither.
    const ids = [m.requestId, m.toolUseId].filter((id) => id !== undefined);
    if (ids.length !== 1 || ids[0] === '') {
        ctx.addIssue({ code: 'custom', message: 'permission_resolved needs exactly one non-empty id: a requestId (permission prompt) or a toolUseId (question)' });
        return;
    }
    // The question variant exists for TWO cases: a question a newer one superseded
    // (#8470), and a question someone answered (#9582), broadcast so every OTHER
    // client watching the session marks its card answered too. Any other shape keyed
    // by a toolUseId is not something the server sends.
    const superseded = m.decision === 'deny' && m.reason === 'superseded';
    const answered = m.decision === 'answered' && m.reason === 'answered';
    if (m.toolUseId !== undefined && !superseded && !answered) {
        ctx.addIssue({ code: 'custom', message: "the toolUseId variant of permission_resolved is a superseded question (decision 'deny', reason 'superseded') or an answered one (decision 'answered', reason 'answered')" });
    }
    // The answer rides only on the answered question variant.
    if ((m.answer !== undefined || m.answers !== undefined) && !(m.toolUseId !== undefined && answered)) {
        ctx.addIssue({ code: 'custom', message: 'answer / answers ride only on the answered question variant of permission_resolved' });
    }
});
/**
 * #8348: how a permission prompt ENDED, as a durable history entry.
 *
 * `permission_request`, `permission_resolved` and `permission_expired` are live
 * frames the server never records, so a full-rebuild replay (session switch,
 * reload) cannot show a prompt that already expired or was answered. The server
 * records one `permission_outcome` per prompt instead, and the replay delivers
 * it. It is NEVER broadcast live: a client that watched the prompt already holds
 * its card, and a replayed outcome collapses onto that card by `requestId`.
 *
 *   - `requestId` -- the prompt's id; the key a client collapses a held card on.
 *   - `tool` / `description` -- what the client was shown when the prompt was
 *     raised (the description was redacted and capped then; the server clips it
 *     again, to 100 / 500 characters).
 *   - `input` -- #8503: the tool input the client was shown, the SAME sanitized,
 *     capped value the live `permission_request` carried (keys that hold secrets
 *     masked, secret-shaped values redacted, at most ~10 KB; a larger input is the
 *     `{ _truncated, summary }` wrapper). Never the raw input. Absent on an entry
 *     journaled before this field existed, and the record then has no input to show.
 *   - `outcome` -- `allowed`, `denied`, `stopped` (the user pressed Stop while it
 *     was open, #8374), or `expired` (no decision was made: it timed out, the
 *     turn ended, or the session cleared it).
 *   - `decision` -- #8503: on an `allowed` outcome, which allow the user chose:
 *     `allow` (this once), `allowSession` or `allowAlways` (a persistent rule). It is
 *     what keeps a record of the last from folding into a group of one-time allows
 *     after a rebuild. Absent on a `denied` / `expired` / `stopped` outcome and on an
 *     entry journaled before this field; a client then treats the allow as `allow`.
 *   - `timestamp` -- when the server recorded it (ms since the epoch).
 *   - `sessionId` / `historySeq` -- stamped by the replay, like every entry.
 */
export const PermissionOutcomeSchema = z.enum(['allowed', 'denied', 'expired', 'stopped']);
export const ServerPermissionOutcomeSchema = z.object({
    type: z.literal('permission_outcome'),
    requestId: z.string(),
    tool: z.string(),
    description: z.string(),
    outcome: PermissionOutcomeSchema,
    input: z.record(z.string(), z.unknown()).optional(),
    decision: z.enum(['allow', 'allowSession', 'allowAlways']).optional(),
    // #8357: the tool-use id the prompt carried (see ServerPermissionRequestSchema),
    // kept so a replayed AskUserQuestion record still pairs with its question.
    toolUseId: z.string().optional(),
    timestamp: z.number().optional(),
    sessionId: z.string().optional(),
    historySeq: z.number().optional(),
});
/**
 * #6543 (IDE P3, feature B) — reply to a `get_permission_input`. The
 * `permission_request` broadcast truncates `input` at ~10K (secret-safe), so a
 * client building a per-hunk pre-write diff PULLS the full (still
 * secret-redacted) tool input by requestId. `found` is false when the request
 * is unknown, already resolved, or belongs to another session (with `error`);
 * `input`/`tool` are present only when `found`. Session-bound: the server only
 * returns input for a permission the requesting client's session owns.
 */
export const ServerPermissionInputSchema = z.discriminatedUnion('found', [
    // found:true carries the redacted input (a string-keyed object) + tool name,
    // and NEVER an `error`.
    z.object({
        type: z.literal('permission_input'),
        requestId: z.string(),
        found: z.literal(true),
        /** The tool name (e.g. 'Write' / 'Edit'). */
        tool: z.string().optional(),
        /** The full secret-redacted tool input. */
        input: z.record(z.string(), z.unknown()),
    }),
    // found:false carries an `error` and NEVER `input`/`tool` — a security message,
    // so the "unavailable" shape can't accidentally ship any tool input.
    z.object({
        type: z.literal('permission_input'),
        requestId: z.string(),
        found: z.literal(false),
        error: z.object({ code: z.string(), message: z.string() }),
    }),
]);
/**
 * #6772 — one entry in the server's permission audit trail (permission-audit.js
 * ring buffer). Heterogeneous shapes share a `type` discriminator; the per-type
 * fields are all optional so a single object covers every kind. Known kinds:
 *   - `mode_change`      — previousMode / newMode
 *   - `whitelist_change` — rules (the new session-rule set)
 *   - `decision`         — requestId / decision (allow|deny|allowAlways) / reason
 *     (`reason:'persisted_rule'` — #6830 — is a decision entry with NO human
 *     responder: a durable project rule auto-approved the tool with no prompt
 *     ever shown; `clientId` is null and there is no requestId. These are
 *     COALESCED server-side per (sessionId, tool, projectKey) — `count` is
 *     the number of coalesced approvals, `firstAt` the first one's time,
 *     `timestamp` the latest — so a rule matching at machine speed can never
 *     flood the audit ring; see permission-audit.js logPersistedRuleApproval)
 * The entry `type` is a PLAIN `z.string()` (PR #6836 review), for two reasons:
 *   1. Forward compatibility — a closed enum would fail the WHOLE payload parse
 *      the moment the server adds a new audit kind; clients render unknown kinds
 *      generically instead. (NOT `z.enum(...).catch(...)` — the repo's #6436 rule:
 *      `.catch` on a strict-reject field swallows ALL field errors.)
 *   2. It is not `z.literal`, so the protocol type-coverage lint — which greps
 *      `type: z.literal('…')` for server→client MESSAGE types — does not mistake
 *      an audit-entry kind for a wire message type.
 * `.passthrough()` tolerates future audit fields without a schema bump; consumers
 * read defensively.
 */
export const ServerPermissionAuditEntrySchema = z
    .object({
    type: z.string(),
    clientId: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    timestamp: z.number(),
    // mode_change
    previousMode: z.string().optional(),
    newMode: z.string().optional(),
    // whitelist_change
    rules: z.array(z.object({ tool: z.string(), decision: z.string() }).passthrough()).optional(),
    // decision
    requestId: z.string().optional(),
    decision: z.string().optional(),
    reason: z.string().optional(),
    // #6830 — decision enrichment: the tool the decision applied to, and (for
    // an `allowAlways` that actually persisted, or a `persisted_rule`
    // auto-approve) the durable-rule marker + the project cwd it's scoped to.
    // Nullable (not just optional): existing callers explicitly pass `null`
    // for "known absent" rather than omitting the key (permission-audit.js
    // `logDecision` defaults).
    tool: z.string().nullable().optional(),
    persist: z.string().nullable().optional(),
    projectKey: z.string().nullable().optional(),
    // #6830 — coalesced persisted-rule entries only: number of approvals
    // folded into this entry, and the first approval's timestamp.
    count: z.number().optional(),
    firstAt: z.number().optional(),
})
    .passthrough();
/**
 * #6772 — reply to a `query_permission_audit` pull: the recent permission audit
 * entries (mode changes, session-rule changes, allow/deny decisions) matching
 * the query's optional sessionId / auditType / since / limit filters. First
 * client caller is the dashboard's per-session "Permission history" view;
 * dashboard-only for v1 (the mobile app's PermissionHistory screen derives its
 * summary from the live chat transcript, not this wire query).
 */
export const ServerPermissionAuditResultSchema = z.object({
    type: z.literal('permission_audit_result'),
    entries: z.array(ServerPermissionAuditEntrySchema),
});
export const ServerDevPreviewStatusSchema = z.object({
    type: z.literal('dev_preview_status'),
    sessionId: z.string(),
    requestId: z.string().min(1),
    port: z.number().int().min(1024).max(65535).optional(),
    state: z.enum(['checking', 'awaiting_consent', 'opening', 'active', 'denied', 'cancelled', 'failed', 'closing', 'closed', 'stop_failed']),
    reason: z.string().optional(),
});
/**
 * Single validated builder for the `permission_request` wire message (#6031).
 *
 * `permission_request` is the most security-relevant message on the wire — a
 * dropped/misnamed binding field (e.g. `sessionId`) routes a prompt to the
 * wrong session or strands it on the legacy resolver. It used to be hand-built
 * as a raw object literal at 4+ emit sites (ws-permissions.js HTTP-fallback +
 * two resend paths, event-normalizer.js), each free to drift its field set.
 *
 * This factory is the one place those sites construct the message, and it
 * `safeParse`-validates against `ServerPermissionRequestSchema` so field drift
 * (a missing required field, a wrong type) is caught instead of silently
 * shipping a malformed prompt.
 *
 * Field hygiene:
 *  - `type` is always set here — callers never pass it.
 *  - Optional fields (`description`, `remainingMs`, `sessionId`) are omitted
 *    entirely (absent, not `null`/`undefined`) when not provided, matching the
 *    existing wire shape (clients fall back to the active session when
 *    `sessionId` is absent).
 *  - `input` is passed through as-is. Callers are responsible for redaction
 *    (#6038: `description: redactValue(...)`, `input: sanitizeToolInput(...)`)
 *    BEFORE handing values to this builder — it is a shape guard, not a
 *    redaction layer, and must not re-process already-redacted values.
 *  - `floored` (#7968) is the ODD ONE OUT among the fields above: it is always
 *    SET on the built message (never conditionally omitted), because every
 *    permission_request must state the floor's verdict. Like `input`, it is
 *    REQUIRED in this TS signature even though the schema field is optional
 *    (`z.boolean().optional()`, so an OLDER server's message with no `floored`
 *    key at all still parses). The TS requirement only binds a TypeScript
 *    caller, and every current caller is plain JS (packages/server has no
 *    checkJs) — so the RUNTIME is what enforces it: a missing/null `floored`
 *    is built as `true` (fail-closed: the floor's rule is that every ambiguous
 *    case resolves toward floored), and a non-boolean one fails the schema.
 *
 * Validation failures throw a descriptive `Error` (with the Zod issues) rather
 * than returning a partial object, so a drift bug surfaces loudly at the emit
 * site in dev/test/CI instead of corrupting the client prompt.
 */
export function buildPermissionRequestMessage(fields) {
    const msg = {
        type: 'permission_request',
        requestId: fields.requestId,
        tool: fields.tool,
        input: fields.input,
        // #7968: FAIL-CLOSED default. Every caller is plain JS, so the TS
        // `floored: boolean` above binds none of them at runtime; a caller that
        // states no verdict (undefined/null) gets `true`, never an absent key and
        // never `false`. A wrong-typed value still reaches the schema and throws.
        floored: fields.floored ?? true,
    };
    // Omit optional fields when absent so the wire shape stays identical to the
    // hand-built literals (clients fall back to the active session when
    // `sessionId` is absent, not null).
    if (fields.description !== undefined)
        msg.description = fields.description;
    if (fields.remainingMs !== undefined)
        msg.remainingMs = fields.remainingMs;
    if (fields.sessionId !== undefined)
        msg.sessionId = fields.sessionId;
    if (fields.toolUseId !== undefined)
        msg.toolUseId = fields.toolUseId;
    // An absent policy verdict stays unknown. Only its source may state false.
    if (fields.explicitConsent !== undefined)
        msg.explicitConsent = fields.explicitConsent;
    if (fields.nonDelegable !== undefined)
        msg.nonDelegable = fields.nonDelegable;
    const result = ServerPermissionRequestSchema.safeParse(msg);
    if (!result.success) {
        throw new Error(`buildPermissionRequestMessage: invalid permission_request (${result.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ')})`);
    }
    return result.data;
}
export const ServerUserQuestionSchema = z.object({
    type: z.literal('user_question'),
    toolUseId: z.string(),
    questions: z.array(z.any()),
    // When the server recorded the question. REPLAYED frames only; live omits it.
    timestamp: z.number().optional(),
    // #7454: present on REPLAYED frames only (both replay paths map the server's
    // internal `_seq` onto the wire); absent on every live broadcast. The #7420
    // live-vs-replayed discriminator keys on this field's PRESENCE — a
    // strip-on-parse schema without it would silently disarm that guard.
    historySeq: z.number().optional(),
    // #8336: the question was cut off by a daemon restart -- its tool was in
    // flight at shutdown and nobody answered it. Set only on a REPLAYED entry
    // (the restore-time sweep in session-message-history.js stamps it); absent
    // on live frames and on every question that was answered or is still
    // pending. Clients render it as interrupted rather than "(resolved)".
    interrupted: z.boolean().optional(),
    // #8470: a newer question REPLACED this one while it was open, so it was never
    // answered. Set only on a REPLAYED entry (the server flags the question in its
    // history when it supersedes it); absent on live frames. Clients render it as
    // "replaced by a newer question" rather than "(resolved)".
    superseded: z.boolean().optional(),
    // #9072: a permission_request for this same tool call is on its way (the server
    // knows the permission mode and that the question's shape is one the hook
    // prompts for). A client holds the card back until that permission is decided,
    // so a question can no longer be answered in the window before the permission
    // arrives. Set on LIVE frames only, and only when true; absent otherwise
    // (Auto / bypass / plan, or a form the hook denies before any prompt). Older
    // clients ignore it.
    awaitingPermission: z.boolean().optional(),
});
export const ServerAgentBusySchema = z.object({
    type: z.literal('agent_busy'),
});
export const ServerAgentIdleSchema = z.object({
    type: z.literal('agent_idle'),
});
export const ServerAgentSpawnedSchema = z.object({
    type: z.literal('agent_spawned'),
    toolUseId: z.string(),
    description: z.string().optional(),
    startedAt: z.number().optional(),
});
export const ServerAgentCompletedSchema = z.object({
    type: z.literal('agent_completed'),
    toolUseId: z.string(),
});
/**
 * #5016 — Task subagent intermediate progress event.
 *
 * Carries a re-emit of a Task subagent's intermediate wire event
 * (`tool_start` / `tool_result` / `tool_input_delta` / `stream_delta`)
 * tagged with the parent Task tool_use id so the dashboard can render
 * the child's progress as nested sub-bubbles inside the parent's Task
 * tool_call bubble.
 *
 * `parentToolUseId` — the id of the parent's `Task` tool_use block
 *   (same id used for `agent_spawned` / `agent_completed`). Consumers
 *   key the nested sub-bubble container off this id.
 * `eventType` — the child's original event name (e.g. `'tool_start'`).
 *   Consumers switch on this to render the wire event in the same
 *   shape they would for a top-level event.
 * `payload` — the verbatim child event payload. Fields are best-effort;
 *   renderers MUST treat absence as a no-op.
 *
 * Nested Task: when a Task subagent itself dispatches a Task, the
 * grand-child's events are forwarded up the chain re-tagged with the
 * IMMEDIATE parent's `toolUseId`. The dashboard sees a flat stream
 * — nested-nested rendering is intentionally not in v2.
 */
export const ServerAgentEventSchema = z.object({
    type: z.literal('agent_event'),
    parentToolUseId: z.string(),
    eventType: z.string(),
    payload: z.record(z.string(), z.unknown()),
});
/**
 * #4307 — one entry per backgrounded `Bash` shell the session is still
 * waiting on. Pushed when the agent dispatches a `Bash` tool call with
 * `run_in_background: true` (the matching tool_result carries the
 * canonical `Command running in background with ID: <id>` text); cleared
 * when the agent calls `BashOutput` (acknowledged) or the session is
 * destroyed.
 *
 * `shellId` is the short alphanumeric token Claude prints (e.g.
 * `brk57kt6pm`). `command` is the original Bash command text the agent
 * dispatched, stashed at tool_use time so the dashboard can render
 * "waiting on `<command>`" without a separate roundtrip. `startedAt` is
 * the server-side wall-clock at the moment the tool_result was parsed —
 * lets the dashboard surface elapsed wait time without trusting the
 * client clock.
 */
export const ServerPendingBackgroundShellSchema = z.object({
    shellId: z.string(),
    command: z.string(),
    startedAt: z.number().int().nonnegative(),
});
/**
 * #4307 — transient event: the pending-background-shells snapshot for a
 * session changed. Emitted both on push (a new `run_in_background` shell
 * was registered) and on clear (`BashOutput` acknowledged or the session
 * was destroyed). The full snapshot is on the wire (not a delta) so a
 * late-joining client sees canonical state.
 *
 * Why a full snapshot instead of an event per delta: pending work is a
 * tiny set (typically 0 or 1 entries) and the event fires rarely, so
 * the wire cost is negligible. A delta protocol would force every
 * client to also reconcile against `pendingBackgroundShells` on the
 * `session_list` snapshot — the full-snapshot shape avoids that.
 *
 * Late joiners: `session_list` carries the same `pendingBackgroundShells`
 * field on each entry, so a client that connects between
 * `background_work_changed` events catches up via the next snapshot.
 */
export const ServerBackgroundWorkChangedSchema = z.object({
    type: z.literal('background_work_changed'),
    sessionId: z.string(),
    pending: z.array(ServerPendingBackgroundShellSchema),
    // #8302: why the session is busy right now, and the tracker's shell count
    // (advisory-quiesced shells included — `pending` hides those). Same meaning
    // and invariants as the `session_list` entry fields of the same name.
    // Optional: pre-#8302 servers omit them, and the daemon omits them (rather
    // than sending `null`) when it cannot resolve the session — `null` is "idle".
    busyReason: z.enum(['turn', 'background-shells']).nullable().optional(),
    backgroundShellCount: z.number().int().nonnegative().optional(),
});
// #6277 — host-local user-shell approval. Sent to the REQUESTING client when a
// user-shell spawn is HELD pending the host operator's out-of-band approval
// (loopback `chroxy shell approve <id>`). Informational: the client shows a
// "waiting for host approval" banner; on approval the normal `session_switched`
// confirms the create, on deny/expiry a `session_error` arrives. Dashboard-only
// for v1 — mobile parity is deferred. `approvalId` is the one-time id the host
// operator reads from the daemon log to approve.
export const ServerShellPendingApprovalSchema = z.object({
    type: z.literal('shell_pending_approval'),
    approvalId: z.string(),
    hint: z.string().optional(),
    // #7977: echo of the held `create_session`'s correlation id, when it sent one.
    requestId: CreateSessionRequestIdSchema.optional(),
});
// #6323 (batch 1 of #6314): the live PTY mirror channel (#5835). `terminal_output`
// is raw coalesced ANSI bytes (transient — no history/replay); `terminal_size` is
// the authoritative grid the server broadcasts so observers letterbox to it.
export const ServerTerminalOutputSchema = z.object({
    type: z.literal('terminal_output'),
    sessionId: z.string(),
    data: z.string(),
});
export const ServerTerminalSizeSchema = z.object({
    type: z.literal('terminal_size'),
    sessionId: z.string(),
    cols: z.number().int(),
    rows: z.number().int(),
});
