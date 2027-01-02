import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { fork } from 'node:child_process'
import fs, { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, renameSync, mkdirSync, chmodSync, utimesSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Supervisor } from '../src/supervisor.js'
import { createChildDiscovery, DISCOVERY_PROTOCOL } from '../src/discovery-publisher.js'
import { StartupDisplay } from '../src/server-cli/startup-display.js'
import { PairingManager } from '../src/pairing.js'
import { TokenManager } from '../src/token-manager.js'
import { writeConnectionInfo, removeConnectionInfo } from '../src/connection-info.js'
import { ServerOrchestrator } from '../src/server-cli/server-orchestrator.js'
import { emergencyCleanupSync } from '../src/server-cli.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))
async function until(predicate) {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'discovery update arrived within 5s')
    await tick()
  }
}

class DiscoverySupervisor extends Supervisor {
  children = []
  _registerSignals() {}
  _displayQr() {}
  _stdoutIsTerminal() { return false }
  _waitForTunnel() { return Promise.resolve() }
  _stopStandbyServer() {}
  _startStandbyServer() {}
  _exit() {}
  _createTunnel() {
    const tunnel = new EventEmitter()
    tunnel.start = async () => ({ wsUrl: 'wss://public.example', httpUrl: 'https://public.example' })
    tunnel.stop = async () => {}
    return tunnel
  }
  _fork(script, args, opts) {
    this.childEnv = opts.env
    const child = new EventEmitter()
    child.pid = 12345
    child.send = () => {}
    child.kill = () => {}
    this.children.push(child)
    return child
  }
}

describe('discovery ownership wiring', () => {
  let dir, previous, originalWrite, originalLog
  let supervisors, closers, watcherTimers, clearedTimers
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-discovery-'))
    previous = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = dir
    supervisors = []
    closers = []
    watcherTimers = []
    clearedTimers = new Set()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    mock.method(globalThis, 'setInterval', (callback, delay, ...args) => {
      const timer = realSetInterval(callback, delay, ...args)
      if (delay === 100) watcherTimers.push(timer)
      return timer
    })
    mock.method(globalThis, 'clearInterval', (timer) => {
      clearedTimers.add(timer)
      return realClearInterval(timer)
    })
    originalWrite = process.stdout.write
    originalLog = console.log
    process.stdout.write = function (chunk, ...args) {
      if (typeof chunk === 'string') return true
      return originalWrite.call(this, chunk, ...args)
    }
    console.log = () => {}
  })
  afterEach(async () => {
    for (const close of closers) await close()
    for (const s of supervisors) {
      s._shuttingDown = true
      clearInterval(s._heartbeatInterval)
      clearTimeout(s._restartTimer)
      clearTimeout(s._deployAttempt?.stableTimer)
      clearTimeout(s._publishRetryTimer)
      s._legacyDiscoveryWatcher?.()
    }
    for (const timer of watcherTimers) clearInterval(timer)
    mock.restoreAll()
    process.stdout.write = originalWrite
    console.log = originalLog
    if (previous === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const conn = () => join(dir, 'connection.json')
  const pid = () => join(dir, 'supervisor.pid')
  const read = () => JSON.parse(readFileSync(conn(), 'utf8'))
  function setup() {
    const s = new DiscoverySupervisor({ apiToken: 'initial-test-token', port: 54321, pidFilePath: pid(), tunnel: 'quick' })
    supervisors.push(s)
    return s
  }
  function recover(s, host = 'recovered.example') {
    s._tunnel.emit('tunnel_recovered', { wsUrl: `wss://${host}`, httpUrl: `https://${host}`, attempt: 1 })
  }

  it('leaves another owner byte-identical through start, recovery, exit and shutdown', async () => {
    const owner = '{ "pid": 98765, "apiToken": "other-owner-test-token" }\n'
    writeFileSync(conn(), owner)
    writeFileSync(pid(), '98765\n')
    const unchanged = () => {
      assert.equal(readFileSync(conn(), 'utf8'), owner)
      assert.equal(readFileSync(pid(), 'utf8'), '98765\n')
    }
    const s = setup()
    await s.start()
    unchanged()
    s._child.emit('message', { type: 'connection_info', info: { apiToken: 'second-child-token' } })
    unchanged()
    recover(s)
    await tick()
    unchanged()
    s._child.emit('exit', 1, null)
    unchanged()
    await s.shutdown('SIGTERM')
    unchanged()
  })

  it('publishes real display/manager refreshes over child IPC, only after ready, then removes between generations', async () => {
    const s = setup()
    await s.start()
    const child = s._child
    const channel = createChildDiscovery({ env: s.childEnv, send: (msg) => child.emit('message', msg) })
    closers.push(() => channel.close())
    const pairingManager = new PairingManager()
    const tokenManager = new TokenManager({ token: 'current-test-token' })
    closers.push(() => { pairingManager.destroy(); tokenManager.destroy() })
    const display = new StartupDisplay({
      pairingManager, tokenManager, apiToken: 'obsolete-constructor-token',
      supervised: true, isTerminal: () => false, logger: { info() {} },
      writeConnectionInfo: channel.publish, port: 54321,
    })
    display.currentWsUrl = 'ws://localhost:54321'
    display.currentTunnelMode = 'none'
    await display.displayQr(display.currentWsUrl, 'http://localhost:54321', 'none')
    display.wireReRenderListeners()
    assert.equal(existsSync(conn()), false, 'child never publishes before ready')
    assert.equal(existsSync(pid()), false)
    child.emit('message', { type: 'ready', ...channel.ready() })
    const check = (host, token) => {
      const info = read()
      assert.equal(info.pid, process.pid)
      assert.equal(info.port, 54321)
      assert.equal(info.apiToken, token)
      assert.equal(info.wsUrl, `wss://${host}`)
      assert.equal(info.httpUrl, `https://${host}`)
      assert.ok(info.connectionUrl.startsWith(`chroxy://${host}?pair=`))
      assert.equal(readFileSync(pid(), 'utf8'), String(process.pid))
      if (process.platform !== 'win32') {
        assert.equal(statSync(conn()).mode & 0o777, 0o600)
        assert.equal(statSync(pid()).mode & 0o777, 0o600)
      }
      return info
    }
    const first = check('public.example', tokenManager.currentToken)
    pairingManager.refresh()
    assert.notEqual(check('public.example', tokenManager.currentToken).connectionUrl, first.connectionUrl)
    const newToken = tokenManager.rotate()
    check('public.example', newToken)
    recover(s)
    await tick()
    check('recovered.example', newToken)
    child.emit('exit', 1, null)
    assert.equal(existsSync(conn()), false)
    assert.equal(readFileSync(pid(), 'utf8'), String(process.pid), 'the supervisor is still running')
    recover(s, 'during-restart.example')
    await tick()
    assert.equal(existsSync(conn()), false)
    s.startChild()
    const replacement = s._child
    child.emit('message', { type: 'ready', connectionInfo: { apiToken: 'stale-token' } })
    assert.equal(existsSync(conn()), false, 'old generation cannot republish')
    replacement.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'replacement-token' } })
    assert.equal(read().apiToken, 'replacement-token')
    assert.equal(read().wsUrl, 'wss://during-restart.example')
  })

  it('a failed publish does not stop a ready child from resetting the restart state', async () => {
    const s = setup()
    await s.start()
    s._restartCount = 3
    let ready = 0
    s.on('child_ready', () => { ready++ })
    mkdirSync(conn())
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    assert.equal(ready, 1)
    assert.equal(s._restartCount, 0)
    assert.equal(readFileSync(pid(), 'utf8'), String(process.pid), 'the PID file does not depend on the connection file')
  })

  it('a failed publish removes the previous record and retries until the current one is written', async () => {
    const s = setup()
    s._publishRetryMs = 20
    await s.start()
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    assert.equal(read().apiToken, 'initial-test-token')
    const removed = []
    const realRename = fs.renameSync
    let fail = true
    const rename = mock.method(fs, 'renameSync', (from, to) => {
      if (fail && to === conn()) { removed.push(existsSync(conn())); throw new Error('disk full') }
      return realRename(from, to)
    })
    syncBuiltinESMExports()
    try {
      s._child.emit('message', { type: 'connection_info', info: { apiToken: 'rotated-test-token' } })
      assert.deepEqual(removed, [true])
      assert.equal(existsSync(conn()), false, 'the earlier record is gone')
      fail = false
      await until(() => existsSync(conn()))
      assert.equal(read().apiToken, 'rotated-test-token')
    } finally {
      rename.mock.restore()
      syncBuiltinESMExports()
    }
  })

  it('a failed PID write retries while the connection file succeeds', async () => {
    const s = setup()
    s._publishRetryMs = 20
    await s.start()
    const realRename = fs.renameSync
    let fail = true
    const rename = mock.method(fs, 'renameSync', (from, to) => {
      if (fail && to === pid()) throw new Error('PID write failed')
      return realRename(from, to)
    })
    syncBuiltinESMExports()
    try {
      s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'current-token' } })
      assert.equal(read().apiToken, 'current-token')
      assert.equal(existsSync(pid()), false)
      assert.ok(s._publishRetryTimer && !s._publishRetryTimer._destroyed, 'PID retry is scheduled')
      fail = false
      await until(() => existsSync(pid()))
      assert.equal(readFileSync(pid(), 'utf8'), String(process.pid))
    } finally {
      rename.mock.restore()
      syncBuiltinESMExports()
    }
  })

  for (const fail of ['callback', 'throw']) {
    it(`a child keeps serving when sending to its supervisor fails (${fail})`, () => {
      const warnings = []
      const error = new Error('channel closed')
      const send = (_msg, callback) => { if (fail === 'throw') throw error; callback(error) }
      const channel = createChildDiscovery({ env: { CHROXY_DISCOVERY_PROTOCOL: DISCOVERY_PROTOCOL }, send, log: { warn: (message) => warnings.push(message) } })
      channel.publish({ apiToken: 'current-token' })
      assert.deepEqual(warnings, ['Could not send connection details to the supervisor: channel closed'])
      assert.equal(existsSync(conn()), false)
    })
  }

  for (const which of ['connection file', 'PID file']) {
    it(`a publish retry leaves the ${which} of another owner alone`, async () => {
      const s = setup()
      s._publishRetryMs = 20
      await s.start()
      mkdirSync(conn())
      s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
      rmSync(conn(), { recursive: true })
      const other = '{"pid":98765}'
      if (which === 'PID file') writeFileSync(pid(), '98765')
      else writeFileSync(conn(), other)
      await new Promise((resolve) => setTimeout(resolve, 100))
      if (which === 'PID file') {
        assert.equal(readFileSync(pid(), 'utf8'), '98765')
        assert.equal(existsSync(conn()), false)
      } else {
        assert.equal(readFileSync(conn(), 'utf8'), other)
      }
    })
  }

  it('a publish retry waits while a file cannot be read', async () => {
    const s = setup()
    s._publishRetryMs = 20
    await s.start()
    mkdirSync(conn())
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    await new Promise((resolve) => setTimeout(resolve, 80))
    rmSync(conn(), { recursive: true })
    await until(() => existsSync(conn()))
    assert.equal(read().apiToken, 'initial-test-token')
  })

  it('reports when the earlier record cannot be removed', async () => {
    writeConnectionInfo({ pid: process.pid, apiToken: 'initial-test-token' })
    const unlink = mock.method(fs, 'unlinkSync', () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })
    syncBuiltinESMExports()
    try {
      assert.equal(removeConnectionInfo(process.pid).code, 'EACCES')
    } finally {
      unlink.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(removeConnectionInfo(process.pid), undefined)
    assert.equal(removeConnectionInfo(process.pid), undefined, 'a missing record is not a failure')
  })

  it('a child exit cancels a pending publish retry', async () => {
    const s = setup()
    await s.start()
    mkdirSync(conn())
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    const timer = s._publishRetryTimer
    assert.ok(timer)
    s._child.emit('exit', 1, null)
    assert.equal(timer._destroyed, true)
  })

  it('giving up removes the PID file before the supervisor exits', async () => {
    const s = setup()
    await s.start()
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    assert.equal(existsSync(pid()), true)
    assert.equal(JSON.parse(readFileSync(conn(), 'utf8')).supervisorRollbackFloor, 1)
    s._terminalDownGraceMs = 1
    const exited = new Promise((resolve) => { s._exit = (code) => resolve({ code, pidFile: existsSync(pid()) }) })
    s._serveTerminalDown()
    assert.deepEqual(await exited, { code: 1, pidFile: false })
  })

  it('a failed rollback removes the PID file before the supervisor exits', async () => {
    const s = setup()
    await s.start()
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    s._deployAttempt = { id: Symbol('deploy'), failures: 2, stableTimer: null }
    s._child.emit('exit', 0, 'SIGTERM')
    s.startChild()
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'initial-test-token' } })
    s._rollbackToKnownGood = () => false
    const exited = new Promise((resolve) => { s._exit = (code) => resolve({ code, pidFile: existsSync(pid()) }) })
    s._child.emit('exit', 1, null)
    assert.deepEqual(await exited, { code: 1, pidFile: false })
  })

  it('runs the actual forked child entry with display startup, refresh and rotation IPC', async () => {
    const s = setup()
    s._explicitApiToken = 'forked-test-token'
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiToken: 'forked-test-token', port: 54321, externalUrl: 'https://child-endpoint.example', host: '127.0.0.1', noEncrypt: true, orphanReap: { enabled: false }, sessionCi: { watch: false } }))
    s._fork = (script, args, opts) => fork(script, args, {
      ...opts,
      execArgv: ['--experimental-test-module-mocks', '--import', new URL('./fixtures/discovery-child-bootstrap.mjs', import.meta.url).href],
    })
    await s.start()
    const child = s._child
    const childMessages = []
    child.on('message', (msg) => childMessages.push(msg))
    closers.push(async () => {
      if (child.exitCode !== null) return
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    })
    await until(() => s._childReady)
    const initial = read()
    const ready = childMessages.find((msg) => msg.type === 'ready')
    assert.equal(ready.connectionInfo.port, 54321, 'production startup forwards the configured server port')
    assert.equal(ready.connectionInfo.wsUrl, 'wss://child-endpoint.example')
    assert.equal(s._legacyDiscoveryWatcher, null, 'new child confirms the parent publication protocol')
    assert.equal(initial.pid, process.pid)
    assert.equal(initial.apiToken, 'forked-test-token')
    assert.equal(initial.wsUrl, 'wss://public.example')
    child.send({ type: 'test_refresh' })
    await until(() => read().connectionUrl !== initial.connectionUrl)
    child.send({ type: 'test_rotate' })
    await until(() => read().apiToken !== initial.apiToken)
    const rotated = read().apiToken
    recover(s)
    await until(() => read().wsUrl === 'wss://recovered.example')
    assert.equal(read().apiToken, rotated)
    assert.equal(read().port, 54321)
    assert.equal(read().pid, process.pid)
  })

  it('forks a new child against an old parent and repairs recovery after rotation', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiToken: 'legacy-parent-current-token', port: 54321, externalUrl: 'https://child-endpoint.example', host: '127.0.0.1', noEncrypt: true, orphanReap: { enabled: false }, sessionCi: { watch: false } }))
    const legacyRecord = { pid: process.pid, port: 54321, wsUrl: 'wss://old-parent.example', httpUrl: 'https://old-parent.example', apiToken: 'legacy-parent-stale-token' }
    writeConnectionInfo(legacyRecord)
    const env = { ...process.env, CHROXY_SUPERVISED: '1' }
    delete env.CHROXY_DISCOVERY_PROTOCOL
    delete env.API_TOKEN
    const child = fork(fileURLToPath(new URL('../src/server-cli-child.js', import.meta.url)), [], {
      env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      execArgv: ['--experimental-test-module-mocks', '--import', new URL('./fixtures/discovery-child-bootstrap.mjs', import.meta.url).href],
    })
    const output = []
    child.stdout.on('data', (data) => output.push(data.toString()))
    child.stderr.on('data', (data) => output.push(data.toString()))
    closers.push(async () => {
      if (child.exitCode !== null) return
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    })
    await until(() => read().apiToken === 'legacy-parent-current-token')
    assert.equal(read().pid, process.pid)
    assert.equal(read().wsUrl, legacyRecord.wsUrl)
    const firstPairing = read().connectionUrl
    child.send({ type: 'test_refresh' })
    await until(() => read().connectionUrl !== firstPairing)
    child.send({ type: 'test_rotate' })
    await until(() => read().apiToken !== 'legacy-parent-current-token')
    const currentToken = read().apiToken
    writeConnectionInfo({ ...legacyRecord, wsUrl: 'wss://old-parent-recovered.example' })
    await until(() => read().apiToken === currentToken)
    assert.equal(read().pid, process.pid)
    assert.equal(read().port, 54321)
    assert.ok(read().connectionUrl.startsWith('chroxy://old-parent-recovered.example?pair='))
    assert.ok(!output.join('').includes(currentToken), 'IPC token is absent from child output')
    assert.ok(!output.join('').includes('legacy-parent-current-token'))
  })

  it('unsupervised display retains its publisher and follows the current token', async () => {
    const tokenManager = new TokenManager({ token: 'standalone-current-token' })
    closers.push(() => tokenManager.destroy())
    const display = new StartupDisplay({ tokenManager, apiToken: 'stale-token', port: 54321, logger: { info() {} } })
    display.currentWsUrl = 'ws://localhost:54321'
    display.wireReRenderListeners()
    await display.displayQr(display.currentWsUrl, 'http://localhost:54321', 'none')
    assert.equal(read().apiToken, tokenManager.currentToken)
    const token = tokenManager.rotate()
    assert.equal(read().apiToken, token)
    assert.equal(read().pid, process.pid)
    assert.equal(read().port, 54321)
  })

  // Every rename onto connection.json fails until release() is called.
  let attempts = 0
  function blockWrites() {
    const realRename = fs.renameSync
    let blocked = true
    attempts = 0
    const rename = mock.method(fs, 'renameSync', (from, to) => {
      if (String(to) === conn()) attempts++
      if (blocked && String(to) === conn()) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return realRename(from, to)
    })
    syncBuiltinESMExports()
    closers.push(() => { rename.mock.restore(); syncBuiltinESMExports() })
    return () => { blocked = false }
  }

  it('unsupervised display survives a failed write and retries it', async () => {
    const tokenManager = new TokenManager({ token: 'standalone-current-token' })
    closers.push(() => tokenManager.destroy())
    const warnings = []
    const display = new StartupDisplay({ tokenManager, apiToken: 'stale-token', port: 54321, writeRetryMs: 30, logger: { info() {}, warn: (m) => warnings.push(m) } })
    display.currentWsUrl = 'ws://localhost:54321'
    writeConnectionInfo({ pid: 2 ** 30, apiToken: 'left-by-a-server-that-is-gone' })
    const release = blockWrites()
    await display.displayQr(display.currentWsUrl, 'http://localhost:54321', 'none')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(warnings.length, 1, 'one warning while the writes keep failing')
    assert.ok(!warnings[0].includes('standalone-current-token'))
    release()
    await until(() => existsSync(conn()) && read().pid === process.pid)
    assert.equal(read().apiToken, 'standalone-current-token')
  })

  it('a newer record cancels the retry of an older one', async () => {
    const display = new StartupDisplay({ apiToken: 'older-token', port: 54321, writeRetryMs: 30, logger: { info() {}, warn() {} } })
    const release = blockWrites()
    await display.displayQr('ws://localhost:54321', 'http://localhost:54321', 'none')
    release()
    display._apiToken = 'newer-token'
    await display.displayQr('ws://localhost:54321', 'http://localhost:54321', 'none')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(read().apiToken, 'newer-token')
  })

  it('a retry leaves the record of another running server alone', async () => {
    const display = new StartupDisplay({ apiToken: 'own-token', port: 54321, writeRetryMs: 30, logger: { info() {}, warn() {} } })
    const release = blockWrites()
    await display.displayQr('ws://localhost:54321', 'http://localhost:54321', 'none')
    writeFileSync(conn(), JSON.stringify({ pid: process.ppid, apiToken: 'another-server' }))
    release()
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(read().apiToken, 'another-server')
  })

  it('a retry waits while it cannot tell whether the recorded server still runs', async () => {
    const display = new StartupDisplay({ apiToken: 'own-token', port: 54321, writeRetryMs: 30, logger: { info() {}, warn() {} } })
    const release = blockWrites()
    await display.displayQr('ws://localhost:54321', 'http://localhost:54321', 'none')
    writeFileSync(conn(), JSON.stringify({ pid: 'unknown', apiToken: 'another-server' }))
    release()
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(read().apiToken, 'another-server')
    rmSync(conn())
    await until(() => existsSync(conn()))
    assert.equal(read().apiToken, 'own-token')
  })

  it('new child survives a failed write to an old parent record and the next poll repairs it', async () => {
    const parentPid = 23456
    writeConnectionInfo({ pid: parentPid, port: 54321, wsUrl: 'wss://old.example', httpUrl: 'https://old.example', apiToken: 'old-token' })
    const warnings = []
    const channel = createChildDiscovery({ env: {}, parentPid, send() {}, writeRetryMs: 1000, log: { warn: (m) => warnings.push(m) } })
    closers.push(() => channel.close())
    const release = blockWrites()
    channel.publish({ pid: process.pid, port: 54321, apiToken: 'rotated-token' })
    channel.ready()
    const perWrite = attempts
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(attempts, perWrite, 'no new attempt on every poll')
    await until(() => attempts > perWrite)
    assert.equal(read().apiToken, 'old-token')
    assert.equal(warnings.length, 1, 'one warning while the writes keep failing')
    release()
    await until(() => read().apiToken === 'rotated-token')
    assert.equal(read().pid, parentPid)
  })

  it('new child bridges an old parent, including its stale-token recovery write', async () => {
    const parentPid = 23456
    writeConnectionInfo({ pid: parentPid, port: 54321, wsUrl: 'wss://old.example', httpUrl: 'https://old.example', apiToken: 'old-token' })
    const channel = createChildDiscovery({ env: {}, parentPid, send() {} })
    closers.push(() => channel.close())
    const info = { pid: process.pid, port: 54321, apiToken: 'rotated-token', connectionUrl: 'chroxy://localhost:54321?pair=PAIRCODE&key=identity' }
    channel.publish(info)
    assert.equal(read().apiToken, 'old-token', 'no early child write')
    assert.equal(channel.ready().discoveryProtocol, undefined, 'old parent has not negotiated ownership')
    assert.equal(read().apiToken, 'rotated-token')
    assert.equal(read().pid, parentPid)
    assert.equal(read().connectionUrl, 'chroxy://old.example?pair=PAIRCODE&key=identity')
    writeConnectionInfo({ pid: parentPid, port: 54321, wsUrl: 'wss://legacy-recovered.example', httpUrl: 'https://legacy-recovered.example', apiToken: 'old-token' })
    await until(() => read().apiToken === 'rotated-token')
    assert.equal(read().wsUrl, 'wss://legacy-recovered.example')
    assert.equal(read().pid, parentPid)
    writeFileSync(conn(), JSON.stringify({ pid: 99999, apiToken: 'another-owner' }))
    channel.publish({ ...info, apiToken: 'next-token' })
    await tick()
    assert.equal(read().apiToken, 'another-owner')
  })

  it('reports an old child record with a lost public endpoint without overwriting it', () => {
    const raw = JSON.stringify({ pid: 34567, wsUrl: 'ws://localhost:54321', apiToken: 'previous-child-token' })
    writeFileSync(conn(), raw)
    const warnings = []
    const channel = createChildDiscovery({ env: {}, parentPid: 23456, send() {}, log: { warn: (message) => warnings.push(message) } })
    closers.push(() => channel.close())
    channel.publish({ pid: process.pid, port: 54321, apiToken: 'current-child-token' })
    channel.ready()
    channel.publish({ pid: process.pid, port: 54321, apiToken: 'next-child-token' })
    assert.equal(readFileSync(conn(), 'utf8'), raw)
    assert.equal(warnings.length, 1, 'lost endpoint is reported once rather than silently dropping refreshes')
    assert.ok(/Restart the supervisor/.test(warnings[0]))
    assert.ok(!warnings[0].includes('token'))
  })

  it('new parent takes the token and pairing metadata from old child records', async () => {
    const s = setup()
    await s.start()
    const child = s._child
    const legacy = (query) => writeConnectionInfo({
      pid: child.pid, apiToken: 'legacy-frozen-token', port: 1,
      wsUrl: 'ws://localhost:1', httpUrl: 'http://localhost:1',
      connectionUrl: `chroxy://localhost:1?${query}`,
    })
    const check = (query) => {
      assert.equal(s._apiToken, 'legacy-frozen-token')
      assert.equal(read().apiToken, 'legacy-frozen-token')
      assert.equal(read().pid, process.pid)
      assert.equal(read().port, 54321)
      assert.equal(read().wsUrl, 'wss://public.example')
      assert.equal(read().httpUrl, 'https://public.example')
      assert.equal(read().connectionUrl, `chroxy://public.example?${query}`)
    }
    legacy('pair=OLDPAIR&idk=identity&token=legacy-frozen-token')
    child.emit('message', { type: 'ready' })
    check('pair=OLDPAIR&idk=identity')
    legacy('pair=NEWPAIR&idk=next-identity&token=legacy-frozen-token')
    await until(() => read().pid === process.pid)
    check('pair=NEWPAIR&idk=next-identity')
    legacy('token=legacy-frozen-token')
    await until(() => read().pid === process.pid)
    check('token=legacy-frozen-token')
  })

  it('recovery consumes a pending legacy refresh before the poll advances', async () => {
    const s = setup()
    await s.start()
    const child = s._child
    writeConnectionInfo({ pid: child.pid, apiToken: 'legacy-frozen-token', connectionUrl: 'chroxy://localhost:54321?pair=OLDPAIR' })
    child.emit('message', { type: 'ready' })
    writeConnectionInfo({ pid: child.pid, apiToken: 'legacy-frozen-token', connectionUrl: 'chroxy://localhost:54321?pair=NEWPAIR&idk=identity' })
    recover(s)
    // Recovery resumes on a microtask, before any interval can run.
    await Promise.resolve()
    assert.equal(read().connectionUrl, 'chroxy://recovered.example?pair=NEWPAIR&idk=identity')
    assert.equal(read().apiToken, 'legacy-frozen-token')
    assert.equal(s._apiToken, 'legacy-frozen-token')
  })

  for (const event of ['exit', 'shutdown', 'replacement']) {
    it(`releases the legacy watcher timer on ${event} before cleanup`, async () => {
      const s = setup()
      await s.start()
      const child = s._child
      child.emit('message', { type: 'ready' })
      assert.equal(watcherTimers.length, 1, 'legacy ready installs a watcher')
      const timer = watcherTimers[0]
      assert.equal(clearedTimers.has(timer), false, 'watcher is initially live')
      if (event === 'exit') child.emit('exit', 1, null)
      if (event === 'shutdown') await s.shutdown('SIGTERM')
      if (event === 'replacement') s.startChild()
      assert.equal(clearedTimers.has(timer), true, `${event} clears the actual interval`)
      assert.equal(s._legacyDiscoveryWatcher, null)
      if (event === 'shutdown') child.emit('exit', 0, null)
    })
  }

  it('releases the child bridge watcher timer on disconnect before cleanup', async () => {
    const originalSend = process.send
    process.send = () => {}
    closers.push(() => {
      if (originalSend === undefined) delete process.send
      else process.send = originalSend
    })
    const previousProtocol = process.env.CHROXY_DISCOVERY_PROTOCOL
    delete process.env.CHROXY_DISCOVERY_PROTOCOL
    closers.push(() => {
      if (previousProtocol === undefined) delete process.env.CHROXY_DISCOVERY_PROTOCOL
      else process.env.CHROXY_DISCOVERY_PROTOCOL = previousProtocol
    })
    writeConnectionInfo({ pid: process.ppid, wsUrl: 'wss://parent.example' })
    const display = new StartupDisplay({ supervised: true, apiToken: 'child-token', port: 54321, logger: { info() {} } })
    closers.push(() => display._discovery.close())
    await display.displayQr('ws://localhost:54321', 'http://localhost:54321', 'none')
    display.discoveryReady()
    assert.equal(watcherTimers.length, 1, 'old parent installs the child bridge watcher')
    const timer = watcherTimers[0]
    assert.equal(clearedTimers.has(timer), false)
    process.emit('disconnect')
    assert.equal(clearedTimers.has(timer), true, 'disconnect clears the actual interval')
  })

  it('shutdown preserves replaced, partial, nonregular and reused-PID records', async () => {
    for (const replacement of ['foreign', 'partial', 'directory', 'reused', 'unreadable']) {
      const s = setup()
      await s.start()
      s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL })
      rmSync(conn())
      rmSync(pid())
      if (replacement === 'directory') {
        mkdirSync(conn())
        mkdirSync(pid())
      } else {
        const raw = replacement === 'partial' ? '{' : JSON.stringify({ pid: replacement === 'reused' ? process.pid : 45678 })
        writeFileSync(join(dir, 'replacement.json'), raw)
        renameSync(join(dir, 'replacement.json'), conn())
        writeFileSync(join(dir, 'replacement.pid'), replacement === 'partial' ? '123partial' : String(replacement === 'reused' ? process.pid : 45678))
        renameSync(join(dir, 'replacement.pid'), pid())
        if (replacement === 'unreadable') { chmodSync(conn(), 0); chmodSync(pid(), 0) }
      }
      await s.shutdown('SIGTERM')
      assert.equal(existsSync(conn()), true, replacement)
      assert.equal(existsSync(pid()), true, replacement)
      rmSync(conn(), { recursive: true })
      rmSync(pid(), { recursive: true })
    }
  })

  it('foreground shutdown and emergency cleanup remove only their own published PID', async () => {
    const deps = { wsServer: { broadcastShutdown() {}, async close() {} }, sessionManager: { serializeState() {}, destroyAll() {} }, exit() {}, logger: { info() {}, error() {} } }
    for (const owner of [process.pid, 45678]) {
      writeConnectionInfo({ pid: owner })
      await new ServerOrchestrator(deps).shutdown('SIGTERM')
      assert.equal(existsSync(conn()), owner !== process.pid)
      writeConnectionInfo({ pid: owner })
      await emergencyCleanupSync({ logger: { error() {} } })
      assert.equal(existsSync(conn()), owner !== process.pid)
    }
    writeFileSync(conn(), JSON.stringify({ pid: process.pid }))
    utimesSync(conn(), 1, 1) // a rewrite within one clock tick keeps the old time on Windows
    removeConnectionInfo(process.pid)
    assert.equal(existsSync(conn()), true, 'a matching PID without our publication is insufficient')
  })
})
