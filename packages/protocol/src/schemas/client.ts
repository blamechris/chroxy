/**
 * Client → Server message Zod schemas.
 *
 * Moved from packages/server/src/ws-schemas.js to enable shared validation
 * across server, app, and dashboard.
 *
 * **ms-typed fields (#3775):** if you add a field whose value is a duration
 * in milliseconds (timeout, TTL, ETA, interval), follow the convention
 * documented next to `MAX_SANE_DURATION_MS` in `./server` — import that
 * constant (or promote to a shared `../constants.ts` module if more than one
 * client schema needs it) and declare the field with
 * `z.number().finite().max(MAX_SANE_DURATION_MS)` plus `.nonnegative()` /
 * `.positive()` (and `.int()` when the field is a whole number of ms — most
 * are). This keeps server and client schemas on a single sanity ceiling.
 */
import { z } from 'zod'
import { CODEX_SANDBOX_MODES } from '../codex.ts'
import { AGENT_DETAIL_LIMITS, AGENT_SOURCES } from '../agent-detail.ts'
import { SESSION_NAME_MAX_LENGTH, FOLDER_PATH_MAX_LENGTH } from '../input-limits.ts'
import { isWellFormedThinkingLevel, THINKING_LEVEL_MAX_LENGTH } from '../thinking-levels.ts'

// -- Attachment schema (reusable) --
const BinaryAttachmentSchema = z.object({
  type: z.enum(['image', 'document']),
  mediaType: z.string().max(256),
  data: z.string().max(10_000_000),
  name: z.string().max(256),
})

const FileRefAttachmentSchema = z.object({
  type: z.literal('file_ref'),
  path: z.string().max(4096),
  name: z.string().max(256).optional(),
})

const AttachmentSchema = z.union([BinaryAttachmentSchema, FileRefAttachmentSchema])

// #7822 — deliberately selected context, carried as source data rather than a
// client-specific prompt encoding. Version 1 can describe future document and
// reference delivery without implying the active provider supports them; the
// server capability gate currently accepts text/image + one_turn only.
const ContextProvenanceSchema = z.object({
  source: z.enum(['device', 'project', 'clipboard', 'file', 'ocr', 'other']),
  label: z.string().max(256).optional(),
  path: z.string().max(4096).optional(),
  capturedAt: z.number().int().nonnegative().finite().optional(),
}).passthrough()

const ContextItemBaseSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  provenance: ContextProvenanceSchema,
  mediaType: z.string().min(1).max(256),
  sizeBytes: z.number().int().nonnegative().max(5 * 1024 * 1024),
  lifetime: z.enum(['one_turn', 'task', 'durable']),
})

export const ContextItemSchema = z.discriminatedUnion('kind', [
  ContextItemBaseSchema.extend({
    kind: z.literal('text'),
    content: z.object({ type: z.literal('text'), text: z.string().max(100_000) }),
  }),
  ContextItemBaseSchema.extend({
    kind: z.literal('image'),
    content: z.object({ type: z.literal('base64'), data: z.string().max(10_000_000) }),
  }),
  ContextItemBaseSchema.extend({
    kind: z.enum(['document', 'reference']),
    content: z.object({ type: z.literal('reference'), uri: z.string().min(1).max(4096) }),
  }),
])

export const InputContextEnvelopeSchema = z.object({
  version: z.literal(1),
  items: z.array(ContextItemSchema).min(1).max(5),
}).superRefine((value, ctx) => {
  const ids = new Set<string>()
  for (const item of value.items) {
    if (ids.has(item.id)) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: `duplicate context item id: ${item.id}` })
    }
    ids.add(item.id)
  }
})

// #6453 — canonical WIRE attachment types, single-sourced from the schemas above
// (was a loose `WireAttachment` in the dashboard + an inline type in the app).
// Client-local picker types (device uri / id / size) stay client-side; this is
// only the wire shape that crosses the socket.
export type BinaryAttachment = z.infer<typeof BinaryAttachmentSchema>
export type FileRefAttachment = z.infer<typeof FileRefAttachmentSchema>
export type Attachment = z.infer<typeof AttachmentSchema>
export type ContextItem = z.infer<typeof ContextItemSchema>
export type InputContextEnvelope = z.infer<typeof InputContextEnvelopeSchema>

// -- Device info (optional in auth) --
const DeviceInfoSchema = z.object({
  deviceId: z.string().max(256).optional(),
  deviceName: z.string().max(256).optional(),
  deviceType: z.enum(['phone', 'tablet', 'desktop', 'unknown']).optional(),
  platform: z.string().max(256).optional(),
}).passthrough()

// -- Individual message schemas --

export const AuthSchema = z.object({
  type: z.literal('auth'),
  token: z.string().max(512),
  protocolVersion: z.number().int().min(0).optional(),
  deviceInfo: DeviceInfoSchema.optional(),
  // Bounded to stop an adversarial auth/pair from sending a giant capabilities
  // array (the server does `new Set(authData.capabilities)` with no count guard,
  // so a huge array is a CPU/memory DoS at Set construction). Feature-flag list —
  // 64 entries × 256 chars is far above any real client.
  capabilities: z.array(z.string().max(256)).max(64).optional().catch([]).default([]),
  // #5555 (eager key exchange) — optional ephemeral X25519 public key + salt
  // sent WITH the auth message so the server can derive the shared key and
  // return its public key in auth_ok, collapsing the discrete `key_exchange`
  // round trip. Field shapes mirror KeyExchangeSchema's `publicKey` / `salt`
  // (same base64 size cap, same per-connection salt semantics) — the eager
  // path is cryptographically identical to the discrete one, only the
  // transport timing differs. Both fields are optional and only honoured
  // together: old clients omit them and the server falls back to the discrete
  // `key_exchange`; a new client talking to an old server gets no
  // `serverPublicKey` in auth_ok and falls back the same way. No flag day.
  eagerPublicKey: z.string().max(512).optional(),
  eagerSalt: z.string().max(512).optional(),
  // #5555.3 (lastSeq delta replay) — optional per-session history cursor map
  // ({ [sessionId]: lastSeq }). On reconnect the client sends the highest
  // `historySeq` it has applied for each session it has cached, so the server
  // replays ONLY entries newer than that cursor instead of the full ring
  // buffer. Old clients omit the field and get the full replay unchanged; a
  // new client talking to an old server gets a full replay too (the server
  // ignores the field). The server falls back to a full replay (flagged with
  // `fullHistory: true` on `history_replay_start`) whenever it cannot honour a
  // cursor — history trimmed past it, unknown session, or a server restart
  // reset the seqs. `seq` is a non-negative finite int; an INVALID value
  // rejects the auth (#5555.3 — this contract predates the size cap and must
  // hold). The `.refine` also rejects an absurdly large map (>256 keys): a
  // legit client sends at most MAX_CLIENT_HISTORY_CURSORS (64), and the server
  // independently caps the honoured keys, so a fat map can't bloat the replay
  // path. No `.catch` here — unlike `capabilities` (graceful by design), this
  // field rejects malformed input rather than silently degrading it.
  historyCursors: z.record(z.string().max(256), z.number().int().nonnegative()).refine((m) => Object.keys(m).length <= 256, { message: 'too many history cursors (max 256)' }).optional(),
}).passthrough()

export const PairSchema = z.object({
  type: z.literal('pair'),
  pairingId: z.string().min(1).max(256),
  protocolVersion: z.number().int().min(0).optional(),
  deviceInfo: DeviceInfoSchema.optional(),
  // Bounded to stop an adversarial auth/pair from sending a giant capabilities
  // array (the server does `new Set(authData.capabilities)` with no count guard,
  // so a huge array is a CPU/memory DoS at Set construction). Feature-flag list —
  // 64 entries × 256 chars is far above any real client.
  capabilities: z.array(z.string().max(256)).max(64).optional().catch([]).default([]),
}).passthrough()

// -- Pairing-approval primitive (#5510, epic #5509) --
//
// A camera-less device requests pairing without a QR/URL; the user approves it
// from a trusted surface (host dashboard/tray). `pair_request` is UNAUTHENTICATED
// — same exposure class as `pair` (handled pre-auth in ws-server.js, rate-limited
// + TTL'd + queue-capped server-side), so it is NOT part of ClientMessageSchema.
//
// `deviceName` is attacker-controlled — hard length cap (64) here so it cannot be
// used to inflate the pending-queue payload or any surface that renders it. It is
// treated as PLAIN TEXT everywhere (React escapes on render; never interpolated
// into a server log format).
export const PairRequestSchema = z.object({
  type: z.literal('pair_request'),
  // Free-text device label shown to the approver. Capped at 64 chars.
  deviceName: z.string().max(64).optional(),
  // Client-generated correlation id echoed on pair_request_pending / pair_result.
  requestId: z.string().min(1).max(128),
  protocolVersion: z.number().int().min(0).optional(),
}).passthrough()

// `pair_approve` / `pair_deny` — host-level authority ONLY (an unbound client;
// a session-bound pairing token is rejected, like host_status_request). These
// ARE part of ClientMessageSchema (post-auth). The verify code never travels
// from approver→server: the approver only confirms `requestId`, so the requester
// cannot influence the code by construction.
export const PairApproveSchema = z.object({
  type: z.literal('pair_approve'),
  requestId: z.string().min(1).max(128),
}).passthrough()

export const PairDenySchema = z.object({
  type: z.literal('pair_deny'),
  requestId: z.string().min(1).max(128),
}).passthrough()

/**
 * The most characters one `input` message's `data` may carry. The one definition:
 * `InputSchema` below enforces it, and the dashboard's composer checks the expanded
 * message against it before Send (#6975) rather than keeping a second literal.
 */
export const INPUT_DATA_MAX_CHARS = 100_000

export const InputSchema = z.object({
  type: z.literal('input'),
  data: z.string().max(INPUT_DATA_MAX_CHARS).optional(),
  attachments: z.array(AttachmentSchema).optional(),
  isVoice: z.boolean().optional(),
  // Legacy plain-input senders were historically allowed to omit or provide
  // an unusable id (the server generated its history id). Keep that wire
  // compatibility; selected context requires the strict correlated id below.
  clientMessageId: z.unknown().optional(),
  context: InputContextEnvelopeSchema.optional(),
}).passthrough().superRefine((value, ctx) => {
  if (value.context && (
    typeof value.clientMessageId !== 'string'
    || !/^[A-Za-z0-9_-]{1,128}$/.test(value.clientMessageId)
    || ['thinking', 'pending', 'queued'].includes(value.clientMessageId)
  )) {
    ctx.addIssue({
      code: 'custom',
      path: ['clientMessageId'],
      message: 'a well-formed clientMessageId is required when context is present',
    })
  }
})

export const InputStatusQuerySchema = z.object({
  type: z.literal('input_status_query'),
  sessionId: z.string().min(1).max(128),
  requests: z.array(z.object({
    clientMessageId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
    attempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  })).min(1).max(64),
}).passthrough()

export const InterruptSchema = z.object({
  type: z.literal('interrupt'),
}).passthrough()

// #5270 (Control Room Phase 2a): cancel a single in-flight activity node
// (currently a Task subagent) by its activity-tree entry id. `sessionId` is
// optional — the server resolves the target session from it or the caller's
// bound/active session, mirroring `interrupt`. Whole-turn interruption stays on
// the `interrupt` message; this is the per-node control action.
export const CancelActivitySchema = z.object({
  type: z.literal('cancel_activity'),
  activityId: z.string().min(1).max(512),
  sessionId: z.string().max(256).optional(),
  // #5277: opaque client-generated correlation id echoed back on the
  // `cancel_activity_ack` (success) and the `CANCEL_ACTIVITY_FAILED`
  // session_error (failure), so the dashboard can tie a specific cancel click
  // to its outcome without inferring it from the terminal activity_delta.
  requestId: z.string().max(128).optional(),
}).passthrough()

// #5943 (epic #5935): cancel a SINGLE queued send-while-busy follow-up by its
// `clientMessageId`, removing it from the server's per-session outgoing queue
// (`base-session.js` `_outgoingQueue`) before it flushes. The server emits
// `message_dequeued { reason: 'cancelled' }` so every client removes the queued
// bubble. Authority mirrors `interrupt` — acting on your OWN bound/active
// session, not a privilege escalation — so the server resolves the target from
// `sessionId` or the caller's binding. Whole-queue cancellation stays on
// `interrupt`; this is the per-item control action (the queue analogue of
// `cancel_activity`).
export const CancelQueuedSchema = z.object({
  type: z.literal('cancel_queued'),
  // Identifies the queued entry to drop: the client-generated message id the
  // entry was enqueued under (the server's resolved `messageId`, echoed as
  // `clientMessageId` on `message_queued` / `message_dequeued`). Same 128-char
  // cap the server applies to that id.
  clientMessageId: z.string().min(1).max(128),
  sessionId: z.string().max(256).optional(),
}).passthrough()

export const SetModelSchema = z.object({
  type: z.literal('set_model'),
  model: z.string().max(256),
}).passthrough()

export const SetPermissionModeSchema = z.object({
  type: z.literal('set_permission_mode'),
  mode: z.enum(['approve', 'auto', 'plan', 'acceptEdits']),
  confirmed: z.boolean().optional(),
  requestId: z.string().min(1).max(128).optional(),
  requestAck: z.literal(true).optional(),
}).passthrough()

/**
 * #7730 — a BOUNDED string, not an enum.
 *
 * The level a client asks for is per-MODEL (codex advertises
 * `supportedReasoningEfforts` per row; the values differ per model and move
 * with releases), so the wire schema cannot hold the roster — an enum here
 * would reject a level the operator's own binary offers, and would have to be
 * edited every time OpenAI ships one. Membership is decided server-side
 * against the ACTIVE MODEL's row (`settings-handlers.js`), which is the only
 * place that knows which model the session is running.
 *
 * What stays here is the part that is NOT about the roster: the value lands in
 * a JSON-RPC param on a subprocess, so charset and length still matter.
 * `isWellFormedThinkingLevel` is the single implementation of that check —
 * shared with the server gate and both clients — and it refuses an empty
 * string, anything over 32 chars, and every character outside `[A-Za-z0-9_-]`
 * (so `../../etc` and a 200-char string are rejected right here, before any
 * handler sees them).
 */
export const ThinkingLevelValueSchema = z.string().refine(isWellFormedThinkingLevel, {
  message: `thinking level must be 1-${THINKING_LEVEL_MAX_LENGTH} characters of [A-Za-z0-9_-]`,
})

export const SetThinkingLevelSchema = z.object({
  type: z.literal('set_thinking_level'),
  // #7786 — `null` is the wire spelling of "clear the override": drop the
  // session's own level and fall back to the provider/model default. Same
  // convention as `set_prompt_evaluator_skip_pattern`'s `value: null`. It is
  // exactly `null`: an empty string, an absent key and the word "null" are not
  // clears (the first two are malformed, the last is an ordinary well-formed
  // level whose membership the server decides). `default` is NOT the clear
  // spelling — it is Claude's own named level, and a codex roster may not
  // offer it at all.
  level: ThinkingLevelValueSchema.nullable(),
  sessionId: z.string().max(256).optional(),
}).passthrough()

export const PermissionRuleSchema = z.object({
  tool: z.string().min(1).max(256),
  decision: z.enum(['allow', 'deny']),
  // #6803 — OPTIONAL path/glob SCOPE. When present, the rule only matches a
  // tool call whose target path(s) resolve UNDER this scope (a directory prefix
  // like `src/`, or a glob like `src/**/*.ts`). ABSENT → the rule matches every
  // path exactly as before (unscoped, no behaviour change). This lets a user
  // express "allow Write under src/ only" instead of an attractive-but-blunt
  // all-paths `allow Write`. The server (permission-manager._ruleScopeMatches)
  // resolves the scope against the session cwd; a scoped rule for a tool whose
  // input carries no concrete path never matches (falls through to a prompt).
  // #6873 review — reject a whitespace-only scope via `.refine` (NOT `.catch`,
  // the #6436 swallow trap) so the wire contract matches the server's
  // `!rule.path.trim()` guard rather than admitting a useless blank scope.
  path: z.string().min(1).max(1024).refine((s) => s.trim().length > 0, {
    message: 'path scope must not be whitespace-only',
  }).optional(),
})

// -- BYOK credentials (#4052) --

/**
 * Request the current BYOK credentials status. Server replies with a
 * byok_credentials_status server message containing the masked preview.
 */
export const ByokGetCredentialsStatusSchema = z.object({
  type: z.literal('byok_get_credentials_status'),
  requestId: z.string().max(128).optional(),
}).passthrough()

/**
 * Persist a new Anthropic API key to ~/.chroxy/credentials.json (mode 0600).
 * The server validates that the key starts with `sk-ant-`.
 */
export const ByokSetCredentialsSchema = z.object({
  type: z.literal('byok_set_credentials'),
  requestId: z.string().max(128).optional(),
  // No upper bound on key length — Anthropic key format may evolve. The
  // server's z.string() max in the persisted file is unbounded too.
  anthropicApiKey: z.string().min(1),
}).passthrough()

/**
 * Remove the credentials file. No-op if no file is present.
 */
export const ByokClearCredentialsSchema = z.object({
  type: z.literal('byok_clear_credentials'),
  requestId: z.string().max(128).optional(),
}).passthrough()

// -- Provider credentials (#3855) --
//
// Generalizes the single-key BYOK store above to every known provider
// credential env var (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN,
// GEMINI_API_KEY, OPENAI_API_KEY). The server's credential-store.js owns the
// canonical key list; these schemas only constrain the wire shape. All four
// sit behind the existing WS auth-token gate and the raw value is never echoed
// back — the server replies with the masked status only.

/**
 * Request the masked status for every known provider credential. Server replies
 * with a `credentials_status` server message.
 */
export const GetCredentialsStatusSchema = z.object({
  type: z.literal('get_credentials_status'),
  requestId: z.string().max(128).optional(),
}).passthrough()

/**
 * Persist a credential value. `key` must be one of the server's known
 * credential keys (validated server-side against credential-store.js); `value`
 * is the raw secret. No upper length bound — provider key formats evolve.
 */
export const SetCredentialSchema = z.object({
  type: z.literal('set_credential'),
  requestId: z.string().max(128).optional(),
  key: z.string().min(1).max(128),
  value: z.string().min(1),
}).passthrough()

/**
 * Connect OpenRouter from the UI (#9579). `apiKey` is the raw secret: validated
 * against OpenRouter, then stored through the credential store; it is never
 * echoed. PRIMARY-token only (a paired, session-bound or principal client gets
 * PROVIDER_CONNECT_FORBIDDEN). Reply: `provider_connection`, or `error`.
 */
export const ProviderConnectSchema = z.object({
  type: z.literal('provider_connect'),
  requestId: z.string().max(128).optional(),
  provider: z.literal('openrouter'),
  apiKey: z.string().min(1),
}).passthrough()

/** Remove a UI-connected provider and its stored key (#9579). Same gate as `provider_connect`. */
export const ProviderDisconnectSchema = z.object({
  type: z.literal('provider_disconnect'),
  requestId: z.string().max(128).optional(),
  provider: z.literal('openrouter'),
}).passthrough()

/** Ask whether a provider is connected (#9579). Same gate; the reply never carries a key. */
export const ProviderConnectionStatusSchema = z.object({
  type: z.literal('provider_connection_status'),
  requestId: z.string().max(128).optional(),
  provider: z.literal('openrouter'),
}).passthrough()

/**
 * Remove a single stored credential. No-op if not present.
 */
export const DeleteCredentialSchema = z.object({
  type: z.literal('delete_credential'),
  requestId: z.string().max(128).optional(),
  key: z.string().min(1).max(128),
}).passthrough()

/**
 * Lightweight credential ping. Server resolves the value (env > store), makes a
 * minimal provider API call, and replies with `credential_test_result`.
 */
export const TestCredentialSchema = z.object({
  type: z.literal('test_credential'),
  requestId: z.string().max(128).optional(),
  key: z.string().min(1).max(128),
}).passthrough()

export const SetPermissionRulesSchema = z.object({
  type: z.literal('set_permission_rules'),
  rules: z.array(PermissionRuleSchema).max(1000),
  // #6771: optional durable per-project rule set. When present it FULLY REPLACES
  // the persisted "always allow / deny" rules for the target session's project
  // cwd (the client "manage / remove persistent rule" path — send the reduced
  // list to drop one). Absent → session rules only, unchanged behaviour.
  projectRules: z.array(PermissionRuleSchema).max(1000).optional(),
  sessionId: z.string().max(256).optional(),
})

// #6824: per-server MCP enable/disable. Runtime, per-session toggle of an
// ALREADY-CONFIGURED MCP server (not add/remove — that mutates ~/.claude.json
// and is a separate follow-up). `enabled: false` parks the server's fleet
// client (its tools/prompts/resources vanish from the next turn and it stops
// respawning); `enabled: true` restarts it through the same trust gate
// (already-trusted servers reconnect silently). Only BYOK-lane providers run
// an in-daemon MCP fleet, so the server rejects this on other providers with
// an `MCP_SERVER_TOGGLE_UNSUPPORTED` capability error. `requestId` (optional)
// echoes back on rejection so a client can roll back its optimistic toggle.
// `sessionId` is optional; the handler falls back to the client's bound
// active session — and a pairing-bound token may only target its own session.
export const SetMcpServerEnabledSchema = z.object({
  type: z.literal('set_mcp_server_enabled'),
  server: z.string().min(1).max(256),
  enabled: z.boolean(),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

// #6822: submit a pasted OAuth authorization code for a remote MCP server that
// reported `status: 'oauth-required'`. The daemon holds the PKCE verifier +
// state server-side; the user completed consent in a browser on THEIR device
// and pastes back the code (the universal fallback when the daemon's loopback
// callback isn't reachable from a remote/tunneled browser). The daemon redeems
// the code, persists the tokens encrypted at rest, and reconnects the server
// authenticated — then re-emits `mcp_servers` so all clients converge. Only the
// BYOK lane runs an in-daemon MCP fleet, so other providers reject this with an
// `MCP_AUTH_UNSUPPORTED` capability error. `requestId` (optional) echoes back on
// rejection. `sessionId` is optional; the handler falls back to the client's
// bound active session — and a pairing-bound token may only target its own
// session (the same own-session gate as `set_mcp_server_enabled`). The `code`
// is a short-lived one-time authorization code, never logged.
export const SubmitMcpAuthCodeSchema = z.object({
  type: z.literal('submit_mcp_auth_code'),
  server: z.string().min(1).max(256),
  code: z.string().min(1).max(4096),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

// #6974: the two config-MUTATION scopes a client may target. Both live in
// `~/.claude.json` (machine-local user state): 'user' is the root `mcpServers`
// block, 'project' is `projects[<realpath(cwd)>].mcpServers`. The third READ
// source — `<cwd>/.mcp.json` — is deliberately NOT writable: it is normally
// checked into the user's git repo, and mutating it from a chat client would
// dirty their working tree and could land in a commit unnoticed.
export const McpConfigScopeSchema = z.enum(['user', 'project'])

// #6974: add a brand-new MCP server, PERSISTING it to the user's MCP config —
// unlike `set_mcp_server_enabled` (#6824), which only parks/unparks an
// ALREADY-CONFIGURED server at runtime. This is the first client→server message
// that writes `~/.claude.json`, a file owned by Claude Code rather than Chroxy.
//
// SECURITY: a configured MCP server is a command the daemon will SPAWN, so this
// is arbitrary host code execution and carries the STRICT-PRIMARY gate (#7001) —
// not the own-session gate #6824 uses, and not even the weaker "any unbound
// client" host-authority bar, which includes an ordinary paired phone. Anything
// that is not the primary token class is rejected with
// `MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT` before any validation or write
// happens. Adding a server is still not permission to run it: the user's
// spawn-trust decision is taken BEFORE the entry is persisted, so a denied add
// (`MCP_SERVER_ADD_TRUST_DENIED`) writes nothing at all.
//
// `name` is held to a strict lowercase-identifier charset server-side (and must
// not contain `__`, the `mcp__<server>__<tool>` namespace separator). `config`
// accepts either shape the read path already parses — stdio `{command,args,env}`
// or remote `{type,url,headers}` — and only NORMALIZED, known keys are persisted,
// so a client cannot inject arbitrary keys into the user's config. Only the BYOK
// lane runs an in-daemon MCP fleet, so other providers reject this with an
// `MCP_CONFIG_UNSUPPORTED` capability error. On success the session re-emits
// `mcp_servers`, which IS the ack; `requestId` echoes back on rejection.
export const AddMcpServerSchema = z.object({
  type: z.literal('add_mcp_server'),
  name: z.string().min(1).max(64),
  config: z.object({
    command: z.string().min(1).max(4096).optional(),
    args: z.array(z.string().max(4096)).max(128).optional(),
    env: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
    type: z.enum(['stdio', 'http', 'streamable-http', 'sse']).optional(),
    url: z.string().max(4096).optional(),
    headers: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
  }),
  scope: McpConfigScopeSchema.optional(),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

// #6974: permanently remove a configured MCP server from the user's MCP config
// — the counterpart to `add_mcp_server`, and distinct from disabling (#6824),
// which leaves the server configured. Carries the same STRICT-PRIMARY gate: a
// non-primary token is rejected with `MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT`
// before any write. (Removal only reduces capability, but it still mutates a
// host-level file a pairing token has no authority over, and a client that
// could delete servers could silently strip a session's tooling.)
//
// `name` is validated laxly here on purpose — a server the `claude` CLI created
// under a name Chroxy would not mint must still be removable — and the removal
// is scoped: a name absent from the REQUESTED scope reports `MCP_SERVER_NOT_FOUND`
// rather than silently deleting a same-named server from the other scope.
export const RemoveMcpServerSchema = z.object({
  type: z.literal('remove_mcp_server'),
  name: z.string().min(1).max(256),
  scope: McpConfigScopeSchema.optional(),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

// Per-folder trust for project settings. The folder is ALWAYS the one in the
// server's record of `sessionId`: the message carries no path, and any extra
// `cwd`/`path` field is ignored. `trust_folder` carries the `digest` of the
// `folder_trust_state` the owner reviewed; the daemon rescans and refuses
// (`FOLDER_TRUST_CHANGED`) when the folder no longer matches it. Both are PRIMARY-ONLY and refused for a
// session-bound client or an agent principal. The reply is `folder_trust_result`.
export const TrustFolderSchema = z.object({
  type: z.literal('trust_folder'),
  target: z.literal('main').optional(),
  copyDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  sessionId: z.string().min(1).max(256),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  requestId: z.string().max(256).optional(),
})

export const UntrustFolderSchema = z.object({
  type: z.literal('untrust_folder'),
  target: z.literal('main').optional(),
  // Omitted scope denies inheritance for a proved worktree, like copy. Both
  // remove its direct approval and persist the deny atomically; main preserves
  // direct worktree approvals and revokes only the server-derived main folder.
  scope: z.enum(['copy', 'main']).optional(),
  sessionId: z.string().min(1).max(256),
  requestId: z.string().max(256).optional(),
})

// ───────────────────────────────────────────────────────────────────────────
// #6871 (epic #6784) — the dashboard scheduled-tasks panel.
// ───────────────────────────────────────────────────────────────────────────

// Read the standing scheduled-task registry + the engine's gate state. Reply is
// a `scheduled_tasks` snapshot (schemas/server/scheduler.ts) to the REQUESTING
// client only, echoing `requestId` so a refusal can be correlated to the read
// that caused it (without one, a rejected read leaves the panel spinning).
//
// This read IS gated — an earlier version of this comment claimed otherwise and
// was wrong on both halves. The registry spans every repo on the HOST, and its
// prompts need not appear in any session history the requester is able to read,
// so it takes the Control Room surveys' host-level bar: a pairing-BOUND client is
// refused with SCHEDULER_FORBIDDEN_BOUND_CLIENT (handlers/scheduler-handlers.js).
// Mutations are stricter still — strict-primary only.
export const ScheduledTasksRequestSchema = z.object({
  type: z.literal('scheduled_tasks_request'),
  requestId: z.string().max(128).optional(),
})

// The task fields a create/update may set. Bounds are wire sanity caps ONLY —
// the real validation authority is the server's ScheduledTaskStore
// (`ScheduledTaskValidationError` carries the offending field name back to the
// panel), so the shape is deliberately NOT duplicated in strict form here. The
// cadence, however, is discriminated at the wire so a malformed one is rejected
// before it reaches the store.
export const ScheduledTaskInputSchema = z.object({
  name: z.string().max(256).nullable().optional(),
  prompt: z.string().min(1).max(32768).optional(),
  enabled: z.boolean().optional(),
  cadence: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('once'), at: z.number().finite() }),
      z.object({
        kind: z.literal('interval'),
        everyMs: z.number().finite().positive(),
        anchor: z.number().finite().optional(),
      }),
      z.object({ kind: z.literal('cron'), expression: z.string().min(1).max(256) }),
    ])
    .optional(),
  target: z
    .object({
      provider: z.string().max(128).optional(),
      model: z.string().max(256).optional(),
      cwd: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
      permissionMode: z.string().max(64).optional(),
    })
    .optional(),
})

// Mutate the registry. ONE message for all five verbs so the authority gate has
// exactly one entry point — creating a scheduled task is arranging UNATTENDED
// agent execution on this machine, so the whole surface is gated on an UNBOUND
// STRICT-PRIMARY token (`client.isPrimaryToken === true && !client.boundSessionId`,
// see handlers/scheduler-handlers.js): the tier #6998 set for MCP config writes
// ("a configured server is a command this machine will spawn"), plus the unbound
// term that keeps the mutation gate strictly stronger than the registry read's
// host-level bar rather than accidentally weaker than it (#7025).
//
// `create` requires `task` (with prompt + cadence); `update` requires `taskId`
// + `task`; `pause` / `resume` / `delete` require only `taskId`;
// `discard_unreadable` (#7079) requires only `handle`. The handler
// enforces that pairing and reports `SCHEDULED_TASK_ACTION_FAILED` with a
// per-field reason rather than silently ignoring a half-filled request.
//
// `handle` is the opaque token the snapshot's `unreadable[]` carried for a
// load-refused stored entry. It is NOT a task id and the server never trusts it
// as one: it re-derives every handle itself and discards only on an exact match.
// Cap mirrors SCHEDULED_TASK_UNREADABLE_HANDLE_MAX in schemas/server/scheduler.ts
// (pinned by a protocol test). `taskId` stays at 256 — widening it to carry a
// malformed record's id was rejected in favour of the handle.
export const ScheduledTaskActionSchema = z.object({
  type: z.literal('scheduled_task_action'),
  action: z.enum(['create', 'update', 'pause', 'resume', 'delete', 'discard_unreadable']),
  taskId: z.string().max(256).optional(),
  handle: z.string().min(1).max(64).optional(),
  task: ScheduledTaskInputSchema.optional(),
  requestId: z.string().max(128).optional(),
})

// Flip the PERSISTED global enable gate (`features.scheduler` in config.json).
// Unbound-strict-primary gated for the same reason as the mutations above, and MORE so:
// this is the switch that decides whether the daemon runs agent sessions with
// nobody watching at all.
//
// It writes the persisted flag; it does NOT arm or disarm a running daemon — the
// engine is built once at boot, and its destroy() is terminal. The reply
// snapshot therefore reports `scheduler.restartRequired` whenever the gate and
// the live engine disagree, so the panel can never imply a toggle took effect
// when nothing changed about what is actually firing.
export const SetSchedulerEnabledSchema = z.object({
  type: z.literal('set_scheduler_enabled'),
  enabled: z.boolean(),
  requestId: z.string().max(128).optional(),
})

// #3185: per-session promptEvaluator toggle. Strict boolean — the server
// rejects anything else with a `session_error`. `sessionId` is optional;
// the handler falls back to the client's bound active session.
export const SetPromptEvaluatorSchema = z.object({
  type: z.literal('set_prompt_evaluator'),
  value: z.boolean(),
  sessionId: z.string().max(256).optional(),
})

// #3639: per-session promptEvaluatorSkipPattern (regex source string).
// Companion to SetPromptEvaluatorSchema — when the per-session toggle is
// on, this pattern is consulted BEFORE the server-wide
// `config.promptEvaluatorSkipPattern` (#3187) so different sessions can
// pick their own skip heuristics. `null` or empty string clears the
// override; the global default still applies. Wire-level cap at 1024
// chars so a malicious payload can't bloat session-state.json.
export const SetPromptEvaluatorSkipPatternSchema = z.object({
  type: z.literal('set_prompt_evaluator_skip_pattern'),
  value: z.union([z.string().max(1024), z.null()]),
  sessionId: z.string().max(256).optional(),
})

// #3805: per-session opt-in Chroxy context hint. When true, the server
// prepends a short paragraph to the system prompt telling the model it's
// running inside Chroxy so it can adjust output for mobile clients.
// Default OFF — only forwarded when an explicit boolean is sent.
// `sessionId` is optional; the handler falls back to the client's bound
// active session.
export const SetChroxyContextHintSchema = z.object({
  type: z.literal('set_chroxy_context_hint'),
  value: z.boolean(),
  sessionId: z.string().max(256).optional(),
})

// #4660: per-session user-authored preamble prepended to the system prompt
// every turn. Wire cap at 4096 — slightly above the server-side
// SESSION_PREAMBLE_MAX_LENGTH (4000) so a tiny ahead-of-server trim doesn't
// reject submissions; the server is the authoritative coercion site.
// `sessionId` is optional; the handler falls back to the client's bound
// active session. Empty string clears the preamble.
export const SetSessionPreambleSchema = z.object({
  type: z.literal('set_session_preamble'),
  value: z.string().max(4096),
  sessionId: z.string().max(256).optional(),
})

// #3209: runtime activate/deactivate of a manual skill. The skill name
// is the loader-resolved name (the file's basename without extension);
// the server validates it matches a real skill before mutating state.
// `sessionId` is optional — the handler falls back to the client's
// bound active session.
export const SkillActivateSchema = z.object({
  type: z.literal('skill_activate'),
  skillName: z.string().min(1).max(256),
  sessionId: z.string().max(256).optional(),
  // #9826: echoed on a SKILL_TOGGLE_UNSUPPORTED refusal so a client can pair
  // the refusal to the skill it clicked (the error does not name the skill).
  requestId: z.string().max(256).optional(),
})

export const SkillDeactivateSchema = z.object({
  type: z.literal('skill_deactivate'),
  skillName: z.string().min(1).max(256),
  sessionId: z.string().max(256).optional(),
  // #9826: echoed on a SKILL_TOGGLE_UNSUPPORTED refusal so a client can pair
  // the refusal to the skill it clicked (the error does not name the skill).
  requestId: z.string().max(256).optional(),
})

// #3235: re-trust a skill after a content-hash mismatch (skill_changed
// event). Operator confirms "yes, this is the new content I want" — the
// server calls SkillsTrustStore.acceptHash with the loaded body and
// flushes the ledger. `sessionId` is optional (falls back to the client's
// active session); `requestId` lets the dashboard correlate the broadcast
// `skill_trust_accepted` event to a specific user click.
export const SkillTrustAcceptSchema = z.object({
  type: z.literal('skill_trust_accept'),
  skillName: z.string().min(1).max(256),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

// #3297: grant community-skill first-activation trust. `author` is the
// subdirectory name under community/ (e.g. 'alice' for community/alice/).
// `scope` is reserved for future granularity (e.g. 'path' | 'author');
// currently both indexes (byAuthor + byPath) are always written.
export const SkillTrustGrantSchema = z.object({
  type: z.literal('skill_trust_grant'),
  skillName: z.string().min(1).max(256),
  author: z.string().min(1).max(256),
  scope: z.string().max(64).optional(),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(256).optional(),
})

/**
 * #8517: the scope a client says an `allow` was chosen at. Today only `session`
 * ("Allow for Session"). A LABEL, never an authority: it is carried so the daemon's
 * `permission_resolved` broadcast and its permission journal can say which allow the
 * user chose, while the rule itself still comes from `set_permission_rules`. The wire
 * `decision` for such an answer stays `allow`, so nothing that keys on the decision
 * changes. Also the type of `scope` on the server's `permission_resolved`.
 */
export const PermissionScopeSchema = z.enum(['session'])

export const PermissionResponseSchema = z.object({
  type: z.literal('permission_response'),
  requestId: z.string().min(1).max(256),
  decision: z.enum(['allow', 'allowAlways', 'deny']),
  // #8517: `session` when the user chose "Allow for Session" (the decision is then
  // `allow`; the session rule rides a separate `set_permission_rules`). A label
  // only: it grants, widens and skips nothing. The server honours it ONLY beside
  // `allow` and ignores it beside `deny` / `allowAlways`; an unknown value fails the
  // parse like any other bad enum. Older daemons strip the key.
  scope: PermissionScopeSchema.optional(),
  // #6543 (IDE P3 feature B) / #6773: optional per-hunk-review or command edits
  // for an `allow`. A client that reviewed the agent's proposed Write/Edit and
  // dropped some hunks sends WHICH hunks as `droppedHunks` and `keptHunks` (arrays
  // of { oldStart, oldCount, newStart, newCount }, the `@@` header numbers of EVERY
  // hunk it was shown) and never content (#8446): the diff it drew is over the
  // REDACTED tool input, so the server rebuilds the narrowed content from the raw
  // input it holds (edited-input.js), after recomputing the diff itself over the same
  // redacted copy and requiring the two lists to be exactly its hunks. A change the
  // redaction hid (a rotated key) can only be approved or denied whole. A
  // `droppedHunks` key, an empty list included,
  // puts the field in hunk mode and any text sent for it is ignored. A client that
  // tweaked a Bash command before approving sends the edited `command`. The server
  // merges ONLY the whitelisted content field(s) per tool (Write→content,
  // Edit→new_string, Bash→command) and NEVER the path/anchor fields, so an edit can
  // narrow the write (or change what runs) but can't redirect where a write lands;
  // text for a field whose shown copy redaction changed is refused. Ignored on deny,
  // and for tools with no editable content field. A loose object — the server-side
  // whitelist (permission-manager.js) is the enforcement point.
  editedInput: z.record(z.string(), z.unknown()).optional(),
  // #6773: optional free-text DENY REASON. Fed back to the agent as the tool
  // result's denial message (permission-manager.js buildDenyMessage) instead of
  // the fixed 'User denied' string, so the operator can steer the model's next
  // attempt without typing a whole new turn (desktop-app "tell Claude what to do
  // differently" parity). Ignored on allow. Bounded here at the wire ceiling; the
  // server re-caps and redacts it (like every other freeform field) before it
  // reaches the agent / the streamed tool result.
  reason: z.string().max(2000).optional(),
})

// #6543 (IDE P3 feature B): pull the FULL secret-redacted tool input for a
// pending permission, so a client can build a per-hunk pre-write diff. The
// `permission_request` broadcast truncates `input` (~10K, secret-safe); this
// fetches the un-truncated (still redacted) version by requestId. Session-bound:
// the server only returns input for a permission the client's session owns. The
// reply is a single `permission_input` (see server.ts).
export const GetPermissionInputSchema = z.object({
  type: z.literal('get_permission_input'),
  requestId: z.string().min(1).max(256),
})

export const QueryPermissionAuditSchema = z.object({
  type: z.literal('query_permission_audit'),
  sessionId: z.string().max(256).optional(),
  auditType: z.enum(['mode_change', 'decision']).optional(),
  since: z.number().optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
})

export const ListSessionsSchema = z.object({
  type: z.literal('list_sessions'),
  requestId: z.string().min(1).max(128).optional(),
})

export const SwitchSessionSchema = z.object({
  type: z.literal('switch_session'),
  sessionId: z.string().max(256),
})

// -- Sandbox settings schema (mirrors SDK SandboxSettings) --
// Exported for reuse by clients; nested objects use .passthrough() to avoid
// silently stripping fields added by newer SDK versions.
export const SandboxSchema = z.object({
  network: z.object({
    allowedDomains: z.array(z.string().max(256)).max(256).optional(),
  }).passthrough().optional(),
  filesystem: z.object({
    allowedPaths: z.array(z.string().max(FOLDER_PATH_MAX_LENGTH)).max(256).optional(),
    deniedPaths: z.array(z.string().max(FOLDER_PATH_MAX_LENGTH)).max(256).optional(),
  }).passthrough().optional(),
  bash: z.object({
    allowedCommands: z.array(z.string().max(256)).max(256).optional(),
  }).passthrough().optional(),
  autoAllowBashIfSandboxed: z.boolean().optional(),
}).passthrough()

// #7977: the correlation id a client may attach to `create_session`; the server
// echoes it (same constraints, shared so the two directions cannot drift).
export const CreateSessionRequestIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)

export const CreateSessionSchema = z.object({
  type: z.literal('create_session'),
  // #7977: optional client-chosen correlation id. The server echoes it on the
  // create-confirm `session_switched` and on every `session_error` for this
  // create, so a client can tell its own reply from the id-less `session_switched`
  // the daemon also sends when it re-homes a client. Optional both ways: an old
  // client omits it, and an old daemon ignores it.
  requestId: CreateSessionRequestIdSchema.optional(),
  connectionId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
  name: z.string().max(SESSION_NAME_MAX_LENGTH).optional(),
  // Sent by the naming form for a deliberately entered label, never for a copied title.
  nameExplicit: z.boolean().optional(),
  cwd: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  provider: z.string().max(256).optional(),
  model: z.string().max(256).optional(),
  permissionMode: z.enum(['approve', 'acceptEdits', 'auto', 'plan']).optional(),
  worktree: z.boolean().optional(),
  sandbox: SandboxSchema.optional(),
  // #6638: per-session Codex sandbox mode (codex provider only; ignored by
  // others). Overrides the server-wide CHROXY_CODEX_SANDBOX / the default.
  // #6689: single-sourced from CODEX_SANDBOX_MODES so the wire enum, the server,
  // and the client selectors can't drift.
  codexSandbox: z.enum(CODEX_SANDBOX_MODES).optional(),
  isolation: z.enum(['none', 'worktree', 'sandbox', 'container']).optional(),
  environmentId: z.string().max(256).optional(),
  // #4208: opt-in to spawning the claude TUI with
  // `--dangerously-skip-permissions`. Only the `claude-tui` provider honours
  // this — other providers ignore it harmlessly. The dashboard surfaces it
  // as a TUI-only checkbox with explicit warning copy; the server still
  // applies the flag if a non-TUI provider request includes it (no-op).
  skipPermissions: z.boolean().optional(),
  // Mailbox (agent-to-agent) — optional mailbox identity (AGENT_COMM_ID) to
  // register for this session at creation, so the daemon's mailbox
  // live-interrupt route (POST /api/mailbox) can resolve agent -> session
  // WITHOUT a separate POST /api/mailbox/register round-trip. Omitted for
  // sessions that don't participate in the mailbox. Same 200-char bound as the
  // route's field sanitiser; control chars are rejected server-side.
  agentCommId: z.string().max(200).optional(),
})

export const DestroySessionSchema = z.object({
  type: z.literal('destroy_session'),
  sessionId: z.string().max(256),
  requestId: z.string().min(1).max(128).optional(),
  requireCleanWorktree: z.literal(true).optional(),
  // UI close can leave an isolated worktree in place. Keep requireCleanWorktree
  // on the request too, so older servers still guard against losing work.
  keepIsolatedWorktree: z.literal(true).optional(),
  // #5710 — force escape hatch: bypass the #5695 "is running" guard to delete a
  // wedged session whose `isRunning` is stuck true (a crashed provider that never
  // emits turn-end, or a leaked background-shell tracker entry). The client gates
  // this behind an explicit "delete anyway?" confirm. Omitted/false = the normal
  // guarded path.
  force: z.boolean().optional(),
})

export const RenameSessionSchema = z.object({
  type: z.literal('rename_session'),
  sessionId: z.string().max(256),
  name: z.string().max(SESSION_NAME_MAX_LENGTH),
})

export const RegisterPushTokenSchema = z.object({
  type: z.literal('register_push_token'),
  token: z.string().min(1).max(512),
})

// -- Notification preferences (#4541) --
//
// Foundation for user-controllable notification settings (parent #4349).
// Three layers persisted at ~/.chroxy/notification-prefs.json:
//   1. global category toggles (`categories` map, keyed by RATE_LIMITS keys
//      from `push.js`)
//   2. per-device overrides (`devices` keyed by push token)
//   3. quiet-hours window (parsed today, time-of-day enforcement deferred
//      to sub-issue #4544)
//
// The per-category toggle map is intentionally open-ended (z.record) so the
// wire shape doesn't need to be re-bumped each time a new push category
// lands in `push.js` RATE_LIMITS. The server's loader sanitises unknown
// keys at the storage boundary — see notification-prefs.js.

/** Inner shape of a global / per-device category toggle map. */
const NotificationCategoryMapSchema = z.record(z.string().min(1).max(64), z.boolean())

/**
 * Quiet-hours window (#4541 shape, extended in #4544).
 *
 * `null` clears the window; otherwise `start`/`end` are HH:MM and
 * `timezone` is an IANA zone string (e.g. `America/Los_Angeles`).
 *
 * The timezone is REQUIRED at the wire layer because the server-side
 * enforcer (`isInQuietHoursIn` in `notification-prefs.js`) refuses to
 * evaluate a window without one — a half-shape would silently fail-open
 * every notification, which is the worst possible failure mode for a
 * notification system. Clients should always pick a sensible default
 * (e.g. `Intl.DateTimeFormat().resolvedOptions().timeZone`).
 *
 * 64 chars is a generous ceiling for IANA zones — `America/Argentina/ComodRivadavia`
 * is the longest registered name at 33 chars.
 */
const NotificationQuietHoursSchema = z.union([
  z.null(),
  z.object({
    start: z.string().regex(/^\d{2}:\d{2}$/),
    end: z.string().regex(/^\d{2}:\d{2}$/),
    timezone: z.string().min(1).max(64),
  }),
])

/**
 * Per-category bypass list (#4544). Categories named here fire even
 * during quiet hours. Defaults to `permission` + `activity_error` so
 * operator-blocking events don't get muted; the user can extend or
 * shrink the list (empty array = "nothing bypasses, not even errors").
 */
const NotificationBypassListSchema = z.array(z.string().min(1).max(64)).max(64)

/**
 * Per-device override entry (#4544 extended, #4587 added metadata).
 *
 * Per-device fields REPLACE the corresponding global value entirely:
 *   - `quietHours: null` opts the device out of muting even if global is set.
 *   - `bypassCategories: []` opts the device out of all bypasses even if
 *     global lists them.
 * See `notification-prefs.js` for the precedence rationale.
 *
 * #4587: `lastSeenAt` (epoch ms) is stamped by the server every time the
 * entry is patched or its push token re-registers. `platform`
 * (`ios`/`android`/`web`/`desktop`/`unknown` or a future value) is read
 * from the connecting client's `deviceInfo` during auth and persisted with
 * the entry. Both are optional on the wire so a pre-#4587 server snapshot
 * still validates cleanly; the dashboard + mobile per-device lists hide
 * the meta when absent.
 */
const NotificationDeviceEntrySchema = z.object({
  categories: NotificationCategoryMapSchema.optional(),
  quietHours: NotificationQuietHoursSchema.optional(),
  bypassCategories: NotificationBypassListSchema.optional(),
  lastSeenAt: z.number().int().positive().optional(),
  platform: z.string().min(1).max(32).optional(),
}).passthrough()

/**
 * Patch shape accepted by `notification_prefs_set`. Every top-level field
 * is optional — the server shallow-merges, so an inbound patch that only
 * mentions `categories.result` will not wipe `categories.permission`.
 *
 * The device map is bounded at 1000 entries to keep a malicious client
 * from bloating the on-disk file; in practice users have at most a
 * handful of devices.
 *
 * #4564: per-device entries also accept `null` as a sentinel meaning
 * "delete this device entry". The "Clear" buttons in Settings emit
 * `devices: { [token]: null }` to drain orphan entries left behind by
 * push-token refresh, app reinstall, or browser-storage wipe. Server-side
 * `setPrefs` interprets the null sentinel and removes the key from the
 * persisted devices map.
 */
export const NotificationPrefsPatchSchema = z.object({
  categories: NotificationCategoryMapSchema.optional(),
  devices: z.record(
    z.string().min(1).max(512),
    z.union([NotificationDeviceEntrySchema, z.null()]),
  )
    .refine((obj) => Object.keys(obj).length <= 1000, { message: 'Too many device entries (max 1000)' })
    .optional(),
  quietHours: NotificationQuietHoursSchema.optional(),
  bypassCategories: NotificationBypassListSchema.optional(),
})

/**
 * Request the current notification preferences. Server replies with a
 * `notification_prefs` snapshot. `requestId` is optional for correlation.
 */
export const NotificationPrefsGetSchema = z.object({
  type: z.literal('notification_prefs_get'),
  requestId: z.string().max(128).optional(),
}).passthrough()

/**
 * Patch the notification preferences and re-emit the resulting snapshot.
 * The server shallow-merges over the existing prefs and persists the
 * merged result atomically (temp+rename) to ~/.chroxy/notification-prefs.json.
 */
export const NotificationPrefsSetSchema = z.object({
  type: z.literal('notification_prefs_set'),
  requestId: z.string().max(128).optional(),
  prefs: NotificationPrefsPatchSchema,
}).passthrough()

/**
 * #4735 / #4731 / #4621 — per-question answer wire format.
 *
 * `answers` is a map keyed by question text. Values are either:
 * - `string` — single-select label or a free-form ("Other"/text) answer
 * - `string[]` — multi-select labels (one entry per selected option)
 *
 * Pre-#4621 clients JSON-stringified multi-select arrays into a single
 * string so the wire shape `Record<string, string>` was preserved; the
 * widened union accepts the native array form so newer dashboard / app
 * builds can submit multi-select answers without the JSON envelope. The
 * server-side consumers (`PermissionManager.respondToQuestion`,
 * `ClaudeTuiSession.respondToQuestion`) already accept both shapes —
 * see `resolveQuestionDigits` in `claude-tui-session.js` for the TUI
 * path that handles the array variant directly.
 *
 * The server normalizes arrays to the SDK's canonical comma-separated
 * format inside `PermissionManager.respondToQuestion` (the SDK's
 * `AskUserQuestionOutput.answers` is typed `{ [questionText]: string }`
 * and the spec is explicit: "multi-select answers are comma-separated").
 * Older dashboards' JSON-stringified array payloads are unwrapped on the
 * same path, so all variants converge before reaching the SDK.
 *
 * Bounds:
 *   - Array max length: 100 entries per question (mirrors the per-answer-
 *     map cap; chroxy never sees forms past 4 options in practice, so
 *     this is a generous safety margin).
 *   - Per-array-entry char cap: 10_000. Multi-select values are option
 *     labels (short by construction) — capping at 10_000 chars keeps the
 *     per-answer worst case bounded at ~1MB without the legacy
 *     100_000-char cap on the string path, which exists to cover the
 *     JSON-stringified-array shape sent by pre-#4621 dashboards (and is
 *     itself bounded by the top-level CHROXY_MAX_PAYLOAD).
 */
export const UserQuestionAnswerValueSchema = z.union([
  z.string().max(100_000),
  z.array(z.string().max(10_000)).max(100),
])

export const UserQuestionResponseSchema = z.object({
  type: z.literal('user_question_response'),
  answer: z.string().max(100_000),
  answers: z.record(z.string(), UserQuestionAnswerValueSchema).refine(
    (obj) => Object.keys(obj).length <= 100,
    { message: 'Too many answers (max 100)' }
  ).optional(),
  toolUseId: z.string().max(256).optional(),
  // #4651 — single-question "Other" / freeform path. When set, the server
  // resolves the chosen option (`answer`) to its 1-indexed digit, writes
  // the digit to open claude TUI's text-input prompt, then writes
  // `freeformText` + Enter to submit. Mutually exclusive with `answers`
  // (multi-question forms are out of scope per #4648 / #4651).
  freeformText: z.string().max(100_000).optional(),
})

export const ListDirectorySchema = z.object({
  type: z.literal('list_directory'),
  path: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  // #8303 — optional correlation id, echoed on the `directory_listing` reply so
  // a caller that wants only ITS answer (the New Session browsability probe)
  // can tell it from autocomplete's and the picker's. Same bound as the other
  // client request ids. A request without one is answered exactly as before.
  requestId: z.string().max(128).optional(),
})

// #8972 — New Session dialog asks whether a typed/browsed directory is a git
// repo before enabling the worktree switch. Reply: `git_repo_check_result`.
export const CheckGitRepoSchema = z.object({
  type: z.literal('check_git_repo'),
  path: z.string().max(FOLDER_PATH_MAX_LENGTH),
  requestId: z.string().max(200).optional(),
})

export const BrowseFilesSchema = z.object({
  type: z.literal('browse_files'),
  path: z.string().max(FOLDER_PATH_MAX_LENGTH).nullable().optional(),
}).passthrough()

export const ReadFileSchema = z.object({
  type: z.literal('read_file'),
  path: z.string().max(4096),
  // #6502 — optional monotonic request nonce. The server echoes it back on the
  // `file_content` reply so the dashboard can correlate replies to the latest
  // in-flight request (path-agnostic), instead of relying on path tail-matching.
  requestId: z.string().max(200).optional(),
}).passthrough()

export const WriteFileSchema = z.object({
  type: z.literal('write_file'),
  path: z.string().max(4096),
  content: z.string().max(10_000_000),
  // #8337 — set on the re-send after the daemon answered `PROTECTED_PATH_CONFIRM_REQUIRED`:
  // the user confirmed saving a file on the permission floor. Never lifts the config-dir refusal.
  confirmProtected: z.boolean().optional(),
}).passthrough()

// #6861 (epic #6760): `#`-prefix composer quick-append. The client sends only
// the note text — the TARGET is chosen SERVER-side (the session cwd's project
// `CLAUDE.md`), never a client-supplied path, so the write is path-confined by
// construction (defence-in-depth on top of validatePathWithinCwd). Gated behind
// the same rejectMutationIfBound (#6541) gate as the other file mutations.
export const AppendMemorySchema = z.object({
  type: z.literal('append_memory'),
  text: z.string().min(1).max(10_000),
  sessionId: z.string().max(256).optional(),
  // #8337 — as on write_file.
  confirmProtected: z.boolean().optional(),
}).passthrough()

// #6864 (epic #6760): read the effective merged CLAUDE.md memory stack
// (global/project/local + @imports) plus the auto-generated MEMORY.md
// descriptor — the read-only counterpart to append_memory (#6861). No
// client-supplied path: every location the server reads is chosen
// SERVER-side (fixed relative to the session cwd + the user's ~/.claude
// home), so the request carries no path field at all — there is no
// client-controlled traversal surface. `requestId` is an optional nonce
// (mirrors read_file's #6502 pattern) echoed on the reply so a client can
// drop a superseded response after a rapid session switch.
export const MemoryReadSchema = z.object({
  type: z.literal('memory_read'),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(200).optional(),
}).passthrough()

// #6975: read ONE MCP resource a BYOK session's servers offer, so the dashboard's
// `@`-picker can attach its content rather than only typing its URI. `server` and
// `uri` must be a pair the session's own resource listing (`file_list.resources`)
// offered: the daemon refuses anything else, so this is no way to make it read an
// arbitrary URI through an MCP server. A pairing-bound token can read only through
// its own session. Answered by `mcp_resource_content`, and only to a client that
// advertised `mcp_resource_read_v1`. `requestId` is required: the reply echoes it
// and the client drops an answer nobody is waiting for.
export const McpResourceReadSchema = z.object({
  type: z.literal('mcp_resource_read'),
  server: z.string().min(1).max(256),
  uri: z.string().min(1).max(4096),
  requestId: z.string().min(1).max(256),
  sessionId: z.string().max(256).optional(),
})

export const ListFilesSchema = z.object({
  type: z.literal('list_files'),
  query: z.string().max(1000).optional(),
}).passthrough()

// #6471 (epic #6469): request the workspace symbol table (regex-parsed
// server-side). `path` optionally scopes the scan to a single file or directory
// within the session workspace; omitted ⇒ the whole (bounded) workspace.
// Gated behind the opt-in `features.ide` flag — handled only when enabled.
export const ListSymbolsSchema = z.object({
  type: z.literal('list_symbols'),
  path: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  sessionId: z.string().max(256).optional(),
}).passthrough()

// #6475 (epic #6469): resolve a clicked symbol NAME to its declaration for
// go-to-definition (server → `symbol_location`). `file` is the file the click
// came from — used only to break ranking ties, so a local helper resolves in
// place while an imported symbol jumps to its exported definition. Gated behind
// the opt-in `features.ide` flag — handled only when enabled.
export const ResolveSymbolSchema = z.object({
  type: z.literal('resolve_symbol'),
  symbol: z.string().min(1).max(256),
  file: z.string().max(4096).optional(),
  sessionId: z.string().max(256).optional(),
}).passthrough()

// #6474 (epic #6469): find-in-project content grep (server → `code_search_results`).
// `query` is the case-insensitive needle (2+ chars); `path` optionally scopes the
// search to a sub-dir/file. Gated behind the opt-in `features.ide` flag.
export const SearchContentSchema = z.object({
  type: z.literal('search_content'),
  query: z.string().min(1).max(1024),
  path: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  sessionId: z.string().max(256).optional(),
}).passthrough()

// #6477 (epic #6469): find-all-references (server → `references_result`). Whole-
// word, case-sensitive grep for a symbol name (alt/option+click a token in the
// file viewer; cmd/ctrl+click is go-to-definition). `file` is the originating file
// (accepted for symmetry). Gated behind the opt-in `features.ide` flag.
export const FindReferencesSchema = z.object({
  type: z.literal('find_references'),
  symbol: z.string().min(1).max(256),
  file: z.string().max(4096).optional(),
  sessionId: z.string().max(256).optional(),
}).passthrough()

export const ListSlashCommandsSchema = z.object({
  type: z.literal('list_slash_commands'),
}).passthrough()

export const ListAgentsSchema = z.object({
  type: z.literal('list_agents'),
}).passthrough()

// #6777: read ONE custom agent's definition (tools, model, system prompt). The
// agent is named by the two values an `agent_list` row already carries; the server
// never builds a path from them, it picks the matching entry of the same listing
// `list_agents` makes (and refuses what that request refuses). `requestId` is an
// optional nonce echoed on the reply so a client can drop one it no longer wants.
export const GetAgentDetailSchema = z.object({
  type: z.literal('get_agent_detail'),
  name: z.string().min(1).max(AGENT_DETAIL_LIMITS.NAME),
  source: z.enum(AGENT_SOURCES),
  sessionId: z.string().max(256).optional(),
  requestId: z.string().max(200).optional(),
}).passthrough()

export const RequestFullHistorySchema = z.object({
  type: z.literal('request_full_history'),
  sessionId: z.string().max(256).optional(),
})

export const KeyExchangeSchema = z.object({
  type: z.literal('key_exchange'),
  publicKey: z.string().max(512),
  // base64-encoded 32-byte connection salt for per-connection key derivation.
  // REQUIRED as of the 2026-04-11 production readiness audit — without this
  // field the server would fall back to the raw DH shared key with nonce=0,
  // re-introducing the nonce-reuse-on-reconnect vulnerability fixed in
  // 1fa8eda5e. The server now rejects key_exchange messages that omit salt
  // with code KEY_EXCHANGE_SALT_REQUIRED.
  salt: z.string().max(512),
})

export const PingSchema = z.object({
  type: z.literal('ping'),
})

export const RequestSessionContextSchema = z.object({
  type: z.literal('request_session_context'),
  sessionId: z.string().max(256).optional(),
})

// #7870 — `base` used to reach the server via `.passthrough()` alone: an
// arbitrary-type, arbitrary-length value with nothing upstream of getDiff's
// own runtime gates (packages/server/src/ws-file-ops/reader.js) to narrow it.
// `GET_DIFF_BASE_MAX_LENGTH` is exported so the server can import the SAME
// number for its own MAX_DIFF_BASE_LENGTH gate rather than redeclaring it —
// one constant, not two that can drift.
//
// Deliberately NOT a charset/grammar constraint here (no isSafeArgvValue
// mirror, no revision regex): packages/server/tests/ws-server-file-ops.test.js's
// #7290/#7298 regression suite sends dash-leading and pathspec-shaped bases
// (`-O/...`, `--exit-code`, `HEAD:/etc/passwd`, `/etc/passwd`, `file.txt`)
// OVER THE WIRE and asserts the reviewed #7862 contract: an unusable base is
// diverted to the HEAD fallback (`error: null`), never a hard failure.
// Rejecting those shapes here would turn that graceful fallback into a wire
// error and break the very suite that proves the security fix. This layer
// bounds TYPE and LENGTH only — the DoS/log-amplification concern #7870
// raises ("a multi-megabyte base is spawned as an argv element on every
// get_diff") — and leaves "is this string a usable git revision" as the
// server's decision, exactly where #7862's review left it.
export const GET_DIFF_BASE_MAX_LENGTH = 256

export const GetDiffSchema = z.object({
  type: z.literal('get_diff'),
  base: z.string().max(GET_DIFF_BASE_MAX_LENGTH).optional(),
  // Read by handler-utils.js#resolveSession (msg.sessionId) for a multi-session
  // client; previously reached the handler only via .passthrough(), undeclared.
  sessionId: z.string().max(256).optional(),
}).passthrough()

export const GitStatusSchema = z.object({
  type: z.literal('git_status'),
}).passthrough()

export const GitBranchesSchema = z.object({
  type: z.literal('git_branches'),
}).passthrough()

export const GitStageSchema = z.object({
  type: z.literal('git_stage'),
  files: z.array(z.string().max(4096)).min(1),
}).passthrough()

export const GitUnstageSchema = z.object({
  type: z.literal('git_unstage'),
  files: z.array(z.string().max(4096)).min(1),
}).passthrough()

export const GitCommitSchema = z.object({
  type: z.literal('git_commit'),
  message: z.string().min(1).max(10_000),
}).passthrough()

// #6876 — in-app PR creation. The server pushes the current branch (if needed)
// and shells out to `gh pr create`, replying with `git_create_pr_result`
// (ServerGitCreatePrResultSchema). `title` is required; `body`/`base`/`draft`
// are optional (an absent `base` lets the server resolve the repo's default
// branch). Gated server-side by the same pairing-bound mutation guard the
// stage/commit path uses (#6541).
export const GitCreatePrSchema = z.object({
  type: z.literal('git_create_pr'),
  title: z.string().min(1).max(500),
  body: z.string().max(50_000).optional(),
  base: z.string().max(255).optional(),
  draft: z.boolean().optional(),
}).passthrough()

export const ResumeBudgetSchema = z.object({
  type: z.literal('resume_budget'),
  sessionId: z.string().max(256).optional(),
  // #5752: opaque client-generated correlation id echoed back on the
  // `budget_resume_ack`, so a client can tie a specific Resume click to its
  // outcome. Capped at 128 inbound (single enforcement point) so the echoed
  // ack always satisfies ServerBudgetResumeAckSchema — clones the
  // `cancel_activity` correlation contract (#5277).
  requestId: z.string().max(128).optional(),
}).passthrough()

export const ListCheckpointsSchema = z.object({
  type: z.literal('list_checkpoints'),
})

export const RestoreCheckpointSchema = z.object({
  type: z.literal('restore_checkpoint'),
  checkpointId: z.string().max(256),
  // #6767: selective restore. 'files' reverts only the working tree (current
  // session/conversation continue — no new session); 'conversation' branches
  // the conversation at the checkpoint (working tree untouched — fork-capable
  // providers only, else rejected); 'both' (default, and the pre-#6767
  // behaviour) does both. Optional so older clients that omit it get 'both'.
  mode: z.enum(['files', 'conversation', 'both']).optional(),
})

export const CreateCheckpointSchema = z.object({
  type: z.literal('create_checkpoint'),
  name: z.string().max(256).optional(),
  description: z.string().max(1000).optional(),
})

export const DeleteCheckpointSchema = z.object({
  type: z.literal('delete_checkpoint'),
  checkpointId: z.string().max(256),
})

export const CloseDevPreviewSchema = z.object({
  type: z.literal('close_dev_preview'),
  port: z.number().int(),
  sessionId: z.string().max(256).optional(),
})

export const OpenDevPreviewSchema = z.object({
  type: z.literal('open_dev_preview'),
  sessionId: z.string().min(1).max(256),
  port: z.number().int().min(1024).max(65535),
  requestId: z.string().min(1).max(128),
}).strict()

// -- Web task schemas --

export const LaunchWebTaskSchema = z.object({
  type: z.literal('launch_web_task'),
  prompt: z.string().min(1).max(10_000),
  cwd: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
})

export const ListWebTasksSchema = z.object({
  type: z.literal('list_web_tasks'),
})

export const TeleportWebTaskSchema = z.object({
  type: z.literal('teleport_web_task'),
  taskId: z.string().min(1).max(256),
})

// -- Conversation history schemas --

export const ListConversationsSchema = z.object({
  type: z.literal('list_conversations'),
})

export const ResumeConversationSchema = z.object({
  type: z.literal('resume_conversation'),
  conversationId: z.string().max(256),
  cwd: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  name: z.string().max(SESSION_NAME_MAX_LENGTH).optional(),
  // #9527: the provider to resume on. Omitted: the server picks one that can
  // read the conversation.
  provider: z.string().max(64).optional(),
})

export const SearchConversationsSchema = z.object({
  type: z.literal('search_conversations'),
  query: z.string().trim().min(1).max(500),
  maxResults: z.number().int().min(1).max(100).optional(),
})

// conversationId shape — MUST stay byte-for-byte in sync with the server's
// `CONVERSATION_ID_RE` gate (packages/server/src/handlers/conversation-handlers.js),
// which resume_conversation + the transcript handler use to guard against path
// traversal. It is a PERMISSIVE hex-group UUID shape (any hex per group, no
// version/variant nibble) — deliberately NOT z.string().uuid(), which enforces an
// RFC-4122 version nibble the server does not and would reject valid server ids
// (e.g. `00000000-0000-0000-0000-0000000c0ffe`). Matching the server exactly means
// the wire contract rejects precisely what the handler rejects — no stricter, no
// looser. No z.catch (the #6436 field-error-swallow trap). (#6874 review)
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// #6860 (epic #6765): provider-agnostic READ-ONLY transcript request. Streams a
// CLOSED conversation's full JSONL history back to the client WITHOUT creating a
// SessionManager entry or spawning any provider process — so it works uniformly
// even for providers whose `capabilities.resume === false` (BYOK, Codex, Gemini,
// user-shell), for which `resume_conversation` is refused outright. Distinct from
// `resume_conversation` (which spawns a live session) and `request_full_history`
// (which reads a LIVE session's in-memory buffer). The response reuses the
// existing `history_replay_start` / `message` / `history_replay_end` server→client
// frames (sourced from disk instead of a live session) so existing renderers
// light up unchanged. `cwd` is an optional hint — the server resolves the
// conversation's recorded cwd authoritatively from the persisted store and only
// falls back to this value when the scan can't find the conversation.
export const RequestConversationTranscriptSchema = z.object({
  type: z.literal('request_conversation_transcript'),
  // .max(256) short-circuits pathological input before the regex runs; the
  // anchored regex then enforces the exact conversation-id shape (fail-fast at
  // the protocol layer instead of relying on the handler's runtime guard).
  conversationId: z.string().max(256).regex(CONVERSATION_ID_RE, 'conversationId must be a UUID'),
  cwd: z.string().max(FOLDER_PATH_MAX_LENGTH).optional(),
  // #7828: which provider's store to read. Optional so existing clients are
  // unchanged; needed in effect only when the same id exists under more than
  // one provider, in which case the server refuses rather than picking one.
  provider: z.string().max(64).optional(),
})

export const RequestCostSummarySchema = z.object({
  type: z.literal('request_cost_summary'),
})

// -- Session subscription schemas --

export const SubscribeSessionsSchema = z.object({
  type: z.literal('subscribe_sessions'),
  sessionIds: z.array(z.string().max(256)).min(1).max(20),
  requestId: z.string().min(1).max(128).optional(),
})

export const UnsubscribeSessionsSchema = z.object({
  type: z.literal('unsubscribe_sessions'),
  sessionIds: z.array(z.string().max(256)).min(1).max(20),
})

// #5835 Phase 1: opt in / out of LIVE TERMINAL output (the claude-tui PTY
// remote-viewer mirror) for one session. Kept separate from subscribe_sessions
// so a client viewing the Chat tab doesn't receive a session's raw PTY bytes —
// only a client that opted into its terminal does. One message carries one
// sessionId; the server tracks opt-ins as a SET, so a client may hold more than
// one (the typical client opts into exactly the terminal it's viewing and opts
// out on leave). Pair each subscribe with an unsubscribe.
export const TerminalSubscribeSchema = z.object({
  type: z.literal('terminal_subscribe'),
  sessionId: z.string().max(256),
})

export const TerminalUnsubscribeSchema = z.object({
  type: z.literal('terminal_unsubscribe'),
  sessionId: z.string().max(256),
})

// #5835 Phase 2: request a resize of a session's live PTY (the claude-tui
// remote-viewer mirror). A client whose Output pane is larger than the default
// grid asks the server to resize the real TUI so it uses the available space.
// The PTY has ONE size: the server applies this only for the session's primary
// owner (or an unclaimed session) — observers ride along and re-letterbox to
// the authoritative `terminal_size` the server broadcasts back. cols/rows are
// clamped server-side; the bounds here just reject obviously-bogus frames early.
export const TerminalResizeSchema = z.object({
  type: z.literal('terminal_resize'),
  sessionId: z.string().max(256),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
})

// #5835 Phase 3: raw keystroke forwarding to a session's live PTY — true remote
// control (the mirror becomes interactive). `data` is opaque terminal bytes (a
// keypress, an escape sequence, or a bracketed-paste chunk) written verbatim to
// the PTY. Authority mirrors `input`: a pairing-bound token may only drive its
// bound session, and the server's primary-ownership gate keeps a single driver
// (an observer's keystroke is rejected with input_conflict). The 100k cap bounds
// a single message (a keystroke is a few bytes; the ceiling covers a paste).
export const TerminalInputSchema = z.object({
  type: z.literal('terminal_input'),
  sessionId: z.string().max(256),
  data: z.string().max(100000),
})

// #6313: request a fresh repaint of a session's live PTY mirror. The mirror
// streams raw coalesced ANSI bytes with no replay, so a WS-backpressure-dropped
// `terminal_output` frame silently desyncs the xterm grid — and since the mirror
// is interactive (#5835 Phase 3) keystrokes then land at the wrong cursor. A
// client asks for a resync on (re)subscribe and via a manual "refresh" affordance;
// the server forces the PTY to redraw (a SIGWINCH grid size-toggle). Authority
// mirrors terminal_resize: a session viewer, primary-owner gated, and (for a
// user-shell) primary-token gated.
export const TerminalResyncSchema = z.object({
  type: z.literal('terminal_resync'),
  sessionId: z.string().max(256),
})

// #3404: client signals foreground/background state. Mobile app sends
// {visible:false} on AppState background/inactive so the server stops
// treating its still-alive WS connection as an active viewer and lets
// completion push notifications fire.
export const ClientVisibleSchema = z.object({
  type: z.literal('client_visible'),
  visible: z.boolean(),
})

// #5563 (blocker for #5281 shared-session join): explicit primary-ownership
// claim / hand-off. Without `force`, the claim succeeds only if the session is
// unclaimed (or the client is already primary) — a claim against a session
// another client owns is rejected (observe-only). With `force: true` it is an
// operator-driven hand-off / take-over that overrides the current owner. The
// server replies with `session_role` (granted) or a `session_error` of
// category `input_conflict` (rejected). Additive: a client that never sends
// this keeps today's first-input-adopts-primary behaviour.
export const ClaimPrimarySchema = z.object({
  type: z.literal('claim_primary'),
  sessionId: z.string().max(256),
  force: z.boolean().optional(),
})

// -- Repo management schemas --

export const ListProvidersSchema = z.object({
  type: z.literal('list_providers'),
})

export const ListSkillsSchema = z.object({
  type: z.literal('list_skills'),
})

export const ListReposSchema = z.object({
  type: z.literal('list_repos'),
})

export const AddRepoSchema = z.object({
  type: z.literal('add_repo'),
  path: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  name: z.string().max(256).optional(),
})

export const RemoveRepoSchema = z.object({
  type: z.literal('remove_repo'),
  path: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
})

// #5553: per-repo session presets — two channels configured per repo, both
// optional: a PREAMBLE auto-folded into `sessionPreamble` at create time
// (model-facing, every turn) and a SEED staged editable into the composer
// (operator-facing, once). Sourced from `.chroxy/session.json` (walk-up) with a
// daemon-side override map in `~/.chroxy/config.json` (daemon entry wins).
// Repo-local presets are TRUST-GATED — inert until the operator approves the
// content hash. The four messages below are HOST-AUTHORITY (server rejects a
// session-bound pairing client): they read/write the host-wide preset config.
//
// `cwd` is the repo path; the server walks up + applies the daemon-override
// precedence + the trust gate (the same resolution createSession uses). The
// optional `requestId` correlates a UI action to its `session_preset_snapshot`
// reply (see server.ts), mirroring the integration-action correlation contract.

// Read the resolved preset for a repo path (the per-repo drawer's load).
export const SessionPresetGetSchema = z.object({
  type: z.literal('session_preset_get'),
  cwd: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  requestId: z.string().max(128).optional(),
})

// Write (or clear) the DAEMON-side override for a repo path. A daemon override
// is pre-trusted (the operator wrote it). `preset: null` clears the override.
// The server validates/coerces the preset to the canonical shape before
// persisting; oversized fields are capped at write time, never at run time.
export const SessionPresetSetSchema = z.object({
  type: z.literal('session_preset_set'),
  cwd: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  preset: z
    .object({
      preamble: z.string().max(8192).optional(),
      seed: z.string().max(16384).optional(),
      enabled: z.boolean().optional(),
    })
    .nullable(),
  requestId: z.string().max(128).optional(),
})

// Approve the CURRENT content hash of a repo-local preset so it becomes
// trusted + active for future sessions. The server re-resolves to obtain the
// live hash (a stale client value can't pin a different version).
export const SessionPresetApproveSchema = z.object({
  type: z.literal('session_preset_approve'),
  cwd: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  requestId: z.string().max(128).optional(),
})

// Revoke trust for a repo-local preset so it goes inert (pending) again.
export const SessionPresetRevokeSchema = z.object({
  type: z.literal('session_preset_revoke'),
  cwd: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  requestId: z.string().max(128).optional(),
})

// -- Token revoke (operator panic button, #6006) --

// Primary-token-only request to immediately REVOKE the current API token: the
// server kills the old token (no grace), severs every live user-shell session,
// and forces every connection to re-authenticate with the new token (obtained
// out-of-band). Distinct from scheduled rotation. Gated server-side on
// `client.isPrimaryToken === true` — a paired/pairing client cannot revoke.
export const RevokeTokenSchema = z.object({
  type: z.literal('revoke_token'),
  requestId: z.string().max(128).optional(),
})

// -- Agent principal management (#9116, S1 of #9112) --

// Strict-primary, loopback-only management of agent principals
// (docs/security/agent-principals.md section 3.1). All three are refused for a
// session-bound client and for a principal at dispatch, and each handler gates again
// on `isPrimaryToken === true`, no binding, no principal stamp and a loopback upgrade.
// `grant` refuses ("agent principals not yet enabled") until the audit writer and kill
// switch land (S11); the fields below are the shape a later grant will use. Replies are
// `principal_admin_result` frames (schemas/server/principal-admin.ts).
export const PrincipalAdminGrantSchema = z.object({
  type: z.literal('principal_admin_grant'),
  requestId: z.string().max(128).optional(),
  label: z.string().max(64),
  scope: z.string().max(32),
  sessionIds: z.array(z.string().max(128)).max(64).optional(),
  cwdRoots: z.array(z.string().max(1024)).max(64).optional(),
  ttlMs: z.number().int().positive().optional(),
})

export const PrincipalAdminListSchema = z.object({
  type: z.literal('principal_admin_list'),
  requestId: z.string().max(128).optional(),
})

export const PrincipalAdminRevokeSchema = z.object({
  type: z.literal('principal_admin_revoke'),
  requestId: z.string().max(128).optional(),
  principalId: z.string().max(64).optional(),
  label: z.string().max(64).optional(),
})

// Kill switch (S11, agent-principals.md section 10.2): disable or re-enable every principal
// (`all: true`) or one label. Strict-primary and loopback-only, like the rest of the family.
export const PrincipalAdminDisableSchema = z.object({
  type: z.literal('principal_admin_disable'),
  requestId: z.string().max(128).optional(),
  all: z.literal(true).optional(),
  label: z.string().max(64).optional(),
})

export const PrincipalAdminEnableSchema = z.object({
  type: z.literal('principal_admin_enable'),
  requestId: z.string().max(128).optional(),
  all: z.literal(true).optional(),
  label: z.string().max(64).optional(),
})

// -- Agent principal journal (#9118, S3 of #9112) --

// The read side of an agent principal (docs/security/agent-principals.md section 7.2):
// a correlated subscribe to the daemon's normalized event journal, an unsubscribe, and a
// paged pull. Observe tier. Every session id must be granted; a request naming one that is
// not (or that does not exist) is refused `scope_denied` as a whole. The cursor is the one
// the daemon handed out: `{ sessionId, journalId, seq }`, `seq` being the last event the
// client has seen.
export const PrincipalJournalCursorSchema = z.object({
  sessionId: z.string().min(1).max(128),
  journalId: z.string().min(1).max(64),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})

export const PrincipalSubscribeSchema = z.object({
  type: z.literal('principal_subscribe'),
  requestId: z.string().min(1).max(128),
  sessionIds: z.array(z.string().min(1).max(128)).min(1).max(32),
  cursors: z.array(PrincipalJournalCursorSchema).max(32).optional(),
})

export const PrincipalUnsubscribeSchema = z.object({
  type: z.literal('principal_unsubscribe'),
  requestId: z.string().min(1).max(128).optional(),
  sessionIds: z.array(z.string().min(1).max(128)).max(32).optional(),
})

export const PrincipalEventsReadSchema = z.object({
  type: z.literal('principal_events_read'),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  cursor: PrincipalJournalCursorSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
})

// Pending-permission snapshot (#9119, S4 of #9112; docs/security/agent-principals.md 7.3).
// Observe tier. `sessionIds` omitted = every session the principal is granted; when given,
// EVERY id must be granted or the whole request is refused `scope_denied` (a refusal looks the
// same as a session that does not exist). The reply grants no decision authority.
export const PrincipalPendingPermissionsSchema = z.object({
  type: z.literal('principal_pending_permissions'),
  requestId: z.string().min(1).max(128),
  sessionIds: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
})

// Session roster snapshot (#9120, S5 of #9112; docs/security/agent-principals.md 7.3). Observe
// tier. Same id rules as `principal_pending_permissions`: `sessionIds` omitted = every session the
// principal is granted; when given, EVERY id must be granted or the whole request is refused
// `scope_denied`, looking the same as a session that does not exist.
export const PrincipalSessionsSnapshotSchema = z.object({
  type: z.literal('principal_sessions_snapshot'),
  requestId: z.string().min(1).max(128),
  sessionIds: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
})

// -- Daemon update banner (#8331) --

// Restart-now / postpone for the update the deploy script has queued for the
// daily daemon. Gated server-side on a STRICT PRIMARY, UNBOUND client
// (handlers/daemon-update-handlers.js): restarting the daemon kills every live
// session. `target` must still be the waiting update (else STALE_TARGET).
// `confirmBusy` says the owner saw the busy-session list and accepted it; it is
// never what makes the restart "forced" -- the server derives that from its own
// idle verdict.
export const DaemonUpdateActionSchema = z.object({
  type: z.literal('daemon_update_action'),
  action: z.enum(['restart-now', 'postpone']),
  target: z.string().regex(/^[0-9a-f]{40}$/i),
  confirmBusy: z.boolean().optional(),
  requestId: z.string().max(128).optional(),
})

// -- Extension message --

export const ExtensionMessageSchema = z.object({
  type: z.literal('extension_message'),
  provider: z.string().min(1).max(256),
  subtype: z.string().min(1).max(256),
  data: z.unknown(),
  sessionId: z.string().max(256).optional(),
})

// -- Environment management --

export const CreateEnvironmentSchema = z.object({
  type: z.literal('create_environment'),
  name: z.string().max(200),
  cwd: z.string().max(FOLDER_PATH_MAX_LENGTH),
  image: z.string().max(256).optional(),
  memoryLimit: z.string().max(64).optional(),
  cpuLimit: z.string().max(64).optional(),
})

export const ListEnvironmentsSchema = z.object({
  type: z.literal('list_environments'),
})

// #7562: `force` escalates past the live-session refusal — the server destroys
// every session attached to the environment (cleanly, so clients see a
// `session_destroyed` for each) and THEN the environment. Optional and strictly
// boolean; absent/false means "refuse if anything is running in there", which is
// the default the dashboard's Destroy button relies on.
// #7625: the two failed-restore messages. A session the boot restore could not
// bring back is parked server-side with its history and worktree preserved;
// until #7625 nothing could act on it (`clearFailedRestore` had no callers).
//
// AUTHORITY (see docs/security/bearer-token-authority.md §4):
//   - `list_failed_restores` REFUSES pairing-bound clients. The reply carries
//     `cwd` (an absolute host path) plus a roster of sibling sessions the bound
//     token has no right to enumerate — the same payload shape that had
//     `list_environments` refused rather than redacted in #7596.
//   - `retry_failed_restore` stops at the UNBOUND bar rather than strict
//     primary. The caller supplies only a sessionId: the provider, cwd, model
//     and argv all come from the entry the daemon persisted itself, so there is
//     no "can the caller choose a binary, argv or environment" escalation
//     (§9 step 4). That makes it `destroy_environment` (acts on existing state),
//     not `create_environment` (caller-chosen cwd/name/limits).
export const ListFailedRestoresSchema = z.object({
  type: z.literal('list_failed_restores'),
})

export const RetryFailedRestoreSchema = z.object({
  type: z.literal('retry_failed_restore'),
  sessionId: z.string().min(1).max(256),
})

// #8860: read-only access to a parked failed restore's PRESERVED history. A
// session parked because it has no native resume locator (a Codex app-server
// session in `auto` mode) can never be resumed, and `list_failed_restores`
// publishes only `historyLength` — so without this its transcript, still on
// disk, was unreachable. This is a READ: it neither resumes, rebuilds nor
// creates anything, so the native-resume contract (docs/providers.md "Native
// restart continuity") is untouched.
//
// AUTHORITY: at least as strict as `list_failed_restores`. The history is
// transcript content (prompts, tool inputs, tool output) of a session the
// caller is not scoped to, so pairing-bound clients are REFUSED with a
// degraded, schema-valid `failed_restore_history` reply (`ok: false,
// refused: true, code`), gated before any `_failedRestores` lookup so the
// refusal is not an existence oracle.
//
// Paged: `offset` is the zero-based index of the first entry (oldest first)
// and `limit` the page size (server default 50, hard cap 100).
export const GetFailedRestoreHistorySchema = z.object({
  type: z.literal('get_failed_restore_history'),
  sessionId: z.string().min(1).max(256),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

// New session in the same folder/provider/model; transcript opt-in, predecessor unchanged.
export const FailedRestoreNewThreadSchema = z.object({
  type: z.literal('failed_restore_new_thread'),
  sessionId: z.string().min(1).max(256),
  failureId: z.string().min(1).max(256),
  includeTranscript: z.boolean().optional(),
  requestId: z.string().min(1).max(200).optional(),
}).strip()

// #9927: act on parked failed restores so they stop being announced on every
// connect. Exactly one of `sessionId` (that parked entry) or `all: true`.
//   - `acknowledge`: the failure stays parked (Control Room still lists it, Retry
//     and the history read still work) but is no longer announced on connect or
//     counted in the startup restore report. Per failure: a later failure of the
//     same session (a Retry that fails again) is announced again. `all: true`
//     acknowledges every parked failure.
//   - `discard`: archive the preserved history (it stays readable in the session
//     archive) and drop the parked entry. An entry with history is dropped only
//     once the archive holds a copy of it (kept when the write fails, archiving is
//     off, or the history is over the archive's size cap). `all: true` discards
//     only failures that can never succeed (no native resume locator), a bounded
//     batch per call (`remaining` in the result). An entry with a preserved
//     worktree is kept, never discarded.
// AUTHORITY: the UNBOUND bar, the same as `retry_failed_restore` and
// `delete_archived_session`. Pairing-bound clients are refused (a degraded
// `failed_restore_action_result` with `refused: true`) before any lookup.
export const FailedRestoreActionSchema = z.object({
  type: z.literal('failed_restore_action'),
  action: z.enum(['acknowledge', 'discard']),
  sessionId: z.string().min(1).max(256).optional(),
  targets: z.array(z.object({ sessionId: z.string().min(1).max(256), failureId: z.string().min(1).max(256) }).strict()).min(1).max(200).optional(),
  all: z.boolean().optional(),
  requestId: z.string().min(1).max(200).optional(),
}).strip().refine(
  (m) => Number(m.sessionId !== undefined) + Number(m.targets !== undefined) + Number(m.all === true) === 1 &&
    (m.targets === undefined || m.action === 'acknowledge'),
  { message: 'failed_restore_action requires exactly one of sessionId, targets (acknowledge only), or all: true' },
)

// Provider-neutral session archive (the generalisation of #8860's failed-restore
// reader to EVERY ended session). The history chroxy holds for a session that
// left the live set is kept as a compressed record; these three requests list,
// read and delete those records. READ-ONLY apart from `delete_archived_session`,
// which removes only archive records: nothing here resumes, rebuilds or creates
// a session.
//
// AUTHORITY: at least as strict as `get_failed_restore_history`. The records are
// transcript content (prompts, tool inputs, tool output) of sessions the caller
// is not scoped to, so pairing-bound clients are REFUSED with a degraded,
// schema-valid reply of the matching server type (`refused: true, code`),
// gated before the archiveId is validated or any lookup, so the refusal is not
// an existence oracle. An `archiveId` is a server-generated random token; the
// server accepts only a known one and never derives a path from it.
export const ListArchivedSessionsSchema = z.object({
  type: z.literal('list_archived_sessions'),
})

// Paged like `get_failed_restore_history`: `offset` is the zero-based index of
// the first entry (oldest first), `limit` the page size (server default 50,
// hard cap 100).
export const GetArchivedSessionHistorySchema = z.object({
  type: z.literal('get_archived_session_history'),
  archiveId: z.string().min(1).max(256),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

// Exactly one of `archiveId` (delete that record) or `all: true` (delete every
// record). `all: false` alone, both, or neither is rejected.
export const DeleteArchivedSessionSchema = z.object({
  type: z.literal('delete_archived_session'),
  archiveId: z.string().min(1).max(256).optional(),
  all: z.boolean().optional(),
}).refine(
  (m) => (m.archiveId !== undefined) !== (m.all === true),
  { message: 'delete_archived_session requires exactly one of archiveId or all: true' },
)

// #8866: continue an archived session, on an explicit request only (viewing stays
// read-only). `native` resumes the SAME conversation through the boot / retry
// recipe and the record leaves the archive; `new_thread` starts a NEW session in
// the archived directory that carries the archived transcript with its first
// message, and the record stays. UNBOUND-ONLY like the other archive messages
// (refused with a degraded `restore_archived_session_result`): the caller supplies
// only an archiveId and a mode, every spawn input comes from the daemon's own record.
export const RestoreArchivedSessionSchema = z.object({
  type: z.literal('restore_archived_session'),
  archiveId: z.string().min(1).max(256),
  mode: z.enum(['native', 'new_thread']),
})

// Dashboard Settings → Session archive (#8869): replace the retention policy of
// the running daemon and persist it to config. The UI always sends the WHOLE
// policy, so all four fields are required. `purge: true` is the explicit "turn
// off and also delete all archives" choice and is only valid with
// `enabled: false` (the server enforces that and the value ranges: they are the
// config validator's, not restated here). UNBOUND-ONLY (the delete_archived_session
// bar): a pairing-bound client is refused with a degraded `session_archive_policy_result`.
export const SetSessionArchivePolicySchema = z.object({
  type: z.literal('set_session_archive_policy'),
  enabled: z.boolean(),
  maxEntries: z.number(),
  maxAgeDays: z.number(),
  maxMegabytes: z.number(),
  purge: z.boolean().optional(),
  requestId: z.string().max(128).optional(),
})

export const DestroyEnvironmentSchema = z.object({
  type: z.literal('destroy_environment'),
  environmentId: z.string().max(256),
  force: z.boolean().optional(),
})

export const GetEnvironmentSchema = z.object({
  type: z.literal('get_environment'),
  environmentId: z.string().max(256),
})

// -- Prompt evaluator (#3068, manual on-demand variant) --

export const EvaluateDraftSchema = z.object({
  type: z.literal('evaluate_draft'),
  // The draft message the user is considering sending. Capped server-side
  // to ~50KB to bound model cost and message-pump throughput.
  draft: z.string().min(1).max(50_000),
  // Optional sessionId to scope the evaluator's contextual hints (e.g. cwd).
  // Falls back to the client's active session when omitted.
  sessionId: z.string().optional(),
  // Optional correlation id so the dashboard can match the result to the
  // specific Evaluate click that triggered it.
  requestId: z.string().max(128).optional(),
})

// #5171: Control Room v2 — request a Host/Repo Status survey. The server runs
// the survey across `config.repos ∪ auto-discovered repos under the configured
// root` and replies with a single `host_status_snapshot` (see server.ts). This
// is a pull (the Refresh button) — the snapshot is not pushed on a timer. The
// optional `requestId` lets the dashboard correlate a particular Refresh click
// to the snapshot it produced (same pattern as `evaluate_draft` above).
export const HostStatusRequestSchema = z.object({
  type: z.literal('host_status_request'),
  requestId: z.string().max(128).optional(),
})

// Mailbox (#5914 follow-up): the Control Room "Mailbox" tab asks the server for
// a point-in-time mailbox snapshot — the live agentCommId → session
// registrations plus a bounded ring buffer of recent live-interrupt deliveries.
// Host-level survey (a session-bound token is rejected, like
// `host_status_request`). Pull-on-Refresh; the reply is a single
// `mailbox_status_snapshot` (see server.ts). The optional `requestId` lets the
// dashboard correlate a Refresh click to its snapshot.
export const MailboxStatusRequestSchema = z.object({
  type: z.literal('mailbox_status_request'),
  requestId: z.string().max(128).optional(),
})

// #5969 (epic #5422 phase 4): Control Room mission control — request a
// point-in-time snapshot of the LIVE external Claude Code sessions the daemon
// learned about via `POST /api/events` (sessions it did NOT launch). Host-level
// survey (a session-bound token is rejected, like `host_status_request`).
// Pull-on-open; the reply is a single `external_sessions_snapshot` (see
// server.ts). The optional `requestId` lets the dashboard correlate the reply.
export const ExternalSessionsRequestSchema = z.object({
  type: z.literal('external_sessions_request'),
  requestId: z.string().max(128).optional(),
})

// #5966 (epic #5422 phase 5): Control Room — request a point-in-time snapshot of
// the GitHub-webhook repo events the daemon buffers in its bounded RepoEventStore
// (#6468). Host-level survey (a session-bound token is rejected, like
// `host_status_request`). Pull-on-open / Refresh; the reply is a single
// `repo_events_snapshot` (see server.ts). The optional `requestId` lets the
// dashboard correlate the reply.
export const RepoEventsRequestSchema = z.object({
  type: z.literal('repo_events_request'),
  requestId: z.string().max(128).optional(),
})

// #6540 (item 3 of #6536): Control Room repo-events webhook-secret config UX.
// Read the current webhook config (is a secret set + from where, the payload URL
// to point GitHub at, recent delivery status). The reply is a single
// `github_webhook_config` (see server control-room/repo-events.ts). The secret
// value is NEVER returned. Open to any authenticated client (the reply is
// value-free — payload URL is non-secret connection metadata, deliveries are
// low-sensitivity host telemetry), mirroring `get_credentials_status`.
export const GithubWebhookConfigRequestSchema = z.object({
  type: z.literal('github_webhook_config_request'),
  requestId: z.string().max(128).optional(),
})

// #6540: set (or rotate) the GitHub webhook secret. Host-authority gated — a
// pairing-bound (share-a-session) token is rejected server-side, mirroring the
// provider-credential write gate (`rejectCredentialWriteIfBound`, #5155). The
// secret is HMAC key material, stored encrypted at rest in the OS-keychain-backed
// credentials store (never plaintext config.json). Rotation is simply setting a
// new value (it overwrites the old). The server never echoes the secret back;
// the reply is a value-free `github_webhook_config`.
export const GithubWebhookSetSecretSchema = z.object({
  type: z.literal('github_webhook_set_secret'),
  requestId: z.string().max(128).optional(),
  secret: z.string().min(1).max(4096),
})

// #6540: clear the stored GitHub webhook secret (turns the receiver inert unless
// a `GITHUB_WEBHOOK_SECRET` env var still provides one). Host-authority gated,
// same as the set path. The reply is a `github_webhook_config` reflecting the new
// (cleared) state.
export const GithubWebhookClearSecretSchema = z.object({
  type: z.literal('github_webhook_clear_secret'),
  requestId: z.string().max(128).optional(),
})

// #5253: Control Room — request a self-hosted runner status survey. The server
// scans the runner-install root, probes each runner's service, optionally
// enriches via `gh`, and replies with a single `runner_status_snapshot` (see
// server.ts). Pull-on-Refresh, same as `host_status_request`. The optional
// `requestId` lets the dashboard correlate a Refresh click to its snapshot.
export const RunnerStatusRequestSchema = z.object({
  type: z.literal('runner_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6133 (epic #5530): Control Room — request a survey of the chroxy-managed
// containers & environments (Docker / Compose, and k8s/rancher as they're
// validated). The server enumerates the EnvironmentManager's records, enriches
// running containers with a best-effort `docker stats` snapshot, and replies
// with a single `containers_status_snapshot` (see server.ts). Pull-on-Refresh,
// same as the host/runner/integration surveys. The optional `requestId` lets the
// dashboard correlate a Refresh click to its snapshot.
export const ContainersStatusRequestSchema = z.object({
  type: z.literal('containers_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6139 (epic #5530): the dashboard's Control Room "Repo Runtime Config" tab
// asks the server to survey, per managed repo, what governs its container
// runtimes (devcontainer/compose config presence, the image it would run + the
// allowlist verdict) plus host-level defaults (effective backend, isolation
// order, effective image allowlist). Read-only — the server resolves the same
// repo set as host_status_request and replies with one
// repo_runtime_config_snapshot (see server.ts). Pull-on-Refresh, like the
// sibling surveys. The optional requestId lets the dashboard correlate the
// reply to a Refresh click.
export const RepoRuntimeConfigRequestSchema = z.object({
  type: z.literal('repo_runtime_config_request'),
  requestId: z.string().max(128).optional(),
})

// #6135 (epic #5530): the dashboard's Control Room "BYOK pool" surface asks the
// server for the docker-byok warm-container pool stats — whether it's enabled,
// its configured bounds, and the live rolling stats (hits/misses/evictions + the
// per-key warm buckets). Read-only — the server replies with one
// byok_pool_status_snapshot (see server.ts). Pull-on-Refresh, like the sibling
// surveys. The optional requestId lets the dashboard correlate the reply.
export const ByokPoolStatusRequestSchema = z.object({
  type: z.literal('byok_pool_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6140 (epic #5530): the Control Room "Host prune" tab asks the server to
// survey reclaimable, chroxy-scoped, orphan-only host docker pressure (stopped
// chroxy-env-* containers + chroxy snapshot images NOT tracked by a live env).
// The server replies with a single host_prune_status_snapshot (see server.ts).
// Pull-on-Refresh, like the sibling surveys.
export const HostPruneStatusRequestSchema = z.object({
  type: z.literal('host_prune_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6136 (epic #5530): the Control Room "Device runtimes" tab asks the server to
// survey iOS simulators (`xcrun simctl list devices`) + the "Ready for Maestro"
// verdict. The server replies with a single simulator_status_snapshot (see
// server.ts). Off macOS / no xcrun → a first-class available:false snapshot.
export const SimulatorStatusRequestSchema = z.object({
  type: z.literal('simulator_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6137 (epic #5530): the same Control Room "Device runtimes" tab also asks the
// server to survey Android emulators (`emulator -list-avds` + `adb devices`) +
// the "Ready for Maestro" verdict. The server replies with a single
// emulator_status_snapshot (see server.ts). No Android SDK → first-class
// available:false snapshot.
export const EmulatorStatusRequestSchema = z.object({
  type: z.literal('emulator_status_request'),
  requestId: z.string().max(128).optional(),
})

// #6138 (epic #5530): the same Control Room "Device runtimes" tab also asks the
// server to survey WSL2 distros (`wsl.exe -l -v`) on Windows hosts. The server
// replies with a single wsl_status_snapshot (see server.ts). Off Windows / no
// wsl.exe → a first-class available:false snapshot.
export const WslStatusRequestSchema = z.object({
  type: z.literal('wsl_status_request'),
  requestId: z.string().max(128).optional(),
})

// #5499 (epic #5498): the dashboard's Control Room "Integrations" tab asks the
// server to survey integration status across the host's repos — repo-memory
// for this slice (config presence, cache stats, telemetry report); repo-relay
// is the follow-up (#5498 sub-issues). The server resolves the same repo set
// as `host_status_request` and replies with a single
// `integration_status_snapshot` (see server.ts). Pull-on-Refresh, same as the
// host and runner surveys. The optional `requestId` lets the dashboard
// correlate a Refresh click to its snapshot.
export const IntegrationStatusRequestSchema = z.object({
  type: z.literal('integration_status_request'),
  requestId: z.string().max(128).optional(),
})

// #5554 (epic #5159): the dashboard's Control Room "Skills" tab asks the server
// for an inventory of installed chroxy skills — the global `~/.chroxy/skills/`
// tier plus the per-repo `.chroxy/skills/` overlays for the surveyed repos, with
// descriptions, trust state, content hashes, install dates, and per-skill usage
// history (last used / count / repos). The server scans on request only (NOT in
// the periodic survey — overlay scans are too costly to run on the survey
// cadence) and replies with a single `skills_inventory_snapshot` (see
// server.ts). Pull-on-Refresh, same host-level authority as the host / runner /
// integration surveys. The optional `requestId` lets the dashboard correlate a
// Refresh click to its snapshot.
export const SkillsInventoryRequestSchema = z.object({
  type: z.literal('skills_inventory_request'),
  requestId: z.string().max(128).optional(),
})

// #7344: pull the session's pull-request / CI status (reply: 'session_pr_status'
// in server/session.ts). SESSION-scoped, not host-scoped — unlike the Control
// Room surveys this answers "what is the state of the thing THIS session
// produced", so a pairing-bound client may ask about the session it is bound to
// and only that one. `sessionId` defaults to the client's active session.
export const SessionPrStatusRequestSchema = z.object({
  type: z.literal('session_pr_status_request'),
  sessionId: z.string().optional(),
  requestId: z.string().max(128).optional(),
})

// #7430: pull the session PR's UNRESOLVED REVIEW-THREAD COUNT (reply:
// `session_pr_threads` in server/session.ts). A SEPARATE request from
// `session_pr_status_request`, deliberately, and the separation is the whole
// point of the issue: the count needs a GraphQL `reviewThreads` read that
// `gh pr list --json` cannot serve, and since #7426 the status survey runs on a
// daemon-side sweep across EVERY session. Folding the count into that snapshot
// would put a second `gh` subprocess on every tick of a background poll to
// enrich a string only a click ever builds. So it is its own on-demand pair,
// which the sweep never sends.
//
// Same SESSION-scoped authority as `session_pr_status_request`: a
// pairing-bound client may ask about the session it is bound to and no other.
// `sessionId` defaults to the client's active session.
export const SessionPrThreadsRequestSchema = z.object({
  type: z.literal('session_pr_threads_request'),
  sessionId: z.string().optional(),
  requestId: z.string().max(128).optional(),
})

// #5500 (epic #5498): a MUTATING Control Room integration action — the
// observe half of the tab is `integration_status_request`; this is the
// control half. Actions:
//   - `repo_memory_reindex` (#5500): runs `repo-memory index <repoRoot>`
//     host-side to prewarm/refresh the summary cache (no watcher exists —
//     the cache only refreshes on agent reads or an explicit index run).
//   - `repo_relay_rerun` (#5502): re-runs a FAILED repo-relay workflow run
//     via `gh run rerun <databaseId>`. Requires `runId` (server-enforced).
//
// Designed as an extensible envelope: `action` is a CLOSED enum so an
// unknown/mistyped action is rejected at the schema layer before it reaches
// the handler — no new message type per action. `repoPath` identifies the
// target repo; the server MUST validate it against the surveyed repo set
// before any exec (bearer-token-authority checklist) — the schema bound here
// is only a sanity cap, not the security boundary.
//
// Correlation contract clones `cancel_activity` (#5277): the optional
// client-generated `requestId` is echoed on the `integration_action_ack`
// (success) and the `INTEGRATION_ACTION_FAILED` session_error (failure), so
// the dashboard can tie a specific Reindex / Re-run click to its outcome.
export const IntegrationActionSchema = z.object({
  type: z.literal('integration_action'),
  action: z.enum(['repo_memory_reindex', 'repo_relay_rerun']),
  repoPath: z.string().min(1).max(FOLDER_PATH_MAX_LENGTH),
  // #5502: the GitHub Actions run to re-run (the `databaseId` the
  // observability snapshot surfaced). Optional at the schema layer because
  // the envelope is shared across actions — the server validates it as
  // required-for-rerun, then RE-FETCHES the run list and only execs when the
  // id names a run it itself surfaced with conclusion 'failure' (the client
  // id is a lookup key, never a trusted exec target).
  runId: z.number().int().nonnegative().finite().optional(),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #6134 (epic #5530): a lifecycle action on a chroxy-managed container /
// environment surfaced by the containers survey (#6133). `environmentId` is the
// EnvironmentManager id — the server validates it against its OWN survey (the id
// must name a live environment) before acting, so the client id is a lookup key,
// never a trusted target. `destroy` is destructive (the UI requires a
// confirmation). The optional `requestId` is echoed on the
// `containers_action_ack` (success) and the `CONTAINER_ACTION_FAILED`
// session_error (failure), mirroring the integration_action correlation contract.
export const ContainersActionSchema = z.object({
  type: z.literal('containers_action'),
  action: z.enum(['stop', 'restart', 'destroy']),
  environmentId: z.string().min(1).max(256),
  requestId: z.string().max(128).optional(),
  // #7562: `destroy` refuses while sessions are running inside the environment;
  // `force` cascades (destroy those sessions cleanly, then the environment).
  // Ignored by stop/restart, which do not disturb attached sessions. Declared
  // explicitly rather than relying on `.passthrough()` so the escalation is
  // visible in the contract.
  force: z.boolean().optional(),
}).passthrough()

// #6135 slice 2 (epic #5530) — BYOK warm-container pool mutating action. Host
// authority (a session-bound token cannot run host actions, enforced server
// side). Three actions, all bounded by the pool's OWN state / operator config:
//   - 'drain'   — evict every idle pooled container across all keys.
//   - 'recycle' — evict idle containers for ONE resource-shape key; the key is
//     validated against the pool's live survey (`inspect()`), never trusted as
//     a path — an unknown key is rejected.
//   - 'resize'  — set runtime per-key / total caps, each clamped server-side to
//     `[1, the operator-configured ceiling]` (resize can only TIGHTEN, never
//     raise host limits). At least one of maxPerKey / maxTotal is required.
// The optional `requestId` is echoed on the `byok_pool_action_ack` (success)
// and the BYOK_POOL_ACTION_FAILED session_error (failure), mirroring the
// containers_action correlation contract. Destructive (drain/recycle evict warm
// containers) — the dashboard gates them behind a confirmation affordance.
export const ByokPoolActionSchema = z.object({
  type: z.literal('byok_pool_action'),
  action: z.enum(['drain', 'recycle', 'resize']),
  // Required for 'recycle' (the target resource-shape key); ignored otherwise.
  key: z.string().min(1).max(1024).optional(),
  // For 'resize' only — new caps, clamped server-side to the configured ceiling.
  maxPerKey: z.number().int().positive().max(1024).optional(),
  maxTotal: z.number().int().positive().max(4096).optional(),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #6140 (epic #5530): prune reclaimable, chroxy-scoped, orphan-only host docker
// resources. `kind` selects what to remove (stopped chroxy containers / chroxy
// snapshot images / both). Host authority (server-enforced). The server takes NO
// target list from the client — it re-surveys the chroxy-scoped orphan set
// server-side and removes only those ids, so a malicious/stale client can never
// widen the blast radius. Destructive — the dashboard gates it behind a confirm.
// The optional `requestId` is echoed on the host_prune_action_ack (success) and
// the HOST_PRUNE_ACTION_FAILED session_error (failure).
export const HostPruneActionSchema = z.object({
  type: z.literal('host_prune_action'),
  kind: z.enum(['containers', 'images', 'all']),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #6136 slice 2 (epic #5530): boot / shutdown an iOS simulator from the Control
// Room "Device runtimes" tab. Host authority (server-enforced). `udid` is a
// LOOKUP KEY, never a trusted target — the server re-surveys `xcrun simctl list
// devices` and rejects any udid the survey didn't enumerate, plus state-guards
// (boot only a non-booted device, shutdown only a booted one). Non-destructive,
// so no confirm gate. The optional `requestId` is echoed on the
// simulator_action_ack (success) and the SIMULATOR_ACTION_FAILED session_error.
export const SimulatorActionSchema = z.object({
  type: z.literal('simulator_action'),
  action: z.enum(['boot', 'shutdown']),
  udid: z.string().min(1).max(128),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #6137 (epic #5530): boot an AVD / kill a running Android emulator from the
// Control Room "Device runtimes" tab. Host authority (server-enforced). boot
// targets an `avd` (the survey enumerated, currently stopped) with an optional
// `headless` (`-no-window`); kill targets a running `serial`. Both are LOOKUP
// KEYS — the server re-surveys and rejects any avd/serial the survey didn't
// enumerate, plus state-gates. The optional `requestId` is echoed on the
// emulator_action_ack (success) and the EMULATOR_ACTION_FAILED session_error.
export const EmulatorActionSchema = z.object({
  type: z.literal('emulator_action'),
  action: z.enum(['boot', 'kill']),
  avd: z.string().min(1).max(256).optional(),
  serial: z.string().min(1).max(128).optional(),
  headless: z.boolean().optional(),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #6138 (epic #5530): start / terminate a WSL2 distro from the Control Room
// "Device runtimes" tab (Windows hosts). Host authority (server-enforced).
// `distro` is a LOOKUP KEY — the server re-surveys `wsl.exe -l -v` and rejects
// any distro the survey didn't enumerate, plus state-gates (start a non-running
// distro, terminate a running one). terminate is destructive (drops the running
// distro's processes) so the dashboard gates it behind a confirm. The optional
// `requestId` is echoed on the wsl_action_ack / WSL_ACTION_FAILED session_error.
export const WslActionSchema = z.object({
  type: z.literal('wsl_action'),
  action: z.enum(['start', 'terminate']),
  distro: z.string().min(1).max(256),
  requestId: z.string().max(128).optional(),
}).passthrough()

// #5547: summarize a session's persisted history into a continuation brief.
// The server reads the session's `SessionMessageHistory` (the universal,
// restart-surviving source — works even when the provider subprocess is gone),
// windows long histories, and runs a ONE-SHOT model call (default: the
// session's own provider/model, override via `summarize.{provider,model}` in
// config). The reply is a single `summarize_session_result` (see server.ts);
// failures surface as a `SUMMARIZE_FAILED` session_error. The optional
// `requestId` correlates a specific right-click click to its outcome, mirroring
// the `integration_action` correlation contract.
//
// Authority (server-enforced, bearer-token-authority checklist): a HOST-level
// client OR a client bound to THIS session may summarize it — i.e. exactly the
// clients that could already read the session's history. A client bound to a
// DIFFERENT session is rejected.
export const SummarizeSessionSchema = z.object({
  type: z.literal('summarize_session'),
  sessionId: z.string().min(1).max(256),
  requestId: z.string().max(128).optional(),
})

// -- Orchestration / delegation harness ("committee", epic #6691, S-1) --
// v1 is dashboard-only + host-authority (unbound clients); run_start and
// spend-unblocking gate approvals additionally require the PRIMARY token
// (enforced server-side in the handler, not the schema).

export const OrchestrationRunsRequestSchema = z.object({
  type: z.literal('orchestration_runs_request'),
  requestId: z.string().max(128).optional(),
})

export const OrchestrationRunDetailRequestSchema = z.object({
  type: z.literal('orchestration_run_detail_request'),
  runId: z.string().min(1).max(128),
  requestId: z.string().max(128).optional(),
})

export const OrchestrationRunStartSchema = z.object({
  type: z.literal('orchestration_run_start'),
  preset: z.string().min(1).max(64).optional(), // e.g. 'repo-audit' (built-in)
  epicPrompt: z.string().min(1).max(20_000).optional(),
  cwd: z.string().min(1).max(1024), // validated server-side against the cwd allowlist
  title: z.string().max(200).optional(),
  budgetUsd: z.number().positive().finite().optional(),
  autoApprovePlan: z.boolean().optional(),
  roles: z.record(z.string(), z.object({
    provider: z.string().min(1).max(64),
    model: z.string().min(1).max(128),
  })).optional(),
  requestId: z.string().max(128).optional(),
}).refine((m) => Boolean(m.preset) || Boolean(m.epicPrompt), {
  message: 'preset or epicPrompt required',
})

export const OrchestrationGateResponseSchema = z.object({
  type: z.literal('orchestration_gate_response'),
  runId: z.string().min(1).max(128),
  gateId: z.string().min(1).max(128),
  decision: z.enum(['approve', 'reject', 'revise', 'skip']),
  note: z.string().max(4000).optional(),
  budgetUsd: z.number().positive().finite().optional(), // approve-with-raise on budget_overrun
  requestId: z.string().max(128).optional(),
})

export const OrchestrationRunActionSchema = z.object({
  type: z.literal('orchestration_run_action'),
  runId: z.string().min(1).max(128),
  // `cancel` is the only run control. The engine has no user-held pause, so
  // `pause`/`resume` were removed (#7140): a client must not be able to send an
  // action the engine cannot serve. An old client that still sends one is
  // rejected here as INVALID_MESSAGE.
  action: z.enum(['cancel']),
  requestId: z.string().max(128).optional(),
})

// Attach a monolithic-session baseline and/or a human verdict-quality note to
// a run — the dogfood measurement path (#6691).
export const OrchestrationRunAnnotateSchema = z.object({
  type: z.literal('orchestration_run_annotate'),
  runId: z.string().min(1).max(128),
  baselineSessionId: z.string().min(1).max(256).optional(),
  verdictQuality: z.string().max(20_000).optional(),
  requestId: z.string().max(128).optional(),
}).refine((m) => Boolean(m.baselineSessionId) || m.verdictQuality !== undefined, {
  message: 'baselineSessionId or verdictQuality required',
})

// -- Encrypted envelope --

export const EncryptedEnvelopeSchema = z.object({
  type: z.literal('encrypted'),
  d: z.string().max(10_000_000),
  n: z.number().int().nonnegative(),
})

// -- Discriminated union of all client->server message types --
// Note: auth, key_exchange, pair, ping, and encrypted are handled before
// the main switch in ws-server.js and are not included in this union.
export const ClientMessageSchema = z.discriminatedUnion('type', [
  InputSchema,
  InputStatusQuerySchema,
  InterruptSchema,
  CancelActivitySchema,
  CancelQueuedSchema,
  SetModelSchema,
  SetPermissionModeSchema,
  SetThinkingLevelSchema,
  SetPermissionRulesSchema,
  SetMcpServerEnabledSchema,
  SubmitMcpAuthCodeSchema,
  AddMcpServerSchema,
  RemoveMcpServerSchema,
  TrustFolderSchema,
  UntrustFolderSchema,
  ScheduledTasksRequestSchema,
  ScheduledTaskActionSchema,
  SetSchedulerEnabledSchema,
  SetPromptEvaluatorSchema,
  SetPromptEvaluatorSkipPatternSchema,
  SetChroxyContextHintSchema,
  SetSessionPreambleSchema,
  SkillActivateSchema,
  SkillDeactivateSchema,
  SkillTrustAcceptSchema,
  SkillTrustGrantSchema,
  PermissionResponseSchema,
  GetPermissionInputSchema,
  ListSessionsSchema,
  SwitchSessionSchema,
  CreateSessionSchema,
  DestroySessionSchema,
  RenameSessionSchema,
  RegisterPushTokenSchema,
  NotificationPrefsGetSchema,
  NotificationPrefsSetSchema,
  UserQuestionResponseSchema,
  ListDirectorySchema,
  CheckGitRepoSchema,
  BrowseFilesSchema,
  ReadFileSchema,
  WriteFileSchema,
  AppendMemorySchema,
  MemoryReadSchema,
  McpResourceReadSchema,
  ListFilesSchema,
  ListSymbolsSchema,
  ResolveSymbolSchema,
  SearchContentSchema,
  FindReferencesSchema,
  ListSlashCommandsSchema,
  ListAgentsSchema,
  GetAgentDetailSchema,
  RequestFullHistorySchema,
  RequestSessionContextSchema,
  GetDiffSchema,
  GitStatusSchema,
  GitBranchesSchema,
  GitStageSchema,
  GitUnstageSchema,
  GitCommitSchema,
  GitCreatePrSchema,
  ResumeBudgetSchema,
  ListCheckpointsSchema,
  RestoreCheckpointSchema,
  CreateCheckpointSchema,
  DeleteCheckpointSchema,
  CloseDevPreviewSchema,
  OpenDevPreviewSchema,
  LaunchWebTaskSchema,
  ListWebTasksSchema,
  TeleportWebTaskSchema,
  ListConversationsSchema,
  ResumeConversationSchema,
  SearchConversationsSchema,
  RequestConversationTranscriptSchema,
  RequestCostSummarySchema,
  SubscribeSessionsSchema,
  UnsubscribeSessionsSchema,
  TerminalSubscribeSchema,
  TerminalUnsubscribeSchema,
  TerminalResizeSchema,
  TerminalInputSchema,
  TerminalResyncSchema,
  ClientVisibleSchema,
  ClaimPrimarySchema,
  ListProvidersSchema,
  ByokGetCredentialsStatusSchema,
  ByokSetCredentialsSchema,
  ByokClearCredentialsSchema,
  GetCredentialsStatusSchema,
  SetCredentialSchema,
  ProviderConnectSchema,
  ProviderDisconnectSchema,
  ProviderConnectionStatusSchema,
  DeleteCredentialSchema,
  TestCredentialSchema,
  ListSkillsSchema,
  ListReposSchema,
  AddRepoSchema,
  RemoveRepoSchema,
  SessionPresetGetSchema,
  SessionPresetSetSchema,
  SessionPresetApproveSchema,
  SessionPresetRevokeSchema,
  RevokeTokenSchema,
  PrincipalAdminGrantSchema,
  PrincipalAdminListSchema,
  PrincipalAdminRevokeSchema,
  PrincipalAdminDisableSchema,
  PrincipalAdminEnableSchema,
  PrincipalSubscribeSchema,
  PrincipalUnsubscribeSchema,
  PrincipalEventsReadSchema,
  PrincipalPendingPermissionsSchema,
  PrincipalSessionsSnapshotSchema,
  DaemonUpdateActionSchema,
  QueryPermissionAuditSchema,
  ExtensionMessageSchema,
  CreateEnvironmentSchema,
  ListEnvironmentsSchema,
  DestroyEnvironmentSchema,
  ListFailedRestoresSchema,
  RetryFailedRestoreSchema,
  GetFailedRestoreHistorySchema,
  FailedRestoreActionSchema,
  FailedRestoreNewThreadSchema,
  ListArchivedSessionsSchema,
  GetArchivedSessionHistorySchema,
  DeleteArchivedSessionSchema,
  RestoreArchivedSessionSchema,
  SetSessionArchivePolicySchema,
  GetEnvironmentSchema,
  EvaluateDraftSchema,
  HostStatusRequestSchema,
  RunnerStatusRequestSchema,
  ContainersStatusRequestSchema,
  RepoRuntimeConfigRequestSchema,
  ByokPoolStatusRequestSchema,
  HostPruneStatusRequestSchema,
  SimulatorStatusRequestSchema,
  EmulatorStatusRequestSchema,
  WslStatusRequestSchema,
  IntegrationStatusRequestSchema,
  SkillsInventoryRequestSchema,
  SessionPrStatusRequestSchema,
  SessionPrThreadsRequestSchema,
  MailboxStatusRequestSchema,
  ExternalSessionsRequestSchema,
  RepoEventsRequestSchema,
  GithubWebhookConfigRequestSchema,
  GithubWebhookSetSecretSchema,
  GithubWebhookClearSecretSchema,
  IntegrationActionSchema,
  ContainersActionSchema,
  ByokPoolActionSchema,
  HostPruneActionSchema,
  SimulatorActionSchema,
  EmulatorActionSchema,
  WslActionSchema,
  SummarizeSessionSchema,
  OrchestrationRunsRequestSchema,
  OrchestrationRunDetailRequestSchema,
  OrchestrationRunStartSchema,
  OrchestrationGateResponseSchema,
  OrchestrationRunActionSchema,
  OrchestrationRunAnnotateSchema,
  PairApproveSchema,
  PairDenySchema,
])

// -- Inferred TypeScript types --

export type AuthMessage = z.infer<typeof AuthSchema>
export type PairMessage = z.infer<typeof PairSchema>
export type PairRequestMessage = z.infer<typeof PairRequestSchema>
export type PairApproveMessage = z.infer<typeof PairApproveSchema>
export type PairDenyMessage = z.infer<typeof PairDenySchema>
export type InputMessage = z.infer<typeof InputSchema>
export type InputStatusQueryMessage = z.infer<typeof InputStatusQuerySchema>
export type InterruptMessage = z.infer<typeof InterruptSchema>
export type CancelActivityMessage = z.infer<typeof CancelActivitySchema>
export type CancelQueuedMessage = z.infer<typeof CancelQueuedSchema>
export type SetModelMessage = z.infer<typeof SetModelSchema>
export type SetPermissionModeMessage = z.infer<typeof SetPermissionModeSchema>
export type SetPermissionRulesMessage = z.infer<typeof SetPermissionRulesSchema>
export type SetMcpServerEnabledMessage = z.infer<typeof SetMcpServerEnabledSchema>
export type SubmitMcpAuthCodeMessage = z.infer<typeof SubmitMcpAuthCodeSchema>
export type AddMcpServerMessage = z.infer<typeof AddMcpServerSchema>
export type RemoveMcpServerMessage = z.infer<typeof RemoveMcpServerSchema>
export type TrustFolderMessage = z.infer<typeof TrustFolderSchema>
export type UntrustFolderMessage = z.infer<typeof UntrustFolderSchema>
// #6871 — scheduled-tasks panel.
export type ScheduledTasksRequestMessage = z.infer<typeof ScheduledTasksRequestSchema>
export type ScheduledTaskActionMessage = z.infer<typeof ScheduledTaskActionSchema>
export type ScheduledTaskInput = z.infer<typeof ScheduledTaskInputSchema>
export type SetSchedulerEnabledMessage = z.infer<typeof SetSchedulerEnabledSchema>
export type McpConfigScope = z.infer<typeof McpConfigScopeSchema>
export type PermissionResponseMessage = z.infer<typeof PermissionResponseSchema>
export type GetPermissionInputMessage = z.infer<typeof GetPermissionInputSchema>
export type DaemonUpdateActionMessage = z.infer<typeof DaemonUpdateActionSchema>
export type ExtensionMessage = z.infer<typeof ExtensionMessageSchema>
export type HostStatusRequestMessage = z.infer<typeof HostStatusRequestSchema>
export type RunnerStatusRequestMessage = z.infer<typeof RunnerStatusRequestSchema>
export type ContainersStatusRequestMessage = z.infer<typeof ContainersStatusRequestSchema>
export type RepoRuntimeConfigRequestMessage = z.infer<typeof RepoRuntimeConfigRequestSchema>
export type ByokPoolStatusRequestMessage = z.infer<typeof ByokPoolStatusRequestSchema>
export type HostPruneStatusRequestMessage = z.infer<typeof HostPruneStatusRequestSchema>
export type SimulatorStatusRequestMessage = z.infer<typeof SimulatorStatusRequestSchema>
export type EmulatorStatusRequestMessage = z.infer<typeof EmulatorStatusRequestSchema>
export type WslStatusRequestMessage = z.infer<typeof WslStatusRequestSchema>
export type IntegrationStatusRequestMessage = z.infer<typeof IntegrationStatusRequestSchema>
export type SkillsInventoryRequestMessage = z.infer<typeof SkillsInventoryRequestSchema>
export type SessionPrStatusRequestMessage = z.infer<typeof SessionPrStatusRequestSchema>
export type SessionPrThreadsRequestMessage = z.infer<typeof SessionPrThreadsRequestSchema>
export type MailboxStatusRequestMessage = z.infer<typeof MailboxStatusRequestSchema>
export type ExternalSessionsRequestMessage = z.infer<typeof ExternalSessionsRequestSchema>
export type RepoEventsRequestMessage = z.infer<typeof RepoEventsRequestSchema>
export type GithubWebhookConfigRequestMessage = z.infer<typeof GithubWebhookConfigRequestSchema>
export type GithubWebhookSetSecretMessage = z.infer<typeof GithubWebhookSetSecretSchema>
export type GithubWebhookClearSecretMessage = z.infer<typeof GithubWebhookClearSecretSchema>
export type IntegrationActionMessage = z.infer<typeof IntegrationActionSchema>
export type ContainersActionMessage = z.infer<typeof ContainersActionSchema>
export type ByokPoolActionMessage = z.infer<typeof ByokPoolActionSchema>
export type HostPruneActionMessage = z.infer<typeof HostPruneActionSchema>
export type SimulatorActionMessage = z.infer<typeof SimulatorActionSchema>
export type EmulatorActionMessage = z.infer<typeof EmulatorActionSchema>
export type WslActionMessage = z.infer<typeof WslActionSchema>
export type SummarizeSessionMessage = z.infer<typeof SummarizeSessionSchema>
export type OrchestrationRunsRequestMessage = z.infer<typeof OrchestrationRunsRequestSchema>
export type OrchestrationRunDetailRequestMessage = z.infer<typeof OrchestrationRunDetailRequestSchema>
export type OrchestrationRunStartMessage = z.infer<typeof OrchestrationRunStartSchema>
export type OrchestrationGateResponseMessage = z.infer<typeof OrchestrationGateResponseSchema>
export type OrchestrationRunActionMessage = z.infer<typeof OrchestrationRunActionSchema>
export type OrchestrationRunAnnotateMessage = z.infer<typeof OrchestrationRunAnnotateSchema>
export type SessionPresetGetMessage = z.infer<typeof SessionPresetGetSchema>
export type SessionPresetSetMessage = z.infer<typeof SessionPresetSetSchema>
export type SessionPresetApproveMessage = z.infer<typeof SessionPresetApproveSchema>
export type SessionPresetRevokeMessage = z.infer<typeof SessionPresetRevokeSchema>
export type ClaimPrimaryMessage = z.infer<typeof ClaimPrimarySchema>
export type ClientMessage = z.infer<typeof ClientMessageSchema>
export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>
