import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert'
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { Supervisor } from '../src/supervisor.js'

function createMockChild() {
  const child = new EventEmitter()
  child.stdout = new Readable({ read() {} })
  child.stderr = new Readable({ read() {} })
  child.send = mock.fn(() => {})
  child.kill = mock.fn(() => {})
  child.pid = Math.floor(Math.random() * 90000) + 10000

  child.simulateReady = () => {
    child.emit('message', { type: 'ready' })
  }
  child.simulateExit = (code = 0, signal = null) => {
    child.emit('exit', code, signal)
    child.stdout.push(null)
    child.stderr.push(null)
  }
  return child
}

function createMockTunnel() {
  const tunnel = new EventEmitter()
  tunnel.start = mock.fn(async () => ({
    wsUrl: 'wss://test-tunnel.example.com',
    httpUrl: 'https://test-tunnel.example.com',
  }))
  tunnel.stop = mock.fn(async () => {})
  return tunnel
}

class TestSupervisor extends Supervisor {
  constructor(config) {
    super(config)
    this._mockTunnel = createMockTunnel()
    this._mockChildren = []
    this._exitCalled = null
    this._rollbackResult = false
    this._preflight = async () => ({ ok: true })
  }

  _fork(_script, _args, _opts) {
    const child = createMockChild()
    this._mockChildren.push(child)
    return child
  }

  _createTunnel() { return this._mockTunnel }
  _waitForTunnel() { return Promise.resolve() }

  _exit(code) {
    this._exitCalled = code
    this._shuttingDown = true
    this.emit('test_exit', code)
  }

  _displayQr() {}
  _registerSignals() {}

  _rollbackToKnownGood() {
    return this._rollbackResult
  }

  get lastChild() {
    return this._mockChildren[this._mockChildren.length - 1]
  }
}

function createTestSupervisor(overrides = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-supervisor-cb-test-'))
  const config = {
    apiToken: 'test-token-123',
    port: 0,
    tunnel: 'quick',
    pidFilePath: join(tmpDir, 'supervisor.pid'),
    knownGoodFile: join(tmpDir, 'known-good-ref'),
    maxRestarts: 10,
    ...overrides,
  }
  const supervisor = new TestSupervisor(config)
  return { supervisor, tmpDir }
}

describe('Supervisor rollback circuit breaker', () => {
  let tmpDirs = []
  let supervisors = []
  let savedConfigDir

  beforeEach(() => {
    // Supervisor.start() calls writeConnectionInfo() which writes to
    // ~/.chroxy/connection.json unless CHROXY_CONFIG_DIR is set (#4633).
    // Point it at a tmp dir so the sandbox guard doesn't fire and the
    // developer's real connection.json isn't clobbered.
    const cfgDir = mkdtempSync(join(tmpdir(), 'chroxy-supervisor-cb-cfg-'))
    tmpDirs.push(cfgDir)
    savedConfigDir = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = cfgDir
  })

  afterEach(() => {
    for (const s of supervisors) {
      s._shuttingDown = true
      clearTimeout(s._deployAttempt?.stableTimer)
      s._legacyDiscoveryWatcher?.()
      if (s._heartbeatInterval) clearInterval(s._heartbeatInterval)
      if (s._restartTimer) clearTimeout(s._restartTimer)
      s._stopStandbyServer()
    }
    supervisors = []
    for (const dir of tmpDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
    tmpDirs = []
    if (savedConfigDir === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedConfigDir
  })

  function setup(overrides) {
    const result = createTestSupervisor(overrides)
    tmpDirs.push(result.tmpDir)
    supervisors.push(result.supervisor)
    return result
  }

  it('exits process when deploy rollback fails', async () => {
    const { supervisor } = setup()
    await supervisor.start()

    // Accept a deploy and retire its old child.
    supervisor.lastChild.simulateReady()
    await supervisor.restartChild()
    supervisor.lastChild.simulateExit(0, 'SIGTERM')
    supervisor.startChild()

    // Simulate 3 replacement crashes during validation (MAX_DEPLOY_FAILURES = 3)
    // Rollback is configured to fail
    supervisor._rollbackResult = false

    for (let i = 0; i < 3; i++) {
      const child = supervisor.lastChild
      child.simulateExit(1)
      if (i < 2) {
        // After first two crashes, supervisor restarts child — wait for timer
        await new Promise(r => setTimeout(r, 50))
        // Manually trigger startChild since timers may not fire in test
        if (!supervisor._shuttingDown && !supervisor._child) {
          supervisor.startChild()
        }
      }
    }

    assert.strictEqual(supervisor._exitCalled, 1, 'process.exit(1) should be called when rollback fails')
  })

  it('allows restart when deploy rollback succeeds', async () => {
    const { supervisor } = setup()
    await supervisor.start()

    supervisor.lastChild.simulateReady()
    await supervisor.restartChild()
    supervisor.lastChild.simulateExit(0, 'SIGTERM')
    supervisor.startChild()
    supervisor._rollbackResult = true

    // Simulate 3 replacement crashes to trigger rollback
    for (let i = 0; i < 3; i++) {
      const child = supervisor.lastChild
      child.simulateExit(1)
      if (i < 2) {
        await new Promise(r => setTimeout(r, 50))
        if (!supervisor._shuttingDown && !supervisor._child) {
          supervisor.startChild()
        }
      }
    }

    assert.strictEqual(supervisor._exitCalled, null, 'process.exit should NOT be called when rollback succeeds')
    // After successful rollback, deploy failure count is reset
    assert.strictEqual(supervisor._deployAttempt, null, 'deploy failure count should be reset after successful rollback')
    // A restart timer should be scheduled (startChild via setTimeout(2000))
    assert.ok(supervisor._restartTimer !== null, 'a restart timer should be scheduled after successful rollback')
    assert.strictEqual(supervisor._restartDelayMs, 2000, 'restart delay should be 2000ms after rollback')
  })

  for (const ready of [false, true]) {
    it(`stops at the ordinary restart limit when there is no earlier version (${ready ? 'crashing after' : 'before'} ready)`, async () => {
      const { supervisor } = setup({ maxRestarts: 5 })
      supervisor._rollbackToKnownGood = Supervisor.prototype._rollbackToKnownGood
      let down = 0
      supervisor._serveTerminalDown = () => { down++ }
      supervisor._sendPushNotification = async () => {}
      await supervisor.start()

      supervisor.lastChild.simulateReady()
      await supervisor.restartChild()
      supervisor.lastChild.simulateExit(0, 'SIGTERM')
      let crashes = 0
      while (!down && crashes < 12) {
        clearTimeout(supervisor._restartTimer)
        supervisor._restartTimer = null
        supervisor.startChild()
        if (ready) supervisor.lastChild.simulateReady()
        supervisor.lastChild.simulateExit(1)
        crashes++
        await new Promise(r => setTimeout(r, 20))
        if (!down) assert.ok(supervisor._restartTimer, `another start must follow crash ${crashes}`)
      }

      assert.strictEqual(down, 1, 'the supervisor must report that the server is down')
      assert.ok(crashes > 3 && crashes <= 6, `stopped after ${crashes} crashes`)
      assert.strictEqual(supervisor._exitCalled, null)
    })
  }

  it('forgets the crashes once the version stays up', async () => {
    const { supervisor } = setup({ maxRestarts: 5 })
    supervisor._rollbackToKnownGood = Supervisor.prototype._rollbackToKnownGood
    await supervisor.start()
    supervisor.lastChild.simulateReady()
    await supervisor.restartChild()
    supervisor.lastChild.simulateExit(0, 'SIGTERM')
    for (let i = 0; i < 3; i++) {
      clearTimeout(supervisor._restartTimer)
      supervisor.startChild()
      supervisor.lastChild.simulateExit(1)
      await new Promise(r => setTimeout(r, 20))
    }
    clearTimeout(supervisor._restartTimer)
    supervisor.startChild()
    const deployAttempt = supervisor._deployAttempt
    assert.strictEqual(deployAttempt.noEarlierVersion, true)
    supervisor.lastChild.simulateReady()
    deployAttempt.stableTimer._onTimeout()
    assert.strictEqual(supervisor._deployAttempt, null)
  })
})
