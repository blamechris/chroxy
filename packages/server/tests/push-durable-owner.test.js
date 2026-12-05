import { describe, it, afterEach, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import WebSocket from 'ws'
import { WsServer as _WsServer } from '../src/ws-server.js'
import { PairingManager } from '../src/pairing.js'
import { TokenManager } from '../src/token-manager.js'
import { PushManager } from '../src/push.js'
import { pushTokenOwner, primaryOwnerId } from '../src/utils/push-token-owner.js'
import { createMockSessionManager } from './test-helpers.js'
import { setLogListener } from '../src/logger.js'

// #9530: a phone's push registration must outlive its socket (iOS drops it soon
// after the app is suspended) when it was made with a durable credential, and end
// when that credential does. A registration with no durable credential is still
// pruned on disconnect (audit blocker 6).

const PHONE = 'ExponentPushToken[phonephonephonephone]'
const OTHER = 'ExponentPushToken[otherotherotherother]'
const PRIMARY = 'primary-token-for-push-durable-owner-tests'

class WsServer extends _WsServer {
  constructor(opts = {}) { super({ noEncrypt: true, ...opts }) }
  start(...args) {
    super.start(...args)
    setLogListener(null)
  }
}

async function listen(server) {
  server.start('127.0.0.1')
  await new Promise((resolve, reject) => {
    server.httpServer.once('listening', resolve)
    server.httpServer.once('error', reject)
  })
  return server.httpServer.address().port
}

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function authedClient(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const messages = []
  ws.on('message', (d) => { try { messages.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  ws.send(JSON.stringify(token == null ? { type: 'auth' } : { type: 'auth', token }))
  await waitFor(() => messages.some((m) => m.type === 'auth_ok' || m.type === 'auth_fail'), 3000, 'auth result')
  assert.ok(messages.some((m) => m.type === 'auth_ok'), 'client authenticated')
  return ws
}

async function closeAndDepart(server, ws) {
  ws.close()
  await waitFor(() => server.clients.size === 0, 3000, 'departure')
}

function stubFetch() {
  const spy = mock.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }))
  globalThis.fetch = spy
  return spy
}
const recipients = (spy) => spy.mock.calls.flatMap((c) => JSON.parse(c.arguments[1].body).map((m) => m.to))

async function pushReaches(manager, category) {
  manager._lastSent.clear()
  const spy = stubFetch()
  await manager.send(category, 'T', 'B', { sessionId: 'sess-1' })
  return recipients(spy).includes(PHONE)
}

describe('a push registration made with a durable credential (#9530)', () => {
  let dir
  let server
  let pm
  let tm
  let manager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'push-durable-'))
    manager = new PushManager({ storagePath: join(dir, 'tokens.json') })
  })
  afterEach(() => {
    mock.restoreAll()
    if (server) { server.close(); server = null }
    if (pm) { pm.destroy(); pm = null }
    if (tm) { tm.destroy(); tm = null }
    rmSync(dir, { recursive: true, force: true })
  })

  function makeServer(opts) {
    const { manager: sessionManager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/one' }])
    server = new WsServer({ port: 0, apiToken: PRIMARY, sessionManager, pushManager: manager, ...opts })
    return server
  }

  it('a paired phone keeps getting question and permission pushes after its socket closes, until it is unpaired', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const sessionToken = pm.validatePairing(pm.currentPairingId).sessionToken
    const port = await listen(makeServer({ authRequired: true, pairingManager: pm }))
    const ws = await authedClient(port, sessionToken)
    ws.send(JSON.stringify({ type: 'register_push_token', token: PHONE }))
    await waitFor(() => manager.tokens.has(PHONE), 2000, 'registration')

    await closeAndDepart(server, ws)
    assert.equal(manager.tokens.has(PHONE), true, 'registration outlives the socket')
    assert.equal(await pushReaches(manager, 'activity_waiting'), true, 'question push reaches the phone')
    assert.equal(await pushReaches(manager, 'permission'), true, 'permission push reaches the phone')

    assert.equal(pm.revokeSessionTokenById(pm.credentialId(sessionToken)).revoked, 1)
    assert.equal(manager.tokens.has(PHONE), false, 'unpairing removes it')
    const saved = JSON.parse(readFileSync(join(dir, 'tokens.json'), 'utf-8'))
    assert.deepEqual(saved.tokens, [])
    assert.deepEqual(saved.durable, [])
  })

  it('an expired pairing removes it too', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const sessionToken = pm.validatePairing(pm.currentPairingId).sessionToken
    const port = await listen(makeServer({ authRequired: true, pairingManager: pm }))
    const ws = await authedClient(port, sessionToken)
    ws.send(JSON.stringify({ type: 'register_push_token', token: PHONE }))
    await waitFor(() => manager.tokens.has(PHONE), 2000, 'registration')
    await closeAndDepart(server, ws)

    pm._sessionTokens.get(sessionToken).createdAt = 0
    pm.getSessionIdForToken(sessionToken) // a lookup drops the expired token
    assert.equal(manager.tokens.has(PHONE), false)
  })

  it('a registration with no durable credential is still pruned on disconnect', async () => {
    const port = await listen(makeServer({ authRequired: false }))
    const ws = await authedClient(port, null)
    ws.send(JSON.stringify({ type: 'register_push_token', token: PHONE }))
    await waitFor(() => manager.tokens.has(PHONE), 2000, 'registration')
    await closeAndDepart(server, ws)
    assert.equal(manager.tokens.has(PHONE), false)
    assert.equal(await pushReaches(manager, 'permission'), false)
  })

  it('an expired pairing stops deliveries at once, with no lookup in between', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const sessionToken = pm.validatePairing(pm.currentPairingId).sessionToken
    const port = await listen(makeServer({ authRequired: true, pairingManager: pm }))
    const ws = await authedClient(port, sessionToken)
    ws.send(JSON.stringify({ type: 'register_push_token', token: PHONE }))
    await waitFor(() => manager.tokens.has(PHONE), 2000, 'registration')
    await closeAndDepart(server, ws)

    pm._sessionTokens.get(sessionToken).createdAt = 0
    assert.equal(await pushReaches(manager, 'permission'), false, 'the next push does not reach it')
    assert.equal(manager.tokens.has(PHONE), false)
  })

  it('the primary token holds it across disconnect, and rotation ends it', async () => {
    tm = new TokenManager({ token: PRIMARY })
    const port = await listen(makeServer({ authRequired: true, tokenManager: tm }))
    const ws = await authedClient(port, PRIMARY)
    ws.send(JSON.stringify({ type: 'register_push_token', token: PHONE }))
    await waitFor(() => manager.tokens.has(PHONE), 2000, 'registration')
    await closeAndDepart(server, ws)
    assert.equal(await pushReaches(manager, 'activity_waiting'), true)

    tm.rotate()
    assert.equal(manager.tokens.has(PHONE), false, 'a rotated-away primary token no longer holds it')
  })
})

describe('durable registrations across a restart (#9530)', () => {
  let dir
  let pm
  let server
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'push-durable-restart-')) })
  afterEach(() => {
    if (server) { server.close(); server = null }
    if (pm) { pm.destroy(); pm = null }
    rmSync(dir, { recursive: true, force: true })
  })
  const path = () => join(dir, 'tokens.json')

  function boot(pairingManager) {
    const manager = new PushManager({ storagePath: path() })
    const { manager: sessionManager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/one' }])
    server = new WsServer({ port: 0, apiToken: PRIMARY, authRequired: true, sessionManager, pushManager: manager, pairingManager })
    return manager
  }

  it('keeps a paired device\'s registration, which its credential can still release', () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const t = pm.validatePairing(pm.currentPairingId).sessionToken
    const owner = `pair:${pm.credentialId(t)}`
    new PushManager({ storagePath: path() }).registerToken(PHONE, owner, { durable: true })

    const manager = boot(pm)
    assert.equal(manager.tokens.has(PHONE), true, 'restored')
    pm.revokeSessionTokenById(pm.credentialId(t))
    assert.equal(manager.tokens.has(PHONE), false, 'and released by the credential, not pinned by the restore')
  })

  it('drops a registration whose credential went away while the daemon was down', () => {
    new PushManager({ storagePath: path() }).registerToken(PHONE, 'pair:0123456789abcdef', { durable: true })
    new PushManager({ storagePath: path() }).registerToken(OTHER, primaryOwnerId('a-previous-primary-token'), { durable: true })
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const manager = boot(pm)
    assert.equal(manager.tokens.has(PHONE), false)
    assert.equal(manager.tokens.has(OTHER), false)
    assert.deepEqual(JSON.parse(readFileSync(path(), 'utf-8')).durable, [])
  })

  it('keeps the current primary token\'s registration', () => {
    new PushManager({ storagePath: path() }).registerToken(PHONE, primaryOwnerId(PRIMARY), { durable: true })
    const manager = boot(null)
    assert.equal(manager.tokens.has(PHONE), true)
  })

  it('restores a session-scoped durable registration with its scope', async () => {
    new PushManager({ storagePath: path() }).registerToken(PHONE, 'pair:0123456789abcdef', { sessionId: 'sess-a', durable: true })
    const manager = new PushManager({ storagePath: path() })
    try {
      const spy = stubFetch()
      await manager.send('permission', 'T', 'B', { sessionId: 'sess-b' })
      assert.deepEqual(recipients(spy), [], 'not widened by the restore')
      manager._lastSent.clear()
      const spy2 = stubFetch()
      await manager.send('permission', 'T', 'B', { sessionId: 'sess-a' })
      assert.deepEqual(recipients(spy2), [PHONE])
    } finally {
      mock.restoreAll()
    }
  })

  it('a scoped durable claim left alone by an unscoped connection is not widened by a restart', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const t = pm.validatePairing(pm.currentPairingId).sessionToken
    const owner = `pair:${pm.credentialId(t)}`
    const first = new PushManager({ storagePath: path() })
    first.registerToken(PHONE, owner, { sessionId: 'sess-a', durable: true })
    first.registerToken(PHONE, 'grace-connection')
    first.releaseTokenOwner(PHONE, 'grace-connection')

    const manager = boot(pm)
    try {
      const spy = stubFetch()
      await manager.send('permission', 'T', 'B', { sessionId: 'sess-b' })
      assert.deepEqual(recipients(spy), [], 'still limited to its session')
    } finally {
      mock.restoreAll()
    }
    pm.revokeSessionTokenById(pm.credentialId(t))
    assert.equal(manager.tokens.has(PHONE), false, 'and its credential still ends it')
  })

  it('a scoped durable claim is not widened by a restart while an unscoped connection still held it', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const t = pm.validatePairing(pm.currentPairingId).sessionToken
    const first = new PushManager({ storagePath: path() })
    first.registerToken(PHONE, `pair:${pm.credentialId(t)}`, { sessionId: 'sess-a', durable: true })
    first.registerToken(PHONE, 'connection-still-open') // the daemon stops before it leaves

    const manager = boot(pm)
    try {
      const spy = stubFetch()
      await manager.send('permission', 'T', 'B', { sessionId: 'sess-b' })
      assert.deepEqual(recipients(spy), [], 'still limited to its session')
    } finally {
      mock.restoreAll()
    }
    pm.revokeSessionTokenById(pm.credentialId(t))
    assert.equal(manager.tokens.has(PHONE), false, 'and not pinned past its credential')
  })

  it('a pairing store torn down with the daemon does not read as every device unpaired', async () => {
    pm = new PairingManager({ wsUrl: 'wss://example.com' })
    const t = pm.validatePairing(pm.currentPairingId).sessionToken
    new PushManager({ storagePath: path() }).registerToken(PHONE, `pair:${pm.credentialId(t)}`, { durable: true })
    const manager = boot(pm)
    pm.destroy()
    pm = null
    try {
      stubFetch()
      await manager.send('permission', 'T', 'B', { sessionId: 'sess-1' })
    } finally {
      mock.restoreAll()
    }
    assert.equal(manager.tokens.has(PHONE), true)
    assert.equal(JSON.parse(readFileSync(path(), 'utf-8')).durable.length, 1, 'and stays on disk')
  })

  it('ignores malformed durable entries', () => {
    writeFileSync(path(), JSON.stringify({
      tokens: [],
      liveActivityTokens: [],
      durable: [
        { token: PHONE, owner: 'conn-1', sessionId: null },
        { token: 'short', owner: 'pair:0123456789abcdef', sessionId: null },
        { token: OTHER, owner: 'pair:0123456789abcdef', sessionId: 42 },
        null,
      ],
    }))
    const manager = new PushManager({ storagePath: path() })
    assert.equal(manager.tokens.size, 0)
  })

  it('refuses a durable registration whose owner is not a credential key', () => {
    const manager = new PushManager({ storagePath: path() })
    assert.equal(manager.registerToken(PHONE, 'conn-1', { durable: true }), false)
    assert.equal(manager.tokens.has(PHONE), false)
  })
})

describe('pushTokenOwner (#9530)', () => {
  const pairingManager = {
    isSessionTokenLive: (t) => t === 'live-pairing-token',
    credentialId: () => 'abcdefabcdefabcd',
  }
  const tokenManager = { isCurrentToken: (t) => t === PRIMARY }

  it('a live pairing credential owns it durably', () => {
    assert.deepEqual(
      pushTokenOwner({ id: 'c1', pairingCredential: 'live-pairing-token' }, { pairingManager, tokenManager }),
      { ownerId: 'pair:abcdefabcdefabcd', durable: true },
    )
  })
  it('a pairing credential that is no longer live does not', () => {
    assert.deepEqual(pushTokenOwner({ id: 'c1', pairingCredential: 'gone' }, { pairingManager, tokenManager }), { ownerId: 'c1', durable: false })
  })
  it('the current primary token owns it durably', () => {
    assert.deepEqual(
      pushTokenOwner({ id: 'c1', isPrimaryToken: true, authToken: PRIMARY }, { pairingManager, tokenManager }),
      { ownerId: primaryOwnerId(PRIMARY), durable: true },
    )
  })
  it('a primary token that is not the current one does not', () => {
    assert.deepEqual(pushTokenOwner({ id: 'c1', isPrimaryToken: true, authToken: 'old' }, { pairingManager, tokenManager }), { ownerId: 'c1', durable: false })
  })
  it('an agent principal, a no-auth client and a bound primary do not', () => {
    for (const client of [
      { id: 'c1', principal: { principalId: 'p' }, isPrimaryToken: true, authToken: PRIMARY },
      { id: 'c1', isPrimaryToken: true },
      { id: 'c1', isPrimaryToken: true, authToken: PRIMARY, boundSessionId: 'sess-a' },
    ]) {
      assert.deepEqual(pushTokenOwner(client, { pairingManager, tokenManager }), { ownerId: 'c1', durable: false })
    }
  })
  it('no owner key contains the credential', () => {
    assert.ok(!primaryOwnerId(PRIMARY).includes(PRIMARY))
  })
})
