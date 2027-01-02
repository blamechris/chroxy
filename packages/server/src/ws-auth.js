/**
 * Authentication message handling and key exchange for WsServer.
 *
 * Extracted from ws-server.js _handleMessage to separate auth/encryption
 * concerns from message routing.
 */
import { createHash } from 'node:crypto'
import { createKeyPair, deriveSharedKey, deriveConnectionKey, signExchangeKey } from '@chroxy/store-core/crypto'
import { AuthSchema, KeyExchangeSchema, PairSchema, PairRequestSchema } from './ws-schemas.js'
import { createLogger, loggableValue } from './logger.js'
import { principalMessageType, sendRawTransport } from './principal-policy.js'
import { PRINCIPAL_BINDING_SENTINEL } from './principal-binding.js'
import { isLoopbackPeer } from './connection-locality.js'
import { metrics } from './metrics.js'
import { isPrincipalToken } from './principal-token.js'
import { principalAuditor } from './principal-audit.js'

const log = createLogger('ws')

/** Maximum number of IP entries tracked in the auth-failure rate-limit map.
 *  When the cap is reached the oldest entry is evicted before inserting. */
export const MAX_AUTH_FAILURE_ENTRIES = 10_000

/** #5555.3 — cap on the number of per-session history cursors honoured from a
 *  single `auth` message. A client only ever replays its bound/active session
 *  on connect, so a handful is the realistic case; this bound keeps a
 *  malformed/oversized map from inflating the post-auth path. */
export const MAX_HISTORY_CURSORS = 64

/** Lenient counter for benign pairing failures (already_used / expired).
 *
 *  These reasons are exempt from the strict brute-force `authFailures` bucket
 *  (#2917): legitimate users rescanning a consumed QR code must not be locked
 *  out. However a malicious client holding a known consumed pairing ID could
 *  still hammer the server during the 60s consumed-ID TTL window.
 *
 *  This separate bucket caps that abuse without ever firing on a legitimate
 *  rescan loop. The threshold (50 attempts in a 60s rolling window) is many
 *  orders of magnitude above what a human bouncing the scanner could produce
 *  (a real user typically rescans 2-6 times). When breached we impose a short
 *  30s temp block and respond with `pair_fail reason: rate_limited`.
 *
 *  Critically, this counter is NEVER merged with the strict `authFailures`
 *  bucket — they have different thresholds and a benign breach must not
 *  disable real auth rate limiting for the same IP. */
export const BENIGN_PAIR_THRESHOLD = 50
export const BENIGN_PAIR_WINDOW_MS = 60_000
export const BENIGN_PAIR_BLOCK_MS = 30_000

/** Evict the oldest entry from a Map if it has reached the size cap. */
function evictOldestIfFull(map) {
  if (map.size >= MAX_AUTH_FAILURE_ENTRIES) {
    const oldestKey = map.keys().next().value
    map.delete(oldestKey)
  }
}

/**
 * Record a benign pairing attempt against the lenient bucket and return
 * whether the caller should now block the client.
 *
 * Each entry is `{ count, windowStart, blockedUntil }`. The window is rolling
 * — when the current attempt arrives more than `BENIGN_PAIR_WINDOW_MS` after
 * `windowStart`, the count resets and the window slides forward. If the count
 * within the live window crosses `BENIGN_PAIR_THRESHOLD`, we set
 * `blockedUntil = now + BENIGN_PAIR_BLOCK_MS` and return true.
 *
 * On block-arm we also slide the rolling window forward (reset windowStart,
 * count=0) so an attacker cannot chain back-to-back blocks. Without this, a
 * breach at t=1s blocks until t=31s; the very first post-block attempt at
 * t=31s would still see count=51 (>threshold) inside a window that does not
 * expire until t=61s, and would immediately re-arm another 30s block. The
 * reset guarantees the lockout is exactly BENIGN_PAIR_BLOCK_MS followed by a
 * fresh threshold budget.
 *
 * @param {Map} map - benignPairAttempts map
 * @param {string} key - rateLimitKey (CF-Connecting-IP or socketIp)
 * @param {number} now - Date.now()
 * @returns {boolean} true if the caller should now respond with rate_limited
 */
export function recordBenignPairAttempt(map, key, now) {
  let entry = map.get(key)
  if (!entry || now - entry.windowStart > BENIGN_PAIR_WINDOW_MS) {
    if (!map.has(key)) evictOldestIfFull(map)
    entry = { count: 0, windowStart: now, blockedUntil: 0 }
    map.set(key, entry)
  }
  entry.count++
  if (entry.count > BENIGN_PAIR_THRESHOLD && entry.blockedUntil <= now) {
    entry.blockedUntil = now + BENIGN_PAIR_BLOCK_MS
    entry.windowStart = now
    entry.count = 0
    return true
  }
  return false
}


/**
 * Is this connection's upgrade a loopback peer with no proxy hint, at upgrade time AND
 * now? `client.loopbackAtUpgrade` is the verdict taken when the socket was upgraded;
 * the retained upgrade request is classified again here, so a hint that appears on the
 * retained request later still refuses. Fail closed: no retained request, no loopback.
 * @param {object} client
 * @returns {boolean}
 */
export function isLoopbackConnection(client) {
  return client?.loopbackAtUpgrade === true && isLoopbackPeer(client._upgradeReq)
}

/**
 * Resolve a presented token to a live agent principal, or null. The store compares the
 * token's hash with every stored hash in constant time. A valid principal token
 * presented from any peer that is not loopback is refused exactly like an invalid one:
 * the caller cannot tell the cases apart. The token is never logged.
 * @param {object} ctx
 * @param {object} client
 * @param {unknown} token
 * @returns {object|null}
 */
function resolvePrincipalCredential(ctx, client, token) {
  const store = ctx.principalStore
  if (!store || typeof token !== 'string') return null
  // Loopback FIRST for validation: a remote peer cannot reload the store.
  // Refusal auditing may inspect cached credential metadata without a reload;
  // invalid credentials and wrong-peer attempts receive the same opaque reply.
  if (!isLoopbackConnection(client)) return null
  return store.validate(token)
}

/**
 * Stamp a principal connection (contract section 3.1 item 1-2) BEFORE it is marked
 * authenticated or registered anywhere: `principal`, `isPrimaryToken = false` and the
 * fixed binding sentinel, which every host gate that branches on `boundSessionId` then
 * refuses. The sentinel is non-enumerable so a spread or a JSON dump of the record can
 * never carry it onto the wire.
 * @param {object} client
 * @param {{ principalId: string, label: string, tier: string, scope: string, constraints: object, expiresAt: number }} principal
 */
export function stampPrincipal(client, principal) {
  client.principal = {
    principalId: principal.principalId,
    label: principal.label,
    tier: principal.tier,
    scope: principal.scope,
    constraints: principal.constraints,
    expiresAt: principal.expiresAt,
  }
  client.isPrimaryToken = false
  client.pairingCredential = null
  Object.defineProperty(client, 'boundSessionId', {
    value: PRINCIPAL_BINDING_SENTINEL, enumerable: false, writable: true, configurable: true,
  })
}

/**
 * Handle an auth message from an unauthenticated client.
 * Returns true if the message was consumed (caller should return).
 *
 * @param {object} ctx - Server context
 * @param {WebSocket} ws
 * @param {object} msg - The parsed message
 * @returns {boolean}
 */
export function handleAuthMessage(ctx, ws, msg) {
  const {
    clients, authRequired, isTokenValid,
    authFailures, send, onAuthSuccess,
    minProtocolVersion, serverProtocolVersion,
    pairingManager,
  } = ctx
  const client = clients.get(ws)
  if (!client || client.authenticated) return false
  if (msg.type !== 'auth') return false

  // Validate the envelope before any credential lookup or classification.
  const authParsed = AuthSchema.safeParse(msg)
  if (!authParsed.success) {
    send(ws, { type: 'auth_fail', reason: 'invalid_message' })
    ws.close()
    return true
  }
  const authData = authParsed.data

  // Only reserved-prefix credentials need classification before backoff.
  let tokenIsKnown = !authRequired
  if (!tokenIsKnown && isPrincipalToken(msg.token)) tokenIsKnown = isTokenValid(msg.token)
  const principalAttempt = !tokenIsKnown && isPrincipalToken(msg.token)
  const auditor = ctx.principalAuditor ?? principalAuditor
  const auditRefusal = (reason, known) => {
    if (!principalAttempt) return
    const principal = known ?? ctx.principalStore?.inspectCredential(msg.token, { reload: false })?.principal ?? null
    auditor.rejected(principal, { action: 'sign_in' }, reason)
  }

  const failures = principalAttempt ? ctx.principalAuthFailures : authFailures
  const address = client.rateLimitKey || client.socketIp
  // Token hashes stay in memory; one credential's backoff does not block its neighbours.
  const rateLimitKey = principalAttempt
    ? `${address}\u0000${createHash('sha256').update(msg.token).digest('hex').slice(0, 16)}`
    : address
  if (principalAttempt) client.principalTokenPresented = true

  // Check rate limit before processing auth.
  //
  // Must use client.rateLimitKey (CF-Connecting-IP when behind a Cloudflare
  // tunnel, socketIp otherwise) — NOT client.socketIp. Cloudflare tunnels
  // deliver every request with socketIp=127.0.0.1, so keying off socketIp
  // would lump every real caller into one shared bucket and let a single
  // unauthenticated attacker lock out every legitimate client by flooding
  // failed-auth attempts.
  //
  // See 88f54dc39 for the equivalent fix in the main WS rate limiter; this
  // call site was missed at the time.
  const failure = failures.get(rateLimitKey)
  if (failure && failure.blockedUntil > Date.now()) {
    if (principalAttempt) auditRefusal('rate_limited')
    else log.warn(`Auth rate-limited for ${rateLimitKey} (${failure.count} failures)`)
    send(ws, { type: 'auth_fail', reason: 'rate_limited' })
    ws.close()
    return true
  }

  // Backed-off credentials do not consume the address-wide attempt budget.
  if (principalAttempt && ctx.principalConnectionLimiter.check(address).allowed !== true) {
    auditRefusal('rate_limited')
    send(ws, { type: 'auth_fail', reason: 'rate_limited' })
    ws.close()
    return true
  }
  if (!principalAttempt && !tokenIsKnown) tokenIsKnown = isTokenValid(msg.token)

  // An agent principal is recognised ONLY here, ONLY when the token is not one of the
  // existing classes, and ONLY from a loopback peer. Resolved before anything else so the
  // success path stamps it before any state is touched.
  const principal = tokenIsKnown || !principalAttempt ? null : resolvePrincipalCredential(ctx, client, msg.token)

  if (tokenIsKnown || principal !== null) {
    if (principal !== null && [...clients].filter(([socket, c]) => socket.readyState === 1 && c.authenticated && c.principal?.principalId === principal.principalId).length >= 8) {
      auditRefusal('connection_limit', principal)
      send(ws, { type: 'auth_fail', reason: 'connection_limit' })
      ws.close()
      return true
    }
    // Refuse an unsupported protocol version BEFORE the connection is marked
    // authenticated, so a connection that is being closed never carries an
    // authenticated-but-unscoped state.
    const hasVersion = typeof msg.protocolVersion === 'number' && Number.isInteger(msg.protocolVersion)
    const clientVersion = hasVersion ? msg.protocolVersion : null

    if (clientVersion !== null && clientVersion < minProtocolVersion) {
      auditRefusal('unsupported_protocol', principal)
      send(ws, { type: 'auth_fail', reason: `unsupported protocol version ${clientVersion} (minimum: ${minProtocolVersion})` })
      ws.close()
      return true
    }

    // Scope and authenticate together (scope first), before anything else runs. A
    // principal's binding is the sentinel stamped above; no pairing scope applies.
    if (principal === null && !applySessionScope(client, pairingManager, msg.token)) {
      log.warn(`Auth refused for ${rateLimitKey}: token's session binding cannot be applied`)
      send(ws, { type: 'auth_fail', reason: 'session_unavailable' })
      ws.close()
      return true
    }
    if (principal !== null && auditor.signIn(principal).ok !== true) {
      auditRefusal('audit_unavailable', principal)
      send(ws, { type: 'auth_fail', reason: 'audit_unavailable' })
      ws.close()
      return true
    }
    if (principal !== null) stampPrincipal(client, principal)
    client.authenticated = true
    client.authTime = Date.now()
    // #6004 — remember the exact token this connection authed with so the
    // user-shell create gate can require it still be the CURRENT token (not a
    // grace/previous token after a rotation). In-memory only, for the
    // connection lifetime — the client already holds the E2E shared key, so
    // this is comparable exposure. Undefined in --no-auth (no token), where the
    // shell gate's current-token check is skipped (no TokenManager).
    // A principal token is never retained on the connection record.
    client.authToken = principal === null ? msg.token : undefined
    // A principal's loopback key is the same bucket local primary-token guessers fail into:
    // its success must not reset their backoff.
    if (principal === null) authFailures.delete(rateLimitKey)

    client.protocolVersion = clientVersion !== null
      ? Math.min(clientVersion, serverProtocolVersion)
      : minProtocolVersion

    if (principal !== null) {
      // The operator-authored label, never the connection's own claim: the principal's
      // self-description is attacker-influenceable text that humans would read.
      client.deviceInfo = { deviceId: null, deviceName: principal.label, deviceType: 'unknown', platform: 'agent' }
    } else if (msg.deviceInfo && typeof msg.deviceInfo === 'object') {
      client.deviceInfo = {
        deviceId: typeof msg.deviceInfo.deviceId === 'string' ? msg.deviceInfo.deviceId : null,
        deviceName: typeof msg.deviceInfo.deviceName === 'string' ? msg.deviceInfo.deviceName : null,
        deviceType: ['phone', 'tablet', 'desktop', 'unknown'].includes(msg.deviceInfo.deviceType) ? msg.deviceInfo.deviceType : 'unknown',
        platform: typeof msg.deviceInfo.platform === 'string' ? msg.deviceInfo.platform : 'unknown',
      }
    }

    // (Session scope for a pairing-issued token was applied above, together
    // with authentication.)

    // #5985b (epic #5982) — the WS analog of the HTTP-only
    // `_validatePrimaryBearerAuth`. The WS layer previously could not tell the
    // primary token from an unbound linking-mode pairing token (both have no
    // `boundSessionId`), so a high-privilege capability gated only on
    // "unbound" would admit a paired phone (swarm-audit finding C1). A token is
    // the PRIMARY class iff it is NOT a PairingManager-issued session token
    // (`isSessionTokenValid` is true for every pairing token — bound and
    // unbound — and false for the static/rotated primary). In no-auth mode every
    // local client is trusted as primary, matching `_validatePrimaryBearerAuth`'s
    // `!authRequired` short-circuit. The `pair`-message path never sets this, so
    // paired clients default to undefined (non-primary) — gates use strict
    // `=== true`. Consumed by the user-shell create + terminal_* gates.
    //
    // A principal is NEVER the primary class and holds no pairing credential: its stamps
    // (above) are final, so neither line below may touch them.
    if (principal === null) {
      const isPairingCredential = authRequired && !!pairingManager?.isSessionTokenValid(msg.token)
      client.isPrimaryToken = !isPairingCredential
      // Remember which stored credential this connection holds, so the connection
      // ends when that credential is removed (revoked, expired, evicted). The
      // primary token has its own lifecycle (rotation / revoke) and records none.
      client.pairingCredential = isPairingCredential ? msg.token : null
    }

    client.clientCapabilities = new Set(authData.capabilities ?? [])

    // #5555 (eager key exchange) — stash the client's ephemeral public key +
    // salt if it supplied BOTH in the auth message. sendPostAuthInfo (called
    // from onAuthSuccess) consumes these to derive the shared key inline and
    // returns the server's public key in auth_ok, skipping the discrete
    // `key_exchange` round trip. Both fields are required together; a client
    // that sends only one (or empty strings) is treated as not-eager and falls
    // through to the discrete handshake. The derivation is identical to the
    // discrete path (deriveSharedKey → deriveConnectionKey with the same salt
    // semantics) — only the transport timing changes.
    if (typeof authData.eagerPublicKey === 'string' && authData.eagerPublicKey &&
        typeof authData.eagerSalt === 'string' && authData.eagerSalt) {
      client.eagerKeyExchange = { publicKey: authData.eagerPublicKey, salt: authData.eagerSalt }
    }

    // #5555.3 (lastSeq delta replay) — stash the per-session history cursor map
    // so replayHistory (via sendPostAuthInfo → onAuthSuccess) can send only the
    // entries newer than the client's cursor. The schema already coerced it to
    // a { [sessionId]: nonNegativeInt } record; cap the honoured keys
    // defensively (MAX_HISTORY_CURSORS) so an oversized map can't bloat the
    // post-auth path. Absent → client.historyCursors stays undefined → full
    // replay (the backward-compatible default).
    if (authData.historyCursors && typeof authData.historyCursors === 'object') {
      const cursors = {}
      let n = 0
      for (const [sid, seq] of Object.entries(authData.historyCursors)) {
        if (n >= MAX_HISTORY_CURSORS) break
        if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
          cursors[sid] = seq
          n++
        }
      }
      if (n > 0) client.historyCursors = cursors
    }

    onAuthSuccess(ws, client)
    if (principal === null) log.info(`Client ${client.id} authenticated`)
    return true
  }

  // A live credential still cannot enter while activity logging is unavailable.
  // Cached metadata is inspected only for loopback principal attempts.
  if (principalAttempt && isLoopbackConnection(client) &&
      ctx.principalStore?.inspectCredential(msg.token, { reload: false })?.state === 'audit_unavailable') {
    auditRefusal('audit_unavailable')
    send(ws, { type: 'auth_fail', reason: 'audit_unavailable' })
    ws.close()
    return true
  }

  // Auth failure — track for rate limiting, keyed by rateLimitKey (the
  // trusted CF-Connecting-IP identity, not the TLS socket peer).
  const now = Date.now()
  const existing = failures.get(rateLimitKey) || { count: 0, firstFailure: now, blockedUntil: 0 }
  if (!failures.has(rateLimitKey)) evictOldestIfFull(failures)
  existing.count++
  const backoff = Math.min(1000 * Math.pow(2, existing.count - 1), 60_000)
  existing.blockedUntil = now + backoff
  failures.set(rateLimitKey, existing)
  metrics.inc('auth.failures')
  if (principalAttempt) {
    const reason = !isLoopbackConnection(client) ? 'wrong_peer' : (ctx.principalStore?.inspectCredential(msg.token, { reload: false })?.state ?? 'unknown')
    auditRefusal(reason)
  } else log.warn(`Auth failure from ${rateLimitKey} (attempt ${existing.count}, blocked for ${backoff}ms)`)
  send(ws, { type: 'auth_fail', reason: 'invalid_token' })
  ws.close()
  return true
}

/**
 * Apply the session scope carried by a pairing-issued token to a connection.
 * Shared by every path that authenticates a connection (token auth and pairing
 * redemption) so the scope is decided in exactly one place. A token with no
 * session binding (linking-mode pairing, primary token) leaves the connection
 * unscoped. Must run before `onAuthSuccess`, which builds the session list and
 * subscriptions from `client.boundSessionId`.
 *
 * When `expectedSessionId` is given (pairing redemption passes the session id
 * validatePairing reported), the token's binding must agree with it; on a
 * disagreement nothing is applied and false is returned so the caller refuses
 * the connection.
 */
function applySessionScope(client, pairingManager, token, expectedSessionId) {
  const fromToken = (pairingManager && token)
    ? (pairingManager.getSessionIdForToken(token) ?? null)
    : null
  if (expectedSessionId !== undefined && (expectedSessionId ?? null) !== fromToken) return false
  // A binding must name a session: a stored empty or non-string id cannot be
  // honoured as a scope (the WS gates read it as unscoped), so refuse.
  if (fromToken != null && (typeof fromToken !== 'string' || fromToken.length === 0)) return false
  if (fromToken != null) {
    client.boundSessionId = fromToken
  }
  return true
}

/**
 * Handle a pair message from an unauthenticated client.
 * Validates the pairing ID and issues a session token.
 * Returns true if the message was consumed (caller should return).
 *
 * @param {object} ctx - Server context (includes pairingManager)
 * @param {WebSocket} ws
 * @param {object} msg - The parsed message
 * @returns {boolean}
 */
export function handlePairMessage(ctx, ws, msg) {
  const {
    clients, pairingManager, send, onAuthSuccess,
    authFailures, benignPairAttempts, minProtocolVersion, serverProtocolVersion,
    activeSessionId,
  } = ctx
  const client = clients.get(ws)
  if (!client || client.authenticated) return false
  if (msg.type !== 'pair') return false
  if (!pairingManager) {
    send(ws, { type: 'pair_fail', reason: 'pairing_not_enabled' })
    ws.close()
    return true
  }

  // Validate pair message shape
  const pairParsed = PairSchema.safeParse(msg)
  if (!pairParsed.success) {
    send(ws, { type: 'pair_fail', reason: 'invalid_message' })
    ws.close()
    return true
  }
  const pairData = pairParsed.data

  // Check rate limit.
  //
  // Must use client.rateLimitKey (CF-Connecting-IP when behind a Cloudflare
  // tunnel) — NOT client.socketIp. Behind cloudflared every client has
  // socketIp=127.0.0.1, so keying pairing failures off socketIp lets one
  // attacker lock out every legitimate pairing attempt via the shared
  // bucket. Same pattern as handleAuthMessage above. 2026-04-11 audit
  // blocker 7 follow-up — Copilot caught this second site on PR #2805.
  const rateLimitKey = client.rateLimitKey || client.socketIp
  const failure = authFailures.get(rateLimitKey)
  if (failure && failure.blockedUntil > Date.now()) {
    log.warn(`Pair rate-limited for ${rateLimitKey} (${failure.count} failures)`)
    send(ws, { type: 'pair_fail', reason: 'rate_limited' })
    ws.close()
    return true
  }

  // Lenient rate limiter for benign already_used/expired hammering (#3019).
  // Independent from the strict authFailures bucket so its breach never
  // disables genuine brute-force protection for the same IP.
  const benignEntry = benignPairAttempts && benignPairAttempts.get(rateLimitKey)
  if (benignEntry && benignEntry.blockedUntil > Date.now()) {
    log.warn(`Pair lenient-rate-limited for ${rateLimitKey} (${benignEntry.count} benign attempts)`)
    send(ws, { type: 'pair_fail', reason: 'rate_limited' })
    ws.close()
    return true
  }

  // Refuse an unsupported protocol version BEFORE the code is redeemed (#9934).
  // validatePairing is not a lookup: it spends the one-shot code, mints and
  // persists a session token and rotates the on-screen QR. Any refusal that
  // depends only on the frame itself must therefore run first, so a client on
  // an old build gets pair_fail with the code still valid (it can update and
  // retry the same QR) and no token is left in the store that no device holds.
  // No code was evaluated, so neither rate-limit bucket is touched.
  const hasVersion = typeof msg.protocolVersion === 'number' && Number.isInteger(msg.protocolVersion)
  const clientVersion = hasVersion ? msg.protocolVersion : null
  if (clientVersion !== null && clientVersion < minProtocolVersion) {
    log.info(`Pair refused for ${rateLimitKey}: unsupported protocol version ${clientVersion} (minimum: ${minProtocolVersion}); pairing code not redeemed`)
    send(ws, { type: 'pair_fail', reason: `unsupported protocol version ${clientVersion} (minimum: ${minProtocolVersion})` })
    ws.close()
    return true
  }

  // Linking-mode default (#3079): WsServer's activeSessionId getter always
  // returns null, so the issued token is NOT auto-bound to a session. The QR
  // shown by the dashboard is a general "link this device" code; the app can
  // create or switch sessions freely on its own. Session-scoped pairings can
  // still be issued via a different code path (per-client boundSessionId) —
  // this signature keeps the parameter so future opt-in callers can pass a
  // real sessionId. See packages/server/src/ws-server.js:510 for the full
  // rationale.
  const result = pairingManager.validatePairing(msg.pairingId, activeSessionId || null)
  if (result.valid) {
    // Scope the connection to the session the issued token is bound to, before
    // it is marked authenticated and before onAuthSuccess builds the session
    // list and subscriptions. The scope validatePairing reported and the
    // token's own binding must agree; if they do not, refuse the connection.
    if (!applySessionScope(client, pairingManager, result.sessionToken, result.sessionId ?? null)) {
      log.error(`Pairing for client ${client.id} not completed: redemption result and issued token disagree on session`)
      try { pairingManager.revokeSessionToken?.(result.sessionToken) } catch { /* best effort */ }
      send(ws, { type: 'pair_fail', reason: 'pairing_unavailable' })
      ws.close()
      return true
    }

    client.authenticated = true
    client.authTime = Date.now()
    client.pairedWith = msg.pairingId
    authFailures.delete(rateLimitKey)
    if (benignPairAttempts) benignPairAttempts.delete(rateLimitKey)

    client.protocolVersion = clientVersion !== null
      ? Math.min(clientVersion, serverProtocolVersion)
      : minProtocolVersion

    if (msg.deviceInfo && typeof msg.deviceInfo === 'object') {
      client.deviceInfo = {
        deviceId: typeof msg.deviceInfo.deviceId === 'string' ? msg.deviceInfo.deviceId : null,
        deviceName: typeof msg.deviceInfo.deviceName === 'string' ? msg.deviceInfo.deviceName : null,
        deviceType: ['phone', 'tablet', 'desktop', 'unknown'].includes(msg.deviceInfo.deviceType) ? msg.deviceInfo.deviceType : 'unknown',
        platform: typeof msg.deviceInfo.platform === 'string' ? msg.deviceInfo.platform : 'unknown',
      }
    }

    client.clientCapabilities = new Set(pairData.capabilities ?? [])

    // Attach sessionToken so onAuthSuccess can include it in the auth_ok payload
    // (client stores this for future reconnections)
    client._sessionToken = result.sessionToken
    client.pairingCredential = result.sessionToken
    onAuthSuccess(ws, client)
    log.info(`Client ${client.id} paired via pairing ID`)
    return true
  }

  // Approval-gated id (#5513, epic #5509): a Discord-delivered pairing link
  // carries a flagged id that mints NO token. validatePairing consumed it
  // (single-use) and reported `requires_approval`. This is NOT a failure — it
  // is the intended routing: possession of the link is never sufficient; the
  // device must request pairing and the host must approve it (#5510). We reply
  // with a legible `pair_fail { reason: 'requires_approval' }` and close:
  //   - old clients surface the reason and clean up (no hang);
  //   - new dashboards detect the reason and transparently open the
  //     request-pair UX (RequestPairPanel), which issues a fresh `pair_request`
  //     on its own connection through the existing #5510 flow.
  // It does NOT count toward either rate-limit bucket — this is a normal,
  // expected redemption, not a brute-force or benign-hammer signal.
  if (result.reason === 'requires_approval') {
    log.info(`Gated pairing id redeemed from ${rateLimitKey} — routing to host approval (requires_approval)`)
    send(ws, { type: 'pair_fail', reason: 'requires_approval' })
    ws.close()
    return true
  }

  // Pairing failure — only increment the shared rate-limiter bucket for
  // genuine brute-force signals (invalid_pairing_id).
  //
  // `already_used` and `expired` are benign UX events: the client retried
  // with a stale or consumed QR code. Counting them toward the exponential
  // backoff budget locks out legitimate users who rescan a few times while
  // waiting for a fresh QR.  Only `invalid_pairing_id` warrants aggressive
  // rate limiting because it is the only reason that indicates a fresh
  // wrong code — the threat model for brute-force guessing.
  //
  // See #2917 for the full threat-model breakdown.
  const isBruteForceSignal = result.reason === 'invalid_pairing_id'
  if (isBruteForceSignal) {
    const now = Date.now()
    const existing = authFailures.get(rateLimitKey) || { count: 0, firstFailure: now, blockedUntil: 0 }
    if (!authFailures.has(rateLimitKey)) evictOldestIfFull(authFailures)
    existing.count++
    const backoff = Math.min(1000 * Math.pow(2, existing.count - 1), 60_000)
    existing.blockedUntil = now + backoff
    authFailures.set(rateLimitKey, existing)
    log.warn(`Pair failure from ${rateLimitKey}: ${result.reason} (attempt ${existing.count})`)
    send(ws, { type: 'pair_fail', reason: result.reason })
    ws.close()
    return true
  }

  // Benign failure (already_used / expired). Tally on the lenient bucket so a
  // single IP cannot hammer the server during the consumed-ID TTL window.
  // recordBenignPairAttempt returns true the moment the threshold is breached.
  if (benignPairAttempts) {
    const blockedNow = recordBenignPairAttempt(benignPairAttempts, rateLimitKey, Date.now())
    if (blockedNow) {
      log.warn(`Pair lenient-rate-limit triggered for ${rateLimitKey} after benign hammering`)
      send(ws, { type: 'pair_fail', reason: 'rate_limited' })
      ws.close()
      return true
    }
  }
  log.info(`Pair failure from ${rateLimitKey}: ${result.reason} (benign — not counted toward strict rate limit)`)
  send(ws, { type: 'pair_fail', reason: result.reason })
  ws.close()
  return true
}

/**
 * Handle a `pair_request` from an UNAUTHENTICATED client (#5510, epic #5509).
 *
 * Same exposure class as `handlePairMessage`: pre-auth, rate-limited (the
 * PairingManager queue enforces a global cap + per-request TTL + per-source rate
 * limit), and the connection is kept OPEN so the requester can later receive its
 * terminal `pair_result`.
 *
 * The verify code is generated SERVER-SIDE inside enqueuePendingRequest and only
 * ever travels server→requester (display) and server→host surfaces (compare).
 * The requester never echoes it back, so a mismatch is impossible by
 * construction. deviceName is attacker-controlled — capped at the schema and
 * relayed as plain text (never interpolated into a log format).
 *
 * Returns true if the message was consumed.
 *
 * @param {object} ctx - Server context (pairingManager, registerPairRequester,
 *   broadcastPairPending, send)
 * @param {WebSocket} ws
 * @param {object} msg
 * @returns {boolean}
 */
export function handlePairRequestMessage(ctx, ws, msg) {
  const {
    clients, pairingManager, send,
    registerPairRequester, broadcastPairPending,
  } = ctx
  const client = clients.get(ws)
  if (!client || client.authenticated) return false
  if (msg.type !== 'pair_request') return false

  if (!pairingManager) {
    send(ws, { type: 'pair_result', requestId: typeof msg?.requestId === 'string' ? msg.requestId : '', ok: false, reason: 'pairing_not_enabled' })
    ws.close()
    return true
  }

  // Validate shape.
  const parsed = PairRequestSchema.safeParse(msg)
  if (!parsed.success) {
    send(ws, { type: 'pair_result', requestId: typeof msg?.requestId === 'string' ? msg.requestId : '', ok: false, reason: 'invalid_message' })
    ws.close()
    return true
  }
  const data = parsed.data

  // Rate-limit key: CF-Connecting-IP behind the tunnel, else socket ip (same
  // rationale as handlePairMessage — keying off socketIp behind cloudflared lets
  // one source lock out everyone).
  const source = client.rateLimitKey || client.socketIp || ''

  const result = pairingManager.enqueuePendingRequest({
    requestId: data.requestId,
    deviceName: data.deviceName || '',
    source,
  })

  if (!result.ok) {
    // Bounded rejection (rate_limited / queue_full / duplicate_request). Do NOT
    // log deviceName (attacker-controlled). The connection closes — the
    // requester can retry with backoff / a fresh requestId.
    log.warn(`pair_request rejected for ${source}: ${result.reason}`)
    send(ws, { type: 'pair_result', requestId: data.requestId, ok: false, reason: result.reason })
    ws.close()
    return true
  }

  // Track the requester's open connection so approve/deny/expire can reach it.
  registerPairRequester(data.requestId, ws)

  // Tell the requester its code to display.
  send(ws, { type: 'pair_request_pending', requestId: data.requestId, verifyCode: result.verifyCode })

  // Fan the request out to host-level approval surfaces. deviceName relayed
  // verbatim (plain text); never logged.
  broadcastPairPending({
    type: 'pair_pending',
    requestId: data.requestId,
    deviceName: data.deviceName ? String(data.deviceName).slice(0, 64) : '',
    verifyCode: result.verifyCode,
    expiresAt: result.expiresAt,
  })

  // requestId is pre-auth attacker-controlled (the schema permits newlines /
  // control chars); JSON.stringify keeps it a single well-formed log record.
  log.info(`pair_request queued from ${source} (requestId ${JSON.stringify(data.requestId)})`)
  return true
}

/**
 * Handle key exchange for E2E encryption.
 * Returns true if the message was consumed (caller should return).
 *
 * @param {object} ctx - Server context
 * @param {WebSocket} ws
 * @param {object} msg
 * @returns {boolean}
 */
export function handleKeyExchange(ctx, ws, msg) {
  const { clients, flushPostAuthQueue, serverIdentity } = ctx
  const client = clients.get(ws)

  if (!client?.encryptionPending) return false

  if (msg.type === 'key_exchange') {
    clearTimeout(client._keyExchangeTimeout)

    // Check the salt requirement BEFORE schema validation. Since
    // KeyExchangeSchema now requires salt, the safeParse below would reject
    // old no-salt clients with a generic INVALID_MESSAGE. Hoisting the
    // salt-specific check up here lets us give clients a precise and
    // actionable KEY_EXCHANGE_SALT_REQUIRED error that names the exact
    // upgrade path.
    //
    // We still do a minimum shape check (type and a string publicKey) before
    // issuing the targeted error — if the payload isn't even a key_exchange,
    // fall through to the schema validator for the generic error.
    if (typeof msg.publicKey === 'string' && !msg.salt) {
      log.warn(`key_exchange from ${client.id} missing required 'salt' field; client likely predates 600612649 (chroxy >= v0.6.8). Rejecting to avoid nonce reuse on reconnect.`)
      try {
        sendRawTransport(ws, client, {
          type: 'error',
          code: 'KEY_EXCHANGE_SALT_REQUIRED',
          message: 'key_exchange requires a client-supplied salt. Please upgrade your Chroxy client to v0.6.8 or later.',
          details: 'key_exchange requires a client-supplied salt for per-connection key derivation. Older clients that omit salt would fall back to the raw DH shared key with nonce=0 on reconnect, re-introducing a nonce-reuse vulnerability. Upgrade the client to a build that includes commit 600612649 (Chroxy v0.6.8 or later).',
        })
      } catch (err) {
        log.error(`Failed to send salt-required error: ${client.principal ? 'transport error' : err.message}`)
      }
      ws.close(1008, 'key_exchange salt required')
      return true
    }

    const keParsed = KeyExchangeSchema.safeParse(msg)
    if (!keParsed.success) {
      const details = keParsed.error.issues.map(i => i.message).join(', ')
      log.warn(`Invalid key_exchange message from ${client.id}: ${client.principal ? 'invalid message' : details}`)
      try {
        sendRawTransport(ws, client, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Invalid key_exchange message.',
          details,
        })
      } catch (err) {
        log.error(`Failed to send key_exchange error: ${client.principal ? 'transport error' : err.message}`)
      }
      ws.close(1008, 'Invalid key_exchange message')
      return true
    }
    const serverKp = createKeyPair()
    const rawSharedKey = deriveSharedKey(msg.publicKey, serverKp.secretKey)
    // Derive a per-connection sub-key so the nonce counter can safely restart
    // at 0 on each reconnect without reusing (key, nonce) pairs from a prior
    // session. This is the enforced path after the 2026-04-11 audit.
    const encryptionKey = deriveConnectionKey(rawSharedKey, msg.salt)
    client.encryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 }
    client.encryptionPending = false
    // #5536 — sign the ephemeral exchange public key with the long-lived
    // identity key so a client that pinned our identity (at pairing time) can
    // verify this exchange key really came from this daemon, defeating a MITM
    // key swap. Absent when pinning is unavailable (no identity / signing
    // error) — old clients ignore the field and the exchange stays TOFU.
    let serverKeySig = null
    if (serverIdentity?.secretKey) {
      try {
        serverKeySig = signExchangeKey(serverKp.publicKey, serverIdentity.secretKey, { domainSeparated: true })
      } catch (err) {
        log.warn(`Failed to sign exchange key for ${client.id}: ${client.principal ? 'transport error' : err.message}`)
      }
    }
    try {
      sendRawTransport(ws, client, {
        type: 'key_exchange_ok',
        publicKey: serverKp.publicKey,
        ...(serverKeySig ? { serverKeySig } : {}),
        // #5616/#5976 — identity-rotation continuity cert (discrete path). Same
        // contract as the eager auth_ok path: present only alongside a live
        // exchange signature and only when the daemon was rotated. Absent for
        // un-rotated daemons; old clients ignore it.
        ...(serverKeySig && serverIdentity?.rotationCert
          ? { newIdentityKey: serverIdentity.publicKey, rotationCert: serverIdentity.rotationCert }
          : {}),
      })
    } catch (err) {
      // #5702 (8b): the client never received the exchange key, so we must NOT
      // mark E2E established or flush the post-auth queue. `encryptionState` was
      // already set above, so proceeding would encrypt frames the client can't
      // decrypt — a wedged session (the client waits forever for key_exchange_ok
      // while the server speaks ciphertext it can't read). Roll the crypto state
      // back and close so the client reconnects and retries the handshake.
      log.error(`Failed to send key_exchange_ok to ${client.id}: ${client.principal ? 'transport error' : String(err?.message || err)} — aborting handshake`)
      client.encryptionState = null
      client.encryptionPending = false
      client.postAuthQueue = null
      try { ws.close(1011, 'Key exchange failed') } catch { /* socket already gone */ }
      return true
    }
    log.info(`E2E encryption established with ${client.id}`)
    const queue = client.postAuthQueue
    client.postAuthQueue = null
    flushPostAuthQueue(ws, queue)
    return true
  }

  // Non-key_exchange message while pending — disconnect
  clearTimeout(client._keyExchangeTimeout)
  log.error(`Client ${client.id} sent ${client.principal ? principalMessageType(msg.type) : loggableValue(msg.type)} instead of key_exchange — disconnecting (encryption required)`)
  client.encryptionPending = false
  client.postAuthQueue = null
  try {
    sendRawTransport(ws, client, { type: 'server_error', message: 'Encryption required but client did not initiate key exchange.', recoverable: false })
  } catch (_) {}
  ws.close(1008, 'Key exchange required')
  return true
}
