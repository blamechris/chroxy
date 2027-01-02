/**
 * `chroxy agent grant|list|revoke` (src/cli/agent-cmd.js): future grant tiers refuse;
 * list and revoke ask the running daemon over the strict-primary `principal_admin_*`
 * types, here against a real WsServer through the real agent-control client.
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Command } from 'commander'
import WebSocket from 'ws'
import { WsServer as _WsServer, WS_CLOSE_CREDENTIAL_INVALID } from '../src/ws-server.js'
import { runAgentGrant, runAgentList, runAgentRevoke, runAgentDisable, runAgentEnable, registerAgentCommand } from '../src/cli/agent-cmd.js'
import { createMockSessionManager, waitFor } from './test-helpers.js'
import { setLogListener, closeFileLogging } from '../src/logger.js'
import { tempPrincipalDir, testPrincipalStore, insertPrincipal } from './helpers/principal-store-fixture.js'
import { PrincipalStore } from '../src/principal-store.js'
import { PrincipalKillSwitch } from '../src/principal-kill-switch.js'
import { join } from 'node:path'

class WsServer extends _WsServer {
  constructor(opts = {}) { super({ noEncrypt: true, ...opts }) }
  start(...args) { super.start(...args); setLogListener(null) }
}

const capture = () => {
  const out = []
  const err = []
  return { out, err, deps: { out: (s) => out.push(s), err: (s) => err.push(s) } }
}

describe('chroxy agent grant keeps future tiers disabled', () => {
  it('refuses every unsupported tier before connecting to a daemon', async () => {
    for (const scope of ['steer', 'drive', 'answer', 'work', 'message', 'decline', 'unknown', undefined]) {
      const c = capture()
      let connected = 0
      const r = await runAgentGrant({ label: 'x', scope, session: 's' }, { ...c.deps, platform: 'linux', connect: async () => { connected++; return { ok: false } } })
      assert.equal(r.ok, false, String(scope))
      assert.equal(r.refused, true)
      assert.equal(r.reason, 'scope_not_enabled')
      assert.deepEqual(c.err, ['Only Watch (--scope observe) can be granted. Work, Message and Decline are unavailable.'])
      assert.equal(connected, 0)
    }
  })

  it('through the real command: exit code 1, the refusal on stderr, nothing on stdout', async () => {
    const program = new Command()
    program.exitOverride()
    registerAgentCommand(program)
    const writes = []
    const origErr = process.stderr.write.bind(process.stderr)
    const origOut = process.stdout.write.bind(process.stdout)
    const outs = []
    process.stderr.write = (s) => { writes.push(String(s)); return true }
    process.stdout.write = (s) => { outs.push(String(s)); return true }
    const before = process.exitCode
    try {
      await program.parseAsync(['node', 'chroxy', 'agent', 'grant', '--label', 'x', '--scope', 'drive', '--session', 's1', '--days', '1'])
      assert.equal(process.exitCode, 1)
    } finally {
      process.stderr.write = origErr
      process.stdout.write = origOut
      process.exitCode = before
    }
    assert.deepEqual(writes, [process.platform === 'win32'
      ? 'Creating agent sign-ins is not supported on Windows.\n'
      : 'Only Watch (--scope observe) can be granted. Work, Message and Decline are unavailable.\n'])
    assert.deepEqual(outs, [])
  })
})

describe('AgentControlClient.request settles with the common pending-operation cleanup', () => {
  let server
  const cleanups = []
  afterEach(() => { if (server) { server.close(); server = null } while (cleanups.length) cleanups.pop()() })

  async function connected() {
    const fixture = tempPrincipalDir({ audit: true })
    cleanups.push(fixture.cleanup)
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/p' }])
    server = new WsServer({ port: 0, apiToken: 'primary-tok', sessionManager: manager, authRequired: true, principalStore: testPrincipalStore(fixture.path) })
    server.start('127.0.0.1')
    await new Promise((resolve) => server.httpServer.once('listening', resolve))
    const { AgentControlClient } = await import('../src/agent-control/client.js')
    const client = new AgentControlClient({ url: `ws://127.0.0.1:${server.httpServer.address().port}`, token: 'primary-tok', silent: true })
    await client.connect()
    return client
  }

  // DISPOSITION (#9501): BACKSTOP. The request has a 30 s timeout, so a close() that failed to settle it
  // would reject with a timeout error, not /client closed/ (asserted), and leave the listener and
  // pending entry (asserted). The old `< 2000` ms bound only added host speed.
  it('close() right after request() rejects it and leaves no listener or pending entry', { timeout: 120_000 }, async () => {
    const client = await connected()
    const before = client.listenerCount('message')
    const pending = client.request('principal_admin_list', {}, { replyType: 'never_sent', timeoutMs: 30_000 })
    assert.equal(client.listenerCount('message'), before + 1)
    assert.equal(client._pendingRequests.size, 1)
    await client.close()
    await assert.rejects(pending, /client closed/)
    assert.equal(client.listenerCount('message'), before)
    assert.equal(client._pendingRequests.size, 0)
  })

  it('the server closing the socket settles it too (socket close, connection failure)', async () => {
    const client = await connected()
    const before = client.listenerCount('message')
    const pending = client.request('principal_admin_list', {}, { replyType: 'never_sent', timeoutMs: 30_000 })
    for (const ws of server.wss.clients) ws.terminate()
    await assert.rejects(pending)
    assert.equal(client.listenerCount('message'), before)
    assert.equal(client._pendingRequests.size, 0)
    await client.close()
  })

  it('positive control and no retry: a normal reply resolves once, one frame is sent per request', async () => {
    const client = await connected()
    const sent = []
    const orig = client._send.bind(client)
    client._send = (p) => { sent.push(p.type); return orig(p) }
    const r = await client.request('principal_admin_list', {}, { replyType: 'principal_admin_result' })
    assert.equal(r.ok, true)
    assert.deepEqual(sent, ['principal_admin_list'])
    assert.equal(client._pendingRequests.size, 0)
    await client.close()
  })
})

describe('list and revoke against a real daemon', () => {
  let server
  const cleanups = []
  const sockets = []
  afterEach(() => {
    for (const ws of sockets.splice(0)) { try { ws.terminate() } catch { /* closed */ } }
    if (server) { server.close(); server = null }
    while (cleanups.length) cleanups.pop()()
  })

  async function boot({ withPrincipal = true } = {}) {
    const fixture = tempPrincipalDir({ audit: true })
    cleanups.push(fixture.cleanup)
    const store = testPrincipalStore(fixture.path)
    const made = withPrincipal ? insertPrincipal(store, { label: 'watcher' }) : null
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/p' }])
    server = new WsServer({ port: 0, apiToken: 'primary-tok', sessionManager: manager, authRequired: true, principalStore: store })
    server.start('127.0.0.1')
    await new Promise((resolve) => server.httpServer.once('listening', resolve))
    const port = server.httpServer.address().port
    const resolveLocalConnection = () => ({ ok: true, url: `ws://127.0.0.1:${port}`, token: 'primary-tok', port })
    return { port, store, made, deps: { resolveLocalConnection } }
  }

  it('list on a fresh install reports an empty store', async () => {
    const { deps } = await boot({ withPrincipal: false })
    const c = capture()
    const r = await runAgentList({}, { ...deps, ...c.deps })
    assert.equal(r.ok, true)
    assert.deepEqual(c.out, ['No agent principals.'])
  })

  it('list shows each grant, never a token or hash; --json is machine readable', async () => {
    const { deps, made } = await boot()
    const c = capture()
    const r = await runAgentList({}, { ...deps, ...c.deps })
    assert.equal(r.ok, true)
    const text = c.out.join('\n')
    assert.ok(/1 agent principal/.test(text) && /watcher/.test(text) && /state=live/.test(text))
    assert.equal(text.includes(made.token), false)
    const j = capture()
    await runAgentList({ json: true }, { ...deps, ...j.deps })
    const parsed = JSON.parse(j.out.join('\n'))
    assert.equal(parsed[0].label, 'watcher')
    assert.equal(JSON.stringify(parsed).includes('tokenHash'), false)
  })

  it('revoke by label closes the principal connection with 4401 and says so', async () => {
    const { deps, port, made, store } = await boot()
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    sockets.push(ws)
    const frames = []
    let code = null
    ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
    ws.on('close', (c) => { code = c })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    ws.send(JSON.stringify({ type: 'auth', token: made.token }))
    await waitFor(() => frames.find((m) => m.type === 'auth_ok'), { label: 'principal auth_ok' })
    server._authFailures.clear()
    const c = capture()
    const r = await runAgentRevoke('watcher', {}, { ...deps, ...c.deps })
    assert.equal(r.ok, true)
    assert.ok(/Revoked pr-1/.test(c.out.join('\n')))
    await waitFor(() => code !== null, { label: 'principal socket closed' })
    assert.equal(code, WS_CLOSE_CREDENTIAL_INVALID)
    assert.equal(store.state('pr-1'), 'revoked')
    assert.deepEqual(frames.filter((m) => m.type === 'credential_invalidated').map((m) => m.reason), ['revoked'])
  })

  it('revoke by principal id works; an unknown name fails with the daemon\'s refusal', async () => {
    const { deps } = await boot()
    const bad = capture()
    const rb = await runAgentRevoke('nobody', {}, { ...deps, ...bad.deps })
    assert.equal(rb.ok, false)
    assert.ok(/No such live principal/.test(bad.err.join('\n')))
    const good = capture()
    const rg = await runAgentRevoke('pr-1', {}, { ...deps, ...good.deps })
    assert.equal(rg.ok, true)
  })

  it('a revoke that is not durable is a failure (exit non-zero) that says to revoke again', async () => {
    const { deps, store } = await boot()
    store._writeDurable = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }
    const c = capture()
    const r = await runAgentRevoke('pr-1', {}, { ...deps, ...c.deps })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'not_durable')
    assert.ok(/NOT durable/.test(c.err.join('\n')))
    assert.equal(store.state('pr-1'), 'revoked', 'the revoke holds in memory')
  })

  it('an untrusted store makes list fail with the doctor-readable reason', async () => {
    const { deps, store } = await boot()
    store._health = { ok: false, status: 'invalid', code: 'EMODE', reason: 'the principal store is not mode 0600' }
    store.refresh = () => store.health()
    store._entries = new Map()
    const c = capture()
    const r = await runAgentList({}, { ...deps, ...c.deps })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'store_invalid')
    assert.ok(/not mode 0600/.test(c.err.join('\n')))
  })

  it('with no daemon running, list and revoke say so and fail', async () => {
    const c = capture()
    const deps = { resolveLocalConnection: () => ({ ok: false, reason: 'not_running' }) }
    const origErr = process.stderr.write.bind(process.stderr)
    const lines = []
    process.stderr.write = (s) => { lines.push(String(s)); return true }
    try {
      assert.equal((await runAgentList({}, { ...deps, ...c.deps })).ok, false)
      assert.equal((await runAgentRevoke('x', {}, { ...deps, ...c.deps })).ok, false)
    } finally { process.stderr.write = origErr }
    assert.equal(lines.filter((l) => /not running/.test(l)).length, 2)
  })

  it('revoke with no name is refused before any request', async () => {
    const c = capture()
    const r = await runAgentRevoke('', {}, { ...c.deps, connect: async () => { throw new Error('must not connect') } })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'bad_args')
  })
})

describe('chroxy agent disable | enable (kill switch)', () => {
  const fake = (reply) => {
    const asked = []
    return { asked, deps: { connect: async () => ({ ok: true, request: async (type, fields) => { asked.push([type, fields]); return reply }, close: async () => {} }) } }
  }

  it('requires exactly one of --all / --label, and never contacts the daemon otherwise', async () => {
    for (const run of [runAgentDisable, runAgentEnable]) {
      for (const opts of [{}, { all: true, label: 'x' }, { label: '' }]) {
        const c = capture()
        const f = fake({ ok: true, durable: true })
        const r = await run(opts, { ...c.deps, ...f.deps })
        assert.equal(r.ok, false)
        assert.equal(r.reason, 'bad_args')
        assert.deepEqual(f.asked, [])
      }
    }
  })

  it('disable sends the selector, prints the durable outcome and succeeds', async () => {
    const c = capture()
    const f = fake({ ok: true, durable: true, disabled: { all: true, labels: [] } })
    assert.equal((await runAgentDisable({ all: true }, { ...c.deps, ...f.deps })).ok, true)
    assert.deepEqual(f.asked, [['principal_admin_disable', { all: true }]])
    assert.ok(/Disabled every agent principal \(durable\)/.test(c.out.join('\n')))
    const l = fake({ ok: true, durable: true })
    await runAgentDisable({ label: 'sup' }, { ...capture().deps, ...l.deps })
    assert.deepEqual(l.asked, [['principal_admin_disable', { label: 'sup' }]])
  })

  it('a not-durable disable is a failure whose message says so', async () => {
    const c = capture()
    const r = await runAgentDisable({ all: true }, { ...c.deps, ...fake({ ok: true, durable: false, message: 'Disabled in this process but NOT durable' }).deps })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'not_durable')
    assert.ok(/NOT durable/.test(c.err.join('\n')))
    assert.deepEqual(c.out, [])
  })

  it('enable prints the durable outcome; a refusal (audit unavailable) is a failure with the daemon\'s words', async () => {
    const c = capture()
    assert.equal((await runAgentEnable({ label: 'sup' }, { ...c.deps, ...fake({ ok: true, durable: true }).deps })).ok, true)
    assert.ok(/Enabled agent principals labelled sup \(durable\)/.test(c.out.join('\n')))
    const e = capture()
    const r = await runAgentEnable({ all: true }, { ...e.deps, ...fake({ ok: false, code: 'AUDIT_UNAVAILABLE', message: 'needs a writable audit log' }).deps })
    assert.equal(r.ok, false)
    assert.ok(/needs a writable audit log/.test(e.err.join('\n')))
  })

  it('the commands are registered with --all and --label and a help text', () => {
    const program = new Command()
    registerAgentCommand(program)
    const agent = program.commands.find((x) => x.name() === 'agent')
    for (const name of ['disable', 'enable']) {
      const cmd = agent.commands.find((x) => x.name() === name)
      assert.ok(cmd, name)
      assert.deepEqual(cmd.options.map((o) => o.long).sort(), ['--all', '--label'])
      assert.ok(cmd.description().length > 10)
    }
  })

  describe('against a real daemon', () => {
    let server
    const cleanups = []
    afterEach(() => { if (server) { server.close(); server = null } while (cleanups.length) cleanups.pop()() })

    it('disable closes the principal with 4401 and the switch file is written; enable is refused without a file-backed audit log', async () => {
      const fixture = tempPrincipalDir({ audit: true })
      cleanups.push(fixture.cleanup)
      const killSwitch = new PrincipalKillSwitch({ path: join(fixture.dir, 'principals-disabled.json') })
      const store = new PrincipalStore({ path: fixture.path, allowTestInsert: true, brakes: { killSwitch, auditAvailable: () => true } })
      store.refresh()
      const made = insertPrincipal(store, { label: 'watcher' })
      const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'One', cwd: '/tmp/p' }])
      server = new WsServer({ port: 0, apiToken: 'primary-tok', sessionManager: manager, authRequired: true, principalStore: store })
      server.start('127.0.0.1')
      await new Promise((resolve) => server.httpServer.once('listening', resolve))
      const port = server.httpServer.address().port
      const deps = { resolveLocalConnection: () => ({ ok: true, url: `ws://127.0.0.1:${port}`, token: 'primary-tok', port }) }
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const frames = []
      let code = null
      ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
      ws.on('close', (c) => { code = c })
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
      ws.send(JSON.stringify({ type: 'auth', token: made.token }))
      await waitFor(() => frames.find((m) => m.type === 'auth_ok'), { label: 'principal auth_ok' })
      server._authFailures.clear()
      const c = capture()
      const r = await runAgentDisable({ label: 'watcher' }, { ...deps, ...c.deps })
      assert.equal(r.ok, true)
      await waitFor(() => code !== null, { label: 'closed' })
      assert.equal(code, WS_CLOSE_CREDENTIAL_INVALID)
      assert.equal(store.state('pr-1'), 'disabled')
      assert.equal(new PrincipalKillSwitch({ path: killSwitch.path }).isDisabled('watcher'), true)
      server._authFailures.clear()
      closeFileLogging()
      const e = capture()
      const re = await runAgentEnable({ label: 'watcher' }, { ...deps, ...e.deps })
      assert.equal(re.ok, false, 'no audit log is configured in this process, so enable refuses')
      assert.ok(/audit log/.test(e.err.join('\n')))
      assert.equal(store.state('pr-1'), 'disabled')
    })
  })
})
