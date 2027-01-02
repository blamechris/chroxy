/**
 * agent-control `--principal` mode, unit level (#9121, S6 of #9112;
 * docs/security/agent-principals.md sections 2, 3 and 4.1).
 *
 * Each guard here has a positive control beside it, and the mutation that must turn it
 * red is named in the test's comment:
 *   - the client outbound allowlist (mutation: let `_assertOutboundAllowed` pass everything)
 *   - the roster of that allowlist against the daemon's observe tier, both directions
 *   - the principal resolver: token file first, trusted read, no primary token, no
 *     credential from connection.json, local address metadata only
 *   - the MCP CallTool gate in principal mode (mutation: drop `|| principal` from readOnly)
 *   - PrincipalObserver.waitEvents: bounds, doorbell ordering, teardown, one wait at a time
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { AgentControlClient, PRINCIPAL_CLIENT_OUTBOUND_TYPES, PrincipalScopeError } from '../../src/agent-control/client.js'
import { resolvePrincipalConnectionTarget, principalTargetMessage } from '../../src/agent-control/principal-connection.js'
import { readPrincipalTokenFile } from '../../src/principal-token-file.js'
import { PRINCIPAL_TOKEN_PREFIX } from '../../src/principal-token.js'
import { PrincipalObserver, encodeCursor, decodeCursor, MAX_WAIT_EVENTS_MS, WAIT_READ_GRACE_MS } from '../../src/agent-control/principal-observer.js'
import { createAgentControlMcpServer } from '../../src/agent-control/mcp-server.js'
import { PRINCIPAL_ALLOWED_MESSAGE_TYPES, PRINCIPAL_TRANSPORT_EXEMPT } from '../../src/principal-policy.js'

const PRINCIPAL_TOKEN = PRINCIPAL_TOKEN_PREFIX + Buffer.alloc(32, 7).toString('base64url')
const PRIMARY_TOKEN = 'primary-token-fixture-must-never-be-sent'

const cleanups = []
afterEach(() => { while (cleanups.length) cleanups.pop()() })

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-principal-mode-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function tokenFile(content = `${PRINCIPAL_TOKEN}\n`, mode = 0o600) {
  const path = join(tempDir(), 'principal.token')
  writeFileSync(path, content, { mode })
  chmodSync(path, mode)
  return path
}

/** A socket stand-in that records what reached the wire. */
function fakeSocket() {
  const sent = []
  return { sent, socket: { readyState: 1, OPEN: 1, send: (d) => sent.push(JSON.parse(d)), close() {} } }
}

describe('principal client outbound allowlist', () => {
  it('equals the daemon principal observe reads plus transport types, in both directions', () => {
    // Mutation: add 'input' (or drop 'principal_events_read') from the client list -> red.
    const daemonObserve = Object.entries(PRINCIPAL_ALLOWED_MESSAGE_TYPES)
      .filter(([k, v]) => v.tier === 'observe' && k.startsWith('principal_')).map(([k]) => k)
    // input_status_query is an observe read for mutation receipts, outside this adapter.
    const expected = new Set([...PRINCIPAL_TRANSPORT_EXEMPT, ...daemonObserve])
    const actual = new Set(PRINCIPAL_CLIENT_OUTBOUND_TYPES)
    const missing = [...expected].filter((t) => !actual.has(t))
    const extra = [...actual].filter((t) => !expected.has(t))
    assert.deepEqual(missing, [], 'every daemon observe-tier type is sendable')
    assert.deepEqual(extra, [], 'the client sends nothing the daemon would refuse a read-only principal')
  })

  it('is frozen, so it cannot be widened at runtime', () => {
    assert.equal(Object.isFrozen(PRINCIPAL_CLIENT_OUTBOUND_TYPES), true)
    assert.throws(() => { 'use strict'; PRINCIPAL_CLIENT_OUTBOUND_TYPES.push('input') }, TypeError)
  })

  it('refuses host and mutation types before the socket, on both send paths', () => {
    // Mutation: make `_assertOutboundAllowed` a no-op -> the refused frames reach `sent`.
    const client = new AgentControlClient({ url: 'ws://127.0.0.1:1', token: PRINCIPAL_TOKEN, principal: true, silent: true })
    const { sent, socket } = fakeSocket()
    client._ws = socket
    for (const type of ['input', 'list_sessions', 'subscribe_sessions', 'permission_response', 'interrupt', 'create_session', 'principal_admin_grant', undefined]) {
      assert.throws(() => client._send({ type }), PrincipalScopeError, `_send ${type}`)
      assert.throws(() => client._sendPlain({ type }), PrincipalScopeError, `_sendPlain ${type}`)
    }
    assert.equal(sent.length, 0, 'nothing refused reached the wire')
    // Positive control: an allowed read goes out.
    client._send({ type: 'principal_events_read', requestId: 'r', sessionId: 's' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'principal_events_read')
  })

  it('a primary-token client is not affected by the principal allowlist', () => {
    const client = new AgentControlClient({ url: 'ws://127.0.0.1:1', token: PRIMARY_TOKEN, silent: true })
    const { sent, socket } = fakeSocket()
    client._ws = socket
    client._send({ type: 'list_sessions' })
    assert.equal(sent.length, 1)
  })

  it('principal mode forces readOnly', () => {
    const client = new AgentControlClient({ url: 'ws://127.0.0.1:1', token: PRINCIPAL_TOKEN, principal: true, readOnly: false, silent: true })
    assert.equal(client.readOnly, true)
  })
})

describe('principal connection resolver', { skip: process.platform === 'win32' }, () => {
  const resolveTarget = (opts = {}) => resolvePrincipalConnectionTarget({ port: '41999', env: {}, ...opts })
  it('uses only the token file and the local address metadata', () => {
    const configDir = tempDir()
    const infoPath = join(configDir, 'connection.json')
    writeFileSync(infoPath, JSON.stringify({ port: 41998, apiToken: PRIMARY_TOKEN, pid: process.pid, wsUrl: 'wss://example.invalid' }))
    const r = resolveTarget({ port: undefined, tokenFile: tokenFile(), env: { CHROXY_AGENT_CONTROL_TOKEN: PRIMARY_TOKEN }, deps: { connectionInfoPath: infoPath } })
    assert.equal(r.ok, true)
    assert.equal(r.token, PRINCIPAL_TOKEN)
    assert.equal(r.url, 'ws://127.0.0.1:41998')
    assert.equal(r.source, 'local')
  })
  it('fails closed for missing and unsafe files even with host credentials available', () => {
    assert.equal(resolveTarget({ env: { CHROXY_AGENT_CONTROL_TOKEN: PRIMARY_TOKEN }, explicitToken: PRIMARY_TOKEN }).reason, 'token_file_unset')
    assert.equal(resolveTarget({ tokenFile: join(tempDir(), 'missing') }).reason, 'TOKEN_FILE_MISSING')
    assert.equal(resolveTarget({ tokenFile: tokenFile(PRIMARY_TOKEN) }).ok, false)
    if (process.platform !== 'win32') {
      assert.equal(resolveTarget({ tokenFile: tokenFile(`${PRINCIPAL_TOKEN}\n`, 0o644) }).reason, 'TOKEN_FILE_PERMISSIONS')
      const link = join(tempDir(), 'link.token')
      symlinkSync(tokenFile(), link)
      assert.equal(resolveTarget({ tokenFile: link }).ok, false)
    }
    for (const bad of ['', 'two words', '{"token":"x"}', 'short', `${PRINCIPAL_TOKEN}\n\n`]) {
      assert.equal(readPrincipalTokenFile(tokenFile(bad)).ok, false)
    }
  })
  it('accepts a flag or environment file, but refuses different sources', () => {
    const path = tokenFile()
    assert.equal(resolveTarget({ tokenFile: path }).token, PRINCIPAL_TOKEN)
    assert.equal(resolveTarget({ env: { CHROXY_AGENT_TOKEN_FILE: path } }).token, PRINCIPAL_TOKEN)
    assert.equal(resolveTarget({ tokenFile: path, env: { CHROXY_AGENT_TOKEN_FILE: path } }).ok, true)
    assert.equal(resolveTarget({ tokenFile: path, env: { CHROXY_AGENT_TOKEN_FILE: '' } }).ok, true)
    assert.equal(resolveTarget({ env: { CHROXY_AGENT_TOKEN_FILE: '' } }).reason, 'token_file_unset')
    assert.equal(resolveTarget({ tokenFile: path, env: { CHROXY_AGENT_TOKEN_FILE: tokenFile() } }).reason, 'token_file_conflict')
  })
  it('refuses URL overrides and always selects a loopback port', () => {
    const path = tokenFile()
    for (const url of ['wss://example.invalid', 'ws://example.invalid', 'ws://127.0.0.1:9', 'http://localhost:9', 'file:///tmp/daemon']) {
      assert.equal(resolveTarget({ tokenFile: path, explicitUrl: url }).reason, 'principal_local_only')
      assert.equal(resolveTarget({ tokenFile: path, env: { CHROXY_AGENT_CONTROL_URL: url } }).reason, 'principal_local_only')
    }
    assert.equal(resolveTarget({ tokenFile: path, port: '12345' }).url, 'ws://127.0.0.1:12345')
    assert.equal(resolveTarget({ tokenFile: path, port: '65536' }).reason, 'bad_port')
    assert.equal(resolveTarget({ tokenFile: path, port: undefined, deps: { connectionInfoPath: join(tempDir(), 'absent') } }).reason, 'not_running')
  })

})

it('gives the same plain sign-in refusal on Windows before reading a file', () => {
  const target = resolvePrincipalConnectionTarget({ platform: 'win32' })
  assert.equal(target.reason, 'WINDOWS_UNSUPPORTED')
  assert.equal(principalTargetMessage(target), 'Creating agent sign-ins is not supported on Windows.')
})

describe('principal transport refusals', { skip: process.platform === 'win32' }, () => {
  for (const [reason, message] of [
    ['expired', 'This agent sign-in has expired.'],
    ['agents_off', 'Agent sign-ins are turned off.'],
    ['connection_limit', 'This agent has too many open connections.'],
    ['auth_disabled', 'This server runs without sign-in. Agent limits do not apply here.'],
    ['revoked', 'Agent sign-in refused. It may be expired, revoked or turned off.'],
    [PRINCIPAL_TOKEN, 'Agent sign-in refused. It may be expired, revoked or turned off.'],
  ]) it(`gives a fixed refusal for ${reason === PRINCIPAL_TOKEN ? 'an echoed credential' : reason}`, async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    const frames = []
    server.on('connection', ws => ws.on('message', raw => {
      const msg = JSON.parse(raw)
      frames.push(msg)
      if (msg.type === 'auth') ws.send(JSON.stringify({ type: 'auth_fail', reason }))
    }))
    const { mcp, clientManager } = createAgentControlMcpServer({ principal: true, port: server.address().port, tokenFile: tokenFile(), token: PRIMARY_TOKEN })
    try {
      await assert.rejects(clientManager.get(), error => {
        assert.equal(error.code, 'AUTH_FAILED')
        assert.equal(error.message, message)
        assert.equal(JSON.stringify(error).includes(PRINCIPAL_TOKEN), false)
        return true
      })
      assert.deepEqual(frames.map(f => f.type), ['auth'])
      assert.equal(frames[0].token, PRINCIPAL_TOKEN)
    } finally {
      await clientManager.close()
      await mcp.close()
      for (const ws of server.clients) ws.terminate()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('principal CLI startup', () => {
  const cli = fileURLToPath(new URL('../../src/cli.js', import.meta.url))
  const environment = () => {
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith('CHROXY_AGENT_')) delete env[key]
    env.CHROXY_AGENT_CONTROL_TOKEN = PRIMARY_TOKEN
    return env
  }
  it('refuses a malformed file without MCP output, credential output or a host-token fallback', async () => {
    const child = spawn(process.execPath, [cli, 'agent-control', '--stdio', '--principal', '--token-file', tokenFile('malformed')], { env: environment(), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    try {
      const [code, signal] = await once(child, 'close')
      assert.equal(signal, null, 'the CLI exits by itself, without a timeout kill')
      assert.equal(code, 1)
      assert.equal(stdout, '')
      assert.ok(stderr.includes(process.platform === 'win32' ? 'Creating agent sign-ins is not supported on Windows.' : 'not a trusted Chroxy agent token file'))
      assert.equal(stderr.includes(PRIMARY_TOKEN), false)
    } finally { clearTimeout(timer); child.kill('SIGKILL') }
  })
  for (const missing of [false, true]) it(`starts before the daemon with a ${missing ? 'missing' : 'valid'} token file`, { skip: process.platform === 'win32' }, async () => {
    const path = missing ? join(tempDir(), 'missing') : tokenFile()
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [cli, 'agent-control', '--stdio', '--principal', '--token-file', path], env: environment(), stderr: 'pipe' })
    const sdk = new Client({ name: 'watch-before-daemon', version: '1' })
    try {
      await sdk.connect(transport)
      assert.equal((await sdk.listTools()).tools.length, 5)
      for (let i = 0; i < 2; i++) {
        const reply = await sdk.callTool({ name: 'chroxy_list_sessions', arguments: {} })
        assert.equal(reply.structuredContent.code, missing ? 'TOKEN_FILE_MISSING' : 'not_running')
        assert.ok(reply.structuredContent.error.includes(missing ? 'revoked' : 'not running'))
      }
    } finally { await sdk.close(); await transport.close() }
  })
  for (const source of ['flag', 'env']) it(`lists Watch tools through real CLI stdio using the ${source} file`, { skip: process.platform === 'win32' }, async () => {
    const env = environment()
    const path = tokenFile()
    const args = [cli, 'agent-control', '--stdio', '--principal', '--port', '41999']
    if (source === 'flag') args.push('--token-file', path)
    else env.CHROXY_AGENT_TOKEN_FILE = path
    const transport = new StdioClientTransport({ command: process.execPath, args, env, stderr: 'pipe' })
    const sdk = new Client({ name: 'watch-stdio-test', version: '1' })
    let stderr = ''
    transport.stderr.on('data', c => { stderr += c })
    try {
      await sdk.connect(transport)
      const { tools } = await sdk.listTools()
      assert.deepEqual(tools.map(t => t.name).sort(), ['chroxy_daemon_info', 'chroxy_get_events', 'chroxy_list_sessions', 'chroxy_pending_permissions', 'chroxy_wait_events'])
      assert.equal(stderr.includes(PRINCIPAL_TOKEN), false)
      assert.equal(stderr.includes(PRIMARY_TOKEN), false)
    } finally { await sdk.close(); await transport.close() }
  })
})

describe('cursor codec', () => {
  it('round-trips the daemon cursor and refuses anything else', () => {
    const c = { sessionId: 'sess-1', journalId: '0f1e2d3c-aaaa-bbbb-cccc-000000000000', seq: 42 }
    assert.deepEqual(decodeCursor(encodeCursor(c)), c)
    for (const bad of [undefined, 42, '', 'pjc1_', 'xx_' + encodeCursor(c).slice(5), 'pjc1_!!!', encodeCursor({ ...c, seq: -1 }), encodeCursor({ ...c, seq: 1.5 }), encodeCursor({ ...c, sessionId: '' }), encodeCursor({ ...c, journalId: 'j'.repeat(65) }), 'pjc1_' + 'A'.repeat(2000)]) {
      assert.equal(decodeCursor(bad), null, String(bad).slice(0, 40))
    }
  })
})

describe('MCP dispatch in principal mode (in-memory transport)', () => {
  async function harness(run) {
    let calls = 0
    const manager = {
      get: async () => { calls++; throw Object.assign(new Error('fixture connection attempted'), { code: 'CONNECT_ATTEMPTED' }) },
      getObserver: async () => { calls++; throw Object.assign(new Error('fixture connection attempted'), { code: 'CONNECT_ATTEMPTED' }) },
      lastToken: null,
    }
    const { mcp } = createAgentControlMcpServer({ principal: true, clientManager: manager })
    const sdk = new Client({ name: 'principal-dispatch-fixture', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await mcp.connect(serverTransport)
      await sdk.connect(clientTransport)
      await run(sdk, () => calls)
    } finally {
      await sdk.close()
      await mcp.close()
    }
  }

  it('advertises exactly the five read tools', async () => {
    await harness(async (sdk) => {
      const { tools } = await sdk.listTools()
      assert.deepEqual(tools.map((t) => t.name).sort(), ['chroxy_daemon_info', 'chroxy_get_events', 'chroxy_list_sessions', 'chroxy_pending_permissions', 'chroxy_wait_events'])
    })
  })

  it('refuses every mutation tool READ_ONLY_MODE before any connection', async () => {
    // Mutation: drop `|| principal` from readOnly in createAgentControlMcpServer -> 'unknown tool' instead.
    await harness(async (sdk, count) => {
      for (const [name, args] of [
        ['chroxy_set_thinking_level', {}],
        ['chroxy_set_permission_mode', {}],
        ['chroxy_close_session', {}],
        ['chroxy_create_session', {}],
        ['chroxy_send_input', { sessionId: 's', data: 'hello' }],
        ['chroxy_interrupt_session', { sessionId: 's' }],
        ['chroxy_respond_permission', { sessionId: 's', requestId: 'r', decision: 'deny' }],
      ]) {
        const result = await sdk.callTool({ name, arguments: args })
        assert.equal(result.isError, true, name)
        assert.equal(result.structuredContent.code, 'READ_ONLY_MODE', name)
      }
      assert.equal(count(), 0, 'refused before any connect')
    })
  })

  it('includes lazy connection time in the five-second grace for a zero wait', async () => {
    let release
    const blocked = new Promise(resolve => { release = resolve })
    let waits = 0
    const manager = { getObserver: () => blocked, lastToken: null }
    const { mcp } = createAgentControlMcpServer({ principal: true, clientManager: manager })
    const sdk = new Client({ name: 'wait-budget-fixture', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await mcp.connect(serverTransport)
      await sdk.connect(clientTransport)
      const started = Date.now()
      const result = await sdk.callTool({ name: 'chroxy_wait_events', arguments: { timeoutMs: 0 } })
      assert.equal(result.structuredContent.code, 'TIMEOUT')
      assert.ok(Date.now() - started < 8000, 'the call cannot outlive its connection budget')
      release({ waitEvents() { waits++; return {} } })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(waits, 0, 'a late connection cannot start a subscription after the tool exits')
    } finally { release({}); await sdk.close(); await mcp.close() }
  })

  it('validates wait bounds and cursor size before any connection', async () => {
    await harness(async (sdk, count) => {
      for (const args of [{ timeoutMs: MAX_WAIT_EVENTS_MS + 1 }, { timeoutMs: -1 }, { limit: 201 }, { sessionIds: [] }, { cursors: ['x'.repeat(2000)] }, { extra: 1 }]) {
        const result = await sdk.callTool({ name: 'chroxy_wait_events', arguments: args })
        assert.equal(result.structuredContent.code, 'INVALID_ARGUMENTS', JSON.stringify(args).slice(0, 60))
      }
      assert.equal(count(), 0)
      // Positive control: a valid call reaches the manager.
      const ok = await sdk.callTool({ name: 'chroxy_wait_events', arguments: { timeoutMs: 0 } })
      assert.equal(ok.structuredContent.code, 'CONNECT_ATTEMPTED')
      assert.equal(count(), 1)
    })
  })
})

/**
 * A scripted stand-in for a principal-mode AgentControlClient. `pages[sessionId]` is a
 * queue of principal_events_read replies (the last one repeats), or a function. The
 * test rings the doorbell with `push`. `subscribe` scripts the subscribe:
 * 'ok' (default) | 'timeout' (the ack is lost) | 'hang' (pending until teardown).
 * Every request records the `timeoutMs` it was given.
 */
function scriptedClient({ pages = {}, subscribe = 'ok', subscribeReply = null } = {}) {
  const listeners = new Set()
  const emitter = new EventEmitter()
  const pending = new Set()
  const log = []
  const client = {
    principal: true,
    state: 'ready',
    daemonInfo: null,
    log,
    subscribeId: null,
    async request(type, fields, opts) {
      log.push({ type, ...fields, timeoutMs: opts.timeoutMs })
      if (type === 'principal_events_read') {
        const source = pages[fields.sessionId]
        if (typeof source === 'function') return source(fields)
        const queue = source || []
        const page = queue.length > 1 ? queue.shift() : queue[0]
        return { type: 'principal_events_page', sessionId: fields.sessionId, journalId: 'j1', events: [], headSeq: 0, cursor: { sessionId: fields.sessionId, journalId: 'j1', seq: fields.cursor?.seq ?? 0 }, more: false, ...page }
      }
      if (type === 'principal_subscribe') {
        client.subscribeId = opts.requestId
        if (subscribe === 'timeout') throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' })
        if (subscribe === 'hang') return new Promise((resolve, reject) => { pending.add(reject) })
        return subscribeReply ?? { type: 'principal_subscribed', requestId: opts.requestId, sessions: fields.sessionIds.map((sessionId) => ({ sessionId, journalId: 'j1', headSeq: 0 })) }
      }
      if (type === 'principal_sessions_snapshot') {
        return { sessions: [{ sessionId: 'a' }, { sessionId: 'b' }], truncated: false }
      }
      throw new Error(`unexpected ${type}`)
    },
    notify(type, fields) { log.push({ type, ...fields }) },
    async unsubscribePrincipal(sessionIds) { client.notify('principal_unsubscribe', { sessionIds }) },
    waitForMessage(predicate, timeoutMs) {
      let cancel
      const promise = new Promise((resolve, reject) => {
        const entry = { predicate, resolve, reject }
        entry.timer = setTimeout(() => { listeners.delete(entry); resolve(null) }, timeoutMs)
        cancel = () => { clearTimeout(entry.timer); listeners.delete(entry); resolve(null) }
        listeners.add(entry)
      })
      return { promise, cancel }
    },
    // The real client is an EventEmitter that emits every ready-state frame as
    // 'message'; the observer's persistent gap capture listens there.
    on(event, fn) { emitter.on(event, fn); return client },
    removeListener(event, fn) { emitter.removeListener(event, fn); return client },
    /**
     * Deliver one frame, synchronously, the way one ws 'message' event does:
     * persistent 'message' listeners first (registered earlier), then one-shot bells.
     * Stamps the live subscribe id unless the frame names another.
     */
    push(msg) {
      const frame = { requestId: client.subscribeId, ...msg }
      emitter.emit('message', frame)
      for (const e of [...listeners]) if (e.predicate(frame)) { clearTimeout(e.timer); listeners.delete(e); e.resolve(frame) }
    },
    teardown(err) {
      client.state = 'closed'
      for (const e of [...listeners]) { clearTimeout(e.timer); listeners.delete(e); e.reject(err) }
      for (const reject of [...pending]) { pending.delete(reject); reject(err) }
    },
    listenerCount: () => listeners.size + emitter.listenerCount('message'),
  }
  return client
}

const ev = (seq, extra = {}) => ({ seq, ts: 1, eventType: 'message', data: { content: `m${seq}` }, ...extra })
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }

describe('PrincipalObserver.waitEvents', () => {
  it('refuses a client that is not in principal mode', () => {
    assert.throws(() => new PrincipalObserver({ principal: false }), /principal: true/)
  })

  it('caps a wait at 60000 ms with only 5000 ms of read grace', async () => {
    assert.equal(MAX_WAIT_EVENTS_MS, 60_000)
    assert.equal(WAIT_READ_GRACE_MS, 5_000)
    // Immediate data makes an admitted overlong wait fail the assertion promptly.
    const client = scriptedClient({ pages: { a: [{ events: [ev(1)] }] } })
    await assert.rejects(new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 60_001 }), { code: 'INVALID_ARGUMENTS' })
    assert.equal(client.log.length, 0)
    assert.equal((await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 60_000 })).events.length, 1)
  })

  it('returns already-available events at once, without subscribing', async () => {
    const client = scriptedClient({ pages: { a: [{ events: [ev(1), ev(2)], cursor: { sessionId: 'a', journalId: 'j1', seq: 2 } }] } })
    const r = await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 1000 })
    assert.equal(r.timedOut, false)
    assert.deepEqual(r.events.map((e) => e.seq), [1, 2])
    assert.ok(Array.isArray(r.cursors), 'cursors come back in the shape the argument takes')
    assert.deepEqual(r.cursors.map(decodeCursor), [{ sessionId: 'a', journalId: 'j1', seq: 2 }])
    assert.equal(client.log.some((m) => m.type === 'principal_subscribe'), false)
  })

  it('a returned cursors array is accepted verbatim by the next call', async () => {
    const client = scriptedClient({ pages: { a: [{ events: [ev(1)], cursor: { sessionId: 'a', journalId: 'j1', seq: 1 } }, {}], b: [{ events: [ev(7)], cursor: { sessionId: 'b', journalId: 'j1', seq: 7 } }, {}] } })
    const observer = new PrincipalObserver(client)
    const first = await observer.waitEvents({ sessionIds: ['a', 'b'], timeoutMs: 0 })
    assert.equal(first.cursors.length, 2)
    const second = await observer.waitEvents({ sessionIds: ['a', 'b'], cursors: first.cursors, timeoutMs: 0 })
    assert.equal(second.timedOut, true)
    const reads = client.log.filter((m) => m.type === 'principal_events_read').slice(-2)
    assert.deepEqual(reads.map((m) => m.cursor?.seq), [1, 7], 'each session resumed from its own returned cursor')
  })

  it('arms the doorbell before subscribing, wakes only on its own subscription, re-reads, and unsubscribes', async () => {
    // Mutation: drop the `msg.requestId === subscribeId` check -> the stale frame rings.
    const client = scriptedClient({ pages: { a: [{}, { events: [ev(3)], cursor: { sessionId: 'a', journalId: 'j1', seq: 3 } }] } })
    const cursor = encodeCursor({ sessionId: 'a', journalId: 'j1', seq: 2 })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], cursors: [cursor], timeoutMs: 5000 })
    await settle()
    assert.equal(client.listenerCount(), 2, 'the bell and the gap capture are attached while the subscription is open')
    const sub = client.log.find((m) => m.type === 'principal_subscribe')
    assert.deepEqual(sub.cursors, [{ sessionId: 'a', journalId: 'j1', seq: 2 }], 'subscribes from the read position, so nothing in between is missed')
    client.push({ type: 'principal_event', sessionId: 'other', journalSeq: 9 })
    client.push({ type: 'principal_event', sessionId: 'a', journalSeq: 3, requestId: 'an-earlier-subscribe' })
    await settle()
    assert.equal(client.log.filter((m) => m.type === 'principal_events_read').length, 1, 'neither another session nor a stale subscription rang')
    client.push({ type: 'principal_event', sessionId: 'a', journalSeq: 3 })
    const r = await waiting
    assert.equal(r.timedOut, false)
    assert.deepEqual(r.events.map((e) => e.seq), [3])
    assert.equal(client.log.at(-1).type, 'principal_unsubscribe')
    assert.equal(client.listenerCount(), 0, 'no listener outlives the wait')
  })

  it('a session left out by the limit is read next when the others turn out empty', async () => {
    let reads = 0
    const client = scriptedClient({
      pages: { b: () => ({ type: 'principal_events_page', journalId: 'j1', events: reads++ ? [ev(1)] : [], headSeq: 1, cursor: { sessionId: 'b', journalId: 'j1', seq: reads > 1 ? 1 : 0 }, more: false }) },
      subscribeReply: { type: 'principal_subscribed', sessions: ['a', 'b'].map(sessionId => ({ sessionId, journalId: 'j1', headSeq: 1 })) },
    })
    const observer = new PrincipalObserver(client)
    observer._fairOffset = 1 // the read after subscribing gives the whole limit to 'a'
    const r = await observer.waitEvents({ timeoutMs: 1000, limit: 1 })
    assert.equal(r.timedOut, false)
    assert.deepEqual(r.events.map(e => e.seq), [1])
  })

  it('times out with no events, cursor kept, and unsubscribes', async () => {
    const client = scriptedClient()
    const cursor = encodeCursor({ sessionId: 'a', journalId: 'j1', seq: 5 })
    const r = await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], cursors: [cursor], timeoutMs: 50 })
    assert.equal(r.timedOut, true)
    assert.deepEqual(r.events, [])
    assert.deepEqual(r.cursors, [cursor])
    assert.equal(client.log.at(-1).type, 'principal_unsubscribe')
    assert.equal(client.listenerCount(), 0)
  })

  it('a subscribe whose ack is lost is still unsubscribed', async () => {
    // Mutation: set the "attempted" flag only after the subscribe resolves -> no unsubscribe.
    const client = scriptedClient({ subscribe: 'timeout' })
    await assert.rejects(new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 1000 }), { code: 'TIMEOUT' })
    assert.equal(client.log.at(-1).type, 'principal_unsubscribe')
    assert.equal(client.listenerCount(), 0)
  })

  it('reports a page gap at once', async () => {
    const client = scriptedClient({ pages: { a: [{ gap: { reason: 'evicted', fromSeq: 1, toSeq: 4 } }] } })
    const r = await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 1000 })
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'evicted', fromSeq: 1, toSeq: 4 }])
    assert.equal(r.timedOut, false)
  })

  it('a terminal gap (session removed) is returned without re-reading the removed session', async () => {
    // Mutation: drop the `ended` skip in readAll -> the refused re-read throws and the gap is lost.
    let reads = 0
    const client = scriptedClient({
      pages: {
        a: () => {
          reads++
          if (reads > 1) throw Object.assign(new Error('scope_denied'), { code: 'scope_denied' })
          return { type: 'principal_events_page', sessionId: 'a', journalId: 'j1', events: [], headSeq: 0, cursor: { sessionId: 'a', journalId: 'j1', seq: 0 }, more: false }
        },
      },
    })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a', 'b'], timeoutMs: 5000 })
    await settle()
    client.push({ type: 'principal_gap', sessionId: 'a', journalId: 'j1', reason: 'removed', ended: true })
    const r = await waiting
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'removed', ended: true }])
    assert.equal(r.timedOut, false)
    assert.equal(reads, 1, 'the removed session was read once, before the wait, never after its end')
  })

  /** A session whose first read succeeds and whose later reads are refused as removed. */
  const removedAfterFirstRead = (onSecondRead = () => {}) => {
    let reads = 0
    const fn = () => {
      reads++
      if (reads > 1) {
        onSecondRead()
        throw Object.assign(new Error("daemon refused 'principal_events_read' (scope_denied)"), { code: 'scope_denied' })
      }
      return { type: 'principal_events_page', sessionId: 'a', journalId: 'j1', events: [], headSeq: 0, cursor: { sessionId: 'a', journalId: 'j1', seq: 0 }, more: false }
    }
    fn.reads = () => reads
    return fn
  }

  it('an event and a terminal gap in the same burst: the event rings, the gap is still reported', async () => {
    // The bell fires once, for the event; the gap lands before the wait continues.
    // Mutation: stop attaching the persistent `onFrame` capture -> the gap is lost and
    // the re-read of the removed session throws scope_denied out of the wait.
    const a = removedAfterFirstRead()
    const client = scriptedClient({ pages: { a, b: [{}, { events: [ev(5)], cursor: { sessionId: 'b', journalId: 'j1', seq: 5 } }] } })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a', 'b'], timeoutMs: 5000 })
    await settle()
    client.push({ type: 'principal_event', sessionId: 'b', journalSeq: 5 })
    client.push({ type: 'principal_gap', sessionId: 'a', journalId: 'j1', reason: 'removed', ended: true })
    const r = await waiting
    assert.equal(r.timedOut, false)
    assert.deepEqual(r.events.map((e) => [e.sessionId, e.seq]), [['b', 5]])
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'removed', ended: true }])
    assert.equal(a.reads(), 1, 'the removed session was not re-read')
    assert.equal(client.listenerCount(), 0, 'capture and bell are both detached')
  })

  it('a terminal gap that arrives while its session is being read: the refused read is absorbed and the gap reported', async () => {
    // Mutation: drop the `endedGaps.has(sid) && code === scope_denied` catch -> the wait rejects.
    let client
    const a = removedAfterFirstRead(() => client.push({ type: 'principal_gap', sessionId: 'a', journalId: 'j1', reason: 'removed', ended: true }))
    client = scriptedClient({ pages: { a, b: [{}, { events: [ev(2)], cursor: { sessionId: 'b', journalId: 'j1', seq: 2 } }] } })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a', 'b'], timeoutMs: 5000 })
    await settle()
    client.push({ type: 'principal_event', sessionId: 'a', journalSeq: 1 })
    client.push({ type: 'principal_event', sessionId: 'b', journalSeq: 2 })
    const r = await waiting
    assert.deepEqual(r.events.map((e) => [e.sessionId, e.seq]), [['b', 2]])
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'removed', ended: true }])
  })

  it('a refusal for a session that did NOT end is still thrown', async () => {
    // Positive control for the absorb rule above: it is narrow, not a blanket catch.
    const a = removedAfterFirstRead()
    const client = scriptedClient({ pages: { a } })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 5000 })
    await settle()
    client.push({ type: 'principal_event', sessionId: 'a', journalSeq: 1 })
    await assert.rejects(waiting, { code: 'scope_denied' })
    assert.equal(client.listenerCount(), 0)
  })

  it('a terminal gap captured while the subscribe ack is pending is reported', async () => {
    let client
    client = scriptedClient({
      subscribeReply: null,
      pages: { a: [{}] },
    })
    const original = client.request.bind(client)
    client.request = async (type, fields, opts) => {
      const reply = await original(type, fields, opts)
      // The gap frame is delivered before the subscribe ack resolves.
      if (type === 'principal_subscribe') client.push({ type: 'principal_gap', sessionId: 'a', journalId: 'j1', reason: 'scope', ended: true })
      return reply
    }
    const r = await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 5000 })
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'scope', ended: true }])
    assert.equal(r.timedOut, false)
  })

  it('a gap reported both at subscribe time and by the page read appears once', async () => {
    const gap = { reason: 'unknown_cursor' }
    const client = scriptedClient({
      pages: { a: [{}, { gap }] },
      subscribeReply: { type: 'principal_subscribed', sessions: [{ sessionId: 'a', journalId: 'j1', headSeq: 0, gap }] },
    })
    const r = await new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 5000 })
    assert.deepEqual(r.gaps, [{ sessionId: 'a', reason: 'unknown_cursor' }])
  })

  it('a teardown while the subscribe is in flight rejects promptly with no unhandled rejection', async () => {
    // Mutation: drop `bell.promise.catch(() => {})` in arm() -> an unhandledRejection is recorded.
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    cleanups.push(() => process.removeListener('unhandledRejection', onUnhandled))
    const client = scriptedClient({ subscribe: 'hang' })
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: MAX_WAIT_EVENTS_MS })
    await settle()
    client.teardown(Object.assign(new Error('connection closed (code=4401)'), { code: 'NOT_CONNECTED' }))
    await assert.rejects(waiting, { code: 'NOT_CONNECTED' })
    await settle()
    assert.deepEqual(unhandled, [], 'the bell rejection was handled')
    assert.equal(client.log.some((m) => m.type === 'principal_unsubscribe'), false, 'nothing is sent on a closed connection')
  })

  it('a teardown while blocked rejects the wait promptly instead of hanging', async () => {
    const client = scriptedClient()
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: MAX_WAIT_EVENTS_MS })
    await settle()
    const started = Date.now()
    client.teardown(Object.assign(new Error('connection closed (code=4401)'), { code: 'NOT_CONNECTED' }))
    await assert.rejects(waiting, { code: 'NOT_CONNECTED' })
    assert.ok(Date.now() - started < 1000, 'rejected at once, not at the 60 s timeout')
  })

  it('an abort during the cleanup fence closes the connection before the wait exits', async () => {
    const client = scriptedClient()
    const controller = new AbortController()
    let cleaning
    const cleanupStarted = new Promise(resolve => { cleaning = resolve })
    let release
    const cleanupFence = new Promise(resolve => { release = resolve })
    let closes = 0
    client.unsubscribePrincipal = async () => { cleaning(); await cleanupFence }
    client.close = async () => { closes++; client.teardown(new Error('closed')); release() }
    const waiting = new PrincipalObserver(client).waitEvents({ sessionIds: ['a'], timeoutMs: 50 }, { signal: controller.signal })
    try {
      await cleanupStarted
      controller.abort()
      assert.equal(closes, 1, 'closing starts synchronously when the budget or caller aborts')
      await waiting
      assert.equal(client.state, 'closed')
      assert.equal(client.listenerCount(), 0)
    } finally { release(); await waiting }
  })

  it('every request in a wait gets only what is left of the aggregate ceiling', async () => {
    // Mutation: stop passing budget() to a request -> its timeoutMs is undefined (the 15 s default).
    const clock = { t: 1_000_000 }
    const client = scriptedClient({ pages: { a: [{}, { events: [ev(1)] }] } })
    const observer = new PrincipalObserver(client, { now: () => clock.t })
    const waiting = observer.waitEvents({ sessionIds: ['a'], timeoutMs: 2_000 })
    await settle()
    clock.t += 1_500
    client.push({ type: 'principal_event', sessionId: 'a', journalSeq: 1 })
    await waiting
    const timeouts = client.log.filter((m) => m.type !== 'principal_unsubscribe').map((m) => m.timeoutMs)
    assert.ok(timeouts.every((t) => Number.isInteger(t) && t > 0 && t <= 2_000 + WAIT_READ_GRACE_MS), JSON.stringify(timeouts))
    assert.equal(timeouts.at(-1), 2_000 + WAIT_READ_GRACE_MS - 1_500, 'the read after the ring is bounded by the remaining ceiling')
  })

  it('counts time already spent connecting against the aggregate read budget', async () => {
    const client = scriptedClient({ pages: { a: [{ events: [ev(1)] }] } })
    const observer = new PrincipalObserver(client, { now: () => 70_000 })
    await assert.rejects(observer.waitEvents({ sessionIds: ['a'], timeoutMs: 60_000 }, { startedAt: 0 }), { code: 'TIMEOUT' })
    assert.equal(client.log.length, 0)
  })

  it('allows one wait at a time and validates its arguments', async () => {
    const client = scriptedClient()
    const observer = new PrincipalObserver(client)
    const first = observer.waitEvents({ sessionIds: ['a'], timeoutMs: 100 })
    await assert.rejects(observer.waitEvents({ sessionIds: ['a'], timeoutMs: 10 }), { code: 'WAIT_IN_PROGRESS' })
    await first
    await assert.rejects(observer.waitEvents({ timeoutMs: MAX_WAIT_EVENTS_MS + 1 }), { code: 'INVALID_ARGUMENTS' })
    await assert.rejects(observer.waitEvents({ sessionIds: ['a'], cursors: [encodeCursor({ sessionId: 'b', journalId: 'j', seq: 1 })] }), { code: 'INVALID_ARGUMENTS' })
    await assert.rejects(observer.waitEvents({ sessionIds: ['a'], cursors: [encodeCursor({ sessionId: 'a', journalId: 'j', seq: 1 }), encodeCursor({ sessionId: 'a', journalId: 'j', seq: 2 })] }), { code: 'INVALID_ARGUMENTS' })
    await assert.rejects(observer.waitEvents({ sessionIds: ['a', 'a'] }), { code: 'INVALID_ARGUMENTS' })
    // Positive control: after the first wait settles, a new one runs.
    const again = await observer.waitEvents({ sessionIds: ['a'], timeoutMs: 0 })
    assert.equal(again.timedOut, true)
  })

  it('omitting sessionIds watches the granted roster', async () => {
    const client = scriptedClient({ pages: { b: [{ events: [ev(1)] }] } })
    const r = await new PrincipalObserver(client).waitEvents({ timeoutMs: 0 })
    assert.deepEqual(r.sessionIds, ['a', 'b'])
    assert.deepEqual(r.events.map((e) => e.sessionId), ['b'])
  })
})
