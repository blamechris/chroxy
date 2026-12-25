/**
 * Integration tests for agent-control/client.js against a REAL, E2E-encrypted
 * WsServer instance — not mocks. Mirrors the fixture pattern in
 * tests/integration/encrypted-roundtrip.test.js (localhostBypass: false so
 * loopback connections still negotiate encryption).
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { WsServer as _WsServer } from '../../src/ws-server.js'
import { AgentControlClient } from '../../src/agent-control/client.js'
import { createAgentControlMcpServer } from '../../src/agent-control/mcp-server.js'
import { PermissionManager, wirePermissionManager } from '../../src/permission-manager.js'
import { createMockSession, createMockSessionManager } from '../test-helpers.js'

class EncryptedWsServer extends _WsServer {
  constructor(opts = {}) {
    super({ localhostBypass: false, ...opts })
  }
}

async function startServerAndGetPort(server) {
  server.start('127.0.0.1')
  await once(server.httpServer, 'listening')
  return server.httpServer.address().port
}

describe('AgentControlClient against a real encrypted WsServer', () => {
  let server
  let client

  afterEach(async () => {
    if (client) { try { await client.close() } catch { /* already closed */ } client = null }
    if (server) { try { server.close() } catch { /* already closed */ } server = null }
  })

  it('drives an entire owned session through MCP and the real encrypted daemon', async (t) => {
    const { manager, sessionsMap } = createMockSessionManager([
      { id: 'human-session', name: 'Human session', cwd: '/tmp', provider: 'claude-sdk' },
    ])
    const pm = new PermissionManager({ cwd: '/tmp' })
    t.after(() => pm.destroy())
    const sessionId = 'agent-session'
    const provider = createMockSession()
    wirePermissionManager(provider, pm)
    provider.respondToPermission = (id, decision) => pm.respondToPermission(id, decision)
    for (const event of ['permission_request', 'permission_resolved']) {
      provider.on(event, (data) => manager.emit('session_event', { sessionId, event, data }))
    }
    let permission
    provider.sendMessage = (text, _attachments, options) => {
      assert.equal(text, 'fixture work')
      options.onInputAdmission({ status: 'accepted', delivery: 'dispatch_started' })
      permission = pm.handlePermission('Read', { file_path: '/tmp/fixture.txt' }, undefined, provider.permissionMode)
    }
    manager.createSession = ({ name, permissionMode }) => {
      provider.permissionMode = permissionMode
      sessionsMap.set(sessionId, { session: provider, name, cwd: '/tmp', provider: 'claude-sdk' })
      return sessionId
    }
    let unsaved = true
    manager.destroySessionLocked = async (id, { requireCleanWorktree }) => {
      if (unsaved && requireCleanWorktree) {
        throw Object.assign(new Error('Unsaved fixture work'), { code: 'UNSAVED_WORKTREE_WORK' })
      }
      return sessionsMap.delete(id)
    }

    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 1000, silent: true })
    await client.connect()
    assert.equal(client.daemonInfo.encryption, 'required')
    const { mcp } = createAgentControlMcpServer({ clientManager: { get: async () => client } })
    const sdk = new Client({ name: 'lifecycle-fixture', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    t.after(async () => {
      await sdk.close()
      await mcp.close()
    })
    await mcp.connect(serverTransport)
    await sdk.connect(clientTransport)
    const call = async (operation, args = {}) => {
      const result = await sdk.callTool({ name: `chroxy_${operation}`, arguments: args })
      assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent))
      return result.structuredContent
    }

    for (const [operation, fields] of [['set_permission_mode', { mode: 'acceptEdits' }], ['close_session', {}]]) {
      assert.equal((await call(operation, { sessionId: 'human-session', ...fields })).reason, 'not_owned')
    }
    const created = await call('create_session', { name: 'Agent session', provider: 'claude-sdk' })
    assert.equal(created.sessionId, sessionId)
    assert.equal(provider.permissionMode, 'approve')
    assert.deepEqual(await call('set_permission_mode', { sessionId, mode: 'acceptEdits' }),
      { status: 'applied', sessionId, mode: 'acceptEdits' })
    assert.equal(provider.permissionMode, 'acceptEdits')
    assert.equal((await call('set_permission_mode', { sessionId, mode: 'plan' })).code, 'CAPABILITY_NOT_SUPPORTED')
    assert.equal((await call('set_permission_mode', { sessionId, mode: 'approve' })).status, 'applied')

    const { cursor } = await call('get_events', { sessionId })
    assert.equal((await call('send_input', { sessionId, data: 'fixture work' })).status, 'accepted')
    const observed = await call('get_events', { sessionId, cursor, waitMs: 1000 })
    const prompt = observed.events.find((event) => event.type === 'permission_request')
    assert.equal(prompt?.data.tool, 'Read')
    const answer = await call('respond_permission', { sessionId, requestId: prompt.data.requestId, decision: 'deny' })
    assert.equal(answer.decision, 'deny')
    assert.equal((await permission).behavior, 'deny')

    provider.isRunning = true
    assert.equal((await call('close_session', { sessionId })).code, 'SESSION_RUNNING')
    assert.ok(manager.getSession(sessionId))
    provider.isRunning = false
    assert.equal((await call('close_session', { sessionId })).code, 'UNSAVED_WORKTREE_WORK')
    assert.ok(manager.getSession(sessionId))
    const beforeClose = await call('get_events', { sessionId })
    unsaved = false
    assert.deepEqual(await call('close_session', { sessionId }), { status: 'closed', sessionId })
    const afterClose = await call('get_events', { sessionId, cursor: beforeClose.cursor })
    assert.ok(afterClose.events.some((event) => event.type === 'session_destroyed'))
    assert.deepEqual((await call('list_sessions')).sessions.map((row) => row.sessionId), ['human-session'])
    assert.equal((await call('close_session', { sessionId })).reason, 'not_owned')
  })

  it('refuses to close the last session and refuses to send on an older daemon', async () => {
    const sessionId = 'last-session'
    const { manager, sessionsMap } = createMockSessionManager([
      { id: sessionId, name: 'Last session', cwd: '/tmp', provider: 'claude-sdk' },
    ])
    manager.destroySessionLocked = async (id) => sessionsMap.delete(id)
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 1000, silent: true, ownedSessions: new Set([sessionId]) })
    await client.connect()
    assert.equal((await client.closeSession(sessionId)).code, 'LAST_SESSION')
    assert.ok(manager.getSession(sessionId))

    client._daemonMeta.capabilities.sessionActionAckV1 = false
    client._send = () => assert.fail('an older daemon must not receive a session mutation')
    assert.equal((await client.closeSession(sessionId)).reason, 'daemon_unsupported')
    assert.equal((await client.setPermissionMode(sessionId, 'acceptEdits')).reason, 'daemon_unsupported')
  })

  it('connects, lists sessions, sends input, and observes the resulting event via a long-poll', async () => {
    const { manager, sessionsMap } = createMockSessionManager([
      { id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' },
      { id: 'probe-b', name: 'Probe B', cwd: '/tmp', provider: 'claude-cli' },
    ])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)

    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', connectTimeoutMs: 2500, requestTimeoutMs: 1000, silent: true, ownedSessions: new Set(['probe-b']) })
    await client.connect()
    assert.equal(client.daemonInfo.encryption, 'required')
    assert.equal(client.daemonInfo.capabilities.inputContextV1, true)
    assert.equal(client.daemonInfo.capabilities.createRequestIdV1, true, '#7977: the daemon advertises create requestId echo')

    const listed = await client.listSessions()
    assert.equal(listed.sessions.length, 2)

    const ack = await client.sendInput('probe-b', 'fixture work')
    assert.equal(ack.sessionId, 'probe-b')
    assert.equal(ack.status, 'accepted')
    assert.equal(sessionsMap.get('probe-b').session.sendMessage.callCount, 1)
    assert.equal(sessionsMap.get('probe-a').session.sendMessage.callCount, 0, 'only the TARGETED session gets the input')

    const first = await client.getEvents('probe-b')
    const poll = client.getEvents('probe-b', { cursor: first.cursor, waitMs: 1000 })
    server._broadcastToSession('probe-b', { type: 'message', sessionId: 'probe-b', messageType: 'assistant', content: 'fixture evidence' })
    const events = await poll
    assert.ok(events.events.some((e) => JSON.stringify(e.data).includes('fixture evidence')))
  })

  // #8302: the agent-control roster is the daemon's own `session_list` rows with a
  // `modelStatus` added, so the busy reason an agent reads must be exactly the one
  // the daemon published — an agent that sees only `isBusy` cannot tell a working
  // session from one held busy by a shell, and would wait on it forever.
  it('lists sessions with busyReason and backgroundShellCount intact', async () => {
    const { manager, sessionsMap } = createMockSessionManager([
      { id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-sdk' },
    ])
    manager.listSessions = () => [...sessionsMap.entries()].map(([sessionId, entry]) => ({
      sessionId, name: entry.name, cwd: entry.cwd, model: 'claude-x',
      isBusy: true, busyReason: 'background-shells', backgroundShellCount: 2, pendingBackgroundShells: [],
    }))
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', connectTimeoutMs: 2500, requestTimeoutMs: 1000, silent: true })
    await client.connect()
    const { sessions } = await client.listSessions()
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].isBusy, true)
    assert.equal(sessions[0].busyReason, 'background-shells')
    assert.equal(sessions[0].backgroundShellCount, 2)
    assert.ok(sessions[0].modelStatus, 'the roster still carries its own modelStatus annotation')
  })

  it('rejects a concurrent duplicate clientMessageId before send, without dropping the original caller', async () => {
    const { manager } = createMockSessionManager([{ id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const timers = []
    const originalSend = server._handlerCtx.transport.send
    // Delay the input_ack reply so both concurrent sendInput calls are
    // definitely still in flight when the second one attempts its duplicate.
    server._handlerCtx.transport.send = (ws, msg) => {
      if (msg.type === 'input_ack') timers.push(setTimeout(() => originalSend(ws, msg), 60))
      else originalSend(ws, msg)
    }
    const port = await startServerAndGetPort(server)

    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', connectTimeoutMs: 2500, requestTimeoutMs: 250, silent: true, ownedSessions: new Set(['probe-a']) })
    await client.connect()
    try {
      const results = await Promise.allSettled([
        client.sendInput('probe-a', 'fixture work', { clientMessageId: 'same-id' }),
        client.sendInput('probe-a', 'fixture work', { clientMessageId: 'same-id' }),
      ])
      assert.equal(results.filter((r) => r.status === 'rejected').length, 1, 'one concurrent duplicate must be refused before send')
      assert.ok(results.some((r) => r.status === 'fulfilled' && r.value.status === 'accepted'), 'the original caller must retain its correlated acknowledgement')
    } finally {
      for (const timer of timers) clearTimeout(timer)
    }
  })

  it('a server-echoed value equal to the configured bearer token never leaks into a public result', async () => {
    const { manager } = createMockSessionManager([{ id: 'probe-a', name: 'fixture-token-only', cwd: '/tmp', provider: 'claude-cli' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)

    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', silent: true })
    await client.connect()
    const listed = await client.listSessions()
    assert.ok(!JSON.stringify(listed).includes('fixture-token-only'), 'a known bearer token must never escape in result data')
  })

  it('a socket disconnect wakes an in-flight getEvents long-poll immediately and clears its waiter', async () => {
    const { manager } = createMockSessionManager([{ id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)

    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', silent: true })
    await client.connect()
    const first = await client.getEvents('probe-a')
    const pending = client.getEvents('probe-a', { cursor: first.cursor, waitMs: 5000 })
    await new Promise((resolve) => setImmediate(resolve))
    const closed = once(client, 'close')
    server.close()
    await closed
    let deadline
    const result = await Promise.race([
      pending,
      new Promise((resolve) => { deadline = setTimeout(() => resolve(null), 500) }),
    ])
    clearTimeout(deadline)
    assert.ok(result, 'disconnect must wake the poll without waiting out its own timer')
    assert.equal(client._eventLog._waiters.size, 0, 'no waiter callbacks may be left registered after teardown')
  })

  it('refuses createSession with provider "user-shell" (including surrounding whitespace) before any network I/O', async () => {
    const { manager } = createMockSessionManager([])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', silent: true })
    await client.connect()
    await assert.rejects(() => client.createSession({ provider: 'user-shell' }), /user-shell/)
    await assert.rejects(() => client.createSession({ provider: ' user-shell ' }), /user-shell/, 'trimmed comparison must catch surrounding whitespace too')
  })

  it('refuses createSession with permissionMode "auto"', async () => {
    const { manager } = createMockSessionManager([])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', silent: true })
    await client.connect()
    await assert.rejects(() => client.createSession({ permissionMode: 'auto' }), /auto/)
  })

  it('read-only mode refuses every mutation before any network I/O', async () => {
    const { manager } = createMockSessionManager([{ id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', readOnly: true, silent: true })
    await client.connect()
    await assert.rejects(() => client.createSession({}), /read-only/)
    await assert.rejects(() => client.sendInput('probe-a', 'x'), /read-only/)
    await assert.rejects(() => client.interrupt('probe-a'), /read-only/)
    await assert.rejects(() => client.respondPermission('probe-a', 'r1', 'allow'), /read-only/)
    // read-only must NOT block reads
    const listed = await client.listSessions()
    assert.equal(listed.sessions.length, 1)
  })

  it('respondPermission refuses an unobserved requestId, and a sibling session\'s requestId, before any network I/O', async () => {
    const { manager } = createMockSessionManager([
      { id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' },
      { id: 'probe-b', name: 'Probe B', cwd: '/tmp', provider: 'claude-cli' },
    ])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', silent: true })
    await client.connect()

    const unobserved = await client.respondPermission('probe-a', 'never-seen', 'allow')
    assert.equal(unobserved.status, 'rejected')
    assert.equal(unobserved.reason, 'not_observed')

    server._broadcastToSession('probe-a', { type: 'permission_request', sessionId: 'probe-a', requestId: 'req-1', tool: 'Bash' })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const wrongSession = await client.respondPermission('probe-b', 'req-1', 'allow')
    assert.equal(wrongSession.status, 'rejected')
    assert.equal(wrongSession.reason, 'sibling_session')
  })

  it('ignores a roster broadcast that arrives before the requested roster reply', async () => {
    const { manager } = createMockSessionManager([{ id: 'current-session', name: 'Current', cwd: '/tmp' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 1000, silent: true })
    await client.connect()
    assert.equal(client.daemonInfo.capabilities.sessionRosterRequestIdV1, true)
    const send = server._handlerCtx.transport.send
    server._handlerCtx.transport.send = (ws, msg) => {
      if (msg.type === 'session_list') send(ws, { type: 'session_list', sessions: [{ sessionId: 'old-session', name: 'Old' }] })
      return send(ws, msg)
    }
    const result = await client.listSessions()
    assert.deepEqual(result.sessions.map((session) => session.sessionId), ['current-session'])
  })

  it('ignores a subscription reply from a timed-out operation while a new subscription waits', async () => {
    const { manager } = createMockSessionManager([
      { id: 'default-session', name: 'Default', cwd: '/tmp' },
      { id: 'first-session', name: 'First', cwd: '/tmp' },
      { id: 'second-session', name: 'Second', cwd: '/tmp' },
    ])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 200, silent: true })
    await client.connect()
    const send = server._handlerCtx.transport.send
    let held
    server._handlerCtx.transport.send = (ws, msg) => {
      if (msg.type === 'subscriptions_updated') {
        if (!held) {
          held = msg
          return
        }
        send(ws, held)
      }
      return send(ws, msg)
    }
    await assert.rejects(client.getEvents('first-session'), { code: 'TIMEOUT' })
    const result = await client.getEvents('second-session')
    assert.equal(typeof result.cursor, 'string')
    assert.ok(client._subscribedSessionIds.has('second-session'))
  })

  it('preserves legacy roster and subscription replies when correlation is unavailable', async () => {
    const { manager } = createMockSessionManager([{ id: 'legacy-session', name: 'Legacy', cwd: '/tmp' }])
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 1000, silent: true })
    await client.connect()
    client._daemonMeta.capabilities.sessionRosterRequestIdV1 = false
    const send = server._handlerCtx.transport.send
    server._handlerCtx.transport.send = (ws, msg) => {
      if (msg.type === 'session_list' || msg.type === 'subscriptions_updated') assert.equal('requestId' in msg, false)
      return send(ws, msg)
    }
    assert.equal((await client.listSessions()).sessions[0].sessionId, 'legacy-session')
    assert.equal(typeof (await client.getEvents('legacy-session')).cursor, 'string')
  })

  it('#9924: reading an existing session replays all of it to the event log, never a bounded tail', async () => {
    const { manager } = createMockSessionManager([
      { id: 'active-session', name: 'Active', cwd: '/tmp' },
      { id: 'read-session', name: 'Read', cwd: '/tmp' },
    ])
    const history = Array.from({ length: 200 }, (_, i) => ({
      type: 'message', messageType: i % 4 === 0 ? 'user_input' : 'response', content: `fixture ${i + 1}`, messageId: `read-${i + 1}`, _seq: i + 1, timestamp: i + 1,
    }))
    manager.getHistory = (id) => (id === 'read-session' ? history : [])
    manager.getLatestHistorySeq = (id) => (id === 'read-session' ? 200 : 0)
    manager.getOldestHistorySeq = (id) => (id === 'read-session' ? 1 : null)
    manager.isHistoryTruncated = () => false
    server = new EncryptedWsServer({ port: 0, apiToken: 'fixture-token-only', sessionManager: manager, authRequired: true })
    const port = await startServerAndGetPort(server)
    client = new AgentControlClient({ url: `ws://127.0.0.1:${port}`, token: 'fixture-token-only', requestTimeoutMs: 1000, silent: true })
    await client.connect()
    const frames = []
    const ended = new Promise((resolve) => {
      client.on('message', (msg) => {
        if (msg.sessionId !== 'read-session') return
        frames.push(msg)
        if (msg.type === 'history_replay_end') resolve()
      })
    })
    await client.getEvents('read-session')
    await ended
    const start = frames.find((f) => f.type === 'history_replay_start')
    assert.equal(start.truncated, false, 'not a tail')
    assert.deepEqual(frames.filter((f) => typeof f.historySeq === 'number').map((f) => f.historySeq), history.map((e) => e._seq))
    const first = await client.getEvents('read-session', { limit: 200 })
    const rest = await client.getEvents('read-session', { cursor: first.cursor, limit: 200 })
    const replayed = [...first.events, ...rest.events].filter((e) => e.type === 'message' && e.data?.replay === true)
    assert.deepEqual(replayed.map((e) => e.data.messageId), history.map((e) => e.messageId), 'every entry reached the event log')
  })
})
