import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { WsServer as _WsServer } from '../src/ws-server.js'
import { scheduleAfterDrain, wasClosedForReplayDrainTimeout } from '../src/ws-history.js'
import { evictionBackoffKey } from '../src/eviction-backoff.js'
import { REPLAY_BACKPRESSURE_MAX_WAIT_MS } from '@chroxy/protocol'
import { createMockSession } from './test-helpers.js'
import WebSocket from 'ws'

class WsServer extends _WsServer {
  constructor(opts = {}) {
    super({ noEncrypt: true, ...opts })
  }
}

async function withTimeout(promise, timeoutMs, timeoutMessage) {
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
  )
  return Promise.race([promise, timer])
}

async function startServerAndGetPort(server) {
  server.start('127.0.0.1')
  const httpServer = server.httpServer
  await new Promise((resolve, reject) => {
    function onListening() {
      httpServer.removeListener('error', onError)
      resolve()
    }
    function onError(err) {
      httpServer.removeListener('listening', onListening)
      reject(err)
    }
    httpServer.once('listening', onListening)
    httpServer.once('error', onError)
  })
  return server.httpServer.address().port
}

async function createClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const messages = []

  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()))
    } catch {
      // ignore parse errors
    }
  })

  await withTimeout(
    new Promise((resolve, reject) => {
      function onOpen() { ws.removeListener('error', onError); resolve() }
      function onError(err) { ws.removeListener('open', onOpen); reject(err) }
      ws.once('open', onOpen)
      ws.once('error', onError)
    }),
    2000,
    'Connection timeout'
  )

  await withTimeout(
    (async () => {
      while (!messages.find(m => m.type === 'auth_ok')) {
        await new Promise(r => setTimeout(r, 10))
      }
    })(),
    2000,
    'Auth timeout'
  )

  return { ws, messages }
}

function send(ws, msg) {
  ws.send(JSON.stringify(msg))
}

async function waitForMessage(messages, type, timeout = 1000) {
  const existing = messages.find(m => m.type === type)
  if (existing) return existing

  await withTimeout(
    (async () => {
      while (!messages.find(m => m.type === type)) {
        await new Promise(r => setTimeout(r, 10))
      }
    })(),
    timeout,
    `Timeout waiting for message type: ${type}`
  )

  return messages.find(m => m.type === type)
}

function createMockSessionManager() {
  const sessions = new Map()
  const histories = new Map()
  const manager = new EventEmitter()

  manager.createSession = (opts = {}) => {
    const session = createMockSession()
    session.isReady = true
    session.model = 'sonnet'
    session.permissionMode = 'approve'
    session.resumeSessionId = null
    const id = `sess-${sessions.size + 1}`
    sessions.set(id, { session, name: opts.name || id, cwd: opts.cwd || '/tmp' })
    histories.set(id, [])
    return id
  }

  manager.getSession = (id) => sessions.get(id) || null

  manager.getHistory = (id) => histories.get(id) || []

  manager.isHistoryTruncated = () => false

  manager.listSessions = () => {
    const list = []
    for (const [id, entry] of sessions) {
      list.push({
        sessionId: id,
        name: entry.name,
        cwd: entry.cwd,
        isBusy: false,
        provider: 'claude-sdk',
      })
    }
    return list
  }

  manager.destroySession = (id) => {
    const entry = sessions.get(id)
    if (entry) {
      sessions.delete(id)
      histories.delete(id)
      manager.emit('session_destroyed', { sessionId: id })
    }
  }

  Object.defineProperty(manager, 'firstSessionId', {
    get: () => sessions.keys().next().value || null,
  })

  return manager
}


describe('subscribe_sessions', () => {
  let server

  afterEach(() => {
    if (server) {
      server.close()
      server = null
    }
  })

  it('subscribe_sessions adds valid session IDs to subscriptions', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })
    const s2 = sm.createSession({ name: 'session-2' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    send(ws, { type: 'subscribe_sessions', sessionIds: [s1, s2] })
    const reply = await waitForMessage(messages, 'subscriptions_updated')

    assert.ok(reply)
    assert.ok(reply.subscribedSessionIds.includes(s1))
    assert.ok(reply.subscribedSessionIds.includes(s2))

    ws.close()
  })

  it('subscribe_sessions ignores non-existent session IDs', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    send(ws, { type: 'subscribe_sessions', sessionIds: [s1, 'nonexistent'] })
    const reply = await waitForMessage(messages, 'subscriptions_updated')

    assert.ok(reply.subscribedSessionIds.includes(s1))
    assert.ok(!reply.subscribedSessionIds.includes('nonexistent'))

    ws.close()
  })

  it('unsubscribe_sessions removes session IDs but not active session', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })
    const s2 = sm.createSession({ name: 'session-2' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 (auto-subscribes) then subscribe to s2
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    send(ws, { type: 'subscribe_sessions', sessionIds: [s2] })
    await waitForMessage(messages, 'subscriptions_updated')

    // Unsubscribe from both — active session (s1) should stay
    send(ws, { type: 'unsubscribe_sessions', sessionIds: [s1, s2] })
    const reply = await withTimeout(
      (async () => {
        let found
        while (true) {
          found = messages.filter(m => m.type === 'subscriptions_updated')
          if (found.length >= 2) break
          await new Promise(r => setTimeout(r, 10))
        }
        return found[found.length - 1]
      })(),
      1000,
      'Timeout waiting for second subscriptions_updated'
    )

    assert.ok(reply.subscribedSessionIds.includes(s1), 'active session should stay subscribed')
    assert.ok(!reply.subscribedSessionIds.includes(s2), 's2 should be removed')

    ws.close()
  })

  it('switch_session auto-subscribes to the new session', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })
    const s2 = sm.createSession({ name: 'session-2' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    // Switch to s2
    send(ws, { type: 'switch_session', sessionId: s2 })
    await withTimeout(
      (async () => {
        while (messages.filter(m => m.type === 'session_switched').length < 2) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      1000,
      'Timeout waiting for second session_switched'
    )

    // Query subscriptions by subscribing with empty valid set
    send(ws, { type: 'subscribe_sessions', sessionIds: [s1] })
    const reply = await waitForMessage(messages, 'subscriptions_updated')

    // Both sessions should be subscribed (s1 from first switch + explicit, s2 from second switch)
    assert.ok(reply.subscribedSessionIds.includes(s1))
    assert.ok(reply.subscribedSessionIds.includes(s2))

    ws.close()
  })

  it('destroy_session cleans up subscriptions', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })
    const s2 = sm.createSession({ name: 'session-2' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 and subscribe to s2
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')
    send(ws, { type: 'subscribe_sessions', sessionIds: [s2] })
    await waitForMessage(messages, 'subscriptions_updated')

    // Destroy s2
    send(ws, { type: 'destroy_session', sessionId: s2 })
    await waitForMessage(messages, 'session_destroyed')

    // Check subscriptions — s2 should be gone
    send(ws, { type: 'subscribe_sessions', sessionIds: [s1] })
    await withTimeout(
      (async () => {
        while (messages.filter(m => m.type === 'subscriptions_updated').length < 2) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      1000,
      'Timeout waiting for second subscriptions_updated'
    )
    const reply = messages.filter(m => m.type === 'subscriptions_updated').pop()

    assert.ok(reply.subscribedSessionIds.includes(s1))
    assert.ok(!reply.subscribedSessionIds.includes(s2))

    ws.close()
  })

  it('subscribe_sessions replays history for newly subscribed sessions', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })
    const s2 = sm.createSession({ name: 'session-2' })

    // Seed history for s2 only
    const origGetHistory = sm.getHistory.bind(sm)
    const seeded = new Map()
    seeded.set(s2, [
      { type: 'message', messageType: 'response', text: 'Hello from session 2' },
      { type: 'result', cost: 0.01 },
    ])
    sm.getHistory = (id) => seeded.get(id) || origGetHistory(id)

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 first (active session)
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    // Subscribe to s2 — should trigger history replay
    send(ws, { type: 'subscribe_sessions', sessionIds: [s2] })

    // Wait for history_replay_end for s2 (proves replay happened)
    await withTimeout(
      (async () => {
        while (!messages.find(m => m.type === 'history_replay_end' && m.sessionId === s2)) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Timeout waiting for history_replay_end'
    )

    // Check that history_replay_start was sent for s2
    const replayStart = messages.find(m => m.type === 'history_replay_start' && m.sessionId === s2)
    assert.ok(replayStart, 'history_replay_start should be sent for s2')

    // Verify subscriptions_updated was also received
    const subUpdate = messages.find(m => m.type === 'subscriptions_updated')
    assert.ok(subUpdate, 'subscriptions_updated should be sent')

    ws.close()
  })

  it('#9924: a client evicted for backpressure is remembered by device when its socket closes', async () => {
    const sm = createMockSessionManager()
    sm.createSession({ name: 'session-1' })
    server = new WsServer({ port: 0, apiToken: 'test-token', sessionManager: sm, authRequired: false })
    const port = await startServerAndGetPort(server)
    const { ws } = await createClient(port)
    const serverSide = [...server.clients.values()].find((c) => c.authenticated)
    assert.ok(serverSide, 'server-side client record')
    // What both eviction paths leave on the client before closing with 4008.
    serverSide.deviceInfo = { deviceId: 'device-evicted' }
    // A credential the backoff can tell apart (R11: an auth-disabled client has none).
    serverSide.pairingCredential = 'pairing-token-evicted'
    serverSide._evicted = true
    const key = evictionBackoffKey(serverSide)
    assert.ok(key, 'an authenticated client with a device id has a backoff key')
    assert.equal(server._evictionBackoff.strikes(key), 0)
    const closed = new Promise((resolve) => ws.once('close', resolve))
    ws.close()
    await withTimeout(closed, 5000, 'client close timeout')
    await withTimeout((async () => {
      while (server._evictionBackoff.strikes(key) === 0) await new Promise(r => setTimeout(r, 10))
    })(), 5000, 'eviction never recorded')
    assert.equal(server._evictionBackoff.strikes(key), 1)
    assert.equal(server._evictionBackoff.strikes(evictionBackoffKey({ ...serverSide, deviceInfo: { deviceId: 'device-other' } })), 0)
  })

  it('#9924: a socket the replay drain wait closed (1013) counts as a backpressure eviction', async () => {
    const sm = createMockSessionManager()
    sm.createSession({ name: 'session-1' })
    server = new WsServer({ port: 0, apiToken: 'test-token', sessionManager: sm, authRequired: false })
    const port = await startServerAndGetPort(server)
    const { ws } = await createClient(port)
    const [serverWs, serverSide] = [...server.clients.entries()].find(([, c]) => c.authenticated)
    serverSide.deviceInfo = { deviceId: 'device-stalled' }
    serverSide.pairingCredential = 'pairing-token-stalled'
    const key = evictionBackoffKey(serverSide)
    assert.ok(key)
    // The drain wait's max-wait close, driven directly: a buffer that never drains.
    // Above the replay pause threshold (256 KB) but under the sender's 1 MB
    // eviction limit, so a frame the server sends meanwhile cannot close the
    // socket with 4008 first.
    Object.defineProperty(serverWs, 'bufferedAmount', { configurable: true, get: () => 300 * 1024 })
    const realNow = Date.now
    let fakeNow = realNow()
    Date.now = () => fakeNow
    try {
      scheduleAfterDrain(serverWs, () => {})
      fakeNow += REPLAY_BACKPRESSURE_MAX_WAIT_MS + 1000
      await withTimeout((async () => {
        while (server._evictionBackoff.strikes(key) === 0) await new Promise(r => setTimeout(r, 10))
      })(), 5000, '1013 close never recorded')
    } finally {
      Date.now = realNow
      delete serverWs.bufferedAmount
    }
    assert.equal(server._evictionBackoff.strikes(key), 1)
    assert.equal(wasClosedForReplayDrainTimeout(serverWs), true)
    assert.notEqual(serverSide._evicted, true, 'recorded for the 1013 close, not a 4008 eviction')
    ws.close()
  })

  it('#9924: an ordinary disconnect records no eviction', async () => {
    const sm = createMockSessionManager()
    sm.createSession({ name: 'session-1' })
    server = new WsServer({ port: 0, apiToken: 'test-token', sessionManager: sm, authRequired: false })
    const port = await startServerAndGetPort(server)
    const { ws } = await createClient(port)
    const serverSide = [...server.clients.values()].find((c) => c.authenticated)
    serverSide.deviceInfo = { deviceId: 'device-fine' }
    const key = evictionBackoffKey(serverSide)
    const before = server.clients.size
    ws.close()
    await withTimeout((async () => {
      while (server.clients.size >= before) await new Promise(r => setTimeout(r, 10))
    })(), 5000, 'server never saw the close')
    assert.equal(server._evictionBackoff.strikes(key), 0)
  })

  it('subscribe_sessions does not replay history for already-subscribed sessions', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })

    // Seed history for s1
    const origGetHistory = sm.getHistory.bind(sm)
    const seeded = new Map()
    seeded.set(s1, [
      { type: 'message', messageType: 'response', text: 'Hello' },
    ])
    sm.getHistory = (id) => seeded.get(id) || origGetHistory(id)

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 (auto-subscribes + replays history)
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    // Wait for BOTH replays to finish (auth replay + switch_session replay)
    // Auth calls _replayHistory once, switch_session calls it again
    await withTimeout(
      (async () => {
        while (messages.filter(m => m.type === 'history_replay_end').length < 2) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Timeout waiting for both history_replay_end messages'
    )

    // Capture replay count after both auth + switch replays
    const initialReplayCount = messages.filter(m => m.type === 'history_replay_start').length

    // Subscribe to s1 again (already subscribed via switch)
    send(ws, { type: 'subscribe_sessions', sessionIds: [s1] })
    await waitForMessage(messages, 'subscriptions_updated')

    // Give time for any extra replay to arrive
    await new Promise(r => setTimeout(r, 200))

    // Should NOT have gotten another replay
    const finalReplayCount = messages.filter(m => m.type === 'history_replay_start').length
    assert.equal(finalReplayCount, initialReplayCount, 'should not replay for already-subscribed session')

    ws.close()
  })

  it('old clients without subscriptions still receive active session broadcasts', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 without explicit subscribe_sessions
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    // Simulate a session event (stream_start) to trigger session_activity
    sm.emit('session_event', { sessionId: s1, event: 'stream_start', data: { messageId: 'm1' } })

    const activity = await waitForMessage(messages, 'session_activity')
    assert.equal(activity.sessionId, s1)
    assert.equal(activity.isBusy, true)

    ws.close()
  })

  it('create_session auto-subscribes all other authenticated clients', async () => {
    const sm = createMockSessionManager()
    // Seed one session so clients get past auth
    sm.createSession({ name: 'initial' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)

    // Connect two clients
    const client1 = await createClient(port)
    const client2 = await createClient(port)

    // Clear pre-auth messages so we only observe events from create_session
    const client1Before = client1.messages.length
    const client2Before = client2.messages.length

    // Client 1 creates a new session
    send(client1.ws, { type: 'create_session', name: 'new-session' })

    // Wait for the NEW session_switched (not the auth-time one)
    await withTimeout(
      (async () => {
        while (!client1.messages.slice(client1Before).find(m => m.type === 'session_switched')) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Timeout waiting for create_session session_switched'
    )

    const newSessionId = client1.messages.slice(client1Before)
      .find(m => m.type === 'session_switched').sessionId

    // Client 2 should receive session_list with the new session
    await withTimeout(
      (async () => {
        while (!client2.messages.slice(client2Before).find(m => m.type === 'session_list')) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Timeout waiting for session_list on client 2'
    )

    // Verify auto-subscribe by emitting a session-scoped event — client 2 should
    // receive it WITHOUT any explicit subscribe_sessions call. This proves the
    // auto-subscribe in handleCreateSession is working.
    sm.emit('session_event', {
      sessionId: newSessionId,
      event: 'error',
      data: { message: 'Test error for auto-subscribe verification' },
    })

    await withTimeout(
      (async () => {
        while (!client2.messages.find(m =>
          m.sessionId === newSessionId && m.type === 'message' && m.messageType === 'error'
        )) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Client 2 should receive session-scoped error message for the new session'
    )

    client1.ws.close()
    client2.ws.close()
  })

  it('session error events are not double-broadcast', async () => {
    const sm = createMockSessionManager()
    const s1 = sm.createSession({ name: 'session-1' })

    server = new WsServer({
      port: 0,
      apiToken: 'test-token',
      sessionManager: sm,
      authRequired: false,
    })
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)

    // Switch to s1 so we receive session-scoped messages
    send(ws, { type: 'switch_session', sessionId: s1 })
    await waitForMessage(messages, 'session_switched')

    // Clear messages to count fresh
    const beforeCount = messages.length

    // Emit an error event for the session
    sm.emit('session_event', {
      sessionId: s1,
      event: 'error',
      data: { message: 'Test error: process crashed' },
    })

    // Wait for the error message to arrive
    await withTimeout(
      (async () => {
        while (!messages.slice(beforeCount).find(m =>
          m.type === 'message' && m.messageType === 'error'
        )) {
          await new Promise(r => setTimeout(r, 10))
        }
      })(),
      2000,
      'Timeout waiting for error message'
    )

    // Give time for any duplicate to arrive
    await new Promise(r => setTimeout(r, 200))

    // Count error-related messages after the emit
    const newMessages = messages.slice(beforeCount)
    const errorMessages = newMessages.filter(m =>
      (m.type === 'message' && m.messageType === 'error') ||
      m.type === 'server_error'
    )

    assert.equal(errorMessages.length, 1, `Expected exactly 1 error message, got ${errorMessages.length}: ${JSON.stringify(errorMessages.map(m => m.type))}`)
    assert.equal(errorMessages[0].type, 'message')
    assert.equal(errorMessages[0].messageType, 'error')

    ws.close()
  })
})
