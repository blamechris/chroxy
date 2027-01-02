import { afterEach, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import WebSocket from 'ws'
import { EventEmitter } from 'node:events'
import { WsServer } from '../src/ws-server.js'
import { PairingManager } from '../src/pairing.js'
import { handleAuthMessage, handleKeyExchange } from '../src/ws-auth.js'
import { createPrincipalAuditor } from '../src/principal-audit.js'
import { PrincipalJournal } from '../src/principal-journal.js'
import { PrincipalSubscriptions } from '../src/principal-subscriptions.js'
import { buildDiagnosticsSnapshot } from '../src/diagnostics.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { createMockSessionManager, waitFor } from './test-helpers.js'
import { tempPrincipalDir, testPrincipalStore, insertPrincipal } from './helpers/principal-store-fixture.js'

const cleanup = []
afterEach(() => { while (cleanup.length) cleanup.pop()(); mock.restoreAll(); mock.timers.reset() })

function boot(opts = {}) {
  const d = tempPrincipalDir()
  cleanup.push(d.cleanup)
  const store = testPrincipalStore(d.path)
  const made = insertPrincipal(store, { scope: 'observe', constraints: { sessionIds: ['sess-1', 'sess-2'] } })
  const lines = []
  const auditor = createPrincipalAuditor({ auditOrRefuse: (_component, text) => {
    lines.push(JSON.parse(text.slice(text.indexOf(' ') + 1)))
    return { ok: true }
  } })
  const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp' }, { id: 'sess-2', name: 'Two', cwd: '/tmp' }])
  const server = new WsServer({ port: 0, apiToken: 'owner', sessionManager: manager, principalStore: store, principalAuditor: auditor, noEncrypt: true, ...opts })
  cleanup.push(() => server.close())
  server._authCtx.onAuthSuccess = () => {}
  let next = 0
  function auth(token = made.token, over = {}) {
    const frames = []
    const ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() { this.readyState = 3 } }
    const client = { id: `test-${++next}`, authenticated: false, rateLimitKey: 'local', socketIp: '127.0.0.1', loopbackAtUpgrade: true,
      _upgradeReq: { socket: { remoteAddress: '127.0.0.1' }, headers: {} }, subscribedSessionIds: new Set(), terminalSessionIds: new Set(), ...over }
    server._clientManager.addClient(ws, client)
    handleAuthMessage(server._authCtx, ws, { type: 'auth', token })
    return { ws, client, frames }
  }
  return { server, store, made, auditor, lines, auth, d }
}

for (const binding of [undefined, null, 'sess-1']) {
  it(`reserved-prefix existing credential keeps its class (binding ${binding})`, () => {
    const token = 'chroxy_principal_existing'
    const pairingManager = binding === undefined ? null : Object.assign(new EventEmitter(), {
      isSessionTokenValid: (t) => t === token,
      getSessionIdForToken: (t) => t === token ? binding : null,
    })
    const f = boot({ apiToken: token, pairingManager })
    let validations = 0
    const validate = f.server._authCtx.isTokenValid
    f.server._authCtx.isTokenValid = (t) => { validations++; return validate(t) }
    const c = f.auth(token)
    assert.equal(c.client.authenticated, true)
    assert.equal(validations, 1)
    assert.equal(c.client.principal, undefined)
    assert.equal(c.client.principalTokenPresented, undefined)
    assert.equal(c.client.isPrimaryToken, binding === undefined)
    assert.equal(c.client.boundSessionId ?? null, binding ?? null)
    assert.equal(f.server._validateBearerAuth({ headers: { authorization: `Bearer ${token}` } }, {}, { allowScoped: true }), true)
    assert.equal(f.lines.length, 0)
  })
}

it('connection slots are per principal and valid refusals carry connection_limit', () => {
  const f = boot()
  for (let i = 0; i < 8; i++) assert.equal(f.auth().client.authenticated, true)
  const second = insertPrincipal(f.store, { principalId: 'pr-2', label: 'second', scope: 'observe' })
  assert.equal(f.auth(second.token).client.authenticated, true)
  assert.equal(f.auth().frames[0]?.reason, 'connection_limit')
})

it('failed sign-ins have per-token backoff and a bounded address-wide budget', () => {
  const f = boot()
  const a = 'chroxy_principal_unavailable'
  assert.equal(f.auth(a).frames[0]?.reason, 'invalid_token')
  assert.equal(f.auth(a).frames[0]?.reason, 'rate_limited')
  assert.equal(f.auth().client.authenticated, true)
  for (let i = 0; i < 118; i++) assert.equal(f.auth(`chroxy_principal_other-${i}`).frames[0]?.reason, 'invalid_token')
  assert.equal(f.auth('chroxy_principal_last').frames[0]?.reason, 'rate_limited')
  const keys = [...f.server._principalAuthFailures.keys()]
  assert.ok(keys.every((key) => /^local\u0000[0-9a-f]{16}$/.test(key)))
  assert.equal(JSON.stringify(f.lines).includes('unavailable'), false)
})

it('the real sign-in path marks a principal attempt for pending-source accounting', () => {
  const f = boot()
  const c = f.auth('chroxy_principal_unavailable')
  c.client.preAuthSource = 'local'
  c.client.preAuthLocal = true
  c.ws.readyState = 1
  assert.equal(c.client.principalTokenPresented, true)
  assert.deepEqual(f.server._clientManager.countPendingFor('local'), { source: 0, network: 0 })
})

it('message-limit records preserve denied roster types and map arbitrary text to unknown', async () => {
  const f = boot()
  const c = f.auth()
  f.server._principalRateLimiter.check = () => ({ allowed: false, retryAfterMs: 1000 })
  for (const type of ['list_sessions', 'synthetic caller text']) await f.server._handleMessage(c.ws, { type })
  const records = f.lines.filter((l) => l.action === 'request')
  assert.deepEqual(records.map((l) => [l.requestType, l.reason]), [['list_sessions', 'rate_limited'], ['unknown', 'rate_limited']])
  assert.equal(c.frames.at(-1)?.type, 'rate_limited')
})

it('agent sign-ins omit the ordinary authenticated log; owner sign-ins retain it', () => {
  const f = boot()
  const logs = []
  const listener = (entry) => logs.push(entry.message)
  addLogListener(listener)
  cleanup.push(() => removeLogListener(listener))
  const agent = f.auth()
  assert.equal(logs.includes(`Client ${agent.client.id} authenticated`), false)
  const owner = f.auth('owner')
  assert.equal(logs.includes(`Client ${owner.client.id} authenticated`), true)
})

it('key-exchange refusal logs keep known types and suppress arbitrary type text', () => {
  const f = boot()
  const logs = []
  const listener = (entry) => logs.push(entry.message)
  addLogListener(listener)
  cleanup.push(() => removeLogListener(listener))
  for (const type of ['permission_response', 'synthetic caller text']) {
    const c = f.auth()
    c.client.encryptionPending = true
    assert.equal(handleKeyExchange(f.server._authCtx, c.ws, { type }), true)
  }
  assert.ok(logs.some((l) => l.includes('sent permission_response instead of key_exchange')))
  assert.ok(logs.some((l) => l.includes('sent unknown instead of key_exchange')))
  assert.equal(logs.some((l) => l.includes('synthetic caller text')), false)
})

it('diagnostics includes both principal limiters', () => {
  const f = boot()
  const names = buildDiagnosticsSnapshot({ server: f.server }).rateLimiters.map((r) => r.name)
  assert.ok(names.includes('principal-messages'))
  assert.ok(names.includes('principal-connections'))
})

it('a multi-session read with one counter slot left reserves none and reports audit_unavailable', async () => {
  const f = boot()
  const c = f.auth()
  for (let i = 0; i < 4095; i++) assert.equal(f.auditor.read(c.client, `filled-${i}`), true)
  await f.server._handleMessage(c.ws, { type: 'principal_sessions_snapshot', requestId: 'batch', sessionIds: ['sess-1', 'sess-2'] })
  assert.equal(c.frames.at(-1)?.code, 'audit_unavailable')
  f.auditor.flushReads()
  assert.equal(f.lines.filter((l) => l.action === 'read').length, 4095)
  assert.equal(f.lines.some((l) => l.action === 'read' && l.sessionId === 'sess-1'), false)
})

it('subscription delivery ends with audit_unavailable when a read cannot be counted', async () => {
  const f = boot()
  const journal = new PrincipalJournal({ dir: join(f.d.dir, 'journal') })
  cleanup.push(() => journal.close())
  const sent = []
  const subs = new PrincipalSubscriptions({ journal, send: (_ws, msg) => sent.push(msg), auditRead: (client, id) => f.auditor.read(client, id) })
  cleanup.push(() => subs.removeClient(c.client))
  const c = f.auth()
  for (let i = 0; i < 4096; i++) assert.equal(f.auditor.read(c.client, `filled-${i}`), true)
  subs.subscribe({ ws: c.ws, client: c.client, requestId: 'sub', sessions: [{ sessionId: 'sess-1', cursor: null }] })
  await new Promise((resolve) => setImmediate(resolve))
  journal.record({ type: 'message', sessionId: 'sess-1', messageType: 'response', content: 'Synthetic response' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(sent.some((m) => m.type === 'principal_gap' && m.reason === 'audit_unavailable' && m.ended === true))
})

it('120 reconnects reading 20 sessions keep counted audit volume below 30 lines', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const f = boot()
  for (let i = 0; i < 120; i++) {
    const c = f.auth()
    assert.equal(c.client.authenticated, true)
    for (let j = 0; j < 20; j++) assert.equal(f.auditor.read(c.client, `session-${j}`), true)
    f.server._handleClientDeparture(c.client)
    c.ws.close()
    f.server._clientManager.removeClient(c.ws)
  }
  assert.equal(f.lines.length, 1)
  mock.timers.tick(60_000)
  assert.ok(f.lines.length < 30)
  assert.equal(f.lines.filter((l) => l.action === 'sign_in').reduce((n, l) => n + (l.count ?? 1), 0), 120)
  const reads = f.lines.filter((l) => l.action === 'read')
  assert.equal(reads.length, 20)
  assert.ok(reads.every((l) => l.count === 120))
})

it('sign-in counters are bounded and refuse when no record can be reserved', () => {
  const f = boot()
  for (let i = 0; i < 256; i++) assert.equal(f.auditor.signIn({ principalId: `p-${i}` }).ok, true)
  assert.equal(f.auditor.signIn({ principalId: 'overflow' }).ok, false)
  assert.equal(f.auditor.signIn({ principalId: 'p-0' }).ok, true)
  f.auditor.close()
  assert.equal(f.lines.filter((l) => l.action === 'sign_in').reduce((n, l) => n + (l.count ?? 1), 0), 257)
})

it('principal failure entries are pruned by the server cleanup interval', async () => {
  const f = boot()
  await f.server.start('127.0.0.1')
  await new Promise((resolve) => f.server.httpServer.once('listening', resolve))
  const stale = { count: 1, firstFailure: Date.now() - 6 * 60_000, blockedUntil: 0 }
  f.server._principalAuthFailures.set('stale', stale)
  f.server._principalAuthFailures.set('fresh', { ...stale, firstFailure: Date.now() })
  // Exercise the installed callback without waiting a minute or replacing the pruning code.
  f.server._authCleanupInterval._onTimeout()
  assert.equal(f.server._principalAuthFailures.has('stale'), false)
  assert.equal(f.server._principalAuthFailures.has('fresh'), true)
})

it('real no-auth connections are owners before an agent token is sent', async () => {
  const f = boot({ authRequired: false })
  f.server.start('127.0.0.1')
  await new Promise((resolve) => f.server.httpServer.once('listening', resolve))
  const ws = new WebSocket(`ws://127.0.0.1:${f.server.httpServer.address().port}`)
  cleanup.push(() => ws.terminate())
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const client = [...f.server.clients.values()][0]
  assert.equal(client.authenticated, true)
  const frames = []
  ws.on('message', (data) => frames.push(JSON.parse(data)))
  ws.send(JSON.stringify({ type: 'auth', token: f.made.token }))
  ws.send(JSON.stringify({ type: 'ping' }))
  await waitFor(() => frames.some((m) => m.type === 'pong'), { label: 'owner pong' })
  assert.equal(client.principal, undefined)
  assert.equal(client.principalTokenPresented, undefined)
  assert.equal(f.lines.length, 0)
})

it('plaintext transport refusals on real agent sockets log known types or unknown', async () => {
  const f = boot()
  f.server.start('127.0.0.1')
  await new Promise((resolve) => f.server.httpServer.once('listening', resolve))
  const logs = []
  const listener = (entry) => logs.push(entry.message)
  addLogListener(listener)
  cleanup.push(() => removeLogListener(listener))
  for (const type of ['permission_response', 'synthetic caller text']) {
    const known = new Set(f.server.clients.values())
    const ws = new WebSocket(`ws://127.0.0.1:${f.server.httpServer.address().port}`)
    cleanup.push(() => ws.terminate())
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    ws.send(JSON.stringify({ type: 'auth', token: f.made.token }))
    const client = await waitFor(() => [...f.server.clients.values()].find((c) => !known.has(c) && c.principal), { label: 'agent auth' })
    // Exercise the post-handshake plaintext branch without changing key derivation.
    client.encryptionState = {}
    const closed = new Promise((resolve) => ws.once('close', resolve))
    ws.send(JSON.stringify({ type }))
    assert.equal(await closed, 1008)
  }
  assert.ok(logs.some((l) => l.includes('type=permission_response')))
  assert.ok(logs.some((l) => l.includes('type=unknown')))
  assert.equal(logs.some((l) => l.includes('synthetic caller text')), false)
})

it('an unwritten sign-in count is retained, and an expired window refuses further sign-ins until writable', () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const lines = []
  let writable = true
  const auditor = createPrincipalAuditor({ auditOrRefuse: (_component, text) => {
    if (!writable) return { ok: false }
    lines.push(JSON.parse(text.slice(text.indexOf(' ') + 1)))
    return { ok: true }
  } })
  cleanup.push(() => auditor.close())
  const principal = { principalId: 'one' }
  assert.equal(auditor.signIn(principal).ok, true)
  writable = false
  assert.equal(auditor.signIn(principal).ok, true)
  mock.timers.tick(60_000)
  assert.equal(auditor.signIn(principal).ok, false)
  assert.equal(lines.length, 1)
  writable = true
  mock.timers.tick(60_000)
  assert.equal(lines.length, 2)
  assert.equal(lines[1].count, 1)
  assert.equal(auditor.signIn(principal).ok, true)
})


for (const token of [5, { length: 300000000 }, [], null, 'chroxy_principal_' + 'x'.repeat(5000)]) {
  it(`auth shape is checked before credential lookup (${JSON.stringify(token).slice(0, 40)})`, () => {
    const pairingManager = new PairingManager()
    cleanup.push(() => pairingManager.destroy())
    const f = boot({ pairingManager })
    let lookups = 0
    mock.method(pairingManager, 'isSessionTokenValid', () => { lookups++; return false })
    const validate = f.server._authCtx.isTokenValid
    f.server._authCtx.isTokenValid = (value) => { lookups++; return validate(value) }
    mock.method(f.store, 'inspectCredential', () => { lookups++; return null })
    const c = f.auth(token)
    assert.equal(lookups, 0)
    assert.deepEqual(c.frames.map(({ seq: _seq, ...frame }) => frame), [{ type: 'auth_fail', reason: 'invalid_message' }])
    assert.equal(c.ws.readyState, 3)
    assert.equal(c.client.principalTokenPresented, undefined)
  })
}

it('owner backoff leaves a paired credential expiry unchanged', () => {
  const pairingManager = new PairingManager()
  cleanup.push(() => pairingManager.destroy())
  const f = boot({ pairingManager })
  const token = 'paired-fixture'
  const createdAt = Date.now() - 1000
  pairingManager._sessionTokens.set(token, { createdAt, sessionId: null })
  f.server._authFailures.set('local', { count: 1, blockedUntil: Date.now() + 10000 })
  assert.equal(f.auth(token).frames[0]?.reason, 'rate_limited')
  assert.equal(pairingManager._sessionTokens.get(token).createdAt, createdAt)
  f.server._authFailures.clear()
  let validations = 0
  const validate = f.server._authCtx.isTokenValid
  f.server._authCtx.isTokenValid = (value) => { validations++; return validate(value) }
  assert.equal(f.auth(token).client.authenticated, true)
  assert.equal(validations, 1)
})

it('200 backed-off attempts with a revoked credential leave room for another credential', () => {
  const f = boot()
  f.store.revoke({ principalId: f.made.entry.principalId })
  assert.equal(f.auth().frames[0]?.reason, 'invalid_token')
  for (let i = 0; i < 200; i++) assert.equal(f.auth().frames[0]?.reason, 'rate_limited')
  const second = insertPrincipal(f.store, { principalId: 'pr-2', label: 'second', scope: 'observe' })
  assert.equal(f.auth(second.token).client.authenticated, true)
})

it('unavailable logging refuses only otherwise live credentials without failure backoff', () => {
  const f = boot()
  f.store.attachBrakes({ killSwitch: Object.assign(new EventEmitter(), { isDisabled: () => false }), auditAvailable: () => false })
  const inspect = mock.method(f.store, 'inspectCredential')
  assert.equal(f.store.state(f.made.entry.principalId), 'audit_unavailable')
  for (let i = 0; i < 2; i++) {
    const c = f.auth()
    assert.equal(c.frames[0]?.reason, 'audit_unavailable')
    assert.equal(c.client.authenticated, false)
  }
  assert.equal(f.server._principalAuthFailures.size, 0)
  assert.ok(inspect.mock.calls.some(({ arguments: args }) => args[1]?.reload === false))
  f.store.revoke({ principalId: f.made.entry.principalId })
  assert.equal(f.auth().frames[0]?.reason, 'invalid_token')
  assert.equal(f.auth('chroxy_principal_unknown').frames[0]?.reason, 'invalid_token')
})

it('empty snapshots and permissions reads each count once under null', async () => {
  const f = boot()
  const c = f.auth()
  f.server.sessionManager.listSessionIds = () => []
  for (const type of ['principal_sessions_snapshot', 'principal_pending_permissions']) {
    await f.server._handleMessage(c.ws, { type, requestId: type })
    assert.equal(c.frames.at(-1)?.type, `${type}_result`)
  }
  f.auditor.flushReads()
  assert.deepEqual(f.lines.filter((line) => line.action === 'read').map(({ sessionId, count }) => [sessionId, count]), [[null, 2]])
})

it('replay stops inspecting entries when delivery ends the subscription', async () => {
  const f = boot()
  const journal = new PrincipalJournal({ dir: join(f.d.dir, 'replay') })
  cleanup.push(() => journal.close())
  for (let i = 0; i < 3; i++) journal.record({ type: 'message', sessionId: 'sess-1', messageType: 'response', content: 'Fixture' })
  const sent = []
  const subs = new PrincipalSubscriptions({ journal, send: (_ws, msg) => sent.push(msg), auditRead: () => false })
  const emitEvent = mock.method(subs, '_emitEvent')
  const c = f.auth()
  cleanup.push(() => subs.removeClient(c.client))
  subs.subscribe({ ws: c.ws, client: c.client, requestId: 'replay', sessions: [{ sessionId: 'sess-1', cursor: { journalId: journal.journalId, seq: 0 } }] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(emitEvent.mock.callCount(), 1)
  assert.equal(sent.filter((msg) => msg.type === 'principal_gap' && msg.ended).length, 1)
  assert.equal(sent.some((msg) => msg.type === 'principal_live_fence'), false)
})

it('input status queries reserve a read counter and refuse when counting is unavailable', async () => {
  const f = boot()
  const c = f.auth()
  c.client.clientCapabilities = new Set(['input_status_query_v1'])
  const msg = { type: 'input_status_query', sessionId: 'sess-1', requests: [{ clientMessageId: 'fixture-id' }] }
  await f.server._handleMessage(c.ws, msg)
  f.auditor.flushReads()
  assert.deepEqual(f.lines.filter((line) => line.action === 'read').map(({ sessionId, count }) => [sessionId, count]), [['sess-1', 1]])
  mock.method(f.auditor, 'readBatch', () => false)
  await f.server._handleMessage(c.ws, msg)
  assert.equal(c.frames.at(-1)?.code, 'audit_unavailable')
})

it('a malformed allowed message keeps body text out of logs records and replies', async () => {
  const f = boot()
  const c = f.auth()
  const marker = 'fixture-body-marker'
  const logs = []
  const listener = (entry) => logs.push(entry)
  addLogListener(listener)
  cleanup.push(() => removeLogListener(listener))
  await f.server._handleMessage(c.ws, { type: 'principal_events_read', requestId: 'bad-body', sessionId: { marker } })
  assert.equal(c.frames.at(-1)?.code, 'scope_denied')
  assert.equal(f.lines.at(-1)?.reason, 'invalid_message')
  assert.equal(JSON.stringify([logs, f.lines, c.frames]).includes(marker), false)
})

it('exhausted read flush retries report one fixed line with the number lost', () => {
  const auditor = createPrincipalAuditor({ auditOrRefuse: () => ({ ok: false }) })
  cleanup.push(() => auditor.close())
  const logs = []
  const listener = (entry) => logs.push(entry.message)
  addLogListener(listener)
  cleanup.push(() => removeLogListener(listener))
  const client = { principal: { principalId: 'fixture', label: 'Fixture' } }
  auditor.read(client, 'one')
  auditor.read(client, 'one')
  auditor.read(client, 'two')
  for (let i = 0; i < 4; i++) assert.equal(auditor.flushReads().pending, 2)
  assert.equal(logs.length, 0)
  assert.equal(auditor.flushReads().pending, 0)
  auditor.flushReads()
  assert.deepEqual(logs, ['Read audit counters dropped: 3'])
})


for (const state of ['unknown', 'expired', 'revoked', 'disabled', 'wrong_peer']) {
  it(`logging unavailability preserves invalid_token for ${state}`, () => {
    const f = boot()
    f.store.attachBrakes({
      killSwitch: Object.assign(new EventEmitter(), { isDisabled: () => state === 'disabled' }),
      auditAvailable: () => false,
    })
    if (state === 'revoked') f.store.revoke({ principalId: f.made.entry.principalId })
    if (state === 'expired') mock.method(f.store, '_now', () => f.made.entry.expiresAt)
    const c = f.auth(state === 'unknown' ? 'chroxy_principal_unknown' : f.made.token,
      state === 'wrong_peer' ? { loopbackAtUpgrade: false } : {})
    assert.equal(c.frames[0]?.reason, 'invalid_token')
    assert.equal(c.client.authenticated, false)
    assert.equal(f.server._principalAuthFailures.size, 1)
  })
}
