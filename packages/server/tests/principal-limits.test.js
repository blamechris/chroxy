import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { WsServer } from '../src/ws-server.js'
import { createPrincipalAuditor } from '../src/principal-audit.js'
import { handleAuthMessage } from '../src/ws-auth.js'
import { createMockSessionManager } from './test-helpers.js'
import { tempPrincipalDir, testPrincipalStore, insertPrincipal } from './helpers/principal-store-fixture.js'

const PREFIX = 'chroxy_principal_'

describe('principal limits', () => {
  const cleanup = []
  afterEach(() => { while (cleanup.length) cleanup.pop()(); mock.restoreAll(); mock.timers.reset() })

  function boot() {
    const fixture = tempPrincipalDir()
    cleanup.push(fixture.cleanup)
    const store = testPrincipalStore(fixture.path)
    const { token } = insertPrincipal(store, { token: `${PREFIX}fixture`, scope: 'observe' })
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/project' }])
    const server = new WsServer({ apiToken: 'owner', sessionManager: manager, principalStore: store, principalAuditor: createPrincipalAuditor({ auditOrRefuse: () => ({ ok: true }) }), noEncrypt: true })
    cleanup.push(() => server.close())
    const open = () => {
      const sent = []
      const ws = { readyState: 1, send: (s) => sent.push(JSON.parse(s)), close() { this.readyState = 3 } }
      const client = { id: `client-${server.clients.size}`, authenticated: false, socketIp: '127.0.0.1', rateLimitKey: '127.0.0.1', loopbackAtUpgrade: true,
        _upgradeReq: { socket: { remoteAddress: '127.0.0.1' }, headers: {} }, subscribedSessionIds: new Set(), terminalSessionIds: new Set() }
      server._clientManager.addClient(ws, client)
      return { ws, client, sent }
    }
    server._authCtx.onAuthSuccess = () => {}
    const auth = (token) => {
      const c = open()
      handleAuthMessage(server._authCtx, c.ws, { type: 'auth', token })
      return c
    }
    return { server, store, token, open, auth }
  }

  it('principal failures after store removal leave owner auth and owner failure state alone', () => {
    const { server, store, token, auth } = boot()
    store._entries.clear()
    store._readSecret = () => ({ status: 'absent' })
    assert.equal(auth(token).sent[0]?.reason, 'invalid_token')
    assert.equal(auth(token).sent[0]?.reason, 'rate_limited')
    assert.equal(server._authFailures.size, 0)
    assert.equal(auth('owner').client.authenticated, true)
  })

  it('owner backoff does not consume a principal sign-in budget; non-principal auth keeps its backoff', () => {
    const { auth, token } = boot()
    assert.equal(auth('wrong-owner').sent[0]?.reason, 'invalid_token')
    assert.equal(auth(token).client.authenticated, true)
    assert.equal(auth('owner').sent[0]?.reason, 'rate_limited')
  })

  it('principal connection attempts have their own bounded sliding window, including accepted sign-ins', () => {
    const { server, auth, token } = boot()
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    for (let i = 0; i < 120; i++) {
      const c = auth(token)
      assert.equal(c.client.authenticated, true)
      c.ws.close()
    }
    assert.equal(auth(token).sent[0]?.reason, 'rate_limited')
    assert.equal(auth('owner').client.authenticated, true)
    assert.ok(server._principalConnectionLimiter.getEvictionStats().maxEntries <= 10_000)
    mock.timers.tick(60_001)
    assert.equal(auth(token).client.authenticated, true)
  })

  it('at most eight open connections authenticate per principal; closing one releases a slot', () => {
    const { auth, token } = boot()
    const clients = Array.from({ length: 8 }, () => auth(token))
    assert.ok(clients.every((c) => c.client.authenticated))
    const ninth = auth(token)
    assert.equal(ninth.client.authenticated, false)
    assert.equal(ninth.sent[0]?.type, 'auth_fail')
    clients[0].ws.close()
    assert.equal(auth(token).client.authenticated, true)
    assert.equal(auth('owner').client.authenticated, true)
  })

  it('principal messages share a bounded per-principal bucket across sockets and all request types', async () => {
    const { server, auth, token } = boot()
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const one = auth(token)
    const two = auth(token)
    for (let i = 0; i < 120; i++) await server._handleMessage(one.ws, { type: 'principal_unsubscribe' })
    await server._handleMessage(two.ws, { type: 'permission_response', requestId: 'r', decision: 'deny' })
    assert.equal(two.sent.at(-1)?.type, 'rate_limited')
    assert.equal(server._rateLimiter.getEvictionStats().mapSize, 0)
    assert.equal(server._permissionRateLimiter.getEvictionStats().mapSize, 0)
    assert.ok(server._principalRateLimiter.getEvictionStats().maxEntries <= 10_000)
    const owner = auth('owner')
    await server._handleMessage(owner.ws, { type: 'principal_unsubscribe' })
    assert.equal(owner.sent.at(-1)?.type, 'session_error')
    mock.timers.tick(60_001)
    await server._handleMessage(two.ws, { type: 'principal_unsubscribe' })
    assert.equal(server._principalRateLimiter.check('pr-1').allowed, true)
  })

  it('principal failure maps are capped independently under address rotation', () => {
    const { server, open } = boot()
    for (let i = 0; i < 10_010; i++) {
      const c = open()
      c.client.rateLimitKey = `source-${i}`
      handleAuthMessage(server._authCtx, c.ws, { type: 'auth', token: `${PREFIX}unknown` })
      server.clients.delete(c.ws)
    }
    assert.equal(server._authFailures.size, 0)
    assert.equal(server._principalAuthFailures.size, 10_000)
    assert.equal(server._principalConnectionLimiter.getEvictionStats().mapSize, 10_000)
  })
  it('principal transport messages use the principal message budget and leave owner pings available', async () => {
    const { server, auth, token } = boot()
    const c = auth(token)
    for (let i = 0; i < 120; i++) await server._handleMessage(c.ws, { type: 'ping' })
    await server._handleMessage(c.ws, { type: 'ping' })
    assert.equal(c.sent.at(-1)?.type, 'rate_limited')
    const owner = auth('owner')
    await server._handleMessage(owner.ws, { type: 'ping' })
    assert.equal(owner.sent.at(-1)?.type, 'pong')
  })

  it('pending sockets that presented a principal token are outside the owner pending-source count', () => {
    const { server, open } = boot()
    const owner = open()
    const principal = open()
    owner.client.preAuthSource = principal.client.preAuthSource = 'local'
    owner.client.preAuthLocal = principal.client.preAuthLocal = true
    assert.equal(server._clientManager.countPendingFor('local').source, 2)
    principal.client.principalTokenPresented = true
    assert.deepEqual(server._clientManager.countPendingFor('local'), { source: 1, network: 0 })
  })

})
