/**
 * agent-control: a provider-neutral client for chroxy's existing authenticated
 * WebSocket protocol, built for an EXTERNAL AGENT HARNESS (Codex, Claude,
 * Gemini, …) driving an ordinary chroxy session — not a new control plane.
 *
 * This is deliberately a THIN client over the protocol chroxy already ships:
 *   - Auth + E2E encryption: `packages/server/src/ws-auth.js` +
 *     `@chroxy/store-core/crypto` (see docs/security/encryption-threat-model.md).
 *   - Token authority: `packages/server/src/ws-server.js` /
 *     docs/security/bearer-token-authority.md — this client never widens what
 *     the presented token is allowed to do; the SERVER enforces authority.
 *   - Correlated input admission: `packages/server/src/handlers/input-handlers.js`
 *     (#7822's `input_ack` contract) — this client negotiates
 *     `input_context_v1` and reports the ack exactly as the server sent it.
 *   - Permission relay: `handlePermissionResponse`
 *     (`packages/server/src/handlers/settings-handlers.js`) — `respondPermission`
 *     sends only `allow`/`deny` (never `allowAlways`, which persists a durable
 *     project rule — out of scope for an external planner relay) for a
 *     permission this client has itself observed as pending and owns, and
 *     never `allow` for one the daemon marked (or failed to mark, #7968)
 *     `floored: true`/absent — see `respondPermission`'s doc comment.
 *
 * Ownership (`_ownedSessions`, `_ownershipRejection`) gates every mutation
 * that targets an EXISTING session — `sendInput`, `interrupt`, and
 * `respondPermission` — the same way for all three: only a session created
 * by THIS process via `createSession` may be mutated. Observing any session
 * this connection is subscribed to (`getEvents`) is unrestricted; only
 * mutating one this process did not create is refused.
 *
 * It does NOT introduce a second scheduler, task database, token class, or
 * mailbox store. Durable task/handoff identity across daemon restarts is
 * #7823's job, not this client's; a universal mailbox is #7437's; in-daemon
 * orchestration is epic #6691's. See docs/guides/agent-control.md for how
 * this connects to (without duplicating) each of those.
 *
 * Design contract this file holds itself to:
 *   - Never log, throw, or return the bearer token in any error message,
 *     event, or generated text.
 *   - Never silently retry a MUTATION (`createSession` / `sendInput` /
 *     `interrupt` / `respondPermission`) after a timeout or disconnect — an
 *     uncertain outcome is returned/reported as uncertain, not retried and
 *     not reported as success.
 *   - Never infer task completion from a socket closing, `agent_idle`, or the
 *     presence of a `result` message — those are exposed as events for the
 *     caller to interpret, never collapsed into a synthetic "done".
 *   - Bound every wait (connect, request/response, event long-poll) so a
 *     hung daemon cannot hang the caller forever.
 *   - Never let this process crash on a transport error — an internal
 *     default listener backstops every EventEmitter-special 'error' emission.
 */
import { isServerAssignedMessageId } from '../server-assigned-message-id.js'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import {
  createKeyPair,
  deriveSharedKey,
  deriveConnectionKey,
  generateConnectionSalt,
  encrypt,
  decrypt,
  verifyExchangeKeySignature,
  DIRECTION_SERVER,
  DIRECTION_CLIENT,
} from '@chroxy/store-core/crypto'
import { getAdapterBuildInfo, describeAdapter } from './build-info.js'
import { SessionEventLog, StreamAccumulator, classifyBroadcast, DEFAULT_RETENTION, MAX_WAIT_MS } from './events.js'
import { redactValue, SENSITIVE_KEY_NAMES } from '../redaction.js'
// #7973 / #7975 (S3) — the SAME exclusion/allow sets the daemon defines,
// imported (never hand-rolled as a second list) so `respondPermission` cannot
// drift from permission-manager.js's own idea of "never auto-allow"/"carries
// an arbitrary command"/"the floor can actually see this tool's paths". Each
// is re-exported below so a test can assert import IDENTITY (not just equal
// values) between what this client uses and the canonical export — see
// permission-manager.js's doc comments for the full rationale, including the
// #7975 fix to autoAllowPending's parallel use of NOT_DELEGABLE_TOOLS.
import { NOT_DELEGABLE_TOOLS, COMMAND_TOOLS, FLOOR_ALLOWLISTED_TOOLS } from '../permission-manager.js'

export { NOT_DELEGABLE_TOOLS, COMMAND_TOOLS, FLOOR_ALLOWLISTED_TOOLS }

export const PROTOCOL_CAPABILITY_INPUT_CONTEXT = 'input_context_v1'
// #9924 R7: this client fills its event log from the `subscribe_sessions` replay
// and never opens a session with `switch_session`, so it asks the daemon for that
// replay in full instead of a bounded background tail (ws-history.js
// CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY, pinned equal by replay-producers.test.js).
export const PROTOCOL_CAPABILITY_FULL_SUBSCRIBE_REPLAY = 'history_subscribe_full_replay_v1'
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const DEFAULT_INTERRUPT_GRACE_MS = 2_000
const ALLOWED_PERMISSION_DECISIONS = new Set(['allow', 'deny'])
// A caller-supplied `clientMessageId` (for a deliberate dedup retry) must
// match the CANONICAL wire rule the daemon itself enforces — see
// `InputContextEnvelopeSchema`'s superRefine in
// `packages/protocol/src/schemas/client.ts` (`/^[A-Za-z0-9_-]{1,128}$/`,
// reserved: 'thinking'/'pending'/'queued') and the same 128-char cap in
// `handlers/input-handlers.js`. Anything looser here would let this client
// accept an id the daemon then rejects or reinterprets, breaking ack
// correlation. A few extra reserved values are added defensively — being
// stricter than the wire schema is safe, being looser is not.
export const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
export const RESERVED_CLIENT_MESSAGE_IDS = new Set(['thinking', 'pending', 'queued', 'null', 'undefined', '__proto__', 'constructor', 'prototype'])

// Reply types that may settle an operation in the shared serial queue.
// Match the active operation's type first, then apply its request-ID filter
// when the operation has one.
const SERIAL_REPLY_TYPES = {
  list_sessions: ['session_list'],
  create_session: ['session_switched', 'session_error'],
  subscribe_sessions: ['subscriptions_updated'],
}

// Broadcast types worth preserving even when they arrive DURING the
// handshake/startup fence (before this connection is "ready") — see
// `_dispatch`'s pre-ready buffer. Deliberately narrow: a `permission_request`
// for an already-pending permission is real state this client must not lose,
// not "login replay noise" to discard along with everything else the fence
// exists to drain. Its two terminal counterparts are buffered too, so a
// request that is resolved/expired inside the same pre-ready window is
// replayed in order and does not flush as still-pending.
//
// Buffered frames are NOT trusted on arrival: each carries whether it
// arrived under the connection key, and the flush discards the unencrypted
// ones when the daemon turned out to require encryption (see `connect()`).
const PRE_READY_BUFFERED_TYPES = new Set(['permission_request', 'permission_resolved', 'permission_expired'])
const MAX_PRE_READY_BUFFER = 100

/**
 * #9121 (S6 of #9112): the ONLY frame types a principal-mode client may put on the
 * wire — the transport handshake plus the observe-tier `principal_*` reads. The
 * daemon's dispatch allowlist (`principal-policy.js`) is the authority; this is the
 * client's own second line, so a bug in this process (or a tool added later) cannot
 * even ask for a host or mutation type with a principal credential. A test checks it
 * against the daemon's observe-tier roster in both directions.
 */
export const PRINCIPAL_CLIENT_OUTBOUND_TYPES = Object.freeze([
  'auth',
  'key_exchange',
  'ping',
  'principal_subscribe',
  'principal_unsubscribe',
  'principal_events_read',
  'principal_pending_permissions',
  'principal_sessions_snapshot',
])
// Membership is checked against a module-private Set built once from the frozen
// array: the export cannot be widened at runtime (a frozen Set's `.add()` still works),
// and nothing outside this module can reach the Set.
const PRINCIPAL_OUTBOUND = new Set(PRINCIPAL_CLIENT_OUTBOUND_TYPES)

/** A principal-mode client refused to send a type outside its outbound allowlist. */
export class PrincipalScopeError extends Error {
  constructor(type) {
    super(`agent-control is in principal (read-only observer) mode: refusing to send '${typeof type === 'string' ? type.slice(0, 64) : typeof type}'`)
    this.name = 'PrincipalScopeError'
    this.code = 'PRINCIPAL_SCOPE'
  }
}

/** The daemon answered a correlated request with a refusal (`session_error` echoing its requestId). */
export class RequestRefusedError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RequestRefusedError'
    this.code = code
  }
}

/** A mutation was requested while the client is in read-only mode. */
export class ReadOnlyModeError extends Error {
  constructor(operation) {
    super(`agent-control client is read-only: '${operation}' is not permitted`)
    this.name = 'ReadOnlyModeError'
    this.code = 'READ_ONLY_MODE'
    this.operation = operation
  }
}

/** The daemon rejected authentication, key exchange, or identity pinning. */
export class ConnectionRefusedError extends Error {
  constructor(reason, message) {
    super(message || reason)
    this.name = 'ConnectionRefusedError'
    this.code = reason
  }
}

/** A bounded wait (connect / request / handshake) elapsed with no reply. */
export class TimeoutError extends Error {
  constructor(what, ms, { connectBudgetMs } = {}) {
    super(ms <= 0 && connectBudgetMs !== undefined
      ? `connect budget (connectTimeoutMs=${connectBudgetMs}ms) was used up before the wait began for: ${what}`
      : `timed out after ${ms}ms waiting for: ${what}`)
    this.name = 'TimeoutError'
    this.code = 'TIMEOUT'
  }
}

/** Sent while not connected/ready, or the socket dropped mid-request. */
export class NotConnectedError extends Error {
  constructor(detail) {
    super(detail || 'agent-control client is not connected')
    this.name = 'NotConnectedError'
    this.code = 'NOT_CONNECTED'
  }
}

function noopLogger() {}

function stderrLogger(...args) {
  // MCP stdio requires stdout to carry ONLY JSON-RPC frames — every log line
  // from this client (and anything it wraps) must go to stderr, never stdout.
  console.error('[agent-control]', ...args)
}

/**
 * Replace every exact occurrence of `token` in `text` with a placeholder.
 * This is deliberately EXACT-match, not a heuristic "looks like a secret"
 * pattern — the one value this client actually knows is a secret is its own
 * bearer token, and an exact match can never false-negative on it the way a
 * shape-based heuristic could. Defense in depth: normal operation never
 * embeds the token in a server-supplied string, but a compromised/buggy
 * daemon echoing it back (e.g. in an `auth_fail` reason) must not leak it
 * back out through this client's errors/logs/tool results.
 */
export function redactToken(text, token) {
  if (typeof text !== 'string' || typeof token !== 'string' || !token) return text
  return text.split(token).join('[REDACTED_TOKEN]')
}

export function redactPublicText(text, token) {
  return redactValue(redactToken(String(text), token))
}

// A transport error code is an identifier such as ECONNREFUSED, ENOTFOUND or
// ERR_INVALID_URL. Anything else (a number, an empty string, a code with
// punctuation or lowercase text that could carry a hostname) is not trusted
// to be free of connection metadata.
const SOCKET_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

// ws rejects a handshake answered with a non-101 HTTP response with exactly
// `Unexpected server response: <status>` and no `code`. The status says what
// answered (a tunnel's 502, a proxy's 401, a wrong path's 404) and names no
// host, so it is the one codeless message that is rebuilt rather than dropped.
const UNEXPECTED_RESPONSE_RE = /^Unexpected server response: (\d{3})$/

// A plain error class name (SyntaxError, TypeError); anything else is not echoed.
const ERROR_NAME_RE = /^[A-Z][A-Za-z0-9]{1,40}$/

// The only texts ws's constructor throws that name nothing about the target
// (ws 8.x, lib/websocket.js initAsClient). Its fourth, `Invalid URL: <address>`,
// carries the address and is never echoed. Matched by EXACT equality only: no
// prefix or substring, so a near miss or a message with anything appended
// falls back to the fixed text.
const WS_CONSTRUCTOR_FIXED_MESSAGES = Object.freeze(new Set([
  'The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"',
  "The URL's pathname is empty",
  'The URL contains a fragment identifier',
]))

/**
 * The ONE function that turns a socket/WebSocket error into text that may
 * leave this process (stderr, an emitted error, an MCP tool result).
 *
 * Node's dial errors carry the destination in their message
 * (`connect ECONNREFUSED 127.0.0.1:9`, `getaddrinfo ENOTFOUND host`), so the
 * message is never forwarded. Only the error CODE survives, plus a phase claim
 * made ONLY when the client knows it: `connecting` (state `connecting`) says
 * "while connecting to the daemon", `open` (state `ready`) says "after the
 * connection was open", and `unknown` (any other state: `idle`, `error`,
 * `closed`, e.g. a late error from a socket the client itself is closing) says
 * nothing about timing. `rejected` is a synchronous throw from the WebSocket
 * constructor: always a refused URL or option, never a network failure, so its
 * text is fixed (plus the error's `name` when it is a plain identifier) and the
 * code is never used. The message is echoed only when it is an EXACT match for
 * one of the three fixed texts ws throws that name nothing about the target
 * (`WS_CONSTRUCTOR_FIXED_MESSAGES`), so the user can see what to fix; ws's
 * `Invalid URL: <address>` and anything else is never echoed. The other
 * message-derived exception is ws's
 * `Unexpected server response: NNN`: the three-digit HTTP status is re-emitted
 * in fixed text built from the captured digits. Any other error without a
 * usable code gets a fixed generic text.
 *
 * @param {unknown} err
 * @param {'connecting'|'open'|'unknown'|'rejected'} phase
 * @returns {{ code: string|null, text: string }}
 */
export function describeSocketError(err, phase) {
  if (phase === 'rejected') {
    const name = typeof err?.name === 'string' && ERROR_NAME_RE.test(err.name) ? ` (${err.name})` : ''
    if (typeof err?.message === 'string' && WS_CONSTRUCTOR_FIXED_MESSAGES.has(err.message)) {
      return { code: null, text: `the daemon URL was rejected before connecting: ${err.message}` }
    }
    return { code: null, text: `the daemon URL was rejected before connecting${name}` }
  }
  const code = typeof err?.code === 'string' && SOCKET_ERROR_CODE_RE.test(err.code) ? err.code : null
  const when = phase === 'connecting' ? ' while connecting to the daemon' : phase === 'open' ? ' after the connection was open' : ''
  if (code) return { code, text: `socket error${when}: ${code}` }
  const status = typeof err?.message === 'string' ? UNEXPECTED_RESPONSE_RE.exec(err.message) : null
  if (status) return { code: null, text: `socket error${when}: unexpected HTTP response ${status[1]}` }
  return { code: null, text: `socket error${when} (no error code)` }
}

/**
 * @typedef {object} AgentControlClientOptions
 * @property {string} url - `ws://` or `wss://` daemon URL. Never inferred here.
 * @property {string} token - bearer token. Held in memory only; never logged.
 *   A failed dial reports the error code (or, for a refused handshake, the
 *   HTTP status) only, never the host or port (see `describeSocketError`).
 * @property {boolean} [readOnly] - when true, every mutating method throws
 *   synchronously before any network I/O.
 * @property {number} [connectTimeoutMs]
 * @property {number} [requestTimeoutMs]
 * @property {number} [eventRetention] - per-session ring buffer size.
 * @property {boolean} [includeThinking] - forward thinking-stream text into
 *   the event log (default false — see events.js doc comment).
 * @property {string} [identityPublicKey] - base64 Ed25519 daemon identity
 *   public key to PIN (see docs/security/encryption-threat-model.md §3.1).
 *   When set, a handshake that lacks a valid signature over the offered
 *   exchange key — or offers plaintext — is refused, never silently accepted.
 * @property {string} [deviceName]
 * @property {Map} [modelExpectations] - injection seam so a caller managing
 *   reconnects (multiple client instances over time) can carry model
 *   expectations across them; defaults to a fresh, connection-local Map.
 * @property {Set<string>} [ownedSessions] - same injection seam for the set
 *   of session ids this process created (the only sessions whose permission
 *   prompts `respondPermission` answers); defaults to a fresh Set.
 * @property {boolean} [allowCommandApprovals] - #7973: when true, `allow` is
 *   permitted for a command-style tool (`COMMAND_TOOLS` — Bash, PowerShell, Monitor, codex shell), still
 *   subject to the floored/ownership gates. Default false: `allow` for one of
 *   these is refused with `reason: 'command_approval_disabled'` — the
 *   protected-path floor cannot see through an arbitrary command string, so
 *   `floored: false` on a Bash prompt does not mean the command is safe.
 * @property {(...args: unknown[]) => void} [log] - defaults to a stderr logger.
 * @property {typeof WebSocket} [WebSocketImpl] - injection seam for tests.
 */

export class AgentControlClient extends EventEmitter {
  /** @param {AgentControlClientOptions} opts */
  constructor(opts = {}) {
    super()
    if (!opts.url) throw new Error('AgentControlClient requires opts.url')
    if (!opts.token) throw new Error('AgentControlClient requires opts.token')

    // EventEmitter throws if 'error' is emitted with zero listeners. This
    // client legitimately needs to report transport failures via 'error' for
    // callers that want them, but a caller that doesn't attach a listener
    // must never crash the host process for it — this permanent internal
    // listener is the backstop. It does NOT suppress the event from other
    // listeners; it only satisfies Node's "at least one" requirement.
    this.on('error', () => {})

    this._url = opts.url
    this._token = opts.token
    // #9121: a principal-mode client authenticates with a scoped principal token and
    // may send only PRINCIPAL_CLIENT_OUTBOUND_TYPES (checked in `_assertOutboundAllowed`).
    // It is read-only by construction: no principal tier reachable in v1 S6 has a
    // mutation this client implements.
    this.principal = opts.principal === true
    this.readOnly = opts.readOnly === true || this.principal
    this._connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this._requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this._pinnedIdentityKey = opts.identityPublicKey || null
    this._deviceName = opts.deviceName || 'chroxy-agent-control'
    const rawLog = opts.log || (opts.silent ? noopLogger : stderrLogger)
    // Every log line is redacted for the token before it reaches the raw
    // logger — see `redactToken`'s doc comment.
    this._log = (...args) => rawLog(...args.map((a) => redactPublicText(a, this._token)))
    this._WebSocket = opts.WebSocketImpl || WebSocket

    this._state = 'idle' // idle -> connecting -> ready -> closed
    this._ws = null
    this._encryptionState = null // { sharedKey, sendNonce, recvNonce }
    this._encryptionRequired = null
    this._daemonMeta = null
    // Build identity of THIS adapter (injectable only so a test can stand in
    // for a stamped bundle); compared against the daemon's on `adapterInfo`.
    this._buildInfo = opts.buildInfo || getAdapterBuildInfo()

    this._eventLog = new SessionEventLog({ retention: opts.eventRetention ?? DEFAULT_RETENTION })
    this._streamAccumulator = new StreamAccumulator()
    this._includeThinking = opts.includeThinking === true
    this._replayingSessions = new Set()
    this._subscribedSessionIds = new Set()

    // clientMessageId -> { resolve, timer, sessionId, lastKnown }
    this._pendingInputAcks = new Map()
    // requestId -> { sessionId, resolve, timer }
    this._pendingPermissionResponses = new Map()
    // requestId -> { sessionId, seenAt } — permissions THIS client has
    // observed as pending, from `permission_request` broadcasts. A
    // `respondPermission` call for any other requestId is refused before any
    // network I/O — "only answer a still-observed, session-owned pending
    // permission".
    this._observedPermissions = new Map()

    // one in-flight serialized op (list_sessions / create_session /
    // subscribe_sessions) at a time on this connection — see SERIAL_REPLY_TYPES.
    this._serialQueue = Promise.resolve()
    this._pendingSerialOp = null // { kind, resolve, reject, timer }
    // management requests in flight (`request()`): each entry settles one with an error
    this._pendingRequests = new Set()

    // sessionId -> { requestedModel: string|null, lastKnownStatus }. Accepts
    // an INJECTED Map so a caller managing reconnects across multiple
    // AgentControlClient instances (see mcp-server.js's ClientManager) can
    // pass the SAME Map through each reconnect — a model expectation
    // recorded by `createSession` on a connection that later drops must not
    // evaporate just because the transport reconnected within the same
    // process; it has nothing to do with the connection's own lifetime.
    this._modelExpectations = opts.modelExpectations instanceof Map ? opts.modelExpectations : new Map()

    // Session ids THIS process created via `createSession` — the only
    // sessions whose permission prompts `respondPermission` will answer.
    // Injectable for the same reason as `modelExpectations`: ownership is a
    // property of the planner process, not of one transport connection, so
    // ClientManager passes one Set through every reconnect.
    this._ownedSessions = opts.ownedSessions instanceof Set ? opts.ownedSessions : new Set()

    // #7973 — see the typedef above. Read once at construction; the CLI's
    // startup warning is the operator-facing signal that this is enabled, not
    // a per-call log line.
    this.allowCommandApprovals = opts.allowCommandApprovals === true

    // Handshake-phase waiters that must be aborted immediately (not left to
    // time out) if the socket closes/errors before the handshake completes.
    this._handshakeAbortListeners = new Set()
    // Bounded buffer of state-bearing broadcasts seen during the handshake —
    // see PRE_READY_BUFFERED_TYPES / `_dispatch`.
    this._preReadyBuffer = []
  }

  get state() {
    return this._state
  }

  /** Safe, bounded metadata about the daemon — never the raw auth_ok/connection.json. */
  get daemonInfo() {
    if (!this._daemonMeta) return null
    return { ...this._daemonMeta }
  }

  /**
   * This adapter's build identity and its staleness verdict against the daemon
   * it connected to. Bounded and secret-free (strings pass the same redaction
   * as `daemonInfo`). Null before the handshake completes.
   */
  get adapterInfo() {
    if (!this._daemonMeta) return null
    const safe = (v) => typeof v === 'string' ? redactPublicText(v, this._token).slice(0, 64) : null
    const described = describeAdapter(this._buildInfo, this._daemonMeta)
    return {
      serverVersion: safe(described.serverVersion),
      commit: safe(described.commit),
      source: described.source,
      staleness: described.staleness,
    }
  }

  // ---------------------------------------------------------------------
  // Connect / handshake
  // ---------------------------------------------------------------------

  async connect() {
    if (this._state !== 'idle') {
      throw new Error(`connect() called in state '${this._state}' — a client is single-use per connection`)
    }
    this._state = 'connecting'

    const overallDeadline = Date.now() + this._connectTimeoutMs
    const timeLeft = () => Math.max(0, overallDeadline - Date.now())

    let ws
    try {
      ws = new this._WebSocket(this._url)
    } catch (err) {
      // A constructor throw is a rejected URL or option, never a network
      // failure, and ws may put the address in its message (`Invalid URL:
      // <address>`). Nothing was constructed or registered, so only the state
      // needs to match a failed connect.
      this._state = 'error'
      throw this._publicSocketError(err, 'rejected')
    }
    this._ws = ws
    ws.on('message', (raw) => this._onRawMessage(raw))
    ws.on('close', (code, reason) => this._onSocketClosed(code, reason))
    ws.on('error', (err) => this._onSocketError(err))

    try {
      await this._waitForOpen(ws, timeLeft())

      const clientKp = createKeyPair()
      const salt = generateConnectionSalt()

      this._sendPlain({
        type: 'auth',
        token: this._token,
        deviceInfo: {
          deviceName: this._deviceName,
          deviceType: 'desktop',
          platform: process.platform,
        },
        capabilities: [PROTOCOL_CAPABILITY_INPUT_CONTEXT, PROTOCOL_CAPABILITY_FULL_SUBSCRIBE_REPLAY],
        // Eager key exchange (#5555) — fold our half of the handshake into
        // `auth` so an encrypting daemon can reply in the SAME auth_ok frame
        // instead of a second round trip. A daemon that doesn't support this
        // simply ignores the extra fields and we fall back to the discrete
        // `key_exchange` path below.
        eagerPublicKey: clientKp.publicKey,
        eagerSalt: salt,
      })

      // `onMatch` runs SYNCHRONOUSLY inside the message-received callback,
      // before this awaited promise's continuation gets a chance to run as a
      // microtask. This matters: the underlying `ws` library can emit
      // several 'message' events synchronously, back-to-back in the SAME
      // call stack, for frames that arrived coalesced in one TCP read (e.g.
      // auth_ok immediately followed by the post-auth encrypted flush). If
      // key derivation happened only AFTER `await`, a coalesced encrypted
      // frame could be processed before `_encryptionState` was set and get
      // silently dropped. Deriving inside `onMatch` closes that window.
      await this._waitForOneOf(['auth_ok', 'auth_fail'], timeLeft(), {
        onMatch: (msg) => {
          if (msg.type === 'auth_fail') {
            // `reason` is SERVER-supplied. Redact our own token from it
            // before it becomes an Error message a caller might log/print —
            // a buggy or compromised daemon echoing it back must not leak it
            // back out through this client.
            const reason = redactPublicText(msg.reason || 'unknown reason', this._token)
            throw new ConnectionRefusedError('AUTH_FAILED', `daemon rejected authentication: ${reason}`)
          }
          this._encryptionRequired = msg.encryption === 'required'
          this._daemonMeta = this._buildDaemonMeta(msg)

          if (this._pinnedIdentityKey && !this._encryptionRequired) {
            // Mirrors the server's own #5614 gate: a pinned client must never
            // be routed onto a plaintext connection, even if auth_ok claims
            // one is fine — that is exactly the downgrade #5614 closes
            // server-side.
            throw new ConnectionRefusedError('IDENTITY_PIN_REQUIRES_ENCRYPTION', 'a pinned daemon identity requires encryption; the daemon offered none — refusing (possible downgrade)')
          }

          if (this._encryptionRequired && typeof msg.serverPublicKey === 'string' && msg.serverPublicKey) {
            // Eager path completed in this same frame.
            this._verifyPinIfConfigured(msg.serverPublicKey, msg.serverKeySig)
            const raw = deriveSharedKey(msg.serverPublicKey, clientKp.secretKey)
            this._encryptionState = { sharedKey: deriveConnectionKey(raw, salt), sendNonce: 0, recvNonce: 0 }
            return { eager: true }
          }
          return { eager: false }
        },
      })

      if (this._encryptionRequired && !this._encryptionState) {
        // Discrete fallback — daemon didn't fold the eager fields into
        // auth_ok. Send the documented key_exchange message and wait for
        // key_exchange_ok, deriving the key synchronously in `onMatch` for
        // the same coalesced-frame reason as above.
        // Construct the waiter FIRST (its Promise executor registers the
        // '_handshake' listener synchronously) and only THEN send — sending
        // before awaiting is fine (no `await` happens in between, so the
        // event loop cannot deliver a reply before the listener exists
        // either way), but awaiting before sending would deadlock until the
        // timeout, since nothing would ever trigger the reply.
        const kePromise = this._waitForOneOf(['key_exchange_ok'], timeLeft(), {
          onMatch: (keOk) => {
            if (typeof keOk.publicKey !== 'string' || !keOk.publicKey) {
              throw new ConnectionRefusedError('MALFORMED_KEY_EXCHANGE', 'key_exchange_ok missing a valid publicKey')
            }
            this._verifyPinIfConfigured(keOk.publicKey, keOk.serverKeySig)
            const raw = deriveSharedKey(keOk.publicKey, clientKp.secretKey)
            this._encryptionState = { sharedKey: deriveConnectionKey(raw, salt), sendNonce: 0, recvNonce: 0 }
          },
        })
        this._sendPlain({ type: 'key_exchange', publicKey: clientKp.publicKey, salt })
        await kePromise
      } else if (this._pinnedIdentityKey && !this._encryptionRequired) {
        // Unreachable given the gate above, kept as defense-in-depth.
        throw new ConnectionRefusedError('IDENTITY_PIN_REQUIRES_ENCRYPTION', 'refusing unencrypted connection with a pinned identity configured')
      }

      // Startup fence (#7822-adjacent hardening): drain whatever the daemon
      // already queued to send right after auth (session replay, an initial
      // session_switched for a default session, etc.) before this client is
      // considered "ready" and before any correlated request can be issued.
      // A `ping`/`pong` round trip is ordered on the same connection, so by
      // the time `pong` arrives every message the daemon had already queued
      // ahead of it has been delivered. Messages seen during the fence are
      // NOT dispatched into the event log or serial-op correlation — they
      // predate any request this client will ever make.
      const pongPromise = this._waitForOneOf(['pong'], timeLeft())
      this._send({ type: 'ping' })
      await pongPromise

      this._state = 'ready'
      this._eventLog.reset()
      this._streamAccumulator.clear()
      // Flush anything the fence buffered (see PRE_READY_BUFFERED_TYPES)
      // through the SAME path a live message takes, now that `reset()` has
      // minted the fresh epoch they'll be recorded under.
      //
      // A daemon that requires encryption sends every application frame
      // under the connection key (eager: from the frame after auth_ok;
      // discrete: nothing until key_exchange_ok), so a PLAINTEXT application
      // frame buffered during the handshake did not come from the daemon we
      // authenticated — it is an on-path injection (the pre-auth_ok window,
      // or the discrete key-exchange window). Identity pinning authenticates
      // the exchange key, not frames that were never under it; recording
      // such a frame as an observed permission would let an injector plant a
      // request (with a description of its choosing) that this client would
      // then answer. Drop it instead.
      const buffered = this._preReadyBuffer
      this._preReadyBuffer = []
      for (const { msg, authenticated } of buffered) {
        if (this._encryptionRequired && !authenticated) {
          this._log(`dropping a plaintext '${msg.type}' frame received before the encrypted handshake completed — not authenticated by the daemon`)
          continue
        }
        this._trackPermissionObservation(msg)
        this._processReadyMessage(msg)
      }
      this.emit('ready', this.daemonInfo)
    } catch (err) {
      this._state = 'error'
      try { ws.close() } catch { /* already closing/closed */ }
      throw this._safeError(err)
    }
  }

  _verifyPinIfConfigured(offeredPublicKey, sig) {
    if (!this._pinnedIdentityKey) return
    if (typeof sig !== 'string' || !sig) {
      throw new ConnectionRefusedError('IDENTITY_UNSIGNED', 'server identity is pinned but the daemon offered no signature over its exchange key — refusing (possible downgrade or impersonation)')
    }
    const ok = verifyExchangeKeySignature(offeredPublicKey, sig, this._pinnedIdentityKey)
    if (!ok) {
      throw new ConnectionRefusedError('IDENTITY_MISMATCH', 'server identity signature does not match the pinned identity — refusing (server identity changed)')
    }
  }

  _buildDaemonMeta(authOk) {
    // Deliberately an ALLOWLIST, not a forward of the raw auth_ok frame —
    // auth_ok can carry a bootstrap burst (providers, slash commands,
    // agents, tunnelUrl) that is more than "safe version/capability
    // metadata" and is not this tool's business to redistribute. Same for
    // `capabilities`: only the specific boolean flags a planner might
    // legitimately want to know about (e.g. "does this daemon support
    // input_context_v1 at all") are copied, by name, as booleans.
    const rawCaps = authOk.capabilities && typeof authOk.capabilities === 'object' ? authOk.capabilities : {}
    const safeString = value => typeof value === 'string' ? redactPublicText(value, this._token).slice(0, 512) : null
    return {
      serverVersion: safeString(authOk.serverVersion),
      latestVersion: safeString(authOk.latestVersion),
      protocolVersion: typeof authOk.protocolVersion === 'number' && Number.isFinite(authOk.protocolVersion) ? authOk.protocolVersion : safeString(authOk.protocolVersion),
      serverCommit: safeString(authOk.serverCommit),
      serverMode: safeString(authOk.serverMode),
      encryption: safeString(authOk.encryption) ?? 'disabled',
      connectedClients: typeof authOk.connectedClients === 'number' && Number.isFinite(authOk.connectedClients) ? authOk.connectedClients : null,
      capabilities: {
        sessionRosterRequestIdV1: rawCaps.sessionRosterRequestIdV1 === true,
        inputContextV1: rawCaps.inputContextV1 === true,
        createRequestIdV1: rawCaps.createRequestIdV1 === true,
        sessionActionAckV1: rawCaps.sessionActionAckV1 === true,
      },
    }
  }

  async close() {
    if (this._state === 'closed') return
    this._state = 'closed'
    this._teardownConnectionState()
    this._abortHandshakeWaiters(new NotConnectedError('client closed'))
    this._rejectAllPending(new NotConnectedError('client closed'))
    if (this._ws) {
      try { this._ws.close() } catch { /* already closed */ }
    }
    this._ws = null
  }

  // ---------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------

  /**
   * Send one correlated management request and resolve with the first `replyType`
   * frame that echoes its `requestId` (#9116: `chroxy agent ...` asks the daemon, which
   * is the only writer of the principal store). Bounded by the request timeout; never
   * retried, so an uncertain outcome is reported as uncertain.
   * @param {string} type
   * @param {object} fields
   * @param {{ replyType: string, timeoutMs?: number, acceptError?: boolean, onSent?: () => void, requestId?: string, refusalTypes?: string[], signal?: AbortSignal }} opts
   * @returns {Promise<object>}
   */
  async request(type, fields, { replyType, timeoutMs = this._requestTimeoutMs, acceptError = false, onSent, requestId = randomUUID(), refusalTypes = [], signal }) {
    this._assertReady()
    return new Promise((resolve, reject) => {
      // Registered with the common pending-operation cleanup (`_rejectAllPending`), so
      // close(), a socket close and a connection failure all settle it with that error.
      const abort = (err) => done(reject, err)
      const onCancel = () => done(reject, Object.assign(new Error('Request cancelled.'), { code: 'CANCELLED' }))
      const done = (fn, v) => { clearTimeout(timer); signal?.removeEventListener('abort', onCancel); this.removeListener('message', onMsg); this._pendingRequests.delete(abort); fn(v) }
      const timer = setTimeout(() => done(reject, new TimeoutError(type, timeoutMs)), timeoutMs)
      this._pendingRequests.add(abort)
      const onMsg = (msg) => {
        if (msg?.requestId !== requestId) return
        if (msg.type === replyType || (acceptError && (msg.type === 'error' || msg.type === 'session_error'))) {
          done(resolve, msg)
        } else if (refusalTypes.includes(msg.type)) {
          const code = typeof msg.code === 'string' ? msg.code.slice(0, 64) : 'refused'
          done(reject, new RequestRefusedError(code, `daemon refused '${type}' (${code})`))
        }
      }
      this.on('message', onMsg)
      signal?.addEventListener('abort', onCancel, { once: true })
      if (signal?.aborted) { onCancel(); return }
      try { this._send({ ...fields, type, requestId }); onSent?.() } catch (err) { done(reject, err) }
    })
  }

  /**
   * Send one frame that has no reply (#9121: `principal_unsubscribe`). Goes through
   * `_send`, so the principal outbound allowlist applies exactly as for `request()`.
   * @param {string} type
   * @param {object} [fields]
   */
  notify(type, fields = {}) {
    this._assertReady()
    this._send({ ...fields, type })
  }

  /** Unsubscribe has no ack: a correlated read fences it, including limiter refusals. */
  async unsubscribePrincipal(sessionIds, timeoutMs) {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (this.state === 'ready') {
      const delay = Math.max(0, (this._principalRetryAt || 0) - Date.now())
      if (Date.now() + delay >= deadline) break
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (this.state !== 'ready') return
      try {
        this.notify('principal_unsubscribe', { sessionIds })
        await this.request('principal_sessions_snapshot', {}, {
          replyType: 'principal_sessions_snapshot_result', refusalTypes: ['session_error', 'error'],
          timeoutMs: Math.max(1, deadline - Date.now()),
        })
        return
      } catch (err) {
        if (err.code !== 'RATE_LIMITED') break
      }
    }
    // Closing the socket ends every subscription, even when the limiter prevents
    // confirming an unsubscribe inside the caller's remaining time budget.
    await this.close()
  }

  /**
   * Wait for the first ready-state message `predicate` accepts (#9121: the principal
   * observer's doorbell). Resolves with the message, or with `null` when `timeoutMs`
   * elapses; REJECTS with the teardown error when the connection closes, fails or is
   * closed locally (it is registered with the same `_pendingRequests` cleanup as
   * `request()`), so a waiter can never outlive its connection.
   * @param {(msg: object) => boolean} predicate
   * @param {number} timeoutMs
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {{ promise: Promise<object|null>, cancel: () => void }}
   */
  waitForMessage(predicate, timeoutMs, { signal } = {}) {
    this._assertReady()
    let cancel
    const promise = new Promise((resolve, reject) => {
      const abort = (err) => done(reject, err)
      const onCancel = () => done(reject, Object.assign(new Error('Request cancelled.'), { code: 'CANCELLED' }))
      const done = (fn, v) => { clearTimeout(timer); signal?.removeEventListener('abort', onCancel); this.removeListener('message', onMsg); this._pendingRequests.delete(abort); fn(v) }
      const timer = setTimeout(() => done(resolve, null), Math.max(0, timeoutMs))
      const onMsg = (msg) => {
        let hit = false
        try { hit = predicate(msg) === true } catch { hit = false }
        if (hit) done(resolve, msg)
      }
      cancel = () => done(resolve, null)
      this._pendingRequests.add(abort)
      this.on('message', onMsg)
      signal?.addEventListener('abort', onCancel, { once: true })
      if (signal?.aborted) onCancel()
    })
    return { promise, cancel }
  }

  async listSessions() {
    this._assertReady()
    const msg = await this._sessionRosterRequest('list_sessions', (fields) => {
      this._send({ type: 'list_sessions', ...fields })
    })
    const sessions = Array.isArray(msg.sessions) ? msg.sessions.map((s) => this._annotateModelStatus(s)) : []
    return { sessions }
  }

  async setPermissionMode(sessionId, mode) {
    this._assertMutationAllowed('setPermissionMode')
    if (!['approve', 'acceptEdits', 'plan'].includes(mode)) {
      throw new Error("setPermissionMode requires 'approve', 'acceptEdits', or 'plan'")
    }
    const result = await this._requestSessionAction('set_permission_mode', sessionId, { mode, requestAck: true })
    return result.status === 'applied' ? { ...result, mode } : result
  }

  async closeSession(sessionId) {
    this._assertMutationAllowed('closeSession')
    const result = await this._requestSessionAction('destroy_session', sessionId, { requireCleanWorktree: true })
    if (result.status !== 'applied') return result
    this._forgetSession(sessionId)
    return { status: 'closed', sessionId }
  }

  async _requestSessionAction(type, sessionId, fields) {
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error(`${type} requires sessionId`)
    const ownershipRejection = this._ownershipRejection(sessionId, 'be changed')
    if (ownershipRejection) return ownershipRejection
    if (this._daemonMeta?.capabilities?.sessionActionAckV1 !== true) {
      return { status: 'rejected', sessionId, reason: 'daemon_unsupported', message: 'Upgrade the daemon for confirmed session actions.' }
    }

    let reply
    try {
      reply = await this.request(type, { ...fields, sessionId }, { replyType: 'session_action_ack', acceptError: true })
    } catch {
      // The daemon may have completed the action before the reply was lost.
      return { status: 'uncertain', sessionId, message: 'No confirmation received. Check the session roster before retrying.' }
    }
    if (reply.type !== 'session_action_ack') {
      return { status: 'rejected', sessionId, code: reply.code, message: reply.message }
    }
    if (reply.sessionId !== sessionId) {
      return { status: 'uncertain', sessionId, message: 'The daemon confirmed a different session. Check the session roster.' }
    }
    return { status: 'applied', sessionId }
  }

  _forgetSession(sessionId) {
    this._ownedSessions.delete(sessionId)
    this._modelExpectations.delete(sessionId)
    // Keep the session readable in this connection's retained event log.
    // The daemon no longer accepts a new subscription after removal.
    for (const [requestId, pending] of this._observedPermissions) {
      if (pending.sessionId === sessionId) this._observedPermissions.delete(requestId)
    }
  }

  /**
   * @param {object} opts
   * @param {string} [opts.name]
   * @param {string} [opts.cwd]
   * @param {string} [opts.provider] - explicitly NEVER 'user-shell' (see class doc)
   * @param {string} [opts.model]
   * @param {string} [opts.permissionMode] - defaults to 'approve'; NEVER 'auto'
   *   through this client (that mode requires host-level confirmation this
   *   client cannot honestly supply).
   * @param {boolean} [opts.worktree]
   */
  async createSession(opts = {}) {
    this._assertMutationAllowed('createSession')
    this._assertReady()

    // Trim BEFORE comparing — `' user-shell '` must be refused exactly like
    // `'user-shell'`, not slip through an exact-match guard on the untrimmed
    // value.
    const trimmedProvider = typeof opts.provider === 'string' ? opts.provider.trim() : undefined
    if (trimmedProvider === 'user-shell') {
      throw new Error("createSession: provider 'user-shell' is not permitted through agent-control (arbitrary host shell access is out of scope — see docs/guides/agent-control.md)")
    }
    if ('skipPermissions' in opts) {
      throw new Error('createSession: skipPermissions is not permitted through agent-control (this client always sends skipPermissions:false explicitly)')
    }
    const permissionMode = typeof opts.permissionMode === 'string' && opts.permissionMode.trim() ? opts.permissionMode.trim() : 'approve'
    if (permissionMode === 'auto') {
      throw new Error("createSession: permissionMode 'auto' is not permitted through agent-control")
    }

    // #7977: ownership is minted only from a reply echoing our requestId. A
    // daemon that predates the echo would still CREATE the session (it ignores
    // the unknown field), never answer with the id, and leave us timed out with
    // an orphan that a retry would duplicate. Refuse before anything is sent.
    if (this._daemonMeta?.capabilities?.createRequestIdV1 !== true) {
      const err = new Error('createSession: this daemon does not advertise create_session requestId support (auth_ok.capabilities.createRequestIdV1), so the create reply cannot be correlated — refusing to create rather than risk an orphaned session. Upgrade the daemon.')
      err.code = 'CREATE_REQUEST_ID_UNSUPPORTED'
      throw err
    }

    const payload = {
      type: 'create_session',
      // Explicit, not omitted: a host with `defaultSkipPermissions: true`
      // configured would otherwise hand an agent-control-created session an
      // unmediated permission bypass by default. This client never wants
      // that, so it says so on every create rather than relying on the
      // daemon's default.
      skipPermissions: false,
      permissionMode,
    }
    if (typeof opts.name === 'string' && opts.name.trim()) payload.name = opts.name.trim()
    if (typeof opts.cwd === 'string' && opts.cwd.trim()) payload.cwd = opts.cwd.trim()
    if (trimmedProvider) payload.provider = trimmedProvider
    if (typeof opts.model === 'string' && opts.model.trim()) payload.model = opts.model.trim()
    if (opts.worktree === true) payload.worktree = true

    // #7977: `session_switched` is ALSO what the daemon sends when it re-homes
    // a client whose active session was destroyed (handleDestroySession ->
    // `firstSessionId`, someone else's session), so the reply type alone cannot
    // say whose session a frame names. Correlate on a client-chosen `requestId`
    // the daemon echoes on the create-confirm (and on every error for this
    // create); a re-home never carries one. A frame without OUR id is never the
    // reply, whatever it names, so ownership is minted only from a genuine
    // create reply. Needs a daemon that echoes the id (>= this change): an older
    // one never answers with it and the create times out rather than guessing.
    const requestId = `ac-${randomUUID()}`
    payload.requestId = requestId
    const result = await this._runSerial('create_session', this._requestTimeoutMs, () => {
      this._send(payload)
    }, { accept: (msg) => msg.requestId === requestId })

    if (result.type === 'session_error') {
      const err = new Error(result.message || 'create_session failed')
      err.code = result.code || 'SESSION_ERROR'
      throw err
    }

    const sessionId = result.sessionId
    if (typeof sessionId === 'string' && sessionId) this._ownedSessions.add(sessionId)
    if (payload.model) this._modelExpectations.set(sessionId, { requestedModel: payload.model })
    await this._ensureSubscribed(sessionId).catch((err) => this._log('createSession: subscribe failed (non-fatal):', err.message))

    // The success reply (`session_switched`) does not itself carry the
    // resolved `model` — only `list_sessions` does (see session-manager.js
    // listSessions(): `model: entry.session.model || entry.session.bootedModel
    // || null`). One follow-up round trip is the honest way to learn what
    // model actually got resolved, rather than assuming the request was
    // honored (see the live sonnet -> claude-sonnet-4-6 /
    // silent-fallback-to-Opus incident this client exists to catch).
    let modelStatus = { requested: payload.model || null, observed: null, unknown: true, mismatch: false }
    try {
      const { sessions } = await this.listSessions()
      const row = sessions.find((s) => s.sessionId === sessionId)
      if (row) modelStatus = row.modelStatus
    } catch (err) {
      this._log('createSession: follow-up listSessions failed, model status unknown:', err.message)
    }

    return {
      sessionId,
      name: result.name ?? null,
      cwd: result.cwd ?? null,
      modelStatus,
    }
  }

  /**
   * Send input to a session and return the daemon's `input_ack` exactly as
   * reported — status/delivery/retrySafe/dedupScope are NEVER reinterpreted
   * as success/failure by this client. `status: 'uncertain'` (this client's
   * own synthetic status, `ackTimedOut: true` or `disconnected: true`) means
   * no FINAL ack arrived in time — this is NOT a failure and NOT permission
   * to retry; the caller decides what to do with an unconfirmed send. An
   * intermediate ack carrying `reason: 'admission_pending'` (the provider
   * has not yet confirmed admission) is explicitly NOT treated as final —
   * this method keeps waiting for either a later, conclusive ack or the
   * deadline.
   *
   * When this session has a recorded model EXPECTATION (a `model` was passed
   * to `createSession`) and that expectation has resolved to `mismatch` or
   * `unknown`, this method REFUSES to send by default — sending an
   * implementation task under a falsely-claimed model is exactly the failure
   * this client exists to prevent. Pass `{ acknowledgeModelMismatch: true }`
   * to send anyway (e.g. once a human/planner has consciously decided the
   * mismatch is acceptable).
   *
   * Owner-only, like every mutation that targets an existing session (see
   * `_ownershipRejection`): a session this process did not create with
   * `chroxy_create_session` refuses with `reason: 'not_owned'`, before any
   * network I/O — observing it via `chroxy_get_events` remains unrestricted.
   *
   * @param {string} sessionId
   * @param {string} data
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs]
   * @param {string} [opts.clientMessageId] - supply your own id to make a
   *   retry land on the daemon's dedup path (`dedupScope: 'process'`) instead
   *   of being treated as a brand-new send. Must be a non-empty string.
   * @param {boolean} [opts.acknowledgeModelMismatch]
   */
  async sendInput(sessionId, data, opts = {}) {
    this._assertMutationAllowed('sendInput')
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sendInput requires sessionId')
    if (typeof data !== 'string') throw new Error('sendInput requires string data')
    const ownershipRejection = this._ownershipRejection(sessionId, 'be sent input')
    if (ownershipRejection) return ownershipRejection

    // This client's whole correlated-ack contract depends on the daemon
    // actually supporting #7822's input_context_v1 negotiation (advertised,
    // unconditionally, in `auth_ok.capabilities.inputContextV1` on every
    // daemon that has it — see ws-history.js). A daemon that predates it
    // will never send a correlated `input_ack` at all, so every send would
    // silently degrade into an "uncertain" timeout on every call — refuse
    // up front instead, with a clear reason, rather than let that happen
    // silently.
    if (this._daemonMeta?.capabilities?.inputContextV1 !== true) {
      return {
        status: 'blocked',
        reason: 'input_context_v1_unsupported',
        sessionId,
        message: 'This daemon does not advertise input_context_v1 support (auth_ok.capabilities.inputContextV1) — correlated input_ack is not available, so this client refuses to send rather than silently time out on every call.',
      }
    }

    let clientMessageId
    if (opts.clientMessageId !== undefined) {
      if (typeof opts.clientMessageId !== 'string' || !CLIENT_MESSAGE_ID_PATTERN.test(opts.clientMessageId) || RESERVED_CLIENT_MESSAGE_IDS.has(opts.clientMessageId.toLowerCase()) || isServerAssignedMessageId(opts.clientMessageId)) {
        throw new Error(`sendInput: opts.clientMessageId must match ${CLIENT_MESSAGE_ID_PATTERN} and not be a reserved value`)
      }
      clientMessageId = opts.clientMessageId
    } else {
      clientMessageId = randomUUID()
    }

    const ackKey = this._inputAckKey(sessionId, clientMessageId)
    // Reserve the slot SYNCHRONOUSLY — before ANY `await` below — so two
    // concurrent sendInput calls racing on the same (sessionId,
    // clientMessageId) cannot both pass this check and then stomp each
    // other's pending entry once their awaits resolve. `has()`+`set()` with
    // no yield point in between is atomic under JS's single-threaded
    // execution; the SAME check re-run after an await would NOT be (that was
    // the bug this reservation replaces).
    if (this._pendingInputAcks.has(ackKey)) {
      throw new Error(`sendInput: a send with clientMessageId '${clientMessageId}' is already in flight for session ${sessionId} — supply a different id or await the first call`)
    }
    const reservation = { reserved: true, sessionId, clientMessageId }
    this._pendingInputAcks.set(ackKey, reservation)
    const releaseIfStillReserved = () => {
      if (this._pendingInputAcks.get(ackKey) === reservation) this._pendingInputAcks.delete(ackKey)
    }

    try {
      // Fresh, not cached: a model expectation is safety-critical (the whole
      // point of this gate is not sending an implementation task under a
      // falsely-claimed model), so this re-checks against the daemon rather
      // than trusting a snapshot that might predate a `model_changed`
      // broadcast this client hasn't processed yet.
      const modelGate = await this._checkModelGate(sessionId, opts)
      if (modelGate) { releaseIfStillReserved(); return modelGate }
      this._assertReady() // re-check: the await above could have outlived the connection

      // Subscription failures are FATAL here, not logged-and-ignored — an
      // unauthorized/denied/unknown-session subscription means this client
      // has no way to ever OBSERVE the outcome of the send it's about to
      // make, and silently proceeding would make `getEvents` return
      // misleadingly-empty "no new events" for a session this client was
      // never actually granted.
      await this._ensureSubscribed(sessionId)
      this._assertReady()
    } catch (err) {
      releaseIfStillReserved()
      throw err
    }

    const timeoutMs = opts.timeoutMs ?? this._requestTimeoutMs

    const ackPromise = new Promise((resolve) => {
      // Registered BEFORE the send below, so an ack that arrives even
      // pathologically fast can never race ahead of the listener. This
      // REPLACES the reservation above with the real waiting entry — the
      // reservation already guaranteed exclusivity for this
      // (sessionId, clientMessageId); this step attaches what to actually do
      // when the ack (or the timeout) arrives.
      const timer = setTimeout(() => {
        const pending = this._pendingInputAcks.get(ackKey)
        this._pendingInputAcks.delete(ackKey)
        resolve({
          status: 'uncertain',
          delivery: 'unknown',
          retrySafe: false,
          dedupScope: pending?.lastKnown?.dedupScope ?? 'process',
          // Read from the pending record, not the (sessionId::id) map key —
          // the map key is an internal correlation detail and must never
          // leak into a result field a caller reads as "the clientMessageId".
          clientMessageId: pending?.clientMessageId ?? clientMessageId,
          sessionId,
          ackTimedOut: true,
          lastKnownStatus: pending?.lastKnown ?? null,
          message: 'No FINAL input_ack received within the timeout. The server explicitly does not retry automatically on timeout — do not assume the input was or was not delivered.',
        })
      }, timeoutMs)
      this._pendingInputAcks.set(ackKey, { resolve, timer, sessionId, clientMessageId })
    })

    try {
      this._send({ type: 'input', sessionId, data, clientMessageId })
    } catch (err) {
      const pending = this._pendingInputAcks.get(ackKey)
      if (pending) {
        clearTimeout(pending.timer)
        this._pendingInputAcks.delete(ackKey)
      }
      throw err
    }

    return ackPromise
  }

  /**
   * Best-effort interrupt. The protocol defines no correlated ack for
   * `interrupt` (see ws-server.js protocol doc) — this resolves once a short
   * grace window passes with no `session_error` naming this session, or
   * immediately on such an error. It reports what was OBSERVED, not a
   * synthesized "the agent stopped".
   *
   * Owner-only, like every mutation that targets an existing session (see
   * `_ownershipRejection`): a session this process did not create refuses
   * with `reason: 'not_owned'`, before any network I/O.
   */
  async interrupt(sessionId) {
    this._assertMutationAllowed('interrupt')
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('interrupt requires sessionId')
    const ownershipRejection = this._ownershipRejection(sessionId, 'be interrupted')
    if (ownershipRejection) return ownershipRejection

    // Fatal, not logged-and-ignored — interrupt's own grace-window
    // "was there a session_error" observation depends on actually being
    // subscribed; proceeding unsubscribed would silently make a real error
    // invisible to the caller.
    await this._ensureSubscribed(sessionId)
    this._assertReady()

    const graceMs = Math.min(DEFAULT_INTERRUPT_GRACE_MS, this._requestTimeoutMs)
    return new Promise((resolve) => {
      let settled = false
      const onMessage = (msg) => {
        if (msg.type !== 'session_error') return
        if (msg.sessionId && msg.sessionId !== sessionId) return
        settle({ sent: true, acknowledged: false, error: msg })
      }
      const onClose = () => settle({ sent: true, acknowledged: false, disconnected: true })
      const timer = setTimeout(() => settle({ sent: true, acknowledged: false }), graceMs)
      const settle = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.removeListener('message', onMessage)
        this.removeListener('close', onClose)
        this.removeListener('error', onClose)
        resolve(result)
      }
      // `AgentControlClient` itself (not `_eventLog`, which is a plain class
      // with no event emission) is the EventEmitter every dispatched message
      // is re-emitted on as 'message' — see `_dispatch`.
      this.on('message', onMessage)
      this.on('close', onClose)
      this.on('error', onClose)
      try {
        this._send({ type: 'interrupt', sessionId })
      } catch (err) {
        settle({ sent: false, acknowledged: false, error: { message: err.message } })
      }
    })
  }

  /**
   * Request a thinking/effort level on an OWNED session (#9075) through the existing
   * native `set_thinking_level` protocol message, and report what the daemon OBSERVABLY
   * did. The daemon's validation (roster, form, provider support) is authoritative and
   * is not duplicated here; this client only narrows (ownership, read-only).
   *
   * The reply is correlated two ways: an `error` frame echoing our `requestId` (the
   * daemon's THINKING_LEVEL_NOT_APPLIED rejection) resolves `status: 'rejected'`; the
   * session-scoped `thinking_level_changed` broadcast naming the requested level resolves
   * `status: 'applied'`. That frame carries no requestId, so it is matched by session and
   * level; a broadcast for another level is ignored (the wait continues) and, if nothing
   * matches in time, the result is `uncertain` with `lastObservedLevel`. A `null` (clear)
   * request is best-effort: any broadcast for the session is accepted. `effective` is copied only when the frame carried it
   * (string / null / absent keep their meanings). Neither is a claim that a turn ran at
   * that effort: verify with `chroxy_get_events`. No reply in time is `uncertain`.
   *
   * @param {string} sessionId
   * @param {string|null} level - a level id, or null to clear the override
   */
  async setThinkingLevel(sessionId, level) {
    this._assertMutationAllowed('set_thinking_level')
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('setThinkingLevel requires sessionId')
    if (level !== null && (typeof level !== 'string' || !level)) throw new Error('setThinkingLevel requires a level string or null')
    const ownershipRejection = this._ownershipRejection(sessionId, 'have its thinking level changed')
    if (ownershipRejection) return ownershipRejection

    await this._ensureSubscribed(sessionId)
    this._assertReady()

    const requestId = `ac-${randomUUID()}`
    return new Promise((resolve) => {
      let settled = false
      const base = { sessionId, requestedLevel: level }
      let lastObserved
      const onMessage = (msg) => {
        if (msg.type === 'error' && msg.requestId === requestId) {
          settle({ status: 'rejected', ...base, reason: 'not_applied', code: msg.code, message: msg.message })
        } else if (msg.type === 'thinking_level_changed' && msg.sessionId === sessionId) {
          // The frame carries no requestId: a non-null request is confirmed only by a
          // broadcast naming that level. A different level (a model-change reset, a human's
          // change, a replay) is remembered and the wait continues. A CLEAR (null) names no
          // level, so any broadcast is accepted: best-effort, it cannot be told apart.
          if (level !== null && msg.level !== level) { lastObserved = msg.level; return }
          const result = { status: 'applied', ...base, level: msg.level }
          if ('effective' in msg) result.effective = msg.effective
          settle(result)
        }
      }
      const onClose = () => settle({ status: 'uncertain', ...base, disconnected: true })
      const timer = setTimeout(() => settle({ status: 'uncertain', ...base, ...(lastObserved === undefined ? {} : { lastObservedLevel: lastObserved }) }), this._requestTimeoutMs)
      const settle = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.removeListener('message', onMessage)
        this.removeListener('close', onClose)
        this.removeListener('error', onClose)
        resolve(result)
      }
      this.on('message', onMessage)
      this.on('close', onClose)
      this.on('error', onClose)
      try {
        this._send({ type: 'set_thinking_level', sessionId, level, requestId })
      } catch (err) {
        settle({ status: 'uncertain', ...base, error: { message: err.message } })
      }
    })
  }

  /**
   * Answer an OBSERVED, session-owned pending permission request with
   * `allow` or `deny` — never `allowAlways` (that persists a durable project
   * rule; out of scope for an external planner relay). Refuses, before any
   * network I/O, to answer a requestId this client has not itself seen as
   * pending (via a `permission_request` event), that it has already seen
   * resolved/expired, or whose session this process did not create.
   *
   * "Session-owned" means CREATED BY THIS PROCESS (`createSession`, tracked
   * in `_ownedSessions`, which survives reconnects via ClientManager). It is
   * not merely "the sessionId the caller passed matches the request": a
   * primary-token connection can subscribe to — and so observe the prompts
   * of — every session on the daemon, including ones a human is driving, so
   * observation alone would let a planner approve a human's prompt. The
   * server's own binding/authority checks in `handlePermissionResponse`
   * still apply on top of this; this gate only ever narrows.
   *
   * `allow` runs through FOUR gates, in this fixed order (every one of them
   * only ever narrows; `deny` is never gated by any of them):
   *
   *   1. **Ownership** (`_ownershipRejection`, above) — `reason: 'not_owned'`
   *      for a session this process did not create.
   *   2. **`NOT_DELEGABLE_TOOLS`** (`mcp_spawn`, codex `request_permissions`)
   *      — `reason: 'not_delegable'` WHATEVER `floored` says. These are
   *      high-authority independent of any path field (an `mcp_spawn` allow
   *      persists a permanent binary-trust grant; `request_permissions` is a
   *      sandbox-scope escalation). Checked first so one of these is never
   *      merely reported as "floor_unknown" or "not_allowlisted".
   *   3. **The tool ALLOWLIST** (#7975, S3 — inverted from the original
   *      denylist shape): a tool must be one of {@link FLOOR_ALLOWLISTED_TOOLS}
   *      (`Read`/`Write`/`Edit`/`NotebookEdit`/codex `apply_patch` — exactly
   *      the tools whose ENTIRE file-selecting input the protected-path floor
   *      inspects) or a {@link COMMAND_TOOLS} member with
   *      `allowCommandApprovals: true`. Everything else — an MCP tool
   *      (`mcp__*`), `WebFetch`/`WebSearch`, `Task`/`Agent`, codex
   *      `mcp_elicitation`, `Glob`/`Grep` (see below), or any future Claude
   *      Code tool this client doesn't yet know about — is refused
   *      `reason: 'not_allowlisted'`. This is the load-bearing fix: under the
   *      old denylist, `floored: false` on one of these tools meant "the
   *      floor never looked at this tool's input at all" (it has no path
   *      field to inspect), not "this is safe" — so a planner could `allow`
   *      an MCP tool that runs an arbitrary command, or a `mcp_elicitation`
   *      connector-write confirmation, exactly the class of decision the
   *      floor exists to put in front of a human. A `COMMAND_TOOLS` member
   *      without the flag is refused `reason: 'command_approval_disabled'`
   *      (unchanged from #7973) rather than the generic `not_allowlisted`,
   *      since that case has its own, more specific remedy (restart with the
   *      flag).
   *
   *      `Glob` and `Grep` are deliberately NOT on this allowlist (adversarial
   *      review of 71e78ba38, same #7975 tracking) even though both are in
   *      {@link ACCEPT_EDITS_TOOLS} and both carry a `path` field the floor
   *      inspects: for neither is `floored: false` the complete safety signal
   *      it is for the tools above. `Glob`'s `pattern` selects files the floor
   *      never inspects (it returns names only). `Grep`'s `glob` IS inspected
   *      since #7978, but a Grep with no glob reads every non-ignored file under
   *      `path`, a committed secret included, and the floor sees only the path. See
   *      `permission-manager.js`'s doc comment on `FLOOR_ALLOWLISTED_TOOLS`
   *      for the measured ripgrep proof.
   *   4. **The floor** (#7968) — even for an allowlisted/flagged tool,
   *      `allow` is refused when the OBSERVED request was floor-forced. The
   *      protected-path permission floor (docs/security/permission-floor.md)
   *      forces a *prompt* — never a deny — for a protected target (a secret
   *      read, a write into `.git/`/`.claude/`, …) so a PERSON decides. The
   *      daemon marks this on the wire as `floored: true|false` on the
   *      `permission_request` broadcast; this client reads that flag
   *      VERBATIM off the observed request (`_trackPermissionObservation`)
   *      and never re-derives it — a second implementation of the floor is
   *      exactly what `permission-floor.md` says not to build.
   *        - `floored === false` (explicit): permitted — an ordinary prompt.
   *        - `floored === true`: refused, `reason: 'floored'`.
   *        - `floored` absent (an older daemon predating #7968, or any
   *          non-boolean value): refused, `reason: 'floor_unknown'` — fail
   *          closed, since this client cannot tell a floored prompt from an
   *          ordinary one without the flag.
   *
   * @param {string} sessionId
   * @param {string} requestId
   * @param {'allow'|'deny'} decision
   */
  async respondPermission(sessionId, requestId, decision) {
    this._assertMutationAllowed('respondPermission')
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('respondPermission requires sessionId')
    if (typeof requestId !== 'string' || !requestId) throw new Error('respondPermission requires requestId')
    if (!ALLOWED_PERMISSION_DECISIONS.has(decision)) {
      throw new Error("respondPermission: decision must be 'allow' or 'deny' (allowAlways is not permitted through agent-control)")
    }

    const observed = this._observedPermissions.get(requestId)
    if (!observed) {
      return { status: 'rejected', requestId, reason: 'not_observed', message: 'This requestId was never observed as pending by this client — refusing to answer an unknown/unscoped permission.' }
    }
    if (observed.sessionId !== sessionId) {
      return { status: 'rejected', requestId, reason: 'sibling_session', message: `This permission belongs to session ${observed.sessionId}, not ${sessionId} — refusing.` }
    }
    const ownershipRejection = this._ownershipRejection(sessionId, 'have its permission prompts answered here')
    if (ownershipRejection) return { ...ownershipRejection, requestId }
    // Gate 2: never delegable to an external planner, WHATEVER `floored`
    // says — checked before the allowlist/floor gates below so one of these
    // is never merely reported as "not_allowlisted" or "floor_unknown" (see
    // the doc comment above).
    if (decision === 'allow' && (NOT_DELEGABLE_TOOLS.has(observed.tool) || observed.explicitConsent !== false || observed.nonDelegable !== false)) {
      return { status: 'rejected', requestId, sessionId, reason: 'not_delegable', message: `This request requires explicit human consent or its consent metadata is unknown. An external planner cannot approve it; deny is still permitted.` }
    }
    // Gate 3: the allowlist (#7975, S3). A tool must be affirmatively known
    // to be one the floor can inspect (FLOOR_ALLOWLISTED_TOOLS), or a
    // COMMAND_TOOLS member with the explicit opt-in — everything else is
    // refused regardless of what `floored` says, since `floored: false` on a
    // tool the floor cannot see into at all is not a safety signal.
    if (decision === 'allow' && !FLOOR_ALLOWLISTED_TOOLS.has(observed.tool)) {
      if (COMMAND_TOOLS.has(observed.tool)) {
        if (!this.allowCommandApprovals) {
          return { status: 'rejected', requestId, sessionId, reason: 'command_approval_disabled', message: `'${observed.tool}' carries an arbitrary command string the protected-path floor cannot inspect — approving command-tool calls through agent-control is disabled by default. Restart this MCP server with --allow-command-approvals to permit it (still subject to the floored/ownership gates). \`deny\` is still permitted.` }
        }
        // COMMAND_TOOLS + the flag: fall through to the floor gate below,
        // same as any allowlisted file tool.
      } else {
        return { status: 'rejected', requestId, sessionId, reason: 'not_allowlisted', message: `'${observed.tool}' is not one of the tools an external planner may ever approve — only Read/Write/Edit/NotebookEdit/apply_patch (the tools whose ENTIRE file-selecting input the protected-path floor actually inspects), plus Bash/PowerShell/Monitor/shell with --allow-command-approvals, can be allowed here. Glob and Grep are refused too, even though the floor can see their \`path\` field: \`floored: false\` on either is not a complete safety signal. Glob's \`pattern\` selects files the floor never inspects, and a Grep with no \`glob\` reads every non-ignored file under its \`path\`, a committed secret included, while the floor sees only the path. An MCP tool, WebFetch/WebSearch, Task/Agent, codex mcp_elicitation, and any tool this client doesn't recognize all fail closed the same way. \`deny\` is still permitted; the prompt stays pending for a human otherwise.` }
      }
    }
    // Gate 4: the floor (#7968). Read straight off what was OBSERVED for
    // this requestId — never re-derived — per the doc comment above.
    if (decision === 'allow' && observed.floored !== false) {
      if (observed.floored === true) {
        return { status: 'rejected', requestId, sessionId, reason: 'floored', message: "This request was forced by the daemon's protected-path permission floor (floored:true) — only a human may allow it. `deny` is still permitted; the prompt stays pending for a human otherwise." }
      }
      return { status: 'rejected', requestId, sessionId, reason: 'floor_unknown', message: "This request's floored flag was not observed as an explicit `false` (absent — an older daemon that predates #7968 — or a non-boolean value) — refusing `allow` fail-closed, since this client cannot tell a floored prompt from an ordinary one without it. `deny` is still permitted." }
    }
    // A second concurrent call for the SAME requestId must not silently
    // overwrite the first caller's pending entry — that would leak the
    // first caller's timer and permanently strand its promise (it would
    // never resolve, since its map entry was replaced and any later reply
    // now only reaches the second caller). Checked synchronously before any
    // mutation of `_pendingPermissionResponses`, matching `sendInput`'s
    // reservation discipline.
    if (this._pendingPermissionResponses.has(requestId)) {
      return { status: 'rejected', requestId, sessionId, reason: 'already_in_flight', message: 'A response to this requestId is already in flight — the first caller retains the pending correlation; await it instead of calling again.' }
    }

    const timeoutMs = this._requestTimeoutMs
    const ackPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pendingPermissionResponses.delete(requestId)
        resolve({
          status: 'uncertain',
          requestId,
          sessionId,
          ackTimedOut: true,
          message: 'No confirmation (permission_resolved/permission_expired/error) received within the timeout — do not assume the decision was or was not applied, and do not retry automatically.',
        })
      }, timeoutMs)
      // Registered BEFORE the send below.
      this._pendingPermissionResponses.set(requestId, { sessionId, requestedDecision: decision, resolve, timer })
    })

    try {
      this._send({ type: 'permission_response', requestId, decision })
    } catch (err) {
      const pending = this._pendingPermissionResponses.get(requestId)
      if (pending) {
        clearTimeout(pending.timer)
        this._pendingPermissionResponses.delete(requestId)
      }
      throw err
    }

    return ackPromise
  }

  /**
   * Bounded read of the retained, normalized event log for one session.
   * `waitMs` (default 0, clamped to MAX_WAIT_MS) long-polls for new events;
   * an empty result means no NEW retained events arrived — never "the
   * executor finished". See events.js for the retention/gap contract.
   */
  async getEvents(sessionId, opts = {}) {
    this._assertReady()
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('getEvents requires sessionId')
    // Fatal, not logged-and-ignored — an unauthorized/unknown session would
    // otherwise silently return an empty (but successful-looking) event log
    // forever, indistinguishable from "subscribed but genuinely idle".
    await this._ensureSubscribed(sessionId)
    this._assertReady()
    const waitMs = Math.min(Math.max(0, Number(opts.waitMs) || 0), MAX_WAIT_MS)
    return this._eventLog.waitAndRead(sessionId, { cursor: opts.cursor ?? null, limit: opts.limit, waitMs })
  }

  /**
   * Connection-level events whose broadcast carried no `sessionId` at all
   * (a legacy/unscoped reply path — see events.js `UNSCOPED_KEY`). These are
   * NEVER folded into a specific session's log (that would risk
   * misattributing an unscoped event to the wrong session); this is the
   * explicit, documented way to inspect them.
   */
  async getUnscopedEvents(opts = {}) {
    this._assertReady()
    const waitMs = Math.min(Math.max(0, Number(opts.waitMs) || 0), MAX_WAIT_MS)
    return this._eventLog.waitAndRead(null, { cursor: opts.cursor ?? null, limit: opts.limit, waitMs })
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  _assertReady() {
    if (this._state !== 'ready') throw new NotConnectedError(`client is in state '${this._state}', not 'ready'`)
  }

  _assertMutationAllowed(operation) {
    if (this.readOnly) throw new ReadOnlyModeError(operation)
  }

  /**
   * Shared ownership gate for every MUTATION that targets an EXISTING
   * session — `sendInput`, `interrupt`, and `respondPermission`. "Owned"
   * means CREATED BY THIS PROCESS (`createSession`, tracked in
   * `_ownedSessions`, which survives reconnects via ClientManager's injected
   * Set) — not merely "the caller named this session". A primary-token
   * connection can subscribe to, and so observe and target, every session on
   * the daemon, including ones a human is driving; without this gate a
   * planner could send input to, interrupt, or answer permissions for a
   * session it never created. `chroxy_create_session` deliberately does NOT
   * go through this gate — it is the ownership SOURCE, not a
   * session-targeting mutation.
   *
   * Returns a structured rejection (never a silent no-op, and checked before
   * any network I/O) when the session is not owned, or `null` when the
   * caller may proceed. This is the ONE place that check lives — `sendInput`
   * and `interrupt` call it directly; `respondPermission` reuses it too, so
   * there is exactly one ownership check to keep in sync, never a second
   * implementation that could drift from it.
   *
   * @param {string} sessionId
   * @param {string} verb - describes the refused action in the message, e.g. 'be sent input'.
   */
  _ownershipRejection(sessionId, verb) {
    if (this._ownedSessions.has(sessionId)) return null
    return {
      status: 'rejected',
      sessionId,
      reason: 'not_owned',
      message: `This session was not created by this agent-control process — only a session created with chroxy_create_session in this process can ${verb}. Use chroxy_get_events to observe it instead.`,
    }
  }

  /**
   * FRESH (not cached) model-mismatch gate. A model expectation is
   * safety-critical, so this pays a `list_sessions` round trip on every
   * `sendInput` for a session that has one, rather than trusting a snapshot
   * that could predate a `model_changed` broadcast, a reconnect, or simply
   * never having been checked (a fresh expectation with no `lastKnownStatus`
   * yet is treated as UNKNOWN, not as "nothing to block on" — fail closed).
   */
  async _checkModelGate(sessionId, opts) {
    if (opts.acknowledgeModelMismatch === true) return null
    if (!this._modelExpectations.has(sessionId)) return null

    let modelStatus
    try {
      const { sessions } = await this.listSessions()
      const row = sessions.find((s) => s.sessionId === sessionId)
      modelStatus = row ? row.modelStatus : { requested: this._modelExpectations.get(sessionId)?.requestedModel ?? null, observed: null, unknown: true, mismatch: false }
    } catch (err) {
      // Could not refresh — fail closed rather than fall back to a
      // possibly-stale cached status or, worse, silently proceed.
      modelStatus = { requested: this._modelExpectations.get(sessionId)?.requestedModel ?? null, observed: null, unknown: true, mismatch: false }
      this._log('sendInput: model-status refresh failed, treating as unknown:', err.message)
    }

    if (modelStatus.mismatch || modelStatus.unknown) {
      return {
        status: 'blocked',
        reason: modelStatus.mismatch ? 'model_mismatch' : 'model_unknown',
        sessionId,
        modelStatus,
        message: 'Refusing to send input: the session may not be running the requested model (see modelStatus). Pass acknowledgeModelMismatch:true to send anyway.',
      }
    }
    return null
  }

  _annotateModelStatus(sessionRow) {
    const expectation = this._modelExpectations.get(sessionRow.sessionId)
    const requested = expectation ? expectation.requestedModel : null
    const observed = sessionRow.model ?? null
    const unknown = observed === null
    const mismatch = !unknown && requested !== null && requested !== observed
    const modelStatus = { requested, observed, unknown, mismatch }
    if (expectation) expectation.lastKnownStatus = modelStatus
    return { ...sessionRow, modelStatus }
  }

  /**
   * Subscribes this connection to `sessionId`'s broadcasts (`subscribe_sessions`
   * / `subscriptions_updated` — see `handleSubscribeSessions`) and THROWS if
   * the daemon's reply does not actually include `sessionId` — a bound token
   * scoped to a different session, or a sessionId the daemon doesn't
   * recognize, causes `subscribe_sessions` to silently omit it from the
   * reply rather than erroring, so checking membership (not just "did we get
   * a reply") is the only way to detect a denied/unknown subscription.
   */
  async _ensureSubscribed(sessionId) {
    if (this._subscribedSessionIds.has(sessionId)) return
    const result = await this._sessionRosterRequest('subscribe_sessions', (fields) => {
      this._send({ type: 'subscribe_sessions', sessionIds: [sessionId], ...fields })
    })
    const granted = Array.isArray(result.subscribedSessionIds) ? result.subscribedSessionIds : []
    for (const sid of granted) this._subscribedSessionIds.add(sid)
    if (!granted.includes(sessionId)) {
      const err = new Error(`subscribe_sessions did not grant session ${sessionId} — it may not exist, or this token is not authorized for it`)
      err.code = 'SUBSCRIPTION_DENIED'
      throw err
    }
  }

  _sessionRosterRequest(type, dispatchRequest) {
    // A legacy daemon does not echo request IDs. Preserve its serialized
    // behavior while matching only direct replies from newer daemons.
    const requestId = this._daemonMeta?.capabilities?.sessionRosterRequestIdV1 ? randomUUID() : undefined
    const fields = requestId ? { requestId } : {}
    const accept = requestId ? (msg) => msg.requestId === requestId : undefined
    return this._runSerial(type, this._requestTimeoutMs, () => dispatchRequest(fields), { accept, closeOnTimeout: !requestId })
  }

  _waitForOpen(ws, timeoutMs) {
    if (timeoutMs <= 0) {
      return Promise.reject(new TimeoutError('WebSocket open', timeoutMs, { connectBudgetMs: this._connectTimeoutMs }))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new TimeoutError('WebSocket open', timeoutMs))
      }, Math.max(1, timeoutMs))
      const onOpen = () => { cleanup(); resolve() }
      const onError = (err) => { cleanup(); reject(this._publicSocketError(err)) }
      const cleanup = () => {
        clearTimeout(timer)
        ws.removeListener('open', onOpen)
        ws.removeListener('error', onError)
      }
      ws.once('open', onOpen)
      ws.once('error', onError)
    })
  }

  /**
   * @param {string[]} types
   * @param {number} timeoutMs
   * @param {{ onMatch?: (msg: object) => any }} [opts] - `onMatch` runs
   *   SYNCHRONOUSLY in the message-handling call stack before this promise
   *   resolves — see the coalesced-frame comment in `connect()`. Its return
   *   value becomes the resolved value; a thrown error rejects.
   */
  _waitForOneOf(types, timeoutMs, opts = {}) {
    if (this._principalAuthFailure) return Promise.reject(this._principalAuthFailure)
    if (this._principalGreeting && types.includes('auth_ok')) {
      const greeting = this._principalGreeting
      this._principalGreeting = null
      try { return Promise.resolve(opts.onMatch ? opts.onMatch(greeting) : greeting) } catch (err) { return Promise.reject(err) }
    }
    if (timeoutMs <= 0) {
      return Promise.reject(new TimeoutError(types.join('|'), timeoutMs, { connectBudgetMs: this._connectTimeoutMs }))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new TimeoutError(types.join('|'), timeoutMs))
      }, Math.max(1, timeoutMs))
      const onMsg = (msg) => {
        if (!types.includes(msg.type)) return
        cleanup()
        try {
          const result = opts.onMatch ? opts.onMatch(msg) : msg
          resolve(result)
        } catch (err) {
          reject(err)
        }
      }
      const onAbort = (err) => { cleanup(); reject(err) }
      const cleanup = () => {
        clearTimeout(timer)
        this.removeListener('_handshake', onMsg)
        this._handshakeAbortListeners.delete(onAbort)
      }
      this.on('_handshake', onMsg)
      this._handshakeAbortListeners.add(onAbort)
    })
  }

  _abortHandshakeWaiters(err) {
    const listeners = [...this._handshakeAbortListeners]
    this._handshakeAbortListeners.clear()
    for (const onAbort of listeners) onAbort(err)
  }

  /**
   * @param {string} kind - a SERIAL_REPLY_TYPES key
   * @param {number} timeoutMs
   * @param {() => void} sendFn
   * @param {{ accept?: (msg: object) => boolean, closeOnTimeout?: boolean }} [opts]
   *   `accept` can narrow which replies of the expected type may settle the
   *   request. `closeOnTimeout` defaults to true. Correlated roster requests
   *   can keep the connection open because they ignore late replies.
   */
  _runSerial(kind, timeoutMs, sendFn, { accept, closeOnTimeout = true } = {}) {
    const run = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingSerialOp = null
        const error = new TimeoutError(kind, timeoutMs)
        // A legacy reply without an ID could otherwise settle a later caller.
        if (closeOnTimeout) this._failConnection(error)
        reject(error)
      }, timeoutMs)
      this._pendingSerialOp = { kind, resolve, reject, timer, accept }
      try {
        sendFn()
      } catch (err) {
        clearTimeout(timer)
        this._pendingSerialOp = null
        reject(err)
      }
    })
    // Keep one operation from this queue in flight per connection.
    const chained = this._serialQueue.then(run, run)
    this._serialQueue = chained.catch(() => {})
    return chained
  }

  /**
   * #9121: the principal-mode outbound gate. Called first by BOTH send paths (plaintext
   * handshake and encrypted application frames), before the socket is touched, so a
   * type outside PRINCIPAL_CLIENT_OUTBOUND_TYPES never reaches the wire on a principal
   * credential. A no-op for a primary-token client.
   */
  _assertOutboundAllowed(payload) {
    if (this.principal && !PRINCIPAL_OUTBOUND.has(payload?.type)) {
      throw new PrincipalScopeError(payload?.type)
    }
  }

  _sendPlain(payload) {
    this._assertOutboundAllowed(payload)
    if (!this._ws || this._ws.readyState !== this._ws.OPEN) {
      throw new NotConnectedError('socket is not open')
    }
    this._ws.send(JSON.stringify(payload))
  }

  _send(payload) {
    this._assertOutboundAllowed(payload)
    if (!this._ws || this._ws.readyState !== this._ws.OPEN) {
      throw new NotConnectedError('socket is not open')
    }
    if (this._encryptionState) {
      const envelope = encrypt(JSON.stringify(payload), this._encryptionState.sharedKey, this._encryptionState.sendNonce, DIRECTION_CLIENT)
      this._encryptionState.sendNonce++
      this._ws.send(JSON.stringify(envelope))
    } else {
      this._ws.send(JSON.stringify(payload))
    }
  }

  _onRawMessage(raw) {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      this._log('dropping non-JSON frame')
      return
    }
    if (!msg || typeof msg !== 'object') return

    // True only for a frame that decrypted under the connection key — i.e.
    // one the daemon we key-exchanged with actually sent.
    let authenticated = false
    if (msg.type === 'encrypted') {
      if (!this._encryptionState) {
        this._log('received encrypted frame before key exchange completed — dropping')
        return
      }
      try {
        msg = decrypt(msg, this._encryptionState.sharedKey, this._encryptionState.recvNonce, DIRECTION_SERVER)
        this._encryptionState.recvNonce++
        authenticated = true
      } catch (err) {
        // Tamper or replay (Poly1305 MAC failure, or nonce mismatch) —
        // per the documented contract this is a hard failure: close the
        // connection rather than continue on a socket that has just proven
        // untrustworthy.
        this._log('decryption failed (tamper/replay) — closing connection:', err.message)
        this._failConnection(new ConnectionRefusedError('DECRYPTION_FAILED', `message decryption failed: ${err.message}`))
        return
      }
    } else if (this._encryptionRequired && (this._state === 'ready' || this._encryptionState)) {
      // Mirrors the server's own enforcement (ws-server.js #5614 test:
      // "REJECTS plaintext frames after encryption is established") in the
      // other direction — a daemon that starts sending PLAINTEXT after we
      // negotiated encryption is not behaving as documented and is treated
      // as a protocol failure, not silently accepted.
      this._log('plaintext frame received after encryption was established — closing connection')
      this._failConnection(new ConnectionRefusedError('ENCRYPTION_DOWNGRADE', 'daemon sent a plaintext frame after encryption was established'))
      return
    }

    this._dispatch(msg, authenticated)
  }

  /**
   * Record/retire a pending permission this client has OBSERVED. Called for
   * every live (ready-state) message, and for each pre-ready buffered message
   * that survives the flush's authentication filter — never directly on a
   * pre-ready arrival, because at that point the frame's provenance is not
   * yet known (see `connect()`'s flush).
   */
  _trackPermissionObservation(msg) {
    if (msg.type === 'permission_request' && typeof msg.requestId === 'string' && msg.sessionId) {
      // #7968: `floored` is stored EXACTLY as the daemon sent it on THIS
      // observed request — never re-derived (see respondPermission's
      // floor-forced doc comment, and permission-floor.md "the floor has
      // exactly one implementation"). Anything other than the literal
      // boolean `true`/`false` (an older daemon that omits the field
      // entirely, or a malformed non-boolean value) is normalized to
      // `undefined` here — respondPermission treats that as "unknown" and
      // refuses `allow` for it, fail-closed.
      const floored = msg.floored === true ? true : msg.floored === false ? false : undefined
      // #7973: the tool name is stored EXACTLY as observed (never re-derived)
      // for the not_delegable / command-tool gates in respondPermission —
      // same "read straight off what was observed" discipline as `floored`.
      const tool = typeof msg.tool === 'string' ? msg.tool : undefined
      this._observedPermissions.set(msg.requestId, { sessionId: msg.sessionId, seenAt: Date.now(), floored, tool,
        explicitConsent: msg.explicitConsent, nonDelegable: msg.nonDelegable })
    } else if ((msg.type === 'permission_resolved' || msg.type === 'permission_expired') && typeof msg.requestId === 'string') {
      this._observedPermissions.delete(msg.requestId)
    }
  }

  _dispatch(msg, authenticated = false) {
    if (this.principal && this._state === 'connecting' && msg.type === 'auth_fail') {
      // Refusals can follow an automatic greeting from a no-sign-in daemon.
      // Retain the refusal between handshake phases, including before key exchange.
      const reason = redactPublicText(msg.reason || 'unknown reason', this._token)
      this._principalAuthFailure = new ConnectionRefusedError('AUTH_FAILED', `daemon rejected authentication: ${reason}`)
      this._abortHandshakeWaiters(this._principalAuthFailure)
      return
    }
    if (this.principal && this._state === 'connecting' && msg.type === 'auth_ok' && this.listenerCount('_handshake') === 0) {
      // A no-sign-in daemon can greet on open, before connect() resumes.
      // Keep that greeting until the authentication waiter is attached.
      this._principalGreeting = msg
    }
    if (this._state !== 'ready') {
      // During the handshake/startup fence, request/response correlation
      // (input acks, list/create/subscribe replies) is deliberately BLIND —
      // nothing we've sent yet could have a reply pending. But state-bearing
      // broadcasts the daemon replays right after auth (most importantly
      // `permission_request` for an already-pending permission) are real and
      // must not be silently lost just because they arrived before the
      // fence's `pong`. Buffer them (bounded), tagged with whether they
      // arrived under the connection key, and flush through the same path a
      // live message takes — observation included — immediately after
      // `reset()` mints the fresh epoch they'll be recorded under.
      // `respondPermission` requires the ready state, so deferring the
      // observation to the (synchronous) flush cannot make a real pending
      // request unanswerable.
      if (PRE_READY_BUFFERED_TYPES.has(msg.type)) {
        if (this._preReadyBuffer.length >= MAX_PRE_READY_BUFFER) this._preReadyBuffer.shift()
        this._preReadyBuffer.push({ msg, authenticated })
      }
      if (this.principal && msg.type === 'rate_limited') {
        this._abortHandshakeWaiters(this._principalRateLimit(msg))
        return
      }
      this.emit('_handshake', msg)
      return
    }

    // Ready state: a plaintext frame on an encryption-required connection
    // never gets here (`_onRawMessage` fails the connection first), so every
    // message reaching this point is as authenticated as the connection is.
    this._trackPermissionObservation(msg)
    this._processReadyMessage(msg)
  }

  /** The error for the daemon's `rate_limited` frame; also records when to try again. */
  _principalRateLimit(msg) {
    const retryAfterMs = Number.isFinite(msg.retryAfterMs) && msg.retryAfterMs >= 0 ? msg.retryAfterMs : 60_000
    this._principalRetryAt = Date.now() + retryAfterMs
    return Object.assign(new Error('Chroxy message limit reached. Retry after the indicated delay.'), { code: 'RATE_LIMITED', retryAfterMs })
  }

  /**
   * The "connection is ready" half of message processing — request/response
   * correlation, event-log recording, and the `message` re-emission. Shared
   * between live dispatch and the post-handshake flush of
   * `_preReadyBuffer` (see `_dispatch`), so a buffered pre-ready message is
   * processed through EXACTLY the same logic a live one would be.
   *
   * The FIRST thing this does is redact the message deeply, in place of the
   * original — every downstream consumer (serial-op resolution, input_ack
   * resolution, permission resolution, the retained event log, the
   * `message` re-emission every public method's promises ultimately resolve
   * from) therefore only ever sees the redacted copy. This is deliberately
   * BEFORE `classifyBroadcast`'s truncation — truncating first could split a
   * secret across the cut point and leave a still-recognizable fragment on
   * one side.
   */
  _processReadyMessage(rawMsg) {
    const msg = this._redactMessageDeep(rawMsg)
    if (this.principal && msg.type === 'rate_limited') {
      // The daemon supplies no requestId. No outstanding request can safely assume
      // it was admitted; settle all of them, including a blocked doorbell, at once.
      this._rejectAllPending(this._principalRateLimit(msg))
    }
    if (msg.type === 'input_ack' && typeof msg.clientMessageId === 'string') {
      const key = this._inputAckKey(msg.sessionId, msg.clientMessageId)
      const pending = this._pendingInputAcks.get(key)
      // Exact sessionId match required — a MISSING sessionId on the ack is
      // NOT treated as a match (a legacy reply path that omits sessionId
      // must not be silently assumed to be about whichever session we
      // happen to be waiting on). `typeof pending.resolve === 'function'`
      // excludes a bare reservation (see sendInput) that hasn't reached the
      // "actually waiting" stage yet — see `_rejectAllPending` for why that
      // state can exist at all.
      if (pending && typeof pending.resolve === 'function' && msg.sessionId === pending.sessionId) {
        pending.lastKnown = msg
        if (msg.reason === 'admission_pending') {
          // Intermediate status update, not the final word — keep waiting
          // for a conclusive ack or the deadline.
        } else {
          this._pendingInputAcks.delete(key)
          clearTimeout(pending.timer)
          pending.resolve(msg)
        }
      }
      // An ack for an id/session we don't recognize (another connection's
      // message, or one we already timed out) is intentionally NOT
      // re-correlated — see class doc "never silently retry".
    } else if ((msg.type === 'permission_resolved' || msg.type === 'permission_expired' || (msg.type === 'error' && msg.requestId)) && typeof msg.requestId === 'string') {
      const pending = this._pendingPermissionResponses.get(msg.requestId)
      if (pending) {
        this._pendingPermissionResponses.delete(msg.requestId)
        clearTimeout(pending.timer)
        const status = msg.type === 'permission_resolved' ? 'resolved' : msg.type === 'permission_expired' ? 'expired' : 'rejected'
        const result = { status, requestId: msg.requestId, sessionId: pending.sessionId, decision: msg.decision, detail: msg }
        if (status === 'resolved') {
          result.decisionMatched = msg.decision === pending.requestedDecision
        }
        pending.resolve(result)
      }
    } else if (msg.type === 'session_destroyed' && msg.sessionId) {
      this._forgetSession(msg.sessionId)
    } else if (msg.type === 'history_replay_start' && msg.sessionId) {
      this._replayingSessions.add(msg.sessionId)
    } else if (msg.type === 'history_replay_end' && msg.sessionId) {
      this._replayingSessions.delete(msg.sessionId)
    } else if (msg.type === 'model_changed' && msg.sessionId) {
      const expectation = this._modelExpectations.get(msg.sessionId)
      if (expectation) {
        const observed = msg.model ?? null
        const unknown = observed === null
        const mismatch = !unknown && expectation.requestedModel !== null && expectation.requestedModel !== observed
        expectation.lastKnownStatus = { requested: expectation.requestedModel, observed, unknown, mismatch }
      }
    }

    if (this._pendingSerialOp) {
      const acceptTypes = SERIAL_REPLY_TYPES[this._pendingSerialOp.kind]
      // A `create_session` failure reply (`session_error`) is UNSCOPED —
      // the session was never created, so `handleCreateSession`'s error
      // path never stamps a `sessionId` (see session-handlers.js). A
      // SCOPED `session_error` (one naming a sessionId) belongs to some
      // OTHER concurrent session-targeted operation on this connection
      // (e.g. a sibling `interrupt`/`sendInput` failure broadcast) and must
      // never be mistaken for this create's own result — accepting it would
      // let an unrelated sibling error falsely fail (or, worse, silently
      // settle) a create that is actually still pending or already succeeded.
      const matchesKind = acceptTypes && acceptTypes.includes(msg.type)
        && !(this._pendingSerialOp.kind === 'create_session' && msg.type === 'session_error' && msg.sessionId != null)
        && (typeof this._pendingSerialOp.accept !== 'function' || this._pendingSerialOp.accept(msg))
      if (matchesKind) {
        const op = this._pendingSerialOp
        this._pendingSerialOp = null
        clearTimeout(op.timer)
        op.resolve(msg)
      }
    }

    const events = classifyBroadcast(msg, this._streamAccumulator, { includeThinking: this._includeThinking })
    for (const evt of events) {
      const data = this._replayingSessions.has(evt.sessionId) && evt.data && typeof evt.data === 'object'
        ? { ...evt.data, replay: true }
        : evt.data
      this._eventLog.push(evt.sessionId, evt.type, data)
    }
    this.emit('message', msg)
  }

  _inputAckKey(sessionId, clientMessageId) {
    return `${sessionId}::${clientMessageId}`
  }

  /**
   * Deep-copy `value`, redacting every string for (a) an EXACT match of this
   * connection's own bearer token — the one secret this client actually
   * knows, so an exact match can never miss it regardless of length or
   * shape, (b) `redactValue`'s pattern-based heuristics for OTHER secret
   * shapes (API keys, JWTs, webhook URLs, …), and (c) whole-value redaction
   * for any key NAME in the shared `SENSITIVE_KEY_NAMES` set (token/
   * password/secret/credential/…) — a value under one of those keys is
   * masked outright regardless of its shape, matching the broadcast
   * sanitizer's own key-name rule (redaction.js) so a plaintext
   * password/credential field can't slip through just because it doesn't
   * match any of the VALUE-shape patterns. Applied only to post-handshake
   * application messages (see `_processReadyMessage`) — never to the
   * handshake's own crypto material (exchange keys / signatures), which
   * this must not risk mangling.
   *
   * Depth overflow returns a bounded MARKER, not the raw (unredacted, and
   * potentially attacker-controlled-depth) subtree — returning the raw value
   * would be exactly the kind of "the guard fires but hands back the
   * un-guarded content anyway" failure this exists to prevent.
   */
  _redactMessageDeep(value, depth = 0) {
    if (depth > 10) return '[max depth exceeded]'
    if (typeof value === 'string') return redactValue(redactToken(value, this._token))
    if (Array.isArray(value)) return value.map((v) => this._redactMessageDeep(v, depth + 1))
    if (value && typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        // Mask WHOLE-VALUE under a sensitive key name regardless of shape —
        // an object/array value (a nested `{ credentials: { user, pass } }`
        // blob, say) under a sensitive key is exactly as much a leak as a
        // bare string one; recursing into it instead of masking it outright
        // would miss that.
        if (SENSITIVE_KEY_NAMES.has(k.toLowerCase()) && v !== null && v !== undefined) {
          out[k] = '[REDACTED]'
        } else {
          out[k] = this._redactMessageDeep(v, depth + 1)
        }
      }
      return out
    }
    return value
  }

  _onSocketClosed(code, reason) {
    if (this._state === 'closed') return
    const wasReady = this._state === 'ready'
    this._state = 'closed'
    this._teardownConnectionState()
    this._abortHandshakeWaiters(new NotConnectedError(`connection closed (code=${code})`))
    this._rejectAllPending(new NotConnectedError(`connection closed (code=${code})`))
    if (wasReady) this.emit('close', { code, reason: redactPublicText(reason?.toString?.() ?? '', this._token) })
  }

  /**
   * Every place a connection ends (explicit `close()`, an unexpected socket
   * close, or `_failConnection`) must wake/clear the SAME state — a
   * long-poll `getEvents` waiter left registered past disconnect would sit
   * until its own timeout fires instead of resolving immediately, and stale
   * stream/permission/subscription state would otherwise survive into
   * whatever the caller does next (which, for THIS client instance, is
   * nothing — `_assertReady()` blocks all further calls — but leaving it
   * live is still a real leak, not just cosmetic).
   */
  _teardownConnectionState() {
    this._eventLog.reset() // wakes every waiter (see SessionEventLog.reset) and clears retained events
    this._streamAccumulator.clear()
    this._observedPermissions.clear()
    this._replayingSessions.clear()
    this._subscribedSessionIds.clear()
    this._preReadyBuffer = [] // a connect() that failed mid-fence must not leave buffered messages referenced
  }

  _onSocketError(err) {
    err = this._publicSocketError(err)
    this._log(err.message)
    if (this._state !== 'closed') {
      this._abortHandshakeWaiters(err)
    }
    this.emit('error', err)
  }

  /**
   * The only way a raw socket error becomes a public one: built from
   * `describeSocketError`, so neither its message, its stack nor its
   * address/port properties (all of which can name the destination) are carried.
   */
  _publicSocketError(err, phase) {
    const known = this._state === 'connecting' ? 'connecting' : this._state === 'ready' ? 'open' : 'unknown'
    const { code, text } = describeSocketError(err, phase ?? known)
    const safe = new Error(text)
    safe.name = 'SocketError'
    safe.stack = `${safe.name}: ${text}`
    if (code) safe.code = code
    return safe
  }

  _failConnection(err) {
    err = this._safeError(err)
    this._state = 'closed'
    this._teardownConnectionState()
    this._abortHandshakeWaiters(err)
    this._rejectAllPending(err)
    try { this._ws?.close() } catch { /* already closing */ }
    this.emit('error', err)
  }

  _safeError(err) {
    const safe = new Error(redactPublicText(err?.message ?? String(err), this._token))
    if (err instanceof Error) Object.setPrototypeOf(safe, Object.getPrototypeOf(err))
    safe.name = redactPublicText(err?.name || 'Error', this._token)
    if (typeof err?.code === 'string') safe.code = redactPublicText(err.code, this._token)
    else if (typeof err?.code === 'number') safe.code = err.code
    if (Number.isFinite(err?.retryAfterMs)) safe.retryAfterMs = err.retryAfterMs
    if (typeof err?.stack === 'string') safe.stack = redactPublicText(err.stack, this._token)
    return safe
  }

  _rejectAllPending(err) {
    for (const pending of this._pendingInputAcks.values()) {
      // A bare RESERVATION (sendInput still awaiting its model/subscription
      // checks — see sendInput's reservation comment) has no `resolve`/timer
      // yet; the in-flight `sendInput` call's own catch block cleans it up
      // when the awaited failure propagates to it. Nothing to settle here.
      if (typeof pending.resolve !== 'function') continue
      clearTimeout(pending.timer)
      // sendInput's contract is "never throw on timeout/disconnect" — resolve
      // with an uncertain result instead of rejecting, matching the timeout path.
      pending.resolve({ status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: pending.lastKnown?.dedupScope ?? 'process', clientMessageId: pending.clientMessageId, sessionId: pending.sessionId, disconnected: true, lastKnownStatus: pending.lastKnown ?? null, message: err.message })
    }
    this._pendingInputAcks.clear()
    for (const [requestId, pending] of this._pendingPermissionResponses) {
      clearTimeout(pending.timer)
      pending.resolve({ status: 'uncertain', requestId, sessionId: pending.sessionId, disconnected: true, message: err.message })
    }
    this._pendingPermissionResponses.clear()
    for (const abort of [...this._pendingRequests]) abort(err)
    if (this._pendingSerialOp) {
      clearTimeout(this._pendingSerialOp.timer)
      this._pendingSerialOp.reject(err)
      this._pendingSerialOp = null
    }
  }
}
