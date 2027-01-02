/** Watch sign-ins over a real daemon router, isolated files and ephemeral ports only. */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'
import { WsServer as _WsServer, WS_CLOSE_CREDENTIAL_INVALID } from '../src/ws-server.js'
import { runAgentCheck } from '../src/cli/agent-cmd.js'
import { PrincipalStore } from '../src/principal-store.js'
import { PrincipalKillSwitch } from '../src/principal-kill-switch.js'
import { PrincipalJournal } from '../src/principal-journal.js'
import { PairingManager } from '../src/pairing.js'
import { PRINCIPAL_DENIED_MESSAGE_TYPES } from '../src/principal-policy.js'
import { registeredMessageTypes } from '../src/ws-message-handlers.js'
import { initFileLogging, closeFileLogging, getAuditLogPath, setLogListener, _setAppendFileSyncForTest } from '../src/logger.js'
import { createMockSessionManager, waitFor } from './test-helpers.js'

class WsServer extends _WsServer {
  constructor(opts) { super({ noEncrypt: true, ...opts }) }
  start(...args) { super.start(...args); setLogListener(null) }
}

const PRIMARY = 'isolated-grant-owner'
const DAY = 86_400_000

describe('Watch grant over a real socket', { skip: process.platform === 'win32' }, () => {
  let server, root, configDir, store, pairing, journal, port
  let clock
  let requestNumber = 0
  let restoreConsole = () => {}
  const sockets = []
  const output = []

  afterEach(() => {
    for (const c of sockets.splice(0)) c.ws.terminate()
    server?.close()
    server = null
    pairing?.destroy()
    pairing = null
    _setAppendFileSyncForTest(null)
    closeFileLogging()
    restoreConsole()
    if (root) rmSync(root, { recursive: true, force: true })
    root = null
    output.length = 0
  })

  async function boot({ authRequired = true, logging = true, restart = false } = {}) {
    if (!restart) {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-grant-wire-')))
      configDir = join(root, 'config')
      for (const p of [configDir, join(root, 'alpha'), join(root, 'beta')]) mkdirSync(p, { mode: 0o700 })
      clock = { t: Date.now(), now: () => clock.t }
      const saved = { log: console.log, warn: console.warn, error: console.error }
      for (const key of Object.keys(saved)) console[key] = (...args) => output.push(args.map(String).join(' '))
      restoreConsole = () => Object.assign(console, saved)
    }
    if (logging) initFileLogging({ logDir: join(configDir, 'logs') })
    const killSwitch = new PrincipalKillSwitch({ path: join(configDir, 'principals-disabled.json'), now: clock.now })
    store = new PrincipalStore({ path: join(configDir, 'principals.json'), now: clock.now, brakes: { killSwitch, auditAvailable: () => getAuditLogPath() !== null } })
    store.refresh()
    journal = new PrincipalJournal({ dir: join(configDir, 'journal'), timers: { setTimeout: () => null, clearTimeout: () => {} } })
    pairing = new PairingManager({ wsUrl: 'ws://127.0.0.1' })
    const { manager } = createMockSessionManager([
      { id: 'alpha-session', name: 'Alpha', cwd: join(root, 'alpha') },
      { id: 'beta-session', name: 'Beta', cwd: join(root, 'beta') },
    ])
    server = new WsServer({ port: 0, apiToken: PRIMARY, sessionManager: manager, authRequired, pairingManager: pairing, principalStore: store, principalJournal: journal, principalTimers: { setTimeout: () => 1, clearTimeout: () => {} }, config: { configDir } })
    server.start('127.0.0.1')
    await new Promise((resolve) => server.httpServer.once('listening', resolve))
    port = server.httpServer.address().port
    assert.ok(port > 0)
  }

  async function open(token = PRIMARY, headers) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers })
    const c = { ws, messages: [], closed: false, closeCode: null }
    sockets.push(c)
    ws.on('message', (data) => {
      const { seq: _seq, ...frame } = JSON.parse(data.toString())
      c.messages.push(frame)
    })
    ws.on('close', (code) => { c.closed = true; c.closeCode = code })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    c.send = (msg) => ws.send(JSON.stringify(msg))
    c.send({ type: 'auth', token })
    const auth = await waitFor(() => c.messages.find((m) => m.type === 'auth_ok' || m.type === 'auth_fail'), { label: 'authentication result' })
    c.auth = auth
    return c
  }

  async function ask(c, msg) {
    const requestId = `grant-wire-${++requestNumber}`
    c.send({ ...msg, requestId })
    return waitFor(() => c.messages.find((m) => m.requestId === requestId), { label: msg.type })
  }
  const owner = async () => { const c = await open(); assert.equal(c.auth.type, 'auth_ok'); return c }
  const grant = (c, label, over = {}) => {
    clock.t = Date.now()
    return ask(c, { type: 'principal_admin_grant', label, scope: 'observe', cwdRoots: [join(root, label === 'beta' ? 'beta' : 'alpha')], ttlMs: DAY, ...over })
  }
  async function made(c, label, over) {
    const result = await grant(c, label, over)
    assert.equal(result.ok, true, `isolated Watch grant must succeed (${result.code ?? 'no code'})`)
    assert.equal(result.token, undefined)
    assert.equal(realpathSync(result.tokenFile), realpathSync(join(configDir, 'agents', `${label}.token`)))
    const token = readFileSync(result.tokenFile, 'utf8').trim()
    assert.ok(/^chroxy_principal_[A-Za-z0-9_-]{43}$/.test(token), '32 random bytes in the reserved credential class')
    assert.equal(statSync(result.tokenFile).mode & 0o777, 0o600)
    assert.equal(statSync(join(configDir, 'agents')).mode & 0o777, 0o700)
    return { ...result, token }
  }
  const say = (sessionId, content) => server._broadcastToSession(sessionId, { type: 'message', messageType: 'response', content })
  const readPage = (c, sessionId) => ask(c, { type: 'principal_events_read', sessionId })
  const snapshot = (c) => ask(c, { type: 'principal_sessions_snapshot' })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

  function assertTokenPrivate(token) {
    const storedText = []
    const scan = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) scan(path)
        else if (entry.isFile() && !(dir === join(configDir, 'agents') && entry.name.endsWith('.token'))) storedText.push(readFileSync(path, 'utf8'))
      }
    }
    scan(configDir)
    assert.equal(JSON.stringify({ output, storedText, frames: sockets.flatMap((c) => c.messages), argv: process.argv, env: process.env }).includes(token), false, 'credential never appears outside its token file in outputs, logs, records, replies, argv or environment')
  }

  it('grants two Watch readers in separate folders, with no history from before creation and self metadata only', async () => {
    await boot()
    const admin = await owner()
    // Keep earlier coverage live so there is genuine old retained journal data. A
    // new reader must not inherit it merely because another sign-in could read it.
    const earlier = await made(admin, 'earlier', { sessionIds: ['alpha-session', 'beta-session'] })
    await settle()
    say('alpha-session', 'before either grant')
    say('beta-session', 'before either grant')
    await settle()
    const alpha = await made(admin, 'alpha')
    const a = await open(alpha.token)
    assert.equal(a.auth.type, 'auth_ok')
    say('alpha-session', 'alpha after grant')
    say('beta-session', 'before beta grant')
    await settle()
    const beta = await made(admin, 'beta')
    const b = await open(beta.token)
    say('beta-session', 'beta after grant')
    for (const [client, credential, id, text, other] of [[a, alpha, 'alpha-session', 'alpha after grant', 'beta-session'], [b, beta, 'beta-session', 'beta after grant', 'alpha-session']]) {
      const visible = await snapshot(client)
      assert.equal(visible.type, 'principal_sessions_snapshot_result')
      assert.deepEqual(visible.sessions.map((s) => s.sessionId), [id])
      assert.equal(visible.principal.label, credential === alpha ? 'alpha' : 'beta')
      assert.equal(visible.principal.scope, 'observe')
      assert.equal(visible.principal.expiresAt, credential.expiresAt)
      assert.deepEqual(visible.principal.constraints.cwdRoots, [realpathSync(join(root, credential === alpha ? 'alpha' : 'beta'))])
      const page = await readPage(client, id)
      assert.deepEqual(page.events.map((e) => e.data.content), [text])
      assert.equal((await readPage(client, other)).code, 'scope_denied')
      assertTokenPrivate(credential.token)
    }
    assertTokenPrivate(earlier.token)
  })

  it('refuses every future tier independently at the daemon and leaves no credential files or store entries', async () => {
    await boot()
    const admin = await owner()
    for (const scope of ['steer', 'drive', 'answer', 'work', 'message', 'decline', 'unknown']) {
      const r = await grant(admin, `refuse-${scope}`, { scope })
      assert.equal(r.ok, false, scope)
      assert.equal(r.code, 'BAD_SCOPE', scope)
      assert.equal(existsSync(join(configDir, 'agents', `refuse-${scope}.token`)), false)
    }
    assert.deepEqual(store.list().principals, [])
  })

  it('rechecks folders at the daemon, refusing missing paths, files, home ancestors and the daemon config tree after realpath', async () => {
    await boot()
    const admin = await owner()
    writeFileSync(join(root, 'ordinary-file'), 'fixture')
    mkdirSync(join(configDir, 'nested'))
    symlinkSync(join(configDir, 'nested'), join(root, 'config-alias'))
    const unsafe = [join(root, 'missing'), join(root, 'ordinary-file'), '/', homedir(), dirname(homedir()), configDir, root, join(configDir, 'nested'), join(root, 'config-alias')]
    let cases = 0
    for (const cwd of unsafe) {
      const label = `folder-refused-${cases++}`
      const result = await grant(admin, label, { cwdRoots: [cwd] })
      assert.equal(result.ok, false, `folder refusal ${cases}`)
      assert.ok(typeof result.code === 'string' && result.code.length > 0, 'refusal has its own machine-readable code')
      assert.equal(existsSync(join(configDir, 'agents', `${label}.token`)), false)
    }
    assert.deepEqual(store.list().principals, [])
    assert.equal((await made(admin, 'alpha')).ok, true, 'positive control: a separate ordinary project folder works')
  })

  it('refuses disabled labels, the global brake, overlapping labels and an overlong lifetime', async () => {
    await boot()
    const admin = await owner()
    assert.equal((await ask(admin, { type: 'principal_admin_disable', label: 'alpha' })).ok, true)
    assert.equal((await grant(admin, 'alpha')).ok, false)
    assert.equal(existsSync(join(configDir, 'agents', 'alpha.token')), false)
    assert.equal((await ask(admin, { type: 'principal_admin_enable', label: 'alpha' })).ok, true)
    assert.equal((await ask(admin, { type: 'principal_admin_disable', all: true })).ok, true)
    assert.equal((await grant(admin, 'beta')).ok, false)
    assert.equal(existsSync(join(configDir, 'agents', 'beta.token')), false)
    assert.equal((await ask(admin, { type: 'principal_admin_enable', all: true })).ok, true)
    const alpha = await made(admin, 'alpha')
    assert.equal((await grant(admin, 'alpha', { cwdRoots: [join(root, 'beta')] })).ok, false)
    assert.equal(readFileSync(alpha.tokenFile, 'utf8').trim() === alpha.token, true, 'a refused duplicate leaves the winner file intact')
    const tooLong = await grant(admin, 'beta', { ttlMs: 7 * DAY + 1 })
    assert.equal(tooLong.ok, false)
    assert.equal(tooLong.code, 'TTL_TOO_LONG')
    assert.equal(existsSync(join(configDir, 'agents', 'beta.token')), false)
    assertTokenPrivate(alpha.token)
  })

  it('admits only the local owner and announces creation only to owner and whole-host pairing clients', async () => {
    await boot()
    const admin = await owner()
    const phoneToken = pairing.validatePairing(pairing.currentPairingId).sessionToken
    const boundPair = pairing.generateBoundPairing('alpha-session')
    const boundToken = pairing.validatePairing(boundPair.pairingId ?? boundPair.id).sessionToken
    const phone = await open(phoneToken)
    const bound = await open(boundToken)
    const proxied = await open(PRIMARY, { 'x-forwarded-for': '192.0.2.1' })
    const dashboard = await open(PRIMARY, { origin: 'http://localhost' })
    for (const c of [phone, bound, proxied, dashboard]) {
      assert.equal(c.auth.type, 'auth_ok')
      const result = await grant(c, 'forbidden', { cwdRoots: [join(root, 'alpha')] })
      assert.ok(result.ok === false || result.type === 'session_error')
      assert.equal(existsSync(join(configDir, 'agents', 'forbidden.token')), false)
    }
    const alpha = await made(admin, 'alpha')
    const agent = await open(alpha.token)
    assert.equal((await grant(agent, 'agent-made')).code, 'scope_denied')
    const beta = await made(admin, 'beta')
    await waitFor(() => phone.messages.filter((m) => m.type === 'principal_created').length === 2)
    await settle()
    assert.equal(admin.messages.filter((m) => m.type === 'principal_created').length, 2)
    assert.equal(bound.messages.some((m) => m.type === 'principal_created'), false)
    assert.equal(agent.messages.some((m) => m.type === 'principal_created'), false)
    const notice = phone.messages.find((m) => m.type === 'principal_created' && m.label === 'beta')
    assert.equal(notice.scope, 'observe')
    assert.equal(notice.expiresAt, beta.expiresAt)
    assert.equal(JSON.stringify(notice).includes(root), false, 'announcement has counts rather than paths')
    assertTokenPrivate(alpha.token)
    assertTokenPrivate(beta.token)
  })

  it('every registered write or management request remains refused for a newly minted Watch credential', async () => {
    await boot()
    const admin = await owner()
    const alpha = await made(admin, 'alpha')
    const c = await open(alpha.token)
    // These valid representative payloads cover input, permissions, lifecycle, settings,
    // terminals, files and the principal management surface through real dispatch.
    const writes = [
      { type: 'input', sessionId: 'alpha-session', data: 'never delivered' },
      { type: 'interrupt', sessionId: 'alpha-session' },
      { type: 'create_session', cwd: join(root, 'alpha') },
      { type: 'destroy_session', sessionId: 'alpha-session' },
      { type: 'permission_response', sessionId: 'alpha-session', decision: 'deny', requestId: 'permission-absent' },
      { type: 'set_permission_mode', sessionId: 'alpha-session', mode: 'auto' },
      { type: 'terminal_input', sessionId: 'alpha-session', data: 'never delivered' },
      { type: 'principal_admin_revoke', label: 'alpha' },
      { type: 'principal_admin_disable', all: true },
      { type: 'principal_admin_enable', all: true },
    ]
    for (const msg of writes) assert.equal((await ask(c, msg)).code, 'scope_denied', msg.type)
    // The deny roster covers the rest of the router, including future additions. The
    // independent roster tests pin its classification; here every registered denied
    // operation actually crosses a socket and must stop before payload validation.
    const denied = registeredMessageTypes.filter((type) => Object.hasOwn(PRINCIPAL_DENIED_MESSAGE_TYPES, type))
    assert.ok(denied.length > 100)
    for (const type of denied) {
      server._principalRateLimiter.remove(alpha.principalId) // isolate dispatch from its separately tested 120/min budget
      assert.equal((await ask(c, { type, sessionId: 'alpha-session' })).code, 'scope_denied', type)
    }
    assert.equal(store.state(alpha.principalId), 'live')
    assert.equal((await snapshot(c)).sessions.length, 1, 'read capability remains usable')
    assertTokenPrivate(alpha.token)
  })

  it('refuses creation and the check snapshot explicitly when authentication is disabled', async () => {
    await boot({ authRequired: false })
    const c = await owner()
    const result = await grant(c, 'alpha')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUTH_DISABLED')
    assert.equal((await snapshot(c)).code, 'AUTH_DISABLED')
    assert.equal(existsSync(join(configDir, 'agents', 'alpha.token')), false)
  })

  it('requires a writable audit line before creation, then succeeds once logging recovers', async () => {
    await boot()
    const admin = await owner()
    _setAppendFileSyncForTest((path, data) => {
      if (String(path).endsWith('chroxy-audit.log')) throw Object.assign(new Error('temporary audit failure'), { code: 'ENOSPC' })
      return appendFileSync(path, data)
    })
    const result = await grant(admin, 'alpha')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUDIT_UNAVAILABLE')
    assert.equal(existsSync(join(configDir, 'agents', 'alpha.token')), false)
    assert.deepEqual(store.list().principals, [])
    _setAppendFileSyncForTest(null)
    const alpha = await made(admin, 'alpha')
    assert.equal((await open(alpha.token)).auth.type, 'auth_ok')
    assertTokenPrivate(alpha.token)
  })

  async function restart(options = {}) {
    for (const c of sockets) c.ws.terminate()
    await new Promise((resolve) => server.httpServer.close(resolve))
    server.close()
    server = null
    pairing.destroy()
    closeFileLogging()
    await boot({ ...options, restart: true })
  }

  it('disable retains the file, survives restart, and explicit enable restores the same credential; revoke removes it and survives restart', async () => {
    await boot()
    let admin = await owner()
    const alpha = await made(admin, 'alpha')
    const c = await open(alpha.token)
    assert.equal((await ask(admin, { type: 'principal_admin_disable', label: 'alpha' })).durable, true)
    await waitFor(() => c.closed)
    assert.equal(c.closeCode, WS_CLOSE_CREDENTIAL_INVALID)
    assert.equal(existsSync(alpha.tokenFile), true)
    await restart()
    assert.equal((await open(alpha.token)).auth.type, 'auth_fail')
    admin = await owner()
    assert.equal((await ask(admin, { type: 'principal_admin_enable', label: 'alpha' })).ok, true)
    server._principalAuthFailures.clear()
    assert.equal((await open(alpha.token)).auth.type, 'auth_ok')
    assert.equal((await ask(admin, { type: 'principal_admin_revoke', principalId: alpha.principalId })).durable, true)
    assert.equal(existsSync(alpha.tokenFile), false)
    await restart()
    assert.equal((await open(alpha.token)).auth.type, 'auth_fail')
    assertTokenPrivate(alpha.token)
  })

  it('absolute expiry stays refused after a real server restart', async () => {
    await boot()
    const alpha = await made(await owner(), 'alpha', { ttlMs: 1000 })
    assert.equal((await open(alpha.token)).auth.type, 'auth_ok')
    clock.t = alpha.expiresAt + 1
    await restart()
    assert.equal((await open(alpha.token)).auth.type, 'auth_fail')
    assertTokenPrivate(alpha.token)
  })

  it('the owner connects and revokes while a Watch agent repeatedly reconnects', async () => {
    await boot()
    const alpha = await made(await owner(), 'alpha')
    let running = true
    let reconnects = 0
    const reconnect = (async () => {
      while (running) {
        const c = await open(alpha.token)
        reconnects++
        c.ws.terminate()
        await settle()
      }
    })()
    try {
      await waitFor(() => reconnects >= 2)
      const admin = await owner()
      const result = await ask(admin, { type: 'principal_admin_revoke', principalId: alpha.principalId })
      assert.equal(result.ok, true)
      assert.equal(result.durable, true)
      assert.equal(admin.closed, false)
    } finally {
      running = false
      await reconnect
    }
    server._principalAuthFailures.clear()
    assert.equal((await open(alpha.token)).auth.type, 'auth_fail')
    assertTokenPrivate(alpha.token)
  })
  it('the actual check client verifies its scope and refuses a no-auth restart with a clear limit warning', async () => {
    await boot()
    const admin = await owner()
    const alpha = await made(admin, 'alpha')
    const connectionInfoPath = join(configDir, 'connection-for-check.json')
    writeFileSync(connectionInfoPath, JSON.stringify({ pid: process.pid, port, apiToken: PRIMARY }), { mode: 0o600 })
    const output = [], errors = []
    const deps = { connectionInfoPath, out: s => output.push(s), err: s => errors.push(s) }
    const checked = await runAgentCheck({ tokenFile: alpha.tokenFile, json: true }, deps)
    assert.equal(checked.ok, true)
    assert.equal(checked.principal.label, 'alpha')
    assert.deepEqual(checked.sessions.map(s => s.sessionId), ['alpha-session'])
    await restart({ authRequired: false })
    const refused = await runAgentCheck({ tokenFile: alpha.tokenFile, port }, deps)
    assert.equal(refused.ok, false)
    assert.ok(errors.some(s => s.includes('limits do not apply')), JSON.stringify(errors))
    assert.equal(JSON.stringify({ output, errors, checked, refused }).includes(alpha.token), false)
    assert.equal(JSON.stringify({ output, errors, checked, refused }).includes(PRIMARY), false)
  })

  it('no-auth explicit replies preserve a recognized owner credential with the reserved prefix', async () => {
    await boot({ authRequired: false })
    const ownerToken = 'chroxy_principal_' + 'a'.repeat(43)
    server.apiToken = ownerToken
    const c = await open(ownerToken)
    assert.equal(c.auth.type, 'auth_ok')
    c.send({ type: 'ping' })
    await waitFor(() => c.messages.find(m => m.type === 'pong'))
    assert.equal(c.messages.some(m => m.type === 'auth_fail'), false)
  })

})
