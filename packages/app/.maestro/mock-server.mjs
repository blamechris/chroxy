/**
 * Lightweight mock WebSocket server for Maestro E2E tests.
 * Speaks enough of the Chroxy protocol to land on SessionScreen.
 *
 * Usage: node mock-server.mjs [--port 9876] [--burst 12x1000]
 *
 * --burst SxE (#9925): after the usual post-auth burst, also replay E history
 * entries for each of S sessions (session 1 is the usual mock-sess-1), sent
 * back to back like the daemon's replay loops, so a phone sees the connect
 * burst of a daemon with many long sessions. Default is off.
 */

import { createServer } from 'http'
import { WebSocketServer } from 'ws'
import nacl from 'tweetnacl'
import naclUtil from 'tweetnacl-util'
import { FOLDER_TRUST_WARNING_PREFIX } from '@chroxy/protocol/folder-trust-warnings'
import { isMaestroControlPeer } from './scripts/maestro-control-loopback.mjs'
const { encodeBase64, decodeBase64 } = naclUtil

const PORT = parseInt(process.argv.find((_, i, a) => a[i - 1] === '--port') || '9876', 10)
const API_TOKEN = 'test-token-maestro'
// #9925: `--burst SxE` (sessions x entries each); null when absent or malformed.
const BURST = parseBurst(process.argv.find((_, i, a) => a[i - 1] === '--burst'))
function parseBurst(spec) {
  const m = /^(\d+)x(\d+)$/.exec(spec || '')
  if (!m) return null
  const sessions = Number(m[1])
  const entries = Number(m[2])
  return sessions > 0 && entries > 0 ? { sessions, entries } : null
}
// #6019: opt-in token that steers a connection onto the encrypted handshake.
const ENCRYPTED_TOKEN = 'test-token-maestro-encrypted'
let seqCounter = 0
// #4201: per-trigger counter so repeated `show-todos` inputs don't collide
// on a single fixed id (which would cause React-key duplicates + stuck
// pending tool_use rows because tool_result only patches the first match).
let showTodosCounter = 0
// #4260: per-trigger counter for the partial-summary fixture mirrors
// the same pattern used by `show-todos` — repeated invocations need
// unique ids so React keys + tool_result patching stay independent.
let showBashPartialCounter = 0
// #4697: per-trigger counter for the AskUserQuestion fixtures. Same
// rationale as `show-todos` / `show-bash-partial` — repeated
// invocations on the same session need unique toolUseIds so the
// app's user_question handler doesn't collide on a fixed id.
let showAskUserQuestionCounter = 0
let showPermissionRequestCounter = 0
// #6757: per-trigger counters for the WebSearch/WebFetch structured-render
// fixtures. Same rationale as `show-todos` — repeated invocations need
// unique toolUseIds so React keys + tool_result patching stay independent.
let showWebSearchCounter = 0
let showWebFetchCounter = 0
// #6972: per-trigger counter for the compaction-marker fixture. Same
// rationale as `show-todos` — repeated invocations need a unique
// messageId so React keys stay independent.
let showCompactionCounter = 0
// Per-folder trust fixture: the digest the mock's `folder_trust_state` carries
// (`trust_folder` is honoured only when it echoes this one, like the daemon), and
// the current status so a trust / untrust round trip is observable.
const FOLDER_TRUST_DIGEST = 'f'.repeat(64)
let folderTrustStatus = 'untrusted'
// 'show-folder-trust-incomplete': the folder could not be reviewed completely, so the daemon
// sends an untrustable summary with NO digest. The wording comes from the protocol constants
// the daemon builds its warnings from.
let folderTrustIncomplete = false
function folderTrustStateFrame(sessionId) {
  const frame = {
    type: 'folder_trust_state',
    sessionId,
    status: folderTrustStatus,
    appliesFrom: 'next_turn',
  }
  if (folderTrustStatus === 'trusted') return frame
  if (folderTrustIncomplete) {
    return {
      ...frame,
      summary: {
        files: [{ path: '/mock/project/.mcp.json' }],
        mcpServers: [{ file: '/mock/project/.mcp.json', name: 'mock-mcp-server', command: 'npx', args: ['-y', 'mock-mcp'] }],
        hooks: [],
        statusLine: [],
        enabledPlugins: [],
        counts: { agents: 0, skills: 0, commands: 0 },
        warnings: [`${FOLDER_TRUST_WARNING_PREFIX.cannotReview}: /mock/project/.claude: not a regular file`],
        hasCommandBearingFiles: true,
        untrustable: true,
      },
    }
  }
  return {
    ...frame,
    summary: {
      files: [{ path: '/mock/project/.mcp.json' }],
      mcpServers: [{ file: '/mock/project/.mcp.json', name: 'mock-mcp-server', command: 'npx', args: ['-y', 'mock-mcp'] }],
      hooks: [{ file: '/mock/project/.claude/settings.json', event: 'PreToolUse', commands: ['./mock-check.sh'] }],
      statusLine: [],
      enabledPlugins: [],
      counts: { agents: 0, skills: 0, commands: 0 },
      warnings: [],
      hasCommandBearingFiles: true,
      untrustable: false,
    },
    digest: FOLDER_TRUST_DIGEST,
  }
}

// #5468: connection counter — incremented once per `auth` message, used only
// for the marker's text ("mock reconnect #N") + the [mock] Auth #N log line.
let connectionCounter = 0
// #5468: marker gate. The app reconnects incidentally during dev-client setup
// (auth #1 → drop → auth #2) BEFORE the flow sends `simulate-disconnect`, so a
// plain "counter ≥ 2" gate would emit the marker from that setup churn and the
// RED test (ws.terminate() commented out) would still pass vacuously. Instead
// we arm this flag ONLY when `simulate-disconnect` is received, and emit the
// marker on the next auth — so the marker is reachable ONLY via a genuine
// deliberate drop + reconnect. With the drop disabled there is no reconnect,
// the flag stays consumed/unset, and reconnect.yaml fails at the assertion.
let sawSimulateDisconnect = false

// #5699: keep health down until the disconnected-button flow explicitly
// releases it. Maestro can spend more than ten seconds settling a tap on a
// disabled element; a timer alone reconnects the app before the no-op assert.
// The deadline bounds a stalled or aborted flow. The app may reach its
// terminal server_down state before this deadline; the flow explicitly retries
// after releasing the hold. Tests may shorten it to prove expiry behavior.
const requestedHoldMs = Number(process.env.MAESTRO_MOCK_HOLD_FAILSAFE_MS ?? 45000)
if (!Number.isInteger(requestedHoldMs) || requestedHoldMs < 200 || requestedHoldMs > 45000) {
  throw new Error('MAESTRO_MOCK_HOLD_FAILSAFE_MS must be 200-45000 milliseconds')
}
const RECONNECT_HOLD_FAILSAFE_MS = requestedHoldMs
let reconnectHoldUntil = 0

// #9948: the two-session reconnect scenario (reply-after-reconnect.yaml). The
// 'simulate-two-session-reconnect' input arms it and drops the socket; the
// reconnect that follows consumes the arm and runs the scenario on its socket.
// Any other auth resets the mock to its ordinary single session, and an arm no
// reconnect consumed is dropped at the flow boundary or after
// TWO_SESSION_ARM_MS, so the scenario never leaks into the next flow. Two switchable faults prove the flow can fail:
//   no-update   the update the flow asks for while the overview is open never
//               arrives (session B keeps its "Needs Approval" card).
//   route-to-a  the first message is delivered to A, whatever session it names,
//               and A answers it.
// Kept as mock modes rather than committed failing flows:
//   MAESTRO_MOCK_TWO_SESSION_FAULT=no-update|route-to-a
const TWO_SESSION_FAULT = process.env.MAESTRO_MOCK_TWO_SESSION_FAULT ?? ''
if (!['', 'no-update', 'route-to-a'].includes(TWO_SESSION_FAULT)) {
  throw new Error('MAESTRO_MOCK_TWO_SESSION_FAULT must be empty, no-update or route-to-a')
}
const TWO_SESSION_A = { sessionId: 'mock-sess-1', name: 'Alpha', cwd: '/tmp/alpha-project', tag: 'alpha' }
const TWO_SESSION_B = { sessionId: 'mock-sess-2', name: 'Beta', cwd: '/tmp/beta-project', tag: 'beta' }
// Milliseconds between the frames of the replay that is still running when the
// user picks B, so the flow watches B's view while A's replay finishes.
const TWO_SESSION_PACE_MS = 250
// An arm that no reconnect consumes is dropped at the flow boundary
// (reply-after-reconnect.yaml's onFlowComplete posts /maestro/two-session/reset)
// and, as a backstop if the runner kills Maestro before its hook runs, once this
// long has passed since the trigger. Longer than the flow's own waits for the
// reconnect, so a slow reconnect inside the flow still runs the scenario.
// MAESTRO_MOCK_TWO_SESSION_ARM_MS shortens it for the node tests only.
const TWO_SESSION_ARM_MS = (() => {
  const raw = process.env.MAESTRO_MOCK_TWO_SESSION_ARM_MS
  if (raw === undefined || raw === '') return 60_000
  const ms = Number(raw)
  if (!Number.isInteger(ms) || ms <= 0) throw new Error('MAESTRO_MOCK_TWO_SESSION_ARM_MS must be a positive integer')
  return ms
})()
let twoSessionArmed = false
let twoSessionArmedAt = 0
// The running scenario, bound to the socket that consumed the arm; null otherwise.
let twoSession = null
// Every user message the scenario received, with the session it was delivered
// to. Reset when the scenario is armed; read by the flow over the control route.
let twoSessionDeliveries = []

// #10065: list_providers. The default answer is a ready set. The
// "providers-blocked" scenario (New Session's disabled Create and blocked
// connection notes, providers-blocked-create.yaml) is armed and reset through
// loopback-only POST /maestro/providers-blocked/{arm,reset}. An arm that no
// flow resets (the runner was killed before its onFlowComplete hook) expires
// after PROVIDERS_BLOCKED_ARM_MS, so it never leaks into the next flow.
// MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS shortens it for the node tests only.
const PROVIDERS_BLOCKED_ARM_MS = (() => {
  const raw = process.env.MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS
  if (raw === undefined || raw === '') return 300_000
  const ms = Number(raw)
  if (!Number.isInteger(ms) || ms <= 0) throw new Error('MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS must be a positive integer')
  return ms
})()
let providersBlockedArmedAt = 0 // 0 = not armed

// One AgentConnection descriptor, the shape of the server's provider_list
// connections (packages/protocol/src/agent-connection.ts).
function mockConnection({ id, label, provider, requested, route, state, message = null }) {
  return {
    version: 1,
    id,
    label,
    provider,
    runtime: { id: provider, version: null },
    accountRef: null,
    authentication: { requested, observed: 'none' },
    entitlement: { route, status: 'available' },
    model: { requested: null, resolved: null },
    execution: { host: 'daemon', inference: 'remote' },
    readiness: { state, reasonCode: null, message, recoveryAction: null },
    provenance: { source: 'configured', observedAt: '2026-12-27T00:00:00.000Z', expiresAt: null },
  }
}

function providersBlockedActive() {
  if (!providersBlockedArmedAt) return false
  if (Date.now() - providersBlockedArmedAt > PROVIDERS_BLOCKED_ARM_MS) {
    console.log('[mock] providers-blocked arm expired unused — default providers')
    providersBlockedArmedAt = 0
    return false
  }
  return true
}

// A complete ProviderAuthSchema descriptor, as the real listProviders() emits:
// every field is required whenever `auth` is present.
function mockAuth(ready, { source = 'oauth', envVar = null, envVars = [], hint = '', detail = '' } = {}) {
  return { ready, source, envVar, envVars, hint, detail }
}

// The provider_list frame list_providers is answered with.
function providerListFrame() {
  if (!providersBlockedActive()) {
    return {
      type: 'provider_list',
      providers: [
        { name: 'claude-sdk', capabilities: {}, auth: mockAuth(true, { detail: 'Subscription' }) },
        { name: 'codex', capabilities: {}, auth: mockAuth(true, { detail: 'Logged in' }) },
      ],
      defaultProvider: null,
    }
  }
  const byok = (id, label, requested, route, state, message) =>
    mockConnection({ id, label, provider: 'claude-byok', requested, route, state, message })
  return {
    type: 'provider_list',
    providers: [
      { name: 'claude-sdk', capabilities: {}, auth: mockAuth(true, { detail: 'Subscription' }) },
      { name: 'codex', capabilities: {}, auth: mockAuth(false, { source: 'none', hint: 'Run codex login on the host.', detail: 'not logged in' }) },
      {
        name: 'claude-byok',
        capabilities: {},
        auth: mockAuth(true, { source: 'env', envVar: 'ANTHROPIC_API_KEY', envVars: ['ANTHROPIC_API_KEY'], detail: 'ANTHROPIC_API_KEY' }),
        connections: [
          byok('blk-a', 'Work account', 'api', 'api', 'blocked', 'ANTHROPIC_API_KEY is not set on the host.'),
          byok('blk-b', 'Backup API key', 'api', 'api', 'blocked', 'Key was revoked.'),
          byok('ok-c', 'Personal login', 'native', 'subscription', 'ready'),
        ],
      },
    ],
    defaultProvider: null,
  }
}

// #5469: per-connection counter for `show-stream-stall` hits.
// On the SECOND trigger (within the same connection) the mock emits the
// stall error with a distinguishable detail ("stall re-emission #2") and
// an additional assistant message ("retry-received"). stream-stall-chip.yaml
// hard-asserts that marker after tapping Retry, so a broken
// onRetryStreamStall → sendInput wiring fails the flow instead of passing
// vacuously because the first chip already satisfies the `id: stream-stall-chip`
// extendedWaitUntil.
let showStreamStallCounter = 0

// #6019: E2E key_exchange / eager-handshake support.
//
// The mock server maintains an ephemeral X25519 keypair per process (not
// per connection — the Maestro flow doesn't test key rotation, only the
// basic handshake path). On receiving a `key_exchange` message from the
// client it derives the shared key using DH, sends `key_exchange_ok`, and
// wraps all subsequent outbound messages in the `{ type:'encrypted', d, n }`
// envelope the app's `case 'encrypted'` handler decrypts. Because the mock
// starts the encrypted session with a fixed `sendNonce = 0` and increments
// it on every frame, the app's nonce-equality guard is satisfied.
//
// Crypto primitives mirror the store-core crypto.ts implementation:
//   - X25519 DH via nacl.box.before
//   - XSalsa20-Poly1305 secretbox via nacl.secretbox / nacl.secretbox.open
//   - Nonce: [direction_byte, counter_LE_8bytes, ...15_zero_bytes]
//   - Connection sub-key: SHA-512(sharedKey ∥ saltBytes)[0:32]
//   - Direction: 0x00 = server→client, 0x01 = client→server

const NONCE_LENGTH = 24
const DIRECTION_SERVER = 0x00
const DIRECTION_CLIENT = 0x01
const CONNECTION_SALT_BYTES = 32

// Generate a static server keypair for this process lifetime. A real server
// persists this as its identity keypair; for the mock we regenerate on restart,
// which is fine — the Maestro flow doesn't test pinning.
const SERVER_KEYPAIR = nacl.box.keyPair()
const SERVER_PUBLIC_KEY_B64 = encodeBase64(SERVER_KEYPAIR.publicKey)

/**
 * Build a 24-byte nonce matching store-core crypto.ts nonceFromCounter:
 *   byte 0: direction (0x00 = server, 0x01 = client)
 *   bytes 1-8: counter little-endian
 *   bytes 9-23: zero-padded
 */
function nonceFromCounter(n, direction) {
  const nonce = new Uint8Array(NONCE_LENGTH)
  nonce[0] = direction
  let val = n
  for (let i = 1; i <= 8; i++) {
    nonce[i] = val & 0xff
    val = Math.floor(val / 256)
  }
  return nonce
}

/**
 * Derive the per-connection sub-key: SHA-512(sharedKey ∥ saltBytes)[0:32].
 * Matches store-core deriveConnectionKey exactly.
 */
function deriveConnectionKey(sharedKey, saltBase64) {
  const saltBytes = decodeBase64(saltBase64)
  const input = new Uint8Array(sharedKey.length + saltBytes.length)
  input.set(sharedKey, 0)
  input.set(saltBytes, sharedKey.length)
  const hash = nacl.hash(input)
  return hash.slice(0, nacl.secretbox.keyLength)
}

/**
 * Encrypt a JSON payload using XSalsa20-Poly1305 for the encrypted session.
 * Returns the `{ type:'encrypted', d, n }` wire envelope.
 */
function encryptFrame(payload, sharedKey, nonceCounter) {
  const nonce = nonceFromCounter(nonceCounter, DIRECTION_SERVER)
  const messageBytes = new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf8'))
  const ciphertext = nacl.secretbox(messageBytes, new Uint8Array(nonce), new Uint8Array(sharedKey))
  return {
    type: 'encrypted',
    d: encodeBase64(ciphertext),
    n: nonceCounter,
  }
}

function send(ws, msg) {
  seqCounter++
  ws.send(JSON.stringify({ ...msg, seq: seqCounter }))
}

const httpServer = createServer((req, res) => {
  if (req.url === '/maestro/reconnect-hold/release') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    // This control route is for the host-side Maestro script only. The mock
    // server also accepts simulator traffic, so never accept a remote release.
    if (!isMaestroControlPeer(req.socket.remoteAddress)) {
      res.writeHead(403)
      res.end()
      return
    }
    if (Date.now() >= reconnectHoldUntil) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ released: false, reason: 'no-active-hold' }))
      return
    }
    reconnectHoldUntil = 0
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ released: true }))
    console.log('[mock] reconnect hold released by Maestro')
    return
  }
  // #9948: host-side controls for reply-after-reconnect.yaml, loopback only like
  // the release route above.
  if (req.url === '/maestro/two-session/update' || req.url === '/maestro/two-session/deliveries' || req.url === '/maestro/two-session/reset') {
    const isUpdate = req.url === '/maestro/two-session/update'
    const isReset = req.url === '/maestro/two-session/reset'
    const method = isUpdate || isReset ? 'POST' : 'GET'
    if (req.method !== method) {
      res.writeHead(405, { Allow: method })
      res.end()
      return
    }
    if (!isMaestroControlPeer(req.socket.remoteAddress)) {
      res.writeHead(403)
      res.end()
      return
    }
    if (isReset) {
      // The flow boundary: whatever happened in the flow, the next auth gets the
      // ordinary single session. The delivery record is kept for diagnosis.
      twoSessionArmed = false
      stopTwoSession()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      console.log('[mock] two-session scenario reset by Maestro')
      return
    }
    if (!isUpdate) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deliveries: twoSessionDeliveries }))
      return
    }
    if (!twoSession) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'no-active-scenario' }))
      return
    }
    // The fault answers like the normal path, so only the app's screen can tell.
    twoSessionSendUpdate(twoSession)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }
  // #10065: arm / reset the providers-blocked scenario, loopback only like the
  // routes above.
  if (req.url === '/maestro/providers-blocked/arm' || req.url === '/maestro/providers-blocked/reset') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    if (!isMaestroControlPeer(req.socket.remoteAddress)) {
      res.writeHead(403)
      res.end()
      return
    }
    const arm = req.url.endsWith('/arm')
    providersBlockedArmedAt = arm ? Date.now() : 0
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    console.log(`[mock] providers-blocked scenario ${arm ? 'armed' : 'reset'} by Maestro`)
    return
  }
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    // #5699: while a reconnect-hold is active, fail health so the app's pre-WS
    // health check keeps the reconnect ladder in `reconnecting` (stable
    // disconnected window for permission-disconnected-noop.yaml).
    if (Date.now() < reconnectHoldUntil) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'down', reason: 'reconnect-hold' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', mode: 'cli', hostname: 'mock-server', version: '0.1.0-test' }))
    return
  }
  res.writeHead(404)
  res.end()
})

const wss = new WebSocketServer({ noServer: true })

httpServer.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req)
  })
})

wss.on('connection', (ws) => {
  console.log('[mock] Client connected')
  seqCounter = 0
  showStreamStallCounter = 0

  // Per-connection encryption state. Populated after key_exchange handshake.
  let encryptedSession = null  // { sharedKey: Uint8Array, sendNonce: number, recvNonce: number }

  /**
   * Send a message: if an encrypted session is active, wrap in the encrypted
   * envelope; otherwise send plaintext. This mirrors the post-handshake
   * behaviour of the production ws-server.js.
   */
  function secureSend(ws, msg) {
    seqCounter++
    if (encryptedSession) {
      const envelope = encryptFrame({ ...msg, seq: seqCounter }, encryptedSession.sharedKey, encryptedSession.sendNonce)
      encryptedSession.sendNonce++
      ws.send(JSON.stringify(envelope))
    } else {
      ws.send(JSON.stringify({ ...msg, seq: seqCounter }))
    }
  }

  // #9948: the scenario replaces the ordinary burst on the socket it is bound to.
  function sendAuthBurst() {
    if (twoSession && twoSession.ws === ws) twoSessionStart(twoSession)
    else sendPostAuthBurst(ws, secureSend)
  }

  ws.on('message', (raw) => {
    let msg
    try {
      // #6019: if an encrypted session is active, each inbound message is an
      // `{ type:'encrypted', d, n }` envelope — decrypt it first. The client
      // uses DIRECTION_CLIENT nonces; the server uses DIRECTION_SERVER nonces
      // (both per store-core crypto.ts direction constants).
      const parsed = JSON.parse(raw.toString())
      if (encryptedSession && parsed.type === 'encrypted') {
        // #6019: decrypt with the wire nonce the client stamped (`parsed.n`),
        // matching store-core's contract (the client's send counter), rather
        // than blindly trusting our local recvNonce. Validate monotonicity so a
        // replayed/out-of-order frame is rejected like production does.
        const clientNonceCounter = typeof parsed.n === 'number' ? parsed.n : encryptedSession.recvNonce
        if (clientNonceCounter !== encryptedSession.recvNonce) {
          console.error(`[mock] Nonce mismatch — expected ${encryptedSession.recvNonce}, got ${clientNonceCounter}`)
          return
        }
        const nonce = nonceFromCounter(clientNonceCounter, DIRECTION_CLIENT)
        const ciphertext = new Uint8Array(decodeBase64(parsed.d))
        const plaintext = nacl.secretbox.open(ciphertext, new Uint8Array(nonce), new Uint8Array(encryptedSession.sharedKey))
        if (!plaintext) {
          console.error('[mock] Decryption failed — MAC mismatch or wrong key')
          return
        }
        encryptedSession.recvNonce++
        msg = JSON.parse(Buffer.from(plaintext).toString('utf8'))
      } else {
        msg = parsed
      }
    } catch {
      return
    }

    switch (msg.type) {
      case 'auth': {
        // #6019: accept the encryption opt-in token too. A client connecting
        // with `test-token-maestro-encrypted` is steered onto the
        // encryption:'required' handshake path below; the standard token keeps
        // encryption disabled so all other flows are unaffected.
        if (msg.token !== API_TOKEN && msg.token !== ENCRYPTED_TOKEN) {
          send(ws, { type: 'auth_fail', reason: 'invalid token' })
          ws.close()
          return
        }

        // #5468: increment the per-process connection counter. The mock server
        // is NOT restarted between flows in run-all.yaml, so the counter
        // monotonically tracks total auth completions in this server process.
        connectionCounter++
        console.log(`[mock] Auth #${connectionCounter}`)

        // #9948: the reconnect after 'simulate-two-session-reconnect' runs the
        // two-session scenario on this socket; any other auth ends a scenario.
        stopTwoSession()
        if (twoSessionArmed && Date.now() - twoSessionArmedAt > TWO_SESSION_ARM_MS) {
          console.log('[mock] two-session arm expired unused — ordinary session')
          twoSessionArmed = false
        }
        if (twoSessionArmed) {
          twoSessionArmed = false
          twoSession = {
            ws,
            send: (frame) => secureSend(ws, frame),
            connection: connectionCounter,
            timers: [],
            subscribedB: false,
            updated: false,
            switchedToB: false,
          }
          console.log(`[mock] two-session scenario started on auth #${connectionCounter}${TWO_SESSION_FAULT ? ` (fault: ${TWO_SESSION_FAULT})` : ''}`)
        }

        // #6019: check for eager key exchange fields sent alongside auth.
        // The app sends `{ ..., eagerPublicKey, eagerSalt }` in its `auth`
        // message when it has pre-generated an ephemeral keypair (onopen →
        // prepareEagerKeyExchange). If present, the server performs the DH
        // NOW and includes its own public key in `auth_ok.serverPublicKey`,
        // allowing the client to derive the shared key without a
        // key_exchange round trip.
        //
        // The mock supports BOTH eager and discrete handshake:
        //   - Eager: client sends eagerPublicKey+eagerSalt → server echoes
        //     serverPublicKey in auth_ok → client derives key immediately.
        //   - Discrete: client sends no eager fields → auth_ok has
        //     encryption:'required' + no serverPublicKey → client sends
        //     key_exchange → server replies key_exchange_ok → shared key derived.
        //
        // For the key-exchange E2E flow we always advertise
        // encryption:'required' so that the app is forced through the
        // cryptographic handshake path. Flows that don't set the token to
        // 'test-token-maestro-encrypted' keep the existing 'disabled' path
        // so all other flows are unaffected.
        //
        // NOTE (assumption for on-device verification): the app generates its
        // eager keypair in socket.onopen before sending auth, so eagerPublicKey
        // is expected to be present. If the on-device run shows the mock
        // sending key_exchange_ok but the app timing out, it's likely the app
        // is not sending eagerPublicKey — check the discrete fallback path in
        // the app (which sends a standalone `key_exchange` message) and ensure
        // the mock's `case 'key_exchange'` handler below resolves it.
        const useEncryption = (msg.token === ENCRYPTED_TOKEN)

        let eagerSharedKey = null
        let eagerServerPublicKey = null

        // #6019: production honors the eager path only when BOTH eagerPublicKey
        // AND eagerSalt are present (ws-auth.js). Require both here too —
        // deriving without the salt would produce a key the app never computes.
        if (useEncryption && msg.eagerPublicKey && msg.eagerSalt) {
          // Derive the shared key from the client's eager public key and our
          // secret. This mirrors ws-server.js key exchange logic.
          try {
            const clientPub = decodeBase64(msg.eagerPublicKey)
            const rawShared = nacl.box.before(clientPub, SERVER_KEYPAIR.secretKey)
            eagerSharedKey = deriveConnectionKey(rawShared, msg.eagerSalt)
            eagerServerPublicKey = SERVER_PUBLIC_KEY_B64
            console.log('[mock] Eager key exchange — shared key derived')
          } catch (err) {
            console.warn('[mock] Eager key derivation failed:', err.message)
            eagerSharedKey = null
          }
        }

        // Build the auth_ok payload. For encrypted sessions include the
        // server's public key so the client can perform eager derivation.
        // NOTE: the mock does NOT supply a real `serverKeySig` (Ed25519
        // identity signature over the exchange key). The app only enforces
        // signature verification when a pin is already stored for this server
        // URL. In the Maestro flow clearState:true wipes SecureStore on every
        // run, so the connection is always unpinned and the signature check is
        // skipped (TOFU — Trust On First Use). If a future flow intentionally
        // tests pinned-identity verification, the mock will need a real Ed25519
        // signing keypair.
        send(ws, {
          type: 'auth_ok',
          clientId: 'mock-client-1',
          serverMode: 'cli',
          serverVersion: '0.1.0-test',
          latestVersion: null,
          serverCommit: 'abc1234',
          cwd: '/tmp/mock-project',
          connectedClients: [],
          encryption: useEncryption ? 'required' : 'disabled',
          ...(eagerServerPublicKey ? { serverPublicKey: eagerServerPublicKey, serverKeySig: null } : {}),
        })

        if (eagerSharedKey) {
          // Encryption is now active — post-auth burst uses secureSend.
          encryptedSession = { sharedKey: eagerSharedKey, sendNonce: 0, recvNonce: 0 }
          console.log('[mock] Encrypted session started (eager)')
        } else if (useEncryption) {
          // Discrete path: wait for key_exchange from the client before
          // sending the post-auth burst. The `case 'key_exchange'` handler
          // below sets up encryptedSession and then calls the burst.
          console.log('[mock] Waiting for discrete key_exchange from client')
          break
        }

        // Send the post-auth burst (for non-encrypted sessions or after
        // the eager handshake established encryption).
        sendAuthBurst()

        // #5468: emit the reconnect marker only on the reconnect that FOLLOWS a
        // deliberate `simulate-disconnect` (see `sawSimulateDisconnect`). Sent
        // via secureSend so it lands in the correct session (encrypted or not).
        // NOTE: emitted as `messageType: 'response'` (a Chat-tab bubble), NOT
        // 'system' — buildChatViewMessages filters `type: 'system'` OFF the Chat
        // tab (they live on the System tab), so a system marker is invisible to
        // reconnect.yaml which asserts on Chat.
        if (sawSimulateDisconnect) {
          sawSimulateDisconnect = false
          secureSend(ws, {
            type: 'message',
            messageType: 'response',
            content: `mock reconnect #${connectionCounter}`,
            timestamp: Date.now(),
            sessionId: 'mock-sess-1',
          })
        }
        break
      }

      // #6019: discrete key_exchange — client sends its ephemeral X25519
      // public key after auth_ok (when eager path was not used or the eager
      // derivation failed on the client). The server DH-exchanges, derives the
      // shared key, replies with key_exchange_ok carrying the server's public
      // key, then emits the post-auth burst encrypted.
      case 'key_exchange': {
        if (!msg.publicKey) {
          console.error('[mock] key_exchange missing publicKey')
          ws.close()
          break
        }
        try {
          const clientPub = decodeBase64(msg.publicKey)
          const rawShared = nacl.box.before(clientPub, SERVER_KEYPAIR.secretKey)
          const sharedKey = msg.salt
            ? deriveConnectionKey(rawShared, msg.salt)
            : new Uint8Array(rawShared)
          // Reply PLAINTEXT — encryption activates after this frame, for
          // subsequent messages (mirrors production ws-server.js behaviour).
          send(ws, {
            type: 'key_exchange_ok',
            publicKey: SERVER_PUBLIC_KEY_B64,
            // No serverKeySig — see note in auth handler above.
            serverKeySig: null,
          })
          encryptedSession = { sharedKey, sendNonce: 0, recvNonce: 0 }
          console.log('[mock] Encrypted session started (discrete key_exchange)')
          // Now send the post-auth burst encrypted.
          sendAuthBurst()
          if (sawSimulateDisconnect) {
            sawSimulateDisconnect = false
            // Chat-tab bubble (see note on the eager-path marker above) — not
            // 'system', which is filtered off the Chat tab.
            secureSend(ws, {
              type: 'message',
              messageType: 'response',
              content: `mock reconnect #${connectionCounter}`,
              timestamp: Date.now(),
              sessionId: 'mock-sess-1',
            })
          }
        } catch (err) {
          console.error('[mock] key_exchange DH failed:', err.message)
          ws.close()
        }
        break
      }

      case 'mode':
        // Acknowledge mode switch
        console.log(`[mock] Client mode: ${msg.mode}`)
        break

      case 'list_providers':
        secureSend(ws, providerListFrame())
        break

      case 'list_slash_commands':
        secureSend(ws, { type: 'slash_commands', commands: [] })
        break

      case 'list_agents':
        secureSend(ws, { type: 'agent_list', agents: [] })
        break

      case 'ping':
        secureSend(ws, { type: 'pong' })
        break

      case 'browse_files': {
        const requestedPath = msg.path || null
        // Treat an explicit request for the project root the same as no path:
        // FileBrowser's navigateUp sends the parentPath ('/tmp/mock-project'),
        // so Back from a subdirectory must resolve to the root listing —
        // otherwise it falls into the empty-listing fallback and the
        // session-file-browser flow's post-Back package.json assert fails.
        if (!requestedPath || requestedPath === '/tmp/mock-project') {
          // Root directory
          secureSend(ws, {
            type: 'file_listing',
            path: '/tmp/mock-project',
            parentPath: null,
            entries: [
              { name: 'src', isDirectory: true, size: null },
              { name: 'docs', isDirectory: true, size: null },
              { name: 'package.json', isDirectory: false, size: 1234 },
              { name: 'README.md', isDirectory: false, size: 567 },
            ],
            error: null,
          })
        } else if (requestedPath === 'src' || requestedPath.endsWith('/src')) {
          secureSend(ws, {
            type: 'file_listing',
            path: '/tmp/mock-project/src',
            parentPath: '/tmp/mock-project',
            entries: [
              { name: 'index.js', isDirectory: false, size: 2048 },
              { name: 'utils.js', isDirectory: false, size: 512 },
            ],
            error: null,
          })
        } else {
          secureSend(ws, {
            type: 'file_listing',
            path: requestedPath,
            parentPath: '/tmp/mock-project',
            entries: [],
            error: null,
          })
        }
        break
      }

      case 'read_file':
        secureSend(ws, {
          type: 'file_content',
          path: msg.path,
          content: '// Mock file content\nconsole.log("Hello from mock server")\n',
          language: 'javascript',
          size: 58,
          truncated: false,
          error: null,
        })
        break

      // #6800 follow-up: the DiffViewer requests `get_diff` when the Changes
      // viewer opens; answer with a small canned diff so the Maestro
      // diff-comment flow can exercise the inline-comment path (tap a line →
      // comment → submit) end-to-end. Mirrors the production wire shape — a
      // PTY/SDK server replies with a `diff_result` carrying validated
      // DiffFile[] (see packages/store-core/src/handlers/git.ts handleDiffResult
      // + isDiffFile; malformed elements are dropped fail-soft). One modified
      // file with a single hunk (context / deletion / addition / addition /
      // context) is enough to render the `diff-line-<i>` touch targets the flow
      // taps, and its `deriveLineNumber` values match the dashboard fixture so
      // the composed prompt is byte-identical across clients.
      case 'get_diff':
        secureSend(ws, {
          type: 'diff_result',
          sessionId: 'mock-sess-1',
          files: [
            {
              path: 'src/utils/helper.ts',
              status: 'modified',
              additions: 2,
              deletions: 1,
              hunks: [
                {
                  header: '@@ -10,5 +10,6 @@',
                  lines: [
                    { type: 'context', content: 'const x = 1' },
                    { type: 'deletion', content: 'const y = 2' },
                    { type: 'addition', content: 'const y = 3' },
                    { type: 'addition', content: 'const z = 4' },
                    { type: 'context', content: 'export { x }' },
                  ],
                },
              ],
            },
          ],
          error: null,
        })
        break

      case 'input': {
        const text = msg.data || ''
        console.log(`[mock] Input: "${text}"`)

        // #10324: model a withheld turn/start reply, its deadline and late completion.
        if (text.trim() === 'show-uncertain-delivery') {
          const ack = (reason) => secureSend(ws, {
            type: 'input_ack', sessionId: 'mock-sess-1', clientMessageId: msg.clientMessageId,
            status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
          })
          ack('admission_pending')
          setTimeout(() => ack('turn_start_uncertain'), 1000)
          setTimeout(() => {
            secureSend(ws, { type: 'result', sessionId: 'mock-sess-1', clientMessageId: msg.clientMessageId, cost: null, duration: 15000, usage: {} })
            secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          }, 15000)
          break
        }

        // #4701: trigger phrase 'show-terminal' emits a synthetic `raw`
        // terminal-data envelope so the Maestro `terminal-view.yaml`
        // flow can exercise the TerminalView WebView render on a real
        // simulator. Mirrors the production wire shape — PTY-mode
        // servers stream PTY output as `{ type: 'raw', data: '...' }`
        // (see packages/server/src/ws-server.js terminal forwarding +
        // packages/app/src/store/message-handler.ts `case 'raw'`).
        // The handler calls `appendTerminalData(data)` which both
        // updates `terminalRawBuffer` and forwards to the WebView via
        // the `terminalWrite` imperative callback wired in
        // SessionScreen.useEffect when `viewMode === 'terminal'`.
        // We emit ANSI escape colors so the output is visually
        // distinguishable in screenshots without polluting the
        // `assertVisible` text comparison done downstream — Maestro's
        // matcher reads accessibility text, not pixel content, and
        // the WebView's xterm.js layer isn't introspectable anyway,
        // so the test only asserts the `terminal-view` testID is
        // present (the render path itself is what we're pinning).
        if (text.trim() === 'show-terminal') {
          // Trip a CR + carriage return so xterm renders cleanly,
          // then a styled line + reset.
          secureSend(ws, {
            type: 'raw',
            sessionId: 'mock-sess-1',
            data: '\r\n\x1b[32mmaestro-terminal-fixture\x1b[0m\r\n$ ',
          })
          break
        }

        // #8236: trigger phrase 'show-settings-bar' re-announces the session
        // WITHOUT a terminal. SessionScreen renders the SettingsBar only for a
        // non-terminal CLI session that has models (`!activeSession.hasTerminal`);
        // the mock session defaults to hasTerminal: true (see sendPostAuthBurst),
        // so the bar — and the expanded-bar composer-above-keyboard case — is
        // otherwise unreachable. Used by chat-composer-above-keyboard.yaml.
        // The flip lasts for the rest of this connection: a flow that runs after
        // it on the same socket and needs the Term button must reconnect first.
        if (text.trim() === 'show-settings-bar') {
          secureSend(ws, {
            type: 'session_list',
            sessions: [{
              sessionId: 'mock-sess-1',
              name: 'Mock Session',
              cwd: '/tmp/mock-project',
              type: 'cli',
              hasTerminal: false,
              model: 'sonnet',
              permissionMode: 'approve',
              isBusy: false,
              createdAt: Date.now(),
              conversationId: null,
              provider: 'claude-sdk',
              capabilities: {},
            }],
          })
          // The app marks the session busy when it sends input; a trigger has no
          // reply, so release it or the composer stays in its streaming layout.
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          break
        }

        // #4701: trigger phrase 'simulate-disconnect' abruptly tears
        // down the WebSocket from the server side after a 1s delay so
        // the Maestro `reconnect.yaml` flow can exercise the
        // ConnectionPhase `connected → reconnecting → connected`
        // transition on a real RN runtime. Production scenario —
        // Cloudflare tunnel drops + the client auto-reconnects via
        // `AUTO_RECONNECT_DELAY` (see packages/app/src/store/
        // connection.ts socket.onclose). The 1s delay gives the
        // client time to ack the input before the close lands, and
        // mirrors the production case where the server is still
        // processing the in-flight request when the tunnel drops.
        //
        // Use `ws.terminate()` (not `ws.close(1006, ...)`) — close code
        // 1006 is reserved by RFC 6455 and must not be sent in a Close
        // frame; the `ws` library throws on it (which we'd swallow via
        // the try/catch, leaving the socket open and the flow
        // hanging). `terminate()` rips the TCP socket without a Close
        // frame, which is exactly what an abrupt tunnel drop looks
        // like — the client observes a 1006 close code locally.
        if (text.trim() === 'simulate-disconnect') {
          // #5468: arm the marker for the reconnect that follows the drop. Set
          // it here (not inside the timeout) so it's armed regardless of timing.
          sawSimulateDisconnect = true
          setTimeout(() => {
            console.log('[mock] simulate-disconnect — terminating WS')
            try { ws.terminate() } catch {}
          }, 1000)
          break
        }

        // #9948: arm the two-session scenario, then drop the socket like
        // 'simulate-disconnect'. The reconnect that follows runs the scenario.
        if (text.trim() === 'simulate-two-session-reconnect') {
          twoSessionArmed = true
          twoSessionArmedAt = Date.now()
          twoSessionDeliveries = []
          setTimeout(() => {
            console.log('[mock] simulate-two-session-reconnect — terminating WS')
            try { ws.terminate() } catch {}
          }, 1000)
          break
        }

        // #5699: unlike the short-lived plain disconnect, keep health at 503
        // until the flow verifies the disabled tap and releases the hold.
        if (text.trim() === 'simulate-disconnect-hold') {
          reconnectHoldUntil = Date.now() + RECONNECT_HOLD_FAILSAFE_MS
          setTimeout(() => {
            console.log(
              `[mock] simulate-disconnect-hold — terminating WS; health 503 until release (failsafe ${RECONNECT_HOLD_FAILSAFE_MS}ms)`,
            )
            try { ws.terminate() } catch {}
          }, 1000)
          break
        }

        // #4507 / #5469: trigger phrase 'show-stream-stall' emits a recoverable
        // `error{code:'stream_stall'}` so the Maestro stream-stall-chip
        // flow can exercise the StreamStallChip render + retry path on
        // a real simulator. Mirrors the production wire shape — see
        // packages/server/src/event-normalizer.js `error:` builder, which
        // wraps the emitter's `{ message, code }` into the
        // `{ type: 'message', messageType: 'error', content, code,
        // timestamp }` envelope clients consume via
        // store-core/handlers/index.ts handleMessage. Once dispatched,
        // ChatView's chip-routing in MessageBubble.tsx (#4496) lights up
        // `StreamStallChip` because `msg.code === 'stream_stall'`, and
        // because this is the tail message of the conversation
        // ChatView wires `onRetryStreamStall` to resend the prior
        // user_input — i.e. tapping Retry pumps the *previous* user
        // input back through `sendInput`, which adds a local
        // optimistic user_input bubble and (here) loops back into this
        // input handler. We deliberately do NOT emit any `agent_busy`
        // or `stream_start` for the stall — the server's
        // `_handleStreamStall` clears busy state via
        // `_emitInterruptedTurnResult` and then emits the error, so the
        // chip lands while the session is idle (retry-able).
        //
        // #5469: track per-connection hits. On the SECOND hit, emit an
        // additional detail string ("stall re-emission #2") and a
        // follow-up assistant message ("retry-received") so the flow can
        // hard-assert that tapping Retry actually caused a resend. Without
        // this marker the post-Retry assert passes vacuously because the
        // FIRST chip (emitted before Retry was tapped) already satisfies
        // `id: stream-stall-chip`.
        if (text.trim() === 'show-stream-stall') {
          showStreamStallCounter++
          const isReEmission = showStreamStallCounter >= 2
          secureSend(ws, {
            type: 'message',
            messageType: 'error',
            content: isReEmission
              ? 'Stream stalled — no response for 5 minutes. Try sending again. (stall re-emission #2)'
              : 'Stream stalled — no response for 5 minutes. Try sending again.',
            code: 'stream_stall',
            timestamp: Date.now(),
            sessionId: 'mock-sess-1',
          })
          if (isReEmission) {
            // Emit a normal assistant message that the flow can hard-assert
            // as proof that the retry wire round-tripped. testID for this
            // assistant bubble: the stream_start/delta/stream_end triple
            // produces a `response` ChatMessage which renders in ChatView
            // as a regular message bubble — Maestro can assert on its text.
            const retryMsgId = `msg-retry-marker-${Date.now()}`
            secureSend(ws, { type: 'stream_start', messageId: retryMsgId, sessionId: 'mock-sess-1' })
            secureSend(ws, { type: 'stream_delta', messageId: retryMsgId, delta: 'retry-received', sessionId: 'mock-sess-1' })
            secureSend(ws, { type: 'stream_end', messageId: retryMsgId, sessionId: 'mock-sess-1' })
            secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
            secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          }
          break
        }

        // #4195: trigger-phrase 'show-todos' emits a synthetic TodoWrite
        // tool_use + tool_result so the Maestro chat-todolist flow can
        // exercise the structured TodoList renderer end-to-end. This
        // uses the existing WS protocol (no app-side debug menu needed)
        // — same path production tool messages take, so the test pins
        // the real render path. Future structured renderers can add a
        // sibling trigger here (e.g. 'show-readlines' for the planned
        // tool_input_delta work in #4081).
        //
        // Tool-only turn — no stream_start/stream_delta/stream_end pair.
        // Pre-#4195-Copilot-fix this branch wrapped the tool events with
        // a stream_start/stream_end on a SEPARATE messageId from the
        // tool_start's, which left a phantom empty assistant bubble in
        // the chat history (the stream_start handler creates an empty
        // `response` ChatMessage regardless of subsequent content). Real
        // tool-only turns from the server elide stream_* entirely.
        if (text.trim() === 'show-todos') {
          secureSend(ws, { type: 'agent_busy', sessionId: 'mock-sess-1' })
          // #4201: ids are stable within the test but unique per trigger
          // so repeated `show-todos` invocations don't collide on React
          // keys (handleToolStart appends, doesn't replace, outside
          // history replay) and tool_result patches each tool_use
          // independently. Maestro's selector uses the "tool-todowrite-mock-"
          // prefix with a regex so it still matches the latest entry.
          showTodosCounter += 1
          const toolUseId = `tu-todowrite-mock-${showTodosCounter}`
          const toolMessageId = `tool-todowrite-mock-${showTodosCounter}`
          secureSend(ws, {
            type: 'tool_start',
            sessionId: 'mock-sess-1',
            tool: 'TodoWrite',
            input: { todos: [
              { id: 't1', content: 'Wrote helper', status: 'completed' },
              { id: 't2', content: 'Running tests', status: 'in_progress' },
              { id: 't3', content: 'Address review', status: 'pending' },
            ] },
            messageId: toolMessageId,
            toolUseId,
          })
          // Canonical TodoWrite executor format from
          // packages/server/src/byok-tool-executor.js runTodoWrite —
          // see #4179 / #4194 (mobile renderer). Matched by
          // packages/app/src/components/chat/TodoList.tsx parseTodoList.
          const todoResult = [
            'Todo list (3 items): 1 in progress, 1 pending, 1 completed',
            '  [x] Wrote helper (t1)',
            '  [~] Running tests (t2)',
            '  [ ] Address review (t3)',
          ].join('\n')
          secureSend(ws, {
            type: 'tool_result',
            sessionId: 'mock-sess-1',
            toolUseId,
            result: todoResult,
          })
          secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          break
        }

        // #6757: trigger phrase 'show-websearch' emits a synthetic WebSearch
        // tool_use + tool_result so the structured result-list renderer
        // (packages/dashboard/src/components/WebToolResult.tsx
        // WebSearchResultList, driven by @chroxy/store-core's
        // parseWebSearchResults) can be exercised end-to-end — over the
        // real WS protocol, same path production tool messages take, no
        // live WebSearch API call needed. Also usable from a browser: point
        // a dashboard dev instance's "Add Server" (ServerPicker, manual
        // entry) at ws://localhost:9876 with token 'test-token-maestro',
        // open the session, and send this phrase in chat.
        //
        // The result payload is a JSON array of {title,url,snippet} —
        // one of the shapes `parseWebSearchResults` recognizes (see
        // packages/store-core/src/web-tool-results.ts).
        if (text.trim() === 'show-websearch') {
          secureSend(ws, { type: 'agent_busy', sessionId: 'mock-sess-1' })
          showWebSearchCounter += 1
          const toolUseId = `tu-websearch-mock-${showWebSearchCounter}`
          const toolMessageId = `tool-websearch-mock-${showWebSearchCounter}`
          secureSend(ws, {
            type: 'tool_start',
            sessionId: 'mock-sess-1',
            tool: 'WebSearch',
            input: { query: 'chroxy remote terminal' },
            messageId: toolMessageId,
            toolUseId,
          })
          const webSearchResult = JSON.stringify({
            query: 'chroxy remote terminal',
            results: [
              {
                title: 'chroxy — remote terminal for Claude Code',
                url: 'https://github.com/blamechris/chroxy',
                snippet: 'Run a lightweight daemon on your dev machine, connect from your phone via a secure tunnel.',
              },
              {
                title: 'Chroxy docs — architecture reference',
                url: 'https://github.com/blamechris/chroxy/blob/main/docs/architecture/reference.md',
                snippet: 'Component tables, WebSocket protocol messages, and data flow diagrams.',
              },
              {
                title: 'A result with an unsafe scheme (should be dropped, not rendered)',
                url: 'javascript:alert(1)',
              },
            ],
          })
          secureSend(ws, {
            type: 'tool_result',
            sessionId: 'mock-sess-1',
            toolUseId,
            result: webSearchResult,
          })
          secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          break
        }

        // #6757: trigger phrase 'show-webfetch' emits a synthetic WebFetch
        // tool_use + tool_result so the markdown-formatted renderer
        // (WebToolResult.tsx WebFetchResult, driven by
        // @chroxy/store-core's parseWebFetchResult) can be exercised the
        // same way as 'show-websearch' above.
        //
        // The result payload mirrors the BYOK executor's real wire shape
        // (packages/server/src/byok-tool-executor.js runWebFetch):
        // `Prompt: <p>\nURL: <u>\n\n<body>`.
        if (text.trim() === 'show-webfetch') {
          secureSend(ws, { type: 'agent_busy', sessionId: 'mock-sess-1' })
          showWebFetchCounter += 1
          const toolUseId = `tu-webfetch-mock-${showWebFetchCounter}`
          const toolMessageId = `tool-webfetch-mock-${showWebFetchCounter}`
          secureSend(ws, {
            type: 'tool_start',
            sessionId: 'mock-sess-1',
            tool: 'WebFetch',
            input: { url: 'https://example.com/chroxy', prompt: 'Summarize this page' },
            messageId: toolMessageId,
            toolUseId,
          })
          const webFetchResult = [
            'Prompt: Summarize this page',
            'URL: https://example.com/chroxy',
            '',
            '# Chroxy',
            '',
            'Chroxy is a **remote terminal app** for Claude Code. See also '
              + 'https://github.com/blamechris/chroxy for the source.',
          ].join('\n')
          secureSend(ws, {
            type: 'tool_result',
            sessionId: 'mock-sess-1',
            toolUseId,
            result: webFetchResult,
          })
          secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          break
        }

        // #6972: trigger phrase 'show-compaction' emits a synthetic
        // `compact_boundary` system event so the mobile CompactionMarker
        // (mobile parity for the dashboard's #6768/#6970 marker) can be
        // exercised end-to-end over the real WS protocol — same wire
        // shape sdk-session.js / cli-session.js emit (see
        // packages/server/src/claude-stream-parser.js
        // parseCompactBoundaryMeta / formatCompactBoundaryContent) and
        // the same shape packages/store-core/src/handlers/stream.ts
        // handleMessage's `parseCompactMetadata` gate expects
        // (`messageType: 'system'`, `subtype: 'compact_boundary'`,
        // `compactMetadata`). Not a tool call and not an assistant turn —
        // no agent_busy/agent_idle wrapper, matching how a real compaction
        // boundary can land mid-session on its own.
        //
        // `preTokens`/`postTokens`/`durationMs` are deliberately non-null
        // here (the "full metadata" case); CompactionMarker's null-safety
        // for an SDK/CLI that omits a sub-field is covered by the jest
        // unit tests, not this fixture.
        if (text.trim() === 'show-compaction') {
          showCompactionCounter += 1
          secureSend(ws, {
            type: 'message',
            messageType: 'system',
            subtype: 'compact_boundary',
            content: 'Context compacted (auto): 128,000 → 12,000 tokens',
            compactMetadata: {
              trigger: 'auto',
              preTokens: 128000,
              postTokens: 12000,
              durationMs: 2500,
            },
            messageId: `sys-compaction-mock-${showCompactionCounter}`,
            timestamp: Date.now(),
            sessionId: 'mock-sess-1',
          })
          break
        }

        // Per-folder trust: trigger phrase 'show-folder-trust' resets the mock folder
        // to untrusted and emits the `folder_trust_state` the daemon sends (a summary
        // with one MCP server, one hook and one settings file, plus its digest) for
        // the active session, so the banner, the review dialog and the
        // trust / stop-trusting round trip can run end-to-end. `trust_folder` and
        // `untrust_folder` are answered below.
        if (text.trim() === 'show-folder-trust') {
          folderTrustStatus = 'untrusted'
          folderTrustIncomplete = false
          secureSend(ws, folderTrustStateFrame('mock-sess-1'))
          break
        }

        // #9594: 'show-crowded' / 'show-crowded-legacy' lay out the phone screen the issue
        // describes: three sessions (two taken over from outside Chroxy), a restore failure,
        // an untrusted folder and a no-repo PR chip. The legacy variant names both taken-over
        // sessions "Resumed" as the daemon did before it derived a name.
        if (text.trim() === 'show-crowded' || text.trim() === 'show-crowded-legacy') {
          const legacy = text.trim() === 'show-crowded-legacy'
          const mk = (id, name, cwd) => ({
            sessionId: id, name, cwd, type: 'cli', hasTerminal: false, model: 'sonnet',
            permissionMode: 'approve', isBusy: false, createdAt: Date.now(), conversationId: null,
            provider: 'claude-sdk', capabilities: {},
          })
          secureSend(ws, {
            type: 'session_list',
            sessions: [
              mk('mock-sess-1', 'Mock Session', '/tmp/mock-project'),
              mk('mock-sess-2', legacy ? 'Resumed' : 'Polish the mobile tabs', '/tmp/mock-project'),
              mk('mock-sess-3', legacy ? 'Resumed' : 'Audit the daemon', '/tmp/other-project'),
            ],
          })
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          secureSend(ws, {
            type: 'session_restore_failed', sessionId: 'mock-sess-3', name: 'codex', provider: 'codex',
            errorCode: 'NO_LOCATOR', errorMessage: 'this saved session has no native locator',
            originalHistoryPreserved: true,
          })
          folderTrustStatus = 'untrusted'
          folderTrustIncomplete = false
          secureSend(ws, folderTrustStateFrame('mock-sess-1'))
          secureSend(ws, {
            type: 'session_pr_status', sessionId: 'mock-sess-1', generatedAt: new Date().toISOString(),
            branch: null, repo: null, pr: null, checks: null, merge: null,
            reason: 'session working directory is not a git repository',
          })
          break
        }

        // Read-only folder trust (#9515): 'show-folder-trust-incomplete' emits an untrusted
        // `folder_trust_state` whose summary is untrustable (one blocking warning) and has no
        // digest, so the strip offers "See why" and the dialog cannot trust.
        if (text.trim() === 'show-folder-trust-incomplete') {
          folderTrustStatus = 'untrusted'
          folderTrustIncomplete = true
          secureSend(ws, folderTrustStateFrame('mock-sess-1'))
          break
        }

        // #4260: trigger phrase 'show-bash-partial' emits a streaming
        // Bash `tool_use` with a `toolInputPartial` that exercises the
        // mobile ToolBubble's #4243 field-priority extraction path on
        // the real RN runtime. The collapsed bubble should surface the
        // extracted `command` ("ls -la /tmp") rather than the truncated
        // raw JSON ("{"command":"ls -la /t...").
        //
        // Mirrors the production wire path: `tool_start` carries the
        // placeholder content (tool name) while `input` is empty, and
        // the in-flight buffer is shipped via `tool_input_delta` chunks
        // — see store-core/handlers/index.ts handleToolInputDelta which
        // appends each `partialJson` onto `toolInputPartial`. Once the
        // accumulated buffer reaches a parseable `}` the bubble's
        // `getPartialSummary` flips from raw-JSON-slice to the extracted
        // field. No `tool_result` is emitted — we want the bubble to
        // stay in the streaming-collapsed state for the assertion.
        if (text.trim() === 'show-bash-partial') {
          secureSend(ws, { type: 'agent_busy', sessionId: 'mock-sess-1' })
          showBashPartialCounter += 1
          const toolUseId = `tu-bash-partial-mock-${showBashPartialCounter}`
          const toolMessageId = `tool-bash-partial-mock-${showBashPartialCounter}`
          secureSend(ws, {
            type: 'tool_start',
            sessionId: 'mock-sess-1',
            tool: 'Bash',
            // Empty input — handleToolStart falls back to `content = tool`,
            // which is the placeholder state the #4243 partial-priority
            // path is meant to override.
            input: {},
            messageId: toolMessageId,
            toolUseId,
          })
          // Stream the JSON in chunks. The accumulator concatenates each
          // `partialJson` onto `toolInputPartial`. The final chunk closes
          // the brace, making the buffer parseable for
          // `getPartialSummary`. Mid-stream chunks remain unparseable —
          // that's expected and is handled by `tryParseCompleteJson`'s
          // parseability gate.
          const partials = [
            '{"comm',
            'and":"',
            'ls -la /tmp"}',
          ]
          for (const partialJson of partials) {
            secureSend(ws, {
              type: 'tool_input_delta',
              sessionId: 'mock-sess-1',
              messageId: toolMessageId,
              toolUseId,
              partialJson,
            })
          }
          // Do NOT emit `tool_result` — the assertion targets the
          // streaming collapsed-preview render, not the result-arrived
          // path. Leave the agent busy so the bubble stays in-flight.
          break
        }

        // #4696: trigger phrase 'show-plan-approval' emits a `plan_ready`
        // wire message so the Maestro plan-approval flow can exercise the
        // PlanApprovalCard render + Approve/Deny paths on a real simulator.
        // Mirrors the production wire shape — see
        // packages/server/src/event-normalizer.js `plan_ready` builder which
        // ships `{ type: 'plan_ready', allowedPrompts }` after the CLI
        // session detects ExitPlanMode. The mobile
        // handler is store-core/handlers/index.ts handlePlanReady (mapped
        // in packages/app/src/store/message-handler.ts `case 'plan_ready'`)
        // which flips `isPlanPending` true + stores prompts. ChatView then
        // mounts PlanApprovalCard at the bottom of the message list.
        //
        // Tapping Approve calls handleApprovePlan in SessionScreen — it
        // sends the canonical PLAN_APPROVAL_MESSAGE ('Go ahead with the
        // plan') back through `sendInput`, which loops into this `input`
        // handler. The default branch echoes it back as a normal assistant
        // response, satisfying the post-approval assertion. The turn that
        // produces the plan completes with plan_ready before result, as in
        // CliSession and SdkSession. event-normalizer follows result with
        // agent_idle; include both so this input settles before approval.
        if (text.trim() === 'show-plan-approval') {
          secureSend(ws, {
            type: 'plan_ready',
            sessionId: 'mock-sess-1',
            allowedPrompts: [
              { tool: 'Bash', prompt: 'npm test' },
              { tool: 'Edit', prompt: 'src/index.js' },
            ],
          })
          secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
          secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
          break
        }

        // #10065: trigger phrase 'show-permission-request' raises a real
        // tool-permission prompt (`permission_request`), not an AskUserQuestion
        // card. Wire shape: ServerPermissionRequestSchema in
        // packages/protocol/src/schemas/server/stream.ts; the app answers with
        // `permission_response { requestId, decision }`, logged below. A counter
        // keeps repeated triggers on distinct requestIds.
        if (text.trim() === 'show-permission-request') {
          showPermissionRequestCounter += 1
          secureSend(ws, {
            type: 'permission_request',
            sessionId: 'mock-sess-1',
            requestId: `perm-mock-${showPermissionRequestCounter}`,
            tool: 'Bash',
            description: 'Run the staging deploy check',
            input: { command: 'npm run deploy:check' },
            remainingMs: 300_000,
            floored: false,
          })
          break
        }

        // #4697: trigger phrase 'show-ask-user-question' emits a
        // single-question AskUserQuestion `user_question` wire event so
        // the Maestro ask-user-question{,-deny} flows can exercise the
        // approve/deny round-trip on a real RN runtime. This is the
        // *exact surface* of the v0.9.x prompt-delivery wedges
        // (#4668 / #4679 / #4687 / #4648 / #4669) — server-side
        // regression coverage is locked in, but the mobile app had
        // zero E2E coverage for the approve/deny round-trip until
        // #4697. Mirrors `show-todos` / `show-bash-partial` counter
        // pattern so repeated triggers don't collide on a fixed
        // toolUseId (which would let the user_question handler skip
        // the second emission entirely).
        //
        // Wire shape matches the server's `user_question` envelope —
        // see `packages/server/src/ws-server.js`
        // `{ type:'user_question', toolUseId, questions }` and
        // `packages/store-core/src/handlers/index.ts handleUserQuestion`
        // which normalizes `questions[0]` into the legacy single-
        // question `content` + `options` on the prompt ChatMessage.
        //
        // Wire payload emits `{ label: 'approve' | 'deny' }` per option;
        // `handleUserQuestion` normalizes each option to `{ label, value }`
        // where `value === label` (see normalizeQuestion in
        // packages/store-core/src/handlers/index.ts). MessageBubble's
        // testID `approval-button-<value>` therefore resolves to
        // `approval-button-approve` / `approval-button-deny` — the
        // canonical Maestro selectors documented in the per-flow
        // headers. (Production AskUserQuestion option labels come from
        // the model and are usually capitalized; the lowercase here is
        // a deliberate fixture choice so the testID format matches the
        // canonical selectors exactly.)
        if (text.trim() === 'show-ask-user-question') {
          showAskUserQuestionCounter += 1
          const toolUseId = `tu-askuserquestion-mock-${showAskUserQuestionCounter}`
          // NOTE: option labels are deliberately lowercase ('approve' /
          // 'deny') so the MessageBubble testID `approval-button-<value>`
          // (value === label, see handleUserQuestion normalizeQuestion)
          // resolves to the canonical `approval-button-approve` /
          // `approval-button-deny` selectors documented in the flow
          // headers. Production AskUserQuestion options come from the
          // model and are usually capitalized — the testID format works
          // regardless because the assertion targets the test fixture
          // by exact match.
          secureSend(ws, {
            type: 'user_question',
            sessionId: 'mock-sess-1',
            toolUseId,
            questions: [
              {
                question: 'Should I run the deploy script?',
                options: [
                  { label: 'approve' },
                  { label: 'deny' },
                ],
              },
            ],
          })
          break
        }

        // #4877: trigger phrase 'show-ask-other' emits a single-question
        // AskUserQuestion so the Maestro ask-question-other-freeform flow
        // can exercise the Other → freeform send-path on a real RN
        // runtime. Mirrors the production wire shape `show-ask-user-question`
        // uses, but with model-supplied option labels that are distinct
        // from 'approve'/'deny' so the synthesized Other sentinel is the
        // obvious target — and so the post-answer freeform text bubble
        // can't be confused with a regular option label.
        //
        // The store-core `handleUserQuestion` normalizer appends the
        // synthetic OTHER_OPTION_VALUE option to every single-select
        // question that has at least one real option (see
        // packages/store-core/src/handlers/index.ts ~L3680). The Maestro
        // flow therefore taps `approval-button-__chroxy_other__` to drop
        // the MessageBubble into freetext mode, types a freeform answer,
        // and submits via `approval-freetext-send` — the testIDs that
        // landed with PR #4864.
        //
        // The freeform shape `{otherLabel, freeformText}` is forwarded
        // by SessionScreen.handleSelectOption to `sendUserQuestionResponse`,
        // which serializes `{type:'user_question_response', answer:<label>,
        // freeformText:<typed>, toolUseId}` on the wire. Mock handler
        // `case 'user_question_response'` logs the payload so a maintainer
        // can eyeball the wire shape in `[mock]` output; the Maestro
        // assertion targets the answered-state render (the typed text
        // renders in `styles.promptFreetextAnswered` after submit).
        if (text.trim() === 'show-ask-other') {
          showAskUserQuestionCounter += 1
          const toolUseId = `tu-askuserquestion-other-mock-${showAskUserQuestionCounter}`
          secureSend(ws, {
            type: 'user_question',
            sessionId: 'mock-sess-1',
            toolUseId,
            questions: [
              {
                question: 'Which environment should I deploy to?',
                options: [
                  { label: 'production' },
                  { label: 'staging' },
                ],
              },
            ],
          })
          break
        }

        // #4762 / #4973: trigger phrase 'show-multi-question' emits the
        // mixed wedge shape #4735 / #4604 Chunk B require coverage for —
        // single-select + multi-select + with-Other in one payload. Both
        // the dashboard's MultiQuestionForm AND the mobile React Native
        // MultiQuestionForm (#4973) render all N questions inline for
        // SDK-mode sessions (#4760 / #4731 lifted the suppression). The
        // mock session reports `provider: 'claude-sdk'`, so chat-multi-
        // question.yaml drives the full interactive form: tap every
        // `question-multi-option-<idx>-<value>`, submit via
        // `question-multi-submit`, and assert the post-answer summary
        // chip's comma-joined multi-select labels.
        //
        // The mixed shape exercises three independent wire branches
        // in a single payload:
        //   - Q[0]: single-select with model-supplied 'Other' label —
        //     normalizeQuestion's `modelSuppliedOther` path (see
        //     packages/store-core/src/handlers/index.ts:3670) preserves
        //     it with `value === label` ("Other") rather than appending
        //     the synthetic OTHER_OPTION_VALUE sentinel — so the testID
        //     resolves to `approval-button-Other`, not
        //     `approval-button-__chroxy_other__`.
        //   - Q[1]: multi-select (`multiSelect: true`) — Other
        //     sentinel is intentionally NOT appended (see
        //     normalizeQuestion's `isMultiSelect` branch); a regression
        //     that flipped the gate would surface as an extra option
        //     when downstream renderers iterate Q[1].
        //   - Q[2]: single-select with synthetic 'Other' (no model-
        //     supplied entry) — handleUserQuestion appends the
        //     OTHER_OPTION_VALUE sentinel automatically.
        //
        // toolUseId reuses the multi-question counter so repeated
        // triggers don't collide (same rationale as
        // show-ask-user-question-multi above).
        if (text.trim() === 'show-multi-question') {
          showAskUserQuestionCounter += 1
          const toolUseId = `tu-multi-question-mock-${showAskUserQuestionCounter}`
          secureSend(ws, {
            type: 'user_question',
            sessionId: 'mock-sess-1',
            toolUseId,
            questions: [
              // Q[0] — single-select with model-supplied 'Other'.
              // Lowercase 'approve' / 'deny' so the
              // `approval-button-<value>` testID matches the canonical
              // selectors used by the existing ask-user-question flows.
              {
                question: 'Q1 — deploy to production?',
                options: [
                  { label: 'approve' },
                  { label: 'deny' },
                  { label: 'Other' },
                ],
              },
              // Q[1] — multi-select. The Other sentinel is deliberately
              // NOT appended by normalizeQuestion for multi-select
              // questions (multi-select forms produced by claude SDK
              // never include a free-text fallback).
              {
                question: 'Q2 — which areas to verify?',
                multiSelect: true,
                options: [
                  { label: 'app' },
                  { label: 'server' },
                  { label: 'dashboard' },
                ],
              },
              // Q[2] — single-select with synthetic 'Other' (no model-
              // supplied entry; handleUserQuestion appends the
              // OTHER_OPTION_VALUE sentinel automatically).
              {
                question: 'Q3 — rollback strategy?',
                options: [
                  { label: 'auto-rollback' },
                  { label: 'manual-rollback' },
                ],
              },
            ],
          })
          break
        }

        // #4697 Chunk B: 4-question multi-question form mirrors the
        // shape #4604 Chunk B pinned at the server level. The mobile
        // MessageBubble currently renders only `questions[0]` (the
        // legacy single-question shape), so this flow asserts that
        // (a) the prompt bubble lands without dropping the message,
        // (b) Q[0]'s options ('approve' / 'deny') render correctly,
        // and (c) the answered state round-trips. When the mobile
        // multi-question UI lands, this flow can extend to iterate
        // `approval-question-<index>` for N>1.
        //
        // Wire payload: each option is `{ label: <string> }`; the
        // store-core normalizer (handleUserQuestion) maps each option
        // to `{ label, value }` with `value === label`. Q[0] uses
        // lowercase 'approve' / 'deny' so the `approval-button-<value>`
        // selector matches Q[0]; subsequent questions use distinct
        // labels per question so the multi-question test can prove
        // every entry hydrated correctly (asserted by content).
        if (text.trim() === 'show-ask-user-question-multi') {
          showAskUserQuestionCounter += 1
          const toolUseId = `tu-askuserquestion-multi-mock-${showAskUserQuestionCounter}`
          // Q[0] uses lowercase 'approve' / 'deny' to keep the canonical
          // selector match with the single-question flow. Subsequent
          // questions use distinct labels so the multi-question test
          // can assert that the wire payload preserved every question
          // (a regression in handleUserQuestion's normalizedAll filter
          // would drop entries and we'd see fewer labels round-trip).
          secureSend(ws, {
            type: 'user_question',
            sessionId: 'mock-sess-1',
            toolUseId,
            questions: [
              {
                question: 'Q1 — deploy to production?',
                options: [
                  { label: 'approve' },
                  { label: 'deny' },
                ],
              },
              {
                question: 'Q2 — notify the on-call channel?',
                options: [
                  { label: 'yes-notify' },
                  { label: 'no-notify' },
                ],
              },
              {
                question: 'Q3 — wait for code-freeze ack?',
                options: [
                  { label: 'wait' },
                  { label: 'skip' },
                ],
              },
              {
                question: 'Q4 — rollback strategy?',
                options: [
                  { label: 'auto-rollback' },
                  { label: 'manual-rollback' },
                ],
              },
            ],
          })
          break
        }

        // #9948: in the two-session scenario a message is delivered to the
        // session it names (or to A under the route-to-a fault), recorded, and
        // answered by that session in its own words.
        if (twoSession && twoSession.ws === ws) {
          twoSessionReply(twoSession, msg.sessionId, text)
          break
        }

        // Default: simulate a normal text-only assistant response.
        const messageId = `msg-${Date.now()}`
        secureSend(ws, { type: 'stream_start', messageId, sessionId: 'mock-sess-1' })
        secureSend(ws, { type: 'agent_busy', sessionId: 'mock-sess-1' })
        // #6019: prefix the reply with a marker ONLY when the session is actually
        // encrypted. This is what makes key-exchange.yaml non-vacuous — the
        // marker round-trips only if: encrypted token accepted → handshake →
        // app encrypts the input → mock DECRYPTS it (reaching this handler) →
        // mock re-encrypts the reply → app decrypts + renders. Asserting the
        // plain echo of the user's own input would pass on an unencrypted
        // session too (the bug this replaces).
        const encMarker = encryptedSession ? 'encrypted-session-ok ' : ''
        const response = `${encMarker}I received your message: "${text}". This is a mock response for E2E testing.`
        // Send as a single delta for simplicity
        secureSend(ws, { type: 'stream_delta', messageId, delta: response, sessionId: 'mock-sess-1' })
        secureSend(ws, { type: 'stream_end', messageId, sessionId: 'mock-sess-1' })
        secureSend(ws, { type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: 'mock-sess-1' })
        secureSend(ws, { type: 'agent_idle', sessionId: 'mock-sess-1' })
        break
      }

      case 'register_push_token':
        // Silently accept
        break

      // #4697: ack the AskUserQuestion approve/deny tap. The app's
      // `sendUserQuestionResponse` flips `answered` locally on a
      // successful socket write (see SessionScreen handleSelectOption),
      // so no server reply is strictly required to advance the UI —
      // but logging here gives the mock a visible audit trail and
      // keeps the wire trace consistent with the production handler
      // path (ws-server.js processes `user_question_response` /
      // `permission_response` symmetrically).
      case 'user_question_response':
        // #4877: log `freeformText` alongside `answer` so the Other →
        // freeform send-path's wire shape is visible in the mock audit
        // trail. When the user picks the synthesized Other option,
        // `sendUserQuestionResponse` serializes the wire payload
        // `{answer:<otherLabel>, freeformText:<typed>, toolUseId}` —
        // the dashboard parity shape pinned by PR #4864.
        console.log(`[mock] user_question_response: answer="${msg.answer}" freeformText="${msg.freeformText || ''}" toolUseId="${msg.toolUseId || ''}"`)
        break

      case 'permission_response':
        // Wire shape per packages/app/src/store/connection.ts:
        // `{ type: 'permission_response', requestId, decision }`.
        console.log(`[mock] permission_response: requestId="${msg.requestId || ''}" decision="${msg.decision || ''}"`)
        break

      // Per-folder trust: answer like the daemon. A trust request is honoured only
      // when it carries the digest of the state the mock sent; the reply comes first,
      // then the new state frame.
      case 'trust_folder':
      case 'untrust_folder': {
        const sessionId = msg.sessionId || 'mock-sess-1'
        const isTrust = msg.type === 'trust_folder'
        console.log(`[mock] ${msg.type}: session="${sessionId}" digest="${msg.digest || ''}" requestId="${msg.requestId || ''}"`)
        if (isTrust && msg.digest !== FOLDER_TRUST_DIGEST) {
          secureSend(ws, { type: 'folder_trust_result', sessionId, ok: false, status: folderTrustStatus, error: 'This folder changed since you reviewed it', requestId: msg.requestId })
          break
        }
        folderTrustStatus = isTrust ? 'trusted' : 'untrusted'
        secureSend(ws, { type: 'folder_trust_result', sessionId, ok: true, status: folderTrustStatus, requestId: msg.requestId })
        secureSend(ws, folderTrustStateFrame(sessionId))
        break
      }

      case 'request_session_context':
        secureSend(ws, {
          type: 'session_context',
          sessionId: 'mock-sess-1',
          gitBranch: 'main',
          gitDirty: 0,
          gitAhead: 0,
          projectName: 'mock-project',
        })
        break

      // #9948: only the two-session scenario models these; elsewhere they stay
      // unhandled as before.
      case 'switch_session':
        if (twoSession && twoSession.ws === ws) {
          twoSessionSwitch(twoSession, msg.sessionId)
          break
        }
        console.log(`[mock] Unhandled: ${msg.type}`)
        break

      case 'subscribe_sessions':
        if (twoSession && twoSession.ws === ws) {
          twoSessionSubscribe(twoSession, Array.isArray(msg.sessionIds) ? msg.sessionIds : [])
          break
        }
        console.log(`[mock] Unhandled: ${msg.type}`)
        break

      default:
        console.log(`[mock] Unhandled: ${msg.type}`)
    }
  })

  ws.on('close', () => {
    console.log('[mock] Client disconnected')
    if (twoSession && twoSession.ws === ws) stopTwoSession()
  })
})

/**
 * Send the standard post-auth burst (session_list, status, models, etc.).
 * Extracted so both the eager and discrete encryption paths can share the
 * same sequence. `sendFn` is the connection-scoped `secureSend` closure so
 * the burst goes through the correct (plain or encrypted) channel.
 */
function sendPostAuthBurst(ws, sendFn) {
  sendFn(ws, { type: 'server_mode', mode: 'cli' })
  sendFn(ws, { type: 'status', connected: true })
  sendFn(ws, {
    type: 'session_list',
    sessions: [{
      sessionId: 'mock-sess-1',
      name: 'Mock Session',
      cwd: '/tmp/mock-project',
      type: 'cli',
      // #4701: report `hasTerminal: true` so the SessionScreen
      // mode toggle includes the Terminal button (which the
      // terminal-view.yaml flow taps). Existing flows do not
      // assert on the absence of the Term button, so flipping
      // this default is safe.
      hasTerminal: true,
      model: 'sonnet',
      permissionMode: 'approve',
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
      provider: 'claude-sdk',
      capabilities: {},
    }],
  })
  sendFn(ws, {
    type: 'session_switched',
    sessionId: 'mock-sess-1',
    name: 'Mock Session',
    cwd: '/tmp/mock-project',
    conversationId: null,
  })
  sendFn(ws, {
    type: 'available_models',
    // #8236: the roster is keyed by the provider it describes (#7728); without
    // this tag it lands under no provider and the SettingsBar never gets chips.
    provider: 'claude-sdk',
    models: [
      // The client keeps only entries with non-empty id + label + fullId
      // (handleAvailableModels); `name` is not part of the wire shape.
      { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-mock', description: 'Fast and capable' },
      { id: 'opus', label: 'Opus', fullId: 'claude-opus-mock', description: 'Most capable' },
    ],
  })
  sendFn(ws, {
    type: 'available_permission_modes',
    // #8224: the roster is keyed by the provider it describes; the mock session
    // above reports claude-sdk.
    provider: 'claude-sdk',
    modes: [
      { id: 'approve', label: 'Approve' },
      { id: 'auto', label: 'Auto' },
      { id: 'plan', label: 'Plan' },
    ],
  })
  sendFn(ws, { type: 'claude_ready', sessionId: 'mock-sess-1' })
  sendFn(ws, { type: 'model_changed', model: 'sonnet', sessionId: 'mock-sess-1' })
  sendFn(ws, { type: 'permission_mode_changed', mode: 'approve', sessionId: 'mock-sess-1' })
  if (BURST) sendConnectBurst(ws, sendFn)
}

/** Session ids of the --burst sessions: the usual mock-sess-1, then burst-2 .. burst-S. */
function burstSessionIds() {
  return Array.from({ length: BURST.sessions }, (_, i) => (i === 0 ? 'mock-sess-1' : `burst-${i + 1}`))
}

/**
 * #9925: the --burst replay. Per session: history_replay_start, `entries` text
 * entries (a question then an answer, alternating), history_replay_end. The
 * sessions' entries are interleaved in chunks of 50, as the daemon's per-session
 * replay loops are. Synthetic text only.
 */
function sendConnectBurst(ws, sendFn) {
  const ids = burstSessionIds()
  const { entries } = BURST
  sendFn(ws, {
    type: 'session_list',
    sessions: ids.map((sessionId, i) => ({
      sessionId,
      name: i === 0 ? 'Mock Session' : `Burst session ${i + 1}`,
      cwd: '/tmp/mock-project',
      type: 'cli',
      hasTerminal: true,
      model: 'sonnet',
      permissionMode: 'approve',
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
      provider: 'claude-sdk',
      capabilities: {},
    })),
  })
  for (const sessionId of ids) {
    sendFn(ws, { type: 'history_replay_start', sessionId, fullHistory: true, truncated: false, latestSeq: entries })
  }
  const CHUNK = 50
  for (let from = 0; from < entries; from += CHUNK) {
    for (const sessionId of ids) {
      for (let n = from; n < Math.min(entries, from + CHUNK); n++) {
        const seq = n + 1
        const question = n % 2 === 0
        sendFn(ws, {
          type: 'message',
          messageType: question ? 'user_input' : 'response',
          content: `${question ? 'question' : 'answer'} ${seq} of ${sessionId}: synthetic text for the connect burst`,
          messageId: `${sessionId}-h${seq}`,
          sessionId,
          historySeq: seq,
          timestamp: 1_700_000_000_000 + seq,
        })
      }
    }
  }
  for (const sessionId of ids) {
    sendFn(ws, { type: 'history_replay_end', sessionId, latestSeq: entries })
  }
}

// ---------------------------------------------------------------------------
// #9948: two-session reconnect scenario (reply-after-reconnect.yaml)
//
// A phone user is in Alpha (A) when the socket drops. On the reconnect:
//   1. the burst lists Alpha and Beta (B) and keeps A active; A's full replay
//      starts with A's first entries and the fresh marker "two-session reconnect
//      #<auth>", and is left open;
//   2. the app's subscribe_sessions replays B in full, then B raises a live
//      permission prompt (the attention cue: "Needs Approval", "1 needs you");
//   3. while the overview is open the flow POSTs /maestro/two-session/update:
//      the prompt is resolved on another device and B starts a turn, so B's card
//      changes to "Working" (withheld under the no-update fault);
//   4. switch_session to B answers like the daemon (session_switched, then B's
//      full replay) and paces the rest of the connect replay with it: A's last
//      entries and A's replay end, B's replay end, a live A message, and the end
//      of B's turn ("beta-done"), one frame every TWO_SESSION_PACE_MS;
//   5. each user message is recorded with the session it was delivered to and
//      answered by that session ("<alpha|beta>-reply: <text>"); the flow reads
//      the record from GET /maestro/two-session/deliveries;
//   6. switching back to A replays A's history, now with the live A message.
// ---------------------------------------------------------------------------

function twoSessionRow(session, createdAt) {
  return {
    sessionId: session.sessionId,
    name: session.name,
    cwd: session.cwd,
    type: 'cli',
    hasTerminal: true,
    model: 'sonnet',
    permissionMode: 'approve',
    isBusy: false,
    createdAt,
    conversationId: null,
    provider: 'claude-sdk',
    capabilities: {},
  }
}

function twoSessionInitialHistory(connection) {
  return {
    alpha: [
      { type: 'message', messageType: 'user_input', content: 'alpha-entry-1: tidy the README headings' },
      { type: 'message', messageType: 'response', content: 'alpha-entry-2: README headings tidied.' },
      { type: 'message', messageType: 'user_input', content: 'alpha-entry-3: now check the changelog links' },
      // The fresh marker: reachable only through the deliberate drop that armed
      // this scenario, and numbered by the auth that consumed it.
      { type: 'message', messageType: 'response', content: `two-session reconnect #${connection}` },
      { type: 'message', messageType: 'response', content: 'alpha-entry-5: two stale changelog links fixed.' },
      { type: 'result', cost: 0.001, duration: 1200, usage: {} },
    ],
    beta: [
      { type: 'message', messageType: 'user_input', content: 'beta-entry-1: run the flaky test suite' },
      { type: 'message', messageType: 'response', content: 'beta-entry-2: three flaky tests found in auth.spec.' },
      { type: 'message', messageType: 'user_input', content: 'beta-entry-3: deploy the fix to staging' },
      { type: 'message', messageType: 'response', content: 'beta-entry-4: the staging deploy check needs approval.' },
    ],
  }
}

/** One history entry as the daemon replays it: owning session, seq, timestamp, id. */
function twoSessionEntryFrame(session, entry, index) {
  const seq = index + 1
  return {
    ...entry,
    ...(entry.type === 'message' ? { messageId: `${session.tag}-h${seq}` } : {}),
    sessionId: session.sessionId,
    historySeq: seq,
    timestamp: 1_700_000_000_000 + seq,
  }
}

function twoSessionReplayStart(sc, session) {
  return {
    type: 'history_replay_start',
    sessionId: session.sessionId,
    fullHistory: true,
    truncated: false,
    latestSeq: sc.history[session.tag].length,
  }
}

function twoSessionReplayEnd(sc, session) {
  return { type: 'history_replay_end', sessionId: session.sessionId, latestSeq: sc.history[session.tag].length }
}

/** A complete full replay of one session's history, sent at once. */
function twoSessionFullReplay(sc, session) {
  sc.send(twoSessionReplayStart(sc, session))
  sc.history[session.tag].forEach((entry, i) => sc.send(twoSessionEntryFrame(session, entry, i)))
  sc.send(twoSessionReplayEnd(sc, session))
}

function twoSessionSessionInfo(sc, session) {
  sc.send({ type: 'claude_ready', sessionId: session.sessionId })
  sc.send({ type: 'model_changed', model: 'sonnet', sessionId: session.sessionId })
  sc.send({ type: 'permission_mode_changed', mode: 'approve', sessionId: session.sessionId })
}

function twoSessionStart(sc) {
  const A = TWO_SESSION_A
  sc.history = twoSessionInitialHistory(sc.connection)
  sc.permissionRequestId = `two-session-perm-${sc.connection}`
  sc.betaTurnId = `two-session-beta-turn-${sc.connection}`
  const now = Date.now()
  sc.send({ type: 'server_mode', mode: 'cli' })
  sc.send({ type: 'status', connected: true })
  sc.send({
    type: 'session_list',
    sessions: [twoSessionRow(A, now - 2 * 3600_000), twoSessionRow(TWO_SESSION_B, now - 3600_000)],
  })
  sc.send({ type: 'session_switched', sessionId: A.sessionId, name: A.name, cwd: A.cwd, conversationId: null })
  sc.send({
    type: 'available_models',
    provider: 'claude-sdk',
    models: [
      { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-mock', description: 'Fast and capable' },
      { id: 'opus', label: 'Opus', fullId: 'claude-opus-mock', description: 'Most capable' },
    ],
  })
  sc.send({
    type: 'available_permission_modes',
    provider: 'claude-sdk',
    modes: [
      { id: 'approve', label: 'Approve' },
      { id: 'auto', label: 'Auto' },
      { id: 'plan', label: 'Plan' },
    ],
  })
  twoSessionSessionInfo(sc, A)
  // A's connect replay starts and stays open: its first four entries (the last
  // is the reconnect marker) now, the rest after the user picks B.
  sc.send(twoSessionReplayStart(sc, A))
  sc.history.alpha.slice(0, 4).forEach((entry, i) => sc.send(twoSessionEntryFrame(A, entry, i)))
}

function twoSessionSubscribe(sc, sessionIds) {
  const B = TWO_SESSION_B
  if (!sessionIds.includes(B.sessionId) || sc.subscribedB) return
  sc.subscribedB = true
  twoSessionFullReplay(sc, B)
  // The attention cue: a live prompt that waits for the user.
  sc.send({
    type: 'permission_request',
    sessionId: B.sessionId,
    requestId: sc.permissionRequestId,
    tool: 'Bash',
    description: 'Run the staging deploy check',
    input: { command: 'npm run deploy:check' },
    remainingMs: 300_000,
  })
}

function twoSessionSendUpdate(sc) {
  const B = TWO_SESSION_B
  if (sc.updated) return
  sc.updated = true
  if (TWO_SESSION_FAULT === 'no-update') {
    console.log('[mock] two-session fault no-update: the overview update is withheld')
    return
  }
  // Resolved on another device: the prompt leaves and B's turn starts.
  sc.send({ type: 'permission_resolved', sessionId: B.sessionId, requestId: sc.permissionRequestId, decision: 'allow' })
  sc.send({ type: 'agent_busy', sessionId: B.sessionId })
  sc.send({ type: 'stream_start', messageId: sc.betaTurnId, sessionId: B.sessionId })
  sc.send({
    type: 'stream_delta',
    messageId: sc.betaTurnId,
    delta: 'beta-live: deploy check approved on another device, running it.',
    sessionId: B.sessionId,
  })
}

/** Send `frames` one at a time; a function entry is called when its turn comes. */
function twoSessionPace(sc, frames) {
  frames.forEach((frame, i) => {
    sc.timers.push(setTimeout(() => {
      if (twoSession !== sc || sc.ws.readyState !== sc.ws.OPEN) return
      const out = typeof frame === 'function' ? frame() : frame
      if (out) sc.send(out)
    }, TWO_SESSION_PACE_MS * (i + 1)))
  })
}

function twoSessionSwitch(sc, sessionId) {
  const A = TWO_SESSION_A
  const B = TWO_SESSION_B
  const session = sessionId === B.sessionId ? B : sessionId === A.sessionId ? A : null
  if (!session) {
    sc.send({ type: 'session_error', message: `Session not found: ${sessionId}` })
    return
  }
  console.log(`[mock] two-session switch_session: ${session.sessionId}`)
  sc.send({ type: 'session_switched', sessionId: session.sessionId, name: session.name, cwd: session.cwd, conversationId: null })
  twoSessionSessionInfo(sc, session)
  if (session !== B || sc.switchedToB) {
    twoSessionFullReplay(sc, session)
    return
  }
  // The first switch to B lands while A's connect replay is still running.
  sc.switchedToB = true
  const entry = (s, i) => () => twoSessionEntryFrame(s, sc.history[s.tag][i], i)
  const alphaLive = 'alpha-live: changelog pushed while you were in Beta.'
  const betaDone = ' beta-done: deploy check passed.'
  twoSessionPace(sc, [
    twoSessionReplayStart(sc, B),
    entry(B, 0),
    entry(A, 4),
    entry(B, 1),
    entry(A, 5),
    entry(B, 2),
    () => twoSessionReplayEnd(sc, A),
    entry(B, 3),
    () => twoSessionReplayEnd(sc, B),
    // A keeps working in the background while B is on screen.
    () => {
      sc.history.alpha.push({ type: 'message', messageType: 'response', content: alphaLive })
      return { type: 'message', messageType: 'response', content: alphaLive, sessionId: A.sessionId, timestamp: Date.now() }
    },
    // B's turn ends last, so its text tells the flow the replay has settled.
    ...(sc.updated && TWO_SESSION_FAULT !== 'no-update'
      ? [
          { type: 'stream_delta', messageId: sc.betaTurnId, delta: betaDone, sessionId: B.sessionId },
          () => {
            sc.history.beta.push({
              type: 'message', messageType: 'response',
              content: `beta-live: deploy check approved on another device, running it.${betaDone}`,
            })
            return { type: 'stream_end', messageId: sc.betaTurnId, sessionId: B.sessionId }
          },
          { type: 'result', cost: 0.001, duration: 900, usage: {}, sessionId: B.sessionId },
          { type: 'agent_idle', sessionId: B.sessionId },
        ]
      : []),
  ])
}

function twoSessionReply(sc, requestedSessionId, text) {
  const target = TWO_SESSION_FAULT === 'route-to-a' || requestedSessionId !== TWO_SESSION_B.sessionId
    ? TWO_SESSION_A
    : TWO_SESSION_B
  twoSessionDeliveries.push({ sessionId: target.sessionId, requestedSessionId: requestedSessionId ?? null, text })
  console.log(`[mock] two-session delivery: ${JSON.stringify(text)} to ${target.sessionId} (named ${requestedSessionId ?? 'none'})`)
  const reply = `${target.tag}-reply: ${text.trim()}`
  sc.history[target.tag].push(
    { type: 'message', messageType: 'user_input', content: text.trim() },
    { type: 'message', messageType: 'response', content: reply },
  )
  const messageId = `two-session-reply-${Date.now()}`
  sc.send({ type: 'stream_start', messageId, sessionId: target.sessionId })
  sc.send({ type: 'agent_busy', sessionId: target.sessionId })
  sc.send({ type: 'stream_delta', messageId, delta: reply, sessionId: target.sessionId })
  sc.send({ type: 'stream_end', messageId, sessionId: target.sessionId })
  sc.send({ type: 'result', cost: 0.001, duration: 100, usage: {}, sessionId: target.sessionId })
  sc.send({ type: 'agent_idle', sessionId: target.sessionId })
}

function stopTwoSession() {
  if (!twoSession) return
  for (const timer of twoSession.timers) clearTimeout(timer)
  twoSession = null
}

httpServer.listen(PORT, () => {
  // `--port 0` binds an ephemeral port; report the one actually bound (#9574).
  const boundPort = httpServer.address().port
  console.log(`[mock] Chroxy mock server listening on port ${boundPort}`)
  console.log(`[mock] Token: ${API_TOKEN}`)
  console.log(`[mock] Health: http://localhost:${boundPort}/`)
  console.log(`[mock] WebSocket: ws://localhost:${boundPort}`)
})
