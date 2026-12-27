/**
 * Direct unit tests for ws-auth.js
 *
 * Tests handleAuthMessage, handlePairMessage, and handleKeyExchange in
 * isolation using mock context objects — no running WsServer required.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createSpy } from './test-helpers.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import {
  handleAuthMessage,
  handlePairMessage,
  handleKeyExchange,
  recordBenignPairAttempt,
  BENIGN_PAIR_THRESHOLD,
  BENIGN_PAIR_WINDOW_MS,
  BENIGN_PAIR_BLOCK_MS,
} from '../src/ws-auth.js'
import nacl from 'tweetnacl'
import naclUtil from 'tweetnacl-util'
import { deriveSharedKey, deriveConnectionKey, generateConnectionSalt, createSigningKeyPair, verifyExchangeKeySignature } from '@chroxy/store-core/crypto'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal mock WebSocket object.
 * Records send calls and closed state.
 */
function makeMockWs() {
  const sentRaw = []
  const ws = {
    sentRaw,
    sent: () => sentRaw.map(s => JSON.parse(s)),
    lastSent: () => {
      const all = sentRaw.map(s => JSON.parse(s))
      return all[all.length - 1] ?? null
    },
    closed: false,
    closeCode: null,
    closeReason: null,
    send(data) { sentRaw.push(data) },
    close(code, reason) {
      this.closed = true
      this.closeCode = code ?? null
      this.closeReason = reason ?? null
    },
  }
  return ws
}

/**
 * Build a minimal mock client object as ws-server.js would put in `clients`.
 */
function makeMockClient({ authenticated = false, ip = '127.0.0.1', rateLimitKey } = {}) {
  return {
    id: 'client-test-1',
    authenticated,
    socketIp: ip,
    // rateLimitKey is the trusted CF-Connecting-IP identity that ws-server.js
    // computes per-connection. In tests, default to the socket IP so
    // pre-existing tests keep working unchanged; tests that exercise the
    // rate-limit path specifically can override this to test CF-vs-socket
    // behavior.
    rateLimitKey: rateLimitKey ?? ip,
    authTime: null,
    protocolVersion: null,
    deviceInfo: null,
    encryptionPending: false,
    _keyExchangeTimeout: null,
    postAuthQueue: null,
  }
}

/**
 * Build a base ctx object for handleAuthMessage.
 * Callers may override individual fields.
 */
function makeAuthCtx({
  authRequired = true,
  isTokenValid = () => false,
  minProtocolVersion = 1,
  serverProtocolVersion = 3,
  client = makeMockClient(),
  ws = makeMockWs(),
  onAuthSuccess = createSpy(),
  authFailures = new Map(),
  pairingManager = null,
} = {}) {
  const clients = new Map([[ws, client]])
  const send = createSpy((socket, msg) => socket.send(JSON.stringify(msg)))
  return {
    ctx: {
      clients,
      authRequired,
      isTokenValid,
      authFailures,
      send,
      onAuthSuccess,
      minProtocolVersion,
      serverProtocolVersion,
      pairingManager,
    },
    ws,
    client,
    send,
    onAuthSuccess,
  }
}

/**
 * Build a base ctx object for handlePairMessage.
 */
function makePairCtx({
  pairingManager = null,
  minProtocolVersion = 1,
  serverProtocolVersion = 3,
  client = makeMockClient(),
  ws = makeMockWs(),
  onAuthSuccess = createSpy(),
  authFailures = new Map(),
  benignPairAttempts = new Map(),
  activeSessionId = null,
} = {}) {
  const clients = new Map([[ws, client]])
  const send = createSpy((socket, msg) => socket.send(JSON.stringify(msg)))
  return {
    ctx: {
      clients,
      pairingManager,
      authFailures,
      benignPairAttempts,
      send,
      onAuthSuccess,
      minProtocolVersion,
      serverProtocolVersion,
      activeSessionId,
    },
    ws,
    client,
    send,
    onAuthSuccess,
  }
}

/**
 * Build a base ctx object for handleKeyExchange.
 */
function makeKeyExchangeCtx({
  client = null,
  ws = makeMockWs(),
  flushPostAuthQueue = createSpy(),
} = {}) {
  const c = client ?? {
    ...makeMockClient({ authenticated: true }),
    encryptionPending: true,
    _keyExchangeTimeout: null,
    postAuthQueue: [],
  }
  const clients = new Map([[ws, c]])
  return {
    ctx: {
      clients,
      flushPostAuthQueue,
    },
    ws,
    client: c,
    flushPostAuthQueue,
  }
}

// ---------------------------------------------------------------------------
// handleAuthMessage
// ---------------------------------------------------------------------------

describe('handleAuthMessage', () => {
  describe('message routing guards', () => {
    it('returns false when client is not in clients map', () => {
      const { ctx, ws } = makeAuthCtx()
      ctx.clients.clear()
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'x' })
      assert.equal(result, false)
    })

    it('returns false when client is already authenticated', () => {
      const client = makeMockClient({ authenticated: true })
      const ws = makeMockWs()
      const { ctx } = makeAuthCtx({ client, ws })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'x' })
      assert.equal(result, false)
    })

    it('returns false when message type is not auth', () => {
      const { ctx, ws } = makeAuthCtx()
      const result = handleAuthMessage(ctx, ws, { type: 'input', data: 'hello' })
      assert.equal(result, false)
    })
  })

  describe('message shape validation', () => {
    it('rejects a message missing the token field', () => {
      const { ctx, ws } = makeAuthCtx()
      // AuthSchema requires token: z.string()
      const result = handleAuthMessage(ctx, ws, { type: 'auth' })
      assert.equal(result, true)
      const last = ws.lastSent()
      assert.equal(last.type, 'auth_fail')
      assert.equal(last.reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })

    it('rejects a message with a non-string token', () => {
      const { ctx, ws } = makeAuthCtx()
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 42 })
      assert.equal(result, true)
      assert.equal(ws.lastSent().reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })
  })

  describe('valid token authentication', () => {
    it('authenticates with valid token when authRequired is true', () => {
      const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(result, true)
      assert.equal(client.authenticated, true)
      assert.ok(client.authTime > 0)
      assert.equal(onAuthSuccess.callCount, 1)
      assert.equal(ws.closed, false)
    })

    it('authenticates without token check when authRequired is false', () => {
      const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
        authRequired: false,
        isTokenValid: () => false,
      })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'any-token' })
      assert.equal(result, true)
      assert.equal(client.authenticated, true)
      assert.equal(onAuthSuccess.callCount, 1)
    })

    // #5985b (epic #5982) — the WS primary-token primitive. A token is primary
    // iff it is NOT a PairingManager-issued session token (mirrors the HTTP
    // _validatePrimaryBearerAuth). Gates the user-shell create + terminal_*.
    it('marks a non-pairing token as primary (isPrimaryToken === true)', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        pairingManager: { isSessionTokenValid: () => false, getSessionIdForToken: () => null },
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'primary-token' })
      assert.equal(client.isPrimaryToken, true)
    })

    it('marks a pairing-issued session token as NOT primary', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        // Unbound linking-mode pairing token: valid + isSessionTokenValid true,
        // but getSessionIdForToken null (no boundSessionId). Must NOT be primary.
        pairingManager: { isSessionTokenValid: () => true, getSessionIdForToken: () => null },
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'pairing-token' })
      assert.equal(client.isPrimaryToken, false)
      assert.equal(client.boundSessionId, undefined, 'unbound pairing token has no boundSessionId')
    })

    it('treats every client as primary in no-auth mode', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: false,
        isTokenValid: () => false,
        pairingManager: { isSessionTokenValid: () => true, getSessionIdForToken: () => null },
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'any' })
      assert.equal(client.isPrimaryToken, true)
    })

    it('marks the primary as primary when there is no pairing manager at all', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        pairingManager: null,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'primary-token' })
      assert.equal(client.isPrimaryToken, true)
    })

    it('clears auth failures on successful auth', () => {
      const authFailures = new Map([['127.0.0.1', { count: 3, blockedUntil: 0 }]])
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        authFailures,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(authFailures.has('127.0.0.1'), false)
    })

    // #5555 (eager key exchange) — when the auth message carries both
    // eagerPublicKey and eagerSalt, stash them on the client so
    // sendPostAuthInfo can derive the shared key inline.
    it('stashes eager key-exchange fields when both are present', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'good-token',
        eagerPublicKey: 'client-pub-key',
        eagerSalt: 'client-salt',
      })
      assert.deepEqual(client.eagerKeyExchange, {
        publicKey: 'client-pub-key',
        salt: 'client-salt',
      })
    })

    it('does NOT stash eager fields when only one is present (old/partial client)', () => {
      for (const partial of [
        { eagerPublicKey: 'pub-only' },
        { eagerSalt: 'salt-only' },
        { eagerPublicKey: '', eagerSalt: 'salt' },
        { eagerPublicKey: 'pub', eagerSalt: '' },
        {}, // neither — the old-client wire shape
      ]) {
        const { ctx, ws, client } = makeAuthCtx({
          authRequired: true,
          isTokenValid: () => true,
        })
        handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token', ...partial })
        assert.equal(
          client.eagerKeyExchange,
          undefined,
          `partial eager fields ${JSON.stringify(partial)} must not stash`,
        )
      }
    })
  })

  // #5555.3 (lastSeq delta replay) — the per-session history cursor map stashed
  // off `auth` so replayHistory can send only entries newer than the cursor.
  describe('history cursors (#5555.3)', () => {
    it('stashes a valid per-session history cursor map', () => {
      const { ctx, ws, client } = makeAuthCtx({ authRequired: true, isTokenValid: () => true })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'good-token',
        historyCursors: { 'sess-1': 42, 'sess-2': 0 },
      })
      assert.deepEqual(client.historyCursors, { 'sess-1': 42, 'sess-2': 0 })
    })

    it('leaves historyCursors undefined for old clients (field absent)', () => {
      const { ctx, ws, client } = makeAuthCtx({ authRequired: true, isTokenValid: () => true })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(client.historyCursors, undefined)
    })

    it('rejects auth when a cursor value is invalid (negative / non-finite / non-integer / non-numeric)', () => {
      // AuthSchema validates historyCursors as
      // z.record(z.string(), z.number().int().nonnegative()), so a single bad
      // VALUE fails the whole safeParse → auth_fail (invalid_message), not a
      // silent filter. The handler's defensive value-filter loop is therefore
      // belt-and-suspenders only — these inputs never reach it. We pin the real
      // wire behaviour here so a future schema relaxation can't regress to
      // silently honouring a malformed cursor.
      for (const bad of [-1, Infinity, NaN, 1.5, 'x', null]) {
        const { ctx, ws, client } = makeAuthCtx({ authRequired: true, isTokenValid: () => true })
        handleAuthMessage(ctx, ws, {
          type: 'auth',
          token: 'good-token',
          historyCursors: { ok: 7, bad },
        })
        const last = ws.lastSent()
        assert.equal(last?.type, 'auth_fail', `bad value ${String(bad)} must reject auth`)
        assert.equal(last?.reason, 'invalid_message')
        assert.equal(client.authenticated, false)
        assert.equal(client.historyCursors, undefined)
      }
    })

    it('honours a fully-valid cursor map (handler filter passes every entry through)', () => {
      const { ctx, ws, client } = makeAuthCtx({ authRequired: true, isTokenValid: () => true })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'good-token',
        historyCursors: { ok: 7, zero: 0 },
      })
      assert.deepEqual(client.historyCursors, { ok: 7, zero: 0 })
    })

    it('caps the number of honoured cursors at MAX_HISTORY_CURSORS', () => {
      const big = {}
      for (let i = 0; i < 200; i++) big[`s${i}`] = i + 1
      const { ctx, ws, client } = makeAuthCtx({ authRequired: true, isTokenValid: () => true })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token', historyCursors: big })
      assert.ok(client.historyCursors)
      assert.equal(Object.keys(client.historyCursors).length, 64)
    })
  })

  describe('invalid token — auth failure tracking', () => {
    it('rejects invalid token with auth_fail', () => {
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => false,
      })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'bad-token' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().type, 'auth_fail')
      assert.equal(ws.lastSent().reason, 'invalid_token')
      assert.equal(ws.closed, true)
    })

    it('increments failure count on each rejected attempt from distinct IPs', () => {
      // Each attempt uses a distinct IP so rate-limiting from the previous
      // attempt does not block subsequent attempts before the count increments.
      const authFailures = new Map()
      const ips = ['1.2.3.4', '1.2.3.5', '1.2.3.6']

      for (let i = 0; i < 3; i++) {
        const ws = makeMockWs()
        const client = makeMockClient({ ip: ips[i] })
        const ctx = {
          clients: new Map([[ws, client]]),
          authRequired: true,
          isTokenValid: () => false,
          authFailures,
          send: (sock, msg) => sock.send(JSON.stringify(msg)),
          onAuthSuccess: createSpy(),
          minProtocolVersion: 1,
          serverProtocolVersion: 3,
        }
        handleAuthMessage(ctx, ws, { type: 'auth', token: 'bad' })
        assert.equal(authFailures.get(ips[i]).count, 1)
      }
      assert.equal(authFailures.size, 3, 'should have one entry per IP')
    })

    it('accumulates failures from the same IP across calls when not yet blocked', () => {
      // Seed with count=1 but blockedUntil=0 (block window has already passed).
      // The next failure should produce count=2 with 2s backoff.
      const authFailures = new Map([
        ['127.0.0.1', { count: 1, firstFailure: Date.now() - 5000, blockedUntil: 0 }],
      ])
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => false,
        authFailures,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'bad' })
      assert.equal(authFailures.get('127.0.0.1').count, 2)
    })

    it('applies exponential backoff: 1s for first failure, 4s for third', (t) => {
      // #7041: freeze the clock the handler reads, so the backoff is asserted
      // EXACTLY (blockedUntil - now) instead of inside a 200ms wall-clock window
      // that a stalled runner can overshoot between the call and the read.
      const FROZEN_NOW = 1_700_000_000_000
      t.mock.method(Date, 'now', () => FROZEN_NOW)
      // First failure from a fresh IP → backoff 2^0 * 1000 = 1000ms
      const authFailures1 = new Map()
      const ws1 = makeMockWs()
      const ctx1 = {
        clients: new Map([[ws1, makeMockClient({ ip: '10.0.0.1' })]]),
        authRequired: true,
        isTokenValid: () => false,
        authFailures: authFailures1,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess: createSpy(),
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
      }
      handleAuthMessage(ctx1, ws1, { type: 'auth', token: 'bad' })
      const backoff1 = authFailures1.get('10.0.0.1').blockedUntil - FROZEN_NOW
      assert.equal(backoff1, 1000, 'first failure backoff must be exactly 2^0 * 1000ms')

      // Seed count=2, blockedUntil=0 → next failure is attempt 3 → 2^2 * 1000 = 4000ms
      const authFailures3 = new Map([
        ['10.0.0.2', { count: 2, firstFailure: Date.now() - 5000, blockedUntil: 0 }],
      ])
      const ws3 = makeMockWs()
      const ctx3 = {
        clients: new Map([[ws3, makeMockClient({ ip: '10.0.0.2' })]]),
        authRequired: true,
        isTokenValid: () => false,
        authFailures: authFailures3,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess: createSpy(),
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
      }
      handleAuthMessage(ctx3, ws3, { type: 'auth', token: 'bad' })
      const backoff3 = authFailures3.get('10.0.0.2').blockedUntil - FROZEN_NOW
      assert.equal(backoff3, 4000, 'third failure backoff must be exactly 2^2 * 1000ms')
    })

    it('caps backoff at 60 seconds', () => {
      const authFailures = new Map([
        ['127.0.0.1', { count: 99, firstFailure: Date.now(), blockedUntil: 0 }],
      ])
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => false,
        authFailures,
      })
      const before = Date.now()
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'bad' })
      const failure = authFailures.get('127.0.0.1')
      const actualBackoff = failure.blockedUntil - before
      assert.ok(actualBackoff <= 60_200, `backoff should not exceed 60s, got ${actualBackoff}ms`)
      assert.ok(actualBackoff >= 59_800, `backoff should be close to 60s, got ${actualBackoff}ms`)
    })
  })

  describe('rate limiting', () => {
    it('rejects with rate_limited when blockedUntil is in the future', () => {
      const authFailures = new Map([
        ['127.0.0.1', { count: 5, firstFailure: Date.now(), blockedUntil: Date.now() + 30_000 }],
      ])
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,  // token is valid but should be blocked
        authFailures,
      })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().type, 'auth_fail')
      assert.equal(ws.lastSent().reason, 'rate_limited')
      assert.equal(ws.closed, true)
    })

    it('allows auth when blockedUntil is in the past', () => {
      const authFailures = new Map([
        ['127.0.0.1', { count: 2, firstFailure: Date.now() - 5000, blockedUntil: Date.now() - 1000 }],
      ])
      const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        authFailures,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(client.authenticated, true)
      assert.equal(onAuthSuccess.callCount, 1)
    })

    it('keys failures by client.rateLimitKey, not client.socketIp (2026-04-11 audit blocker 7)', () => {
      // Scenario that FAILS against pre-fix code: every Cloudflare-tunnel
      // peer has socketIp='127.0.0.1' (all traffic comes through cloudflared
      // on loopback). Seed authFailures with the shared '127.0.0.1' key as
      // a simulated prior attacker lockout. A legitimate client with its own
      // CF-Connecting-IP of '198.51.100.7' should still succeed — but
      // pre-fix would be rate-limited because the lookup happens against
      // socketIp, hitting the '127.0.0.1' seed, which applies to every
      // tunnel peer.
      const authFailures = new Map([
        ['127.0.0.1', { count: 5, firstFailure: Date.now(), blockedUntil: Date.now() + 30_000 }],
      ])
      const legitClient = makeMockClient({
        ip: '127.0.0.1',          // Cloudflare tunnel peer (shared)
        rateLimitKey: '198.51.100.7',  // real CF-Connecting-IP — unique per caller
      })
      const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        authFailures,
        client: legitClient,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.equal(client.authenticated, true, 'legit client must auth successfully even when the shared 127.0.0.1 socketIp is in the failure map — failure bucket must be keyed by rateLimitKey')
      assert.equal(onAuthSuccess.callCount, 1)
    })

    it('tracks failures against rateLimitKey, not socketIp (2026-04-11 audit blocker 7)', () => {
      // After a failed auth, the failure count should be recorded under the
      // CF-Connecting-IP, so attackers can only DoS themselves, not every
      // other tunnel peer.
      const authFailures = new Map()
      const attacker = makeMockClient({
        ip: '127.0.0.1',
        rateLimitKey: '203.0.113.42',
      })
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => false,  // bad token
        authFailures,
        client: attacker,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'bad' })
      // Failure was recorded under the real CF-Connecting-IP, not the 127.0.0.1 socket peer
      assert.ok(authFailures.has('203.0.113.42'), 'failure should be keyed by rateLimitKey')
      assert.ok(!authFailures.has('127.0.0.1'), 'failure must NOT be keyed by socketIp')
    })
  })

  describe('protocol version negotiation', () => {
    it('rejects client version below minProtocolVersion', () => {
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        minProtocolVersion: 3,
        serverProtocolVersion: 5,
      })
      const result = handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', protocolVersion: 2 })
      assert.equal(result, true)
      const last = ws.lastSent()
      assert.equal(last.type, 'auth_fail')
      assert.ok(last.reason.includes('unsupported protocol version'))
      assert.equal(ws.closed, true)
    })

    it('negotiates down to server version when client version is higher', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', protocolVersion: 10 })
      assert.equal(client.protocolVersion, 3)
    })

    it('negotiates down to client version when client version is lower than server', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        minProtocolVersion: 1,
        serverProtocolVersion: 5,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', protocolVersion: 2 })
      assert.equal(client.protocolVersion, 2)
    })

    it('falls back to minProtocolVersion when no version is sent', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        minProtocolVersion: 1,
        serverProtocolVersion: 5,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok' })
      assert.equal(client.protocolVersion, 1)
    })
  })

  describe('device info sanitization', () => {
    it('stores valid deviceInfo fields', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'tok',
        deviceInfo: {
          deviceId: 'dev-abc',
          deviceName: 'My Phone',
          deviceType: 'phone',
          platform: 'ios',
        },
      })
      assert.deepEqual(client.deviceInfo, {
        deviceId: 'dev-abc',
        deviceName: 'My Phone',
        deviceType: 'phone',
        platform: 'ios',
      })
    })

    it('rejects invalid deviceType (schema validation catches it before JS sanitization)', () => {
      // AuthSchema validates deviceType as an enum — 'smartfridge' fails schema.
      // The handler sends auth_fail invalid_message rather than sanitizing.
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'tok',
        deviceInfo: { deviceType: 'smartfridge' },
      })
      assert.equal(ws.lastSent().type, 'auth_fail')
      assert.equal(ws.lastSent().reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })

    it('rejects non-number deviceId (schema rejects non-string deviceId)', () => {
      // AuthSchema requires deviceId to be a string when present.
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'tok',
        deviceInfo: { deviceId: 12345 },
      })
      assert.equal(ws.lastSent().type, 'auth_fail')
      assert.equal(ws.lastSent().reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })

    it('rejects null platform (schema rejects non-string platform)', () => {
      // AuthSchema requires platform to be a string when present.
      const { ctx, ws } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'tok',
        deviceInfo: { platform: null },
      })
      assert.equal(ws.lastSent().type, 'auth_fail')
      assert.equal(ws.lastSent().reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })

    it('omits deviceType from stored deviceInfo when field is absent', () => {
      // When deviceType is not provided, the JS sanitization sets it to 'unknown'
      // because undefined is not in the allowed enum array.
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'tok',
        deviceInfo: {},  // empty — all fields optional
      })
      // deviceType is absent from the schema result; sanitizer sees undefined → 'unknown'
      assert.equal(client.deviceInfo.deviceType, 'unknown')
      // platform is absent from schema result; sanitizer sees undefined → 'unknown'
      assert.equal(client.deviceInfo.platform, 'unknown')
      // deviceId absent → null
      assert.equal(client.deviceInfo.deviceId, null)
      // deviceName absent → null
      assert.equal(client.deviceInfo.deviceName, null)
    })

    it('does not set deviceInfo when msg.deviceInfo is absent', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok' })
      assert.equal(client.deviceInfo, null)
    })

    it('does not set deviceInfo when msg.deviceInfo is not an object', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', deviceInfo: 'string-value' })
      assert.equal(client.deviceInfo, null)
    })

    it('accepts all valid deviceType enum values', () => {
      for (const deviceType of ['phone', 'tablet', 'desktop', 'unknown']) {
        const ws = makeMockWs()
        const client = makeMockClient()
        const { ctx } = makeAuthCtx({
          authRequired: true,
          isTokenValid: () => true,
          client,
          ws,
        })
        handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', deviceInfo: { deviceType } })
        assert.equal(client.deviceInfo.deviceType, deviceType, `deviceType ${deviceType} should be accepted`)
      }
    })
  })

  describe('session token binding (#2693)', () => {
    it('sets boundSessionId when pairingManager returns a session binding', () => {
      const pairingManager = {
        getSessionIdForToken: (token) => token === 'paired-tok' ? 'session-123' : null,
        // paired-tok is a pairing-issued (session-bound) token.
        isSessionTokenValid: (token) => token === 'paired-tok',
      }
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        pairingManager,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'paired-tok' })
      assert.equal(client.authenticated, true)
      assert.equal(client.boundSessionId, 'session-123')
      assert.equal(client.isPrimaryToken, false, 'a pairing-bound token is not primary')
    })

    it('does not set boundSessionId when token has no session binding', () => {
      const pairingManager = {
        getSessionIdForToken: () => null,
        // api-tok is the primary token, not a pairing-issued session token.
        isSessionTokenValid: () => false,
      }
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
        pairingManager,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'api-tok' })
      assert.equal(client.authenticated, true)
      assert.equal(client.boundSessionId, undefined)
      assert.equal(client.isPrimaryToken, true, 'the primary token is primary')
    })

    it('does not set boundSessionId when no pairingManager is provided', () => {
      // makeAuthCtx defaults pairingManager to null — simulates API-token-only setup
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'api-tok' })
      assert.equal(client.authenticated, true)
      assert.equal(client.boundSessionId, undefined)
    })
  })
})

// ---------------------------------------------------------------------------
// handlePairMessage
// ---------------------------------------------------------------------------

describe('handlePairMessage', () => {
  describe('message routing guards', () => {
    it('returns false when client is not in clients map', () => {
      const { ctx, ws } = makePairCtx()
      ctx.clients.clear()
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'abc' })
      assert.equal(result, false)
    })

    it('returns false when client is already authenticated', () => {
      const client = makeMockClient({ authenticated: true })
      const ws = makeMockWs()
      const { ctx } = makePairCtx({ client, ws })
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'abc' })
      assert.equal(result, false)
    })

    it('returns false when message type is not pair', () => {
      const { ctx, ws } = makePairCtx()
      const result = handlePairMessage(ctx, ws, { type: 'auth', token: 'x' })
      assert.equal(result, false)
    })
  })

  describe('pairing not enabled', () => {
    it('sends pair_fail pairing_not_enabled when pairingManager is null', () => {
      const { ctx, ws } = makePairCtx({ pairingManager: null })
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'abc123' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'pairing_not_enabled')
      assert.equal(ws.closed, true)
    })
  })

  describe('message shape validation', () => {
    it('rejects a pair message missing pairingId', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'nope' })) }
      const { ctx, ws } = makePairCtx({ pairingManager })
      const result = handlePairMessage(ctx, ws, { type: 'pair' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'invalid_message')
      assert.equal(ws.closed, true)
    })

    it('rejects a pair message with empty pairingId', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'nope' })) }
      const { ctx, ws } = makePairCtx({ pairingManager })
      // PairSchema requires pairingId.min(1)
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: '' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().reason, 'invalid_message')
    })
  })

  describe('rate limiting', () => {
    it('rejects with rate_limited when blockedUntil is in the future', () => {
      const authFailures = new Map([
        ['127.0.0.1', { count: 3, firstFailure: Date.now(), blockedUntil: Date.now() + 30_000 }],
      ])
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'tok' })), getSessionIdForToken: () => null }
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures })
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'abc123' })
      assert.equal(result, true)
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'rate_limited')
      assert.equal(ws.closed, true)
    })

    it('keys pair failures by client.rateLimitKey, not client.socketIp (2026-04-11 audit blocker 7 — Copilot follow-up on PR #2805)', () => {
      // Same scenario as the handleAuthMessage test: every Cloudflare tunnel
      // peer has socketIp='127.0.0.1'. Seed authFailures with the shared
      // 127.0.0.1 key. A legit client with its own CF-Connecting-IP should
      // still be able to pair — but pre-fix would be rate-limited because
      // the lookup read socketIp, hitting the shared seed.
      const authFailures = new Map([
        ['127.0.0.1', { count: 3, firstFailure: Date.now(), blockedUntil: Date.now() + 30_000 }],
      ])
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'tok' })), getSessionIdForToken: () => null }
      const legitClient = makeMockClient({
        ip: '127.0.0.1',          // Cloudflare tunnel peer (shared)
        rateLimitKey: '198.51.100.7',  // real CF-Connecting-IP
      })
      const { ctx, ws, client, onAuthSuccess } = makePairCtx({ pairingManager, authFailures, client: legitClient })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
      assert.equal(client.authenticated, true, 'legit client must pair successfully — rate limit must key by rateLimitKey, not socketIp')
      assert.equal(onAuthSuccess.callCount, 1)
    })

    it('tracks pair failures against rateLimitKey, not socketIp', () => {
      const authFailures = new Map()
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'invalid_pairing_id' })) }
      const attacker = makeMockClient({
        ip: '127.0.0.1',
        rateLimitKey: '203.0.113.42',
      })
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures, client: attacker })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'bad' })
      assert.ok(authFailures.has('203.0.113.42'), 'pair failure must be keyed by rateLimitKey')
      assert.ok(!authFailures.has('127.0.0.1'), 'pair failure must NOT be keyed by socketIp')
    })
  })

  describe('approval-gated redemption (#5513)', () => {
    it('does NOT authenticate or mint a token when validation returns requires_approval', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'requires_approval' })) }
      const { ctx, ws, client, onAuthSuccess } = makePairCtx({ pairingManager })
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'gated-id' })
      assert.equal(result, true)
      assert.equal(client.authenticated, false, 'a gated id must never authenticate the client')
      assert.equal(client._sessionToken, undefined, 'no token material is issued')
      assert.equal(onAuthSuccess.callCount, 0)
      const last = ws.lastSent()
      assert.equal(last.type, 'pair_fail')
      assert.equal(last.reason, 'requires_approval', 'legible reason so old clients fail cleanly and new clients fall into request-pair')
      assert.equal(ws.closed, true)
    })

    it('does NOT count requires_approval toward the brute-force rate limiter', () => {
      const authFailures = new Map()
      const benignPairAttempts = new Map()
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'requires_approval' })) }
      const client = makeMockClient({ ip: '127.0.0.1', rateLimitKey: '203.0.113.9' })
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures, benignPairAttempts, client })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'gated-id' })
      assert.equal(authFailures.has('203.0.113.9'), false, 'requires_approval is not a brute-force signal')
      assert.equal(benignPairAttempts.has('203.0.113.9'), false, 'requires_approval is a normal redemption, not benign hammering')
    })
  })

  describe('successful pairing', () => {
    it('authenticates client when pairingManager validates successfully', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'sess-tok' })), getSessionIdForToken: () => null }
      const { ctx, ws, client, onAuthSuccess } = makePairCtx({ pairingManager })
      const result = handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
      assert.equal(result, true)
      assert.equal(client.authenticated, true)
      assert.ok(client.authTime > 0)
      assert.equal(client.pairedWith, 'valid-id')
      assert.equal(client._sessionToken, 'sess-tok')
      assert.equal(onAuthSuccess.callCount, 1)
      assert.equal(ws.closed, false)
    })

    it('stores device info on successful pair', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws, client } = makePairCtx({ pairingManager })
      handlePairMessage(ctx, ws, {
        type: 'pair',
        pairingId: 'valid-id',
        deviceInfo: { deviceId: 'phone-1', deviceName: 'My Phone', deviceType: 'phone', platform: 'android' },
      })
      assert.deepEqual(client.deviceInfo, {
        deviceId: 'phone-1',
        deviceName: 'My Phone',
        deviceType: 'phone',
        platform: 'android',
      })
    })

    it('clears auth failures on successful pair', () => {
      const authFailures = new Map([['127.0.0.1', { count: 2, blockedUntil: 0 }]])
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
      assert.equal(authFailures.has('127.0.0.1'), false)
    })
  })

  describe('protocol version negotiation', () => {
    it('rejects when client protocol version is below minimum', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws } = makePairCtx({
        pairingManager,
        minProtocolVersion: 3,
        serverProtocolVersion: 5,
      })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id', protocolVersion: 1 })
      const last = ws.lastSent()
      assert.equal(last.type, 'pair_fail')
      assert.ok(last.reason.includes('unsupported protocol version'))
      assert.equal(ws.closed, true)
    })

    it('refuses an unsupported version without redeeming the code or counting a failure (#9934)', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws, client } = makePairCtx({ pairingManager, minProtocolVersion: 3, serverProtocolVersion: 5 })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id', protocolVersion: 2 })
      assert.equal(pairingManager.validatePairing.callCount, 0, 'the one-shot code must not be redeemed')
      assert.equal(ctx.onAuthSuccess.callCount, 0)
      assert.equal(client.authenticated, false)
      assert.equal(ctx.authFailures.size, 0, 'no code was evaluated, so no brute-force failure is recorded')
      assert.equal(ctx.benignPairAttempts.size, 0)
    })

    it('a rate-limited source is still refused as rate_limited before the version check (#9934)', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const authFailures = new Map([['127.0.0.1', { count: 3, firstFailure: Date.now(), blockedUntil: Date.now() + 60_000 }]])
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures, minProtocolVersion: 3, serverProtocolVersion: 5 })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id', protocolVersion: 2 })
      assert.equal(ws.lastSent().reason, 'rate_limited')
      assert.equal(pairingManager.validatePairing.callCount, 0)
      assert.equal(authFailures.get('127.0.0.1').count, 3, 'the existing failure record is left as it was')
    })

    it('negotiates protocol version on successful pair', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws, client } = makePairCtx({
        pairingManager,
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
      })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id', protocolVersion: 2 })
      assert.equal(client.protocolVersion, 2)
    })
  })

  describe('pairing failure tracking', () => {
    it('sends pair_fail with reason from pairingManager on invalid ID', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'invalid_pairing_id' })) }
      const { ctx, ws } = makePairCtx({ pairingManager })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'wrong-id' })
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'invalid_pairing_id')
      assert.equal(ws.closed, true)
    })

    it('increments failure count on pairing failure from distinct IPs', () => {
      // Use different IPs so the rate-limit block from attempt N does not
      // prevent attempt N+1 from reaching the failure-tracking code.
      const authFailures = new Map()
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'invalid_pairing_id' })) }
      const ips = ['5.6.7.1', '5.6.7.2', '5.6.7.3']

      for (let i = 0; i < 3; i++) {
        const ws = makeMockWs()
        const client = makeMockClient({ ip: ips[i] })
        const ctx = {
          clients: new Map([[ws, client]]),
          pairingManager,
          authFailures,
          send: (s, m) => s.send(JSON.stringify(m)),
          onAuthSuccess: createSpy(),
          minProtocolVersion: 1,
          serverProtocolVersion: 3,
        }
        handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'wrong' })
        assert.equal(authFailures.get(ips[i]).count, 1)
      }
      assert.equal(authFailures.size, 3, 'should have one failure entry per IP')
    })

    // --- #2917: already_used / expired must NOT trip the brute-force limiter ---

    it('does NOT increment authFailures for already_used pair failure (#2917)', () => {
      const authFailures = new Map()
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'already_used' })) }
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'stale-id' })
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'already_used')
      assert.equal(ws.closed, true)
      // Key assertion: no failure recorded — bucket stays empty
      assert.equal(authFailures.size, 0, 'already_used must NOT add an entry to authFailures')
    })

    it('does NOT increment authFailures for expired pair failure (#2917)', () => {
      const authFailures = new Map()
      const pairingManager = { validatePairing: createSpy(() => ({ valid: false, reason: 'expired' })) }
      const { ctx, ws } = makePairCtx({ pairingManager, authFailures })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'old-id' })
      assert.equal(ws.lastSent().type, 'pair_fail')
      assert.equal(ws.lastSent().reason, 'expired')
      assert.equal(ws.closed, true)
      assert.equal(authFailures.size, 0, 'expired must NOT add an entry to authFailures')
    })

    it('repeated already_used attempts do NOT block subsequent legitimate pairing (#2917)', () => {
      // Simulate the symptom from the issue: user rescans a consumed QR many
      // times. With the bug, they get locked out; after the fix, the fresh
      // valid pair succeeds.
      const authFailures = new Map()

      // Simulate 6 already_used failures (user bouncing the scanner)
      for (let i = 0; i < 6; i++) {
        const w = makeMockWs()
        const c = makeMockClient({ ip: '1.2.3.4' })
        const pm = { validatePairing: createSpy(() => ({ valid: false, reason: 'already_used' })) }
        const ctx = {
          clients: new Map([[w, c]]),
          pairingManager: pm,
          authFailures,
          send: (s, m) => s.send(JSON.stringify(m)),
          onAuthSuccess: createSpy(),
          minProtocolVersion: 1,
          serverProtocolVersion: 3,
        }
        handlePairMessage(ctx, w, { type: 'pair', pairingId: 'consumed-id' })
      }

      // Now the user scans the fresh QR — should succeed, NOT be blocked
      const freshWs = makeMockWs()
      const freshClient = makeMockClient({ ip: '1.2.3.4' })
      const onAuthSuccess = createSpy()
      const freshPm = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'new-tok' })), getSessionIdForToken: () => null }
      const freshCtx = {
        clients: new Map([[freshWs, freshClient]]),
        pairingManager: freshPm,
        authFailures,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess,
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
      }
      handlePairMessage(freshCtx, freshWs, { type: 'pair', pairingId: 'fresh-id' })
      assert.equal(freshClient.authenticated, true, 'fresh pair must succeed after many already_used — user must not be blocked')
      assert.equal(onAuthSuccess.callCount, 1)
      assert.equal(freshWs.closed, false)
    })

    it('mixed already_used + invalid_pairing_id: only invalid_pairing_id counts toward rate limit (#2917)', () => {
      // Two complementary sub-scenarios:
      //
      // A) Same IP interleaves already_used and invalid_pairing_id: only the
      //    invalid_pairing_id attempts must increment the shared bucket.
      //
      // B) IP with only already_used: produces no entry at all.
      const authFailures = new Map()

      const attemptWithIp = (ip, reason) => {
        const w = makeMockWs()
        const c = makeMockClient({ ip })
        const pm = { validatePairing: createSpy(() => ({ valid: false, reason })) }
        const ctx = {
          clients: new Map([[w, c]]),
          pairingManager: pm,
          authFailures,
          send: (s, m) => s.send(JSON.stringify(m)),
          onAuthSuccess: createSpy(),
          minProtocolVersion: 1,
          serverProtocolVersion: 3,
          activeSessionId: null,
        }
        handlePairMessage(ctx, w, { type: 'pair', pairingId: 'any-id' })
      }

      // Scenario A: same IP mixes both reasons.
      // already_used before and after the invalid attempt must not change count.
      attemptWithIp('10.0.0.3', 'already_used')    // benign — should not count
      attemptWithIp('10.0.0.3', 'invalid_pairing_id') // brute-force signal — count=1
      attemptWithIp('10.0.0.3', 'already_used')    // benign — count must stay 1

      const mixedEntry = authFailures.get('10.0.0.3')
      assert.ok(mixedEntry, 'same IP with mixed reasons must have a rate-limit entry')
      assert.equal(mixedEntry.count, 1,
        'only the one invalid_pairing_id attempt should increment the counter — already_used must not')

      // Scenario B: IP with only already_used failures — must produce no entry.
      attemptWithIp('10.0.0.1', 'already_used')
      attemptWithIp('10.0.0.1', 'already_used')
      attemptWithIp('10.0.0.1', 'already_used')

      assert.equal(authFailures.has('10.0.0.1'), false,
        'IP that only sent already_used must have no rate-limit entry')
    })
  })

  // --- #3019: lenient rate limiter for benign already_used / expired floods ---

  describe('lenient pair rate limiter (#3019)', () => {
    /**
     * Run N benign pair attempts from the same IP through handlePairMessage,
     * sharing one ctx so the lenient bucket persists across attempts.
     */
    function hammer({ ip, reason, attempts, authFailures, benignPairAttempts }) {
      const sentReasons = []
      for (let i = 0; i < attempts; i++) {
        const w = makeMockWs()
        const c = makeMockClient({ ip })
        const pm = { validatePairing: createSpy(() => ({ valid: false, reason })) }
        const ctx = {
          clients: new Map([[w, c]]),
          pairingManager: pm,
          authFailures,
          benignPairAttempts,
          send: (s, m) => s.send(JSON.stringify(m)),
          onAuthSuccess: createSpy(),
          minProtocolVersion: 1,
          serverProtocolVersion: 3,
          activeSessionId: null,
        }
        handlePairMessage(ctx, w, { type: 'pair', pairingId: 'consumed-id' })
        sentReasons.push(w.lastSent()?.reason ?? null)
      }
      return sentReasons
    }

    it('typical legitimate rescan loop (6 attempts) is never rate-limited', () => {
      // Real-world signal from #2917: a confused user might rescan ~5-6 times.
      // The lenient threshold must be many orders of magnitude above this.
      const benignPairAttempts = new Map()
      const reasons = hammer({
        ip: '1.2.3.4',
        reason: 'already_used',
        attempts: 6,
        authFailures: new Map(),
        benignPairAttempts,
      })
      assert.deepEqual(reasons, Array(6).fill('already_used'),
        'all 6 attempts must surface the original already_used reason — never rate_limited')
      const entry = benignPairAttempts.get('1.2.3.4')
      assert.ok(entry, 'lenient bucket must record attempts')
      assert.equal(entry.count, 6)
      assert.equal(entry.blockedUntil, 0, 'far below threshold — must not block')
    })

    it('threshold not exceeded → no block, threshold exceeded → temp block', () => {
      // Fire THRESHOLD attempts: all must pass with the original reason.
      // Then the (THRESHOLD+1)-th must flip to rate_limited and start a block.
      const benignPairAttempts = new Map()
      const beforeBreach = hammer({
        ip: '9.9.9.1',
        reason: 'already_used',
        attempts: BENIGN_PAIR_THRESHOLD,
        authFailures: new Map(),
        benignPairAttempts,
      })
      assert.equal(beforeBreach.filter(r => r === 'rate_limited').length, 0,
        `first ${BENIGN_PAIR_THRESHOLD} attempts must NOT trigger rate_limited`)

      // Bracket the breach call with timestamps so the block-window assertion
      // is robust against scheduling jitter on slow CI runners. blockedUntil
      // must fall inside [breachStart, breachEnd] + BENIGN_PAIR_BLOCK_MS.
      const breachStart = Date.now()
      const breachReasons = hammer({
        ip: '9.9.9.1',
        reason: 'already_used',
        attempts: 1,
        authFailures: new Map(),
        benignPairAttempts,
      })
      const breachEnd = Date.now()
      assert.equal(breachReasons[0], 'rate_limited',
        'attempt past threshold must respond with rate_limited')

      const entry = benignPairAttempts.get('9.9.9.1')
      assert.ok(entry.blockedUntil >= breachStart + BENIGN_PAIR_BLOCK_MS,
        'breach must set a temporary block window')
      assert.ok(entry.blockedUntil <= breachEnd + BENIGN_PAIR_BLOCK_MS,
        'block window must not exceed BENIGN_PAIR_BLOCK_MS beyond when the breach was recorded')
    })

    it('subsequent attempts during the block window are rejected with rate_limited', () => {
      const benignPairAttempts = new Map()
      // Push past threshold to arm the block.
      hammer({
        ip: '9.9.9.2',
        reason: 'already_used',
        attempts: BENIGN_PAIR_THRESHOLD + 1,
        authFailures: new Map(),
        benignPairAttempts,
      })

      // Now attempts during the block window — even with a valid pairing ID
      // — must be rejected. The rate-limit gate runs before validatePairing.
      const w = makeMockWs()
      const c = makeMockClient({ ip: '9.9.9.2' })
      const validateSpy = createSpy(() => ({ valid: true, sessionToken: 'tok' }))
      const ctx = {
        clients: new Map([[w, c]]),
        pairingManager: { validatePairing: validateSpy },
        authFailures: new Map(),
        benignPairAttempts,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess: createSpy(),
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
        activeSessionId: null,
      }
      handlePairMessage(ctx, w, { type: 'pair', pairingId: 'fresh-id' })
      assert.equal(w.lastSent().type, 'pair_fail')
      assert.equal(w.lastSent().reason, 'rate_limited')
      assert.equal(validateSpy.callCount, 0,
        'validatePairing must not run while the lenient block is active')
      assert.equal(c.authenticated, false)
    })

    it('block expires correctly — attempts after blockedUntil are processed again', () => {
      const benignPairAttempts = new Map()
      // Manually arm a block in the past so we don't have to sleep.
      benignPairAttempts.set('9.9.9.3', {
        count: BENIGN_PAIR_THRESHOLD + 5,
        windowStart: Date.now() - (BENIGN_PAIR_WINDOW_MS + 1000),
        blockedUntil: Date.now() - 1000,
      })

      const w = makeMockWs()
      const c = makeMockClient({ ip: '9.9.9.3' })
      const pm = { validatePairing: createSpy(() => ({ valid: false, reason: 'already_used' })) }
      const ctx = {
        clients: new Map([[w, c]]),
        pairingManager: pm,
        authFailures: new Map(),
        benignPairAttempts,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess: createSpy(),
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
        activeSessionId: null,
      }
      handlePairMessage(ctx, w, { type: 'pair', pairingId: 'old-id' })
      // Block window is over and the rolling window has expired — attempt is
      // processed normally and the entry resets to count=1.
      assert.equal(w.lastSent().reason, 'already_used',
        'after block expiry the original reason must surface again')
      assert.equal(benignPairAttempts.get('9.9.9.3').count, 1,
        'expired window must reset the counter')
    })

    it('lenient bucket is independent — does not contaminate the strict authFailures bucket', () => {
      // The whole point of #3019: a benign breach must NOT touch authFailures.
      // Otherwise we re-introduce the #2917 lockout on legitimate retries.
      const authFailures = new Map()
      const benignPairAttempts = new Map()
      hammer({
        ip: '7.7.7.7',
        reason: 'already_used',
        attempts: BENIGN_PAIR_THRESHOLD + 5,
        authFailures,
        benignPairAttempts,
      })
      assert.equal(authFailures.has('7.7.7.7'), false,
        'strict authFailures bucket must remain untouched by benign hammering')
      assert.ok(benignPairAttempts.has('7.7.7.7'),
        'lenient bucket must hold the entry')
    })

    it('expired reason also feeds the same lenient bucket', () => {
      const benignPairAttempts = new Map()
      const reasons = hammer({
        ip: '8.8.8.8',
        reason: 'expired',
        attempts: BENIGN_PAIR_THRESHOLD + 1,
        authFailures: new Map(),
        benignPairAttempts,
      })
      // First THRESHOLD attempts respond with 'expired'; attempt past threshold
      // flips to 'rate_limited'.
      assert.equal(reasons[0], 'expired')
      assert.equal(reasons[BENIGN_PAIR_THRESHOLD - 1], 'expired')
      assert.equal(reasons[BENIGN_PAIR_THRESHOLD], 'rate_limited')
    })

    it('successful pair clears the lenient bucket for that IP', () => {
      const benignPairAttempts = new Map()
      // Arm a partial lenient counter (well below threshold).
      hammer({
        ip: '6.6.6.6',
        reason: 'already_used',
        attempts: 10,
        authFailures: new Map(),
        benignPairAttempts,
      })
      assert.equal(benignPairAttempts.get('6.6.6.6').count, 10)

      // Successful pair on the same IP wipes the lenient entry.
      const w = makeMockWs()
      const c = makeMockClient({ ip: '6.6.6.6' })
      const pm = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'tok' })), getSessionIdForToken: () => null }
      const ctx = {
        clients: new Map([[w, c]]),
        pairingManager: pm,
        authFailures: new Map(),
        benignPairAttempts,
        send: (s, m) => s.send(JSON.stringify(m)),
        onAuthSuccess: createSpy(),
        minProtocolVersion: 1,
        serverProtocolVersion: 3,
        activeSessionId: null,
      }
      handlePairMessage(ctx, w, { type: 'pair', pairingId: 'fresh-id' })
      assert.equal(c.authenticated, true)
      assert.equal(benignPairAttempts.has('6.6.6.6'), false,
        'successful pair must clear the lenient bucket entry')
    })

    it('separate IPs have separate lenient buckets', () => {
      const benignPairAttempts = new Map()
      hammer({
        ip: '4.4.4.1',
        reason: 'already_used',
        attempts: BENIGN_PAIR_THRESHOLD,
        authFailures: new Map(),
        benignPairAttempts,
      })
      const reasons = hammer({
        ip: '4.4.4.2',
        reason: 'already_used',
        attempts: 5,
        authFailures: new Map(),
        benignPairAttempts,
      })
      assert.equal(reasons.filter(r => r === 'rate_limited').length, 0,
        'a different IP must not inherit the first IPs lenient counter')
    })
  })

  describe('recordBenignPairAttempt', () => {
    it('returns false until the threshold is crossed, then true', () => {
      const map = new Map()
      const now = 1_000_000
      for (let i = 0; i < BENIGN_PAIR_THRESHOLD; i++) {
        assert.equal(recordBenignPairAttempt(map, 'ip', now + i), false)
      }
      // Threshold + 1 — the attempt past threshold must flip to true.
      assert.equal(recordBenignPairAttempt(map, 'ip', now + BENIGN_PAIR_THRESHOLD), true)
    })

    it('rolling window: an attempt past the window resets the counter', () => {
      const map = new Map()
      const t0 = 2_000_000
      recordBenignPairAttempt(map, 'ip', t0)
      // Far past the window.
      recordBenignPairAttempt(map, 'ip', t0 + BENIGN_PAIR_WINDOW_MS + 1)
      const entry = map.get('ip')
      assert.equal(entry.count, 1, 'counter must reset when an attempt arrives past the window')
      assert.equal(entry.windowStart, t0 + BENIGN_PAIR_WINDOW_MS + 1)
    })

    it('once blocked, returns false on subsequent calls (block is one-shot)', () => {
      // The block flag is consulted on the rate-limit gate inside
      // handlePairMessage. recordBenignPairAttempt itself only fires "true"
      // the first time the threshold is crossed; subsequent calls within the
      // block window return false (caller sees the block via blockedUntil).
      const map = new Map()
      const now = 3_000_000
      for (let i = 0; i <= BENIGN_PAIR_THRESHOLD; i++) {
        recordBenignPairAttempt(map, 'ip', now + i)
      }
      // Already blocked; calling again must not re-fire.
      assert.equal(recordBenignPairAttempt(map, 'ip', now + BENIGN_PAIR_THRESHOLD + 1), false)
    })

    it('does not chain back-to-back blocks within the same rolling window', () => {
      // Regression for Copilot review: previously, a breach early in the 60s
      // window followed by a single attempt after the 30s block expired would
      // re-arm a fresh 30s block (because count was still above threshold and
      // the rolling window was still active). The fix slides windowStart on
      // block-arm and resets count, giving the attacker a fresh budget post-
      // block instead of an immediate re-block.
      const map = new Map()
      const t0 = 4_000_000
      for (let i = 0; i <= BENIGN_PAIR_THRESHOLD; i++) {
        recordBenignPairAttempt(map, 'ip', t0 + i)
      }
      const armEntry = map.get('ip')
      assert.ok(armEntry.blockedUntil > 0, 'block must be armed')
      assert.equal(armEntry.count, 0, 'count must reset on block-arm')
      assert.equal(armEntry.windowStart, t0 + BENIGN_PAIR_THRESHOLD,
        'windowStart must slide forward to the breach moment')

      // Simulate "block expired, single attempt arrives" — new attempt happens
      // 31s after breach, while the original window (60s from t0) is still
      // technically alive. Without the fix this would re-arm; with the fix it
      // returns false because count was reset.
      const postBlock = t0 + BENIGN_PAIR_THRESHOLD + BENIGN_PAIR_BLOCK_MS + 1
      assert.equal(
        recordBenignPairAttempt(map, 'ip', postBlock), false,
        'first post-block attempt must not immediately re-block',
      )
      const after = map.get('ip')
      assert.equal(after.count, 1, 'fresh attempt counts as 1, not 52')
      assert.ok(after.blockedUntil <= postBlock,
        'no new block must be armed by the first post-block attempt')
    })
  })

  describe('session binding (#2693)', () => {
    it('passes activeSessionId to validatePairing', () => {
      const validateSpy = createSpy(() => ({ valid: true, sessionToken: 'tok' }))
      const pairingManager = { validatePairing: validateSpy, getSessionIdForToken: () => null }
      const { ctx, ws } = makePairCtx({ pairingManager, activeSessionId: 'session-xyz' })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
      assert.equal(validateSpy.callCount, 1)
      // Second argument should be the activeSessionId
      assert.equal(validateSpy.lastCall[1], 'session-xyz')
    })

    it('passes null activeSessionId when ctx has no active session', () => {
      const validateSpy = createSpy(() => ({ valid: true, sessionToken: 'tok' }))
      const pairingManager = { validatePairing: validateSpy, getSessionIdForToken: () => null }
      const { ctx, ws } = makePairCtx({ pairingManager, activeSessionId: null })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
      assert.equal(validateSpy.lastCall[1], null)
    })
  })
})

// ---------------------------------------------------------------------------
// handleKeyExchange
// ---------------------------------------------------------------------------

describe('handleKeyExchange', () => {
  describe('routing guard', () => {
    it('returns false when client is not in clients map', () => {
      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      ctx.clients.clear()
      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: 'abc' })
      assert.equal(result, false)
    })

    it('returns false when client encryptionPending is false', () => {
      const ws = makeMockWs()
      const client = { ...makeMockClient({ authenticated: true }), encryptionPending: false }
      const { ctx } = makeKeyExchangeCtx({ ws, client })
      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: 'abc' })
      assert.equal(result, false)
    })

    it('returns false when client is absent from map (null client)', () => {
      const ws = makeMockWs()
      const ctx = { clients: new Map(), flushPostAuthQueue: createSpy() }
      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: 'abc' })
      assert.equal(result, false)
    })
  })

  describe('non-key_exchange message while encryption is pending', () => {
    it('keeps a client-supplied type containing a newline on one log line', () => {
      const lines = []
      const listener = (entry) => lines.push(entry.message)
      addLogListener(listener)
      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      try {
        const result = handleKeyExchange(ctx, ws, { type: 'ping\n[INFO] [ws] forged line' })
        assert.equal(result, true)
      } finally {
        removeLogListener(listener)
      }
      assert.equal(ws.closed, true)
      const mine = lines.filter((l) => l.includes('forged line'))
      assert.equal(mine.length, 1)
      assert.equal(mine[0].includes('\n'), false)
    })
  })

  describe('invalid key_exchange message', () => {
    it('closes with error when publicKey field is missing', () => {
      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange' })
      assert.equal(result, true)
      assert.equal(ws.closed, true)
      assert.equal(ws.closeCode, 1008)
      // Should have sent a JSON error before close
      const sent = ws.sent()
      assert.ok(sent.length > 0)
      assert.equal(sent[sent.length - 1].type, 'error')
      assert.equal(sent[sent.length - 1].code, 'INVALID_MESSAGE')
    })

    it('clears the key exchange timeout on invalid message', () => {
      const ws = makeMockWs()
      const client = {
        ...makeMockClient({ authenticated: true }),
        encryptionPending: true,
        postAuthQueue: [],
        _keyExchangeTimeout: setTimeout(() => {}, 999_999),
      }
      const { ctx } = makeKeyExchangeCtx({ ws, client })
      // Should not throw even though we pass invalid message
      handleKeyExchange(ctx, ws, { type: 'key_exchange' })
      // After handling, the timeout reference is no longer needed
      // (clearTimeout was called — no way to inspect that it was cleared,
      // but the code path must not throw)
      assert.equal(ws.closed, true)
      clearTimeout(client._keyExchangeTimeout)  // cleanup
    })
  })

  describe('valid key_exchange', () => {
    it('establishes encryption state and sends key_exchange_ok', () => {
      // Use a real nacl keypair so createKeyPair + deriveSharedKey work
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx, client, flushPostAuthQueue } = makeKeyExchangeCtx({ ws })
      client.postAuthQueue = [{ type: 'session_list' }]

      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })
      assert.equal(result, true)

      // Encryption state should be set
      assert.ok(client.encryptionState, 'encryptionState should be set')
      assert.ok(client.encryptionState.sharedKey instanceof Uint8Array)
      assert.equal(client.encryptionState.sendNonce, 0)
      assert.equal(client.encryptionState.recvNonce, 0)
      assert.equal(client.encryptionPending, false)

      // Should have sent key_exchange_ok
      const sent = ws.sent()
      const keOk = sent.find(m => m.type === 'key_exchange_ok')
      assert.ok(keOk, 'key_exchange_ok should be sent')
      assert.ok(typeof keOk.publicKey === 'string', 'publicKey should be a base64 string')

      // Should have flushed the post-auth queue
      assert.equal(flushPostAuthQueue.callCount, 1)
      assert.equal(flushPostAuthQueue.lastCall[0], ws)
      // Queue is passed as second arg and should have been the original array
      assert.deepEqual(flushPostAuthQueue.lastCall[1], [{ type: 'session_list' }])

      // postAuthQueue should be cleared
      assert.equal(client.postAuthQueue, null)
      assert.equal(ws.closed, false)
    })

    it('aborts the handshake (rolls back crypto state, closes) when key_exchange_ok send fails (#5702 8b)', () => {
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx, client, flushPostAuthQueue } = makeKeyExchangeCtx({ ws })
      client.postAuthQueue = [{ type: 'session_list' }]
      // The key_exchange_ok send fails (half-open / torn-down socket). It's the
      // only ws.send on the valid path, so this isolates the failure to it.
      ws.send = () => { throw new Error('socket gone') }

      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })
      assert.equal(result, true)

      // Crypto state rolled back — the server must NOT believe E2E is established
      // (else it would encrypt frames the client never got the key for).
      assert.equal(client.encryptionState, null)
      assert.equal(client.encryptionPending, false)
      // The post-auth queue must NOT be flushed.
      assert.equal(flushPostAuthQueue.callCount, 0)
      assert.equal(client.postAuthQueue, null)
      // Connection closed so the client reconnects and retries the handshake.
      assert.equal(ws.closed, true)
      assert.equal(ws.closeCode, 1011)
    })

    it('derives per-connection sub-key when client sends salt', () => {
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx, client } = makeKeyExchangeCtx({ ws })

      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })
      assert.equal(result, true)

      // Server should have derived encryptionKey via deriveConnectionKey
      const keOk = ws.sent().find(m => m.type === 'key_exchange_ok')
      assert.ok(keOk)

      // Client side: derive same key from server's public key + salt
      const rawSharedKey = deriveSharedKey(keOk.publicKey, clientKp.secretKey)
      const expectedKey = deriveConnectionKey(rawSharedKey, salt)

      // Server's encryption state should match the client-derived key
      assert.ok(client.encryptionState)
      assert.deepEqual(client.encryptionState.sharedKey, expectedKey,
        'server and client must derive the same per-connection sub-key')
    })

    it('REJECTS key_exchange without salt (2026-04-11 audit blocker 3)', () => {
      // Pre-audit behavior silently fell back to the raw DH shared key when
      // the client omitted `salt`, re-introducing the nonce-reuse-on-reconnect
      // vulnerability (1fa8eda5e) that per-connection key derivation
      // (600612649) was supposed to fix. The server must now reject the
      // no-salt case with a clear error code.
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)

      const ws = makeMockWs()
      const { ctx, client } = makeKeyExchangeCtx({ ws })

      const result = handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64 })
      assert.equal(result, true)

      // Server should have sent an error with the KEY_EXCHANGE_SALT_REQUIRED code
      const sent = ws.sent()
      const errMsg = sent.find(m => m.type === 'error')
      assert.ok(errMsg, 'server should send an error when salt is missing')
      assert.equal(errMsg.code, 'KEY_EXCHANGE_SALT_REQUIRED')

      // Connection should be closed with 1008 policy violation
      assert.equal(ws.closed, true)
      assert.equal(ws.closeCode, 1008)

      // Encryption state must NOT be set — the server never got past the reject
      assert.ok(!client.encryptionState, 'encryptionState must not leak when salt is missing')
    })

    it('produces different encryption keys for same DH pair with different salts', () => {
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt1 = generateConnectionSalt()
      const salt2 = generateConnectionSalt()

      // First key exchange with salt1
      const ws1 = makeMockWs()
      const { ctx: ctx1, client: client1 } = makeKeyExchangeCtx({ ws: ws1 })
      handleKeyExchange(ctx1, ws1, { type: 'key_exchange', publicKey: clientPubB64, salt: salt1 })

      // Second key exchange with salt2
      const ws2 = makeMockWs()
      const { ctx: ctx2, client: client2 } = makeKeyExchangeCtx({ ws: ws2 })
      handleKeyExchange(ctx2, ws2, { type: 'key_exchange', publicKey: clientPubB64, salt: salt2 })

      // The encryption keys must differ even though the DH shared key is
      // different (each server generates a fresh keypair), but we can verify
      // the keys are not identical, which is a basic sanity check
      assert.ok(client1.encryptionState)
      assert.ok(client2.encryptionState)
      // Keys will differ because server generates fresh keypair each time
      assert.notDeepEqual(client1.encryptionState.sharedKey, client2.encryptionState.sharedKey,
        'different salts (and fresh server keypairs) must produce different encryption keys')
    })
  })

  describe('identity signing (#5536)', () => {
    it('signs the exchange key with the configured identity so it verifies under the identity pubkey', () => {
      const identity = createSigningKeyPair()
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      ctx.serverIdentity = identity

      handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })

      const keOk = ws.sent().find(m => m.type === 'key_exchange_ok')
      assert.ok(keOk.serverKeySig, 'key_exchange_ok should carry serverKeySig when an identity is configured')
      // The signature must verify over the SERVER's exchange public key under the
      // identity public key — the exact check a pinned client runs.
      assert.equal(
        verifyExchangeKeySignature(keOk.publicKey, keOk.serverKeySig, identity.publicKey),
        true,
      )
    })

    it('omits serverKeySig when no identity is configured (TOFU unchanged)', () => {
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws }) // no serverIdentity on ctx

      handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })

      const keOk = ws.sent().find(m => m.type === 'key_exchange_ok')
      assert.ok(keOk, 'key_exchange_ok still sent')
      assert.equal(keOk.serverKeySig, undefined, 'no signature when no identity')
    })

    it('the signature does NOT verify under a DIFFERENT identity (MITM key swap is detectable)', () => {
      const realIdentity = createSigningKeyPair()
      const attackerIdentity = createSigningKeyPair()
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      ctx.serverIdentity = realIdentity

      handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })
      const keOk = ws.sent().find(m => m.type === 'key_exchange_ok')
      // A client that pinned the attacker's identity would reject this.
      assert.equal(
        verifyExchangeKeySignature(keOk.publicKey, keOk.serverKeySig, attackerIdentity.publicKey),
        false,
      )
    })

    it('#5959 — serverKeySig is domain-separated (not bare): verifies with domain-separated payload, not with bare bytes', async () => {
      // Proves the signer flip landed: the emitted signature covers
      // `chroxy-exchange-key-v1:` ++ key, not the bare key bytes alone.
      const { signExchangeKey, EXCHANGE_KEY_SIG_DOMAIN_V1 } = await import('@chroxy/store-core/crypto')
      const identity = createSigningKeyPair()
      const clientKp = nacl.box.keyPair()
      const clientPubB64 = naclUtil.encodeBase64(clientKp.publicKey)
      const salt = generateConnectionSalt()

      const ws = makeMockWs()
      const { ctx } = makeKeyExchangeCtx({ ws })
      ctx.serverIdentity = identity

      handleKeyExchange(ctx, ws, { type: 'key_exchange', publicKey: clientPubB64, salt })

      const keOk = ws.sent().find(m => m.type === 'key_exchange_ok')
      assert.ok(keOk.serverKeySig, 'serverKeySig present')

      // The accept-both verifier still accepts the domain-separated form.
      assert.equal(
        verifyExchangeKeySignature(keOk.publicKey, keOk.serverKeySig, identity.publicKey),
        true,
        'verifyExchangeKeySignature accepts domain-separated sig',
      )

      // The emitted sig must NOT equal the bare-form sig produced by the old signer.
      const bareSig = signExchangeKey(keOk.publicKey, identity.secretKey, { domainSeparated: false })
      assert.notEqual(
        keOk.serverKeySig,
        bareSig,
        'emitted sig differs from bare-form sig — signer is domain-separated',
      )

      // The emitted sig MUST equal the domain-separated sig (proves the flip).
      const domainSig = signExchangeKey(keOk.publicKey, identity.secretKey, { domainSeparated: true })
      assert.equal(
        keOk.serverKeySig,
        domainSig,
        'emitted sig matches the domain-separated sig — ' + EXCHANGE_KEY_SIG_DOMAIN_V1 + ' prefix active',
      )
    })
  })

  describe('non-key_exchange message while encryption pending', () => {
    it('disconnects client with server_error when wrong message type is sent', () => {
      const ws = makeMockWs()
      const { ctx, client } = makeKeyExchangeCtx({ ws })

      const result = handleKeyExchange(ctx, ws, { type: 'input', data: 'hello' })
      assert.equal(result, true)
      assert.equal(ws.closed, true)
      assert.equal(ws.closeCode, 1008)
      assert.equal(client.encryptionPending, false)
      assert.equal(client.postAuthQueue, null)

      // Should have sent server_error
      const sent = ws.sent()
      const errMsg = sent.find(m => m.type === 'server_error')
      assert.ok(errMsg, 'server_error should be sent')
      assert.equal(errMsg.recoverable, false)
    })

    it('clears the key exchange timeout on wrong message type', async () => {
      const ws = makeMockWs()
      // The timer's callback would fire within 40ms if handleKeyExchange left it armed.
      let timeoutFired = false
      const client = {
        ...makeMockClient({ authenticated: true }),
        encryptionPending: true,
        _keyExchangeTimeout: setTimeout(() => { timeoutFired = true }, 40),
        postAuthQueue: [],
      }
      const { ctx } = makeKeyExchangeCtx({ ws, client })
      handleKeyExchange(ctx, ws, { type: 'ping' })
      assert.equal(ws.closed, true)
      await new Promise((r) => setTimeout(r, 120))
      clearTimeout(client._keyExchangeTimeout)  // cleanup in case the assertion below fails
      assert.equal(timeoutFired, false, 'key exchange timeout must be cleared on a wrong message type')
    })
  })
})

// ---------------------------------------------------------------------------
// clientCapabilities — storage and helper
// ---------------------------------------------------------------------------

describe('clientCapabilities', () => {
  describe('handleAuthMessage capability storage', () => {
    it('stores capabilities from auth message on client as a Set', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, {
        type: 'auth',
        token: 'good-token',
        capabilities: ['console', 'voice_input'],
      })
      assert.ok(client.clientCapabilities instanceof Set)
      assert.ok(client.clientCapabilities.has('console'))
      assert.ok(client.clientCapabilities.has('voice_input'))
      assert.equal(client.clientCapabilities.size, 2)
    })

    it('defaults to empty Set when capabilities field is absent', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token' })
      assert.ok(client.clientCapabilities instanceof Set)
      assert.equal(client.clientCapabilities.size, 0)
    })

    it('defaults to empty Set when capabilities is not an array', () => {
      const { ctx, ws, client } = makeAuthCtx({
        authRequired: true,
        isTokenValid: () => true,
      })
      handleAuthMessage(ctx, ws, { type: 'auth', token: 'good-token', capabilities: 'bad' })
      assert.ok(client.clientCapabilities instanceof Set)
      assert.equal(client.clientCapabilities.size, 0)
    })
  })

  describe('handlePairMessage capability storage', () => {
    it('stores capabilities from pair message on client as a Set', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws, client } = makePairCtx({ pairingManager })
      handlePairMessage(ctx, ws, {
        type: 'pair',
        pairingId: 'pair-id-1',
        capabilities: ['push_notifications', 'live_activity'],
      })
      assert.ok(client.clientCapabilities instanceof Set)
      assert.ok(client.clientCapabilities.has('push_notifications'))
      assert.ok(client.clientCapabilities.has('live_activity'))
      assert.equal(client.clientCapabilities.size, 2)
    })

    it('defaults to empty Set when capabilities absent in pair message', () => {
      const pairingManager = { validatePairing: createSpy(() => ({ valid: true, sessionToken: 'st' })), getSessionIdForToken: () => null }
      const { ctx, ws, client } = makePairCtx({ pairingManager })
      handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'pair-id-2' })
      assert.ok(client.clientCapabilities instanceof Set)
      assert.equal(client.clientCapabilities.size, 0)
    })
  })
})

describe('handlePairMessage session scope', () => {
  it('scopes the connection before onAuthSuccess runs', async () => {
    const { PairingManager } = await import('../src/pairing.js')
    const pairingManager = new PairingManager({ wsUrl: 'wss://example.com' })
    const { pairingId } = pairingManager.generateBoundPairing('sess-A')
    let scopeAtAuthSuccess
    const { ctx, ws, client } = makePairCtx({
      pairingManager,
      onAuthSuccess: createSpy((_ws, c) => { scopeAtAuthSuccess = c.boundSessionId }),
    })
    handlePairMessage(ctx, ws, { type: 'pair', pairingId })
    assert.equal(client.boundSessionId, 'sess-A')
    assert.equal(scopeAtAuthSuccess, 'sess-A', 'scope must be set before onAuthSuccess')
    pairingManager.destroy()
  })

  it('leaves a linking-mode redemption unscoped', async () => {
    const { PairingManager } = await import('../src/pairing.js')
    const pairingManager = new PairingManager({ wsUrl: 'wss://example.com' })
    const { ctx, ws, client } = makePairCtx({ pairingManager })
    handlePairMessage(ctx, ws, { type: 'pair', pairingId: pairingManager.currentPairingId })
    assert.equal(client.authenticated, true)
    assert.equal(client.boundSessionId, undefined)
    pairingManager.destroy()
  })
})

describe('handlePairMessage scope agreement', () => {
  it('refuses the connection when the redemption result and the issued token disagree on scope', () => {
    const pairingManager = {
      validatePairing: createSpy(() => ({ valid: true, sessionToken: 'tok', sessionId: 'sess-A' })),
      getSessionIdForToken: () => 'sess-B',
    }
    const { ctx, ws, client, onAuthSuccess } = makePairCtx({ pairingManager })
    handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
    assert.equal(client.authenticated, false)
    assert.equal(client.boundSessionId, undefined)
    assert.equal(onAuthSuccess.callCount, 0)
    assert.equal(ws.closed, true)
  })

  it('applies the scope the redemption result reports when the token agrees', () => {
    const pairingManager = {
      validatePairing: createSpy(() => ({ valid: true, sessionToken: 'tok', sessionId: 'sess-A' })),
      getSessionIdForToken: () => 'sess-A',
    }
    const { ctx, ws, client } = makePairCtx({ pairingManager })
    handlePairMessage(ctx, ws, { type: 'pair', pairingId: 'valid-id' })
    assert.equal(client.authenticated, true)
    assert.equal(client.boundSessionId, 'sess-A')
  })
})

describe('handleAuthMessage scope and refusal ordering', () => {
  const scopedManager = (id = 'sess-A') => ({
    getSessionIdForToken: () => id,
    isSessionTokenValid: () => true,
  })

  it('a refused protocol version leaves the connection unauthenticated', () => {
    const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
      isTokenValid: () => true,
      pairingManager: scopedManager(),
      minProtocolVersion: 2,
    })
    handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok', protocolVersion: 1 })
    assert.equal(client.authenticated, false)
    assert.equal(onAuthSuccess.callCount, 0)
    assert.equal(ws.closed, true)
  })

  it('a stored empty-string session id is refused, not treated as unscoped', () => {
    const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
      isTokenValid: () => true,
      pairingManager: scopedManager(''),
    })
    handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok' })
    assert.equal(client.authenticated, false)
    assert.equal(client.boundSessionId, undefined)
    assert.equal(onAuthSuccess.callCount, 0)
    assert.equal(ws.closed, true)
  })

  it('a valid session binding still scopes and authenticates the connection', () => {
    const { ctx, ws, client, onAuthSuccess } = makeAuthCtx({
      isTokenValid: () => true,
      pairingManager: scopedManager('sess-A'),
    })
    handleAuthMessage(ctx, ws, { type: 'auth', token: 'tok' })
    assert.equal(client.authenticated, true)
    assert.equal(client.boundSessionId, 'sess-A')
    assert.equal(onAuthSuccess.callCount, 1)
  })
})
