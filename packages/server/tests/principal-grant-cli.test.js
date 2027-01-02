import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { WebSocketServer } from 'ws'
import * as commands from '../src/cli/agent-cmd.js'
import { resolvePrincipalCheckConnection } from '../src/cli/principal-check-connection.js'

const dirs = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'principal-grant-cli-'))
  dirs.push(dir)
  const folder = join(dir, 'project')
  const config = join(dir, 'config')
  mkdirSync(folder)
  mkdirSync(config)
  mkdirSync(join(dir, 'home'))
  const output = []
  const errors = []
  const requests = []
  const deps = {
    platform: 'linux',
    out: s => output.push(s), err: s => errors.push(s),
    configDir: config, homeDir: join(dir, 'home'),
    stdin: { isTTY: true }, stdout: { isTTY: true },
    confirmLabel: async () => 'codex',
    connect: async () => ({ ok: true, request: async (type, fields) => {
      requests.push({ type, ...fields })
      return { ok: true, tokenFile: join(config, 'agents', 'codex.token'), expiresAt: 1800000000000, cwdRoots: fields.cwdRoots }
    }, close() {} }),
  }
  return { dir, folder, config, output, errors, requests, deps }
}

describe('Watch grant CLI', () => {
  it('shows canonical folders, sessions, expiry and limits before exact label confirmation', async () => {
    const f = fixture()
    const alias = join(f.dir, 'alias')
    symlinkSync(f.folder, alias)
    f.deps.confirmLabel = async () => {
      assert.ok(f.output.some(s => s.includes(realpathSync.native(f.folder))))
      assert.ok(f.output.some(s => s.includes('replies and tool results')))
      assert.ok(f.output.some(s => s.includes('program running as this user')))
      assert.ok(f.output.some(s => s.includes('s1')))
      return 'codex'
    }
    const result = await commands.runAgentGrant({ label: 'codex', scope: 'observe', cwd: [alias], session: ['s1', 's2'] }, f.deps)
    assert.equal(result.ok, true)
    assert.deepEqual(f.requests, [{ type: 'principal_admin_grant', label: 'codex', scope: 'observe', cwdRoots: [realpathSync.native(f.folder)], sessionIds: ['s1', 's2'], ttlMs: 86400000 }])
    assert.ok(f.output.some(s => s.includes('chroxy agent check --token-file')))
    assert.ok(f.output.some(s => s.includes('codex.token')))
  })

  for (const scope of ['steer', 'drive', 'answer', 'work', 'message', 'decline']) it(`refuses ${scope} independently before connecting`, async () => {
    const f = fixture()
    const result = await commands.runAgentGrant({ label: 'codex', scope, session: ['s1'] }, f.deps)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'scope_not_enabled')
    assert.equal(f.requests.length, 0)
  })

  for (const days of ['0', '8', '1.5', 'junk']) it(`refuses invalid days ${days}`, async () => {
    const f = fixture()
    assert.equal((await commands.runAgentGrant({ label: 'codex', scope: 'observe', days, session: ['s1'] }, f.deps)).ok, false)
    assert.equal(f.requests.length, 0)
  })

  for (const mode of ['no_terminal', 'mismatch', 'windows', 'yes', 'no_bounds', 'bad_label', 'missing_folder']) it(`refuses ${mode} without connecting`, async () => {
    const f = fixture()
    const options = { label: 'codex', scope: 'observe', session: ['s1'] }
    if (mode === 'no_terminal') f.deps.stdin.isTTY = false
    if (mode === 'mismatch') f.deps.confirmLabel = async () => 'other'
    if (mode === 'windows') f.deps.platform = 'win32'
    if (mode === 'yes') options.yes = true
    if (mode === 'no_bounds') delete options.session
    if (mode === 'bad_label') options.label = 'Bad!'
    if (mode === 'missing_folder') options.cwd = [join(f.dir, 'absent')]
    const result = await commands.runAgentGrant(options, f.deps)
    assert.equal(result.ok, false)
    if (mode === 'bad_label') assert.equal(result.reason, 'bad_label')
    assert.equal(f.requests.length, 0)
  })

  it('commander collects repeated folders/sessions, exposes days and check, has no yes switch', () => {
    const p = new Command()
    commands.registerAgentCommand(p)
    const grant = p.commands[0].commands.find(c => c.name() === 'grant')
    grant.parseOptions(['--cwd', '/one', '--cwd', '/two', '--session', 'a', '--session', 'b', '--days', '2'])
    assert.deepEqual(grant.opts().cwd, ['/one', '/two'])
    assert.deepEqual(grant.opts().session, ['a', 'b'])
    assert.equal(grant.opts().days, '2')
    assert.equal(grant.options.some(o => o.long === '--yes'), false)
    assert.ok(p.commands[0].commands.some(c => c.name() === 'check'))
  })

  it('supports a seven-day session-only grant', async () => {
    const f = fixture()
    assert.equal((await commands.runAgentGrant({ label: 'codex', scope: 'observe', session: ['s1'], days: '7' }, f.deps)).ok, true)
    assert.equal(f.requests[0].ttlMs, 7 * 86400000)
    assert.deepEqual(f.requests[0].cwdRoots, [])
  })
})

describe('principal check address metadata resolver', () => {
  for (const port of ['0', '65536', 'bad', '2.5']) it(`refuses invalid port ${port}`, () => {
    assert.equal(resolvePrincipalCheckConnection({ port }).ok, false)
  })

  it('returns only a local URL, never a credential, and preserves discovery metadata', () => {
    const f = fixture()
    const path = join(f.config, 'connection.json')
    const original = JSON.stringify({ pid: process.pid, port: 54325, apiToken: 'do-not-select-this' })
    writeFileSync(path, original)
    assert.deepEqual(resolvePrincipalCheckConnection({}, { connectionInfoPath: path }), { ok: true, url: 'ws://127.0.0.1:54325' })
  })

  it('uses a recorded loopback URL only and never guesses the default port', () => {
    const f = fixture()
    const path = join(f.config, 'connection.json')
    writeFileSync(path, JSON.stringify({ pid: process.pid, wsUrl: 'ws://localhost:54326', apiToken: 'unused' }))
    assert.deepEqual(resolvePrincipalCheckConnection({}, { connectionInfoPath: path }), { ok: true, url: 'ws://127.0.0.1:54326' })
    writeFileSync(path, JSON.stringify({ pid: process.pid, wsUrl: 'wss://remote.example:54443', apiToken: 'unused' }))
    assert.equal(resolvePrincipalCheckConnection({}, { connectionInfoPath: path }).reason, 'missing_port')
  })

  for (const liveness of ['dead', 'unverified']) it(`refuses ${liveness} discovery state`, () => {
    const f = fixture()
    const path = join(f.config, 'connection.json')
    writeFileSync(path, JSON.stringify({ pid: 123, port: 54327, apiToken: 'unused' }))
    assert.deepEqual(resolvePrincipalCheckConnection({}, { connectionInfoPath: path, probePidLiveness: () => liveness }), { ok: false, reason: liveness === 'dead' ? 'not_running' : 'liveness_unverified' })
  })

  for (const content of [null, 'not-json', '[]', '"scalar"', ' '.repeat(65537)]) it('refuses missing, malformed or oversized discovery metadata', () => {
    const f = fixture()
    const path = join(f.config, 'connection.json')
    if (content !== null) writeFileSync(path, content)
    assert.equal(resolvePrincipalCheckConnection({}, { connectionInfoPath: path }).ok, false)
  })

  it('bounds even valid discovery JSON before parsing', () => {
    const f = fixture()
    const path = join(f.config, 'connection.json')
    writeFileSync(path, JSON.stringify({ pid: process.pid, port: 54328, padding: 'x'.repeat(65536) }))
    assert.equal(resolvePrincipalCheckConnection({}, { connectionInfoPath: path }).ok, false)
  })
})

describe('principal token check CLI', () => {
  function checkFixture() {
    const f = fixture()
    const token = `chroxy_principal_${'A'.repeat(43)}`
    const tokenFile = join(f.config, 'watch.token')
    writeFileSync(tokenFile, token + '\n', { mode: 0o600 })
    const principal = { label: 'codex', principalId: 'p1', scope: 'observe', tier: 'observe', constraints: { cwdRoots: [f.folder], sessionIds: ['s1'] }, expiresAt: 1800000000000 }
    const connected = []
    class Client {
      constructor(opts) { connected.push(opts) }
      async connect() {}
      async request(type, fields, opts) { assert.equal(type, 'principal_sessions_snapshot'); assert.equal(opts.acceptError, true); return { principal, sessions: [{ sessionId: 's1', name: 'Project' }] } }
      close() {}
    }
    return { ...f, token, tokenFile, principal, connected, deps: { ...f.deps, AgentControlClient: Client, connectionInfoPath: join(f.config, 'connection.json') } }
  }

  it('uses only supplied principal token and port metadata, including JSON output', async () => {
    const f = checkFixture()
    writeFileSync(f.deps.connectionInfoPath, JSON.stringify({ pid: process.pid, port: 54321, apiToken: 'host-token-never-used' }))
    const result = await commands.runAgentCheck({ tokenFile: f.tokenFile, json: true }, f.deps)
    assert.equal(result.ok, true)
    assert.equal(f.connected[0].token, f.token)
    assert.equal(f.connected[0].url, 'ws://127.0.0.1:54321')
    assert.deepEqual(JSON.parse(f.output[0]), { principal: { ...f.principal, expiresAt: new Date(f.principal.expiresAt).toISOString() }, sessions: [{ sessionId: 's1', name: 'Project' }], truncated: false })
    assert.equal(JSON.stringify([...f.output, ...f.errors, result]).includes(f.token), false)
    assert.equal(JSON.stringify([...f.output, ...f.errors, result]).includes('host-token-never-used'), false)
  })

  it('explicit port bypasses connection metadata, and reports readable scope and visible sessions', async () => {
    const f = checkFixture()
    f.deps.connectionInfoPath = '/definitely/missing/connection.json'
    assert.equal((await commands.runAgentCheck({ tokenFile: f.tokenFile, port: '54322' }, f.deps)).ok, true)
    assert.equal(f.connected[0].url, 'ws://127.0.0.1:54322')
    assert.ok(f.output.some(s => s.includes('Watch')))
    assert.ok(f.output.some(s => s.includes(f.folder)))
    assert.ok(f.output.some(s => s.includes('s1')))
  })

  for (const kind of ['missing', 'mode', 'malformed', 'link']) it(`refuses ${kind} token files before connecting`, { skip: kind === 'mode' && process.platform === 'win32' && 'Windows has no file modes' }, async () => {
    const f = checkFixture()
    let path = f.tokenFile
    if (kind === 'missing') path = join(f.dir, 'missing')
    if (kind === 'mode') { const { chmodSync } = await import('node:fs'); chmodSync(path, 0o644) }
    if (kind === 'malformed') writeFileSync(path, 'not-a-principal')
    if (kind === 'link') { path = join(f.dir, 'link'); symlinkSync(f.tokenFile, path) }
    assert.equal((await commands.runAgentCheck({ tokenFile: path, port: '54323' }, f.deps)).ok, false)
    assert.equal(f.connected.length, 0)
    if (kind === 'missing') assert.ok(f.errors.some(s => s.includes('missing')))
    if (kind === 'mode') assert.ok(f.errors.some(s => s.includes('too open')))
  })

  for (const code of ['AUTH_DISABLED', 'agents_off', 'expired', 'audit_unavailable', 'too_many_connections', 'scope_denied']) it(`reports ${code} without falling back to host authority`, async () => {
    const f = checkFixture()
    const Base = f.deps.AgentControlClient
    f.deps.AgentControlClient = class extends Base { async request() { return { type: 'error', code } } }
    const result = await commands.runAgentCheck({ tokenFile: f.tokenFile, port: '54324' }, f.deps)
    assert.equal(result.ok, false)
    assert.equal(f.connected.length, 1)
    assert.equal(f.connected[0].token, f.token)
    assert.equal(JSON.stringify([...f.output, ...f.errors, result]).includes(f.token), false)
    if (code === 'AUTH_DISABLED') assert.ok(f.errors.some(s => s.includes('limits do not apply')))
  })

  for (const kind of ['missing_principal', 'other_scope', 'missing_sessions']) it(`refuses ${kind} snapshot rather than assuming limits`, async () => {
    const f = checkFixture()
    const Base = f.deps.AgentControlClient
    f.deps.AgentControlClient = class extends Base { async request() {
      const reply = { principal: { ...f.principal }, sessions: [] }
      if (kind === 'missing_principal') delete reply.principal
      if (kind === 'other_scope') reply.principal.scope = 'drive'
      if (kind === 'missing_sessions') delete reply.sessions
      return reply
    } }
    const result = await commands.runAgentCheck({ tokenFile: f.tokenFile, port: '54329' }, f.deps)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'invalid_reply')
  })

  it('redacts a server echo from projected metadata, JSON output and returned results', async () => {
    const f = checkFixture()
    const Base = f.deps.AgentControlClient
    f.deps.AgentControlClient = class extends Base { async request() {
      return { principal: { ...f.principal, label: f.token, extraToken: f.token }, sessions: [{ sessionId: 's1', name: f.token }] }
    } }
    const result = await commands.runAgentCheck({ tokenFile: f.tokenFile, port: '54330', json: true }, f.deps)
    assert.equal(result.ok, true)
    assert.equal(JSON.stringify([...f.output, ...f.errors, result]).includes(f.token), false)
    assert.equal(result.principal.extraToken, undefined)
  })

  for (const refusal of [false, true]) it(`uses real client transport with principal token only, refusal=${refusal}`, async () => {
    const f = checkFixture()
    delete f.deps.AgentControlClient
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise(resolve => server.once('listening', resolve))
    const frames = []
    server.on('connection', ws => ws.on('message', raw => {
      const msg = JSON.parse(raw)
      frames.push(msg)
      if (msg.type === 'auth') ws.send(JSON.stringify(refusal ? { type: 'auth_fail', reason: 'connection_limit' } : { type: 'auth_ok', encryption: 'disabled' }))
      if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }))
      if (msg.type === 'principal_sessions_snapshot') ws.send(JSON.stringify({ type: 'principal_sessions_snapshot_result', requestId: msg.requestId, principal: f.principal, sessions: [] }))
    }))
    try {
      const result = await commands.runAgentCheck({ tokenFile: f.tokenFile, port: String(server.address().port), json: true }, f.deps)
      assert.equal(result.ok, !refusal)
      assert.equal(frames.filter(m => m.type === 'auth').length, 1)
      assert.equal(frames.find(m => m.type === 'auth').token, f.token)
      assert.equal(JSON.stringify([...f.output, ...f.errors, result]).includes(f.token), false)
      if (refusal) assert.ok(f.errors.some(s => s.includes('too many open connections')))
    } finally {
      for (const ws of server.clients) ws.terminate()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('Watch command confirmations and bounds', () => {
  for (const field of ['cwd', 'session']) it(`checks the 64 ${field} limit before confirmation`, async () => {
    const f = fixture()
    let confirmations = 0
    f.deps.confirmLabel = async () => { confirmations++; return 'codex' }
    const result = await commands.runAgentGrant({ label: 'codex', scope: 'observe', [field]: Array(65).fill(field === 'cwd' ? f.folder : 's1') }, f.deps)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'bad_args')
    assert.equal(confirmations, 0)
    assert.equal(f.requests.length, 0)
  })
  for (const sent of [false, true]) it(`reports an unconfirmed outcome only after sending, sent=${sent}`, async () => {
    const f = fixture()
    f.deps.connect = async () => ({ ok: true, request: async (_type, _fields, onSent) => {
      if (sent) onSent()
      throw new Error('connection lost')
    }, close() {} })
    assert.equal((await commands.runAgentGrant({ label: 'codex', scope: 'observe', cwd: [f.folder] }, f.deps)).ok, false)
    assert.equal(f.errors.join(' ').includes('outcome is unconfirmed'), sent)
    assert.equal(f.errors.join(' ').includes('No grant request was sent'), !sent)
  })
  it('failed connection reports that no grant request was sent', async () => {
    const f = fixture()
    f.deps.connect = async () => ({ ok: false, reason: 'unavailable' })
    await commands.runAgentGrant({ label: 'codex', scope: 'observe', cwd: [f.folder] }, f.deps)
    assert.ok(f.errors.some(s => s.includes('No grant request was sent')))
    assert.equal(f.errors.some(s => s.includes('unconfirmed')), false)
  })
  it('success repeats the folders supplied by the server', async () => {
    const f = fixture()
    f.deps.connect = async () => ({ ok: true, request: async () => ({ ok: true, tokenFile: '/fixture/codex.token', expiresAt: 1800000000000, cwdRoots: ['/server/confirmed'] }), close() {} })
    assert.equal((await commands.runAgentGrant({ label: 'codex', scope: 'observe', cwd: [f.folder] }, f.deps)).ok, true)
    assert.ok(f.output.slice(f.output.indexOf('Granted folders:')).includes('  /server/confirmed'))
  })
  it('text dates use local time with a zone in grant and list; JSON uses ISO dates', async () => {
    const f = fixture()
    const stamp = 1800000000000
    const formatted = new Date(stamp).toLocaleString(undefined, { timeZoneName: 'short' })
    await commands.runAgentGrant({ label: 'codex', scope: 'observe', cwd: [f.folder] }, f.deps)
    assert.ok(f.output.includes(`Ends: ${formatted}`))
    f.output.length = 0
    f.deps.connect = async () => ({ ok: true, request: async () => ({ ok: true, principals: [{ label: 'codex', expiresAt: stamp }] }), close() {} })
    await commands.runAgentList({}, f.deps)
    assert.ok(f.output[1].includes(formatted))
    f.output.length = 0
    await commands.runAgentList({ json: true }, f.deps)
    assert.equal(JSON.parse(f.output[0])[0].expiresAt, new Date(stamp).toISOString())
  })
  it('revoke names token-file removal failure even when revocation is durable', async () => {
    const f = fixture()
    f.deps.connect = async () => ({ ok: true, request: async () => ({ ok: true, principalId: 'p', durable: true, tokenFileRemoved: false }), close() {} })
    assert.equal((await commands.runAgentRevoke('codex', {}, f.deps)).ok, true)
    assert.ok(f.errors.some(s => s.includes('token file could not be removed')))
  })
  it('check reports a truncated list in text and JSON, with local text dates', async () => {
    const f = fixture()
    const tokenFile = join(f.config, 'watch.token')
    writeFileSync(tokenFile, `chroxy_principal_${'A'.repeat(43)}\n`, { mode: 0o600 })
    f.deps.AgentControlClient = class {
      async connect() {}
      async request() { return { principal: { label: 'codex', scope: 'observe', expiresAt: 1800000000000 }, sessions: Array.from({ length: 100 }, (_, i) => ({ sessionId: `s${i}` })), truncated: true } }
      close() {}
    }
    await commands.runAgentCheck({ tokenFile, port: 54321 }, f.deps)
    assert.ok(f.output.includes('Visible sessions: 100 (more exist)'))
    assert.ok(f.output[0].includes(new Date(1800000000000).toLocaleString(undefined, { timeZoneName: 'short' })))
    f.output.length = 0
    await commands.runAgentCheck({ tokenFile, port: 54321, json: true }, f.deps)
    assert.equal(JSON.parse(f.output[0]).truncated, true)
    assert.equal(JSON.parse(f.output[0]).principal.expiresAt, new Date(1800000000000).toISOString())
  })
})
