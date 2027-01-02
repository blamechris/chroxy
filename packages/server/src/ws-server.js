import { execFileWithGitConfigSync } from './git-hardening.js'
import { createServer } from 'http'
import { randomBytes, randomUUID } from 'crypto'
import { WebSocketServer } from 'ws'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { createRequire } from 'module'
import { PagesStore } from './pages-store.js'
import { ShellApprovalStore } from './shell-approval-store.js'
import { finalizeShellCreate } from './handlers/session-handlers.js'
import { decrypt, DIRECTION_CLIENT } from '@chroxy/store-core/crypto'
import { safeTokenCompare } from './token-compare.js'
import { createClientSender } from './ws-client-sender.js'
import { isAuthorityRevoked } from './connection-authority.js'
import { ClientMessageSchema, EncryptedEnvelopeSchema } from './ws-schemas.js'
import { describeSchemaRejection } from './utils/schema-rejection.js'
import { EventNormalizer } from './event-normalizer.js'
import { createFileOps } from './ws-file-ops/index.js'
import { createPermissionHandler } from './ws-permissions.js'
import { setupForwarding } from './ws-forwarding.js'
import { handleSessionMessage, handleCliMessage } from './ws-message-handlers.js'
import { dispatchPolicyFor, isPrincipalClient, frameForPrincipal, principalMaySee, principalPolicyOptsFromCtx, sendPrincipalRefusal, principalMessageType, PRINCIPAL_ALLOWED_MESSAGE_TYPES } from './principal-policy.js'
import { PrincipalSubscriptions } from './principal-subscriptions.js'
import { createPrincipalAuditor } from './principal-audit.js'
import { principalSessionName } from './principal-session-name.js'
import { handleAuthMessage, isLoopbackConnection, handlePairMessage, handlePairRequestMessage, handleKeyExchange, BENIGN_PAIR_WINDOW_MS } from './ws-auth.js'
import { postPairLinkToDiscord } from './discord-pair-delivery.js'
import { EvictionBackoff, evictionBackoffKey } from './eviction-backoff.js'
import { sendPostAuthInfo, replayHistory, flushPostAuthQueue, sendSessionInfo, reseedActiveAgents, resendPendingQuestions, resendPendingPermissionsForSession, sendOutgoingQueueSnapshot, canReceiveStartupRestoreReport, wasClosedForReplayDrainTimeout } from './ws-history.js'
import { createDevicePreferences } from './device-preferences.js'
import { isUserShellEnabled, isIdeFeatureEnabled, isOrchestrationEnabled, DEFAULT_MAX_PAYLOAD_BYTES, DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE, PENDING_CONNECTIONS_PER_SOURCE_RANGE } from './config.js'
import { createHttpHandler } from './http-routes.js'
import { getDashboardBuildId } from './dashboard-build.js'
import { setMcpOAuthCallbackBase } from './byok-mcp-oauth.js'
import { CheckpointManager } from './checkpoint-manager.js'
import { DevPreviewManager } from './dev-preview.js'
import { broadcastEnvironmentList, isBoundClient, isBoundToOtherSession, CONVERSATION_FRAME } from './environments/authority.js'
import { WebTaskManager } from './web-task-manager.js'
import { RateLimiter, getClientIp, getRateLimitKey, LOOPBACK_ADDRESSES } from './rate-limiter.js'
import { isUserShellApprovalRequired } from './config.js'
import { writeShellApprovalInfo, removeShellApprovalInfo } from './shell-approval-info.js'
import { createLogger, addLogListener, removeLogListener, loggableValue } from './logger.js'
import { isPrincipalToken } from './principal-token.js'
import { PermissionAuditLog } from './permission-audit.js'
import { WsBroadcaster } from './ws-broadcaster.js'
import { WsClientManager } from './ws-client-manager.js'
import { terminalMirrorRecipient, canClientSeeWebTask } from './handler-utils.js'
import { frameForBoundClient } from './outgoing-policy.js'
import { captureBearer, bearerStillValid } from './bearer-recheck.js'
import { getProviderDataDirs, getProviderTranscriptSources, resolveDaemonDefaultProvider } from './providers.js'
import { assertCtxShape, buildMessageCtx } from './ws-handler-context.js'
import { isLoopbackHost } from './bind-host.js'
import { getLanIp } from './lan-ip.js'
import { deriveWebhookPayloadUrl } from './github-webhook.js'
import { isLocalOrLanPeer, isLoopbackPeer } from './connection-locality.js'
import { configPath } from './config-dir.js'
import { QuestionRouteMap } from './question-route-map.js'
import { primaryOwnerId } from './utils/push-token-owner.js'

/**
 * How a connection that has not authenticated yet is counted against the
 * pre-auth limits.
 *
 * `local` is true for a request that arrives on a loopback socket with no
 * proxy-family header at all (`isLoopbackPeer`): the local dashboard or CLI.
 * It is decided from the socket and the presence of proxy headers, never from
 * a header value. Local connections are counted outside the server-wide cap
 * and all share one key, so every local process draws on one per-source
 * allowance.
 *
 * `key` is the per-source bucket. For a local connection it is `local`. For
 * every other peer it is `peer:` followed by `getRateLimitKey`, the identity
 * the HTTP and message rate limits already use: the socket address for a
 * direct peer (a LAN device), and for a request from a loopback socket with
 * proxy headers (the cloudflared tunnel) the address in CF-Connecting-IP, else
 * the first X-Forwarded-For entry. The `peer:` prefix keeps a forwarded value
 * from ever naming the local bucket. An IPv6 address is one key per address.
 * @param {import('http').IncomingMessage} req
 * @returns {{ local: boolean, key: string }}
 */
export function preAuthSource(req) {
  if (isLoopbackPeer(req)) return { local: true, key: 'local' }
  return { local: false, key: `peer:${getRateLimitKey(req?.socket?.remoteAddress || '', req)}` }
}

/**
 * The per-source share a WsServer applies: a whole number in the configured
 * range, else the default (with a warning when a value was given).
 * @param {unknown} value
 * @returns {number}
 */
export function resolvePendingConnectionsPerSource(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE
  const { min, max } = PENDING_CONNECTIONS_PER_SOURCE_RANGE
  if (Number.isInteger(value) && value >= min && value <= max) return value
  const shown = typeof value === 'number' ? String(value) : loggableValue(value)
  log.warn(`maxPendingConnectionsPerSource ${shown} is not a whole number from ${min} to ${max}; using ${DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE}`)
  return DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE
}

// One log line per this many milliseconds for refused upgrades; the ones in
// between are counted and reported in the next line.
const PREAUTH_REFUSAL_LOG_INTERVAL_MS = 10_000

// What a connection may send before it authenticates: login and pairing frames
// are a few KB at most. The largest a real client sends is an auth carrying its
// history-cursor map, about 4 KB at 64 cursors (MAX_CLIENT_HISTORY_CURSORS in
// store-core, MAX_HISTORY_CURSORS in ws-auth.js). The auth schema's own maximum
// can exceed PRE_AUTH_MAX_FRAME_BYTES; the cap wins by design. A pair_request
// connection waits for approval without sending and is closed by the auth
// timeout like any other connection that has not authenticated. An over-size
// frame, or more frames than the allowance in a window, closes the connection
// before the frame is parsed. Authenticated connections keep the general limits.
export const PRE_AUTH_MAX_FRAME_BYTES = 64 * 1024
export const PRE_AUTH_FRAME_WINDOW_MS = 10_000
export const PRE_AUTH_MAX_FRAMES_PER_WINDOW = 20
// Chunks the receiver may hold for one incomplete frame before login. A login
// frame arrives in a few chunks; ws's general default is 262,144.
export const PRE_AUTH_MAX_BUFFERED_CHUNKS = 1024
// How long a connection that has not authenticated has to finish a closing
// handshake the server started, before its socket is dropped.
export const PRE_AUTH_CLOSE_GRACE_MS = 1000
const AUTH_TIMEOUT_MS = 10_000

// The installed ws version, read from its package.json. This read is optional:
// if it fails the version stays unknown and the receiver is never rewound. The
// image smoke test resolves ws through the static import above; it cannot load
// a JSON subpath with import(), so the read goes through a named require.
const requireFromServer = createRequire(import.meta.url)
let wsVersion = 'unknown'
try { wsVersion = requireFromServer('ws/package.json').version } catch { /* no package.json export */ }

// ws Receiver states (lib/receiver.js) that dropBeforeLogin relies on. They are
// internal, so the receiver is only rewound on a ws release whose numbering has
// been checked; elsewhere a drop falls back to the payload caps and terminate.
// package.json pins one of these releases exactly.
const RECEIVER_STATES_CHECKED_FOR = new Set(['8.23.1', '8.23.4'])
const RECEIVER_GET_INFO = 0
const RECEIVER_INFLATING = 5
const RECEIVER_DEFER_EVENT = 6
const CLOSE_OPCODE = 0x08

/** Whether `receiver` has the fields dropBeforeLogin uses to discard input. */
function receiverCanDiscard(receiver) {
  return RECEIVER_STATES_CHECKED_FOR.has(wsVersion) && Boolean(receiver) && Array.isArray(receiver._buffers) && Number.isFinite(receiver._bufferedBytes) &&
    typeof receiver._loop === 'boolean' && Number.isFinite(receiver._opcode) && Number.isFinite(receiver._state)
}

const droppedBeforeLogin = new WeakSet()

/**
 * Drop the socket of a connection that has never logged in, and discard what
 * ws has read from it but not yet parsed. The receiver is put in the state ws
 * itself uses after a close frame, in which every further write is discarded
 * unparsed; a message being inflated may finish once. The payload caps go to 1
 * byte (ws treats 0 as unlimited) so an inflation in progress stops at its
 * next chunk.
 */
function dropBeforeLogin(ws) {
  droppedBeforeLogin.add(ws)
  const receiver = ws._receiver
  if (receiverCanDiscard(receiver)) {
    receiver._buffers.length = 0
    receiver._bufferedBytes = 0
    receiver._loop = false
    receiver._opcode = CLOSE_OPCODE
    if (receiver._state !== RECEIVER_INFLATING && receiver._state !== RECEIVER_DEFER_EVENT) receiver._state = RECEIVER_GET_INFO
  }
  if (receiver && Number.isFinite(receiver._maxPayload)) receiver._maxPayload = 1
  const deflate = ws._extensions?.['permessage-deflate']
  if (deflate && Number.isFinite(deflate._maxPayload)) deflate._maxPayload = 1
  try { ws.terminate() } catch { /* already gone */ }
}

const boundedCloses = new WeakSet()

/**
 * Bound the closing handshake of a connection that has never logged in: its
 * socket is dropped if the handshake has not finished within
 * PRE_AUTH_CLOSE_GRACE_MS. A frame that arrives meanwhile drops it at once
 * (see the connection handler). Idempotent; nothing to do once closed.
 */
function boundCloseBeforeLogin(ws) {
  if (ws.readyState === 3 || boundedCloses.has(ws)) return
  boundedCloses.add(ws)
  const timer = setTimeout(() => dropBeforeLogin(ws), PRE_AUTH_CLOSE_GRACE_MS)
  timer.unref()
  ws.once('close', () => clearTimeout(timer))
}

/** Close a connection that has never logged in, with the bounded handshake above. */
function closeBeforeLogin(ws, code, reason) {
  boundCloseBeforeLogin(ws)
  ws.close(code, reason)
}

/** Byte length of a `ws` message payload (Buffer, ArrayBuffer, Buffer[] or string). */
function rawByteLength(raw) {
  if (typeof raw === 'string') return Buffer.byteLength(raw)
  if (Array.isArray(raw)) return raw.reduce((n, b) => n + b.length, 0)
  return raw.byteLength ?? raw.length ?? 0
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'))

export function sanitizeErrorMessage(err) {
  const safeMessages = {
    INVALID_MESSAGE: 'Message validation failed',
    SESSION_NOT_FOUND: 'Session not found',
    PERMISSION_DENIED: 'Permission denied',
  }
  if (err && err.code && safeMessages[err.code]) {
    return safeMessages[err.code]
  }
  return 'An internal error occurred'
}

/**
 * Resolve the per-IP rate-limit config for GET /diagnostics (#3737).
 *
 * Override precedence:
 *   1. Constructor opt `diagnosticsRateLimit` — full RateLimiter options
 *      object `{ windowMs, maxMessages, burst }`. Used by tests.
 *   2. `CHROXY_DIAGNOSTICS_RATE_LIMIT` env var — a single positive integer
 *      sets `maxMessages`; burst defaults to `Math.max(1, Math.floor(N/3))`.
 *   3. Defaults — 12 req/min + 4 burst (half of /permission since the cost
 *      is comparable but legitimate use is diagnostic, not interactive).
 *
 * Invalid env values (NaN, non-integer, < 1) silently fall through to
 * defaults. Sub-integer values like `0.5` are rejected outright rather
 * than truncated, because Math.trunc(0.5) = 0 and RateLimiter treats
 * `maxMessages: 0` as "use default" via `||`, which would *raise* the
 * limit instead of restoring it.
 *
 * @param {object|null} overrideOpts
 * @returns {{ windowMs: number, maxMessages: number, burst: number }}
 */
export function resolveDiagnosticsRateLimit(overrideOpts) {
  if (overrideOpts && typeof overrideOpts === 'object') return overrideOpts
  const raw = process.env.CHROXY_DIAGNOSTICS_RATE_LIMIT
  if (raw != null && raw !== '') {
    const n = Number(raw)
    if (Number.isInteger(n) && n >= 1) {
      return {
        windowMs: 60_000,
        maxMessages: n,
        burst: Math.max(1, Math.floor(n / 3)),
      }
    }
  }
  return { windowMs: 60_000, maxMessages: 12, burst: 4 }
}

/**
 * Parse a duration value coming from a `CHROXY_DEVICE_PREFS_*_MS` env var.
 * Accepts:
 *   - a non-negative numeric string → that many milliseconds (fractional
 *     values are floored, e.g. `"1.9"` → 1)
 *   - `"0"` → 0 (the literal zero; callers decide what 0 means — the
 *     device-preferences `prune()` treats `maxAgeMs === 0` as "no age
 *     cap", so setting `CHROXY_DEVICE_PREFS_MAX_AGE_MS=0` disables the
 *     hard age cap rather than evicting every entry)
 *   - empty / null / non-numeric → fall back to `defaultMs`
 *
 * Negative numbers are silently coerced to the default so a typo can't
 * disable the prune by making `now - updatedAt > -1` always true.
 *
 * @param {string|undefined|null} raw
 * @param {number} defaultMs
 * @returns {number}
 */
export function parseDevicePrefsDuration(raw, defaultMs) {
  if (raw == null || raw === '') return defaultMs
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return defaultMs
  return Math.floor(n)
}

const SERVER_VERSION = packageJson.version
const log = createLogger('ws')

/**
 * Protocol version — controls client/server compatibility negotiation.
 *
 * BUMP POLICY (Option B — breaking changes only):
 *
 *   - DO NOT bump for additive changes (new message types, new optional fields).
 *     Clients already ignore unknown message types with a console.warn when
 *     serverProtocolVersion > clientProtocolVersion.
 *
 *   - DO bump (increment by 1) for breaking changes:
 *       * Removing or renaming an existing message type
 *       * Changing the shape of an existing message (renaming/removing fields,
 *         changing field types, making optional fields required)
 *       * Changing auth handshake semantics
 *
 *   - When bumping, update PROTOCOL_CHANGELOG below and coordinate with
 *     CLIENT_PROTOCOL_VERSION in:
 *       * packages/app/src/store/message-handler.ts
 *       * packages/dashboard/src/store/message-handler.ts
 *
 *   - If a bump would break old clients, consider whether MIN_PROTOCOL_VERSION
 *     should also increase (rejecting clients that cannot speak the new protocol).
 *
 * See also: #1058 (enforce MIN_PROTOCOL_VERSION during auth)
 */
export const SERVER_PROTOCOL_VERSION = 2
/** Minimum protocol version this server can speak */
export const MIN_PROTOCOL_VERSION = 1
/**
 * Minimum protocol version for structured tunnel-warming/ready status
 * broadcasts (#2849). v1 clients don't know how to render the `phase`
 * field and would mis-render it as a chat message — they are simply
 * excluded from these broadcasts rather than served a phase-less
 * fallback (which would reintroduce the mis-render).
 */
export const TUNNEL_STATUS_MIN_PROTOCOL_VERSION = 2

/**
 * PROTOCOL_CHANGELOG
 *
 * v1 (initial) — baseline message set: auth, auth_ok, message, assistant,
 *   result, raw_output, model_changed, permission_request, tool_use, etc.
 *   All subsequent additive message types (e.g. plan_started, plan_ready,
 *   models_updated, client_focus_changed, message_queued, message_dequeued)
 *   do NOT bump the version per the breaking-changes-only policy above.
 *
 * v2 (#2849) — `server_status` gained a structured `phase` field
 *   ('tunnel_warming' | 'ready') that v1 dashboards don't know how to
 *   render (they only read `msg.message` and push the payload as a
 *   chat system message). The structured broadcasts are gated to
 *   clients that advertised v2+ at auth time; v1 clients no longer
 *   receive tunnel warming / ready status at all. Gating happens at
 *   the broadcast site in server-cli.js via
 *   WsServer.broadcastMinProtocolVersion (see
 *   TUNNEL_STATUS_MIN_PROTOCOL_VERSION).
 */

/** Cached latest version from npm registry (null if unavailable) */
let _latestVersionCache = { version: null, checkedAt: 0 }
const VERSION_CHECK_TTL = 3600_000 // 1 hour

// #7053: how long the panic-revoke ack waits on its durable-write persist before
// reporting the outcome as UNKNOWN. Long enough that a slow-but-working fsync or
// keychain call still reports the truthful result, short enough that an operator
// who just hit the panic button is not left staring at nothing. Overridable per
// instance via `_revokeAckTimeoutMs` (tests use a few ms).
const REVOKE_ACK_TIMEOUT_MS = 10_000

// #5555.6 — keepalive sweep cadence. Previously 30s, which (with the
// two-phase mark-then-terminate cycle) held a zombie client up to ~60s — ~6×
// longer than a client holds a zombie server (15s ping + 5s pong timeout =
// 20s). We now (1) treat ANY inbound frame as proof of life (the client's own
// 15s heartbeat ping suffices — see ws.on('message')), and (2) drop the sweep
// to 15s so a client that goes truly silent is detected in 15–30s, ~2× the
// client cadence. The server's own ws.ping() still fires each sweep to hold
// Cloudflare / mobile-OS idle timeouts open for clients that don't initiate.
export const KEEPALIVE_SWEEP_MS = 15_000

// Application close code sent when a connection's credential stops being valid
// (the pairing token was revoked, expired or evicted). Distinct from the
// protocol-level 1008 so a client re-pairs instead of retrying the dead token.
export const WS_CLOSE_CREDENTIAL_INVALID = 4401

// The revoke acknowledgement's error codes (the only errors a stripped connection still gets).
const REVOKE_NOTICE_ERROR_CODES = new Set(['REVOKE_NOT_DURABLE', 'REVOKE_DURABILITY_UNKNOWN'])

// Frames that belong to the authentication handshake and are never withheld.
const AUTH_FLOW_FRAME_TYPES = new Set([
  'auth_ok', 'auth_fail', 'key_exchange_ok', 'pair_fail', 'pair_result',
  'pair_request_pending', 'pair_request_ack',
])

async function checkLatestVersion(packageName) {
  const now = Date.now()
  if (_latestVersionCache.checkedAt > 0 && (now - _latestVersionCache.checkedAt) < VERSION_CHECK_TTL) {
    return _latestVersionCache.version
  }
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' },
      })
      clearTimeout(timeout)
      if (res.ok) {
        const data = await res.json()
        if (data.version) {
          _latestVersionCache = { version: data.version, checkedAt: now }
          return data.version
        }
      }
    } finally {
      clearTimeout(timeout)
    }
  } catch {
    // npm registry unreachable or package not published — expected
  }
  _latestVersionCache = { version: null, checkedAt: now }
  return null
}

function getGitInfo() {
  try {
    const commit = execFileWithGitConfigSync('git', ['rev-parse', '--short', 'HEAD'], { stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim()
    const branch = execFileWithGitConfigSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim()
    return { commit, branch }
  } catch {
    return { commit: 'unknown', branch: 'unknown' }
  }
}

/**
 * Determine if request is served over HTTPS (tunnel or reverse proxy).
 */
function _isSecureRequest(req) {
  const proto = req.headers['x-forwarded-proto']
  return proto === 'https'
}

/**
 * WebSocket server that bridges the phone client to the backend.
 *
 * Supports two modes:
 *   - Multi-session (sessionManager): multiple concurrent CliSession instances
 *   - Single CLI (cliSession): headless `claude -p` with structured JSON (legacy)
 *
 * Protocol (JSON messages over WebSocket):
 *
 * Client -> Server:
 *   { type: 'auth',      token: '...', deviceInfo? }   — authenticate (deviceInfo: { deviceId, deviceName, deviceType, platform })
 *   { type: 'input',     data: '...' }               — send text to active session
 *   { type: 'input_status_query', sessionId, requests: [{ clientMessageId, attempt? }] } — #10357 pull retained final input_ack for this credential, at most 64 ids; a still-pending owned record replies when admission settles
 *   { type: 'interrupt' }                             — interrupt active session (also cancels the WHOLE outgoing queue)
 *   { type: 'cancel_queued', clientMessageId, sessionId? } — cancel ONE queued send-while-busy follow-up (#5943); server emits message_dequeued(reason: 'cancelled')
 *   { type: 'set_model', model: '...' }              — change model on active session
 *   { type: 'set_permission_mode', mode: '...', confirmed? } — change permission mode (confirmed: true required for 'auto')
 *   { type: 'permission_response', requestId, decision, scope? } — respond to permission prompt; `scope: 'session'` beside `allow` labels an "Allow for Session" answer (#8517: a label only, shown on permission_resolved and in the journal; the session rule is a separate set_permission_rules)
 *   { type: 'list_sessions', requestId? }             — request the visible session roster
 *   { type: 'switch_session', sessionId }             — switch to a different session
 *   { type: 'create_session', name?, cwd?, provider?, agentCommId? } — create a new session
 *   { type: 'destroy_session', sessionId }            — destroy a session
 *   { type: 'rename_session', sessionId, name }       — rename a session
 *   { type: 'register_push_token', token }             — register push token for notifications
 *   { type: 'user_question_response', answer }         — respond to AskUserQuestion prompt
 *   { type: 'list_directory', path? }                  — request directory listing for file browser
 *   { type: 'check_git_repo', path, requestId? }       — is path a git repo? (New Session worktree switch, #8972)
 *   { type: 'browse_files', path? }                   — request file/directory listing for file browser
 *   { type: 'read_file', path }                       — request file content for file viewer
 *   { type: 'write_file', path, content }              — write file content (path validated, 5MB limit)
 *   { type: 'memory_read', requestId? }                 — request the effective merged CLAUDE.md memory stack + auto-memory descriptor (#6864, epic #6760); no client-supplied path (server-chosen locations only)
 *   { type: 'mcp_resource_read', server, uri, requestId, sessionId? } — read ONE MCP resource the session's own listing offers (#6975), so the `@`-picker attaches its text; answered by `mcp_resource_content`, only to a client that advertised `mcp_resource_read_v1`; a bound token reads only through its own session
 *   { type: 'list_slash_commands' }                     — request available slash commands
 *   { type: 'list_agents' }                             — request available custom agents
 *   { type: 'get_agent_detail', name, source, sessionId?, requestId? } — request ONE custom agent's definition (#6777); name+source select an entry of the `list_agents` listing, never a path; authorised exactly as `list_agents`
 *   { type: 'request_full_history', sessionId? }         — request full JSONL history for a session
 *   { type: 'key_exchange', publicKey }                  — client's ephemeral X25519 public key (E2E encryption)
 *   { type: 'create_checkpoint', name?, description? }  — create a checkpoint for active session
 *   { type: 'list_checkpoints' }                         — request checkpoint list for active session
 *   { type: 'restore_checkpoint', checkpointId }         — rewind to a checkpoint (creates new session)
 *   { type: 'delete_checkpoint', checkpointId }          — delete a checkpoint
 *   { type: 'close_dev_preview', port, sessionId? }     — close a dev server preview tunnel
 *   { type: 'launch_web_task', prompt, cwd? }           — launch a Claude Code Web cloud task
 *   { type: 'list_web_tasks' }                          — request list of web tasks
 *   { type: 'teleport_web_task', taskId }               — pull cloud task into local session
 *   { type: 'ping' }                                    — client heartbeat (server responds with pong)
 *   { type: 'add_repo', path }                          — add a repository path to workspace
 *   { type: 'cli', command }                            — send raw CLI command to active session
 *   { type: 'get_diff', path? }                         — request git diff for working directory
 *   { type: 'git_branches' }                            — request git branch list
 *   { type: 'git_commit', message, files? }             — commit staged/specified files
 *   { type: 'git_create_pr', title, body?, base?, draft? } — push current branch + open a PR via gh (#6876)
 *   { type: 'git_stage', files }                        — stage files for commit
 *   { type: 'git_status' }                              — request git status
 *   { type: 'git_unstage', files }                      — unstage files
 *   { type: 'list_conversations' }                      — request saved conversation list
 *   { type: 'request_conversation_transcript', conversationId, cwd? } — read-only replay of a CLOSED conversation from disk (no provider spawn; #6860)
 *   { type: 'list_files', path? }                       — request file listing for a path
 *   { type: 'list_symbols', path? }                     — request workspace symbol table (#6471, opt-in IDE — features.ide)
 *   { type: 'resolve_symbol', symbol, file? }           — resolve a symbol name to its definition (#6475, opt-in IDE — features.ide)
 *   { type: 'search_content', query, path? }            — find-in-project content grep (#6474, opt-in IDE — features.ide)
 *   { type: 'find_references', symbol, file? }           — find-all-references word-boundary grep (#6477, opt-in IDE — features.ide)
 *   { type: 'list_providers' }                          — request available provider list
 *   { type: 'list_repos' }                              — request workspace repository list
 *   { type: 'list_skills' }                             — request active skills list
 *   { type: 'pair', pairingCode }                       — pair with another device via pairing code
 *   { type: 'query_permission_audit', last? }           — query permission audit log
 *   { type: 'remove_repo', path }                       — remove a repository path from workspace
 *   { type: 'request_cost_summary' }                    — request cost summary for current session
 *   { type: 'request_session_context', sessionId? }     — request session context (cwd, conversation, etc.)
 *   { type: 'resume_budget' }                           — resume after budget exceeded
 *   { type: 'resume_conversation', conversationId }     — resume a saved conversation
 *   { type: 'search_conversations', query }             — search saved conversations
 *   { type: 'subscribe_sessions', sessionIds, requestId? } — subscribe to session events
 *   { type: 'unsubscribe_sessions' }                    — unsubscribe from session discovery
 *   { type: 'terminal_subscribe', sessionId }           — #5835 opt IN to a session's live PTY mirror (terminal_output); only opted-in clients receive raw bytes
 *   { type: 'terminal_unsubscribe', sessionId }         — #5835 opt OUT of a session's live PTY mirror
 *   { type: 'terminal_resize', sessionId, cols, rows }  — #5835 Phase 2 request to resize the live claude-tui PTY; applied only for the session's primary owner (or an unclaimed session), then broadcast back as terminal_size
 *   { type: 'terminal_input', sessionId, data }         — #5835 Phase 3 raw keystrokes → live claude-tui PTY (true remote control); authority mirrors `input` (bound-session check + single-driver primary gate; an observer's keystroke is rejected with input_conflict)
 *   { type: 'set_thinking_level', level }               — set the reasoning level; `level: null` CLEARS the session's override back to the provider/model default with no roster check (#7786). Otherwise the accepted values are whatever the session's ACTIVE MODEL advertises (`reasoningLevels`), falling back to the Claude triple for a model row that carries none (#7730)
 *   { type: 'set_permission_rules', rules, sessionId }  — set per-session auto-approval rules
 *   { type: 'set_mcp_server_enabled', server, enabled, sessionId?, requestId? } — #6824 runtime park/unpark of an ALREADY-CONFIGURED MCP server (BYOK lane; own-session gate)
 *   { type: 'submit_mcp_auth_code', server, code, sessionId?, requestId? } — #6822 submit a pasted OAuth authorization code for a remote MCP server (BYOK lane)
 *   { type: 'add_mcp_server', name, config, scope?, sessionId?, requestId? } — #6974 ADD an MCP server, persisting it to the user's MCP config (BYOK lane; STRICT-PRIMARY gate — any non-primary token is rejected, since a configured server is a command this machine will spawn; #7001)
 *   { type: 'remove_mcp_server', name, scope?, sessionId?, requestId? } — #6974 permanently REMOVE a configured MCP server from the user's MCP config (BYOK lane; same strict-primary gate)
 *   { type: 'provider_connect', provider: 'openrouter', apiKey, requestId? } — validate an OpenRouter key against OpenRouter, store it (credential store, never config.json), write the OpenRouter providers.anthropicCompatible entry, and register the provider live (#9579). The key is never echoed or logged. PRIMARY-ONLY (primary token, not paired, not session-bound, no principal; others get PROVIDER_CONNECT_FORBIDDEN). Reply: provider_connection, or error PROVIDER_KEY_REJECTED / PROVIDER_NO_CREDIT / PROVIDER_UNREACHABLE / PROVIDER_CONNECT_FAILED / INVALID_REQUEST. Not broadcast
 *   { type: 'provider_disconnect', provider: 'openrouter', requestId? } — remove the OpenRouter config entry, stored key and live registration (same gate and reply as provider_connect; errors PROVIDER_DISCONNECT_FAILED)
 *   { type: 'provider_connection_status', provider: 'openrouter', requestId? } — is OpenRouter connected (same gate and reply; value-free)
 *   { type: 'trust_folder', sessionId, digest, copyDigest?, target?: 'main', requestId? } — trust the folder of a session so its project settings (.mcp.json, .claude/settings.json, CLAUDE.md, agents, skills, commands) load; the folder comes from the server's session record, never from the message. `digest` is the one from the folder_trust_state the owner reviewed: the daemon rescans and refuses (FOLDER_TRUST_CHANGED, or FOLDER_TRUST_UNTRUSTABLE for a folder that cannot be fully reviewed) when it differs. Tied to the exact content of the listed files: any change makes the folder untrusted again. PRIMARY-ONLY (primary token, not session-bound, no agent principal; others get FOLDER_TRUST_FORBIDDEN). Reply: folder_trust_result, then folder_trust_state to the folder and its linked-copy sessions; target main is derived from the session worktree proof
 *   { type: 'untrust_folder', sessionId, scope?: 'copy'|'main', target?: 'main', requestId? } — stop trusting the folder of a session (same gate and reply as trust_folder); omitted scope or copy removes direct approval and denies a proved worktree atomically; main revokes only its server-derived main folder
 *   { type: 'scheduled_tasks_request', requestId? }     — #6871 read the standing scheduled-task registry + the scheduler gate state (host-level: a pairing-BOUND client is rejected)
 *   { type: 'scheduled_task_action', action, taskId?, handle?, task?, requestId? } — #6871 create/update/pause/resume/delete a scheduled task, or (#7079) `discard_unreadable` a load-refused stored entry by its opaque server-derived `handle` (UNBOUND-STRICT-PRIMARY gate — a scheduled task makes this machine run an agent session unattended; a pairing-BOUND client is rejected even if it is primary, #7025)
 *   { type: 'set_scheduler_enabled', enabled, requestId? } — #6871 flip the PERSISTED global scheduled-execution gate (features.scheduler); same unbound-strict-primary gate, and a daemon restart is required for it to take effect (reported as scheduler.restartRequired)
 *   { type: 'daemon_update_action', action: 'restart-now'|'postpone', target, confirmBusy?, requestId? } — #8331 apply or hold off the update the idle-only auto-deploy has queued for the daily daemon (STRICT-PRIMARY + UNBOUND gate — restarting kills every live session; a pairing or bound client gets daemon_update_action_result{code:NOT_AUTHORIZED} and nothing is written). restart-now with busy sessions and no confirmBusy replies daemon_update_confirm_required instead of writing
 *   { type: 'principal_admin_grant', label, scope, sessionIds?, cwdRoots?, ttlMs?, requestId? } | { type: 'principal_admin_list', requestId? } | { type: 'principal_admin_revoke', principalId?, label?, requestId? } | { type: 'principal_admin_disable', all?: true, label?, requestId? } | { type: 'principal_admin_enable', all?: true, label?, requestId? } — #9116 agent-principal management (S11 adds the kill switch pair: disable persists a flag in the config dir and closes the affected principals' connections 4401; enable is explicit and refused while the audit log is unwritable) (STRICT-PRIMARY + UNBOUND + loopback-only; refused to bound clients and principals at dispatch). grant creates only Watch (observe) sign-ins; reply is principal_admin_result
 *   { type: 'principal_subscribe', requestId, sessionIds[], cursors?[{ sessionId, journalId, seq }] } | { type: 'principal_unsubscribe', requestId?, sessionIds? } | { type: 'principal_events_read', requestId, sessionId, cursor?, limit? } — #9118 (S3 of #9112) the agent principal's journal read path (observe tier; every session id must be granted or the whole request is refused scope_denied); refused to every client that is not a principal; replies are principal_subscribed / principal_event / principal_live_fence / principal_gap / principal_events_page
 *   { type: 'principal_pending_permissions', requestId, sessionIds? } — #9119 (S4 of #9112) a read-only snapshot of the permission requests still pending on the principal's granted sessions, from the canonical state of both pipelines (observe tier; every explicit session id must be granted or the whole request is refused scope_denied, indistinguishable from a nonexistent session; omitted = every granted session); refused to every client that is not a principal; grants no decision authority; reply is principal_pending_permissions_result
 *   { type: 'principal_sessions_snapshot', requestId, sessionIds? } — #9120 (S5 of #9112) a read-only roster of the principal's granted sessions: observed status, declared status, handoff blockers, model requested/observed (observe tier; every explicit session id must be granted or the whole request is refused scope_denied, indistinguishable from a nonexistent session; omitted = every granted session); refused to every client that is not a principal; reply is principal_sessions_snapshot_result
 *   { type: 'set_prompt_evaluator', value: boolean, sessionId? } — toggle the per-session promptEvaluator (#3185)
 *   { type: 'set_prompt_evaluator_skip_pattern', value: string|null, sessionId? } — set the per-session evaluator skip-pattern source (#3639)
 *   { type: 'set_chroxy_context_hint', value: boolean, sessionId? } — toggle the per-session Chroxy context hint (#3805)
 *   { type: 'set_session_preamble', value: string, sessionId? } — set the per-session user-authored preamble (#4660)
 *   { type: 'skill_activate', skillName, sessionId?, requestId? }   — activate a manual skill at runtime (#3209)
 *   { type: 'skill_deactivate', skillName, sessionId?, requestId? } — deactivate a manual skill at runtime (#3209)
 *   { type: 'skill_trust_accept', skillName, sessionId?, requestId? } — re-trust a skill after a content-hash mismatch (#3235)
 *   { type: 'skill_trust_grant', skillName, author, scope?, sessionId?, requestId? } — grant community-skill trust (#3297)
 *   { type: 'extension_message', ... }                  — opaque extension payload (passthrough, no server handling)
 *   { type: 'create_environment', name, cwd, image?, ... } — create persistent container environment
 *   { type: 'list_environments' }                       — list all persistent environments
 *   { type: 'destroy_environment', environmentId, force? } — destroy an environment and its container. #7562: REFUSES while sessions are running inside it (environment_error, code ENVIRONMENT_HAS_LIVE_SESSIONS) unless `force: true`, which destroys those sessions cleanly FIRST and then the environment
 *   { type: 'get_environment', environmentId }          — get single environment details
 *   { type: 'list_failed_restores' }                    — #7625 roster of sessions the boot restore could not bring back (BOUND-REFUSED: rows carry cwd, an absolute host path, plus a sibling-session roster — same reasoning as list_environments #7596. Replies with a degraded, schema-valid failed_restores_list carrying refused+code, not an error, so the caller never waits on a reply that never comes)
 *   { type: 'retry_failed_restore', sessionId }         — #7625 re-attempt one parked failed restore (BOUND-REFUSED, at the UNBOUND bar rather than strict primary: the caller supplies a sessionId and nothing else — provider, cwd and every spawn input come from the entry the daemon itself persisted, so there is no caller-chosen binary/argv/env)
 *   { type: 'get_failed_restore_history', sessionId, offset?, limit? } — #8860 read one page (oldest first; limit clamped 1..100, default 50) of a parked failed restore's PRESERVED history, so a session that can never be resumed (e.g. a Codex auto-mode session with no native locator) is still readable. READ-ONLY: resumes, rebuilds and creates nothing, so the native-resume contract is unchanged. BOUND-REFUSED, at least as strict as list_failed_restores — the history is transcript content, more sensitive than the roster's cwd. Replies with a degraded, schema-valid failed_restore_history carrying ok:false+refused+code, not an error
 *   { type: 'failed_restore_new_thread', sessionId, failureId, includeTranscript?, requestId? } — Start a NEW session from a parked failed restore; transcript only on request (default false), predecessor unchanged. BOUND-REFUSED. Replies failed_restore_new_thread_result.
 *   { type: 'failed_restore_action', action: 'acknowledge' | 'discard', sessionId? | targets? | all: true, requestId? } — #9927 acknowledge (stays parked, listed and retryable, but is no longer announced on connect or counted in the startup report; per failure, persisted with its failureId) or discard (history archived first, then the entry dropped; all:true discards only failures that can never succeed, CODEX_NATIVE_LOCATOR_MISSING; a worktree-backed entry is always kept) parked failed restores. BOUND-REFUSED, the UNBOUND bar of retry_failed_restore / delete_archived_session. Exactly one of sessionId / targets (acknowledge only, up to 200 sessionId + failureId pairs) / all:true. Replies with one failed_restore_action_result
 *   { type: 'list_archived_sessions' }                  — provider-neutral session archive: the roster of ended sessions whose chroxy-held history was kept (closed, idle-timed-out, stale at boot, dismissed/expired failed restores). READ-ONLY. BOUND-REFUSED like get_failed_restore_history (rows carry cwd and the names of sibling sessions); replies with a degraded, schema-valid archived_sessions_list carrying refused+code, not an error
 *   { type: 'get_archived_session_history', archiveId, offset?, limit? } — read one page (oldest first; limit clamped 1..100, default 50, ~256 KiB per page) of an archived session's history. READ-ONLY: resumes and creates nothing. BOUND-REFUSED before the archiveId is validated or looked up. archiveId is a server-generated token; only a known one is accepted and no path is ever built from client input
 *   { type: 'delete_archived_session', archiveId? | all: true } — remove one archive record, or all of them. Touches only archive records (no live session, no failed restore). BOUND-REFUSED. Exactly one of archiveId / all:true
 *   { type: 'restore_archived_session', archiveId, mode: 'native' | 'new_thread' } — #8866 continue an archived session, on an explicit request only. native resumes the SAME conversation (the boot / retry recipe) and the record leaves the archive (released, no tombstone); new_thread starts a NEW session in the archived cwd/provider/model (no permissionMode, sandbox, locator or worktree carried; container binding kept or refused) that carries a bounded (32 KiB) transcript of the archived history with its FIRST user message, and the record stays. BOUND-REFUSED before the archiveId is validated or looked up
 *   { type: 'set_session_archive_policy', enabled, maxEntries, maxAgeDays, maxMegabytes, purge?, requestId? } — #8869 replace the archive retention policy of the running daemon (retention re-runs now) and persist it to config. All four fields required and validated like the sessionArchive config block (maxEntries above 1000 is rejected, not clamped); purge:true (delete every existing archive) is only valid with enabled:false. UNBOUND-ONLY (BOUND-REFUSED, the delete_archived_session bar)
 *
 * Server -> Client:
 *   All session-scoped messages include a `sessionId` field for background sync.
 *   Field lists below are PINNED to the protocol schemas by tests/ws-outbound-coverage.test.js (#7107):
 *   every schema-backed line must name every field of its Server*Schema (bar `type` and the
 *   broadcaster-injected `sessionId`) and nothing the schema lacks, and a `?` must be optional in
 *   the schema. Fields a producer sends that the schema does not declare are the checked
 *   ROSTER_FIELDS_SCHEMA_LACKS list in that test. Lines whose type has no schema are unpinned.
 *   { type: 'auth_ok', clientId, serverMode, serverVersion, latestVersion, dashboardBuildId?, serverCommit, cwd, defaultCwd, connectedClients, encryption, protocolVersion, minProtocolVersion, maxProtocolVersion, webFeatures, features, capabilities?, availablePermissionModes?, availablePermissionModesProvider?, resultTimeoutMs, hardTimeoutMs, streamStallTimeoutMs, exposure?, billingCanary?, serverPublicKey?, serverKeySig?, newIdentityKey?, rotationCert? } — auth succeeded (encryption: 'required'|'disabled'; resultTimeoutMs = soft-warning window in ms, hardTimeoutMs = hard-kill window in ms, streamStallTimeoutMs = stream-stall recovery window in ms (0 = disabled) — #3760, #3905, #4477)
 *   { type: 'key_exchange_ok', publicKey, serverKeySig?, newIdentityKey?, rotationCert? }               — server's ephemeral X25519 public key (E2E encryption)
 *   { type: 'auth_bootstrap', providers, slashCommands, agents, defaultProvider?, sessionId?, tunnelUrl?, sessionToken?, credentialConfirmation? } — #5555: connect-time burst folding the provider/slash-command/agent lists so a new client skips its 3-request list_* round trip; tunnelUrl re-advertises the live public URL (sub-item 7)
 *   { type: 'provider_runtime_info', sessionId, provider, binaryVersion, binaryPath?, newerBinary?, rejectedModels?, inputRequiresReady, capabilities, customization, projectInstructions } — #7745/#7835 live provider identity plus bounded customization and instruction-delivery evidence; resent on connect, switch, reconnect and late join, then refreshed on ready
 *   { type: 'tunnel_url_changed', url, previousUrl? } — #5555 (sub-item 7): quick-tunnel recovery rotated the public URL; clients repoint their stored endpoint. Best-effort for tunnel-connected clients (their socket rode the now-dead old tunnel); durable recovery is auth_bootstrap.tunnelUrl on reconnect
 *   { type: 'auth_fail',    reason: '...' }           — auth failed
 *   { type: 'server_mode',  mode: 'cli' }             — which backend mode is active
 *   { type: 'message', messageType, content, tool?, options?, timestamp, code?, subtype?, compactMetadata?, mcpPromptExpansion?, messageId?, attemptedResumeId?, authCause?, stdout?, stderr?, timeoutMs?, retrySafe?, delivery?, kind?, thinkingDurationMs?, thinkingTokens?, thinkingPrecedes?, splits?, historySeq?, notSentReason?, attempt?, supersededByAttempt? }                     — parsed chat message
 *   { type: 'input_ack', sessionId, clientMessageId, status, delivery, retrySafe, retentionExpiresAt?, dedupScope, acceptedAt?, afterQueued?, reason?, message?, context?, attempt? } — #7822 correlated input validation/queue acceptance; never provider completion
 *   { type: 'stream_start', messageId: '...', serverTs?, thinking?, thinkingPrecedes?, clientMessageId? }        — beginning of streaming response; #10324 clientMessageId? names the send this Codex turn answers, only when Codex named the turn's known id
 *   { type: 'stream_delta', messageId, delta, serverTs?, thinking? }         — token-by-token text
 *   { type: 'stream_end', messageId: '...', serverTs?, thinking?, thinkingDurationMs?, thinkingTokens? }        — streaming response complete
 *   { type: 'terminal_output', sessionId, data }       — #5835 live claude-tui PTY mirror (raw, ANSI-intact, coalesced ~50ms); emitted from ws-forwarding.js to clients that opted in via terminal_subscribe; the remote-viewer / authenticity surface
 *   { type: 'terminal_size', sessionId, cols, rows }   — #5835 Phase 2 authoritative live-PTY grid size; sent to a client on terminal_subscribe and broadcast to all terminal subscribers on a primary-driven terminal_resize so observers re-letterbox to the same grid
 *   { type: 'tool_start',   messageId, toolUseId, tool, input, serverName?, timestamp?, historySeq? } — tool invocation (serverName present for MCP tools)
 *   { type: 'tool_input_delta', messageId, toolUseId, partialJson } — #4080/#4081: incremental partial JSON for the streaming tool_use `input`; concatenate per-toolUseId for the live bubble preview
 *   { type: 'tool_result', toolUseId, result, truncated, images?, isError?, terminatedReason?, input?, timestamp?, historySeq? }  — tool result (images: [{mediaType, data}]; #6712 isError flags a failed tool for the error affordance)
 *   { type: 'mcp_servers',  servers: [{ name, status, enabled?, canToggle?, authUrl? }], requestId?, warning? } — configured MCP servers (#6824: enabled + canToggle per-server; BYOK lane sets canToggle:true so clients render the enable/disable toggle; status 'disabled' = parked; #6822: status 'oauth-required' + authUrl surfaces the browser authorization URL a remote server needs; #8561: requestId is present only on the copy sent to the client whose add_mcp_server or remove_mcp_server succeeded, as that request's acknowledgement; #9662: warning is a fixed-text caveat on that same copy when the removal could not be confirmed durable)
 *   { type: 'result', cost?, duration?, usage?, queueLength?, contextOccupancy?, turnOutcome?, interrupted?, endedByStop?, timestamp?, historySeq?, replayed?, clientMessageId?, attempt? }                     — query stats; #8965 replayed:true marks a result the server is replaying from history; #7326 turnOutcome? ('completed'|'truncated'|'refused'|'stopped'|'interrupted'|'stopped_before_output') says how the turn ended, timestamp? is the marker's identity for the marked ones; #10061 interrupted? (the turn was cut off, e.g. a stall) and endedByStop? (a Stop the user asked for ended it) word the background completion notice; #10324 clientMessageId? names the send whose Codex turn completed, only when Codex named its known id; #10362 attempt? is that send's dispatch attempt, so a replayed result clears only the same attempt's delivery note
 *   { type: 'status',       connected: true }         — connection status
 *   { type: 'claude_ready', backgroundTasks?, scheduledWakeup? }                          — Claude Code ready for input
 *   { type: 'model_changed', model: '...' }          — active model updated
 *   { type: 'thinking_level_changed', level: '...', effective?: '...'|null, sessionId? } — #7803 active thinking/reasoning level updated (four senders, one builder in thinking-level-wire.js: ws-history.js's reconnect/tab-switch replay, settings-handlers.js after an accepted set_thinking_level, event-normalizer.js's `ready` burst for the level a fresh codex session booted at, and event-normalizer.js's own entry for a level the session changed or learned). #8700: `effective` is the level the provider reports it applied, sent only by a provider declaring `capabilities.thinkingLevelEffective` (claude-sdk: Claude Code's applied effort); null = not reported yet
 *   { type: 'available_models', models: [...], provider?, defaultModel? } — models the active provider accepts
 *   { type: 'permission_input', requestId, found, tool?, input?, error? } — #6543 (IDE P3 feature B) reply to a `get_permission_input` pull: the FULL secret-redacted tool input for a pending permission (the `permission_request` broadcast truncates `input` at ~10K), so a client can build a per-hunk pre-write diff. `found:false` (+ `error`) when the request is unknown / already resolved / owned by another session — the handler is session-bound (a client only gets input for a permission its session owns).
 *   { type: 'permission_audit_result', entries } — #6772 reply to a `query_permission_audit` pull: recent permission audit entries (mode changes / session-rule changes / allow-deny decisions) matching the query's optional sessionId/auditType/since/limit. Consumed by the dashboard's per-session "Permission history" view.
 *   { type: 'permission_request', requestId, tool, description, input, remainingMs, floored, explicitConsent?, nonDelegable?, toolUseId? } — permission prompt and consent policy; `toolUseId` (#8357) is the provider's id for the tool call, sent on a hook-routed prompt whose payload names it, and is the same id the AskUserQuestion `user_question` carries
 *   { type: 'permission_resolved', decision, requestId?, toolUseId?, reason?, scope?, resolvedBy?, sessionId?, answer?, answers? } — a pending permission prompt was resolved (broadcast so every client drops its card). `requestId` names a tool-permission prompt; `toolUseId` instead names an AskUserQuestion, never both: a superseded one (#8470, decision 'deny', reason 'superseded') or an answered one (#9582, decision 'answered', reason 'answered', with `answer` and, for a multi-question form, `answers`, sent to the session's viewers so every client marks the card answered). `reason` says why (#8374: 'stopped' vs a user deny); `scope: 'session'` marks an "Allow for Session" answer (#8517); `resolvedBy` ({ kind: 'user'|'agent'|'rule'|'timeout'|'auto_mode'|'abort'|'cleared', label? }, #9119) says WHAT resolved it as a class, never a token, client id or device name (`agent`, with the operator's principal label, is reserved for S15 and not produced yet; `rule` resolves before a prompt exists and is not produced either)
 *   { type: 'confirm_permission_mode', mode, warning } — server challenges auto mode (client must re-send with confirmed: true)
 *   { type: 'permission_mode_changed', mode: '...' } — permission mode updated
 *   { type: 'available_permission_modes', modes: [...], provider? } — permission modes for ONE provider (#8224: `provider` names it; clients file the roster under it and derive the active session's picker, so a session of a provider that has no roster yet never inherits another provider's "Plan (unavailable)"). Sent with the connect burst and by `sendSessionInfo` for every session surfaced to a client
 *   { type: 'session_list', sessions: [...], requestId?, startupRestoreReport? } — visible session roster, with a request ID on a correlated direct reply and startup archive/failure counts (acknowledged failures excluded) for capable unbound clients (#9927: any unbound token class, not only primary)
 *   { type: 'session_switched', sessionId, name, cwd, conversationId?, agentConnection?, sessionPreset?, requestId? } — switched active session. #7977: the create-confirm echoes the `create_session` `requestId` when one was sent; a re-home/switch never carries one. On a fresh create-confirm `sessionPreset` (#5553) discloses the resolved per-repo preset (length-only preamble — the text is already folded into the prompt server-side — plus the seed staged editable into the composer + trust metadata); omitted when the session has no preset.
 *   { type: 'session_destroyed', sessionId }          — session removed
 *   { type: 'session_action_ack', requestId, sessionId } — direct confirmation for a requested permission-mode change or session close
 *   { type: 'session_stopped', sessionId?, code? } — user-initiated Stop confirmation (#4756); CliSession emitted `stopped` after a clean SIGINT exit; pairs with the louder `session_error` crash toast; #8497: on a turn that ended without a `result` the server follows it with `agent_idle` and a `session_activity` isBusy=false so the client leaves busy
 *   { type: 'session_restore_failed', sessionId, name, provider, cwd?, model?, permissionMode?, errorCode, errorMessage, originalHistoryPreserved, historyLength?, agentConnection? }
 *     — session in persisted state could not be restored (e.g. missing env var); history kept on disk for retry.
 *       #9927: on connect a client is sent at most ONE: the failure, or a summary of several (errorCode
 *       RESTORE_FAILURES_SUMMARY, sessionId `restore-summary-<digest>`, name "N sessions", no cwd); acknowledged
 *       failures are not announced (restore-failure-notices.js)
 *   { type: 'session_persist_failed', sessionId, name|null }
 *     — a session-list mutation (create/rename/destroy) could not be flushed to disk and will be lost on restart (#5714).
 *       `name` is null on the destroy path where the entry was already removed before the flush.
 *   { type: 'failed_restores_list', generatedAt, restores[], refused?, code? } — #7625 reply to list_failed_restores. Per-row shape matches session_restore_failed (both built from getFailedRestores()); historyLength only, never the history itself; rows also carry failureId?, acknowledged? (#9927), and worktreeBacked? (new-thread refusal). `refused: true` is the bound-client degraded snapshot, and is what distinguishes a refusal from a genuinely empty roster. DASHBOARD-ONLY (PLATFORM_SPECIFIC), like the environment_* family
 *   { type: 'retry_failed_restore_result', sessionId, ok, code?, message? } — #7625 reply to retry_failed_restore. code FAILED_RESTORE_NOT_FOUND means the entry was already gone (a concurrent retry won, or the 30-day TTL pruned it) — i.e. a stale button, deliberately distinguishable from a retry that ran and re-failed. `ok` reflects the SETTLED provider start (#8861): `ok:true` means start() resolved or is still pending after the settle timeout, and `ok:false` covers a start() that rejected within it (code = the provider's error code, default START_FAILED). A re-failure ALSO arrives as a fresh session_restore_failed broadcast (followed by a session_list refresh). DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'failed_restore_new_thread_result', requestId?, ok, sourceSessionId, sessionId?, seed?{messagesIncluded,messagesTotal,bytes}, code?, message?, refused? } — New-thread result; stale or unusable record: FAILED_RESTORE_NOT_FOUND; concurrent start: FAILED_RESTORE_NEW_THREAD_BUSY; worktree-backed predecessor: FAILED_RESTORE_NEW_THREAD_WORKTREE; invalid input: FAILED_RESTORE_NEW_THREAD_INVALID; bound: FAILED_RESTORE_NEW_THREAD_FORBIDDEN_BOUND_CLIENT. Common archive/container/start refusals also apply.
 *   { type: 'failed_restore_action_result', requestId?, action?, sessionId?, ok, count, kept?, reason?, remaining?, refused?, code?, message? } — #9927 reply to failed_restore_action. count = entries acknowledged or discarded; kept = matching entries left in place (worktree-backed, or history not archivable); remaining (all:true discard only) = entries a further call could still discard, so repeat only while ok, kept is zero and remaining > 0; reason:archive_full stops the bulk. ok:false codes: FAILED_RESTORE_NOT_FOUND, FAILED_RESTORE_WORKTREE_KEPT, FAILED_RESTORE_ARCHIVE_FAILED, FAILED_RESTORE_ARCHIVE_SKIPPED, FAILED_RESTORE_ARCHIVE_FULL, FAILED_RESTORE_PERSIST_FAILED, FAILED_RESTORE_ACTION_INVALID, FAILED_RESTORE_ACTION_FORBIDDEN_BOUND_CLIENT (refused:true). The dashboard sends these recovery actions
 *   { type: 'failed_restore_history', sessionId, ok, total?, offset?, entries?[], refused?, code?, message? } — #8860 reply to get_failed_restore_history. entries are saved history entries oldest-first, each through the persistence truncation with server bookkeeping (_seq) dropped; offset echoes the page start served. code FAILED_RESTORE_NOT_FOUND = entry already gone (stale view); refused:true = bound-client degraded reply. DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'archived_sessions_list', generatedAt, policy{enabled,maxEntries,maxAgeDays,maxMegabytes}, sessions[], truncated?, refused?, code? } — reply to list_archived_sessions. sessions are newest-first rows of typed metadata only (archiveId, sessionId, name, provider, cwd, model, reason, archivedAt, lastActivityAt, createdAt, historyLength, bytes), never transcript content. truncated:true means the roster was cut to fit one frame (512 KiB of rows, newest first; older sessions exist but are not listed). refused:true is the bound-client degraded snapshot. DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'archived_session_history', archiveId, ok, total?, offset?, entries?[], refused?, code?, message? } — reply to get_archived_session_history; entries use the failed_restore_history entry shape and bounds. code ARCHIVED_SESSION_NOT_FOUND = unknown id or the record aged out / was deleted. DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'delete_archived_session_result', ok, deleted, archiveId?, refused?, code?, message? } — reply to delete_archived_session; deleted is the number of records removed. ok:false codes: ARCHIVED_SESSION_NOT_FOUND (no such record), ARCHIVED_SESSION_DELETE_FAILED (the record could not be unlinked and is still on disk), ARCHIVED_SESSIONS_DELETE_PARTIAL (all:true; deleted went, the rest remain). DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'restore_archived_session_result', archiveId, mode?, ok, sessionId?, seed?{messagesIncluded,messagesTotal,bytes}, refused?, code?, message? } — reply to restore_archived_session; sessionId is the live session (switch to it). seed (new_thread) says how much of the transcript rides with the first message. The roster rows of archived_sessions_list also carry restore{native,nativeReason?,newThread,newThreadReason?} (advisory, cheap checks). ok:false codes: ARCHIVED_SESSION_NOT_FOUND, ARCHIVED_SESSION_INVALID, ARCHIVE_RESTORE_PROVIDER_UNAVAILABLE, ARCHIVE_RESTORE_FORBIDDEN_USER_SHELL, ARCHIVE_RESTORE_CWD_MISSING, ARCHIVE_RESTORE_NATIVE_UNSUPPORTED, ARCHIVE_RESTORE_LOCATOR_MISSING, ARCHIVE_RESTORE_ALREADY_LIVE (sessionId names the live/parked owner of that conversation), ENVIRONMENT_UNAVAILABLE, provider start codes, ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT (refused:true). DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'session_archive_policy_result', ok, policy?{enabled,maxEntries,maxAgeDays,maxMegabytes}, deleted?, requestId?, refused?, code?, message? } — reply to set_session_archive_policy; policy is what is now in force. ok:false codes: SESSION_ARCHIVE_POLICY_INVALID, SESSION_ARCHIVE_POLICY_PERSIST_FAILED (nothing applied), SESSION_ARCHIVE_PURGE_PARTIAL (policy applied, some records could not be removed), SESSION_ARCHIVE_POLICY_FORBIDDEN_BOUND_CLIENT (refused:true). DASHBOARD-ONLY (PLATFORM_SPECIFIC)
 *   { type: 'provider_connection', requestId?, provider, connected, keySource?: 'store'|'env'|'none', modelCount?: number|null, envOverrides?, restartRequired?, warning? } — reply to provider_connect / provider_disconnect / provider_connection_status, to the requester only (never broadcast); carries no key, masked or not (#9579)
 *   { type: 'folder_trust_state', sessionId, status, summary?{files,mcpServers,hooks,statusLine,enabledPlugins,counts,warnings,hasCommandBearingFiles,untrustable}, digest?, copyDigest?, copyOf?, copyMismatch?, copySummary?, copyPolicy?, via?, approvedAt?, mainReview?, appliesFrom, launchedWithProject? } — whether the session folder's project settings load: status trusted|untrusted (direct approval or a matching verified copy); summary (commands and args, environment KEYS only), digests, copy paths, mismatch details and main review are removed for a session-bound client; appliesFrom next_turn (claude-sdk) | restart (claude-cli, claude-tui, docker variants); a provider that does not run claude gets no frame. launchedWithProject (restart providers only): whether the RUNNING process was launched with project settings, which it keeps until it restarts. Sent when a session is ready, on subscribe/switch, and after a trust change. Handled by both clients.
 *   { type: 'folder_trust_result', sessionId, ok, status, error?, warning?, directWorktrees?, requestId? } — reply to trust_folder / untrust_folder to the requester; status is the folder's state after the change; `warning` is set when trust was saved but a follow-up step failed; `directWorktrees` lists worktrees that keep their own approval after their main folder is untrusted. Handled by both clients.
 *   { type: 'session_error', message, category?, sessionId?, recoverable?, code?, reason?, requestId?, boundSessionId?, boundSessionName?, primaryClientId?, attemptedSessionId?, activityId? } — session operation error
 *   { type: 'history_replay_start', sessionId, fullHistory?, truncated?, conversationId?, latestSeq? } — beginning of history replay
 *   { type: 'history_replay_end', sessionId, latestSeq?, resumeCursor?, incomplete?, failedSeq? } — end of history replay; resumeCursor is the canonical reconnect cursor certified only by a completed non-tail replay (latestSeq may use a separate ordering band); incomplete: true carries neither cursor
 *   { type: 'tool_input_backfill', sessionId, messageId, toolUseId?, input } — delta replay only, capability history_tool_input_backfill_v1: the input of a held tool card that has none (no historySeq; reconcile-only)
 *   { type: 'conversation_id', sessionId, conversationId } — SDK conversation ID for session portability
 *   { type: 'user_question', toolUseId, questions, timestamp?, historySeq?, interrupted?, superseded?, awaitingPermission? }   — AskUserQuestion prompt from Claude; awaitingPermission: true (live only) means a permission_request for the same toolUseId is on its way, so clients hold the card until it is decided
 *   { type: 'agent_busy' }                           — agent started processing (per-session)
 *   { type: 'agent_idle' }                           — agent finished processing (per-session)
 *   { type: 'plan_started' }                         — Claude entered plan mode (transient)
 *   { type: 'plan_ready', allowedPrompts }           — plan complete, awaiting approval (transient)
 *   { type: 'inactivity_warning', messageId, idleMs, prefab } — soft check-in prompt, session stays alive (#3899)
 *   { type: 'multi_question_intervention', toolUseId, questionCount, reason, timestamp } — chroxy permission-hook denied a multi-question AskUserQuestion (#4653)
 *   { type: 'server_shutdown', reason, restartEtaMs } — server shutting down (reason: 'restart'|'shutdown')
 *   { type: 'server_status', message, phase?, tunnelMode?, tunnelUrl?, attempt?, maxAttempts? }               — non-error status update (e.g., recovery)
 *   { type: 'server_error', category?, message, recoverable, correlationId?, sessionId?, requestId? } — server-side error forwarded to app
 *   { type: 'directory_listing', path, parentPath, entries, error, requestId? } — directory listing response for file browser (requestId echoes the request's, when it carried one)
 *   { type: 'git_repo_check_result', path, isGitRepo, requestId? } — is the New Session dir a git repo (true/false, null = cannot tell) (#8972)
 *   { type: 'file_listing', path, parentPath, entries, error } — file browser listing response
 *   { type: 'file_content', path, content, language, size, truncated, error, errorCode?, requestId? } — file content response (errorCode names a specially worded refusal, #9749)
 *   { type: 'symbols_snapshot', path, symbols: [{ name, kind, file, line, exported }], truncated, error } — #6471 workspace symbol table (opt-in IDE, features.ide; dashboard-only v1)
 *   { type: 'symbol_location', symbol, file, line, error } — #6475 go-to-definition result (opt-in IDE, features.ide; dashboard-only v1)
 *   { type: 'code_search_results', query, results: [{ file, line, column, text }], truncated, error } — #6474 find-in-project results (opt-in IDE, features.ide; dashboard-only v1)
 *   { type: 'references_result', symbol, results: [{ file, line, column, text }], truncated, error } — #6477 find-all-references results (opt-in IDE, features.ide; dashboard-only v1)
 *   { type: 'slash_commands', commands: [{ name, description, source }] } — available slash commands
 *   { type: 'agent_list', agents: [{ name, description, source }] } — available custom agents
 *   { type: 'agent_detail', name, source, error?, description?, tools?, model?, body?, truncated?, requestId?, sessionId? } — reply to `get_agent_detail` (#6777): the agent's full header description, `tools` as written (absent = inherits every tool), `model` as written (absent = inherits), the system-prompt `body` capped at 32 KiB with `truncated`; or `error` ('not_found' | 'unreadable') and no definition; no path; dashboard-only v1
 *   { type: 'client_joined', client: { clientId, deviceName, deviceType, platform } } — new client connected
 *   { type: 'client_left', clientId }                — client disconnected
 *   { type: 'client_focus_changed', clientId, sessionId, timestamp } — another client changed session focus
 *   { type: 'checkpoint_created', sessionId, checkpoint } — checkpoint created (auto or manual)
 *   { type: 'checkpoint_list', sessionId, checkpoints }   — list of checkpoints
 *   { type: 'checkpoint_restored', checkpointId, mode, newSessionId?, name?, filesOnly? } — checkpoint restored (#6766/#6767: mode 'files' keeps the current session — no newSessionId, name = the checkpoint's name; 'conversation'/'both' create + re-home to a rewound session, name = its name; filesOnly true = working tree only, conversation NOT branched)
 *   { type: 'primary_changed', sessionId, clientId } — last-writer-wins primary changed (null on disconnect)
 *   { type: 'session_role', sessionId, primaryClientId } — #5589/#5281: explicit primary-ownership; client derives its role (primary iff primaryClientId === own clientId, observer if another holds it, null = unclaimed)
 *   { type: 'pong', serverTs? }                                    — heartbeat response
 *   { type: 'permission_expired', requestId, sessionId, message }  — permission response could not be routed (expired/handled)
 *   { type: 'permission_outcome', requestId, tool, description, outcome, input?, decision?, toolUseId?, sessionId, timestamp, historySeq } — #8348: how a permission prompt ended (outcome 'allowed' | 'denied' | 'expired' | 'stopped'), delivered ONLY inside a history replay so a session switch or reload still shows the prompt, with the same sanitized, capped `input` the live permission_request carried and, on an allowed outcome, which allow was chosen (`decision`: allow | allowSession | allowAlways) (#8503, both absent on older entries); the live permission_request / permission_resolved / permission_expired frames stay transient and are not replayed
 *   { type: 'credential_invalidated', reason } — sent just before the server ends a connection whose stored pairing credential is no longer valid (reason: 'revoked' | 'expired' | 'evicted' | 'invalid'); close code 4401 follows. It travels the normal (possibly encrypted) channel, so it is the authenticated evidence a client may forget that credential on; the close code alone is not
 *   { type: 'token_rotated', token?, expiresAt, reason? } — API token changed. Scheduled rotation carries the new `token` to encrypted clients that authenticated with the primary token (transparent re-key, sessions survive); session-bound and pairing-issued connections receive no frame, since rotation does not touch their credential. A `reason: 'revoke'` (#6006) carries NO token: the operator revoked, so the server severed user-shell sessions and cleared this connection's auth — the client must re-authenticate with the current token (obtained out-of-band). #6965: for a revoke this message is WITHHELD until the daemon's token persist reports success, so the ack can never precede the revocation being stored — that persist is an fsync of the temp file + containing directory on the `config.json` fallback, while on the OS-keychain path (the macOS/libsecret default) durability is delegated to the keychain and no fsync is performed here. If the persist FAILS the connection receives an `error` with `code: 'REVOKE_NOT_DURABLE'` FIRST and then this message anyway: enforcement already ran unconditionally, so the client must still re-authenticate — the message carries no token and makes no durability claim, and the caveat rides the error. #7053: the wait is BOUNDED (`REVOKE_ACK_TIMEOUT_MS`), because an `onPersist` that never settles would otherwise emit nothing at all and make the panic button look like a no-op; on timeout the connection gets `code: 'REVOKE_DURABILITY_UNKNOWN'` — deliberately NOT `REVOKE_NOT_DURABLE`, since a timeout means the outcome is unknown and may still land, not that the write is known to have failed — followed by this message on the same reasoning.
 *   { type: 'session_warning', sessionId, name, reason, message, remainingMs } — session about to timeout
 *   { type: 'session_timeout', sessionId, name, idleMs }         — session destroyed due to idle timeout
 *   { type: 'statusline_output', sessionId, text, active?, truncated? } — #6791: rendered stdout of the user's own Claude Code statusLine script (active:false + empty text clears it)
 *   { type: 'dev_preview', port, url, target?, exposure?, sessionId } — approved HTTP preview opened
 *   { type: 'dev_preview_stopped', port, sessionId }    — dev server preview tunnel closed
 *   { type: 'dev_preview_status', sessionId, requestId, port, state, reason? } — explicit HTTP preview request lifecycle
 *   { type: 'web_task_created', task }                  — cloud task launched
 *   { type: 'web_task_updated', task }                  — cloud task status changed
 *   { type: 'web_task_error', taskId?, message, code?, boundSessionId?, boundSessionName? } — cloud task error
 *                                                       (code may carry SESSION_TOKEN_MISMATCH or other web-task codes
 *                                                        e.g. WEB_TASK_PROMPT_TOO_LARGE; boundSessionId/boundSessionName
 *                                                        are populated on SESSION_TOKEN_MISMATCH only;
 *                                                        see docs/error-taxonomy.md)
 *   { type: 'web_task_list', tasks }                    — response to list_web_tasks
 *   { type: 'diff_result', files, error }              — git diff result
 *   { type: 'error', message, requestId?, code?, fatal?, correlationId?, details?, actualAuthor? } — general error message (actualAuthor: only on the skill_trust_grant INVALID_AUTHOR arm)
 *   { type: 'file_list', files, resources, error, sessionId? } — file listing response;
 *                                                        files[].path is cwd-relative
 *                                                        and '/'-separated on every OS (#7282)
 *   { type: 'git_branches_result', branches, currentBranch, error } — git branches result
 *   { type: 'git_commit_result', hash, message, error }  — git commit result
 *   { type: 'git_create_pr_result', url, number, branch, base, error, existingUrl? } — in-app PR creation result (#6876; dashboard-only v1)
 *   { type: 'git_stage_result', error }                  — git stage result
 *   { type: 'git_status_result', branch, staged, unstaged, untracked, untrackedOutsideCwd?, error }       — git status result
 *   { type: 'git_unstage_result', error }                — git unstage result
 *   { type: 'write_file_result', path, error, code? }    — write file result; code PROTECTED_PATH_CONFIRM_REQUIRED = target is on the permission floor, re-send with confirmProtected (#8337)
 *   { type: 'append_memory_result', path, created, error, code? } — `#`-quick-append ack (#6861); code as write_file_result
 *   { type: 'mcp_resource_content', requestId, server, uri, sessionId?, text, mimeType?, omittedBinaryParts?, error, code? } — reply to `mcp_resource_read` (#6975): the resource's text (bounded, never cut) or the reason it could not be read; text and error are never both non-null
 *   { type: 'memory_stack_result', entries, memoryFile, error, requestId? } — reply to `memory_read` (#6864, epic #6760): ordered global/project/local CLAUDE.md stack with per-file provenance (+ recursively-resolved @imports, path-confined to the session cwd + ~/.claude) plus the auto-generated MEMORY.md descriptor. Server-only for v1 — no client handler yet; the dashboard/mobile memory-panel consumers are the sibling slices #6867/#6870
 *   { type: 'log_entry', component, level, message, timestamp, sessionId? }    — server log entry for dashboard
 *   { type: 'session_activity', sessionId, isBusy, lastCost } — session busy/idle state change
 *   { type: 'session_context', sessionId, gitBranch, gitDirty, gitAhead, projectName } — session context data
 *   { type: 'session_updated', sessionId, name }        — session metadata updated
 *   { type: 'pair_fail', reason }                       — pairing failed
 *   { type: 'pairing_refreshed' }                       — pairing ID consumed; clients should re-fetch /qr (#2916)
 *   { type: 'pair_request_pending', requestId, verifyCode } — pairing-approval primitive (#5510, epic #5509): ack to the camera-less requester carrying the 6-digit code to DISPLAY. Sent only over the requester's own pre-auth connection; the code travels server→requester only and is never echoed back.
 *   { type: 'pair_pending', requestId, deviceName, verifyCode, expiresAt } — pairing-approval fan-out (#5510) to HOST-LEVEL (unbound) surfaces only; carries the verify code to COMPARE and the attacker-controlled (schema-capped, plain-text) deviceName. Bound/session-scoped clients never receive it.
 *   { type: 'pair_result', requestId, ok, token?, reason? } — pairing-approval terminal result (#5510) to the requester over its still-open connection. On approve `ok: true` + the unbound (host-authority) session token, delivered exactly once and never logged; on deny/expire/disconnect `ok: false` + reason.
 *   { type: 'pair_resolved', requestId, reason } — pairing-approval retraction (#5510) to host-level surfaces so every banner drops a request that was approved/denied/expired/disconnected elsewhere.
 *   { type: 'rate_limited', message, retryAfterMs, requestId? }       — client rate-limited (requestId echoes a refused read_file's, #9749)
 *   { type: 'agent_spawned', sessionId, toolUseId, description, startedAt } — a Task/Agent subagent spawned. #7340: the field list here read `agentId, parentToolId, model` — three names the emitter has never sent (see event-normalizer's `agent_spawned`); corrected alongside the lifecycle fix. `toolUseId` is the spawning tool_use block's id, and is the key `agent_completed` / `agent_event` correlate on.
 *   { type: 'agent_completed', sessionId, toolUseId }    — that subagent reached a terminal state: the provider's own terminal signal (the CLI/SDK `task_notification`, byok's child returning, or a cancel), or turn end, whichever comes first. Turn end completes every tracked subagent EXCEPT one whose backgrounding the provider itself confirmed (#7340) — those outlive their turn deliberately, and `task_notification` is then their only finalizer. The exemption applies on the claude-cli path only, where a persistent child can still deliver it; see `_clearMessageState` in base-session.js.
 *   { type: 'agent_event', sessionId, parentToolUseId, eventType, payload } — Task subagent intermediate events (#5016), including `tool_start`, `tool_input_delta`, `tool_result`, `stream_delta` and `warning`. Transient events are absent from a full history reload. A successful Task includes its warnings in the final tool_result.
 *   { type: 'background_work_changed', sessionId, pending, busyReason?, backgroundShellCount? } — pending background shells snapshot changed (#4307, transient; `pending: [{ shellId, command, startedAt }, …]`; #8302: `busyReason` is `'turn'` | `'background-shells'` | `null` and `backgroundShellCount` is the tracker size, quiesced shells included — both omitted when the session cannot be resolved)
 *   { type: 'shell_pending_approval', approvalId, hint?, requestId? } — #6277 host-local user-shell approval: a requested user-shell spawn is HELD pending the host operator's out-of-band approval (`chroxy shell approve <id>`). Informational; dashboard-only banner for v1. The normal `session_switched` confirms on approval, a `session_error` (SHELL_APPROVAL_DENIED) on deny.
 *   { type: 'activity_snapshot', sessionId, schemaVersion, entries } — Control Room full activity tree for a session, on subscribe/resync (#5161 schema; emitter #5160; `entries: [{ id, kind, label, status, startedAt, endedAt?, parentId?, outputRef?, terminatedReason? }, …]`)
 *   { type: 'activity_delta', sessionId, schemaVersion, op, entry } — Control Room incremental activity-entry change (#5161 schema; emitter #5160; `op` is one of `started` / `updated` / `ended`; `entry` is the full node)
 *   { type: 'cancel_activity_ack', activityId, sessionId?, requestId? } — positive ack for a `cancel_activity`, echoing the activity (scoped by sessionId, #5277) and the request id so the dashboard can correlate the click; failures arrive as a `CANCEL_ACTIVITY_FAILED` session_error
 *   { type: 'message_queued', sessionId, attempt?, clientMessageId?, text, queueLength, position?, origin? } — a send-while-busy follow-up (or input sent while the provider is starting: ACP #9735, claude-cli and docker #10103) entered the server's outgoing-message queue (#5936/#5937, transient; #10105 `position: 'front'` marks an already-dequeued item put back at the FRONT; mirrors `_outgoingQueue`; #10110 queueLength also counts items shifted off it but not yet delivered; #10147 `origin` is `daemon` for a daemon wake with a server-assigned id, else `user`)
 *   { type: 'message_dequeued', sessionId, clientMessageId?, queueLength, reason, notSentReason?, origin?, attempt? } — a queued follow-up left the queue (#5936/#5937/#5943, transient; #10110 queueLength counts every other item still waiting, including ones shifted but not yet delivered; `reason` is `flush` (auto-sent on turn-complete), `interrupted` (whole queue cancelled by a Stop), or `cancelled` (one item cancelled via `cancel_queued`, or dropped by the daemon when `notSentReason` is `start_failed` or `refused`, #9824))
 *   { type: 'outgoing_queue_snapshot', sessionId, queuedClientMessageIds, queueLength, recentlyDequeued: [{ clientMessageId, reason, attempt? }], notSentClientMessageIds?, cancelledClientMessageIds?, droppedClientMessageIds?, droppedNotSent?, daemonClientMessageIds?, attempts? } — what the session's outgoing queue holds now (ids in queue order) and how recent entries left it (`reason` as on message_dequeued, newest last, at most 50; `notSentClientMessageIds` from the durable history, #9795; `cancelledClientMessageIds` for a follow-up cancelled or edited by hand (the client removes it) and `droppedClientMessageIds` for one whose start failed or whose admission was refused (the client marks it "Not sent"), #9824; `droppedNotSent: [{ clientMessageId, reason, attempt? }]` names each dropped id's reason, `start_failed` or `refused`, #9981; `daemonClientMessageIds` names daemon wakes across the live and durable id lists, with live ids capped before appending durable ids (at most 360 total), #10149), sent AFTER a live session's `history_replay_end` (a full rebuild would discard it before) so a client that missed the live queue deltas can reconcile its Queued follow-ups (#9734, transient; not replayed)
 *   { type: 'host_status_snapshot', requestId?, generatedAt, root, summary, repos, error? } — Control Room Host/Repo Status survey reply (#5171 schema; emitter #5174); reply to a `host_status_request`. Always carries the full snapshot shape (so it is protocol-schema-valid); on failure `repos` is empty, `summary` is zeroed, and an additive `error: { code, message }` annotation is present for the consumer to branch on. `requestId` echoes the request when provided.
 *   { type: 'runner_status_snapshot', requestId?, generatedAt, root, summary, repos, error? } — Control Room self-hosted runner survey reply (#5253 schema + emitter); reply to a `runner_status_request`. Same degraded-snapshot-with-`error` posture as `host_status_snapshot`: always the full shape; on failure `repos` is empty, `summary` is zeroed, and an additive `error: { code, message }` is present. `requestId` echoes the request when provided.
 *   { type: 'containers_status_snapshot', requestId?, generatedAt, summary, containers, dockerStatsNote?, error? } — Control Room containers & environments survey reply (#6133 schema + emitter, epic #5530); reply to a `containers_status_request`. Flat `containers` array of chroxy-managed environments (id, name, cwd, image, status, backend, sessionCount, uptimeMs, best-effort `docker stats`); `dockerStatsNote` is set when the stats enrichment was unavailable (every entry's `stats` then null). Same degraded-snapshot-with-`error` posture as the host/runner surveys. `requestId` echoes the request when provided.
 *   { type: 'repo_runtime_config_snapshot', requestId?, generatedAt, backend, backendSource, isolation, allowlist, repos, summary, error? } — Control Room per-repo runtime config survey reply (#6139, epic #5530); reply to a `repo_runtime_config_request`. Read-only. Host-level defaults (effective `backend` + its `backendSource`, `isolation` order, effective image `allowlist`) plus a per-repo array (devcontainer/compose presence, the image it would run + the allowlist verdict). Same degraded-snapshot-with-`error` posture as the host/runner/containers surveys. `requestId` echoes the request when provided.
 *   { type: 'byok_pool_status_snapshot', requestId?, generatedAt, enabled, note, limits, stats, error? } — Control Room BYOK container-pool stats survey reply (#6135, epic #5530); reply to a `byok_pool_status_request`. Read-only. `enabled:false` (with `note`, null limits/stats) is a first-class state — the pool is off by default. When enabled: `limits` (idle TTL / per-key / total / max-age caps) + `stats` (hits/misses/releases/evictions-by-reason + per-key warm buckets + a recent-evictions tail). Same degraded-snapshot-with-`error` posture as the sibling surveys. `requestId` echoes the request when provided.
 *   { type: 'host_prune_status_snapshot', requestId?, generatedAt, dockerAvailable, note, containers, images, summary, error? } — Control Room host prune guardrails survey reply (#6140, epic #5530); reply to a `host_prune_status_request`. Read-only. Reclaimable, chroxy-scoped, ORPHAN-ONLY docker pressure: stopped `chroxy-env-*` containers + chroxy snapshot images (`chroxy-env`/`chroxy-byok-snap`) NOT tracked by a live env, with per-resource sizes + a `summary` (counts + estimated reclaimableBytes). `dockerAvailable:false` (with `note`, empty lists) is a first-class state. Same degraded-snapshot-with-`error` posture as the sibling surveys.
 *   { type: 'host_prune_action_ack', kind, requestId?, dockerAvailable, removedContainers, removedImages, reclaimedBytes, failures } — Control Room host prune action ack (#6140, epic #5530); reply to a successful `host_prune_action` (kind containers/images/all). The server re-surveys the chroxy-scoped orphan set and removes only those ids; the ack carries removed counts, estimated `reclaimedBytes`, and a `failures` list (resources whose `docker rm`/`rmi` failed). Failures to start surface as a HOST_PRUNE_ACTION_FAILED `session_error` echoing `kind`/`requestId`.
 *   { type: 'simulator_status_snapshot', requestId?, generatedAt, available, note, devices, readyForMaestro, error? } — Control Room iOS simulator survey reply (#6136, epic #5530); reply to a `simulator_status_request`. Read-only. `devices` is the `xcrun simctl list devices` inventory (udid/name/state/runtime/deviceType); `readyForMaestro` is the composite verdict (booted sim + Metro :8081 + mock-server :9876 reachable, with `reasons[]`). `available:false` (with `note`, empty devices) off macOS / no xcrun is a first-class state. Same degraded-snapshot-with-`error` posture as the sibling surveys.
 *   { type: 'emulator_status_snapshot', requestId?, generatedAt, available, note, devices, readyForMaestro, error? } — Control Room Android emulator survey reply (#6137, epic #5530); reply to an `emulator_status_request`. Read-only. `devices` joins `emulator -list-avds` with `adb devices` (avd/serial/state: running|stopped); `readyForMaestro` is the composite verdict (running emulator + Metro :8081 + mock-server :9876 reachable, with `reasons[]`). `available:false` (with `note`, empty devices) with no Android SDK is a first-class state. Same degraded-snapshot-with-`error` posture as the sibling surveys.
 *   { type: 'emulator_action_ack', action, avd?, serial?, requestId?, status } — Control Room Android emulator action ack (#6137, epic #5530); reply to a successful `emulator_action` (boot/kill). The server re-surveys, validates the target (boot → a stopped `avd`, kill → a running `serial`) + state-gates it, runs `emulator -avd` (detached) / `adb emu kill`, and echoes `action` + the relevant `avd`/`serial` (+ `requestId`) plus the resulting `status` ("starting"/"killed"). Failures surface as an EMULATOR_ACTION_FAILED `session_error` echoing the same correlation fields.
 *   { type: 'wsl_status_snapshot', requestId?, generatedAt, available, note, defaultDistro, distros, error? } — Control Room WSL2 distro survey reply (#6138, epic #5530); reply to a `wsl_status_request`. Read-only (Windows hosts). `distros` is the `wsl.exe -l -v` inventory (name/state/version/isDefault); `defaultDistro` names the `*`-marked default. `available:false` (with `note`, empty distros) off Windows / no wsl.exe is a first-class state. Same degraded-snapshot-with-`error` posture as the sibling surveys.
 *   { type: 'wsl_action_ack', action, distro, requestId?, status } — Control Room WSL2 action ack (#6138, epic #5530); reply to a successful `wsl_action` (start/terminate). The server re-surveys `wsl.exe -l -v`, validates the `distro` is enumerated + state-gated (start a non-running distro, terminate a running one), runs `wsl.exe -d <distro> -e true` / `wsl.exe --terminate <distro>`, and echoes `action`/`distro` (+ `requestId`) plus the resulting `status` ("running"/"stopped"). Failures surface as a WSL_ACTION_FAILED `session_error` echoing the same correlation fields.
 *   { type: 'integration_status_snapshot', requestId?, generatedAt, root, summary, repos, repoMemoryCli?, ghCli?, error? } — Control Room Integrations survey reply (#5499 schema + emitter, epic #5498); reply to an `integration_status_request`. Per-repo repo-memory status (config, cache stats, telemetry report); `repoMemoryCli` notes the once-per-snapshot binary probe. Same degraded-snapshot-with-`error` posture as the host/runner surveys. `requestId` echoes the request when provided.
 *   { type: 'containers_action_ack', action, environmentId, requestId?, status? } — Control Room container lifecycle action ack (#6134, epic #5530); reply to a successful `containers_action` (stop/restart/destroy). Echoes `action`/`environmentId` (+ `requestId` when provided) and carries the resulting `status` (stopped/running/destroyed). Failures surface as a CONTAINER_ACTION_FAILED `session_error` echoing the same correlation fields — including the #7562 live-session destroy refusal, which uses `reason: 'live-sessions'` and is escaped with `force: true` on the request.
 *   { type: 'byok_pool_action_ack', action, requestId?, key?, drained?, evicted?, limits?, configured? } — Control Room BYOK pool mutating action ack (#6135 slice 2, epic #5530); reply to a successful `byok_pool_action` (drain/recycle/resize). Echoes `action` (+ `requestId`/`key` when provided) and carries the result: `drained` (containers evicted by drain/recycle), `evicted` (containers evicted to honor a tightened resize), `limits` (new effective caps after resize), `configured` (the operator-configured cap ceiling resize clamps to). Failures surface as a BYOK_POOL_ACTION_FAILED `session_error` echoing the same correlation fields.
 *   { type: 'simulator_action_ack', action, udid, requestId?, status } — Control Room iOS simulator action ack (#6136 slice 2, epic #5530); reply to a successful `simulator_action` (boot/shutdown). The server re-surveys `xcrun simctl list devices`, validates the `udid` is enumerated + state-gated (boot a non-booted device, shutdown a booted one), runs `simctl <action> <udid>`, and echoes `action`/`udid` (+ `requestId` when provided) plus the resulting `status` ("Booted"/"Shutdown"). Failures surface as a SIMULATOR_ACTION_FAILED `session_error` echoing the same correlation fields.
 *   { type: 'integration_action_ack', action, repoPath, requestId?, counts, runId? } — Control Room Integrations action ack (#5500, epic #5498); reply to a successful `integration_action` (currently `repo_memory_reindex`). Echoes `action`/`repoPath` (+ `requestId` when provided) cloning the cancel_activity_ack correlation contract; `counts` carries the parsed scanned/summarized/fresh/skipped index result, or null when the CLI output was unparseable. Failures surface as an INTEGRATION_ACTION_FAILED `session_error` echoing the same correlation fields.
 *   { type: 'skills_inventory_snapshot', requestId?, generatedAt, root, global, globalError?, repos, error? } — Control Room Skills inventory survey reply (#5554 schema + emitter, epic #5159); reply to a `skills_inventory_request`. `global` is the `~/.chroxy/skills/` tier and `repos` the per-repo `.chroxy/skills/` overlays, each entry carrying name/description/activation/trust/hash/installed + usage (lastUsed/count/repos). Skill BODIES never leave the server. Same degraded-snapshot-with-`error` posture as the host/runner/integration surveys; `globalError` / per-repo `error` degrade a single tier without blanking the snapshot. `requestId` echoes the request when provided.
 *   { type: 'mailbox_status_snapshot', requestId?, generatedAt, registrations, recentEvents, error? } — Control Room "Mailbox" tab survey reply (#5914 follow-up); reply to a `mailbox_status_request`. `registrations` is the live agentCommId→session map (each with sessionName/isBusy/isTui) and `recentEvents` a bounded newest-first ring buffer of recent live-interrupt deliveries (to/from/unreadCount/outcome). Host-level: a session-bound token is refused with an additive `error: { code, message }` on an otherwise-empty (schema-valid) snapshot. `requestId` echoes the request when provided.
 *   { type: 'session_status', sessionId, declaredStatus } — bounded agent-declared status, independent of provider busy state; replayed on session-info delivery.
 *   { type: 'external_sessions_snapshot', requestId?, generatedAt, sessions, error? } — Control Room mission-control external-session survey reply (#5969, epic #5422 phase 4); reply to an `external_sessions_request`. `sessions` lists the LIVE external Claude Code sessions the daemon learned about over `POST /api/events` (#5413) — sessions it did NOT launch — each carrying source/sessionId/name/project/cwd, a read-only `status` ('running'|'idle'|'waiting' — waiting = blocked on a permission prompt), active `subagents`, and `lastActivityTs`. Read-only (no PTY/control handle exists for these). Host-level: a session-bound token is refused with an additive `error: { code, message }` on an otherwise-empty (schema-valid) snapshot. `requestId` echoes the request when provided.
 *   { type: 'repo_events_delta', generatedAt, event } — Control Room repo-events LIVE delta (#6536, PR-2 of #5966); server-INITIATED (no request) push of a single newly-buffered repo-event when a GitHub webhook delivery lands, so the pane updates without a Refresh. Host-level: broadcast ONLY to unbound (host-authority) clients — a session-bound (share-a-session) token never receives host repo activity. A client that hasn't run the survey ignores it; a client with a snapshot appends the event (bounded). No `error`/`requestId` — degraded surveys still flow through the pull `repo_events_snapshot`.
 *   { type: 'repo_events_snapshot', requestId?, generatedAt, events, activeRepos?, error? } — Control Room repo-events survey reply (#5966, epic #5422 phase 5); reply to a `repo_events_request`. `events` is the tail (most-recent-last) of the daemon's bounded RepoEventStore — GitHub-webhook activity (push/pull_request/issues/ping) ingested HMAC-verified over `POST /api/github/webhook` (#6468) — each carrying kind/repo/actor/at plus kind-specific branch/action/number/title/url and a pre-rendered `summary`. Read-only; no delta stream (a full snapshot per pull, like the host/mailbox/external surveys). Host-level: a session-bound token is refused with an additive `error: { code, message }` on an otherwise-empty (schema-valid) snapshot. `requestId` echoes the request when provided.
 *   { type: 'github_webhook_config', requestId?, generatedAt, configured, source, payloadUrl, lanOnly, note?, recommendedEvents, deliveries, error? } — Control Room repo-events webhook-secret config reply (#6540, item 3 of #6536); reply to a `github_webhook_config_request` and to a `github_webhook_set_secret` / `github_webhook_clear_secret` write. Reports whether an HMAC secret is configured and its `source` ('store'|'env'|'none') — never the value — plus the `payloadUrl` to paste into GitHub (derived from the live tunnel URL, else the LAN address, `lanOnly` + `note` when GitHub can't reach it), the `recommendedEvents`, and the recent-`deliveries` readout (count / last / verify result). Writes are host-authority gated (a session-bound token is rejected with a generic `error`); the read is open to any authenticated client. `requestId` echoes the request when provided.
 *   { type: 'session_pr_status', requestId?, sessionId, generatedAt, branch, repo, pr, checks, merge, reason } — the session's pull-request / CI status (#7344, display slice); reply to a `session_pr_status_request`. SESSION-scoped, not host-scoped: a pairing-bound token may ask about the session it is bound to and no other. Assembled from ONE `gh pr list` response (plus git for branch/remote) using the user's existing local `gh auth`, so `checks` and `merge` always describe the same head SHA (`pr.headRefOid`). `checks.state:'none'` means this head produced NO run and is NOT a green; `checks` and `merge` are separate facts and must never be collapsed into one "ready to merge?" badge (21/21 green alongside `mergeStateStatus:'BLOCKED'` is the case that motivated the issue). `pr:null` with `reason:null` is the quiet negative (no open PR for this branch) — on a fork checkout it is BEST-EFFORT, since a transiently-failed upstream widening reports the same shape (#7435; the distinction is held server-side for the CI watcher and not transmitted); `pr:null` with a `reason` means the survey could not determine it, and must never render as an implied green.
 *   { type: 'session_pr_threads', requestId?, sessionId, countedAt, prNumber, unresolvedCount, totalCount, truncated, reason } — the unresolved REVIEW-THREAD COUNT for the session's pull request (#7430, on-demand follow-on to #7344); reply to a `session_pr_threads_request`. Same SESSION-scoped authority as `session_pr_status`: a pairing-bound token may ask about the session it is bound to and no other. A SEPARATE message from `session_pr_status` on purpose — the count needs a GraphQL `reviewThreads` read that `gh pr list --json` cannot serve, and since #7426 that survey runs on a daemon-side sweep over every session, so folding the count in would put a second `gh` subprocess on every tick of a background poll for a field only a click wants. This pair is sent by the click and never by the sweep. `countedAt` is its OWN timestamp, not the status snapshot's `generatedAt` — the two go stale on different schedules. `unresolvedCount: 0` means the server COUNTED and found none; `unresolvedCount: null` (always with a `reason`) means it could not find out, and a client MUST render those differently — a missing count printed as "0 unresolved threads" reads as "nothing is blocking this PR", the exact false green this surface exists to prevent. `truncated: true` means more threads exist than one page read, so the count is a LOWER BOUND and a truncated 0 is not a definite zero. `prNumber` names the PR the count describes so a consumer can check it agrees with the PR its `session_pr_status` snapshot names.
 *   { type: 'summarize_session_result', sessionId, summary, truncated?, requestId? } — reply to a `summarize_session` (#5547); the model-written continuation brief built from the session's persisted history, seeded editable into the dashboard's create-session composer. `truncated` flags a windowed history. Failures surface as a SUMMARIZE_FAILED `session_error` echoing `sessionId`/`requestId` (curated message — no token/key material).
 *   { type: 'session_preset_snapshot', cwd, preset: { source, active, trustState, enabled, preamble, seed, preambleLength, seedLength, capped, repoPath } | null, requestId? } — Control Room per-repo session-preset reply (#5553, epic #5159); reply to a host-authority `session_preset_get` / `session_preset_set` / `session_preset_approve` / `session_preset_revoke`. `preset` is null when the repo has no preset. Full preamble + seed text reaches HOST-level clients only (the four requests are rejected for session-bound pairing clients). `requestId` echoes the request when provided.
 *   { type: 'provider_list', providers, defaultProvider? }                — available providers
 *   { type: 'byok_credentials_status', requestId?, status, source, masked?, reason?, fileExists? } — BYOK credentials state for the dashboard (#4052)
 *   { type: 'credentials_status', requestId?, credentials: [{ key, provider, label, kind, status, source, masked?, oauth }], fileExists?, fileError? } — generalized provider-credential status for the dashboard (#3855); masked, value-free; sent to requester + broadcast after set/delete
 *   { type: 'credential_test_result', requestId?, key, ok, error?, model?, latencyMs? } — result of a test_credential ping (#3855)
 *   { type: 'notification_prefs', requestId?, prefs: { categories, devices, quietHours } } — current notification preferences snapshot (#4541/#4542); echoed back on `notification_prefs_get` and broadcast after every `notification_prefs_set`
 *   { type: 'skills_list', skills }                     — active skills (name, description, activation, active per entry)
 *   { type: 'skill_changed', skillName, sessionId, oldHashPrefix, newHashPrefix, mode } — skill content-hash mismatch (#3234, transient)
 *   { type: 'skill_activated', sessionId, skillName }   — manual skill toggled on at runtime (#3209)
 *   { type: 'skill_deactivated', sessionId, skillName } — manual skill toggled off at runtime (#3209)
 *   { type: 'skill_trust_accepted', sessionId, skillName } — operator re-trusted a skill after hash mismatch (#3235)
 *   { type: 'skill_trust_request', skillName, author, source, description, path, sessionId } — community skill awaiting first-activation grant (#3297, transient)
 *   { type: 'skill_trust_granted', sessionId, skillName, author } — community skill trust granted (#3297)
 *   { type: 'skill_trust_grant_ok', requestId, sessionId, skillName, author } — ack for skill_trust_grant handler (#3297)
 *   { type: 'push_token_error', message }               — push token registration error
 *   { type: 'cost_update', sessionId, sessionCost, totalCost, budget } — session cost update (budget-oriented; sessionId injected by _broadcastToSession)
 *   { type: 'session_usage', sessionId, cumulativeUsage, agentConnection? } — per-session cumulative tokens + cost; cumulativeUsage = { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, turnsBilled } (#4072)
 *   { type: 'session_cost_threshold_crossed', sessionId, costUsd, thresholdUsd } — soft "you've spent $X" warning; fires ONCE per session when cumulativeUsage.costUsd >= threshold (#4075)
 *   { type: 'budget_warning', sessionId, message, sessionCost, budget, percent } — budget approaching limit
 *   { type: 'budget_exceeded', sessionId, message, sessionCost, budget, percent } — budget exceeded
 *   { type: 'budget_resume_ack', sessionId, wasPaused, requestId? } — ack for a `resume_budget` (#5752), sent to the requester unconditionally; `wasPaused: false` means the session was not paused (no-op, no `budget_resumed` broadcast)
 *   { type: 'billing_canary', eraStarted, defaultProvider, defaultBillingClass, warnings } — billing-canary snapshot, broadcast when it changes (including back to all-clear); the same snapshot seeds `auth_ok.billingCanary` for late joiners (#5821)
 *   { type: 'monthly_budget', month, spentUsd, budgetUsd, percent, warning, exceeded, turnsBilled, warningPercent, justWarned?, justExceeded?, billingClass? } — machine-wide monthly programmatic-credit meter (#5665); broadcast to ALL clients after each programmatic-credit turn + sent once on connect
 *   { type: 'web_feature_status', available, remote, teleport }            — web feature availability. CONSUMED, NEVER SENT (#7109): no server code builds this frame (the data ships as `auth_ok.webFeatures`), but both clients dispatch on it through store-core. Not a phantom — keep it.
 *   { type: 'permission_rules_updated', sessionId, rules, persistentRules }         — per-session auto-approval rules changed
 *   { type: 'extension_message', provider, subtype, data? }                  — opaque extension payload (passthrough, no server handling)
 *   { type: 'environment_created', environmentId, name, status } — environment created
 *   { type: 'environment_list', environments: [...] }   — list of all environments
 *   { type: 'environment_destroyed', environmentId }    — environment destroyed
 *   { type: 'environment_info', environment: {...} }    — single environment details
 *   { type: 'environment_error', error, environmentId?, code?, sessions? } — environment operation error. `code` is 'DOCKER_IMAGE_NOT_ALLOWED' (image allowlist) or 'ENVIRONMENT_HAS_LIVE_SESSIONS' (#7562 destroy refusal); `sessions` accompanies the latter with the ids still running inside the environment
 *   { type: 'evaluate_draft_result', requestId, verdict?, rewritten?, clarification?, reasoning?, error? } — prompt evaluator response (#3068)
 *   { type: 'prompt_evaluator_changed', sessionId, value: boolean } — per-session promptEvaluator toggle changed (#3185)
 *   { type: 'prompt_evaluator_skip_pattern_changed', sessionId, value: string|null } — per-session evaluator skip pattern changed (#3639)
 *   { type: 'chroxy_context_hint_changed', sessionId, value: boolean } — per-session Chroxy context hint toggle changed (#3805)
 *   { type: 'session_preamble_changed', sessionId, value: string } — per-session preamble changed (#4660)
 *   { type: 'evaluator_rewrite', sessionId, originalDraft, rewritten, reasoning, evaluatorIterationId } — auto-evaluator rewrite verdict broadcast (#3208 schema, #3186 emit, #3188 dashboard handler)
 *   { type: 'evaluator_clarify', sessionId, messageId?, attempt?, originalDraft, clarification, reasoning, evaluatorIterationId, evaluatorIteration } — auto-evaluator clarify verdict broadcast (#3208 schema, #3186 emit, #3188 dashboard handler)
 *   { type: 'stdin_dropped_totals', sessionId, bytes, count, reason, escalated } — cumulative SidecarProcess pre-dial-cap drop totals (#3544, transient)
 *   { type: 'orchestration_runs_snapshot', requestId?, generatedAt, runs: [RunSummary], error? } — orchestration runs-list survey (#6691, dashboard-only v1)
 *   { type: 'orchestration_run_snapshot', requestId?, generatedAt, seq, run: RunDetail|null, error? } — one run's full detail (pull-only; run:null = degraded reply) (#6691)
 *   { type: 'orchestration_run_delta', runId, seq, generatedAt, run?, node?, gate?, timeline? } — live run update pushed to host-level clients; client applies iff seq===held+1 (#6691)
 *   { type: 'scheduled_tasks', generatedAt, scheduler: { enabled, engineArmed, restartRequired, source }, schedulableProviders, defaultProvider, defaultProviderRefusal, tasks[], unreadableCount?, unreadable?: [{ handle, reason }] (#7079 — load-refused stored entries, never their contents), requestId?, error? } — #6871 scheduled-task registry snapshot for the dashboard panel; sent to the REQUESTING client only, and re-emitted as the ack for every accepted mutation. Each task carries the engine's own verdicts (providerRefusal / effectivePermissionMode / permissionModeClamped / quarantined) so a client never re-derives a safety decision
 *   { type: 'daemon_update_status', running, pending, lastDeploy, postponedUntil, requestPending, applying } — #8331 the queued daily-daemon update + last deploy result; sent on auth and on change to STRICT-PRIMARY, UNBOUND clients ONLY
 *   { type: 'daemon_update_confirm_required', requestId, target, reasons[], sessions[] } — #8331 reply to restart-now while sessions are busy; nothing was written
 *   { type: 'daemon_update_action_result', requestId, action, ok, force?, postponedUntil?, code?, message? } — #8331 outcome of daemon_update_action (codes: NOT_AUTHORIZED, STALE_TARGET, NO_PENDING_UPDATE, APPLYING, WRITE_FAILED, UNAVAILABLE, UNSUPPORTED_ACTION)
 *   { type: 'principal_created', label, scope: 'observe', cwdCount, sessionCount, expiresAt } — Owner notice for a new Watch sign-in.
 *   { type: 'principal_admin_result', requestId, op: 'grant'|'list'|'revoke'|'disable'|'enable', ok, code?, message?, health?, principals?, principalId?, alreadyRevoked?, tokenFileRemoved?, tokenFileRemoval?, tokenFile?, cwdRoots?, expiresAt?, durable?, disabled? } — #9116 reply to principal_admin_grant|list|revoke|disable|enable, sent ONLY to the strict-primary, loopback requester (codes: NOT_AUTHORIZED, AUTH_DISABLED, WINDOWS_UNSUPPORTED, UNAVAILABLE, BAD_REQUEST, NOT_FOUND, BAD_SCOPE, BAD_ENTRY, BAD_LABEL, BAD_CONSTRAINTS, BAD_TTL, TTL_TOO_LONG, STORE_INVALID, STORE_FULL, STORE_WRITE_FAILED, AGENTS_DISABLED, AUDIT_UNAVAILABLE, LABEL_IN_USE, ID_IN_USE, BAD_FOLDERS, BAD_FOLDER, FOLDER_MISSING, FOLDER_NOT_DIRECTORY, FOLDER_TOO_BROAD, FOLDER_CONFIG, FOLDER_CHANGED, INVALID_DISPLAY_CHARACTERS, SESSION_NOT_FOUND, TOKEN_FILE_IN_USE, TOKEN_FILE_UNREADABLE, TOKEN_FILE_PERMISSIONS, TOKEN_FILE_UNSAFE, TOKEN_FILE_INVALID, TOKEN_DIRECTORY_UNSAFE, TOKEN_FILE_WRITE_FAILED, GRANT_FAILED, TOO_MANY_LABELS, ALL_DISABLED, PERSIST_FAILED, PERSIST_UNCONFIRMED, plus filesystem error codes during validation); `grant` returns tokenFile, cwdRoots and expiresAt on durable creation; `revoke` is acknowledged only after the durable write (durable:false = revoked in memory, not confirmed on disk); carries no token and no hash
 *   { type: 'principal_subscribed', requestId, sessions: [{ sessionId, journalId, headSeq, gap? }] } — #9118 (S3 of #9112) reply to principal_subscribe, sent ONLY to the agent principal that asked; `gap` ({ reason, fromSeq?, toSeq? }) says the cursor could not be honored exactly (evicted, journal_reset, restart_loss, unknown_cursor)
 *   { type: 'principal_event', requestId?, sessionId, journalId, journalSeq, ts, eventType, data, truncated?, replay? } — #9118 one normalized, redacted journal event for a subscribed principal (never raw PTY, never thinking text); `journalSeq` not `seq`: the transport stamps its own `seq` on every frame; replay:true for a replayed event
 *   { type: 'principal_live_fence', requestId, sessionId, journalId, journalSeq } — #9118 end of the replay: every event after this journalSeq is live
 *   { type: 'principal_gap', requestId?, sessionId, journalId, reason, fromSeq?, toSeq?, ended } — #9118 events the principal cannot get (reason evicted|journal_reset|restart_loss|unknown_cursor) or, with ended:true, a subscription the daemon ended (held_overflow, backpressure, audit_unavailable): subscribe again
 *   { type: 'principal_events_page', requestId, sessionId, journalId, events[], headSeq, cursor, more, gap? } — #9118 reply to principal_events_read (limit <= 200); `cursor` is what the next read passes
 *   { type: 'principal_pending_permissions_result', requestId, generatedAt, permissions[{ requestId, sessionId, tool, floored, explicitConsent, nonDelegable, origin: 'in_process'|'hook', createdAt|null, expiresAt|null, description? }], truncated } — #9119 reply to principal_pending_permissions, sent ONLY to the agent principal that asked; at most 100 requests oldest first (`truncated` says more existed); resolved and expired requests are excluded (`generatedAt` is the freshness); `description` is the bounded, sanitised one and is present ONLY when `floored` is false; NEVER the tool input
 *   { type: 'principal_sessions_snapshot_result', requestId, generatedAt, sessions[{ sessionId, name, provider, status: { isBusy, busyReason: 'turn'|'background-shells'|null, starting }|null, declaredStatus: { state, summary, next?, blockedOn?, etaMinutes?, decision?, updatedAt, source }|null, model: { requested, observed }|null, blockers[{ code, detail? }], leaseHolder: null (S8), lastActivityAt|null }], truncated, principal? } — #9120 reply to principal_sessions_snapshot, sent ONLY to the agent principal that asked; at most 100 rows in request order (`truncated` says more existed); `blockers` is the #8281 handoff-blocker list (EMPTY means nothing can still act; a row whose read failed carries [{ code: 'unavailable' }], never an empty list); no cwd, history, cost or capability field
 *   { type: 'orchestration_action_ack', requestId?, action, runId, gateId? } — terminal success echo for a mutating orchestration action (#6691)
 *
 * Encrypted envelope (bidirectional, wraps any message above after key exchange):
 *   { type: 'encrypted', d: '<base64 ciphertext>', n: <nonce counter> }
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Error response taxonomy (see docs/error-taxonomy.md for the full contract)
 * ─────────────────────────────────────────────────────────────────────────────
 * The server emits three distinct error message types. Clients must handle all
 * three, and handlers must pick the type that best matches the failure class.
 * Do NOT rename or remove these types — existing clients depend on them.
 *
 *   1. { type: 'error', code, message, requestId?, correlationId?, details? }
 *        Transport / protocol / validation errors. Client-caused.
 *        Emitted for: invalid JSON, schema validation failures, auth failures.
 *        Sent by: ws-auth.js, ws-server._handleMessage (schema path), handler-utils.sendError.
 *        Client behavior: surface message, do not retry automatically.
 *
 *   2. { type: 'server_error', message, recoverable, correlationId?, category?, sessionId? }
 *        Server-side handler failure or unhandled exception. Not the client's fault.
 *        Emitted for: unhandled errors in _handleMessage, ws-broadcaster failures,
 *        repo listing failures, encryption key-exchange timeouts.
 *        `recoverable: true`  — client may retry the request.
 *        `recoverable: false` — client should reconnect (fatal connection state).
 *        Sent by: ws-server._handleMessage (catch path), ws-history.js, ws-auth.js,
 *        ws-broadcaster.js, repo-handlers.js.
 *
 *   3. { type: 'session_error', message, sessionId?, code?, category?, recoverable? }
 *        Session-scoped operation error. Tied to a specific session or to the
 *        client's active session context (may be null when no session exists).
 *        Emitted for: session not found, session-token mismatch, input while paused,
 *        provider does not support feature, invalid session operation arguments,
 *        checkpoint/conversation/environment operation failures.
 *        Sent by: handlers/*-handlers.js via ctx.send.
 *        Client behavior: surface message, clear loading state for the session.
 *
 * Rule of thumb for handler authors:
 *   - The WS message was malformed or failed schema validation → `error`
 *   - The handler threw an unexpected exception → `server_error` (handled by outer catch)
 *   - A session operation failed in an expected, user-facing way → `session_error`
 */
export class WsServer {
  constructor({ port, apiToken, cliSession, sessionManager, defaultSessionId, authRequired = true, pushManager = null, maxPayload, noEncrypt, keyExchangeTimeoutMs, localhostBypass, tokenManager, pairingManager, serverIdentity = null, maxPendingConnections, maxPendingConnectionsPerSource, backpressureThreshold, environmentManager, orchestrationManager = null, schedulerEngine = null, sessionCiWatcher = null, daemonUpdate = null, config = null, diagnosticsRateLimit = null, devicePreferences = null, pagesStore = null, pagesRateLimiter, principalStore = null, principalTimers = null, principalJournal = null, principalAuditor: auditor = createPrincipalAuditor() } = {}) {
    this.port = port
    this.apiToken = apiToken
    this._tokenManager = tokenManager || null
    this._pairingManager = pairingManager || null
    // #9116: the agent-principal credential store (principal-store.js). Null where the
    // caller built none: then no principal can authenticate and every principal
    // connection (there can be none) is treated as invalid. Timers are injectable so a
    // test can drive the per-connection expiry without waiting.
    this._principalAuditor = auditor
    this._principalStore = principalStore || null
    this._principalTimers = principalTimers || { setTimeout, clearTimeout }
    // #9118: the daemon-side normalized event journal (principal-journal.js) behind the
    // agent principal's read path. Null where the caller built none: then nothing is
    // journaled and `principal_subscribe` / `principal_events_read` refuse.
    this._principalJournal = principalJournal || null
    this._principalSubscriptions = null
    // Journal only sessions the SessionManager currently holds (never a late frame about a gone one)
    if (this._principalJournal && typeof sessionManager?.getSession === 'function') {
      this._principalJournal.setLiveness((id) => sessionManager.getSession(id) != null)
      this._principalJournal.setSessionName((id) => principalSessionName(sessionManager.getSession(id)))
    }
    // #5536 — long-lived Ed25519 identity keypair. Its secret half signs each
    // connection's ephemeral exchange public key (eager + discrete paths) so a
    // pinned client can verify the exchange key came from this daemon. Null when
    // pinning is unavailable — in that case the server signs nothing and the
    // exchange stays TOFU (backward compatible: old clients never look for a sig).
    this._serverIdentity = serverIdentity || null
    // Runtime config object — exposed to handler dispatch so validators
    // can read settings (e.g. workspaceRoots for cwd allowlist) at
    // message time. May be null in tests that don't pass it through.
    this.config = config || null
    // #7011 — default comes from config.js so the `--max-payload` help text and
    // CONFIG.md quote the same number this fallback applies.
    this._maxPayload = maxPayload || DEFAULT_MAX_PAYLOAD_BYTES
    this.authRequired = authRequired
    this._encryptionEnabled = !noEncrypt
    this._keyExchangeTimeoutMs = keyExchangeTimeoutMs ?? 10_000
    this._localhostBypass = localhostBypass ?? true
    this._maxPendingConnections = maxPendingConnections ?? 20
    // The most connections one source may hold before it authenticates (see
    // preAuthSource). Local connections are limited by this alone.
    this._maxPendingConnectionsPerSource = resolvePendingConnectionsPerSource(maxPendingConnectionsPerSource)
    this._preAuthRefusalLog = { lastAt: 0, suppressed: 0 }
    this._warnedPreAuthLimits = false
    // #5356 (visibility layer): exposure snapshot surfaced in auth_ok so the
    // dashboard can warn about non-loopback binds / public quick tunnels.
    // _boundHost is set in start(); _quickTunnelActive by server-cli when a
    // quick (trycloudflare) tunnel is configured.
    this._boundHost = undefined
    this._quickTunnelActive = false
    // #5555 (sub-item 7): the server's current public tunnel URL as a `wss://`
    // endpoint, set by server-cli once the tunnel is up and updated on a
    // quick-tunnel URL rotation. Surfaced in the auth_bootstrap burst so a
    // reconnecting client always re-learns the live URL. `null` for LAN /
    // no-tunnel deployments.
    this._tunnelUrl = null
    this._backpressureThreshold = backpressureThreshold ?? 1024 * 1024 // 1MB default
    this._backpressureMaxDrops = 10 // close connection after this many consecutive drops
    // #9924: devices recently evicted for backpressure get a reduced connect bootstrap.
    this._evictionBackoff = new EvictionBackoff()
    // #3996: name each limiter so eviction logs and /diagnostics
    // rateLimiters[].name can identify which one is shedding entries.
    this._rateLimiter = new RateLimiter({ name: 'ws' })
    this._principalRateLimiter = new RateLimiter({ name: 'principal-messages' })
    this._principalConnectionLimiter = new RateLimiter({ name: 'principal-connections' })
    // Separate, relaxed limiter for permission/question responses (60 per minute, no burst)
    this._permissionRateLimiter = new RateLimiter({ name: 'permission', windowMs: 60_000, maxMessages: 60, burst: 0 })
    // #6551: dedicated limiter for get_permission_input (the pre-write-diff pull).
    // Each pull can return up to 512K, so it's TIGHTER than the general limiter
    // (30/min + 10 burst vs 100 + 20) to bound cost/egress amplification — a
    // legit diff-review UI pulls at most once per permission prompt, so 40
    // effective/min is generous while capping a self-DoS from one client hammering
    // one requestId.
    this._permissionInputRateLimiter = new RateLimiter({ name: 'permission-input', windowMs: 60_000, maxMessages: 30, burst: 10 })
    // #3737: per-IP limiter for GET /diagnostics. Default 12 req/min + 4 burst
    // — half of /permission since the cost (FS read + session iteration) is
    // comparable but legitimate use is diagnostic, not interactive. Override
    // via constructor opt (tests) or `CHROXY_DIAGNOSTICS_RATE_LIMIT` (deploy:
    // a single integer sets maxMessages, with a 1/3 burst).
    this._diagnosticsRateLimiter = new RateLimiter(
      { name: 'diagnostics', ...resolveDiagnosticsRateLimit(diagnosticsRateLimit) }
    )
    // #5683 — Chroxy Pages. Per-IP limiter for the public `/p/<slug>` route
    // (assets + refreshes are more frequent than diagnostics, hence higher
    // than /diagnostics but still bounded to blunt slug-scanning). The store is
    // injectable for tests; the default is rooted at $CHROXY_CONFIG_DIR /
    // ~/.chroxy/pages; constructing it may recover an interrupted page replace
    // (renames/removes swap dirs under that dir), so tests pass a temp pagesDir.
    // Injectable so tests/deployments can override or DISABLE it (pass null).
    // `!== undefined` (not ||/??) so an explicit null genuinely disables the
    // limiter rather than falling back to the default.
    this._pagesRateLimiter = pagesRateLimiter !== undefined
      ? pagesRateLimiter
      : new RateLimiter({ name: 'pages', windowMs: 60_000, maxMessages: 120, burst: 30 })
    this.pagesStore = pagesStore || new PagesStore({
      pagesDir: configPath('pages'),
    })
    // #6277: host-local user-shell approval store. The create gate holds a spawn
    // here when userShell.requireApproval is on; the host operator approves it
    // out-of-band via the loopback /api/shell routes (or `chroxy shell approve`).
    this._shellApprovalStore = new ShellApprovalStore()
    this._clientSend = createClientSender(log, { mayDeliver: (client, message) => this._mayDeliverTo(client, message) })
    // audit P1-2: when a client's active session changes, re-sync the live
    // terminal mirror gate for BOTH the session it left and the one it joined.
    // Without this a client opted into session A's terminal that switches to B
    // would fall out of A's delivery filter while A's coalescer kept running to
    // nobody (the waste #5837/#5844 set out to kill). _syncTerminalMirror
    // no-ops on a null id, so passing prev=null is safe.
    this._clientManager = new WsClientManager({
      onActiveSessionChanged: (_client, prev, next) => {
        this._syncTerminalMirror(prev)
        this._syncTerminalMirror(next)
      },
    })
    this.clients = this._clientManager.clients // back-compat: expose the raw Map for context objects
    // #4835: per-device active-session memory. Caller can inject a custom
    // store (tests do this with a tmp file path); otherwise we construct
    // the default disk-backed store rooted at $CHROXY_CONFIG_DIR /
    // ~/.chroxy. The store is consumed by ws-history.sendPostAuthInfo on
    // reconnect and updated by session-handlers.handleSwitchSession after
    // every explicit switch.
    this._devicePreferences = devicePreferences || createDevicePreferences()
    // #5821: provider for the current billing-canary snapshot, wired by
    // server-cli after the monitor is constructed (the monitor depends on this
    // WsServer's broadcast, so it's created after — set the provider here once
    // it exists). null = no seed (older boot / tests); the ctx getter folds this in.
    this._billingCanaryProvider = null
    // #4849: lazy startup prune. server-cli calls sessionManager.restoreState()
    // before constructing the WsServer, so any device-pref entry whose
    // activeSessionId is missing here is genuinely orphaned (a session
    // destroyed in a previous run, or one rotated out by the user). The
    // grace window guards against the rare path where restoreState
    // intentionally skipped a session (e.g. corrupted state). prune is a
    // no-op when the device list is empty, so the disk-I/O cost is zero
    // for first-run installs and for users who never connected from
    // ephemeral devices. Threshold env vars:
    //   - CHROXY_DEVICE_PREFS_MAX_AGE_MS — hard age cap (default 90d)
    //   - CHROXY_DEVICE_PREFS_STALE_GRACE_MS — stale-session grace (default 30d)
    // Both can be set to 0 to disable. See #4849.
    if (sessionManager && typeof this._devicePreferences.prune === 'function') {
      try {
        const maxAgeMs = parseDevicePrefsDuration(
          process.env.CHROXY_DEVICE_PREFS_MAX_AGE_MS,
          90 * 24 * 60 * 60 * 1000,
        )
        const staleGraceMs = parseDevicePrefsDuration(
          process.env.CHROXY_DEVICE_PREFS_STALE_GRACE_MS,
          30 * 24 * 60 * 60 * 1000,
        )
        // Only enable stale-session pruning when SessionManager actually
        // exposes getSession. With optional chaining, `getSession?.(id)`
        // silently returns undefined when the method is missing — every
        // session would look "stale" and the prune would evict everything
        // past the grace window. Belt-and-braces: when the predicate is
        // omitted, prune() skips the stale-session arm and only the
        // age-based cap (if any) applies.
        const pruneOpts = {
          maxAgeMs,
          staleSessionGraceMs: staleGraceMs,
        }
        if (typeof sessionManager.getSession === 'function') {
          pruneOpts.sessionExists = (id) => !!sessionManager.getSession(id)
        }
        this._devicePreferences.prune(pruneOpts)
      } catch (err) {
        // A prune failure must never block server startup — the next mutation
        // will reload the file anyway, and the worst case is a slightly
        // larger preferences file.
        log.warn(`device-preferences startup prune failed: ${err.message}`)
      }
    }
    this.httpServer = null
    this.wss = null
    this._pingInterval = null
    this._pendingPermissions = new Map() // requestId -> { resolve, timer }
    // #3637: per-session auto-evaluator iteration counter for the clarify
    // loop cap (#3186). Lives on the WsServer (not per-message-ctx)
    // because handler ctx is spread fresh on every dispatch — without a
    // stable home the counter would reset on every message and the cap
    // would never fire in production. Cleaned up by `_sessionDestroyedHandler`
    // so a long-running server doesn't leak entries for destroyed sessions.
    this._evaluatorIterations = new Map() // sessionId -> iteration count
    // Per-session evaluator-await lock (#3636/#3666). Lives here for the same
    // reason as the counter above: the handler ctx is spread per message, so a
    // lock stored on the ctx itself would be a fresh, empty one every time.
    this._pendingEvaluatorAwaits = new Map() // sessionId -> in-flight promise
    // #7822: bounded process-local input acceptance records. The handler scopes
    // these by session and clientMessageId; session destruction drops the whole
    // bucket. They are intentionally not persisted, so acks describe process
    // retention rather than promising exactly-once across daemon restarts.
    this._inputDedupRecords = new Map() // sessionId -> Map<clientMessageId, record>
    this._permissionSessionMap = new Map() // requestId -> sessionId (for routing responses to correct session)
    // #5704: refcount of permission-INDUCED session subscriptions, per client.
    // clientId -> Map<sessionId, refcount>. _registerPermissionRoute increments
    // it for a new route's auto-subscribe UNLESS that subscription is explicitly
    // owned (the client holds it with refcount 0) — so a permission can never
    // "steal ownership" of an explicit subscription, while a second concurrent
    // permission on an already permission-owned session does count up;
    // _unregisterPermissionRoute (wired to every resolve/expire/cleanup site)
    // decrements it and tears the auto-subscription back down when the count
    // hits zero AND the client is neither active on nor explicitly subscribed to
    // the session. An explicit switch_session/subscribe_sessions ADOPTS the
    // subscription by zeroing this refcount (see _adoptPermissionSubscription),
    // so permission teardown never unsubscribes a client that asked to watch.
    this._permissionSubs = new Map() // clientId -> Map<sessionId, refcount>
    this._hookSecrets = new Set() // per-session hook secrets registered by active CliSessions
    this._sessionHookSecrets = new Map() // sessionId -> hookSecret (for cleanup on session_destroyed)
    this._questionSessionMap = new QuestionRouteMap() // toolUseId -> sessionId (for routing question responses; remembers just-removed routes, #8470)
    // #5563: primary-ownership now lives on the WsClientManager (sessionId →
    // primary clientId) with explicit claim/observe/hand-off semantics, not a
    // last-writer-wins map. `primaryClients` is no longer a server-owned Map;
    // handlers query it through ctx.transport.getPrimary / isPrimary / claim /
    // clear helpers below.
    // #5510: pairing-approval primitive — requestId → requester ws. The
    // requester's WS stays open (pre-auth) after pair_request; on approve/deny/
    // expire/disconnect we look it up here to deliver `pair_result`. Bounded by
    // the PairingManager queue cap; cleaned up on resolution and on disconnect.
    this._pairRequesters = new Map() // requestId -> ws
    // Late-binding wrappers: allows tests to monkey-patch _send/_broadcast
    const self = this
    const sendFn = (ws, msg) => self._send(ws, msg)
    this._broadcaster = new WsBroadcaster({
      clients: this.clients,
      // #5563: share the reverse index owner so session broadcasts + subscriber
      // counts iterate the sessionId→clients index instead of scanning all clients.
      clientManager: this._clientManager,
      sendFn,
      // A principal's frames are decided at the delivery point too (the
      // broadcaster's bound-other-session drop would otherwise discard them).
      principalOpts: () => self._principalPolicyOpts(),
      // #9118: every outgoing session-tagged broadcast is offered once to the journal,
      // whoever receives it. The journal decides what is kept.
      journalTap: this._principalJournal ? (msg) => self._principalJournal.record(msg) : undefined,
      backpressureThreshold: this._backpressureThreshold,
      backpressureMaxDrops: this._backpressureMaxDrops,
    })
    if (this._principalJournal) {
      // Delivered by a dedicated per-subscription direct send (principal-subscriptions.js),
      // each frame through `_send` -> `frameForPrincipal`; never by a broadcast.
      this._principalSubscriptions = new PrincipalSubscriptions({
        journal: this._principalJournal,
        auditRead: (client, sessionId) => this._principalAuditor.read(client, sessionId),
        send: sendFn,
        maySee: (client, sessionId) => client.authenticated === true &&
          principalMaySee(client, sessionId, 'observe', self._principalPolicyOpts()).ok,
        backpressureBytes: this._backpressureThreshold,
      })
    }
    const broadcastFn = (msg, filter) => self._broadcast(msg, filter)
    // Allow vetted session directories while preserving Git access for sessions
    // that inherit the default cwd, even when creation policy excludes it.
    const defaultRoot = sessionManager?.defaultCwd || process.cwd()
    this._fileOps = createFileOps(sendFn, { getConfig: () => self.config, defaultRoot })
    this._permissions = createPermissionHandler({
      sendFn,
      broadcastFn,
      // Used by POST /permission-response, which limits a scoped token to its
      // own session itself — opt in explicitly.
      validateBearerAuth: (req, res) => self._validateBearerAuth(req, res, { allowScoped: true }),
      validateHookAuth: (req, res) => self._validateHookAuth(req, res),
      captureBearer: (req) => captureBearer(self, req),
      bearerStillValid: (captured) => bearerStillValid(self, captured),
      pushManager,
      pendingPermissions: this._pendingPermissions,
      permissionSessionMap: this._permissionSessionMap,
      // #4798: same auto-subscribe helper used by ws-forwarding's dispatch
      // path. Hook-originated HTTP permission requests also need to seed
      // subscribedSessionIds on connected viewers so the settings-handler
      // subscription guard accepts the legitimate response.
      registerPermissionRoute: (requestId, sessionId) => self._registerPermissionRoute(requestId, sessionId),
      // #5704: tear down the permission-induced subscription refcount in lockstep
      // with the map entry on every resolve / expire / cleanup / drain / destroy.
      unregisterPermissionRoute: (requestId) => self._unregisterPermissionRoute(requestId),
      getSessionManager: () => self.sessionManager,
      // Pass pairingManager so the HTTP /permission-response fallback can
      // enforce session binding — see 2026-04-11 audit blocker 5.
      pairingManager: this._pairingManager,
      // #2831: let the permission handler tell a CliSession that a hook
      // permission belonging to it is outstanding so the session's
      // 5-min inactivity timer can pause until the user responds.
      findSessionByHookSecret: (secret) => self._findSessionByHookSecret(secret),
      // #3059: audit HTTP user-initiated permission responses. Late-bound
      // via getter because _permissionAudit is constructed after this call.
      getPermissionAudit: () => self._permissionAudit,
    })
    // Handler context (#5558): role-scoped namespaces, not a flat god-context.
    // Each bucket declares what a handler couples to — transport (send/
    // broadcast/subscribe), sessions (the session managers), permissions
    // (audit + routing maps), services (managers + config + fileOps), runtime
    // (drain flag, provider dirs, evaluator counters). Late-bound via getters
    // for test compat (tests may reassign the underlying server properties).
    // The single source of truth for the shape is ws-handler-context.js.
    this._handlerCtx = {
      transport: {
        send: sendFn,
        broadcast: broadcastFn,
        broadcastToSession: (sid, msg, filter) => self._broadcastToSession(sid, msg, filter),
        broadcastSessionList: ({ refreshStartupRestoreReport = false } = {}) => {
          const allSessions = self.sessionManager.listSessions()
          const report = refreshStartupRestoreReport ? self.sessionManager.getStartupRestoreReport?.() : undefined
          for (const [ws, c] of self.clients) {
            if (c.authenticated && ws.readyState === 1) {
              const sessions = c.boundSessionId
                ? allSessions.filter(s => s.sessionId === c.boundSessionId)
                : allSessions
              const startupRestoreReport = report && canReceiveStartupRestoreReport(c) ? report : undefined
              sendFn(ws, { type: 'session_list', sessions, ...(startupRestoreReport ? { startupRestoreReport } : {}) })
            }
          }
        },
        // #5563: index-maintaining mutators for client subscription / active
        // session. Handlers MUST route subscription + active-session changes
        // through these (NOT bare `client.subscribedSessionIds.add()` /
        // `client.activeSessionId = x`) so the sessionId→clients reverse index
        // can never drift from the per-client Sets.
        subscribeClient: (client, sid) => {
          // #5704: an EXPLICIT subscribe (switch_session / subscribe_sessions /
          // session-create auto-sub all route through here) adopts the
          // subscription — zero any permission-induced refcount so permission
          // teardown can never tear down a subscription the client asked for.
          self._adoptPermissionSubscription(client.id, sid)
          self._clientManager.subscribe(client, sid)
        },
        unsubscribeClient: (client, sid) => {
          // #5704: an explicit unsubscribe also drops any permission refcount —
          // the client chose to stop watching; a later permission teardown must
          // not be a no-op-that-leaks the bookkeeping entry.
          self._adoptPermissionSubscription(client.id, sid)
          self._clientManager.unsubscribe(client, sid)
        },
        isConnectionAuthorized: (client) => self._isConnectionAuthorized(client),
        setActiveSession: (client, sid) => self._clientManager.setActiveSession(client, sid),
        // #5563: explicit primary-ownership surface. `updatePrimary` is the
        // first-input adoption path (claims if unclaimed, no-op if already
        // primary, REJECTED-without-side-effects if another client owns it).
        // `claimPrimary` is the explicit claim/hand-off path (force=true for an
        // operator-driven hand-off). `getPrimary`/`isPrimary` are reads used by
        // the input_conflict gate. `clearPrimary` is the destroy/cleanup path.
        updatePrimary: (sid, cid) => self._updatePrimary(sid, cid),
        claimPrimary: (sid, cid, opts) => self._claimPrimary(sid, cid, opts),
        getPrimary: (sid) => self._clientManager.getPrimary(sid),
        isPrimary: (sid, cid) => self._clientManager.isPrimary(sid, cid),
        clearPrimary: (sid) => self._clearPrimary(sid),
        // #5837: re-evaluate the terminal-mirror coalescer gate for a session
        // after its subscriber set changes (handlers call this on subscribe/
        // unsubscribe; departure is handled server-side in _handleClientDeparture).
        syncTerminalMirror: (sid) => self._syncTerminalMirror(sid),
        sendSessionInfo: (ws, sid) => self._sendSessionInfo(ws, sid),
        replayHistory: (ws, sid, opts) => self._replayHistory(ws, sid, opts),
        // #7340: re-assert a session's live subagents after a replay wiped them.
        reseedActiveAgents: (ws, sid) => self._reseedActiveAgents(ws, sid),
        // #7457: re-assert the questions a session is still blocked on, after a
        // replay's end frame let the client's sweep stamp them '(resolved)'.
        resendPendingQuestions: (ws, sid) => self._resendPendingQuestions(ws, sid),
        // #9734: the queue snapshot, after a full-history replay's end frame.
        sendOutgoingQueueSnapshot: (ws, sid) => self._sendOutgoingQueueSnapshot(ws, sid),
        // #8340: the permission-card counterpart, for the replay path that ends
        // its own `history_replay_end` outside `replayHistory` (request_full_history).
        // Wired straight to the per-session implementation, NOT through a
        // `_resendPendingPermissions` method: that name is the legacy `(ws)`
        // connect-time delegate (test compat), and a same-named wrapper here was
        // silently shadowed by it, dropping `sid` (unfiltered resend).
        resendPendingPermissions: (ws, sid) => resendPendingPermissionsForSession(self._historyCtx, ws, sid),
        get clients() { return self.clients },
      },
      sessions: {
        get sessionManager() { return self.sessionManager },
        get cliSession() { return self.cliSession },
      },
      permissions: {
        permissions: this._permissions,
        get permissionAudit() { return self._permissionAudit },
        pendingPermissions: this._pendingPermissions,
        permissionSessionMap: this._permissionSessionMap,
        // #5704: the resolver in settings-handlers (WS permission_response) must
        // route its map delete through this so the permission-induced
        // subscription refcount is decremented in lockstep — same hook the HTTP
        // resolver uses via createPermissionHandler.
        unregisterPermissionRoute: (requestId) => self._unregisterPermissionRoute(requestId),
        questionSessionMap: this._questionSessionMap,
      },
      services: {
        get pushManager() { return self.pushManager },
        // #5510: pairing-approval primitive — host-level approve/deny handlers.
        get pairingManager() { return self._pairingManager },
        get checkpointManager() { return self._checkpointManager },
        // #6006: the token lifecycle manager — exposed so the primary-gated
        // `revoke_token` handler can fire the operator panic button
        // (TokenManager.revoke()). Null when auth is disabled (--no-auth).
        get tokenManager() { return self._tokenManager },
        // #9116: the agent-principal store and the call that ends one principal's
        // connections (revoke): the strict-primary `principal_admin_*` handlers.
        get principalStore() { return self._principalStore },
        get authRequired() { return self.authRequired },
        get principalAuditor() { return self._principalAuditor },
        get principalJournal() { return self._principalJournal },
        get principalSubscriptions() { return self._principalSubscriptions },
        endPrincipalConnections: (selector, reason) => self._endPrincipalConnections(selector, reason),
        drainPrincipalQueues: (selector) => self._drainPrincipalQueues(selector),
        get devPreview() { return self._devPreview },
        get webTaskManager() { return self._webTaskManager },
        get environmentManager() { return self.environmentManager },
        // #4835: per-device active-session memory. handleSwitchSession writes
        // here after every successful switch so the next reconnect can
        // restore the same session.
        get devicePreferences() { return self._devicePreferences },
        fileOps: this._fileOps,
        // Runtime config exposed to handlers so validators (e.g.
        // validateCwdAllowed) can consult workspaceRoots, feature flags,
        // etc. Late-bound so test harnesses that mutate this.config after
        // construction still see the updated value.
        get config() { return self.config },
        // #5554: the per-skill usage recorder lives on the SessionManager (it
        // records activations at session creation); the Skills inventory handler
        // reads its aggregates to join lastUsed / count / repos onto the snapshot.
        get skillsUsageRecorder() { return self.sessionManager?.skillsUsageRecorder ?? null },
        resolvePairRequester: (requestId, result) => self._resolvePairRequester(requestId, result),
        broadcastPairResolved: (requestId, reason) => self._broadcastPairResolved(requestId, reason),
        // #6277: the create gate reads this to HOLD a user-shell spawn pending
        // host approval. Late-bound so it tracks the server instance.
        get shellApprovalStore() { return self._shellApprovalStore },
        // #5966: the bounded RepoEventStore the GitHub-webhook receiver fills
        // (github-webhook.js) and the Control Room repo-events survey drains.
        // Lazily created on the first webhook delivery, so null until then —
        // the survey handler treats a null store as an empty (schema-valid) feed.
        get repoEventStore() { return self._repoEventStore ?? null },
        // #6540: repo-events webhook-secret config surface. `webhookPayloadUrl`
        // derives the GitHub payload URL from the live tunnel/LAN origin;
        // `repoWebhookDeliveries` is the in-memory recent-delivery ring the HTTP
        // webhook receiver fills (null until the first delivery);
        // `setWebhookSecretCache` lets the config handler refresh the in-process
        // hot cache after a set/rotate/clear so live deliveries pick it up without
        // a keychain re-read (and a rotate never serves a stale cached value).
        get webhookPayloadUrl() { return self.getWebhookPayloadUrl() },
        get repoWebhookDeliveries() { return self._repoWebhookDeliveries ?? null },
        setWebhookSecretCache: (value) => {
          self._githubWebhookSecret = (typeof value === 'string' && value.length > 0) ? value : null
        },
        // #6691: the OrchestrationManager, wired for real in E-4. Null until then
        // (and whenever the feature is off) — the handlers treat a null manager
        // as "engine not running" and reply with an unavailable error.
        get orchestrationManager() { return self._orchestrationManager ?? null },
        // #6871: the SchedulerEngine, for the scheduled-tasks panel's gate +
        // quarantine readout. Null whenever scheduled execution is disabled (the
        // default) — the handlers report that as "not armed" rather than hiding
        // it. Late-bound so it tracks the server instance.
        get schedulerEngine() { return self._schedulerEngine ?? null },
        // #7427: the SessionCiWatcher. The `session_pr_status_request` handler
        // feeds its survey snapshot to `observe()`, so opening the dashboard
        // ARMS the watch rather than waiting on the sweep's five-minute
        // discovery pass. Null when the watcher is off; the handler no-ops.
        get sessionCiWatcher() { return self._sessionCiWatcher ?? null },
        // #8331: the daily-daemon update banner's status + request files.
        get daemonUpdate() { return self._daemonUpdate ?? null },
      },
      runtime: {
        get draining() { return self._draining },
        // Multi-provider data dirs (#2965): computed fresh each access so new
        // provider registrations are reflected without restarting the server.
        get projectsDirs() { return getProviderDataDirs().map(d => join(d, 'projects')) },
        // #7828: the same dirs, TAGGED with the provider that owns each, so a
        // discovered conversation carries its provider instead of being assumed Claude.
        get transcriptSources() { return getProviderTranscriptSources() },
        get userAgentsDirs() { return getProviderDataDirs().map(d => join(d, 'agents')) },
        // #3637: stable per-session auto-evaluator iteration counter (#3186).
        // See WsServer constructor for the lifecycle rationale.
        evaluatorIterations: this._evaluatorIterations,
        pendingEvaluatorAwaits: this._pendingEvaluatorAwaits,
        inputDedupRecords: this._inputDedupRecords,
      },
    }
    // Fail loudly if the production ctx ever drifts from the declared shape.
    // #5579: deep assert so a CTX_NAMESPACES field forgotten on _handlerCtx
    // fails at construction, not as a silent `undefined` read in prod. The
    // deep check uses `key in bucket`, which does NOT invoke getters — so the
    // late-bound getter fields (config, skillsUsageRecorder, projectsDirs, …)
    // are verified present without triggering their side effects. One-time
    // cost at startup is acceptable.
    assertCtxShape(this._handlerCtx, { deep: true })

    // Context objects for extracted modules (ws-auth.js, ws-history.js)
    this._historyCtx = {
      get clients() { return self.clients },
      // #9892: what the event normalizer holds for a stream that history already has,
      // so a replay snapshot can say how much of the live stream it already covers.
      bufferedDeltaLength: (sessionId, messageId) => self._normalizer.bufferedDeltaLength(sessionId, messageId),
      // #5563: index-maintaining active-session mutator for the post-auth
      // restore path (ws-history.js sets activeSessionId once per connect).
      setActiveSession: (client, sid) => self._clientManager.setActiveSession(client, sid),
      // #5731 T5 / #5623 / #5613: current primary owner for a session, so
      // sendSessionInfo can re-sync `session_role` on reconnect/tab-switch
      // (otherwise the presence badge goes stale — the role is only ever
      // broadcast on an actual primary change via _announcePrimary).
      getPrimary: (sid) => self._clientManager.getPrimary(sid),
      get sessionManager() { return self.sessionManager },
      get cliSession() { return self.cliSession },
      get defaultSessionId() { return self.defaultSessionId },
      get serverMode() { return self.serverMode },
      serverVersion: SERVER_VERSION,
      get latestVersion() { return self._latestVersion },
      // #8268 — id of the dashboard bundle on disk NOW (re-evaluated per auth_ok, so a
      // rebuilt dist is seen without a restart). null when no dist is built.
      get dashboardBuildId() { return getDashboardBuildId() },
      get gitInfo() { return self._gitInfo },
      get encryptionEnabled() { return self._encryptionEnabled },
      // #5536 — identity keypair for signing the eager exchange public key.
      get serverIdentity() { return self._serverIdentity },
      get localhostBypass() { return self._localhostBypass },
      // #6564 — a POSITIVE "an edge could be in front" signal. Any of: a running
      // Quick/named tunnel (_quickTunnelActive / _tunnelUrl), OR an operator-supplied
      // external URL (config.externalUrl — SKIP_TUNNEL mode, where the operator runs
      // their own reverse proxy in front, exactly the unknown-edge case). When true,
      // the localhost plaintext bypass is gated off (see ws-history).
      get tunnelActive() { return self._quickTunnelActive || self._tunnelUrl != null || Boolean(self.config?.externalUrl) },
      get keyExchangeTimeoutMs() { return self._keyExchangeTimeoutMs },
      protocolVersion: SERVER_PROTOCOL_VERSION,
      minProtocolVersion: MIN_PROTOCOL_VERSION,
      get webTaskManager() { return self._webTaskManager },
      get agentConnections() { return self.config?.agentConnections ?? [] },
      send: sendFn,
      broadcast: broadcastFn,
      getConnectedClientList: (forClient) => self._getConnectedClientList(forClient),
      get permissions() { return self._permissions },
      // #9924: consulted by sendPostAuthInfo to reduce a recently evicted device's bootstrap.
      get evictionBackoff() { return self._evictionBackoff },
      // #3760: effective inactivity timeout, surfaced in auth_ok so clients
      // render their ActivityIndicator timeout warning against the real
      // configured value. Late-bound so test harnesses mutating this.config
      // after construction are reflected. #3905 adds the parallel hard-cap.
      get resultTimeoutMs() { return self.config?.resultTimeoutMs ?? null },
      get hardTimeoutMs() { return self.config?.hardTimeoutMs ?? null },
      // #4477: effective stream-stall recovery window in ms. null = use
      // BaseSession's DEFAULT_STREAM_STALL_TIMEOUT_MS (5min); 0 = operator
      // explicitly disabled stall recovery (preserved as-is on the wire so
      // the dashboard chip can hide instead of rendering against a
      // disabled timer).
      get streamStallTimeoutMs() { return self.config?.streamStallTimeoutMs ?? null },
      // #5986 (epic #5982): whether the embedded user-shell terminal is enabled
      // (userShell.enabled). Surfaced in auth_ok's capability map so the
      // dashboard can show/hide the "New shell" affordance fail-closed (the
      // user-shell provider is hidden from listProviders, so the picker can't
      // advertise it). Late-bound getter so a test mutating self.config is seen.
      get userShellEnabled() { return isUserShellEnabled(self.config) },
      // #6481 (epic #6469): whether the opt-in IDE feature surface is enabled on
      // this server (config.features.ide / CHROXY_ENABLE_IDE). Surfaced as the
      // `ide` capability so clients gate IDE UI. Late-bound getter so a test
      // mutating self.config is seen.
      get ideEnabled() { return isIdeFeatureEnabled(self.config) },
      // #8619: whether the operator has opted in to Auto permission mode
      // (`allowAutoPermissionMode: true` in the local config) — the same gate
      // `set_permission_mode` enforces (settings-handlers.js). Surfaced as the
      // `autoPermissionMode` capability so a client can disable Auto in its
      // mode pickers and say WHY. Late-bound getter so a test mutating
      // self.config is seen.
      get autoPermissionModeAllowed() { return self.config?.allowAutoPermissionMode === true },
      // Truthful by construction: read off the manager that will actually name the session,
      // not off the config that was meant to configure it. Late-bound like its neighbours.
      get projectSessionNames() { return self.sessionManager?.sessionNaming === 'project' },
      // #6691: whether the orchestration harness is enabled on THIS server,
      // surfaced as the `orchestration` capability so the dashboard reveals the
      // Runs surface. Server-wide gate, not token-scoped; fail-closed.
      get orchestrationEnabled() { return isOrchestrationEnabled(self.config) },
      // #6006: whether the operator panic button (revoke_token) can fire — true
      // iff a usable rotating TokenManager exists (i.e. auth is on). Mirrors the
      // token-handlers availability check (`typeof revoke === 'function'`) so the
      // capability never advertises a button that would only get REVOKE_UNAVAILABLE.
      // Surfaced as the `tokenRevoke` capability, further gated to primary-token
      // clients in ws-history so a paired device never sees the affordance.
      get tokenRevocable() { return self._tokenManager != null && typeof self._tokenManager.revoke === 'function' },
      // #4835: per-device active-session memory consulted during reconnect.
      // sendPostAuthInfo treats this as optional, but production wiring
      // always supplies the default disk-backed store from the WsServer
      // constructor.
      get devicePreferences() { return self._devicePreferences },
      // #5356: exposure snapshot (non-loopback bind / public quick tunnel)
      // surfaced in auth_ok so the dashboard can render a warning banner.
      // null until start() has bound a socket.
      get exposure() { return self.exposure },
      // #8331: the update-banner status, sent post-auth to strict-primary clients only.
      get daemonUpdate() { return self._daemonUpdate ?? null },
      // #5821: current billing-canary snapshot, seeded into auth_ok so a
      // freshly-connected client renders the billing banner immediately. null
      // until a provider is wired (server-cli sets it post-construct) — live
      // changes still arrive via the `billing_canary` broadcast.
      get billingCanary() {
        try { return self._billingCanaryProvider ? self._billingCanaryProvider() : null }
        catch { return null }
      },
      // #5555 (auth_bootstrap): file ops + provider agent dirs so the
      // connect-time bootstrap burst can compute the slash-command / agent
      // lists inline (same payloads the list_* request handlers produce),
      // letting the client skip its 3-request connect-time round trip.
      get fileOps() { return self._fileOps },
      get userAgentsDirs() { return getProviderDataDirs().map(d => join(d, 'agents')) },
      // #8151 round-2 review (Critical 1) — `sendAuthBootstrap`
      // (ws-history.js) reads this to resolve the daemon's actual default
      // provider (`resolveDaemonDefaultProvider`), the same value
      // `_handlerCtx.services.config` feeds to the `list_providers`
      // handler (settings-handlers.js). Before this getter existed,
      // `_historyCtx` had no `config`/`services` key at all, so
      // `auth_bootstrap.defaultProvider` was unconditionally
      // `DEFAULT_PROVIDER` (then claude-tui) in every real connection — the C3
      // fix's own test only ever built its ctx by hand and never caught
      // this, because a hand-built ctx is exactly the shape the fix
      // assumed, not the shape the real server actually produces. Both
      // ctx objects read the SAME `self.config` — the one property on the
      // WsServer instance itself — so `provider_list` and `auth_bootstrap`
      // cannot report two different "daemon default" values again, even
      // though `_handlerCtx` nests its copy under `services` and this one
      // is flat (matching this ctx's existing `fileOps`/`tunnelUrl` shape).
      get config() { return self.config },
      // #5555 (sub-item 7): the current public tunnel URL (wss://), folded into
      // the auth_bootstrap burst so a reconnecting client always re-learns the
      // live URL — the durable recovery path when a quick-tunnel rotation
      // happened while the client was offline. null for LAN / no-tunnel.
      get tunnelUrl() { return self._tunnelUrl },
    }
    this._authCtx = {
      get clients() { return self.clients },
      get authRequired() { return self.authRequired },
      isTokenValid: (token) => self._isTokenValid(token),
      get authFailures() { return self._authFailures },
      get principalAuthFailures() { return self._principalAuthFailures },
      get principalConnectionLimiter() { return self._principalConnectionLimiter },
      get benignPairAttempts() { return self._benignPairAttempts },
      get pairingManager() { return self._pairingManager },
      get principalStore() { return self._principalStore },
      get principalAuditor() { return self._principalAuditor },
      // #5536 — identity keypair for signing the discrete exchange public key.
      get serverIdentity() { return self._serverIdentity },
      get activeSessionId() {
        // Linking-mode default: return null so paired tokens are NOT auto-bound
        // to a specific session. The QR shown by the dashboard is intended as a
        // general "link this device" code that lets the app create/switch
        // sessions freely. Auto-binding to defaultSessionId/firstSessionId
        // (the prior behavior) silently produced session-locked tokens, so
        // every newly-paired phone hit "Device paired to one session" the
        // moment it tried to open another tab.
        //
        // Session-bound pairings are still possible via the per-client
        // boundSessionId path; a future "Share this session" UI can opt in by
        // creating a session-scoped pairing through a different code path.
        return null
      },
      send: sendFn,
      onAuthSuccess: (ws, client) => {
        // #9116: a principal connection ends at its own expiry even if it never sends.
        if (client.principal != null) self._armPrincipalExpiry(ws, client)
        // If paired, include sessionToken in auth_ok response
        if (client._sessionToken) {
          self._sendPostAuthInfo(ws, { sessionToken: client._sessionToken })
          delete client._sessionToken
        } else {
          self._sendPostAuthInfo(ws)
        }
        self._broadcastClientJoined(client, ws)
      },
      minProtocolVersion: MIN_PROTOCOL_VERSION,
      serverProtocolVersion: SERVER_PROTOCOL_VERSION,
      flushPostAuthQueue: (ws, queue) => self._flushPostAuthQueue(ws, queue),
      // #5510: register the requester's still-open ws so a later approve/deny
      // can reach it, and fan `pair_pending` out to host-level surfaces.
      registerPairRequester: (requestId, ws) => self._pairRequesters.set(requestId, ws),
      broadcastPairPending: (msg) => self._broadcastPairPending(msg),
    }

    this.pushManager = pushManager
    // #9530: registrations restored from disk name the credential that made them;
    // drop the ones whose credential was revoked, expired or rotated meanwhile.
    this._pruneDurablePushOwners()
    // And check again before every send: a pairing token's expiry is only noticed
    // when the store next looks at it, which can be an hour away.
    this.pushManager?.setDurableOwnerCheck?.(() => this._pruneDurablePushOwners())

    // Permission audit trail
    this._permissionAudit = new PermissionAuditLog()

    // Auth rate limiting: track failed attempts per IP
    this._authFailures = new Map() // ip -> { count, firstFailure, blockedUntil }
    this._principalAuthFailures = new Map()
    // Lenient pairing rate limiter (#3019) — caps already_used/expired hammering
    // without locking out users who legitimately rescan a stale QR a few times.
    // Strictly separate from _authFailures: a benign breach must NOT disable
    // genuine brute-force protection for the same IP.
    this._benignPairAttempts = new Map() // ip -> { count, windowStart, blockedUntil }
    this._authCleanupInterval = null

    // Multi-session support: prefer sessionManager, fall back to single cliSession
    this.sessionManager = sessionManager || null
    this._principalStore?.startUpkeep()
    this._principalCoverageTimer = null
    this._principalCoverageChanged = () => this._refreshPrincipalCoverage()
    if (this._principalJournal) {
      this._principalJournal.setTimeObserver((time) => this._principalStore?.observeTime(time))
      this._principalJournal.setCoverage((id) => {
        const readers = new Map()
        const opts = this._principalPolicyOpts()
        for (const { principal, key, since } of this._principalStore?.historyReaders() ?? []) {
          if (principalMaySee({ principal }, id, 'observe', opts).ok) readers.set(principal.principalId, { key, since })
        }
        return readers
      })
      this._principalStore?.on('change', this._principalCoverageChanged)
      this._principalStore?.brakes?.killSwitch?.on('change', this._principalCoverageChanged)
      this._refreshPrincipalCoverage()
    }
    this.environmentManager = environmentManager || null
    // #7552: a session opening or closing inside a container environment changes
    // `EnvironmentInfo.sessions`, which the dashboard's Environments panel both
    // RENDERS ("N connected") and gates its Destroy button on. Nothing else
    // re-sends the list on session lifecycle — the four `environment_list` emit
    // sites in feature-handlers.js fire on env list/create/destroy requests
    // only — so without this the panel would show a stale count for as long as
    // it stays mounted, and the destroy guard would be deciding from it. Cheap
    // and quiet: EnvironmentManager emits only on a REAL tag change.
    if (this.environmentManager && typeof this.environmentManager.on === 'function') {
      this._environmentSessionsChangedHandler = () => {
        try {
          // #7596: fan the environment list to UNBOUND (host) clients only.
          // This is the most frequent leak path — it fires on every session
          // open/close — so a plain broadcast would stream the host-level
          // surface to every bound (share-a-session) listener continuously.
          broadcastEnvironmentList(
            (msg, filter) => this._broadcast(msg, filter),
            this.environmentManager.list(),
          )
        } catch (err) {
          log.warn(`environment_list re-broadcast failed: ${err?.message || err}`)
        }
      }
      this.environmentManager.on('environment_sessions_changed', this._environmentSessionsChangedHandler)

      // #7601: fast-path for a CHROXY-initiated environment stop/restart. The
      // #7601 liveness poll is the mandatory detector (an EXTERNAL `docker stop`
      // fires no event), but a `containers_action stop`/`restart` DOES emit here
      // — so surface CONTAINER_VANISHED on the environment's bound sessions
      // immediately rather than waiting up to a poll interval. A restart bounces
      // the container (stop then start), severing every session's `docker exec`
      // binding, so it surfaces a vanish too (the #7599 message covers "stopped,
      // restarted, or removed"; #7602 owns the re-attach). Bridged via
      // `env.sessions` reusing the destroy-with-sessions fan-out shape — NO
      // SessionManager handle is injected into EnvironmentManager.
      this._environmentStoppedHandler = ({ id } = {}) => this._surfaceContainerVanishedForEnvironment(id, 'environment_stopped')
      // #7602: a RESTART ends with the container running again, and `restart()`
      // has already awaited `docker restart` and set `status: 'running'` before
      // emitting — so re-attach right here instead of leaving it to the poll.
      // Order is load-bearing: the vanish must surface FIRST (that is what arms
      // the latch whose clearing IS the recovery edge). A `stop` gets no
      // re-attach — its container is, correctly, still down.
      this._environmentRestartedHandler = ({ id } = {}) => {
        this._surfaceContainerVanishedForEnvironment(id, 'environment_restarted')
        try {
          this.sessionManager?.reattachEnvironmentSessions?.(id, 'environment_restarted')
        } catch (err) {
          log.warn(`[environment_restarted] re-attach fan-out failed for env ${id}: ${err?.message || err}`)
        }
      }
      this.environmentManager.on('environment_stopped', this._environmentStoppedHandler)
      this.environmentManager.on('environment_restarted', this._environmentRestartedHandler)
    } else {
      this._environmentSessionsChangedHandler = null
      this._environmentStoppedHandler = null
      this._environmentRestartedHandler = null
    }
    // #6691 (E-4): the OrchestrationManager (null when the feature is off). Its
    // run_delta events are forwarded to host-level clients by server-cli via
    // _broadcastOrchestrationDelta; the handlers read it off ctx.services.
    this._orchestrationManager = orchestrationManager || null
    // #6871: nullable by design — null whenever scheduled execution is disabled.
    this._schedulerEngine = schedulerEngine || null
    // #7427: the CI watcher, so the on-demand PR-survey handler can arm it.
    // Null when `sessionCi.watch` is off. The WsServer only hands it to
    // handlers — it never starts, stops or ticks it (server-cli owns that).
    this._sessionCiWatcher = sessionCiWatcher || null
    // #8331: the daily-daemon update status (null unless server-cli built and
    // started one). Its `change` events fan out to STRICT-PRIMARY, UNBOUND clients
    // only. close() unsubscribes AND closes it, so every teardown path that closes
    // this server (shutdown, emergencyCleanup) also stops its watcher and timers.
    this._daemonUpdate = daemonUpdate || null
    this._daemonUpdateChangeHandler = null
    if (this._daemonUpdate && typeof this._daemonUpdate.on === 'function') {
      this._daemonUpdateChangeHandler = (status) => this._broadcastDaemonUpdateStatus(status)
      this._daemonUpdate.on('change', this._daemonUpdateChangeHandler)
    }
    this.defaultSessionId = defaultSessionId || null
    this._checkpointManager = new CheckpointManager()

    // Register/unregister per-session hook secrets and clean up checkpoints on lifecycle events.
    // Handlers are stored on `this` so close() can remove them — without this, a long-lived
    // SessionManager keeps every retired WsServer pinned in memory and replays events to
    // closed instances. Symmetric with _pairingRefreshedHandler / _tokenRotatedHandler.
    if (sessionManager && typeof sessionManager.on === 'function') {
      this._sessionCreatedHandler = ({ sessionId }) => {
        const entry = sessionManager.getSession(sessionId)
        this._registerSessionHookSecretIfMissing(sessionId, entry)
        this._attachPermissionAuditSink(sessionId, entry)
        // #9118: every create or restore of an id is a NEW incarnation: a fresh journal
        try { this._principalJournal?.beginIncarnation(sessionId) } catch (err) { log.warn(`principal journal incarnation failed: ${err?.message || err}`) }
      }
      // #9118: canonical removal (every destroy path and the restore-rebind branch; never a
      // daemon shutdown, which does not pass through `_cleanupSessionMaps`): the principal
      // journal, its sidecar and its subscriptions go with the session.
      this._sessionRemovedHandler = ({ sessionId }) => {
        try { this._principalJournal?.removeSession(sessionId) } catch (err) { log.warn(`principal journal removal failed: ${err?.message || err}`) }
      }
      this._sessionDestroyedHandler = ({ sessionId }) => {
        // destroyAll keeps sessions for restart but clears their runtime map after these
        // notifications. Settle coverage while their scope can still be checked.
        if (sessionManager._destroying) {
          try { this._principalJournal?.close() } catch (err) { log.warn(`principal journal close failed: ${err?.message || err}`) }
        }
        // Look up the stored secret — the session is already removed from the map
        const secret = this._sessionHookSecrets.get(sessionId)
        if (secret) {
          this.unregisterHookSecret(secret)
          this._sessionHookSecrets.delete(sessionId)
          log.debug(`Unregistered hook secret for session ${sessionId}`)
        }
        try {
          this._checkpointManager.clearCheckpoints(sessionId)
        } catch (err) {
          log.warn(`Failed to clear checkpoints for destroyed session ${sessionId}: ${err.message}`)
        }
        // #5731 T7: auto-deny any pending HTTP-hook permission for this session
        // BEFORE we drop its map entries below. Otherwise the hook's parked
        // POST /permission blocks the tool call for the full 5-min timeout,
        // then fires on a destroyed session, leaking the held response until
        // then. drainSessionPermissions() resolves each as 'deny' (its shared
        // cleanup also removes the requestId from _permissionSessionMap); the
        // loop below then only mops up any orphaned mapping with no live
        // pending entry.
        try {
          this._permissions?.drainSessionPermissions?.(sessionId)
        } catch (err) {
          log.warn(`Failed to drain pending permissions for destroyed session ${sessionId}: ${err.message}`)
        }
        // #5704: route the orphan sweep through _unregisterPermissionRoute so a
        // destroyed session's permission-induced subscriptions are torn down,
        // not just the map entry. Collect keys first to avoid mutating the map
        // mid-iteration (_unregisterPermissionRoute deletes the entry).
        for (const key of [...this._permissionSessionMap.keys()]) {
          if (this._permissionSessionMap.get(key) === sessionId) this._unregisterPermissionRoute(key)
        }
        for (const [key, sid] of this._questionSessionMap) {
          if (sid === sessionId) this._questionSessionMap.delete(key)
        }
        // #3637: drop the auto-evaluator iteration counter entry for the
        // destroyed session. The Map would otherwise grow unboundedly
        // over the server's lifetime — small leak (one int per session)
        // but a long-running server with many session destroys would
        // accumulate dead entries.
        this._evaluatorIterations.delete(sessionId)
        this._pendingEvaluatorAwaits.delete(sessionId)
        this._inputDedupRecords.delete(sessionId)
        // #7450's survey-throttle prune used to live here, keyed on this
        // EVENT — but #8092 found a teardown path (the restore-rebind branch
        // of `_handleAsyncStartFailure()`) that removes a session without
        // ever emitting `session_destroyed`, so an event-based prune missed
        // it. The prune now lives in `SessionManager._cleanupSessionMaps()`
        // (and `destroyAll()`, which bypasses that method) instead — the
        // removal itself, reached by every teardown path rather than only
        // the ones that happen to fire this particular event.
      }
      // #3057: audit auto-deny resolution paths (timeout / aborted / cleared).
      // The WS inline response path in settings-handlers.js audits user
      // resolutions with the responding client's id. Auto-deny paths have no
      // client — record them here with clientId null so forensic queries see
      // the full lifecycle of every permission request, not just the ones a
      // user touched. (HTTP user resolutions still aren't audited — pre-existing
      // gap tracked in #3059.)
      this._sessionEventAuditHandler = ({ sessionId, event, data }) => {
        if (event !== 'permission_resolved') return
        if (!data || data.reason === 'user') return
        // #3061: defensive — if the SdkSession requestId gate is ever widened
        // (e.g. to propagate AskUserQuestion lifecycle events), don't silently
        // write audit entries with requestId: undefined. Today this branch is
        // unreachable because sdk-session.js gates the re-emit on data.requestId.
        if (!data.requestId) return
        this._permissionAudit.logDecision({
          clientId: null,
          sessionId,
          requestId: data.requestId,
          decision: data.decision,
          reason: data.reason,
        })
      }
      sessionManager.on('session_created', this._sessionCreatedHandler)
      sessionManager.on('session_destroyed', this._sessionDestroyedHandler)
      sessionManager.on('session_removed', this._sessionRemovedHandler)
      sessionManager.on('session_event', this._sessionEventAuditHandler)

      // Retroactively register hook secrets for sessions that already exist
      // on this SessionManager. server-cli.js calls sessionManager.restoreState()
      // BEFORE constructing the WsServer, so the session_created events fire
      // before _sessionCreatedHandler is attached and restored sessions never
      // get their _hookSecret registered. Result: every POST /permission from
      // a restored session's hook script fails _validateHookAuth with 403,
      // the curl response has no `decision` field, and the script returns
      // "ask" — surfacing as "Hook PreToolUse:Bash asked for confirmation"
      // with no dashboard prompt ever appearing (#3716).
      // Guard: many tests pass a stub sessionManager without _sessions.
      // Resolve each entry through getSession() so we skip sessions marked
      // _destroying — matches what _sessionCreatedHandler above does and
      // mirrors clearAllPendingPermissions() at line 1443.
      if (sessionManager._sessions instanceof Map && typeof sessionManager.getSession === 'function') {
        for (const [sessionId, entry] of sessionManager._sessions) {
          if (entry?._destroying) continue
          const resolved = sessionManager.getSession(sessionId)
          this._registerSessionHookSecretIfMissing(sessionId, resolved)
          // #6830 — restored sessions predate this WsServer (restoreState runs
          // before construction, same shape as the #3716 hook-secret gap), so
          // their persisted-rule audit sinks must be wired retroactively too.
          this._attachPermissionAuditSink(sessionId, resolved)
        }
      }
    }

    // Dev server preview tunneling
    this._devPreview = new DevPreviewManager({ daemonPort: port, authRequired, getSession: id => this.sessionManager?.getSession(id),
      tunnelConfig: { binaryProvenance: this.sessionManager?._binaryProvenanceOptions?.() } })

    // Web task manager (Claude Code Web cloud delegation). #8039: pass
    // sessionManager so every spawn (feature detection, launch, teleport)
    // routes through the verified SessionManager.verifyOneShotExecutable()
    // gate instead of a bare, unverified `claude` PATH lookup.
    this._webTaskManager = new WebTaskManager({ cwd: sessionManager?.defaultCwd || process.cwd(), sessionManager })

    // Legacy single-session mode: wrap cliSession in a minimal shim
    if (!sessionManager && cliSession) {
      this.cliSession = cliSession
      // Register the hook secret immediately — no session_created event fires in legacy mode
      if (cliSession._hookSecret) {
        this.registerHookSecret(cliSession._hookSecret)
      }
    } else {
      this.cliSession = null
    }

    this.serverMode = 'cli'
    // #5516/#5562: hand the normalizer a subscriber-count resolver so it can
    // tighten the fixed delta micro-batch window (16→8ms) when a session has a
    // single subscriber — the common phone-on-LAN / single-dashboard case.
    // Multi-client sessions keep the 16ms window (fan-out amortization). These
    // are fixed micro-batch windows, not an adaptive throttle — the adaptive
    // part is the client-side store-core EWMA (resolveDeltaFlushMs); #5562
    // shrank the server window from 25/50ms so it no longer stacks on top of
    // that EWMA. Legacy single-session mode (sessionId === null) reports null
    // (unknown), which the normalizer treats as "keep the default window".
    // #5578: also hand it a deflate-subscriber predicate so the window can
    // widen (8/16 → 16/25ms) when any subscriber is on a deflate-negotiated
    // (tunnel/cellular) socket, where each sub-1024B stream_delta ships
    // uncompressed and the per-frame small-packet cost dominates. O(subscribers)
    // via the #5575 reverse index — never an O(all-clients) scan on the
    // per-token hot path. Legacy single-session mode (sessionId === null) can't
    // resolve subscribers, so it reports false → keeps the LAN window.
    this._normalizer = new EventNormalizer({
      getSubscriberCount: (sessionId) =>
        sessionId == null ? null : this._broadcaster._countSessionSubscribers(sessionId),
      getHasDeflateSubscriber: (sessionId) =>
        sessionId == null ? false : this._broadcaster._hasDeflateSubscriber(sessionId),
    })
    this._gitInfo = getGitInfo()
    this._startedAt = Date.now()
    this._draining = false
    this._latestVersion = null

    // Background version check (non-blocking, skipped in test/CI). #7265: this
    // used to be gated on `process.env.NODE_ENV !== 'test'`, but nothing in this
    // repo's harness or CI ever sets NODE_ENV=test, so the skip never fired and
    // every WsServer construction in the test suite made a real outbound request
    // to registry.npmjs.org. Gate on an explicit, harness-set switch instead —
    // matches the CHROXY_DISABLE_KEYCHAIN / CHROXY_CRED_DISABLE_KEYCHAIN pattern
    // in tests/_setup.mjs — so this changes exactly one behaviour and can't
    // re-arm (or fail to arm) any other NODE_ENV gate.
    if (process.env.CHROXY_DISABLE_UPDATE_CHECK !== '1') {
      checkLatestVersion(packageJson.name).then((v) => { this._latestVersion = v }).catch((err) => {
        log.warn(`Failed to check latest npm version: ${err.message} (non-critical, update check skipped)`)
      })
    }

    // Wire PairingManager refresh events — broadcast pairing_refreshed to all
    // authenticated dashboard clients so they can auto-refresh the QR code (#2916).
    this._pairingRefreshedHandler = null
    this._pendingRequestExpiredHandler = null
    this._sessionTokenRemovedHandler = null
    if (this._pairingManager) {
      this._pairingRefreshedHandler = () => {
        this._broadcast({ type: 'pairing_refreshed' })
        log.debug('Broadcasted pairing_refreshed to all clients')
      }
      this._pairingManager.on('pairing_refreshed', this._pairingRefreshedHandler)

      // #5510: a pending pair request hit its TTL while still unresolved. Tell
      // the requester (its connection may still be open) and retract the banner
      // on every host surface.
      this._pendingRequestExpiredHandler = ({ requestId }) => {
        this._resolvePairRequester(requestId, { ok: false, reason: 'expired' })
        this._broadcastPairResolved(requestId, 'expired')
      }
      this._pairingManager.on('pending_request_expired', this._pendingRequestExpiredHandler)

      // A stored pairing token stopped being valid (revoked, expired, evicted):
      // end every connection that authenticated with it.
      this._sessionTokenRemovedHandler = ({ token, reason }) => {
        // Daemon teardown (reason 'destroyed') clears the store from memory only: the
        // tokens stay valid on disk. _endCredentialConnection sees the destroyed
        // pairing manager and ends the connection quietly, without a notice.
        for (const [ws, client] of [...this.clients]) {
          if (client.pairingCredential != null && client.pairingCredential === token) {
            this._endCredentialConnection(ws, client, reason)
          }
        }
        // #9530: the device's push registrations end with its credential. Not on
        // teardown: the token is still valid on disk and comes back with the daemon.
        if (reason !== 'destroyed' && this.pushManager?.releaseOwner && this._pairingManager?.credentialId) {
          try {
            this.pushManager.releaseOwner(`pair:${this._pairingManager.credentialId(token)}`)
          } catch (err) {
            log.error(`Failed to release push registrations of a removed pairing: ${err.message}`)
          }
        }
      }
      this._pairingManager.on('session_token_removed', this._sessionTokenRemovedHandler)
    }

    // Wire TokenManager rotation events — broadcast new token to all clients
    this._tokenRotatedHandler = null
    // #6965: the in-flight revoke-ack gate (a promise resolving to
    // `{ ok, error? }`), or null when the last revoke had nothing to wait on.
    // Exposed so a test can await the gate deterministically.
    this._lastRevokeAck = null
    if (this._tokenManager) {
      this._tokenRotatedHandler = ({ newToken, expiresAt, reason, persisted = null }) => {
        // Update our reference so subsequent auth checks use the new token
        this.apiToken = newToken

        // #9530: push registrations held by a previous primary token end with it
        // (scheduled rotation or revoke). A device that is told the new token
        // re-registers under it when it reconnects.
        this._pruneDurablePushOwners()

        if (reason === 'revoke') {
          // #6006 panic button. The old token is compromised and we cannot tell
          // an attacker's connection from a legitimate one — every connection
          // authenticated with the same now-suspect token. So:
          //   (a) sever every privileged user-shell session, and
          //   (b) force EVERY connection to re-authenticate: clear
          //       `authenticated` + `isPrimaryToken` so the dispatch gate
          //       (_handleMessage) rejects all privileged ops — including a
          //       re-create of the shell — until the connection re-auths with
          //       the current token, obtained out-of-band (re-pair / re-scan).
          // We deliberately do NOT push the new token to any client, even
          // encrypted ones: handing it down a possibly-compromised connection
          // would defeat the revoke. The token-less `token_rotated` already
          // drives clients onto their "must re-authenticate" path.
          let severed = 0
          try {
            severed = this.sessionManager?.destroyAllUserShellSessions('revoked') ?? 0
          } catch (err) {
            log.error(`Failed to sever user-shell sessions on revoke: ${err.message}`)
          }
          //
          // ENFORCEMENT (severing above + stripping authority below) is immediate
          // and unconditional — it must NEVER wait on, or be skipped because of,
          // disk I/O. Only the client-facing ACK is gated on durability (#6965).
          const forcedSockets = []
          for (const [ws, client] of this.clients) {
            // Skip connections still mid-handshake (not yet authenticated): they
            // hold no authority to strip and will fail their pending auth step
            // against the now-current token on their own.
            if (!client.authenticated || ws.readyState !== 1) continue
            client.authenticated = false
            client.isPrimaryToken = false
            forcedSockets.push(ws)
          }
          log.warn(`Token REVOKED — severed ${severed} user-shell session(s), forced re-auth on ${forcedSockets.length} connection(s)`)

          const sendRevokeAck = () => {
            for (const ws of forcedSockets) {
              if (ws.readyState !== 1) continue
              this._send(ws, { type: 'token_rotated', expiresAt, reason: 'revoke' })
            }
          }

          // #6965: the revoke ack must not precede its durable write. #6963 made the
          // panic-revoke's token write durable, but `onPersist` was fire-and-forget
          // and this ack raced it — so the operator could be told the highest-authority
          // token was dead while a power loss inside the OS writeback window brought the
          // daemon back still honouring it. Wait for the persist to report success —
          // an fsync of the temp file + containing directory on the `config.json`
          // fallback, while the OS-keychain path delegates durability to the
          // keychain and performs no fsync here — THEN ack. On failure the client
          // ALSO gets an explicit error — see below.
          if (!persisted) {
            // Nothing to wait on (no persist callback configured — e.g. a test
            // TokenManager, or a deployment with no token persistence). Unchanged
            // synchronous behaviour.
            this._lastRevokeAck = null
            sendRevokeAck()
            return
          }
          // #7053: BOUND the gate. Waiting on `persisted` is right, but waiting
          // FOREVER is its own false safety: a persist that never settles emits
          // no ack and no error, so the operator sees a panic-revoke that appears
          // to do nothing — while enforcement above has already run. Today's
          // `onPersist` (server-cli) is synchronous, so this is latent rather
          // than live; the moment it becomes async, an unbounded gate turns the
          // most consequential control in the daemon into a silent no-op.
          //
          // A timeout is NOT the same verdict as a rejection: a rejection means
          // the write is KNOWN to have failed, a timeout means the outcome is
          // UNKNOWN and may still land. It gets its own code so the operator is
          // not told something the daemon does not know.
          let settled = false
          let resolveAck
          const ackSettled = new Promise((res) => { resolveAck = res })
          this._lastRevokeAck = ackSettled
          const timeoutMs = this._revokeAckTimeoutMs ?? REVOKE_ACK_TIMEOUT_MS
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            log.error(
              `Token REVOKE persist did not report within ${timeoutMs}ms — the revoke HOLDS in this process, ` +
              `but whether it reached disk is UNKNOWN. Check the storage layer; re-revoke after a restart to be sure.`,
            )
            // Same ordering as the rejection branch, and for the same reason: the
            // diagnostic first, then the state transition (which tears the socket
            // down client-side, so a frame queued after it can be lost).
            for (const ws of forcedSockets) {
              if (ws.readyState !== 1) continue
              this._send(ws, {
                type: 'error',
                code: 'REVOKE_DURABILITY_UNKNOWN',
                message:
                  `Token revoke is enforced for the running daemon, but its write did not report within ${timeoutMs}ms — ` +
                  'whether it reached disk is unknown. After a restart the daemon may come back on either token. ' +
                  'Check the storage layer and revoke again to be certain.',
              })
            }
            // Still send the transition. It carries no token and claims no
            // durability; it is the client's ONLY automatic trigger to drop the
            // now-dead credential and re-authenticate. Withholding it would leave
            // every device "connected" holding a revoked token.
            sendRevokeAck()
            resolveAck({ ok: false, timedOut: true })
          }, timeoutMs)
          // Never let the bound hold the event loop open (a pending timer here
          // would keep the process — and the test runner — alive).
          timer.unref?.()

          persisted.then(
            () => {
              if (settled) {
                log.warn('Token REVOKE persist landed AFTER the durability bound had already been reported as unknown.')
                return
              }
              settled = true
              clearTimeout(timer)
              sendRevokeAck()
              resolveAck({ ok: true })
            },
            (err) => {
              const message = err?.message || String(err)
              if (settled) {
                // error, not warn: this is a CONFIRMED non-durable write — strictly
                // worse than the "unknown" the operator was already told — and no
                // client frame is sent for it (that would double-send), so this
                // line is the only surviving artifact. It must not rank below the
                // on-time failure in alerting.
                log.error(
                  `Token REVOKE persist FAILED (${message}) after the durability bound had already reported unknown — ` +
                  `the write is now known NOT to be durable. Fix the storage error and revoke again.`,
                )
                return
              }
              settled = true
              clearTimeout(timer)
              log.error(
                `Token REVOKE could not be confirmed durable (${message}) — the revoke HOLDS in this process, ` +
                `but a restart is not guaranteed to come back on the new token. Fix the storage error and revoke again.`,
              )
              // Send the operator DIAGNOSTIC first, then the revoke transition.
              //
              // Both, deliberately. The `error` envelope is the operator's report that
              // durability is unproven; `token_rotated{reason:'revoke'}` is the CLIENT
              // STATE TRANSITION — for the mobile app it is the sole automatic trigger
              // for clearing the now-dead credential and prompting re-auth (app
              // message-handler `case 'token_rotated'` with no token →
              // clearSavedConnection() + disconnect() + re-scan alert). `case 'error'`
              // shows an alert and touches neither the socket nor secure storage, so
              // withholding the transition left every connected device "connected" while
              // holding a REVOKED token with its server-side authority already stripped:
              // privileged ops failing opaquely, nothing prompting a re-pair.
              //
              // Sending it is not a false success: the message carries NO token and makes
              // NO durability claim. It says "this connection's authority is gone, you must
              // re-authenticate", which is TRUE here — enforcement above already ran,
              // unconditionally. The durability caveat rides the error, not this message.
              //
              // Diagnostic first because the transition tears the socket down client-side;
              // a frame queued after it can be dropped before the client reads it.
              for (const ws of forcedSockets) {
                if (ws.readyState !== 1) continue
                this._send(ws, {
                  type: 'error',
                  code: 'REVOKE_NOT_DURABLE',
                  message:
                    'Token revoke is enforced for the running daemon but its write could NOT be confirmed durable on disk — ' +
                    'after a restart the daemon may come back on either the new token or the previous one. ' +
                    'Resolve the storage error and revoke again.',
                })
              }
              sendRevokeAck()
              resolveAck({ ok: false, error: message })
            },
          )
          return
        }

        // Scheduled/periodic rotation — graceful re-key, live sessions survive.
        // Send the new token to encrypted clients (they need it for reconnection).
        // Unencrypted clients (e.g. localhost dashboard) get the event without the
        // raw token to avoid leaking credentials over plaintext connections.
        //
        // The rotated token is the PRIMARY credential, so only a connection that
        // authenticated with the primary token is told about it. A session-scoped
        // or pairing-issued connection holds its own stored credential, which
        // rotation does not touch: it receives nothing and keeps that credential.
        let encrypted = 0, unencrypted = 0
        for (const [ws, client] of this.clients) {
          if (!client.authenticated || ws.readyState !== 1) continue
          if (!this._holdsPrimaryCredential(client)) continue
          // Carry `reason: 'scheduled'` so the wire is self-describing and
          // matches the documented contract + TokenManager's event payload.
          if (client.encryptionState) {
            this._send(ws, { type: 'token_rotated', token: newToken, expiresAt, reason: 'scheduled' })
            // #6012: this connection just received the new token, so refresh the
            // token recorded at auth — an honest, still-connected encrypted
            // primary can then open a NEW user-shell (#6004 gate) without a
            // reconnect. Only on a SCHEDULED push: revoke never pushes the token
            // and de-auths instead, so a compromised connection can't gain
            // currency this way. Unencrypted clients get no token, so theirs
            // stays stale (they must reconnect) — handled by the else branch.
            // A session-scoped connection was not sent the token (see
            // outgoing-policy.js), so its recorded credential stays its own.
            if (!isBoundClient(client)) client.authToken = newToken
            encrypted++
          } else {
            this._send(ws, { type: 'token_rotated', expiresAt, reason: 'scheduled' })
            unencrypted++
          }
        }
        log.info(`Broadcasted token_rotated to ${encrypted} encrypted + ${unencrypted} unencrypted clients`)
      }
      this._tokenManager.on('token_rotated', this._tokenRotatedHandler)
    }
  }

  /**
   * Check whether a token is valid. Delegates to TokenManager (supports
   * rotated + grace-period tokens) when available, otherwise falls back
   * to constant-time comparison against the static apiToken.
   */
  _isTokenValid(token) {
    if (!token) return false
    // Check session tokens issued via pairing
    if (this._pairingManager && this._pairingManager.isSessionTokenValid(token)) return true
    if (this._tokenManager) return this._tokenManager.validate(token)
    return safeTokenCompare(token, this.apiToken)
  }

  /**
   * Authenticate a dashboard HTTP request using cookie, bearer, or query token.
   * Returns true if auth passes (or auth is disabled). On failure or redirect,
   * writes the response and returns false (caller should stop processing).
   */
  _authenticateDashboardRequest(req, res, dashUrl, securityHeaders) {
    if (!this.authRequired) return true
    const bearerToken = (req.headers['authorization'] || '').startsWith('Bearer ')
      ? req.headers['authorization'].slice(7) : null
    const cookieToken = (req.headers['cookie'] || '').match(/(?:^|;\s*)chroxy_auth=([^;]*)/)
    let cookieVal = null
    if (cookieToken) {
      try { cookieVal = decodeURIComponent(cookieToken[1]) } catch { cookieVal = null }
    }
    const queryToken = dashUrl.searchParams.get('token')
    const token = queryToken || bearerToken || cookieVal
    if (!token || !this._isTokenValid(token) || this._isSessionScopedToken(token)) {
      res.writeHead(403, { 'Content-Type': 'text/html', ...securityHeaders })
      res.end('<h1>403 Forbidden</h1><p>Invalid or missing token.</p>')
      return false
    }
    if (queryToken) {
      const encoded = encodeURIComponent(queryToken)
      // Set cookie for future requests, but DON'T redirect — serve content
      // directly. Tauri's WKWebView doesn't reliably send cookies on 302
      // redirects to 127.0.0.1 with SameSite=Strict.
      const securePart = _isSecureRequest(req) ? '; Secure' : ''
      res.setHeader('Set-Cookie', `chroxy_auth=${encoded}; Path=/dashboard; SameSite=Strict; HttpOnly${securePart}; Max-Age=86400`)
    }
    return true
  }

  /**
   * True when `token` is a pairing-issued token bound to one session.
   * Linking-mode (unbound) session tokens and the primary token are not.
   */
  _isSessionScopedToken(token) {
    const pm = this._pairingManager
    if (!pm || !token) return false
    // Fail closed: a manager that cannot report a token's binding is treated
    // as having bound it. Any stored session id (including an empty string)
    // counts as bound; only null/undefined is unscoped.
    if (typeof pm.getSessionIdForToken !== 'function') return true
    return pm.getSessionIdForToken(token) != null
  }

  /**
   * Validate Bearer token on an HTTP request. Returns true if auth passes
   * (or auth is disabled). On failure, writes a 403 response and returns false.
   *
   * A session-scoped token is refused by default: routes guarded by this check
   * serve host-wide data. A route that a scoped client legitimately calls opts
   * in with `{ allowScoped: true }` and MUST itself limit the request to the
   * token's bound session.
   */
  _validateBearerAuth(req, res, { allowScoped = false } = {}) {
    if (!this.authRequired) return true
    const authHeader = req.headers['authorization'] || ''
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token || !this._isTokenValid(token)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return false
    }
    if (!allowScoped && this._isSessionScopedToken(token)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'session_scoped_token' }))
      return false
    }
    return true
  }

  /**
   * Validate that an HTTP request carries the PRIMARY token class — i.e. the
   * static apiToken (or an active rotation/grace token), NOT a pairing-bound
   * session token. Used by host-authority endpoints that a scoped, paired
   * device must not be able to invoke (#5533): e.g. POST /pair-discord, which
   * posts a fresh pairing link to a shared channel. Per
   * docs/security/bearer-token-authority.md, pairing-bound tokens are scoped to
   * one session and must never carry host-level authority.
   *
   * A token is primary iff it validates but is NOT a PairingManager-issued
   * session token. Returns true on pass; writes a 403 and returns false
   * otherwise.
   */
  _validatePrimaryBearerAuth(req, res) {
    if (!this.authRequired) return true
    const authHeader = req.headers['authorization'] || ''
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token || !this._isTokenValid(token)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return false
    }
    // Reject pairing-bound (and any other PairingManager-issued) session tokens:
    // they are valid, but scoped — not the host-authority primary token.
    if (this._pairingManager && this._pairingManager.isSessionTokenValid(token)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'primary_token_required' }))
      return false
    }
    return true
  }

  /**
   * #6277 — complete a host-approved user-shell spawn. Resolves the requesting
   * socket from the client map (it may be GONE if the requester disconnected
   * during the approval window — that's tolerated: the session is still created
   * + audited + broadcast to other clients, only the requester notify is
   * skipped) and replays finalizeShellCreate with the audit identity captured at
   * request time. Returns the created sessionId; throws on a create failure
   * (the caller maps it to an HTTP 500).
   *
   * @param {object} entry - the resolved pending-approval entry from the store
   * @returns {string} sessionId
   */
  completeShellApproval(entry) {
    let ws = null
    let client = null
    for (const [sock, c] of this.clients) {
      if (c?.id === entry.clientId) { ws = sock; client = c; break }
    }
    return finalizeShellCreate(ws, client, entry.createSessionOptions, this._handlerCtx, {
      isUserShell: true,
      tokenClass: entry.tokenClass || 'primary',
      deviceName: entry.deviceName,
      clientId: entry.clientId,
      requestId: entry.requestId || undefined,
    })
  }

  /**
   * #6277 — tell the requester their shell was declined by the host operator.
   * No-op if the requesting socket is already gone.
   * @param {object} entry - the resolved pending-approval entry
   */
  notifyShellDenied(entry) {
    for (const [sock, c] of this.clients) {
      if (c?.id === entry.clientId) {
        this._handlerCtx.transport.send(sock, {
          type: 'session_error',
          code: 'SHELL_APPROVAL_DENIED',
          message: 'The host operator declined this shell.',
          ...(entry.requestId ? { requestId: entry.requestId } : {}),
        })
        break
      }
    }
  }

  /**
   * #6277 — start the host-local user-shell approval listener.
   *
   * A SEPARATE HTTP server bound to 127.0.0.1 ONLY, on an ephemeral port the
   * Cloudflare tunnel never forwards (cloudflared only proxies the main port).
   * This separation is the load-bearing security property: a loopback check on
   * the MAIN port would be defeated because cloudflared makes tunnel traffic
   * arrive as 127.0.0.1, so a leaked-token attacker over the tunnel could
   * approve their own held shell. Only the host can reach this listener; the
   * primary-token check then narrows it to the operator. The port is published
   * to a 0600 file for the `chroxy shell approve` CLI.
   */
  _startApprovalListener() {
    this._approvalServer = createServer((req, res) => this._handleApprovalRequest(req, res))
    this._approvalServer.on('error', (err) => {
      log.error(`[shell-approval] listener error: ${err.message}`)
    })
    this._approvalServer.listen(0, '127.0.0.1', () => {
      const port = this._approvalServer.address()?.port
      this._shellApprovalPort = port
      try {
        writeShellApprovalInfo({ port, pid: process.pid })
        log.info(`[shell-approval] host-local approval listener on 127.0.0.1:${port} — user-shell spawns require \`chroxy shell approve\``)
      } catch (err) {
        log.error(`[shell-approval] failed to publish approval port: ${err.message}`)
      }
    })
  }

  /**
   * #6277 — request handler for the host-local approval listener. Serves only
   * POST /api/shell/approve, POST /api/shell/deny, GET /api/shell/pending. The
   * listener is already 127.0.0.1-bound, but the kernel socket-IP is re-checked
   * (defense-in-depth against a future bind mistake) and every route requires
   * the primary token.
   */
  _handleApprovalRequest(req, res) {
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    // Defense-in-depth: bound to 127.0.0.1, but re-verify the kernel-supplied
    // socket IP so a future 0.0.0.0 bind mistake can't quietly expose this.
    const socketIp = req.socket?.remoteAddress || ''
    if (!LOOPBACK_ADDRESSES.has(socketIp)) return json(403, { error: 'loopback_only' })
    // Host-OPERATOR authority: rejects pairing-bound tokens (writes its own 403).
    // Under --no-auth (no token configured) this passes through, consistent with
    // chroxy's local-trust model — the listener is still loopback-only (not
    // tunnel-reachable) and the create-side gate is equally token-free there.
    if (!this._validatePrimaryBearerAuth(req, res)) return
    const path = (req.url || '').split('?')[0]
    const store = this._shellApprovalStore
    if (req.method === 'GET' && path === '/api/shell/pending') {
      return json(200, { pending: store.list() })
    }
    if (req.method === 'POST' && (path === '/api/shell/approve' || path === '/api/shell/deny')) {
      let id = null
      try { id = new URL(req.url, 'http://localhost').searchParams.get('id') } catch { /* malformed url */ }
      if (!id) return json(400, { error: 'missing_id' })
      const isApprove = path === '/api/shell/approve'
      const result = isApprove ? store.approve(id) : store.deny(id)
      if (!result.ok) return json(result.reason === 'not_found' ? 404 : 403, { error: result.reason })
      if (isApprove) {
        try {
          return json(200, { ok: true, sessionId: this.completeShellApproval(result.entry) })
        } catch (err) {
          log.warn(`[shell-approval] approve ${id}: create failed: ${err.message}`)
          return json(500, { error: 'create_failed', message: err.message })
        }
      }
      try { this.notifyShellDenied(result.entry) } catch { /* requester socket gone */ }
      return json(200, { ok: true })
    }
    return json(404, { error: 'not_found' })
  }

  /**
   * Post an approval-gated pairing link to the configured Discord webhook
   * (#5513). Thin seam around discord-pair-delivery.postPairLinkToDiscord so
   * http-routes can call it and tests can stub it. Never logs / returns the
   * webhook URL.
   */
  async _postPairLinkToDiscord(link) {
    return postPairLinkToDiscord(link)
  }

  /**
   * Validate the per-session hook secret on a POST /permission request.
   * Only accepts secrets registered by active CliSessions — never the primary
   * API token. Falls back to bearer auth when no hook secrets are registered
   * (e.g. single-session legacy mode without hook secret support).
   */
  _validateHookAuth(req, res) {
    if (!this.authRequired) return true
    const authHeader = req.headers['authorization'] || ''
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return false
    }
    if (this._hookSecrets.size > 0) {
      let valid = false
      for (const secret of this._hookSecrets) {
        if (safeTokenCompare(token, secret)) { valid = true; break }
      }
      if (!valid) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return false
      }
      return true
    }
    // No hook secrets registered — fall back to main token validation
    // (handles legacy single-session setups and tests that don't register secrets)
    if (!this._isTokenValid(token) || this._isSessionScopedToken(token)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return false
    }
    return true
  }

  /**
   * Register a session's hook secret on this WsServer if not already tracked.
   * Shared by the `session_created` handler and the constructor's retroactive
   * scan over `sessionManager._sessions` (#3716, #3717). Caller is responsible
   * for the outer `instanceof Map` check and any `_destroying` skip on the raw
   * map entry; this helper handles the missing-secret and dedupe guards.
   */
  _registerSessionHookSecretIfMissing(sessionId, entry) {
    const secret = entry?.session?._hookSecret
    if (!secret) return
    if (this._sessionHookSecrets.has(sessionId)) return
    this.registerHookSecret(secret)
    this._sessionHookSecrets.set(sessionId, secret)
    log.debug(`Registered hook secret for session ${sessionId}`)
  }

  /**
   * #6830 (PR #6842 review) — wire this server's PermissionAuditLog straight
   * into a session's persisted-rule audit path. Called from the
   * `session_created` handler AND the constructor's retroactive scan (same
   * dual wiring as _registerSessionHookSecretIfMissing, for the same #3716
   * restored-session reason).
   *
   * A persisted-rule auto-approve deliberately bypasses the whole
   * session-event pipeline: emitting `permission_resolved` for it would ride
   * ws-forwarding → broadcastToSession to every client on EVERY rule-matched
   * tool call (the PR #6842 review finding). The sink is a plain callback
   * into logPersistedRuleApproval, which also COALESCES repeats per
   * (sessionId, tool, projectKey) so the 500-entry ring is never flooded.
   *
   * The closure captures ONLY the audit log + sessionId — never `this` — so
   * a session outliving a retired WsServer pins a small ring buffer, not the
   * whole server (the #3060 concern that motivated the removable
   * session_event listeners). Single-slot on the manager side: a replacement
   * WsServer's attach overwrites this one (last writer wins).
   *
   * @param {string} sessionId
   * @param {object|null} entry - SessionManager entry ({ session, ... })
   */
  _attachPermissionAuditSink(sessionId, entry) {
    const session = entry?.session
    if (typeof session?.setPermissionAuditSink !== 'function') return
    const audit = this._permissionAudit
    session.setPermissionAuditSink((info) => {
      audit.logPersistedRuleApproval({ sessionId, tool: info?.tool, projectKey: info?.projectKey ?? null })
    })
  }

  /**
   * Register a per-session hook secret so POST /permission accepts it.
   * Called by session-manager when a CliSession is created.
   */
  registerHookSecret(secret) {
    if (secret) this._hookSecrets.add(secret)
  }

  /**
   * Find the CliSession whose hookSecret matches `secret`. Returns
   * `{ session, sessionId }` (sessionId is the chroxy-managed key, not
   * the upstream Claude conversation id) or `null` if no match.
   *
   * The sessionId is needed by the permission handler so it can populate
   * `permissionSessionMap[requestId]` for legacy hook-based permissions
   * (#2832). Without that mapping, a paired client whose token is bound
   * to the same session can never approve hook permissions — the
   * binding check at `permission_response` time finds no entry and
   * rejects with SESSION_TOKEN_MISMATCH.
   */
  _findSessionByHookSecret(secret) {
    if (!secret) return null
    // Scan _sessionHookSecrets — Map<sessionId, secret>
    for (const [sessionId, storedSecret] of this._sessionHookSecrets) {
      if (storedSecret === secret) {
        const entry = this.sessionManager?.getSession(sessionId)
        return entry?.session ? { session: entry.session, sessionId } : null
      }
    }
    // Legacy single-session mode — no chroxy sessionId surface, so
    // callers can still notify the session but must skip mapping.
    if (this.cliSession && this.cliSession._hookSecret === secret) {
      return { session: this.cliSession, sessionId: null }
    }
    return null
  }

  /**
   * Remove a per-session hook secret when the session is destroyed.
   * Called by session-manager when a CliSession is destroyed.
   */
  unregisterHookSecret(secret) {
    if (secret) this._hookSecrets.delete(secret)
  }

  /**
   * #5356: record whether the configured tunnel is a public quick
   * (trycloudflare) tunnel. Called by server-cli before tunnel startup so the
   * exposure snapshot in auth_ok reflects the public URL.
   * @param {boolean} active
   */
  setQuickTunnelActive(active) {
    this._quickTunnelActive = !!active
  }

  /**
   * #5555 (sub-item 7): record the server's current public tunnel URL as a
   * `wss://` endpoint. Called by server-cli once the tunnel is up (and on a
   * URL rotation via broadcastTunnelUrlChanged). Surfaced in the
   * auth_bootstrap burst so a reconnecting client always re-learns the live
   * URL — the durable recovery path when a rotation happened while the client
   * was offline. Pass `null` to clear (no tunnel).
   * @param {string|null} wsUrl
   */
  setTunnelUrl(wsUrl) {
    this._tunnelUrl = wsUrl || null
  }

  /** #5555 (sub-item 7): the current `wss://` tunnel URL, or null. */
  get tunnelUrl() {
    return this._tunnelUrl
  }

  /**
   * #5555 (sub-item 7): a quick-tunnel recovery rotated the public URL. Record
   * the new URL (so reconnecting clients get it via auth_bootstrap) and push a
   * `tunnel_url_changed` frame to every authenticated client so they can
   * update the stored endpoint their reconnect path dials.
   *
   * BEST-EFFORT for tunnel-connected clients: they reach the server THROUGH
   * the old tunnel, which has just died, so the push usually will not arrive —
   * their durable recovery is the auth_bootstrap `tunnelUrl` on next connect.
   * LAN-connected clients (localhost dashboard, LAN clients) keep their socket
   * across the rotation and get the new URL immediately.
   *
   * SECURITY: the tunnel URL is connection metadata, not a secret (the QR code
   * shares it), so it goes to ALL authenticated clients including
   * pairing-bound ones — see docs/security/bearer-token-authority.md.
   *
   * @param {string} newWsUrl  the new `wss://` endpoint
   * @param {string|null} [previousWsUrl]  the prior `wss://` endpoint, if known
   */
  broadcastTunnelUrlChanged(newWsUrl, previousWsUrl = null) {
    if (!newWsUrl) return
    this.setTunnelUrl(newWsUrl)
    this._broadcast({
      type: 'tunnel_url_changed',
      url: newWsUrl,
      ...(previousWsUrl ? { previousUrl: previousWsUrl } : {}),
    })
  }

  /**
   * #5356: exposure snapshot included in auth_ok (see sendPostAuthInfo).
   * `null` until start() has bound a socket — test harnesses that never call
   * start() simply omit the field from auth_ok.
   * @returns {{ lanBind: boolean, bindHost: string, quickTunnel: boolean }|null}
   */
  get exposure() {
    if (this._boundHost === undefined) return null
    return {
      lanBind: !isLoopbackHost(this._boundHost),
      bindHost: this._boundHost,
      quickTunnel: this._quickTunnelActive,
    }
  }

  /**
   * #6540 — derive the public `…/api/github/webhook` payload URL an operator
   * pastes into GitHub, from the server's live origin. Prefers the tunnel URL
   * (public), then an operator-supplied external URL (SKIP_TUNNEL), then the LAN
   * address (flagged `lanOnly` — GitHub can't reach it, e.g. `--tunnel none`).
   * The derivation is a pure function (github-webhook.js); this just gathers the
   * live inputs. Surfaced to the config handler via `ctx.services.webhookPayloadUrl`.
   *
   * @returns {{ url: string|null, lanOnly: boolean, note: string|null }}
   */
  getWebhookPayloadUrl() {
    return deriveWebhookPayloadUrl({
      tunnelUrl: this._tunnelUrl,
      externalUrl: this.config?.externalUrl,
      boundHost: this._boundHost,
      port: this.port,
      lanIp: getLanIp(),
      isLoopbackHost,
    })
  }

  start(host) {
    // #5356: remember what we bound. `undefined` means the default
    // all-interfaces bind — record it as 0.0.0.0 so exposure reads true.
    this._boundHost = host ?? '0.0.0.0'
    // Create HTTP server — route handling extracted to http-routes.js
    this.httpServer = createServer(createHttpHandler(this))

    // WebSocket server in noServer mode — we handle the upgrade manually
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this._maxPayload,
      // #5516 (epic #5514): permessage-deflate is enabled here for ALL
      // connections (tunnel bandwidth saving). It is then SKIPPED per-connection
      // for local/LAN peers in the 'upgrade' handler below (strip the client's
      // Sec-WebSocket-Extensions header before handleUpgrade) — local links
      // aren't bandwidth-bound, so compressing every frame just adds CPU
      // latency. Choosing skip-on-local over a blanket higher threshold keeps
      // tunnel behavior byte-for-byte unchanged.
      perMessageDeflate: {
        zlibDeflateOptions: { level: 6 },
        zlibInflateOptions: { chunkSize: 16 * 1024 },
        threshold: 1024,
        concurrencyLimit: 10,
      },
    })

    this.httpServer.on('upgrade', (req, socket, head) => {
      // Enforce the pre-auth connection limits to prevent FD exhaustion: a
      // per-source share, so one source cannot hold every slot, and the global
      // cap over all connections that are not local (see preAuthSource).
      const preAuth = preAuthSource(req)
      const { network, source } = this._clientManager.countPendingFor(preAuth.key)
      let refusal = null
      if (source >= this._maxPendingConnectionsPerSource) {
        refusal = `per-source pre-auth connection limit reached (${source}/${this._maxPendingConnectionsPerSource})`
      } else if (!preAuth.local && network >= this._maxPendingConnections) {
        refusal = `pre-auth connection limit reached (${network}/${this._maxPendingConnections})`
      }
      if (refusal) {
        this._logPreAuthRefusal(refusal)
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      req._chroxyPreAuthSource = preAuth.key
      req._chroxyPreAuthLocal = preAuth.local
      // #5516 (epic #5514): skip permessage-deflate for local/LAN peers. On a
      // fast local link compressing every message buys nothing (the link isn't
      // the bottleneck) and just adds CPU latency on the dev machine. Tunnel
      // connections KEEP deflate — that's where the WAN bandwidth saving is
      // real. `ws` negotiates permessage-deflate from the client's
      // Sec-WebSocket-Extensions request header, so deleting it for a local
      // peer makes `handleUpgrade` complete WITHOUT compression for THIS socket
      // only — the server-level config still applies to tunnel connections.
      // Security: isLocalOrLanPeer keys off the unspoofable socket peer; a
      // forged proxy header can only KEEP deflate (the safe default), never
      // remove it. See connection-locality.js.
      // #5578: stash the locality decision on `req` so the 'connection' handler
      // can stamp a per-client `usesDeflate` flag without re-classifying. A
      // LAN/loopback peer had its extension header stripped (no deflate); any
      // other peer keeps the server-level permessage-deflate. The flag drives
      // the deflate-aware delta-coalescing window (see EventNormalizer /
      // ws-broadcaster `_hasDeflateSubscriber`). Keyed off the unspoofable
      // socket peer, identical to the strip decision — they can never diverge.
      const localPeer = isLocalOrLanPeer(req)
      req._chroxyUsesDeflate = !localPeer
      // #6562: carry the same upgrade-time locality CLASSIFICATION (unspoofable
      // socket peer + proxy-header ABSENCE) to the encryption decision.
      // isLocalOrLanPeer is false when proxy headers are present, so a
      // cloudflared-tunneled connection (which arrives at socketIp 127.0.0.1 but
      // carries cf-connecting-ip) is NOT classified local — the loopback
      // encryption bypass (ws-history.js) must consult this so tunneled clients
      // still do the key_exchange instead of a plaintext downgrade. Header absence
      // is a weak positive signal (see #6564), but the security-relevant direction
      // is safe: an attacker can't strip cloudflared's edge-stamped header to gain
      // the bypass.
      req._chroxyLocalPeer = localPeer
      // #9116: the strict loopback verdict (socket peer AND no proxy-family hint) taken at
      // the upgrade. A principal token is accepted only on such a connection; the retained
      // request is classified again at `auth` (ws-auth.js `isLoopbackConnection`).
      req._chroxyLoopbackPeer = isLoopbackPeer(req)
      if (localPeer) {
        delete req.headers['sec-websocket-extensions']
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req)
      })
    })

    this.wss.on('connection', (ws, req) => {
      const clientId = randomUUID().slice(0, 8)
      // Best-effort client IP for logging — prefers CF-Connecting-IP / X-Forwarded-For.
      const ip = getClientIp(req)
      // SECURITY: For localhost bypass decisions (e.g. skipping encryption),
      // use ONLY the raw TCP socket address. Proxy headers like x-forwarded-for
      // and cf-connecting-ip can be spoofed by an attacker to fake a localhost
      // origin and bypass encryption. req.socket.remoteAddress is set by the
      // kernel and cannot be forged over the network.
      const socketIp = req.socket.remoteAddress || 'unknown'
      // Rate-limit key: trusts proxy headers only when the TCP peer is loopback
      // (cloudflared or local proxy). Direct connections use socketIp to prevent
      // header spoofing that could exhaust another IP's rate-limit bucket.
      const rateLimitKey = getRateLimitKey(socketIp, req)
      this._clientManager.addClient(ws, {
        id: clientId,
        // #5563: stable back-reference to this client's socket so the
        // sessionId→clients reverse index (which stores `client`) can resolve
        // the `ws` for readyState + backpressure without a per-send Map lookup.
        _ws: ws,
        authenticated: false,
        // #5985b: a fresh client is never the primary token class until
        // handleAuthMessage proves it. Initialized false (not left undefined) so
        // the strict `=== true` user-shell gates fail closed even if a future
        // code path reads the field before auth completes.
        isPrimaryToken: false,
        mode: 'chat', // default to chat view
        activeSessionId: null,
        subscribedSessionIds: new Set(),
        // #5835 Phase 1: sessions this client opted into LIVE TERMINAL output for
        // (terminal_subscribe). Kept separate from subscribedSessionIds so a
        // Chat-tab client subscribed to a session doesn't receive its raw PTY
        // mirror bytes — only clients actually viewing the terminal do.
        terminalSessionIds: new Set(),
        isAlive: true,
        deviceInfo: null,
        ip,
        socketIp,
        rateLimitKey,
        // How this connection is counted until it authenticates (preAuthSource),
        // decided at the upgrade.
        preAuthSource: req._chroxyPreAuthSource,
        preAuthLocal: req._chroxyPreAuthLocal === true,
        // #5578: true for a non-LAN peer (tunnel / remote) that kept the
        // server-level permessage-deflate; false for LAN/loopback peers whose
        // extension header was stripped at upgrade. This is the upgrade-time
        // LOCALITY decision, not the actual negotiated extension — a remote
        // client that declines deflate in its handshake still reads true, which
        // is the intended (and safe) direction: those links pay the same WAN
        // per-frame cost. Drives the deflate-aware delta-coalescing window
        // — see EventNormalizer._resolveFlushIntervalMs. Set from the
        // unspoofable upgrade-time locality decision (req._chroxyUsesDeflate).
        usesDeflate: req._chroxyUsesDeflate === true,
        // #6562: true only for a genuine loopback/LAN peer with NO proxy headers
        // — i.e. NOT a cloudflared-tunneled connection. Gates the loopback
        // encryption bypass so a tunneled (proxied) connection to socketIp
        // 127.0.0.1 is not treated as trusted-local and still requires E2E.
        localPeer: req._chroxyLocalPeer === true,
        // #9116: the upgrade request, retained so loopback origin is decided again at
        // `auth` and on every principal re-check, and the verdict taken at the upgrade.
        _upgradeReq: req,
        loopbackAtUpgrade: req._chroxyLoopbackPeer === true,
        // #3404: visible defaults to true; mobile flips to false on backgrounding
        // so completion push notifications fire instead of being suppressed by
        // a still-alive but invisible WS connection.
        visible: true,
        _seq: 0,                  // monotonic sequence number for outbound messages
        pairingCredential: null,  // stored pairing token this connection authenticated with (null = primary / none)
        encryptionState: null,    // { sharedKey, sendNonce, recvNonce } when active
        encryptionPending: false, // true while waiting for key_exchange
        postAuthQueue: null,      // queued messages during key exchange
        _flushing: false,         // gates _send during setImmediate gaps in post-auth flush
        _flushOverflow: null,     // messages that arrived during flush
      })

      // Track pong responses for keepalive detection
      ws.on('pong', () => {
        const client = this.clients.get(ws)
        if (client) client.isAlive = true
      })

      log.info(`Client ${clientId} connected (awaiting auth)`)

      // When auth is disabled, auto-authenticate immediately
      if (!this.authRequired) {
        const client = this.clients.get(ws)
        client.authDisabled = true
        client.authenticated = true
        client.authTime = Date.now()
        // --no-auth is dev-only and trusts itself — pin to the server's own
        // protocol version so version-gated broadcasts (e.g. #2849 tunnel
        // warming / ready via broadcastMinProtocolVersion) reach dev clients
        // instead of being silently filtered out.
        //
        // Assumption: a client connecting to a --no-auth dev server is built
        // from the same checkout as the server and therefore speaks
        // SERVER_PROTOCOL_VERSION (loopback bind enforces this in practice).
        // Stale-build clients on a newer --no-auth server may receive v2-shape
        // messages they can't parse — acceptable for dev, revisit if --no-auth
        // ever broadens beyond loopback. See packages/server/CONFIG.md#--no-auth-trust-model.
        client.protocolVersion = SERVER_PROTOCOL_VERSION
        this._sendPostAuthInfo(ws)
        this._broadcastClientJoined(client, ws)
        log.info(`Client ${clientId} auto-authenticated (--no-auth)`)
      }

      // Whether this connection has ever completed login. The pre-login bounds
      // below apply only until then: a connection that logged in and was later
      // signed out keeps the general behaviour.
      let loggedIn = !this.authRequired
      const beforeFirstLogin = () => {
        if (!loggedIn && this.clients.get(ws)?.authenticated) loggedIn = true
        return !loggedIn
      }

      // Every close of this connection that starts before its first login (an
      // auth or pairing failure, a limit, the auth timeout, a receiver error
      // inside ws, the peer's own close) gets the bounded handshake of
      // boundCloseBeforeLogin.
      if (this.authRequired) {
        const startClose = ws.close
        ws.close = (...args) => {
          if (beforeFirstLogin()) boundCloseBeforeLogin(ws)
          return startClose.apply(ws, args)
        }
      }

      // Auto-disconnect if not authenticated within 10s (skip when auth is disabled)
      const authTimeout = this.authRequired
        ? setTimeout(() => {
            const client = this.clients.get(ws)
            if (client && !client.authenticated) {
              this._send(ws, { type: 'auth_fail', reason: 'timeout' })
              ws.close()
            }
          }, this._authTimeoutMs ?? AUTH_TIMEOUT_MS)
        : null

      // Bound assembly, fragment count and inflation before login. ws has no
      // per-connection setters, so check its internals and warn once per server
      // if they change. Message-level checks remain active in that case.
      const receiver = ws._receiver
      const deflate = ws._extensions?.['permessage-deflate']
      const capPayload = receiver && Number.isFinite(receiver._maxPayload)
      const capFragments = receiver && Number.isFinite(receiver._maxFragments)
      const capChunks = receiver && Number.isFinite(receiver._maxBufferedChunks)
      const capDeflate = deflate && Number.isFinite(deflate._maxPayload)
      const generalChunks = capChunks ? receiver._maxBufferedChunks : 0
      let preAuthLimitsActive = this.authRequired
      if (preAuthLimitsActive) {
        const maxPayload = Math.min(this._maxPayload, PRE_AUTH_MAX_FRAME_BYTES)
        // A message may use at most the same number of fragments as the frame
        // allowance. Zero is ws's general unlimited-fragments setting.
        const maxFragments = this.wss.options.maxFragments > 0
          ? Math.min(this.wss.options.maxFragments, PRE_AUTH_MAX_FRAMES_PER_WINDOW)
          : PRE_AUTH_MAX_FRAMES_PER_WINDOW
        if (capPayload) receiver._maxPayload = maxPayload
        if (capFragments) receiver._maxFragments = maxFragments
        // Zero is ws's unlimited setting here too.
        if (capChunks) receiver._maxBufferedChunks = generalChunks > 0 ? Math.min(generalChunks, PRE_AUTH_MAX_BUFFERED_CHUNKS) : PRE_AUTH_MAX_BUFFERED_CHUNKS
        if (capDeflate) deflate._maxPayload = maxPayload
        if ((!capPayload || !capFragments || !capChunks || !receiverCanDiscard(receiver) || (deflate && !capDeflate)) && !this._warnedPreAuthLimits) {
          this._warnedPreAuthLimits = true
          log.warn(`ws ${wsVersion}: pre-login receiver/deflate limits unavailable; message-level size and frame-count checks remain active`)
        }
      }
      let preAuthWindowStart = 0
      let preAuthFrames = 0
      // One allowance for everything a connection sends before its first login:
      // data messages and protocol ping/pong frames. Returns true when it is spent.
      const preAuthAllowanceSpent = () => {
        const now = Date.now()
        if (now - preAuthWindowStart >= PRE_AUTH_FRAME_WINDOW_MS) {
          preAuthWindowStart = now
          preAuthFrames = 0
        }
        return ++preAuthFrames > PRE_AUTH_MAX_FRAMES_PER_WINDOW
      }
      // A connection that has never logged in and is already closing gets no
      // further frames handled: the first one drops its socket.
      const endIfClosingBeforeLogin = () => {
        if (ws.readyState === 1 || !beforeFirstLogin()) return false
        dropBeforeLogin(ws)
        return true
      }
      const controlFrame = () => {
        if (endIfClosingBeforeLogin()) return
        if (ws.readyState === 1 && beforeFirstLogin() && preAuthAllowanceSpent()) {
          log.warn('Closing a connection that sent too many frames before login')
          closeBeforeLogin(ws, 1008, 'too many frames before login')
        }
      }
      ws.on('ping', controlFrame)
      ws.on('pong', controlFrame)

      ws.on('message', (raw) => {
        if (endIfClosingBeforeLogin()) return
        // Once a close has begun (e.g. after an auth failure) frames already in
        // flight must not be dispatched.
        if (ws.readyState !== 1) return
        // Before login: bound what is read and how often, ahead of any decoding
        // or parsing (see PRE_AUTH_MAX_FRAME_BYTES).
        if (beforeFirstLogin()) {
          if (rawByteLength(raw) > PRE_AUTH_MAX_FRAME_BYTES) {
            log.warn('Closing a connection that sent an over-size frame before login')
            closeBeforeLogin(ws, 1009, 'frame too large before login')
            return
          }
          if (preAuthAllowanceSpent()) {
            log.warn('Closing a connection that sent too many frames before login')
            closeBeforeLogin(ws, 1008, 'too many frames before login')
            return
          }
        }
        let msg
        try {
          msg = JSON.parse(raw.toString())
        } catch {
          return // ignore non-JSON
        }
        // Reject non-object top-level JSON up front. JSON.parse accepts
        // JSON "value" grammar, so `null`, `"string"`, `42`, `[]`, `true`
        // are all valid parses but none carry a `.type` field. Without
        // this guard, the downgrade check below would throw TypeError on
        // `null.type` and (worse) could be bypassed by a client sending
        // JSON `null` as a post-handshake plaintext frame — the
        // type-check would throw, control would escape to the outer
        // error handler, and _handleMessage would be called on the null.
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
          return // ignore non-object payloads
        }
        // Decrypt incoming encrypted messages, and enforce encryption once
        // a key exchange has established it. Without this post-handshake
        // rejection, a buggy or malicious client could unilaterally downgrade
        // to plaintext after a successful key_exchange — the server would
        // happily process the plaintext frame as a normal message. Discovered
        // in the 2026-04-11 production readiness audit.
        //
        // On a downgrade attempt, we log server-side (diagnostics for the
        // operator) and close silently with 1008 + a policy-violation reason
        // in the WebSocket close frame. We deliberately do NOT send a
        // plaintext error envelope back — doing so would itself leak a
        // plaintext frame after a successful handshake, contradicting the
        // very invariant this check exists to enforce. The WebSocket close
        // reason string ('encryption required') is diagnostic enough for a
        // legitimate misconfigured client.
        const client = this.clients.get(ws)
        // #5555.6 — any inbound frame is proof of life. The client's 15s
        // heartbeat ping is the dominant signal, but ANY decoded frame (input,
        // subscribe, pong-as-message, …) resets the liveness flag so the 15s
        // keepalive sweep never terminates a client that is actively talking.
        // This is the "client ping IS liveness" half of #5555.6; the protocol
        // `pong` listener on the socket covers the server-initiated ping.
        if (client) client.isAlive = true
        if (client?.encryptionState) {
          if (msg.type !== 'encrypted') {
            log.error(`Plaintext frame from ${client.id} after encryption established (type=${client.principal ? principalMessageType(msg?.type) : loggableValue(msg?.type)}); closing connection`)
            ws.close(1008, 'encryption required')
            return
          }
          const envParsed = EncryptedEnvelopeSchema.safeParse(msg)
          if (!envParsed.success) {
            log.error(`Invalid encrypted message envelope from ${client.id}`)
            ws.close()
            return
          }
          try {
            msg = decrypt(msg, client.encryptionState.sharedKey, client.encryptionState.recvNonce, DIRECTION_CLIENT)
            client.encryptionState.recvNonce++
          } catch (err) {
            log.error(`Decryption failed from ${client.id}: ${client?.principal ? 'transport error' : err.message}`)
            ws.close()
            return
          }
        }
        this._handleMessage(ws, msg).catch((err) => {
          log.error(`Unhandled error in message handler: ${client?.principal ? 'transport error' : err.message}`)
          if (!client?.principal && err.stack) log.error(err.stack)
          try {
            this._send(ws, { type: 'server_error', message: sanitizeErrorMessage(err), recoverable: true })
          } catch {
            // Best-effort — client may already be disconnected
          }
        })
        // Login/pairing handling is synchronous. Restore exactly once, before
        // the receiver proceeds to the next message (even in the same read).
        if (preAuthLimitsActive && !beforeFirstLogin()) {
          preAuthLimitsActive = false
          if (capPayload) receiver._maxPayload = this._maxPayload
          if (capFragments) receiver._maxFragments = this.wss.options.maxFragments
          if (capChunks) receiver._maxBufferedChunks = generalChunks
          if (capDeflate) deflate._maxPayload = this._maxPayload
        }
      })

      ws.on('close', () => {
        clearTimeout(authTimeout)
        const client = this._clientManager.getClient(ws)
        if (client?._keyExchangeTimeout) clearTimeout(client._keyExchangeTimeout)
        log.info(`Client ${client?.id} disconnected`)
        // #9924: both backpressure eviction paths set `_evicted` before closing
        // with 4008, and the replay drain wait closes with 1013 when the buffer
        // never drains; remember the credential + device so its next connect is
        // reduced. `_evictionInfo` names the frame that crossed the limit.
        const drainTimedOut = wasClosedForReplayDrainTimeout(ws)
        if (client?._evicted || (client && drainTimedOut)) {
          const strikes = this._evictionBackoff.recordEviction(evictionBackoffKey(client))
          const info = client._evictionInfo
          const cause = drainTimedOut && !client._evicted
            ? 'replay drain timeout (1013)'
            : `4008${info ? `, crossed by type=${info.type} frameBytes=${info.frameBytes} bufferedAmount=${info.bufferedAmount}` : ''}`
          if (strikes > 0) log.warn(`Client ${client.id} was closed for backpressure (${cause}; ${strikes} recent eviction(s) of this device); its next connect gets a reduced bootstrap`)
        }
        if (client?.authenticated) {
          this._handleClientDeparture(client)
        }
        // #5510: if a pair requester (unauthenticated, connection-pending) drops
        // before resolution, deny + drop its queue entry and retract the host
        // banner so an abandoned request can't sit on a queue slot for its TTL.
        this._cleanupPairRequesterOnDisconnect(ws)
        // Do not remove rate limiter entries on disconnect — the limiter keys by IP,
        // so removing on disconnect would reset the shared bucket for all connections
        // from the same real IP. The sliding window's natural expiry cleans up entries.
        this._clientManager.removeClient(ws)
      })

      ws.on('error', (err) => {
        const client = this.clients.get(ws)
        // Input refused after the socket was dropped (dropBeforeLogin).
        if (droppedBeforeLogin.has(ws)) {
          log.debug(`Client error after a pre-login drop: ${client?.principal ? 'transport error' : err.message}`)
          return
        }
        log.error(`Client error: ${client?.principal ? 'transport error' : err.message}`)
        if (beforeFirstLogin()) {
          // Receiver errors may already have started ws's closing handshake.
          // Apply the same grace period as other pre-login limit closures.
          closeBeforeLogin(ws, 1008, 'invalid frame before login')
        }
      })
    })

    this.wss.on('error', (err) => {
      log.error(`WebSocket server error: ${err.message}`)
    })

    this.httpServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        log.error(`Port ${this.port} is already in use — is another Chroxy instance running?`)
        process.exit(1)
      }
      log.error(`HTTP server error: ${err.message}`)
    })

    this.httpServer.listen(this.port, host)

    // #6277 — host-local user-shell approval listener. Started only when approval
    // is enabled at boot (off by default → the WsServer test harness is
    // untouched). See _startApprovalListener for why it's a separate
    // 127.0.0.1-only server rather than a main-port route.
    if (isUserShellApprovalRequired(this.config)) {
      this._startApprovalListener()
    }

    // Detect Claude Code Web features (non-blocking). #7299: detectFeatures()
    // itself never rejects — every failure mode (a gate refusal, a missing
    // binary, a timed-out --help) degrades to remote=false/teleport=false and
    // is logged inside it. The `.catch` stays anyway: it hangs off the promise
    // `.then()` returns, so it also covers a throw inside the handler and any
    // rejection path a future change adds. This chain is fire-and-forget, and
    // an unhandled rejection takes the whole daemon down (#5369), so the catch
    // is worth keeping even though nothing reaches it today.
    this._webTaskManager.detectFeatures().then(({ remote, teleport }) => {
      if (remote || teleport) {
        log.info(`Claude Code Web features detected: remote=${remote}, teleport=${teleport}`)
      }
    }).catch((err) => {
      log.warn(`Claude Code Web feature detection failed: ${err?.message || err} (non-critical, web features disabled)`)
    })

    // Forward web task events to all authenticated clients
    // A session-bound client receives a task frame only for a task in its bound
    // session's cwd (canClientSeeWebTask — the same rule list_web_tasks applies).
    // An error whose task cannot be resolved by id reaches unbound clients only.
    const webTaskRecipient = (task) => (client) => canClientSeeWebTask(client, task, this.sessionManager)
    this._webTaskManager.on('task_created', (task) => this._broadcast({ type: 'web_task_created', task }, webTaskRecipient(task)))
    this._webTaskManager.on('task_updated', (task) => this._broadcast({ type: 'web_task_updated', task }, webTaskRecipient(task)))
    this._webTaskManager.on('task_error', ({ taskId, message }) => {
      const task = this._webTaskManager.getTask?.(taskId) ?? null
      this._broadcast({ type: 'web_task_error', taskId, message }, webTaskRecipient(task))
    })

    // Broadcast structured log entries to dashboard clients.
    // Re-entrancy guard prevents infinite recursion when _broadcast() itself
    // logs (e.g. backpressure debug messages) and log level is set to debug.
    //
    // #4787 (P0 security): unscoped log entries (no entry.sessionId) MUST NOT
    // fan out to bound clients (mobile pairings into a single per-task
    // session) — pre-fix, server-side logs that lacked withSession() context
    // leaked PTY hex dumps, toolUseIds, prompt sizes and attachment names from
    // every session to every authenticated WS client. Most server logs are
    // unscoped today (only a handful of call sites use withSession()), so the
    // fall-through covered almost the entire log stream. Restrict unscoped
    // entries to unbound clients (operator dashboards have boundSessionId ==
    // null and legitimately want to see everything). The durable fix — a
    // loggerForSession factory + lint to force per-call-site scoping — is
    // tracked as a follow-up (#4792).
    let inLogBroadcast = false
    this._logListener = (entry) => {
      if (inLogBroadcast) return
      inLogBroadcast = true
      try {
        if (entry.sessionId) {
          this._broadcastToSession(entry.sessionId, { type: 'log_entry', ...entry })
        } else {
          // Use loose-equality null check so any non-null/undefined
          // boundSessionId (including the unlikely empty string) is treated
          // as bound — matches the comment above and the intent of #4787.
          this._broadcast(
            { type: 'log_entry', ...entry },
            (client) => client.boundSessionId == null
          )
        }
      } finally {
        inLogBroadcast = false
      }
    }
    addLogListener(this._logListener)

    // Wire up unified event forwarding via EventNormalizer
    setupForwarding({
      normalizer: this._normalizer,
      sessionManager: this.sessionManager,
      cliSession: this.cliSession,
      devPreview: this._devPreview,
      checkpointManager: this._checkpointManager,
      pushManager: this.pushManager,
      permissionSessionMap: this._permissionSessionMap,
      questionSessionMap: this._questionSessionMap,
      // #7895 — the daemon's resolved default provider, fed to
      // `broadcastRosterPerRecipient`/`resolveRosterProvider` so the two
      // `available_models` send sites in ws-forwarding.js tag a no-session (or
      // legacy single-session) roster identically to `ws-history.js`'s connect
      // path and `createOverlayReloadBroadcaster`'s overlay-reload path — the
      // SAME resolution (#7932: `resolveDaemonDefaultProvider`, ./providers.js)
      // `billingCanaryMonitor`'s `getDefaultProvider` uses.
      defaultProvider: resolveDaemonDefaultProvider(this.config),
      // #4788 Wave 2: hand the question-route registration through a helper so
      // dispatch and routing-guard stay symmetric. When a question is
      // registered for session S, every currently-connected client that's
      // permitted to see broadcasts for S gets auto-subscribed to S — this
      // mirrors _broadcastToSession's recipient filter so the new
      // input-handlers guard naturally passes for legitimate viewers without
      // re-opening the cross-session hijack vector (unconnected / future
      // clients are still unable to answer).
      registerQuestionRoute: (toolUseId, sessionId) => this._registerQuestionRoute(toolUseId, sessionId),
      // #4798: symmetry with registerQuestionRoute — auto-subscribe eligible
      // clients to the permission's session at dispatch time so the
      // settings-handlers subscription guard naturally passes for legitimate
      // viewers (including the "view A → switch to B → respond" flow).
      registerPermissionRoute: (requestId, sessionId) => this._registerPermissionRoute(requestId, sessionId),
      // #7379: a session reporting `permission_expired` means the turn that
      // raised the prompt is gone, so the daemon's own pending entry must be
      // released — otherwise resendPendingPermissions hands a dead prompt, with
      // a live Allow button, to the next client that connects. One ctx serves
      // both the multi-session and legacy-CLI forwarding paths, so wiring it
      // here covers both by construction.
      releasePermission: (requestId, sessionId) => this._permissions?.releaseAbandonedPermission?.(requestId, sessionId),
      broadcast: (msg, filter) => this._broadcast(msg, filter),
      broadcastToSession: (sid, msg, filter) => this._broadcastToSession(sid, msg, filter),
      broadcastSessionList: (options) => this._handlerCtx.transport.broadcastSessionList(options),
    })

    // #5555.6 — sweep authenticated clients every KEEPALIVE_SWEEP_MS. See
    // _keepaliveSweep for the liveness/eviction contract.
    this._pingInterval = setInterval(() => this._keepaliveSweep(), KEEPALIVE_SWEEP_MS)

    // Prune stale auth failure entries every 60s
    this._authCleanupInterval = setInterval(() => {
      const now = Date.now()
      const cutoff = now - 5 * 60 * 1000
      for (const failures of [this._authFailures, this._principalAuthFailures]) {
        for (const [ip, entry] of failures) {
          if (entry.firstFailure < cutoff) failures.delete(ip)
        }
      }
      // Lenient bucket entries are short-lived (60s window + 30s block); drop
      // any whose window is fully expired and that aren't currently blocked.
      for (const [ip, entry] of this._benignPairAttempts) {
        const windowExpired = now - entry.windowStart > BENIGN_PAIR_WINDOW_MS
        const notBlocked = entry.blockedUntil <= now
        if (windowExpired && notBlocked) {
          this._benignPairAttempts.delete(ip)
        }
      }
    }, 60_000)

    log.info(`Server listening on ${host || '0.0.0.0'}:${this.port} (${this.serverMode} mode)`)
    // #6822: point the MCP OAuth redirect at this daemon's loopback callback so a
    // desktop-local browser auto-completes the flow; remote/tunneled browsers
    // that can't reach loopback fall back to the paste-code path. An operator
    // override (CHROXY_MCP_OAUTH_REDIRECT_URI) still wins inside the module.
    try { setMcpOAuthCallbackBase(`http://127.0.0.1:${this.port}`) } catch { /* best-effort */ }
  }

  /**
   * #5821: wire the billing-canary snapshot provider. server-cli calls this
   * after constructing the monitor (which depends on this server's broadcast).
   * The provider is read by the `_historyCtx.billingCanary` getter to seed
   * `auth_ok`. `fn` returns the current snapshot or null.
   */
  setBillingCanaryProvider(fn) {
    this._billingCanaryProvider = typeof fn === 'function' ? fn : null
  }

  /** Delegates to ws-history.js */
  _sendPostAuthInfo(ws, extra) { sendPostAuthInfo(this._historyCtx, ws, extra) }
  _replayHistory(ws, sessionId, opts) { replayHistory(this._historyCtx, ws, sessionId, opts) }
  _flushPostAuthQueue(ws, queue) { flushPostAuthQueue(this._historyCtx, ws, queue) }
  _sendSessionInfo(ws, sessionId) { sendSessionInfo(this._historyCtx, ws, sessionId) }
  _reseedActiveAgents(ws, sessionId) { reseedActiveAgents(this._historyCtx, ws, sessionId) }
  _resendPendingQuestions(ws, sessionId) { resendPendingQuestions(this._historyCtx, ws, sessionId) }
  _sendOutgoingQueueSnapshot(ws, sessionId) { sendOutgoingQueueSnapshot(this._historyCtx, ws, sessionId) }

  /** Route incoming client messages */
  async _handleMessage(ws, msg) {
    const client = this.clients.get(ws)
    if (!client) return

    // Generate a correlation ID for tracing this message through the pipeline
    const correlationId = randomBytes(4).toString('hex')

    // Auth handling (delegates to ws-auth.js)
    if (!client.authenticated) {
      if (msg.type === 'pair') {
        handlePairMessage(this._authCtx, ws, msg)
      } else if (msg.type === 'pair_request') {
        // #5510: camera-less device requests pairing. Same exposure class as
        // `pair` (unauthenticated, rate-limited, queue-capped). The connection
        // stays OPEN — the requester waits for `pair_result`.
        handlePairRequestMessage(this._authCtx, ws, msg)
      } else {
        handleAuthMessage(this._authCtx, ws, msg)
      }
      return
    }

    // A connection that authenticated with a stored pairing token is only as
    // good as that token: re-check it on every frame (an `auth` frame included)
    // rather than trusting the `authenticated` flag cached at connect time.
    // Removal events end the connection eagerly; this is the backstop for any
    // removal that did not announce itself, and it fails closed (no pairing
    // store => no credential). The cause is not known here, so the reason is
    // neutral.
    if (client.pairingCredential != null &&
        !this._pairingManager?.isSessionTokenLive(client.pairingCredential)) {
      this._endCredentialConnection(ws, client, 'invalid')
      return
    }

    // #9116: an agent principal is re-checked on EVERY frame before dispatch (credential
    // live, not expired, not revoked, store trusted, loopback origin retained). Fails
    // closed: a principal with no store is not live.
    if (client.principal != null) {
      const state = this._principalState(client)
      if (state !== 'live') {
        this._endCredentialConnection(ws, client, state)
        return
      }
    }

    if (client.principal != null) {
      const { allowed, retryAfterMs } = this._principalRateLimiter.check(client.principal.principalId)
      if (!allowed) {
        this._principalAuditor.rejected(client.principal, { action: 'request', requestType: principalMessageType(msg.type) }, 'rate_limited')
        this._send(ws, { type: 'rate_limited', retryAfterMs, message: 'Too many messages. Please slow down.' })
        return
      }

    }

    if (msg.type === 'auth') {
      // No-auth auto-login can precede a CLI's handshake listener. Answer a
      // principal's explicit sign-in too, so check reports that limits do not apply.
      if (client.authDisabled === true && isPrincipalToken(msg.token) && !this._isTokenValid(msg.token)) {
        this._send(ws, { type: 'auth_fail', reason: 'auth_disabled' })
      }
      return
    }

    // Key exchange for E2E encryption (delegates to ws-auth.js)
    if (handleKeyExchange(this._authCtx, ws, msg)) return

    // Respond to client-side heartbeat pings immediately (even during drain)
    if (msg.type === 'ping') {
      // #5515 (epic #5514): stamp a wall-clock (ms epoch) serverTs so clients
      // can split the ping/pong RTT into uplink (ping send → serverTs) and
      // downlink (serverTs → pong recv) halves. Wall-clock — not the monotonic
      // clock used by the #5414 watchdogs — because it crosses machines; the
      // client treats it as skew-prone and derives one-way numbers from the
      // RTT split, never from raw clock subtraction.
      this._send(ws, { type: 'pong', serverTs: Date.now() })
      return
    }

    // File reads and recovery actions must correlate pre-handler refusals too.
    const fileRequest = (msg.type === 'read_file' || msg.type === 'failed_restore_action' || msg.type === 'failed_restore_new_thread') && typeof msg.requestId === 'string' && msg.requestId.length <= 200
      ? { requestId: msg.requestId } : {}

    // Rate limiting — permission/question responses use a relaxed separate limiter (60/min).
    // client.rateLimitKey is the trusted rate-limit identity: CF-Connecting-IP when the
    // connection arrived via the loopback (cloudflared), otherwise the raw socket address.
    if (client.principal == null && (msg.type === 'permission_response' || msg.type === 'user_question_response')) {
      const { allowed, retryAfterMs } = this._permissionRateLimiter.check(client.rateLimitKey)
      if (!allowed) {
        const label = msg.type === 'user_question_response' ? 'question responses' : 'permission responses'
        this._send(ws, { type: 'rate_limited', retryAfterMs, message: `Too many ${label}. Please slow down.` })
        return
      }
    } else if (client.principal == null && msg.type === 'get_permission_input') {
      // #6551: the pre-write-diff pull has its own tight limiter (each call can
      // return up to 512K), so it can't burn the general budget or self-DoS.
      const { allowed, retryAfterMs } = this._permissionInputRateLimiter.check(client.rateLimitKey)
      if (!allowed) {
        this._send(ws, { type: 'rate_limited', retryAfterMs, message: 'Too many permission-input pulls. Please slow down.' })
        return
      }
    } else if (client.principal == null) {
      const { allowed, retryAfterMs } = this._rateLimiter.check(client.rateLimitKey)
      if (!allowed) {
        this._send(ws, { type: 'rate_limited', ...fileRequest, retryAfterMs, message: 'Too many messages. Please slow down.' })
        this._sendPreviewRefusal(ws, msg, 'Preview request was not admitted. Wait for the message limit to reset, then request a new preview')
        return
      }
    }

    // A session-scoped connection's refused request gets its refusal whatever the
    // request's shape or the server's state (draining, no session manager): the
    // decision is not left to schema validation or to a handler. Applied before
    // both, so a malformed or unknown type is refused, not answered with a
    // schema error. (The dispatcher applies the same gate again.)
    //
    // The policy is chosen by ONE selector shared with handleSessionMessage: a
    // principal is refused by the principal allowlist instead of the bound one,
    // every other client by `refuseBoundMessage` as before.
    if ((isBoundClient(client) || isPrincipalClient(client)) &&
        dispatchPolicyFor(client)(ws, client, msg, buildMessageCtx(this._handlerCtx, correlationId))) {
      return
    }

    // An agent principal is refused (not silently dropped) while the daemon drains: every
    // allowed application operation, permission_response included (the drain exemption
    // below is for human clients). Transport handling above is unchanged.
    if (this._draining && isPrincipalClient(client) && Object.hasOwn(PRINCIPAL_ALLOWED_MESSAGE_TYPES, msg?.type)) {
      sendPrincipalRefusal(ws, client, msg, buildMessageCtx(this._handlerCtx, correlationId), 'draining')
      return
    }

    // During drain, only allow permission_response and user_question_response
    if (this._draining && msg.type !== 'permission_response' && msg.type !== 'user_question_response') {
      this._sendPreviewRefusal(ws, msg, 'Server is restarting; reconnect before requesting a preview')
      if (msg.type === 'input') {
        this._send(ws, { type: 'server_status', message: 'Server is restarting, please wait...' })
      }
      return
    }

    // Validate message schema before routing
    const parsed = ClientMessageSchema.safeParse(msg)
    if (!parsed.success) {
      if (isPrincipalClient(client)) {
        sendPrincipalRefusal(ws, client, msg, buildMessageCtx(this._handlerCtx, correlationId), 'invalid_message')
        return
      }
      const details = parsed.error.issues.map(i => i.message).join(', ')
      log.warn(`[${correlationId}] Invalid message from ${client.id}: ${details}`)
      this._send(ws, { type: 'error', ...fileRequest, code: 'INVALID_MESSAGE', correlationId, message: describeSchemaRejection(parsed.error.issues), details })
      this._sendPreviewRefusal(ws, msg, 'Invalid preview request; check the service port and reconnect to this session')
      return
    }
    const validatedMsg = parsed.data

    log.debug(`[${correlationId}] Handling ${validatedMsg.type} from ${client.id}`)

    // Route based on server mode — pass correlationId in context
    const ctx = buildMessageCtx(this._handlerCtx, correlationId)
    try {
      if (this.sessionManager) {
        await handleSessionMessage(ws, client, validatedMsg, ctx)
      } else if (this.cliSession) {
        await handleCliMessage(ws, client, validatedMsg, ctx)
      }
    } catch (err) {
      if (isAuthorityRevoked(err)) {
        log.info(`[${correlationId}] ${validatedMsg.type} from ${client.id} not started: connection no longer authorized`)
        return
      }
      log.error(`[${correlationId}] Handler error for ${validatedMsg.type}: ${client.principal ? 'handler error' : err.message}`)
      this._send(ws, { type: 'server_error', ...fileRequest, correlationId, message: err.message, recoverable: true })
    }
  }

  /** Delegate: re-send pending permissions (test compat) */
  _resendPendingPermissions(ws) {
    const client = this.clients.get(ws)
    this._permissions.resendPendingPermissions(ws, client)
  }

  /** Public broadcast: send a message to all authenticated clients */
  broadcast(message) {
    this._broadcaster.broadcast(message)
  }

  /**
   * Broadcast a message only to authenticated clients that advertised at
   * least `minProtocolVersion` during auth. See WsBroadcaster for details.
   */
  broadcastMinProtocolVersion(minProtocolVersion, message) {
    this._broadcaster.broadcastMinProtocolVersion(minProtocolVersion, message)
  }

  /** Broadcast a message to all authenticated clients matching a filter */
  _broadcast(message, filter) {
    this._broadcaster._broadcast(message, filter)
  }

  /**
   * #7601 — fast-path bridge: a chroxy-initiated environment stop/restart severs
   * every bound session's container binding, so surface CONTAINER_VANISHED on each
   * one right away. Reads `env.sessions` (the roster EnvironmentManager maintains)
   * and calls the session provider's idempotent `notifyContainerVanished()` — the
   * SAME surface the #7599 reactive paths and the #7601 poll use, so a stop the
   * poll also catches is deduped by the provider's latch. Does NOT inject a
   * SessionManager handle into EnvironmentManager, does NOT untag `env.sessions`,
   * and does NOT touch a session lacking the surface (feature-detected, never a
   * provider list — docker-byok gained the surface in #7600).
   *
   * @param {string} envId
   * @param {string} reason  the emitting event, for the log line
   */
  _surfaceContainerVanishedForEnvironment(envId, reason) {
    try {
      if (!envId || !this.environmentManager || !this.sessionManager) return
      const env = this.environmentManager.get?.(envId)
      if (!env || !Array.isArray(env.sessions) || env.sessions.length === 0) return
      // Copy the roster: notifyContainerVanished emits synchronously and a
      // downstream listener could mutate env.sessions mid-iteration.
      for (const sessionId of [...env.sessions]) {
        const entry = this.sessionManager.getSession?.(sessionId)
        const session = entry?.session
        if (session && typeof session.notifyContainerVanished === 'function') {
          if (session.notifyContainerVanished()) {
            log.info(`[${reason}] surfaced CONTAINER_VANISHED for session ${sessionId} in env ${envId}`)
          }
        }
      }
    } catch (err) {
      log.warn(`[${reason}] container-vanish fan-out failed for env ${envId}: ${err?.message || err}`)
    }
  }

  /**
   * Broadcast a session-scoped message to clients viewing that session.
   * Tags the message with `sessionId` so clients can route it to the correct
   * session state. By default only delivers to clients whose activeSessionId
   * matches — prevents cross-session info leakage and bandwidth waste.
   * Pass a custom filter to override the default recipient selection when needed.
   */
  _sendPreviewRefusal(ws, msg, reason) {
    if (msg.type !== 'open_dev_preview' || typeof msg.requestId !== 'string' || !msg.requestId || msg.requestId.length > 128 || typeof msg.sessionId !== 'string' || !msg.sessionId || msg.sessionId.length > 256) return
    this._send(ws, { type: 'dev_preview_status', sessionId: msg.sessionId, requestId: msg.requestId, state: 'failed', reason })
  }

  _broadcastToSession(sessionId, message, filter) {
    this._broadcaster._broadcastToSession(sessionId, message, filter)
  }

  /**
   * #5510: fan a `pair_pending` (or any pairing-approval surface event) out to
   * HOST-LEVEL clients only — authenticated clients with no `boundSessionId`.
   * A session-bound (share-a-session) token must NOT see host-wide pair
   * requests, mirroring the `host_status_request` authority gate. The verify
   * code in `msg` is server-generated; deviceName is attacker-controlled and is
   * relayed verbatim as plain text (surfaces escape on render).
   */
  _broadcastPairPending(message) {
    this._broadcast(message, (client) => !client.boundSessionId)
  }

  /** #5510: retract a resolved pending request from every host surface. */
  _broadcastPairResolved(requestId, reason) {
    this._broadcastPairPending({ type: 'pair_resolved', requestId, reason })
  }

  /**
   * #6536 (PR-2 of #5966): fan a live repo-events delta out to HOST-LEVEL
   * clients only — authenticated clients with no `boundSessionId` — mirroring
   * the `repo_events_request` survey's host-authority gate. Called by the
   * GitHub-webhook receiver after a normalized event is pushed onto the store,
   * so a connected Control Room pane updates without a Refresh. A session-bound
   * (share-a-session) token must NOT see host repo activity. The event is the
   * same normalized shape the survey serves; `generatedAt` is the broadcast time.
   */
  _broadcastRepoEvent(event) {
    if (!event) return
    this._broadcast(
      { type: 'repo_events_delta', generatedAt: new Date().toISOString(), event },
      (client) => !client.boundSessionId,
    )
  }

  /**
   * #8331: push the daily-daemon update status to the clients allowed to act on
   * it: STRICT-PRIMARY and unbound (`isPrimaryToken === true && !boundSessionId`),
   * the same bar `daemon_update_action` enforces. Host-level (`!boundSessionId`)
   * is NOT enough: a paired phone holds an unbound pairing token, and the status
   * names the commits and subjects queued for the owner's machine.
   */
  _broadcastDaemonUpdateStatus(status) {
    if (!status) return
    this._broadcast(
      { type: 'daemon_update_status', ...status },
      (client) => client.isPrimaryToken === true && !client.boundSessionId,
    )
  }

  // #6691: push a single orchestration run delta to host-level (unbound) clients
  // only — runs are host-wide cross-session objects; a session-bound token never
  // receives them. Called by the OrchestrationManager (E-4); the `delta`
  // already carries its own type/runId/seq (schemas/server/orchestration.ts).
  _broadcastOrchestrationDelta(delta) {
    if (!delta) return
    this._broadcast(delta, (client) => !client.boundSessionId)
  }

  /**
   * #5510: deliver a terminal `pair_result` to the requester's still-open
   * connection (if present) and drop the tracking entry. On approve the result
   * carries the issued token; on deny/expire/disconnect it carries a reason.
   * If the requester's connection is gone, the entry is just dropped.
   */
  _resolvePairRequester(requestId, result) {
    const ws = this._pairRequesters.get(requestId)
    this._pairRequesters.delete(requestId)
    if (!ws || ws.readyState !== 1) return
    this._send(ws, { type: 'pair_result', requestId, ...result })
  }

  /**
   * #5510: a requester's connection closed. If it had an outstanding pending
   * request, remove it from the queue (freeing the slot) and retract the host
   * banner. No `pair_result` is sent (the socket is gone).
   */
  _cleanupPairRequesterOnDisconnect(ws) {
    if (this._pairRequesters.size === 0) return
    for (const [requestId, reqWs] of this._pairRequesters) {
      if (reqWs !== ws) continue
      this._pairRequesters.delete(requestId)
      if (this._pairingManager) this._pairingManager.denyPendingRequest(requestId)
      this._broadcastPairResolved(requestId, 'disconnected')
    }
  }

  /**
   * #4788 Wave 2: register an AskUserQuestion route for `toolUseId` against
   * `sessionId` AND auto-subscribe every currently-eligible authenticated
   * client to `sessionId`. This keeps the input-handler's subscription guard
   * (handlers/input-handlers.js — the "unbound client must be subscribed or
   * active on the question's session" check) symmetric with
   * `_broadcastToSession`'s default recipient filter: any client that was
   * eligible to RECEIVE the question is now eligible to ANSWER it, even after
   * a `switch_session` flips their `activeSessionId` away.
   *
   * Wave 1 closed a cross-session answer-hijack vector (#4788) by requiring
   * unbound clients to be subscribed before routing a `user_question_response`.
   * That broke the legitimate "view A → get question for A → switch to B →
   * answer" flow because `switch_session` only adds the *new* target to
   * `subscribedSessionIds`; the originating session A was in neither set.
   * Auto-subscribing at dispatch time means the client that legitimately
   * received the question keeps the membership it needs to answer it.
   *
   * Bound clients are filtered out so a client paired to session X can never
   * be quietly subscribed to session Y. Unbound clients always get added —
   * matching `_broadcastToSession`'s default filter (which only requires
   * `activeSessionId === sessionId || subscribedSessionIds.has(sessionId)`,
   * but auto-subscribe seeds the latter so the filter passes for everyone
   * currently connected). Clients that connect AFTER dispatch are still
   * unable to answer; that's the desired hijack-prevention property.
   */
  _registerQuestionRoute(toolUseId, sessionId) {
    this._questionSessionMap.set(toolUseId, sessionId)
    if (!sessionId) return
    for (const [, client] of this.clients) {
      if (!client.authenticated) continue
      // Don't auto-subscribe a client bound to a *different* session — the
      // bound binding is the security contract for that client.
      if (client.boundSessionId && client.boundSessionId !== sessionId) continue
      if (!client.subscribedSessionIds) continue
      // #5563: route through the index-maintaining helper.
      this._clientManager.subscribe(client, sessionId)
    }
  }

  /**
   * #4798 (P0 symmetry with #4788): register a permission route for
   * `requestId` against `sessionId` AND auto-subscribe every currently-eligible
   * authenticated client to `sessionId`. Mirrors `_registerQuestionRoute` — the
   * settings-handler's permission_response subscription guard (the "unbound
   * client must be subscribed or active on the permission's session" check)
   * stays symmetric with `_broadcastToSession`'s default recipient filter:
   * any client that was eligible to RECEIVE the permission request is now
   * eligible to RESPOND to it, even after a `switch_session` flips their
   * `activeSessionId` away.
   *
   * Without the auto-subscribe at dispatch, the Wave 1 guard would silently
   * drop the legitimate "view A → get permission for A → switch to B →
   * respond" flow because `switch_session` only adds the new target to
   * `subscribedSessionIds`; the originating session A would be in neither
   * set after the switch.
   *
   * Same bound-client filter as the question variant: clients paired to a
   * different session never get quietly subscribed elsewhere. Clients that
   * connect AFTER dispatch are still unable to respond — that's the desired
   * hijack-prevention property.
   */
  _registerPermissionRoute(requestId, sessionId) {
    // #5704: a route may be re-registered for the same requestId (e.g. the
    // resend-on-reconnect path re-runs the dispatch). Don't double-count the
    // refcount — only the FIRST registration of a requestId seeds the per-client
    // permission-induced subscriptions. Subsequent re-registrations just re-seed
    // subscribedSessionIds (idempotent) without re-incrementing.
    const isNewRoute = !this._permissionSessionMap.has(requestId)
    this._permissionSessionMap.set(requestId, sessionId)
    if (!sessionId) return
    for (const [, client] of this.clients) {
      if (!client.authenticated) continue
      if (client.boundSessionId && client.boundSessionId !== sessionId) continue
      if (!client.subscribedSessionIds) continue
      // #5704: decide whether THIS route's auto-subscribe is permission-induced
      // (refcounted + torn-down) or rides on an existing EXPLICIT subscription
      // (left untouched). A subscription is EXPLICIT iff the client is subscribed
      // with NO permission refcount — an explicit switch_session/subscribe_sessions
      // ADOPTS by zeroing the refcount. The ACTIVE session is deliberately NOT
      // treated as ownership here: a client active on A at dispatch is exactly the
      // #4798 "view A → switch to B → respond" case — it WILL switch away, and we
      // must hold a refcount so the subscription is torn down after resolve. The
      // teardown's own active-session guard still protects a client that stays
      // active on the session. So:
      //   - subscribed && refcount === 0   -> explicit ownership: don't count.
      //   - refcount > 0                   -> already permission-owned: count up
      //                                       (a second concurrent permission).
      //   - otherwise                      -> permission-induced subscribe: count.
      const existingRefcount = this._permissionSubs.get(client.id)?.get(sessionId) || 0
      const explicitlyOwned = client.subscribedSessionIds.has(sessionId) && existingRefcount === 0
      // #5563: route through the index-maintaining helper.
      this._clientManager.subscribe(client, sessionId)
      if (isNewRoute && !explicitlyOwned) {
        this._incPermissionSub(client.id, sessionId)
      }
    }
  }

  /**
   * #5704: tear down a permission route registered by `_registerPermissionRoute`.
   * Called at EVERY resolve / expire / cleanup site (the WS + HTTP resolver, the
   * HTTP-hook cleanup()/destroy(), the session-destroy sweep) so a permission-
   * induced subscription never outlives its permission. Idempotent: deleting an
   * already-gone requestId is a no-op (returns without touching refcounts).
   *
   * Decrements every connected client's permission-induced refcount for the
   * route's session and, when a client's count reaches zero, removes the
   * auto-subscription UNLESS the client is the active session or still
   * explicitly subscribed (adoption — see _adoptPermissionSubscription). The
   * #4798 cross-tab flow stays intact because teardown only fires AFTER the
   * permission is resolved/expired; while it is live the refcount is > 0.
   * @param {string} requestId
   */
  _unregisterPermissionRoute(requestId) {
    if (!this._permissionSessionMap.has(requestId)) return
    const sessionId = this._permissionSessionMap.get(requestId)
    this._permissionSessionMap.delete(requestId)
    if (!sessionId) return
    // Decrement for every connected client that holds a permission-induced
    // refcount on this session. We iterate this.clients (connected clients); a
    // client that already disconnected had its refcount entry purged by
    // _handleClientDeparture, so it's absent here and never double-decremented,
    // and _decPermissionSub is a no-op for a client with no entry for sessionId.
    for (const [, client] of this.clients) {
      this._decPermissionSub(client, sessionId)
    }
  }

  /**
   * #5704: increment the permission-induced subscription refcount for
   * (clientId, sessionId). Lazily creates the per-client Map.
   * @private
   */
  _incPermissionSub(clientId, sessionId) {
    let perSession = this._permissionSubs.get(clientId)
    if (!perSession) {
      perSession = new Map()
      this._permissionSubs.set(clientId, perSession)
    }
    perSession.set(sessionId, (perSession.get(sessionId) || 0) + 1)
  }

  /**
   * #5704: decrement the permission-induced subscription refcount for `client`
   * on `sessionId`. When it hits zero, drop the bookkeeping entry and unsubscribe
   * the client from the session — but ONLY if the client neither has it as its
   * active session NOR is explicitly subscribed (adoption zeroes the refcount, so
   * a still-counted entry here means no explicit subscribe happened). Never
   * drives the count negative: a client with no counted entry is a no-op.
   * @private
   */
  _decPermissionSub(client, sessionId) {
    const perSession = this._permissionSubs.get(client.id)
    if (!perSession) return
    const count = perSession.get(sessionId)
    if (!count) return
    if (count > 1) {
      perSession.set(sessionId, count - 1)
      return
    }
    // Last permission-induced reference for this (client, session) is gone.
    perSession.delete(sessionId)
    if (perSession.size === 0) this._permissionSubs.delete(client.id)
    // Don't tear down a subscription the client still actively views. An
    // EXPLICIT subscribe would have adopted/zeroed the refcount, so reaching
    // here (count was > 0) already means no explicit subscribe happened — only
    // the transient active-session case still needs guarding before unsubscribe.
    if (client.activeSessionId === sessionId) return
    this._clientManager.unsubscribe(client, sessionId)
  }

  /**
   * #5704: an explicit subscribe (switch_session / subscribe_sessions /
   * session-create auto-subscribe) ADOPTS the subscription for (client,
   * sessionId): it zeroes any permission-induced refcount so a later permission
   * teardown can never unsubscribe a client that asked to watch the session.
   * Wired into transport.subscribeClient so every explicit subscribe path runs
   * it; the permission auto-subscribe goes straight through _clientManager and
   * therefore does NOT trigger adoption of its own refcount.
   * @private
   */
  _adoptPermissionSubscription(clientId, sessionId) {
    const perSession = this._permissionSubs.get(clientId)
    if (!perSession) return
    if (perSession.delete(sessionId) && perSession.size === 0) {
      this._permissionSubs.delete(clientId)
    }
  }

  /**
   * Log a refused upgrade, at most once per PREAUTH_REFUSAL_LOG_INTERVAL_MS; the
   * refusals in between are counted into the next line, so a peer that keeps
   * reconnecting cannot turn each refusal into a log line.
   * @param {string} reason
   */
  _logPreAuthRefusal(reason) {
    const state = this._preAuthRefusalLog
    const now = Date.now()
    if (now - state.lastAt < PREAUTH_REFUSAL_LOG_INTERVAL_MS) {
      state.suppressed++
      return
    }
    const extra = state.suppressed > 0 ? ` (${state.suppressed} more refused since the last report)` : ''
    state.lastAt = now
    state.suppressed = 0
    log.warn(`${reason[0].toUpperCase()}${reason.slice(1)}, rejecting upgrade${extra}`)
  }

  /** Get list of connected clients for auth_ok payload */
  _getConnectedClientList(forClient) {
    return this._clientManager.getConnectedList(forClient)
  }

  /** Broadcast client_joined to all OTHER authenticated clients */
  _broadcastClientJoined(newClient, excludeWs) {
    this._broadcaster._broadcastClientJoined(newClient, excludeWs)
  }

  /** Broadcast client_left to all OTHER authenticated clients */
  _broadcastClientLeft(departingClient) {
    this._broadcaster._broadcastClientLeft(departingClient)
  }

  /**
   * #9530: is the stored credential behind a durable push owner still valid?
   * `pair:<id>` must name a stored pairing token, `primary:<digest>` the current
   * primary token. Anything else is not live. With no pairing manager wired, no
   * `pair:` owner is live (fail closed).
   * @param {string} ownerId
   * @param {() => Set<string>} pairedIds - the stored pairing tokens' ids, built on first use
   * @returns {boolean}
   */
  _isLivePushOwner(ownerId, pairedIds) {
    if (typeof ownerId !== 'string') return false
    if (ownerId.startsWith('primary:')) {
      return this.authRequired && typeof this.apiToken === 'string' && this.apiToken.length > 0 &&
        ownerId === primaryOwnerId(this.apiToken)
    }
    if (ownerId.startsWith('pair:')) return pairedIds().has(ownerId.slice('pair:'.length))
    return false
  }

  /** #9530: release every durable push owner whose credential is gone. */
  _pruneDurablePushOwners() {
    if (!this.pushManager?.pruneDurableOwners) return
    if (this.pushManager.hasDurableOwners?.() === false) return
    // A destroyed pairing store is empty because the daemon is going down, not
    // because every device was unpaired: the tokens are still valid on disk.
    if (this._pairingManager?.destroyed === true) return
    try {
      let ids = null
      const pairedIds = () => {
        if (ids === null) ids = new Set((this._pairingManager?.listSessionTokens?.() ?? []).map((t) => t.id))
        return ids
      }
      const pruned = this.pushManager.pruneDurableOwners((owner) => this._isLivePushOwner(owner, pairedIds))
      if (pruned > 0) log.info(`Pruned ${pruned} push registration(s) whose credential is gone`)
    } catch (err) {
      log.error(`Failed to prune push registrations: ${err.message}`)
    }
  }

  /**
   * True when the connection authenticated with the PRIMARY token (or auth is
   * disabled). Fails closed: any session binding, any recorded pairing
   * credential, or a primary flag that is not exactly `true` means "not primary".
   */
  _holdsPrimaryCredential(client) {
    if (client.boundSessionId != null) return false
    if (client.pairingCredential != null) return false
    if (client.principal != null) return false
    return client.isPrimaryToken === true || !this.authRequired
  }

  /**
   * Delivery gate for the client sender. A connection whose stored credential is
   * no longer live (silent expiry between sweeps), or whose authentication was
   * stripped after it had authenticated (primary revoke), receives nothing but the
   * notices that explain it. Frames to a connection that never authenticated
   * (auth_ok / auth_fail / pairing / key exchange) are not gated here.
   */
  _mayDeliverTo(client, message) {
    const type = message?.type
    if (type === 'credential_invalidated' || type === 'token_rotated') return true
    // The authentication flow itself: a connection whose authentication was
    // stripped may attempt to authenticate again and must be told the outcome.
    if (AUTH_FLOW_FRAME_TYPES.has(type)) return true
    if (type === 'error' && REVOKE_NOTICE_ERROR_CODES.has(message.code)) return true
    if (client.authTime != null && client.authenticated !== true) return false
    if (client.pairingCredential != null) {
      return !!this._pairingManager?.isSessionTokenLive(client.pairingCredential)
    }
    // #9116: a principal whose credential stopped being valid (revoked, expired, store
    // untrusted, origin no longer loopback) receives nothing, even if it never sends a
    // frame; the keepalive sweep and the expiry timer then end the connection.
    if (client.principal != null) return this._principalState(client) === 'live'
    return true
  }

  /**
   * True only while `client` is still authenticated AND the credential it
   * authenticated with is still valid. For code that resumes after an await:
   * the connection may have ended while it was suspended, and the handler still
   * holds the client record. A stored credential that has silently gone invalid
   * ends the connection here too, so the answer and the socket agree.
   */
  _isConnectionAuthorized(client) {
    if (!client || client.authenticated !== true) return false
    if (client.pairingCredential != null &&
        !this._pairingManager?.isSessionTokenLive(client.pairingCredential)) {
      for (const [ws, c] of this.clients) {
        if (c === client) { this._endCredentialConnection(ws, client, 'invalid'); break }
      }
      return false
    }
    if (client.principal != null) {
      const state = this._principalState(client)
      if (state !== 'live') {
        for (const [ws, c] of this.clients) {
          if (c === client) { this._endCredentialConnection(ws, client, state); break }
        }
        return false
      }
    }
    return true
  }

  /**
   * Why a principal connection may not continue: 'live' when it may, otherwise
   * 'revoked', 'expired', 'disabled' (the kill switch), 'audit_unavailable' (logging down),
   * or 'invalid' (no store, an untrusted store, an unknown grant or a non-loopback origin).
   * Memory only: no disk read per frame.
   * @param {object} client
   * @returns {'live'|'revoked'|'expired'|'disabled'|'audit_unavailable'|'invalid'}
   */
  _principalState(client) {
    const store = this._principalStore
    if (!store || client.principal == null) return 'invalid'
    if (!isLoopbackConnection(client)) return 'invalid'
    return store.state(client.principal.principalId)
  }

  /** Coverage expiry runs even with no principal connections or incoming frames. */
  _refreshPrincipalCoverage() {
    if (this._principalCoverageTimer !== null) this._principalTimers.clearTimeout(this._principalCoverageTimer)
    this._principalCoverageTimer = null
    this._principalJournal?.scheduleCoverage()
    const store = this._principalStore
    const live = store?.liveSummaries() ?? []
    if (live.length === 0 || !this._principalJournal) return
    const delay = Math.min(3_600_000, Math.max(1, Math.min(...live.map((p) => p.expiresAt)) - store.now()))
    this._principalCoverageTimer = this._principalTimers.setTimeout(() => {
      this._principalCoverageTimer = null
      this._refreshPrincipalCoverage()
    }, delay)
    this._principalCoverageTimer?.unref?.()
  }

  /**
   * Arm the per-connection expiry timer: at the grant's `expiresAt` the connection ends
   * with `credential_invalidated` and close code 4401, whether or not it sends anything.
   * Cleared on departure and on end.
   */
  _armPrincipalExpiry(ws, client) {
    this._clearPrincipalExpiry(client)
    const store = this._principalStore
    if (!store) return
    const delay = Math.min(3_600_000, Math.max(1, client.principal.expiresAt - store.now()))
    const timer = this._principalTimers.setTimeout(() => {
      client._principalExpiryTimer = null
      const state = this._principalState(client)
      if (state !== 'live') this._endCredentialConnection(ws, client, state === 'revoked' || state === 'disabled' ? state : 'expired')
      // Fired early (the credential is still live): keep watching for the remaining lifetime.
      else if (client.authenticated) this._armPrincipalExpiry(ws, client)
    }, delay)
    timer?.unref?.()
    client._principalExpiryTimer = timer
  }

  _clearPrincipalExpiry(client) {
    if (client._principalExpiryTimer != null) {
      this._principalTimers.clearTimeout(client._principalExpiryTimer)
      client._principalExpiryTimer = null
    }
  }

  /**
   * End the connections of the principals a selector names (revoke, kill): each gets
   * `credential_invalidated` and 4401. The selector is a principalId string, or
   * `{ principalId }`, `{ label }` or `{ all: true }`.
   */
  _endPrincipalConnections(selector, reason = 'revoked') {
    const sel = typeof selector === 'string' ? { principalId: selector } : (selector ?? {})
    for (const [ws, client] of [...this.clients]) {
      const p = client.principal
      if (p == null) continue
      if (sel.all === true || (sel.principalId != null && p.principalId === sel.principalId) || (sel.label != null && p.label === sel.label)) {
        this._endCredentialConnection(ws, client, reason)
      }
    }
  }

  /**
   * Drop principal-tagged queued work for a selector and return the dropped entries so
   * the caller can audit each one (`dropped:killed`). There is NO principal queue on
   * this build (S9 adds it), so there is nothing to drop; the queue S9 builds plugs in
   * as `this._principalQueues.drain(selector)`.
   * @returns {object[]}
   */
  _drainPrincipalQueues(selector) {
    const out = this._principalQueues?.drain?.(selector)
    return Array.isArray(out) ? out : []
  }

  /**
   * End every principal connection whose credential is no longer valid. Run by the
   * keepalive sweep, so a store that became untrusted (deleted, re-moded) or a revoke
   * made out of band cuts a connection that is sending nothing.
   */
  _recheckPrincipals() {
    const store = this._principalStore
    if (store) store.refresh()
    for (const [ws, client] of [...this.clients]) {
      if (client.principal == null || !client.authenticated) continue
      const state = this._principalState(client)
      if (state !== 'live') this._endCredentialConnection(ws, client, state)
    }
  }

  /**
   * End a connection whose credential is no longer valid. Departure runs first
   * (it reads client state), the client is removed so any frame still in flight
   * finds no connection to dispatch against, and the socket is closed with a
   * distinct code so the client re-pairs instead of retrying the dead token.
   */
  _endCredentialConnection(ws, client, reason = 'revoked') {
    // A destroyed pairing manager means the daemon is shutting down, not that this
    // credential was revoked: end the connection quietly, with no notice (which would
    // make the client forget a token that is still valid) and no credential close code.
    if (this._pairingManager?.destroyed === true) {
      if (client.authenticated) this._handleClientDeparture(client)
      client.authenticated = false
      client.isPrimaryToken = false
      client.pairingCredential = null
      client.authToken = undefined
      if (client._keyExchangeTimeout) clearTimeout(client._keyExchangeTimeout)
      this._clientManager.removeClient(ws)
      try { ws.close(1001, 'server shutting down') } catch { /* already closing */ }
      return
    }
    // Tell the client WHY through the normal (possibly encrypted) channel first:
    // that frame is what lets it forget the credential. The close code that
    // follows only stops the connection.
    const known = reason === 'revoked' || reason === 'expired' || reason === 'evicted'
    if (ws.readyState === 1) {
      this._send(ws, { type: 'credential_invalidated', reason: known ? reason : 'invalid' })
    }
    if (client._keyExchangeTimeout) clearTimeout(client._keyExchangeTimeout)
    this._clearPrincipalExpiry(client)
    if (client.authenticated) this._handleClientDeparture(client)
    client.authenticated = false
    client.isPrimaryToken = false
    client.pairingCredential = null
    client.authToken = undefined
    if (client.principal != null) client.postAuthQueue = null
    this._clientManager.removeClient(ws)
    log.info(`Client ${client.id} ended: credential ${reason}`)
    try { ws.close(WS_CLOSE_CREDENTIAL_INVALID, `credential ${reason}`) } catch { /* already closing */ }
  }

  /**
   * #5555.6 — one keepalive sweep over all authenticated clients.
   *
   * Liveness contract: `client.isAlive` is set true by ANY inbound frame
   * (ws.on('message')) and by the protocol-level `pong` handler, so a client
   * running its 15s heartbeat ping always reads alive at the 15s sweep. Each
   * sweep clears the flag on live clients and pings them (to hold Cloudflare /
   * mobile-OS idle timeouts open for peers that don't initiate). A client that
   * goes truly silent fails the `!isAlive` check on the sweep AFTER the one that
   * cleared its flag — detection in 15–30s, ~2× the client cadence (was up to
   * ~60s with the old 30s sweep).
   *
   * Eviction goes through the sanctioned departure path so the
   * sessionId→clients reverse index (WsClientManager) and any primary-client
   * claim (#5589) are released atomically — the index lint rejects raw
   * mutations. `_handleClientDeparture` runs first (it reads client state),
   * then `removeClient` updates the index, then we terminate the socket.
   */
  _keepaliveSweep() {
    // #9116: cut any principal connection whose credential stopped being valid, however
    // quiet it is (the outbound gate already withholds frames from it).
    if (this._principalStore || [...this.clients.values()].some((c) => c.principal != null)) this._recheckPrincipals()
    for (const [ws, client] of this.clients) {
      if (!client.authenticated) continue
      if (ws.readyState !== 1) continue
      if (!client.isAlive) {
        log.info(`Client ${client.id} unresponsive, terminating`)
        this._handleClientDeparture(client)
        this._clientManager.removeClient(ws)
        try { ws.terminate() } catch {}
        continue
      }
      // A connected, responsive device is in use: slide its pairing token's
      // expiry so the connection does not outlive its token by simply idling.
      // A token that cannot be refreshed (expired, removed, or no pairing
      // store) ends the connection instead of leaving it authenticated.
      if (client.pairingCredential != null) {
        if (!this._pairingManager?.touchSessionToken(client.pairingCredential)) {
          this._endCredentialConnection(ws, client, 'invalid')
          continue
        }
      }
      client.isAlive = false
      try { ws.ping() } catch {}
    }
  }

  /** Handle cleanup when an authenticated client disconnects or is terminated */
  _handleClientDeparture(departingClient) {
    this._clearPrincipalExpiry(departingClient)
    // #9118: a departing principal (disconnect, revoke, expiry) keeps no journal subscription.
    this._principalSubscriptions?.removeClient(departingClient)
    void this._devPreview.closeClient(departingClient.id)
    // #5563: vacate primary for every session this client owned. Promotion
    // policy is NOBODY-UNTIL-CLAIM — we clear the slot (broadcast null) rather
    // than auto-promote an observer, so a backgrounded viewer is never silently
    // handed the session; the next claim_primary (or first input) takes over.
    // This matches the pre-#5563 disconnect behaviour exactly.
    for (const sessionId of this._clientManager.clearPrimaryForClient(departingClient.id)) {
      this._announcePrimary(sessionId, null)
    }

    // #5837: this client's terminal subscriptions are gone. Clear them first (the
    // client is still in `this.clients` until removeClient runs after departure),
    // then re-sync each watched session's mirror so the coalescer stops when this
    // was the last viewer.
    if (departingClient.terminalSessionIds && departingClient.terminalSessionIds.size > 0) {
      const watched = [...departingClient.terminalSessionIds]
      departingClient.terminalSessionIds.clear()
      for (const sessionId of watched) this._syncTerminalMirror(sessionId)
    }

    // Release this client's ownership of any push tokens it registered.
    // Uses ref-counted release so a token registered by multiple
    // concurrent connections (multi-device or reconnect-race) isn't
    // stripped from the registry until the last owner goes away.
    //
    // Prevents the long-lived-token-hijack pattern documented in the
    // 2026-04-11 audit (blocker 6): an attacker who authenticates,
    // registers their own ExponentPushToken, and disconnects would
    // otherwise keep receiving future permission prompts indefinitely.
    // Tokens are preserved across disconnect only if the client re-
    // registers them on reconnect, or if another active client still
    // owns them. A registration made with a durable credential is not on
    // this list: its credential owns it (#9530, see push-token-owner.js).
    if (departingClient._ownedPushTokens && this.pushManager) {
      for (const token of departingClient._ownedPushTokens) {
        this.pushManager.releaseTokenOwner(token, departingClient.id)
      }
      departingClient._ownedPushTokens.clear()
    }

    // #5704: drop this client's permission-induced subscription bookkeeping so
    // a disconnected client never leaks a per-client Map entry (and can never be
    // double-decremented by a later _unregisterPermissionRoute — the entry is
    // gone). The reverse-index membership is purged separately by removeClient.
    this._permissionSubs.delete(departingClient.id)

    // Broadcast client_left to remaining authenticated clients
    this._broadcastClientLeft(departingClient)
  }

  /**
   * Input adoption path (#5563). Called only for input that already PASSED the
   * input_conflict gate — i.e. the session was idle, or the sender is already
   * primary. Accepted input adopts primary (`force: true`): the server cannot
   * distinguish "same user, second device" from "shared-session observer"
   * without identity, and blocking adoption here strands a solo user's second
   * device behind input_conflict for the rest of the run it just started. The
   * mid-run steal is still prevented by the conflict gate itself; true
   * observe-only enforcement is client-role work (#5281) built on the explicit
   * `claim_primary` path below, which IS sticky (rejects without `force`).
   * Broadcasts `primary_changed` (legacy) + `session_role` (new) only on an
   * actual change.
   */
  _updatePrimary(sessionId, clientId) {
    if (!sessionId) return
    const res = this._clientManager.claimPrimary(sessionId, clientId, { force: true })
    if (res.changed) this._announcePrimary(sessionId, clientId)
  }

  /**
   * Explicit claim / hand-off path (#5563). Returns the claim result so the
   * handler can tell the requester whether it succeeded or was rejected
   * (observe-only: another client already owns the session and no hand-off was
   * authorised). `force` overrides an existing owner for an operator-driven
   * hand-off. Broadcasts on an actual change.
   * @returns {{ changed: boolean, rejected?: boolean, primaryClientId: string|undefined }}
   */
  _claimPrimary(sessionId, clientId, opts = {}) {
    if (!sessionId) return { changed: false, primaryClientId: undefined }
    const res = this._clientManager.claimPrimary(sessionId, clientId, opts)
    if (res.changed) this._announcePrimary(sessionId, clientId)
    return res
  }

  /** Clear the primary slot for a session and announce the vacancy (#5563). */
  _clearPrimary(sessionId) {
    if (!sessionId) return
    const prev = this._clientManager.clearPrimary(sessionId)
    if (prev !== undefined) this._announcePrimary(sessionId, null)
  }

  /**
   * #5837: recompute whether ANY connected client is subscribed to a session's
   * live terminal mirror, and toggle the session's coalescer accordingly. Called
   * after every terminal-subscription change (subscribe / unsubscribe / client
   * departure) so the mirror runs only while at least one viewer is watching.
   * Only claude-tui sessions expose setTerminalMirrorActive; others have no PTY.
   */
  _syncTerminalMirror(sessionId) {
    if (!sessionId) return
    const entry = this.sessionManager.getSession?.(sessionId)
    if (typeof entry?.session?.setTerminalMirrorActive !== 'function') return
    let active = false
    for (const client of this.clients.values()) {
      // Count a client only if it would actually RECEIVE terminal_output — the
      // SAME predicate ws-forwarding's terminalSubscriberFilter delivers on, so
      // the coalescer gate and the delivery audience can never diverge (#5844
      // review). Shared via terminalMirrorRecipient (audit P1-2).
      if (terminalMirrorRecipient(client, sessionId)) {
        active = true
        break
      }
    }
    entry.session.setTerminalMirrorActive(active)
  }

  /**
   * Announce the current primary for a session to every subscriber (#5563).
   * Emits BOTH the legacy `primary_changed` envelope (so existing clients keep
   * working unchanged) AND the new `session_role` envelope that names the
   * primary and lets a client compute its own role (primary iff
   * primaryClientId === its own clientId, else observer; null === unclaimed).
   * @param {string} sessionId
   * @param {string|null} clientId - the new primary, or null when vacated
   */
  _announcePrimary(sessionId, clientId) {
    this._broadcastToSession(sessionId, {
      type: 'primary_changed',
      sessionId,
      clientId,
    })
    this._broadcastToSession(sessionId, {
      type: 'session_role',
      sessionId,
      primaryClientId: clientId,
    })
  }

  /**
   * Broadcast a server-side error to all authenticated clients.
   * @param {'tunnel'|'session'|'permission'|'general'} category
   * @param {string} message - Human-readable error description
   * @param {boolean} recoverable - true for warnings, false for fatal errors
   * @param {string|null} [sessionId] - Optional session ID for scoped errors
   */
  broadcastError(category, message, recoverable = true, sessionId = null) {
    this._broadcaster.broadcastError(category, message, recoverable, sessionId)
  }

  /**
   * Broadcast a server status update to all authenticated clients.
   * Used for non-error status updates like recovery notifications.
   * @param {string} message - Human-readable status message
   */
  broadcastStatus(message) {
    this._broadcaster.broadcastStatus(message)
  }

  /**
   * Broadcast a shutdown notification to all authenticated clients.
   * Sent before the server goes down so the app can show reason + ETA.
   *
   * Note: This is a global broadcast (not per-session), so server_shutdown
   * is intentionally not listed in TRANSIENT_EVENTS in session-manager.js.
   *
   * @param {'restart'|'shutdown'|'crash'} reason - Why the server is going down
   * @param {number} restartEtaMs - Estimated ms until server is back (0 = not coming back)
   */
  broadcastShutdown(reason, restartEtaMs) {
    this._broadcaster.broadcastShutdown(reason, restartEtaMs)
  }

  /** Set the draining state. When draining, new input is rejected. */
  setDraining(draining) {
    this._draining = !!draining
  }

  /** Count of authenticated, connected clients */
  get authenticatedClientCount() {
    return this._clientManager.authenticatedCount
  }

  /** Check if any authenticated client is actively viewing the given session */
  hasActiveViewersForSession(sessionId) {
    return this._clientManager.hasActiveViewers(sessionId)
  }

  /**
   * The session lookups `frameForPrincipal` / `principalMaySee` need. The lease
   * lookup is read from `this._principalLeases` once the lease store exists (S8).
   */
  _principalPolicyOpts() {
    return principalPolicyOptsFromCtx({
      sessions: { sessionManager: this.sessionManager },
      services: { principalLeases: this._principalLeases },
    })
  }

  /** Send JSON to a single client (delegates to extracted ws-client-sender) */
  _send(ws, message) {
    const client = this.clients.get(ws)
    // An agent principal is handled BEFORE the bound-other-session drop: it
    // carries a sentinel binding, so that drop would discard every frame a
    // principal may legitimately receive. Deny by default, session frames only
    // when the grant covers the session (principal-policy.js).
    if (client && isPrincipalClient(client)) {
      const frame = frameForPrincipal(client, message, this._principalPolicyOpts())
      if (frame === null) return true
      return this._clientSend(ws, client, frame)
    }
    // The one outgoing choke point: a session-scoped connection is sent no
    // host-wide frame and has host-wide fields removed from the rest.
    if (client && isBoundClient(client)) {
      // A frame tagged with another session is not for this connection, on a
      // direct send as on a broadcast.
      if (message?.[CONVERSATION_FRAME] !== true && typeof message?.sessionId === 'string' && isBoundToOtherSession(client, message.sessionId)) return true
      const frame = frameForBoundClient(message)
      if (frame === null) return true
      message = frame
    }
    // #5721: propagate the delivery boolean so callers gating crypto state on a
    // frame reaching the wire (the eager handshake's auth_ok) can observe a
    // swallowed send failure. Other callers ignore the return, unchanged.
    return this._clientSend(ws, client, message)
  }

  /**
   * How many hook-routed permission requests are parked on the daemon right now
   * (POST /permission held open for a human). Read-only; the idle-only
   * auto-deploy probe (GET /api/daemon/idle, #8324) reads it so http-routes
   * never reaches into the private map.
   * @returns {number}
   */
  getHookPendingPermissionCount() {
    return this._pendingPermissions.size
  }

  /**
   * Clear all pending permission requests across both subsystems.
   *
   * Covers:
   *   - Legacy HTTP hook permissions held in this._pendingPermissions (via ws-permissions.js)
   *   - SDK in-process permissions held by each session's PermissionManager
   *
   * Called by close() automatically. Exposed as a public method so callers can
   * drain permissions independently (e.g. before a controlled restart).
   */
  clearAllPendingPermissions() {
    // Legacy HTTP hook permissions: auto-deny and clear
    this._permissions.destroy()

    // SDK in-process permissions: auto-deny via each session's PermissionManager
    if (this.sessionManager?._sessions instanceof Map) {
      for (const [, entry] of this.sessionManager._sessions) {
        try {
          entry.session?._permissions?.clearAll()
        } catch {}
      }
    }
  }

  /** Graceful shutdown */
  settleDevPreviews() {
    return this._devPreview.closeAll()
  }

  close() {
    // #9118: flush the journal and mark it cleanly closed, so a restart continues its
    // seq contiguously. A failure here only leaves it marked unclean (a restart then
    // treats it as a crash, which is always safe).
    this._principalStore?.close()
    this._principalRateLimiter.clear()
    this._principalConnectionLimiter.clear()
    this._principalAuthFailures.clear()
    this._principalStore?.off('change', this._principalCoverageChanged)
    this._principalStore?.brakes?.killSwitch?.off('change', this._principalCoverageChanged)
    if (this._principalCoverageTimer !== null) this._principalTimers.clearTimeout(this._principalCoverageTimer)
    this._principalCoverageTimer = null
    try { this._principalJournal?.close() } catch (err) { log.warn(`principal journal close failed: ${err?.message || err}`) }
    // Write any collapsed refusal counts still waiting for their window to end.
    try { this._principalAuditor.close() } catch (err) { log.warn(`principal audit flush failed: ${err?.message || err}`) }
    if (this._daemonUpdate && this._daemonUpdateChangeHandler && typeof this._daemonUpdate.off === 'function') {
      this._daemonUpdate.off('change', this._daemonUpdateChangeHandler)
      this._daemonUpdateChangeHandler = null
    }
    try { this._daemonUpdate?.close?.() } catch { /* best effort */ }
    // Remove PairingManager listeners to prevent post-shutdown broadcasts
    if (this._pairingManager && this._pairingRefreshedHandler) {
      this._pairingManager.off('pairing_refreshed', this._pairingRefreshedHandler)
      this._pairingRefreshedHandler = null
    }
    if (this._pairingManager && this._pendingRequestExpiredHandler) {
      this._pairingManager.off('pending_request_expired', this._pendingRequestExpiredHandler)
      this._pendingRequestExpiredHandler = null
    }
    if (this._pairingManager && this._sessionTokenRemovedHandler) {
      this._pairingManager.off('session_token_removed', this._sessionTokenRemovedHandler)
      this._sessionTokenRemovedHandler = null
    }
    // #9530: the pre-send credential check calls back into this server.
    this.pushManager?.setDurableOwnerCheck?.(null)
    this._pairRequesters.clear()

    // Remove TokenManager listener to prevent post-shutdown broadcasts
    if (this._tokenManager && this._tokenRotatedHandler) {
      this._tokenManager.off('token_rotated', this._tokenRotatedHandler)
      this._tokenRotatedHandler = null
    }

    // Remove SessionManager listeners to prevent the closed WsServer from
    // being kept alive by a long-lived SessionManager. Without this, a server
    // recreated against the same SessionManager would receive duplicated
    // events on every old + new instance (#3060).
    if (this.sessionManager && typeof this.sessionManager.off === 'function') {
      if (this._sessionCreatedHandler) {
        this.sessionManager.off('session_created', this._sessionCreatedHandler)
        this._sessionCreatedHandler = null
      }
      if (this._sessionDestroyedHandler) {
        this.sessionManager.off('session_destroyed', this._sessionDestroyedHandler)
        if (this._sessionRemovedHandler) this.sessionManager.off('session_removed', this._sessionRemovedHandler)
        this._sessionRemovedHandler = null
        this._sessionDestroyedHandler = null
      }
      if (this._sessionEventAuditHandler) {
        this.sessionManager.off('session_event', this._sessionEventAuditHandler)
        this._sessionEventAuditHandler = null
      }
    }

    // #7552: same reason as the SessionManager listeners above — the
    // EnvironmentManager outlives a WsServer instance, so a closed server must
    // not stay subscribed (and must not broadcast on a torn-down socket set).
    if (this.environmentManager && typeof this.environmentManager.off === 'function' &&
        this._environmentSessionsChangedHandler) {
      this.environmentManager.off('environment_sessions_changed', this._environmentSessionsChangedHandler)
      this._environmentSessionsChangedHandler = null
    }
    // #7601: symmetric detach of the stop/restart fast-path subscriptions.
    if (this.environmentManager && typeof this.environmentManager.off === 'function') {
      if (this._environmentStoppedHandler) {
        this.environmentManager.off('environment_stopped', this._environmentStoppedHandler)
        this._environmentStoppedHandler = null
      }
      if (this._environmentRestartedHandler) {
        this.environmentManager.off('environment_restarted', this._environmentRestartedHandler)
        this._environmentRestartedHandler = null
      }
    }

    if (this._pingInterval) {
      clearInterval(this._pingInterval)
      this._pingInterval = null
    }
    if (this._authCleanupInterval) {
      clearInterval(this._authCleanupInterval)
      this._authCleanupInterval = null
    }

    // Auto-deny all pending permission requests (both subsystems)
    this.clearAllPendingPermissions()
    this._questionSessionMap.clear()
    // #5563: primary-ownership lives on the client manager now; clear it via
    // its public API rather than reaching into the private `_primaryClients`.
    this._clientManager.clearAllPrimary()
    this._normalizer.destroy()

    // Socket teardown remains immediate; callers can await confirmed preview
    // child settlement before exiting the daemon.
    const previewSettlement = this._devPreview.closeAll()

    // Clean up web task manager
    this._webTaskManager.destroy()

    // Remove this instance's log listener to prevent post-shutdown broadcasts and GC leak
    if (this._logListener) {
      removeLogListener(this._logListener)
      this._logListener = null
    }

    for (const [ws] of this.clients) {
      ws.close()
    }
    if (this.wss) this.wss.close()
    if (this.httpServer) this.httpServer.close()
    // #6277 — tear down the host-local approval listener + its port file.
    if (this._approvalServer) {
      try { this._approvalServer.close() } catch { /* already closing */ }
      this._approvalServer = null
      removeShellApprovalInfo()
    }
    return previewSettlement
  }
}
