import { randomUUID } from 'crypto'
import { createLogger } from './logger.js'
import { RateLimiter, getRateLimitKey } from './rate-limiter.js'
import { buildSessionTokenMismatchPayload } from './handler-utils.js'
import { settlePush } from './push.js'
import { createPermissionResolver, buildLegacyResolvedBroadcast } from './permission-resolver.js'
import { sendOversizeResponse } from './http-oversize.js'
import { sanitizeToolInput, describeByNamedField, describeToolInput } from './redaction.js'
// #7004: the protected-path / secret-read FLOOR. Imported from permission-floor.js
// — the leaf module that is the SINGLE source of the floor — so the hook-routed
// path applies the byte-identical predicate the in-process path
// (permission-manager.js handlePermission) does. Never reimplement it here or in
// the shell hook.
import { isFlooredTarget, isInsideSessionScope } from './permission-floor.js'
import { buildPermissionRequestMessage } from '@chroxy/protocol'
import { isBoundClient } from './environments/authority.js'
import { NOT_DELEGABLE_TOOLS } from './permission-manager.js'
import { HOOK_PERMISSION_DECISION_WINDOW_MS } from './permission-deadlines.js'
import { agentNameForSession } from './utils/agent-name.js'

const log = createLogger('ws')

// -- Permission TTL --
// The hook-routed prompt's decision window (5 minutes). One number for the
// daemon's auto-deny timer and for the countdown clients are told to show; the
// hook's transport timeout and the host's hook timeout are derived from it in
// permission-deadlines.js and must stay longer than it.
const PERMISSION_TTL_MS = HOOK_PERMISSION_DECISION_WINDOW_MS

// #7004 — body cap for POST /permission-floor. Deliberately MUCH larger than
// /permission's 64KB, for two reasons:
//   1. Nothing is retained. /permission's cap bounds a request that is HELD for up
//      to 5 minutes with its payload stashed in `pendingPermissions`; the floor
//      probe parses the body, answers a boolean, and drops it inside one tick.
//   2. Over-capping here would BREAK legitimate work rather than merely prompt for
//      it. The hook POSTs the whole PreToolUse payload, and a `Write` carries its
//      full `content` — a >64KB file write in auto/acceptEdits would 413, and the
//      hook's fail-closed rule would then route it to a prompt whose own POST is
//      likewise oversize (a deny). 1 MiB keeps every realistic write on the
//      auto-allow path; a payload past it is pathological and still fails CLOSED.
const MAX_FLOOR_BODY = 1_048_576

/**
 * #7004 — the hook path's floor decision for one PreToolUse payload.
 *
 * Pure, and exported for tests: the HTTP handler below is only auth + body
 * plumbing around this. The floor VERDICT itself comes from
 * {@link isFlooredTarget} (permission-floor.js), the same call
 * `permission-manager.js` `handlePermission` makes — so the two pipelines cannot
 * disagree about which tool gets which floor or how targets are extracted.
 *
 * FAILS CLOSED on an ambiguous payload — a floored verdict only ever forces the
 * interactive PROMPT (never a deny), so "prompt when unsure" costs one prompt,
 * whereas guessing `false` would silently auto-approve a target we could not
 * inspect. Ambiguous means: a non-object payload, a missing/blank `tool_name`, a
 * missing or non-object `tool_input` (a path-carrying tool call always has one),
 * or no resolvable cwd to anchor the resolution on. This is deliberately STRICTER
 * than the in-process path, which receives already-typed inputs from the SDK
 * rather than parsing an HTTP body.
 *
 * The cwd basis is the OWNING SESSION's cwd (`session.cwd` — exactly what
 * `PermissionManager` is constructed with, `cwd: this.cwd`) and NOTHING ELSE. It
 * never falls back to the daemon's `process.cwd()`, and (#7020) never to the
 * payload's own `cwd`: both are resolution bases the floor did not choose, and
 * resolving a target against the wrong root UNDER-floors. The payload case is the
 * sharper of the two because it is CALLER-chosen — naming the protected directory
 * itself as the base makes the relative scan see nothing protected (target
 * `/repo/.git/config` with `cwd: "/repo/.git"` scans just `config` → `floor:
 * false`). `session.cwd` is always a real string (`BaseSession` sets
 * `cwd || process.cwd()`), including in legacy single-session mode where
 * `_findSessionByHookSecret` returns `{ session, sessionId: null }`, so the only
 * shape this rejects is one where the owning session genuinely cannot be
 * resolved — e.g. `_validateHookAuth` taking its primary-token fallback with no
 * hook secrets registered. That answers `floor: true` (one prompt), not `false`.
 *
 * @param {*} hookData  the parsed PreToolUse payload (untrusted)
 * @param {string|null} sessionCwd  the owning session's cwd, when resolvable
 * @param {{ sessionScope?: boolean }} [opts]  `sessionScope`: the hook's
 *   acceptEdits probe, which also answers `floor: true` for a target outside the
 *   session cwd (isInsideSessionScope)
 * @returns {{ floor: boolean, reason: string }}
 */
export function evaluateHookFloorRequest(hookData, sessionCwd, { sessionScope = false } = {}) {
  if (!hookData || typeof hookData !== 'object' || Array.isArray(hookData)) {
    return { floor: true, reason: 'payload is not an object' }
  }
  const tool = hookData.tool_name
  if (typeof tool !== 'string' || tool.length === 0) {
    return { floor: true, reason: 'missing tool_name' }
  }
  const input = hookData.tool_input
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { floor: true, reason: 'missing or non-object tool_input' }
  }
  // #7020 — the OWNING SESSION's cwd is the only accepted resolution base. Never
  // `hookData.cwd` (caller-chosen → under-floors), never `process.cwd()`.
  const cwd = (typeof sessionCwd === 'string' && sessionCwd.length > 0) ? sessionCwd : null
  if (!cwd) {
    return { floor: true, reason: 'no resolvable session cwd' }
  }
  if (isFlooredTarget(tool, input, cwd)) return { floor: true, reason: 'floor predicate' }
  // The hook's acceptEdits probe: a file tool is auto-approved only for targets
  // inside the session cwd, so anything outside it is answered like a floored
  // target (one prompt). The same predicate permission-manager.js applies.
  if (sessionScope && !isInsideSessionScope(tool, input, cwd)) {
    return { floor: true, reason: 'target outside the session directory' }
  }
  return { floor: false, reason: 'floor predicate' }
}

// -- Broadcast safety --
// `sanitizeToolInput` (key-name + recursive value-shape redaction) lives in
// redaction.js (#6038) so the SDK/TUI provider path (permission-manager.js)
// shares the exact same sanitizer as this hook path. Imported above and
// re-exported below for back-compat with existing importers/tests.

/**
 * Build the human-readable `description` broadcast alongside a permission
 * request. The description is derived from the RAW tool input and broadcast next
 * to the sanitized `input`, so it is built by `describeToolInput` (redaction.js),
 * the one place a description is derived: from the identifying field, or else
 * from the SANITIZED input, so a masked field reads the same in both (#8384).
 *
 * @param {object} toolInput
 * @returns {string}
 */
function buildPermissionDescription(toolInput) {
  return describeToolInput(toolInput, '{}')
}

/**
 * #5372 — single JSON response helper for the permission HTTP handlers. The
 * `writeHead(status, {'Content-Type':'application/json'})` + `end(JSON.stringify(...))`
 * pattern was hand-written 12+ times across the two handlers, which let the
 * content-type and error-body shape drift between sites. Centralizing it gives
 * one place to set the header; `extraHeaders` covers the one site (rate-limit)
 * that also emits `Retry-After`. The `Content-Type` is merged AFTER
 * `extraHeaders` so a caller can never accidentally override it (#5389 review).
 *
 * @param {import('http').ServerResponse} res
 * @param {number} status - HTTP status code.
 * @param {object} body - JSON-serializable response body.
 * @param {object} [extraHeaders] - additional response headers to merge.
 */
function sendJson(res, status, body, extraHeaders) {
  res.writeHead(status, { ...extraHeaders, 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Recipient filter for a permission frame that maps to no session: it carries
 * no `sessionId`, so a session-bound client has no session it could belong to
 * and does not receive it. Frames attributed to a session keep the unfiltered
 * fan-out (the broadcaster's per-session delivery check applies to them).
 */
const unboundOnly = (client) => !isBoundClient(client)

/**
 * Create a permission handler for the WsServer.
 * Manages HTTP permission lifecycle (hook requests, responses, resend, resolve).
 *
 * @param {Object} opts
 * @param {Function} opts.sendFn - (ws, message) => void
 * @param {Function} opts.broadcastFn - (message, filter?) => void
 * @param {Function} opts.validateBearerAuth - (req, res) => boolean — validates main API token (used by /permission-response)
 * @param {Function} opts.validateHookAuth - (req, res) => boolean — validates per-session hook secret (used by /permission)
 * @param {Object|null} opts.pushManager - PushManager instance (nullable)
 * @param {Map} opts.pendingPermissions - requestId -> { resolve, timer } (owned by WsServer)
 * @param {Map} opts.permissionSessionMap - requestId -> sessionId (owned by WsServer)
 * @param {Function} [opts.registerPermissionRoute] - (requestId, sessionId) => void. Optional WsServer-provided helper that records the permissionSessionMap entry AND auto-subscribes every currently-eligible authenticated client to sessionId, keeping the settings-handler's unbound-client subscription guard (#4798) symmetric with the _broadcastToSession recipient filter. When omitted (unit-test fixtures constructing the handler directly), all three dispatch paths (HTTP request, HTTP resend on reconnect, and any future direct map writes) fall back to a bare permissionSessionMap.set() — security-equivalent for tests because there are no real WS clients to auto-subscribe.
 * @param {Function} [opts.unregisterPermissionRoute] - (requestId) => void. Optional WsServer-provided teardown counterpart to registerPermissionRoute (#5704): on resolve/expire it deletes the permissionSessionMap entry AND decrements the permission-induced subscription refcount, removing the auto-subscription once no permission still holds it (and the client is neither active on nor explicitly subscribed to the session). Omitted in unit-test fixtures (which use bare permissionSessionMap semantics).
 * @param {Function} opts.getSessionManager - () => sessionManager (late-bound for test compat)
 * @param {Object|null} opts.pairingManager - PairingManager instance used to look up token→sessionId bindings for the HTTP permission-response fallback. Optional — when null, HTTP responses skip the binding check (single-token mode).
 * @param {Function} [opts.findSessionByHookSecret] - (hookSecret) => session|null. Optional session lookup used during /permission handling to resolve the session associated with a per-session hook secret (#2831 — pause that session's inactivity timer while a hook permission is outstanding).
 * @param {Function} [opts.getPermissionAudit] - () => PermissionAuditLog or null (late-bound). When present, HTTP user-initiated permission responses are audited with `clientId: 'http'` and `reason: 'user'` (#3059). Optional for backwards compat with existing test fixtures.
 * @param {Object} [opts.rateLimit] - Override RateLimiter config for POST /permission. Mainly for tests; production uses the 30+10 default below.
 * @returns {Object} Permission handler methods
 */
// No re-check wired: refuse, like the hook validator default below. ws-server.js
// always passes the real pair (tests/bearer-recheck.test.js checks it).
const defaultCaptureBearer = () => null
const defaultBearerStillValid = () => false

export function createPermissionHandler({ sendFn, broadcastFn, validateBearerAuth, validateHookAuth, captureBearer = defaultCaptureBearer, bearerStillValid = defaultBearerStillValid, pushManager, pendingPermissions, permissionSessionMap, registerPermissionRoute, unregisterPermissionRoute, getSessionManager, pairingManager, findSessionByHookSecret, getPermissionAudit, rateLimit }) {
  let _permissionCounter = 0

  // Rate limiter for HTTP permission requests (per source IP)
  // #3996: name='http-permission' so eviction logs and /diagnostics can
  // identify this limiter distinctly from the WS-side _permissionRateLimiter.
  // name comes AFTER the spread so a stray `name` in the override (e.g.
  // from a test fixture) can't displace the canonical 'http-permission'
  // tag that operators rely on in eviction logs and /diagnostics.
  const _httpPermissionLimiter = new RateLimiter({ ...(rateLimit || { windowMs: 60_000, maxMessages: 30, burst: 10 }), name: 'http-permission' })

  // #7004 — separate, MUCH larger budget for POST /permission-floor. Unlike
  // /permission (one request per HUMAN decision, so 30/min is generous), the floor
  // probe fires once per TOOL CALL while a lenient mode is active — machine speed.
  // A budget as low as /permission's would rate-limit the probe, and because the
  // hook fails CLOSED on anything but an explicit `floor:false` that would turn a
  // busy auto-mode session into a prompt storm (and then, with /permission itself
  // limited, a deny storm). 600/min + 200 burst sits far above any real session's
  // tool-call rate while still bounding an abusive caller; the work per request is
  // a few lstat/realpath calls, so the ceiling is about bounding, not cost.
  // Overridable via `rateLimit.floor` for tests.
  const _httpFloorLimiter = new RateLimiter({ ...(rateLimit?.floor || { windowMs: 60_000, maxMessages: 600, burst: 200 }), name: 'http-permission-floor' })

  // No hook validator supplied: refuse. Never fall back to the bearer check,
  // which a scoped client may be allowed to pass.
  const _validateHookAuth = validateHookAuth || ((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return false
  })

  // #5704: tear down a permission route's map entry AND its permission-induced
  // subscription refcount together. Prefer the WsServer-provided hook (which
  // drops the refcount and unsubscribes idle clients); fall back to a bare
  // delete for unit-test fixtures that construct the handler without it (no real
  // WS clients to unsubscribe — behaviour-equivalent).
  function tearDownRoute(requestId) {
    if (typeof unregisterPermissionRoute === 'function') unregisterPermissionRoute(requestId)
    else permissionSessionMap.delete(requestId)
  }

  // #8348: the permission transcript is journaled by the session manager (see
  // SessionManager#recordPermissionOutcome). Both calls tolerate a manager that
  // lacks the methods -- unit fixtures hand this factory a stub -- and a failure
  // to journal must never disturb the permission response itself.
  function recordPermissionRaised(sessionId, request) {
    try {
      getSessionManager?.()?.notePermissionRequest?.(sessionId, request)
    } catch (err) {
      log.warn(`Failed to note permission ${request?.requestId} for the transcript: ${err?.message || err}`)
    }
  }
  function recordPermissionEnded(requestId, outcome) {
    try {
      getSessionManager?.()?.recordPermissionOutcome?.(requestId, outcome)
    } catch (err) {
      log.warn(`Failed to record permission ${requestId} outcome for the transcript: ${err?.message || err}`)
    }
  }

  // #5373: the session-binding check + SDK-vs-legacy dispatch + audit live in
  // the shared permission-resolver (also used by the WS handler in
  // settings-handlers.js), so the binding rule lives in ONE place. The HTTP
  // handler below maps the resolver's transport-agnostic ResolveResult to HTTP
  // status codes; the body buffering / oversize / crash-guard stay here.
  // `resolvePermission` is a hoisted function declaration below.
  const permissionResolver = createPermissionResolver({
    permissionSessionMap,
    pendingPermissions,
    getSessionManager,
    resolveLegacyPermission: resolvePermission,
    getPermissionAudit,
    onRouteTeardown: tearDownRoute,
  })

  /** Handle POST /permission from the hook script */
  function handlePermissionRequest(req, res) {
    // Rate limit by source IP. Use getRateLimitKey so that when the request
    // arrived via the local cloudflared process (TCP peer = 127.0.0.1) we key
    // off the forwarded CF-Connecting-IP / X-Forwarded-For header instead of
    // the loopback address. Without this every tunneled client collapses into
    // one bucket and a single noisy mobile can rate-limit everyone (#3980).
    // For direct (non-loopback) peers the helper falls back to the kernel-
    // supplied socket address so the header cannot be spoofed to share or
    // exhaust another IP's bucket — same approach #3978 took for /diagnostics.
    const socketIp = req.socket?.remoteAddress || ''
    const clientIp = getRateLimitKey(socketIp, req)
    const { allowed, retryAfterMs } = _httpPermissionLimiter.check(clientIp)
    if (!allowed) {
      log.warn(`Rate limited POST /permission from ${clientIp}`)
      sendJson(res, 429, { error: 'rate limited', retryAfterMs }, { 'Retry-After': Math.ceil(retryAfterMs / 1000) })
      return
    }

    if (!_validateHookAuth(req, res)) {
      log.warn('Rejected unauthenticated POST /permission')
      return
    }

    const MAX_BODY = 65536
    // utf8 decoding + byte-accurate cap (Buffer.byteLength, not UTF-16 code
    // units), checked BEFORE append so the violating chunk is never buffered.
    req.setEncoding('utf8')
    let body = ''
    let bodyBytes = 0
    let oversized = false
    let streamFailed = false
    let ended = false
    req.on('data', (chunk) => {
      if (oversized || streamFailed) return
      bodyBytes += Buffer.byteLength(chunk, 'utf8')
      if (bodyBytes > MAX_BODY) {
        oversized = true
        // #5433: respond BEFORE teardown — req.destroy() here suppressed
        // 'end' (the 413 branch below was dead code) and the hook saw a
        // socket reset instead of the documented 413 deny. The helper stops
        // consumption without buffering past the cap and closes the
        // connection after the response flushes.
        sendOversizeResponse(req, res, { decision: 'deny' })
        return
      }
      body += chunk
    })
    // #7020 — same omission the floor route had: an 'error' on a stream with no
    // listener rethrows into uncaughtException. A mid-body abort answers a DENY,
    // so this route's fail-closed contract holds on the torn-down path too.
    //
    // ONLY while the body is still being read. Unlike every other capped reader in
    // this file, THIS route's 'end' handler does not respond — it registers a
    // `pendingPermissions` entry and DEFERS the response for up to five minutes
    // while the prompt sits on the user's phone. So a post-'end' 'error' must be a
    // no-op on both counts: answering a 400 there would (a) send a second response
    // on a socket the pending entry still owns — the later `resolve()` then throws
    // ERR_HTTP_HEADERS_SENT on the #5313 tick that reaches uncaughtException — and
    // (b) DENY, from a transient stream error, a request the user is still looking
    // at, while leaving the pending entry alive. Teardown after 'end' belongs to
    // the existing `req 'aborted'` / `res 'close'` → onClose path, which cleans the
    // map up and leaves `closed` set so nothing responds twice.
    req.on('error', (err) => {
      streamFailed = true
      log.warn(`POST /permission request stream error: ${err?.message || err}`)
      if (ended) return
      try {
        if (!res.headersSent) sendJson(res, 400, { decision: 'deny' })
        else res.end()
      } catch { /* socket already torn down */ }
    })
    req.on('end', () => {
      // Claim the response BEFORE anything below can defer it (see the 'error'
      // listener above) — this must hold even on the paths that return early.
      ended = true
      // #5313 (WP-1.3): this callback fires on a later tick, after the HTTP
      // dispatch that registered it has already returned — so a throw here is
      // NOT caught by the route handler's wrapper and escapes to
      // uncaughtException → process.exit(1), crashing the daemon. The inner
      // JSON.parse is already guarded; this wraps the WHOLE body (res.writeHead
      // on a torn-down socket, downstream session/broadcast calls) so any other
      // throw is contained and returns a 500 to the client when possible.
      // #8529: set once the owning session has been told a prompt is pending,
      // cleared once cleanup() owns telling it the prompt ended. If anything in
      // between throws, the catch below uses it, so the session is not left
      // believing a prompt is outstanding (which pauses its inactivity timers)
      // for a request that was answered 500 and never held.
      let releaseOwnerPause = null
      try {
      // #5433: the 413 deny was already sent from the 'data' handler.
      // #7020: ditto the 400 deny from the 'error' handler.
      if (oversized || streamFailed) return

      let hookData
      try {
        hookData = JSON.parse(body)
      } catch {
        sendJson(res, 400, { decision: 'deny' })
        return
      }

      const requestId = `perm-${randomUUID()}`

      log.info(`Permission request ${requestId}: ${hookData.tool_name || 'unknown tool'}`)

      const tool = hookData.tool_name || 'Unknown tool'
      const toolInput = hookData.tool_input || {}
      const sanitizedInput = sanitizeToolInput(toolInput)
      const description = buildPermissionDescription(toolInput)
      // #8357: the provider's id for this tool call, as the hook payload names it.
      // For an AskUserQuestion it is the very id `user_question` carries (the
      // session reads the same payload field), which is how a client pairs the
      // prompt with its question card. Absent when the payload omits it (older
      // claude builds), in which case no pairing id is claimed.
      const toolUseId = typeof hookData.tool_use_id === 'string'
        && hookData.tool_use_id.length > 0 && hookData.tool_use_id.length <= 200
        ? hookData.tool_use_id
        : undefined
      if (tool === 'AskUserQuestion' && !toolUseId) {
        // #8357: without the id the question card cannot be paired with this
        // prompt. Say so, so a Claude build that omits it is visible.
        log.warn(`AskUserQuestion permission ${requestId} arrived with no usable tool_use_id; its question card is gated only while this prompt is pending`)
      }

      // #2831: find the CliSession this hook permission belongs to (via
      // the per-session hook secret from the Authorization header) so we
      // can pause its inactivity timer while the user decides.
      // #2832: also use the chroxy-managed sessionId to populate
      // permissionSessionMap so paired clients (boundSessionId set) can
      // approve hook-originated permissions for their bound session.
      // Without this entry, the binding check in permission_response
      // rejects every approval with SESSION_TOKEN_MISMATCH.
      const authHeader = (req.headers && req.headers['authorization']) || ''
      const hookToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
      const ownerLookup = (hookToken && typeof findSessionByHookSecret === 'function')
        ? findSessionByHookSecret(hookToken)
        : null
      const ownerSession = ownerLookup?.session ?? null
      const ownerSessionId = ownerLookup?.sessionId ?? null
      if (ownerSession && typeof ownerSession.notifyPermissionPending === 'function') {
        ownerSession.notifyPermissionPending(requestId)
        if (typeof ownerSession.notifyPermissionResolved === 'function') {
          releaseOwnerPause = () => ownerSession.notifyPermissionResolved(requestId)
        }
      }
      if (ownerSessionId) {
        // #4798: prefer the WsServer-provided helper so dispatch also auto-
        // subscribes eligible clients to the permission's session — keeps the
        // settings-handler subscription guard symmetric with the broadcast
        // filter. Fall back to a bare Map.set when the helper isn't wired
        // (unit-test fixtures construct the handler directly).
        if (typeof registerPermissionRoute === 'function') {
          registerPermissionRoute(requestId, ownerSessionId)
        } else {
          permissionSessionMap.set(requestId, ownerSessionId)
        }
      }
      // Diagnostic correlation log for #2832 — paired with
      // [session-binding-resend] and [session-binding-reject]. The
      // requestId is the stable correlation key across the permission
      // lifecycle; sessionId reflects the chroxy session that owns the
      // hook secret (or `none` when the hook secret is unattributable).
      // Gated at debug level (#2854) to avoid spamming prod logs — enable
      // with `LOG_LEVEL=debug` when triangulating SESSION_TOKEN_MISMATCH.
      log.debug(`[session-binding-create] permission ${requestId} created via HTTP (sessionId=${ownerSessionId ?? 'none'}, sourceIp=${clientIp})`)

      // #7968 — the SAME floor verdict `POST /permission-floor` would answer
      // for this exact tool call, via the SAME evaluateHookFloorRequest (which
      // itself calls the single-source isFlooredTarget). The cwd basis is the
      // OWNING SESSION's cwd (`ownerSession.cwd`, resolved above from the
      // presented hook secret) — never the daemon's `process.cwd()` and never
      // the payload's own `cwd` (#7020: a caller-chosen base can under-floor).
      // An unresolvable session fails CLOSED (floored:true), matching
      // handlePermissionFloorCheck's own fail-closed contract.
      const floored = evaluateHookFloorRequest(hookData, ownerSession?.cwd ?? null).floor

      broadcastFn(buildPermissionRequestMessage({
        requestId,
        tool,
        description,
        input: sanitizedInput,
        remainingMs: PERMISSION_TTL_MS,
        floored,
        explicitConsent: false,
        nonDelegable: NOT_DELEGABLE_TOOLS.has(tool),
        // #5667: carry the owning session so clients route the prompt to the
        // session that actually asked, instead of falling back to whatever tab
        // is focused. Matches the resend-on-reconnect (line ~485) and SDK
        // (line ~406) paths, which already include sessionId. The builder omits
        // `sessionId` entirely (absent, not null) when undefined — the request
        // maps to no chroxy session and clients fall back to the active one.
        sessionId: ownerSessionId || undefined,
        toolUseId,
      }), ownerSessionId ? undefined : unboundOnly)

      // #8348: a hook-routed prompt never passes through a session event, so
      // tell the session manager what was just shown. It is what lets the
      // prompt's outcome be recorded in the session's transcript when it ends,
      // so a session switch or reload can still show it. An unattributable
      // prompt (no owning session) has no transcript to be recorded in.
      if (ownerSessionId) {
        recordPermissionRaised(ownerSessionId, { requestId, tool, description, input: sanitizedInput, recordDescription: describeByNamedField(toolInput), toolUseId })
      }

      if (pushManager) {
        // #5702 (8d): settle the fire-and-forget send so a failed phone
        // notification is logged (named), not silently dropped while the
        // dashboard card still appears.
        // #6792: carry the owning sessionId in the push data payload (data-only,
        // doesn't change the visible notification) so the app can route a
        // notification tap straight to the session that asked, instead of the
        // OS just opening the app to its default screen. Mirrors the
        // sessionId already included in the broadcastFn call above (#5667)
        // and in the activity_update/activity_waiting/inactivity_warning
        // pushes (push-notification-handler.js). Omitted (not null) when the
        // request maps to no chroxy session, matching the broadcast's convention.
        // #9533: name the owning session's agent. A prompt with no owning
        // session comes from an external Claude Code session's hook, so it
        // keeps "Claude".
        const ownerEntry = ownerSessionId ? getSessionManager?.()?.getSession?.(ownerSessionId) ?? null : null
        const agentName = agentNameForSession(ownerEntry, 'Claude')
        const ownerName = typeof ownerEntry?.name === 'string' && ownerEntry.name ? ownerEntry.name : undefined
        settlePush(
          pushManager.send('permission', 'Permission needed', `${agentName} wants to use: ${tool}`, { requestId, tool, sessionId: ownerSessionId || undefined, sessionName: ownerName }, 'permission'),
          `permission requested: ${tool}`,
          log,
        )
      }

      let closed = false

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        pendingPermissions.delete(requestId)
        // #5704: tear down the map entry + permission-induced subscription
        // refcount together (resolve / timeout-auto-deny / connection-close all
        // land here). Was a bare permissionSessionMap.delete that left the
        // auto-subscription dangling for the permission's lifetime + forever.
        tearDownRoute(requestId)
        // #2831: release the inactivity-timer pause, regardless of
        // whether we're cleaning up from a resolve, timeout, or abort.
        if (ownerSession && typeof ownerSession.notifyPermissionResolved === 'function') {
          ownerSession.notifyPermissionResolved(requestId)
        }
      }

      const onClose = () => {
        if (closed) return
        closed = true
        log.info(`Permission ${requestId} connection closed by client`)
        cleanup()
        // #8348: the hook went away with no answer (its turn died or it was
        // killed): the prompt ended undecided. A session that reported the turn's
        // death has already recorded this (`permission_expired`); the second call
        // finds nothing to record.
        recordPermissionEnded(requestId, 'expired')
      }

      req.on('aborted', onClose)
      res.on('close', onClose)

      const timer = setTimeout(() => {
        if (closed) return
        closed = true
        log.info(`Permission ${requestId} timed out, auto-denying`)
        cleanup()
        // #8348: nobody answered in time. The clients' own countdown shows this
        // as "Timed out"; record it so the transcript still does after a switch.
        recordPermissionEnded(requestId, 'expired')
        // #8529: say WHY. Without `reason` this body is byte-identical to a real
        // user deny, and permission-hook.sh told the model "Denied by user" about
        // a prompt nobody answered. `decision` stays 'deny' (fail closed), so a
        // hook that predates the field reads this exactly as it always did. Only
        // this timer sets it. Every other deny goes out through `resolve` below
        // with no reason: a human's, and also the daemon's own releases (an
        // abandoned turn, a destroyed session, shutdown), which the hook
        // therefore still words as a user deny.
        sendJson(res, 200, { decision: 'deny', reason: 'timeout' })
      }, PERMISSION_TTL_MS)

      pendingPermissions.set(requestId, {
        resolve: (decision) => {
          if (closed) return
          closed = true
          cleanup()
          log.info(`Permission ${requestId} resolved: ${decision}`)
          sendJson(res, 200, { decision })
        },
        timer,
        // #7968: stash the SAME floor verdict computed above so a reconnect
        // resend (resendPendingPermissions' legacy-HTTP branch) replays it
        // rather than re-deriving (or silently dropping) it.
        data: { requestId, tool, description, input: sanitizedInput, remainingMs: PERMISSION_TTL_MS, createdAt: Date.now(), floored, explicitConsent: false, nonDelegable: NOT_DELEGABLE_TOOLS.has(tool), ...(toolUseId ? { toolUseId } : {}) },
      })
      // Held: from here cleanup() releases the session's pause on every path.
      releaseOwnerPause = null
      } catch (err) {
        if (releaseOwnerPause) {
          try { releaseOwnerPause() } catch { /* the session is already gone */ }
        }
        // #5313 (WP-1.3): see the try at the top of this end callback.
        const message = err?.message || String(err)
        log.error(`POST /permission end handler threw: ${message}${err?.stack ? '\n' + err.stack : ''}`)
        // #5313 review — the recovery response can ITSELF throw if the original
        // failure was a torn-down socket (res.writeHead/res.end raising). Guard
        // it so the catch can't re-crash the daemon; nothing more we can do.
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Internal server error' })
          } else {
            res.end()
          }
        } catch { /* socket already torn down */ }
      }
    })
  }

  /**
   * #7004 — Handle POST /permission-floor from the hook script.
   *
   * WHY THIS EXISTS. `hooks/permission-hook.sh` decides `auto` and `acceptEdits`
   * ITSELF, in shell, and never reaches `permission-manager.js` — so the
   * protected-path / secret-read floor that #6794/#6803 put in front of every
   * lenient-mode short-circuit did not exist for the hook-routed providers
   * (claude-tui and cli-session). Under `auto` /
   * `acceptEdits` those sessions read `.env` / `id_rsa` and wrote into `.git`/
   * `.claude` with no prompt.
   *
   * The floor is non-trivial path logic (lexical + symlink component-walk,
   * fail-closed), so reimplementing it in bash would guarantee drift. Instead the
   * hook asks the daemon: this route answers the ONE question the shell cannot,
   * `{ floor: true | false }`, using the shared {@link isFlooredTarget}. The hook
   * treats ONLY an explicit `floor:false` as clearance to short-circuit;
   * everything else (floored, 4xx, 429, 5xx, an unparseable body, an unreachable
   * daemon) routes the call to a real prompt. So every failure mode here degrades
   * to "the user is asked", never to "silently allowed".
   *
   * Deliberately NOT a permission request: it creates no pending entry, mints no
   * requestId, broadcasts nothing and sends no push. It is a read-only predicate
   * over a path the caller already supplied, gated on the same per-session hook
   * secret as `POST /permission` (see docs/security/bearer-token-authority.md §5).
   */
  function handlePermissionFloorCheck(req, res) {
    // Rate limit by source IP — see getRateLimitKey's note on the cloudflared
    // loopback peer in handlePermissionRequest above. A 429 answers `floor:true`
    // so a limited caller still fails CLOSED (prompt), never open.
    const socketIp = req.socket?.remoteAddress || ''
    const clientIp = getRateLimitKey(socketIp, req)
    const { allowed, retryAfterMs } = _httpFloorLimiter.check(clientIp)
    if (!allowed) {
      log.warn(`Rate limited POST /permission-floor from ${clientIp}`)
      sendJson(res, 429, { error: 'rate limited', floor: true, retryAfterMs }, { 'Retry-After': Math.ceil(retryAfterMs / 1000) })
      return
    }

    if (!_validateHookAuth(req, res)) {
      log.warn('Rejected unauthenticated POST /permission-floor')
      return
    }

    // Capped, byte-accurate body read — same shape as the other three capped
    // readers (#5433); the oversize response carries `floor: true`.
    req.setEncoding('utf8')
    let body = ''
    let bodyBytes = 0
    let oversized = false
    let streamFailed = false
    req.on('data', (chunk) => {
      if (oversized || streamFailed) return
      bodyBytes += Buffer.byteLength(chunk, 'utf8')
      if (bodyBytes > MAX_FLOOR_BODY) {
        oversized = true
        sendOversizeResponse(req, res, { floor: true })
        return
      }
      body += chunk
    })
    // #7020 — a client that aborts mid-body emits 'error' on the request stream,
    // and an 'error' with NO listener is an unhandled 'error' event (it rethrows,
    // escaping to uncaughtException). mailbox-route.js and github-webhook.js both
    // attach one; match that. Answers `floor: true` so even a torn-down request
    // fails CLOSED, and flags the read so a late 'end' cannot double-respond.
    //
    // No post-'end' guard is needed here (unlike /permission's, which has one):
    // this route's 'end' handler answers SYNCHRONOUSLY on every branch — 200,
    // the 400 on an unparseable body, or the 500 from its catch — so once it has
    // run `res.headersSent` is already true and a later 'error' takes the
    // `res.end()` no-op arm. There is no deferred-response window to protect.
    req.on('error', (err) => {
      streamFailed = true
      log.warn(`POST /permission-floor request stream error: ${err?.message || err}`)
      try {
        if (!res.headersSent) sendJson(res, 400, { floor: true })
        else res.end()
      } catch { /* socket already torn down */ }
    })
    req.on('end', () => {
      // #5313 (WP-1.3): this fires on a later tick, so a throw here escapes the
      // route wrapper straight to uncaughtException. Contain it — and answer
      // `floor: true` so even a crash-path response fails closed.
      try {
        if (oversized || streamFailed) return

        let hookData
        try {
          hookData = JSON.parse(body)
        } catch {
          sendJson(res, 400, { floor: true })
          return
        }

        // The cwd basis must match the in-process path's (`PermissionManager`'s
        // `cwd: this.cwd`), so resolve the OWNING session from the presented hook
        // secret — the same lookup handlePermissionRequest uses for the #2831
        // inactivity pause and the #2832 session mapping.
        const authHeader = (req.headers && req.headers['authorization']) || ''
        const hookToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
        const ownerLookup = (hookToken && typeof findSessionByHookSecret === 'function')
          ? findSessionByHookSecret(hookToken)
          : null
        const sessionCwd = ownerLookup?.session?.cwd ?? null

        // The hook's acceptEdits branch asks for the session-directory rule too
        // (`floor_forces_prompt session` in permission-hook.sh, which spells the
        // same header and value). The header can only add a reason to prompt,
        // never remove one.
        const sessionScope = req.headers?.['x-chroxy-floor-scope'] === 'session'
        const { floor, reason } = evaluateHookFloorRequest(hookData, sessionCwd, { sessionScope })
        if (floor) {
          // Security-relevant and RARE (a protected/secret target under a lenient
          // mode), so info-level: this is the line that explains a prompt the user
          // did not expect in auto mode. The tool name is safe to log; the path is
          // not logged here (the prompt that follows carries a redacted description).
          log.info(`Permission floor forces a prompt for ${hookData?.tool_name || 'unknown tool'} (${reason})`)
        } else {
          // One per tool call — debug only.
          log.debug(`Permission floor clear for ${hookData.tool_name}`)
        }
        sendJson(res, 200, { floor })
      } catch (err) {
        const message = err?.message || String(err)
        log.error(`POST /permission-floor end handler threw: ${message}${err?.stack ? '\n' + err.stack : ''}`)
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Internal server error', floor: true })
          } else {
            res.end()
          }
        } catch { /* socket already torn down */ }
      }
    })
  }

  /** Handle POST /permission-response from iOS notification actions (HTTP fallback) */
  function handlePermissionResponseHttp(req, res) {
    if (!validateBearerAuth(req, res)) {
      log.warn('Rejected unauthenticated POST /permission-response')
      return
    }

    // Look up whether the presented Bearer token is bound to a specific
    // session via pairing. If it is, the caller may ONLY respond to
    // permission requests belonging to that bound session. Without this,
    // a session-bound pairing token could approve/deny permission
    // requests from other sessions via the HTTP fallback — discovered
    // in the 2026-04-11 production readiness audit (blocker 5). The
    // 616aeaf62 / 2c0ac7d2d session-binding sweep missed the HTTP path.
    const authHeader = (req.headers && req.headers['authorization']) || ''
    const presentedToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    const callerBoundSessionId = (pairingManager && presentedToken)
      ? pairingManager.getSessionIdForToken(presentedToken)
      : null

    // SECURITY (swarm-audit): reject an UNBOUND PAIRING token — a pairing-ISSUED
    // token with no bound session, e.g. one a device obtained from the auto-
    // refreshing linking-mode QR, which is handed out PRE host-approval. Such a
    // token resolves to callerBoundSessionId=null, which the resolver treats as
    // unrestricted, so without this guard it could answer ANY session's permission
    // over this HTTP fallback. This PRESERVES the #5373 "invariant G": the PRIMARY
    // API token is NOT a pairing token (isSessionTokenValid=false) so it keeps full
    // HTTP authority, and bound pairing tokens are binding-checked by the resolver
    // below — only unbound *pairing* tokens are rejected. The typeof guard keeps
    // single-token / partial-pairingManager modes working (no isSessionTokenValid →
    // treated as the primary token, i.e. not rejected).
    const tokenIsPairingToken = !!(
      pairingManager &&
      typeof pairingManager.isSessionTokenValid === 'function' &&
      presentedToken &&
      pairingManager.isSessionTokenValid(presentedToken)
    )
    if (tokenIsPairingToken && callerBoundSessionId == null) {
      log.warn('Rejected HTTP /permission-response: an unbound pairing token cannot answer permission requests')
      sendJson(res, 403, { error: 'unbound token cannot answer cross-session permissions' })
      return
    }

    // Captured now, checked again when the body has arrived (bearer-recheck.js).
    const bearer = captureBearer(req)

    const MAX_BODY = 4096
    // utf8 decoding + byte-accurate cap, checked BEFORE append — see
    // handlePermissionRequest above; the three capped readers stay in lockstep.
    req.setEncoding('utf8')
    let body = ''
    let bodyBytes = 0
    let oversized = false
    req.on('data', (chunk) => {
      if (oversized) return
      bodyBytes += Buffer.byteLength(chunk, 'utf8')
      if (bodyBytes > MAX_BODY) {
        oversized = true
        // #5433: same shared rejection as handlePermissionRequest /
        // /api/events — this site already responded before teardown, but the
        // helper also stops consumption (pause + listener removal, so an
        // attacker can't keep streaming into a live connection) and closes
        // the socket after the 413 flushes (Connection: close). It contains
        // torn-down-socket throws internally (#5389 guard preserved).
        sendOversizeResponse(req, res, { error: 'body too large' })
        return
      }
      body += chunk
    })
    req.on('end', () => {
      // #5313 (WP-1.3): same crash shape as handlePermissionRequest's end
      // callback — fires on a later tick, escapes the route wrapper, and an
      // uncaught throw (res.writeHead on a torn-down socket, getSessionManager
      // / respondToPermission / broadcast downstream) crashes the daemon.
      // Wrap the whole body; the inner JSON.parse guard is preserved.
      try {
      if (oversized) return

      // A bearer is checked again once the body has arrived: nothing below runs
      // for a credential that ended while the body was in flight.
      if (!bearerStillValid(bearer)) {
        sendJson(res, 403, { error: 'unauthorized' })
        return
      }

      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        sendJson(res, 400, { error: 'invalid JSON' })
        return
      }

      const { requestId, decision } = parsed
      if (!requestId || typeof requestId !== 'string') {
        sendJson(res, 400, { error: 'missing requestId' })
        return
      }

      const validDecisions = ['allow', 'deny', 'allowAlways']
      if (!validDecisions.includes(decision)) {
        sendJson(res, 400, { error: `invalid decision, must be one of: ${validDecisions.join(', ')}` })
        return
      }

      // #5373: delegate the binding check + SDK-vs-legacy dispatch + audit to
      // the shared resolver. clientId 'http' distinguishes these from auto-deny
      // entries (clientId=null) in forensic queries. HTTP passes NO dispatch
      // fallback — it has no per-connection activeSessionId, so the dispatch
      // session is the raw mapping only (unchanged from the prior inline code).
      // #6773: forward an optional free-text deny reason (the WS path's msg.reason
      // analog) so an HTTP caller can also steer a denial. buildDenyMessage bounds
      // + redacts it and ignores it on a non-deny; a missing field is a no-op.
      const result = permissionResolver.resolve(requestId, decision, callerBoundSessionId, { clientId: 'http', reason: parsed.reason, scope: parsed.scope })
      switch (result.kind) {
        case 'binding_mismatch': {
          // For a bound caller the requestId MUST be explicitly mapped to that
          // session (no fallback bypass — the #2806 residual, enforced in the
          // resolver). Reject cross-session responses with the unified payload.
          log.warn(`HTTP /permission-response rejected: token bound to ${result.boundSessionId} tried to respond to ${requestId}`)
          // Issue #2912: enrich the HTTP body with the same fields as the WS
          // SESSION_TOKEN_MISMATCH payload so clients handle both surfaces
          // identically (legacy `error` key preserved for old clients).
          const unified = buildSessionTokenMismatchPayload({
            sessionManager: getSessionManager(),
            boundSessionId: result.boundSessionId,
            message: 'not authorized for this permission request',
          })
          sendJson(res, 403, { error: unified.message, ...unified })
          return
        }
        case 'resolved': {
          // #3048: the SDK branch's broadcast is handled by the unified pipeline
          // (PermissionManager → SdkSession → SessionManager → broadcast). The
          // legacy branch has no PermissionManager, so it keeps the inline
          // broadcast (#2905) — sessionId included only when the request was mapped.
          const effectiveDecision = result.decision ?? decision
          const legacyBroadcast = buildLegacyResolvedBroadcast(result, requestId, effectiveDecision)
          if (legacyBroadcast) broadcastFn(legacyBroadcast.frame, legacyBroadcast.filter)
          // #6771 — an allowAlways over the HTTP fallback (iOS notification
          // action) just persisted a durable project rule on the in-process
          // session. Broadcast the updated rule sets so clients' rules surfaces
          // refresh, mirroring the WS handler (settings-handlers.js).
          if (effectiveDecision === 'allowAlways' && result.via === 'sdk' && result.sessionId) {
            const rulesSession = getSessionManager()?.getSession?.(result.sessionId)?.session
            if (rulesSession && typeof rulesSession.getPersistentPermissionRules === 'function') {
              broadcastFn({
                type: 'permission_rules_updated',
                sessionId: result.sessionId,
                rules: typeof rulesSession.getPermissionRules === 'function' ? rulesSession.getPermissionRules() : [],
                persistentRules: rulesSession.getPersistentPermissionRules(),
              })
            }
          }
          log.info(`Permission ${requestId} resolved via HTTP: ${decision} (${result.via})`)
          sendJson(res, 200, { ok: true })
          return
        }
        case 'expired':
          // UX landmine #5: auto-denied (timed out) before the user tapped the
          // notification — tell the app so it shows "expired", not "approved".
          log.info(`Permission ${requestId} already expired when HTTP response arrived (SDK)`)
          sendJson(res, 410, { error: 'expired', message: 'This permission request has already expired or been resolved' })
          return
        case 'not_found':
        default:
          sendJson(res, 404, { error: 'unknown or expired requestId' })
          return
      }
      } catch (err) {
        // #5313 (WP-1.3): see the try at the top of this end callback.
        const message = err?.message || String(err)
        log.error(`POST /permission-response end handler threw: ${message}${err?.stack ? '\n' + err.stack : ''}`)
        // #5313 review — guard the recovery response so a torn-down-socket
        // throw in writeHead/end can't re-crash the daemon from the catch.
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Internal server error' })
          } else {
            res.end()
          }
        } catch { /* socket already torn down */ }
      }
    })
  }

  /**
   * Re-send pending permission requests to a client.
   *
   * Two callers, ONE implementation (#8328 — a second copy of this loop is how
   * the SDK and hook branches drifted apart before):
   *  - connect/reconnect (`ws-history.js` post-auth): no filter, every pending
   *    permission on every session;
   *  - a session replay (`finishReplay`, via `{ sessionId }`): only the
   *    permissions the replayed session is blocked on. `permission_request` is
   *    in `builtinTransient`, so it is never in history, and a full-rebuild
   *    replay swap (`switch_session` forceFull, `subscribe_sessions`) drops the
   *    prompt card the client appended live. The re-send is what puts it back.
   *
   * A duplicate delivery is safe by construction: both clients update an
   * existing prompt in place by `requestId` rather than appending a second card.
   *
   * A session-bound client (`client.boundSessionId != null`) is re-sent only its
   * own session's pending permissions, on both the unfiltered and the filtered
   * call; an unbound client is unaffected.
   *
   * @param {WebSocket} ws
   * @param {Object} [client] - Optional client descriptor for diagnostic logging (#2832)
   * @param {Object} [opts]
   * @param {string} [opts.sessionId] - Restrict the re-send to this session. A
   *   hook-held (legacy HTTP) permission with NO known owner is never sent by a
   *   filtered call: it cannot be shown to be this session's, and sending it
   *   would drop another session's prompt into this one's transcript.
   * @param {string} [opts.excludeSessionId] - Skip this session's prompts
   *   (#9015). The connect handshake passes the session it is about to replay:
   *   that replay's exit re-sends the session's pending permissions itself
   *   (`finishReplay`, AFTER `history_replay_end`, where a full-rebuild swap
   *   cannot drop it), so a second copy from here would be a duplicate. A
   *   hook-held permission with NO known owner is not excluded: no replay will
   *   ever claim it, so this call stays the only path that can deliver it.
   */
  function resendPendingPermissions(ws, client, { sessionId: onlySessionId, excludeSessionId } = {}) {
    // A session-bound client (share-a-session pairing token, `boundSessionId`)
    // is re-sent only its own session's pending permissions. The bound id is
    // checked with the fail-safe `!= null` test (`isBoundClient`), so an
    // empty-string id counts as bound; a missing client descriptor (unit
    // fixtures that call the handler directly) is treated as unbound, as before.
    // An explicit `sessionId` filter that names a different session than the
    // binding narrows the result to nothing rather than widening it.
    const boundSessionId = client && isBoundClient(client) ? client.boundSessionId : null
    const isBound = boundSessionId != null
    if (isBound && onlySessionId && onlySessionId !== boundSessionId) return
    // SDK-mode: check all sessions for pending permissions
    const sm = getSessionManager()
    if (sm?._sessions instanceof Map) {
      for (const [sessionId, entry] of sm._sessions) {
        if (onlySessionId && sessionId !== onlySessionId) continue
        if (isBound && sessionId !== boundSessionId) continue
        const excluded = excludeSessionId != null && sessionId === excludeSessionId
        if (entry.session?._pendingPermissions instanceof Map) {
          for (const [requestId] of entry.session._pendingPermissions) {
            const permData = entry.session._lastPermissionData?.get(requestId)
            if (permData) {
              const elapsed = Math.max(0, Date.now() - (permData.createdAt ?? Date.now()))
              const ttl = permData.remainingMs ?? PERMISSION_TTL_MS
              const remainingMs = Math.min(ttl, Math.max(0, ttl - elapsed))
              if (remainingMs <= 0) {
                log.debug(`Skipping expired permission ${requestId}`)
                continue
              }
              log.info(`Re-sending pending permission ${requestId} to reconnected client (${Math.round(remainingMs / 1000)}s remaining)`)
              // Diagnostic correlation log for #2832 — grep by requestId
              // to see whether the recipient's boundSessionId matches the
              // origin session recorded at [session-binding-create]. Gated
              // at debug level (#2854) to avoid spamming prod logs on every
              // post-auth reconnection — enable with `LOG_LEVEL=debug`.
              if (client) {
                log.debug(`[session-binding-resend] permission ${requestId} resent to client ${client.id} (sessionId=${sessionId}, activeSession=${client.activeSessionId ?? 'none'}, boundSession=${client.boundSessionId ?? 'none'})`)
              } else {
                log.debug(`[session-binding-resend] permission ${requestId} resent (sessionId=${sessionId}, client=unknown)`)
              }
              // #4798: prefer the auto-subscribing helper so re-sending a
              // pending permission also seeds subscribedSessionIds on
              // eligible clients — matches the dispatch-time behaviour and
              // keeps the settings-handler subscription guard symmetric
              // across the reconnect path. The bare Map.set fallback covers
              // unit-test fixtures that construct the handler directly.
              //
              // #8328: a FILTERED call (a session replay) must not re-register a
              // route that already exists. `registerPermissionRoute` re-subscribes
              // EVERY eligible client on each call but seeds the #5704 refcount
              // only on the first registration, so a client that deliberately
              // unsubscribed after dispatch would be silently re-subscribed with
              // no refcount, then treated as an explicit subscription and never
              // torn down. The unfiltered connect-time call keeps its behaviour.
              if (onlySessionId && permissionSessionMap.has(requestId)) {
                // route already registered at dispatch/connect — leave it alone
              } else if (typeof registerPermissionRoute === 'function') {
                registerPermissionRoute(requestId, sessionId)
              } else {
                permissionSessionMap.set(requestId, sessionId)
              }
              // #9015: the excluded session's replay owns the FRAME, but the
              // route registration / auto-subscribe above is connect-time
              // bookkeeping the replay-exit resend skips for an already-routed
              // request (#8328). Dropping it left the client unsubscribed, so
              // the app's bootstrap `subscribe_sessions` replayed (and re-sent) again.
              if (excluded) continue
              // #6054: buildPermissionRequestMessage throws on field drift (the
              // intended #6031 fail-loud guard). Isolate it per-permission so one
              // malformed pending entry can't abort the loop and strand the
              // remaining valid prompts for this reconnecting client.
              try {
                sendFn(ws, buildPermissionRequestMessage({
                  requestId: permData.requestId ?? requestId,
                  tool: permData.tool,
                  description: permData.description,
                  input: permData.input,
                  remainingMs,
                  sessionId,
                  // #7968: replay the floor verdict permission-manager.js
                  // stashed on this SAME _lastPermissionData entry — never
                  // re-derived here (the resend path has no tool input to
                  // re-evaluate against; the entry already carries the answer).
                  // Fail-closed: a stash with no verdict replays as floored.
                  floored: permData.floored !== false,
                  explicitConsent: permData.explicitConsent,
                  nonDelegable: permData.nonDelegable,
                }))
              } catch (err) {
                log.warn(`Skipping malformed pending permission ${requestId} on resend: ${err?.message ?? err}`)
                continue
              }
            }
          }
        }
      }
    }

    // Legacy HTTP-held permissions
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.data) {
        // #8328: the owning session, recorded at dispatch (`registerPermissionRoute`
        // keyed by the hook secret's session). Undefined for a request the daemon
        // could not attribute.
        const ownerSessionId = permissionSessionMap.get(requestId)
        if (onlySessionId && ownerSessionId !== onlySessionId) continue
        // A bound client gets only the entries owned by its bound session; an
        // ownerless entry cannot be shown to be that session's, so it is skipped.
        if (isBound && ownerSessionId !== boundSessionId) continue
        const excluded = excludeSessionId != null && ownerSessionId === excludeSessionId
        const elapsed = Math.max(0, Date.now() - (pending.data.createdAt ?? Date.now()))
        const ttl = pending.data.remainingMs ?? PERMISSION_TTL_MS
        const remainingMs = Math.min(ttl, Math.max(0, ttl - elapsed))
        if (remainingMs <= 0) {
          log.debug(`Skipping expired legacy permission ${requestId}`)
          continue
        }
        // #9015: same as the SDK branch — the replay owns the FRAME, but the
        // connect-time route registration / auto-subscribe stays here. Without
        // it the client is never subscribed to the session, and the app's
        // bootstrap `subscribe_sessions` treats it as new and replays (and
        // re-sends) again.
        if (excluded) {
          if (typeof registerPermissionRoute === 'function') {
            registerPermissionRoute(requestId, ownerSessionId)
          } else {
            permissionSessionMap.set(requestId, ownerSessionId)
          }
          continue
        }
        log.info(`Re-sending pending legacy permission ${requestId} to reconnected client (${Math.round(remainingMs / 1000)}s remaining)`)
        // Gated at debug level (#2854) — see comment above.
        if (client) {
          log.debug(`[session-binding-resend] legacy permission ${requestId} resent to client ${client.id} (activeSession=${client.activeSessionId ?? 'none'}, boundSession=${client.boundSessionId ?? 'none'})`)
        } else {
          log.debug(`[session-binding-resend] legacy permission ${requestId} resent (client=unknown)`)
        }
        // #6054: isolate the per-permission build+send so a single drifted
        // legacy entry can't abort the loop (see SDK path above).
        try {
          sendFn(ws, buildPermissionRequestMessage({
            requestId: pending.data.requestId ?? requestId,
            tool: pending.data.tool,
            description: pending.data.description,
            input: pending.data.input,
            remainingMs,
            // #8328: route the prompt to the session that asked, exactly as the
            // dispatch-time broadcast does (`sessionId: ownerSessionId || undefined`
            // above). It was omitted here, so a hook permission for a background
            // session re-sent on connect landed in whichever session the client
            // was viewing. The builder leaves the field absent (not null) when
            // undefined — an unattributable request keeps the active-session
            // fallback, same as at dispatch.
            sessionId: ownerSessionId || undefined,
            // #7968: replay the floor verdict stashed on pending.data at
            // creation time (handlePermissionRequest above) — never re-derived.
            // Fail-closed: a stash with no verdict replays as floored.
            floored: pending.data.floored !== false,
            explicitConsent: pending.data.explicitConsent,
            nonDelegable: pending.data.nonDelegable,
            // #8357: the pairing id stashed at creation, replayed verbatim.
            toolUseId: typeof pending.data.toolUseId === 'string' ? pending.data.toolUseId : undefined,
          }))
        } catch (err) {
          log.warn(`Skipping malformed pending legacy permission ${requestId} on resend: ${err?.message ?? err}`)
          continue
        }
      }
    }
  }

  /**
   * #7379 — release a pending HTTP-hook permission whose asker is gone.
   *
   * Called when a session reports (via `permission_expired`) that the turn a
   * prompt belonged to has died. The daemon cannot rely on the hook dying to
   * learn this: since #7606 `killProcessTree` does signal the hook's
   * `bash permission-hook.sh` -> `curl --max-time ...` grandchildren on a
   * respawn/destroy, but on a crash nothing runs at all. So the socket can stay
   * open, `req 'aborted'` / `res 'close'` never fire, and the entry sits there
   * with time left on its clock until `resendPendingPermissions` hands it to
   * the next client that connects — a live Allow button for a turn that no
   * longer exists (#7335 all over again, one reconnect later).
   *
   * Resolves as DENY, which is both the fail-closed default and the truth: the
   * request can no longer be honoured by anyone. The shared `cleanup()` then
   * deletes the map entry, tears down the permission-induced subscription, and
   * releases the session's inactivity pause.
   *
   * Quiet and idempotent when the entry is already gone — that is the NORMAL
   * case whenever the hook's socket did close on its own, and this is called on
   * every `permission_expired`, including the SDK path whose prompts never live
   * in this map at all. Returns whether it actually released something so
   * callers can log meaningfully.
   */
  function releaseAbandonedPermission(requestId, sessionId = null) {
    if (!requestId) return false
    const pending = pendingPermissions.get(requestId)
    if (!pending) return false
    // Ownership guard. Not reachable today — ids are minted per-request here
    // (`perm-${randomUUID()}`) and registered against their owner via the
    // hook-secret lookup, and the SDK's `perm-<nonce>-<n>-<ts>` format cannot
    // collide — but this releases a permission on behalf of a session, and
    // "the caller passed the right id" is exactly the invariant a future
    // emitter breaks silently. One line, checked against the route map rather
    // than assumed.
    if (sessionId && permissionSessionMap.has(requestId) && permissionSessionMap.get(requestId) !== sessionId) {
      log.warn(`Refusing to release permission ${requestId}: owned by session ${permissionSessionMap.get(requestId)}, not ${sessionId}`)
      return false
    }
    log.info(`Releasing permission ${requestId}: the turn that raised it is gone (#7379)`)
    try {
      pending.resolve('deny')
    } catch (err) {
      // cleanup() runs BEFORE the response write inside resolve(), so the entry
      // IS released even when writing to a torn-down socket throws. Same
      // rationale as drainSessionPermissions — debug, not warn.
      log.debug(`Permission ${requestId} released, but the deny response write failed (socket likely gone): ${err?.message || err}`)
    }
    return true
  }

  /** Resolve a pending permission request */
  function resolvePermission(requestId, decision) {
    const pending = pendingPermissions.get(requestId)
    if (pending) {
      pending.resolve(decision)
    } else {
      log.warn(`No pending permission for ${requestId}`)
    }
  }

  /**
   * #5731 T7: auto-deny + clear any pending HTTP-hook permissions belonging to
   * a single session. Called when that session is destroyed. Without it, the
   * hook's POST /permission stays parked on a held response with a 5-min
   * auto-deny timer: the tool call blocks for the full timeout, then the timer
   * fires against a session that no longer exists, and the held `res` +
   * resolve closure leak until then. `resolve('deny')` runs the shared
   * cleanup() (clears the timer, deletes both maps, sends the deny response,
   * releases the #2831 inactivity-pause). Collect the ids first so the
   * resolve→cleanup→delete doesn't mutate permissionSessionMap mid-iteration.
   * @param {string} sessionId
   * @returns {number} how many pending permissions were drained
   */
  function drainSessionPermissions(sessionId) {
    if (!sessionId) return 0
    const toDeny = []
    for (const [requestId, sid] of permissionSessionMap) {
      if (sid === sessionId) toDeny.push(requestId)
    }
    let drained = 0
    for (const requestId of toDeny) {
      const pending = pendingPermissions.get(requestId)
      if (!pending) continue
      // Count before resolving: resolve() runs cleanup() (clears the timer +
      // deletes both maps + releases the inactivity pause) FIRST and only then
      // writes the HTTP deny response. So even if that response write throws on
      // an already torn-down socket, the entry IS drained — the leak is gone.
      // Treat such a throw as a debug-level note (the drain succeeded; only the
      // best-effort response write failed) rather than a misleading warning on
      // a mass session-destroy. A pending entry is never already-closed here:
      // cleanup() deletes it from pendingPermissions, so a closed one wouldn't
      // be in the map for us to fetch.
      drained++
      try {
        pending.resolve('deny')
      } catch (err) {
        log.debug(`Pending permission ${requestId} drained for destroyed session ${sessionId}, but the deny response write failed (socket likely gone): ${err?.message || err}`)
      }
    }
    if (drained > 0) {
      log.info(`Drained ${drained} pending HTTP permission(s) for destroyed session ${sessionId}`)
    }
    return drained
  }

  /** Clean up: auto-deny all pending permissions */
  function destroy() {
    for (const [, pending] of pendingPermissions) {
      clearTimeout(pending.timer)
      try { pending.resolve('deny') } catch {}
    }
    pendingPermissions.clear()
    // #5704: each resolve('deny') above ran cleanup()→tearDownRoute(), so most
    // entries are already gone. Tear down any remainder (e.g. SDK-routed entries
    // with no HTTP pending) through the same hook so the subscription refcount
    // is released, not just the map — then clear to drop any helper-less leftovers.
    for (const requestId of [...permissionSessionMap.keys()]) {
      tearDownRoute(requestId)
    }
    permissionSessionMap.clear()
  }

  return {
    handlePermissionRequest,
    // #7004 — the floor probe the shell hook consults before its auto /
    // acceptEdits short-circuit (wired at POST /permission-floor).
    handlePermissionFloorCheck,
    handlePermissionResponseHttp,
    resendPendingPermissions,
    resolvePermission,
    releaseAbandonedPermission,
    drainSessionPermissions,
    destroy,
    // #3996: expose the HTTP-permission limiter so /diagnostics can include
    // its eviction stats alongside the three WsServer-owned limiters.
    // Read-only handle — callers must only invoke getEvictionStats() on it.
    _httpPermissionLimiter,
    // #7004 — same, for the /permission-floor limiter.
    _httpFloorLimiter,
  }
}

// Exported for testing
export { sanitizeToolInput, buildPermissionDescription }
