import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createPrincipalAuditor } from '../src/principal-audit.js'
import { handleAuthMessage } from '../src/ws-auth.js'
import { RateLimiter } from '../src/rate-limiter.js'
import { sendPrincipalRefusal } from '../src/principal-policy.js'
import { PrincipalJournal } from '../src/principal-journal.js'
import { join } from 'node:path'
import { WsServer } from '../src/ws-server.js'
import { createMockSessionManager } from './test-helpers.js'
import { tempPrincipalDir, testPrincipalStore, insertPrincipal } from './helpers/principal-store-fixture.js'

const cleanups = []
afterEach(() => { while (cleanups.length) cleanups.pop()(); mock.timers.reset() })

function fixture() {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const d = tempPrincipalDir()
  cleanups.push(d.cleanup)
  const store = testPrincipalStore(d.path)
  const made = insertPrincipal(store, { scope: 'observe', ttlMs: 1000 })
  const lines = []
  let writable = true
  let beforeWrite = () => {}
  const auditor = createPrincipalAuditor({ auditOrRefuse: (_component, text) => {
    beforeWrite()
    if (!writable) return { ok: false }
    const [kind, ...rest] = text.split(' ')
    lines.push({ kind, ...JSON.parse(rest.join(' ')) })
    return { ok: true }
  } })
  cleanups.push(() => auditor.close())
  const clients = new Map()
  const ctx = { clients, authRequired: true, isTokenValid: (t) => t === 'owner', authFailures: new Map(), principalAuthFailures: new Map(),
    principalConnectionLimiter: new RateLimiter(), principalStore: store, principalAuditor: auditor, send: (ws, frame) => ws.sent.push(frame), onAuthSuccess() {} }
  const auth = (token = made.token, over = {}) => {
    const ws = { readyState: 1, sent: [], close() { this.readyState = 3 } }
    const client = { id: `c-${clients.size}`, authenticated: false, rateLimitKey: 'local', loopbackAtUpgrade: true,
      _upgradeReq: { socket: { remoteAddress: '127.0.0.1' }, headers: {} }, ...over }
    clients.set(ws, client)
    handleAuthMessage(ctx, ws, { type: 'auth', token })
    return { ws, client }
  }
  return { d, store, made, auditor, lines, ctx, auth, setWritable(v) { writable = v }, beforeWrite(fn) { beforeWrite = fn } }
}

describe('observe audit', () => {
  it('records accepted sign-in before authentication; a failed write refuses it', () => {
    const f = fixture()
    f.beforeWrite(() => { assert.ok([...f.ctx.clients.values()].every((c) => !c.authenticated)) })
    const c = f.auth()
    assert.equal(c.client.authenticated, true)
    assert.equal(f.lines[0]?.action, 'sign_in')
    assert.equal(f.lines[0]?.result, 'accepted')
    assert.equal(f.lines[0]?.principalId, f.made.entry.principalId)
    f.beforeWrite(() => {})
    f.setWritable(false)
    const second = insertPrincipal(f.store, { principalId: 'pr-2', label: 'second', scope: 'observe' })
    const refused = f.auth(second.token)
    assert.equal(refused.client.authenticated, false)
    assert.equal(refused.ws.sent[0]?.type, 'auth_fail')
    assert.equal(refused.ws.sent[0]?.reason, 'audit_unavailable')
    assert.equal(f.auth('owner').client.authenticated, true)
  })

  for (const reason of ['expired', 'revoked', 'disabled', 'wrong_peer', 'connection_limit', 'unsupported_protocol']) {
    it(`records a known refused sign-in with reason ${reason}`, () => {
      const f = fixture()
      if (reason === 'expired') mock.timers.tick(1000)
      if (reason === 'revoked') f.store.revoke({ principalId: f.made.entry.principalId })
      if (reason === 'disabled') f.store.attachBrakes({ killSwitch: { isDisabled: () => true }, auditAvailable: () => true })
      if (reason === 'connection_limit') for (let i = 0; i < 8; i++) f.auth()
      if (reason === 'unsupported_protocol') { f.ctx.minProtocolVersion = 10 }
      if (reason === 'unsupported_protocol') {
        // The auth envelope carries a supported shape and an older protocol.
        const ws = { readyState: 1, sent: [], close() {} }
        f.ctx.clients.set(ws, { id: 'old', authenticated: false, rateLimitKey: 'local', loopbackAtUpgrade: true, _upgradeReq: { socket: { remoteAddress: '127.0.0.1' }, headers: {} } })
        handleAuthMessage(f.ctx, ws, { type: 'auth', token: f.made.token, protocolVersion: 1 })
      } else f.auth(f.made.token, reason === 'wrong_peer' ? { loopbackAtUpgrade: false } : {})
      assert.ok(f.lines.some((l) => l.principalId === f.made.entry.principalId && l.action === 'sign_in' && l.reason === reason))
      assert.equal(JSON.stringify(f.lines).includes(f.made.token), false)
    })
  }

  it('bounds unknown sign-in refusals and arbitrary refused request types, without token fragments or bodies', () => {
    const f = fixture()
    for (let i = 0; i < 1000; i++) {
      const marker = `chroxy_principal_private-${i}`
      f.auth(marker, { rateLimitKey: `address-${i}` })
      sendPrincipalRefusal({}, { principal: f.made.entry }, { type: marker, content: marker }, { services: { principalAuditor: f.auditor }, transport: { send() {} } }, 'type_not_allowed')
    }
    assert.ok(f.lines.length <= 256)
    mock.timers.tick(60_000)
    assert.ok(f.lines.length <= 512)
    assert.equal(JSON.stringify(f.lines).includes('private-'), false)
    assert.ok(f.lines.some((l) => l.action === 'request' && l.requestType === 'unknown'))
  })

  it('counts reads per principal and session, once a minute and at shutdown, without text', () => {
    const f = fixture()
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/project' }])
    const server = new WsServer({ sessionManager: manager, principalStore: f.store, principalAuditor: f.auditor, noEncrypt: true })
    cleanups.push(() => server.close())
    const one = { id: 'reader-1', principal: f.made.entry }
    const two = { id: 'reader-2', principal: f.made.entry }
    for (let i = 0; i < 5; i++) f.auditor.read(one, 'sess-1')
    f.auditor.read(one, 'sess-2')
    f.auditor.read(two, 'sess-1')
    assert.equal(f.lines.length, 0)
    mock.timers.tick(60_000)
    assert.deepEqual(f.lines.map((l) => [l.sessionId, l.count]), [['sess-1', 6], ['sess-2', 1]])
    f.auditor.read(one, 'sess-1')
    f.auditor.read(two, 'sess-1')
    server._handleClientDeparture(one)
    assert.equal(f.lines.at(-1)?.count, 1)
    assert.equal(f.lines.length, 2)
    server.close()
    assert.equal(f.lines.length, 3)
    assert.equal(f.lines.at(-1)?.count, 2)
  })
  it('counts empty snapshot reads, paged reads and replay/live event delivery through the server wiring', async () => {
    const f = fixture()
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/project' }])
    const journal = new PrincipalJournal({ dir: join(f.d.dir, 'journal') })
    const server = new WsServer({ sessionManager: manager, principalStore: f.store, principalJournal: journal, principalAuditor: f.auditor, noEncrypt: true })
    cleanups.push(() => server.close())
    const c = f.auth()
    c.ws.send = () => {}
    server._clientManager.addClient(c.ws, c.client)
    for (const type of ['principal_pending_permissions', 'principal_sessions_snapshot', 'principal_events_read']) {
      await server._handleMessage(c.ws, { type, requestId: type, ...(type === 'principal_events_read' ? { sessionId: 'sess-1' } : { sessionIds: ['sess-1'] }) })
    }
    journal.record({ type: 'message', messageType: 'response', sessionId: 'sess-1', content: 'Synthetic response' })
    await server._handleMessage(c.ws, { type: 'principal_subscribe', requestId: 'sub', sessionIds: ['sess-1'] })
    await Promise.resolve()
    journal.record({ type: 'message', messageType: 'response', sessionId: 'sess-1', content: 'Next response' })
    f.auditor.flushReads(c.client)
    assert.deepEqual(f.lines.filter((l) => l.action === 'read').map((l) => [l.sessionId, l.count]), [['sess-1', 6]])
    assert.equal(JSON.stringify(f.lines).includes('Synthetic response'), false)
  })

  it('read-counter admission stays bounded and retries a failed minute flush', () => {
    const f = fixture()
    const client = { id: 'reader', principal: f.made.entry }
    for (let i = 0; i < 4096; i++) assert.equal(f.auditor.read(client, `session-${i}`), true)
    assert.equal(f.auditor.read(client, 'one-more'), false)
    f.setWritable(false)
    mock.timers.tick(60_000)
    assert.equal(f.lines.length, 0)
    f.setWritable(true)
    mock.timers.tick(60_000)
    assert.equal(f.lines.length, 4096)
    assert.equal(f.auditor.read(client, 'one-more'), true)
  })

  it('bounds distinct refusal keys and records their overflow as one counter', () => {
    const f = fixture()
    for (let i = 0; i < 1000; i++) {
      f.auditor.rejected({ principalId: `p-${i % 256}`, label: 'fixture' },
        { action: 'request', requestType: 'input' }, Math.floor(i / 256) % 2 === 0 ? 'scope' : 'tier')
    }
    assert.equal(f.lines.length, 256)
    mock.timers.tick(60_000)
    assert.ok(f.lines.length <= 513)
    assert.equal(f.lines.filter((l) => l.action === 'refusal_overflow').length, 1)
    assert.equal(f.lines.reduce((n, l) => n + (l.count ?? 1), 0), 1000)
  })

  it('shutdown leaves no counter retry timers and admits no later reads', () => {
    const f = fixture()
    const client = { id: 'reader', principal: f.made.entry }
    f.auditor.read(client, 'sess-1')
    f.auditor.rejected(client.principal, { action: 'request' }, 'scope')
    f.auditor.rejected(client.principal, { action: 'request' }, 'scope')
    f.setWritable(false)
    f.auditor.close()
    f.setWritable(true)
    mock.timers.tick(120_000)
    assert.equal(f.lines.length, 1)
    assert.equal(f.auditor.read(client, 'sess-1'), false)
  })

})
