import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert'
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createServer as createNetServer } from 'net'
import { Supervisor, isConnectBlockTokenLine } from '../src/supervisor.js'
import { StartupDisplay, NON_TERMINAL_PAIRING_NOTE, supervisorReportsTerminal } from '../src/server-cli/startup-display.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { DISCOVERY_PROTOCOL } from '../src/discovery-publisher.js'

// A process.stdout.write stand-in that captures string writes and passes
// anything else (the test runner's own report stream) through, so no test
// result is lost while a test captures stdout. Forwarded calls keep their
// encoding/callback arguments; a swallowed string write still honours its
// callback.
function stringWritesInto(chunks) {
  const original = process.stdout.write
  return function (chunk, ...rest) {
    if (typeof chunk === 'string') {
      chunks.push(chunk)
      const cb = rest.find((a) => typeof a === 'function')
      if (cb) process.nextTick(cb)
      return true
    }
    return original.call(this, chunk, ...rest)
  }
}

// The Node test runner reports a test file's results to its parent as framed
// binary messages on this process's stdout and recovers them by scanning the
// stream, so any text the code under test writes there can land inside a
// frame and make the parent fail the whole file with "Unable to deserialize
// cloned data" (#9976). The supervisor prints its banner, connect block and
// log lines straight to process.stdout, so every test in this file runs with
// string writes swallowed (non-string runner frames still pass through);
// tests that assert on output install their own capture on top.
function quietStdout() {
  const original = process.stdout.write
  process.stdout.write = stringWritesInto({ push() {} })
  return () => { process.stdout.write = original }
}

// Bind without a host arg so these probes match how the supervisor's standby
// server binds (`listen(port)` → the unspecified address), otherwise an
// IPv4-vs-IPv6/dual-stack mismatch makes the EADDRINUSE check flaky.

/** Bind an ephemeral port, read it, release it — a free port for a test. */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.on('error', reject)
    srv.listen(0, () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** Try to listen on a port; resolve with the error code (or null on success). */
function tryListen(port) {
  return new Promise((resolve) => {
    const srv = createNetServer()
    srv.on('error', (err) => resolve(err.code))
    srv.listen(port, () => srv.close(() => resolve(null)))
  })
}

/**
 * Create a mock child process (EventEmitter with send/kill/stdout/stderr).
 * Call mockChild.simulateReady() to send the IPC 'ready' message.
 * Call mockChild.simulateExit(code, signal) to simulate process exit.
 */
function createMockChild(apiToken) {
  const child = new EventEmitter()
  child.stdout = new Readable({ read() {} })
  child.stderr = new Readable({ read() {} })
  child.send = mock.fn(() => {})
  child.kill = mock.fn(() => {})
  child.pid = Math.floor(Math.random() * 90000) + 10000

  child.simulateReady = () => {
    child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken } })
  }
  child.simulateExit = (code = 0, signal = null) => {
    child.emit('exit', code, signal)
    child.stdout.push(null)
    child.stderr.push(null)
  }
  child.simulateDrainComplete = () => {
    child.emit('message', { type: 'drain_complete' })
  }

  return child
}

/** Create a mock tunnel (EventEmitter with start/stop) */
function createMockTunnel() {
  const tunnel = new EventEmitter()
  tunnel.start = mock.fn(async () => ({
    wsUrl: 'wss://test-tunnel.example.com',
    httpUrl: 'https://test-tunnel.example.com',
  }))
  tunnel.stop = mock.fn(async () => {})
  return tunnel
}

/**
 * TestSupervisor: overrides all external dependencies for isolated testing.
 * Never spawns real child processes, tunnels, or registers signal handlers.
 */
class TestSupervisor extends Supervisor {
  constructor(config) {
    super(config)
    this._mockTunnel = createMockTunnel()
    this._mockChildren = []
    this._lastForkOpts = null
    this._exitCalled = null
    this._rollbackCalls = []
    this._rollbackResult = false
    this._pushCalls = []
    this._pushShouldThrow = false
    this._preflight = async () => ({ ok: true })
  }

  _fork(script, args, opts) {
    this._lastForkOpts = opts
    const child = createMockChild(opts.env.API_TOKEN)
    this._mockChildren.push(child)
    return child
  }

  _createTunnel() {
    return this._mockTunnel
  }

  _waitForTunnel() {
    return Promise.resolve()
  }

  _exit(code) {
    this._exitCalled = code
    this.emit('test_exit', code)
  }

  _displayQr() {
    // No-op in tests
  }

  _registerSignals() {
    // No-op: don't register process signal handlers in tests
  }

  _rollbackToKnownGood() {
    this._rollbackCalls.push(Date.now())
    return this._rollbackResult
  }

  async _sendPushNotification(category, title, body) {
    this._pushCalls.push({ category, title, body })
    if (this._pushShouldThrow) {
      throw new Error('push send failed')
    }
  }

  /** Get the most recently spawned mock child */
  get lastChild() {
    return this._mockChildren[this._mockChildren.length - 1]
  }
}

function createTestSupervisor(overrides = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-supervisor-test-'))
  const config = {
    apiToken: 'test-token-123',
    port: 0, // unused in tests since we mock everything
    tunnel: 'quick',
    pidFilePath: join(tmpDir, 'supervisor.pid'),
    knownGoodFile: join(tmpDir, 'known-good-ref'),
    maxRestarts: overrides.maxRestarts ?? 3, // low for fast tests
    // #6022: default the terminal-down grace to 0 so give-up tests exit on the
    // next tick (preserving the prior exit-immediately timing). Tests that
    // assert the terminal-down signal set their own grace.
    terminalDownGraceMs: overrides.terminalDownGraceMs ?? 0,
    ...overrides,
  }

  const supervisor = new TestSupervisor(config)
  return { supervisor, tmpDir, config }
}

describe('Supervisor', () => {
  let tmpDirs = []
  let supervisors = []
  let savedConfigDir
  let restoreStdout

  beforeEach(() => {
    restoreStdout = quietStdout()
    // Supervisor.start() calls writeConnectionInfo() which writes to
    // ~/.chroxy/connection.json unless CHROXY_CONFIG_DIR is set (#4633).
    // Point it at a tmp dir so the sandbox guard doesn't fire and the
    // developer's real connection.json isn't clobbered.
    const cfgDir = mkdtempSync(join(tmpdir(), 'chroxy-supervisor-cfg-'))
    tmpDirs.push(cfgDir)
    savedConfigDir = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = cfgDir
  })

  afterEach(() => {
    mock.restoreAll()
    restoreStdout()
    // Force all supervisors into shutdown state to prevent lingering timers
    for (const s of supervisors) {
      s._shuttingDown = true
      s._legacyDiscoveryWatcher?.()
      if (s._heartbeatInterval) clearInterval(s._heartbeatInterval)
      // Clear child validation and restart timers when a test keeps its child alive.
      clearTimeout(s._deployAttempt?.stableTimer)
      clearTimeout(s._restartTimer)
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

  describe('start() and startChild()', () => {
    it('starts tunnel and spawns first child', async () => {
      const { supervisor } = setup()
      await supervisor.start()

      assert.equal(supervisor._mockTunnel.start.mock.callCount(), 1)
      assert.equal(supervisor._mockChildren.length, 1)
      assert.equal(supervisor._currentWsUrl, 'wss://test-tunnel.example.com')

      // Cleanup
      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })

    it('#6641: degrades to local/LAN instead of exiting when the tunnel is not routable', async () => {
      const { supervisor } = setup()
      const err = new Error('Tunnel failed to become routable after 20 attempts (108s). Last failure: HTTP 404.')
      err.code = 'TUNNEL_NOT_ROUTABLE'
      supervisor._waitForTunnel = () => Promise.reject(err)

      const chunks = []
      mock.method(process.stdout, 'write', stringWritesInto(chunks))
      try {
        await supervisor.start()
        supervisor.lastChild.simulateReady()
      } finally {
        mock.restoreAll()
        supervisor._shuttingDown = true
        if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      }
      const output = chunks.join('')

      // The daemon must NOT exit and MUST fork the child so local + LAN work.
      assert.equal(supervisor._exitCalled, null, 'should not exit on a not-routable tunnel')
      assert.equal(supervisor._mockChildren.length, 1, 'child (local server) should still start')
      // cloudflared is kept alive so it can recover — NOT stopped here.
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 0, 'cloudflared should stay up')
      assert.equal(supervisor._tunnelDegraded, true)
      // No QR to a dead endpoint; degraded local/LAN banner instead.
      assert.doesNotMatch(output, /Scan this QR/, 'no QR when the tunnel is not routable')
      assert.match(output, /local\/LAN only/, 'shows the degraded local/LAN banner')
      // #6641 review: must NOT promise auto-advertised remote access (it never
      // happens for an alive-but-unroutable tunnel) — give actionable guidance.
      assert.doesNotMatch(output, /will be advertised/i, 'no false auto-advertise promise')
      assert.match(output, /--tunnel named|restart/i, 'gives actionable remote-access guidance')
      // Degraded connection.json must NOT carry a dead public URL — the dashboard
      // /qr route falls back to connectionUrl and would otherwise resurface a
      // dead QR in the modal.
      const connInfo = JSON.parse(readFileSync(join(process.env.CHROXY_CONFIG_DIR, 'connection.json'), 'utf-8'))
      assert.equal(connInfo.connectionUrl, null, 'degraded connection.json omits the public connectionUrl')
      assert.equal(connInfo.wsUrl, null, 'degraded connection.json omits the public wsUrl')
      assert.equal(connInfo.tunnelDegraded, true)
      assert.equal(connInfo.port, supervisor._port, 'local port is still written for loopback CLIs')
    })

    // The connect QR carries the token in its URL. Render the REAL QR here and
    // capture stdout: block characters in the output mean a QR was written.
    // Only string writes are captured; anything else (the test runner's own
    // report stream) is passed through so no result is lost while capturing.
    function captureStdout(chunks) {
      mock.method(process.stdout, 'write', stringWritesInto(chunks))
    }
    async function startCapturingStdout(supervisor) {
      supervisor._displayQr = Supervisor.prototype._displayQr
      const chunks = []
      captureStdout(chunks)
      try {
        await supervisor.start()
        supervisor.lastChild.simulateReady()
        await new Promise(resolve => setTimeout(resolve, 50))
      } finally {
        mock.restoreAll()
      }
      return { chunks, output: () => chunks.join('') }
    }
    const QR_BLOCKS = /[\u2580\u2584\u2588]/

    it('writes no connect QR when stdout is not a terminal, and says where to pair instead', async () => {
      const { supervisor } = setup()
      supervisor._stdoutIsTerminal = () => false
      const { output } = await startCapturingStdout(supervisor)
      supervisor._shuttingDown = true
      if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      assert.doesNotMatch(output(), QR_BLOCKS, 'no QR block characters on non-terminal stdout')
      assert.doesNotMatch(output(), /Scan this QR/)
      assert.ok(!output().includes('test-token-123'), 'the token is not written')
      assert.ok(output().includes(NON_TERMINAL_PAIRING_NOTE), 'names the pair-code command instead')
      assert.match(output(), /URL: {3}wss:\/\/test-tunnel\.example\.com/, 'the manual connect block is still shown')
      assert.equal(supervisor._mockChildren.length, 1, 'the child still starts')
    })

    it('writes no connect QR for a recovered tunnel URL when stdout is not a terminal', async () => {
      const { supervisor } = setup()
      supervisor._stdoutIsTerminal = () => false
      await startCapturingStdout(supervisor)
      const chunks = []
      captureStdout(chunks)
      try {
        supervisor._mockTunnel.emit('tunnel_recovered', {
          httpUrl: 'https://new.example.com', wsUrl: 'wss://new.example.com', attempt: 1,
        })
        // The handler is async (QR rendering included): wait for the line it
        // writes after the QR, so the whole block is captured.
        for (let i = 0; i < 100 && !chunks.join('').includes('URL:   wss://new.example.com'); i++) {
          await new Promise((r) => setTimeout(r, 20))
        }
      } finally {
        mock.restoreAll()
        supervisor._shuttingDown = true
        if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      }
      const output = chunks.join('')
      assert.match(output, /New tunnel URL/, 'the recovery block was written')
      assert.ok(output.includes('URL:   wss://new.example.com'), 'the whole recovery block was captured')
      assert.doesNotMatch(output, QR_BLOCKS, 'no QR block characters on non-terminal stdout')
      assert.ok(!output.includes('test-token-123'), 'the token is not written')
    })

    it('masks a short token completely and writes no URL credentials when stdout is not a terminal', async () => {
      const { supervisor } = setup({ apiToken: 'abc123' })
      supervisor._stdoutIsTerminal = () => false
      supervisor._mockTunnel.start = mock.fn(async () => ({
        wsUrl: 'wss://user:pw@host.example:1/x?token=SYNTHETIC#f',
        httpUrl: 'https://user:pw@host.example:1/x?token=SYNTHETIC#f',
      }))
      const { output } = await startCapturingStdout(supervisor)
      supervisor._shuttingDown = true
      if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      assert.ok(!output().includes('abc123'), 'the short token is not written')
      assert.match(output(), /Token: \*{8}/)
      assert.ok(output().includes('URL:   wss://host.example:1/x\n'), 'scheme, host, port and path only')
      assert.ok(output().includes('Dashboard: https://host.example:1/x/dashboard'))
      for (const part of ['user:pw', 'SYNTHETIC', '#f']) assert.ok(!output().includes(part), `no ${part}`)
    })

    it('CONTROL: still shows the connect QR on an interactive terminal', async () => {
      const { supervisor } = setup()
      supervisor._stdoutIsTerminal = () => true
      const { output } = await startCapturingStdout(supervisor)
      supervisor._shuttingDown = true
      if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      assert.match(output(), /Scan this QR/)
      assert.match(output(), QR_BLOCKS)
    })

    it('#6641: still aborts (stops cloudflared + exits) on a non-routability tunnel error', async () => {
      const { supervisor } = setup()
      supervisor._waitForTunnel = () => Promise.reject(new Error('boom: unexpected tunnel failure'))

      await supervisor.start()

      assert.equal(supervisor._exitCalled, 1, 'a non-TUNNEL_NOT_ROUTABLE error still fails boot')
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 1, 'cloudflared is stopped on hard boot failure')
      assert.equal(supervisor._mockChildren.length, 0, 'no child forked on hard boot failure')

      supervisor._shuttingDown = true
      if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
    })

    it('writes PID file only after ready', async () => {
      const { supervisor, config } = setup()
      await supervisor.start()

      assert.equal(existsSync(config.pidFilePath), false)
      supervisor.lastChild.simulateReady()
      assert.ok(existsSync(config.pidFilePath))
      const pidContent = readFileSync(config.pidFilePath, 'utf-8')
      assert.equal(pidContent, String(process.pid))

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })

    it('masks API token in startup output (#1913)', async () => {
      const { supervisor } = setup({ apiToken: 'abcdef1234567890fulltoken' })
      const chunks = []
      mock.method(process.stdout, 'write', stringWritesInto(chunks))
      try {
        await supervisor.start()
        supervisor.lastChild.simulateReady()
        await new Promise(resolve => setImmediate(resolve))
      } finally {
        mock.restoreAll()
      }
      const output = chunks.join('')

      assert.ok(output.includes('Token:'), 'Should print a Token: line')
      const tokenLine = output.split('\n').find(l => l.includes('Token:'))
      assert.ok(!tokenLine.includes('abcdef1234567890fulltoken'), 'Token should be masked')
      assert.ok(tokenLine.includes('abcd'), 'Should show prefix')
      assert.ok(tokenLine.includes('...'), 'Should contain ellipsis')

      assert.ok(output.includes('Dashboard:'), 'Should print a Dashboard: line')
      const dashboardLine = (output.split('\n').find((line) => line.includes('Dashboard:')) ?? '')
      assert.ok(!dashboardLine.includes('abcdef1234567890fulltoken'), 'Dashboard URL should not contain token')
      assert.ok(dashboardLine.includes('/dashboard'), 'Dashboard URL should end at /dashboard path')

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })

    // #6566: under supervision the child prints the real token in its connect-block
    // when --show-token is set, but that stdout line is re-logged through the
    // redacting logger — scrubbing it back to [REDACTED] on the way to the
    // operator's terminal. Push a connect-block line through the child's stdout
    // (a distinct token so the supervisor's own masked banner can't interfere) and
    // inspect what reaches process.stdout.
    async function driveChildLine(showToken, line, { terminal = true } = {}) {
      const { supervisor } = setup(showToken ? { showToken: true } : {})
      supervisor._stdoutIsTerminal = () => terminal
      const chunks = []
      mock.method(process.stdout, 'write', stringWritesInto(chunks))
      try {
        await supervisor.start()
        supervisor.lastChild.stdout.push(line + '\n')
        await new Promise((r) => setImmediate(r))
        await new Promise((r) => setImmediate(r))
      } finally {
        mock.restoreAll()
        supervisor._shuttingDown = true
        if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      }
      return chunks.join('')
    }

    it('#6566: --show-token reveals the real token in the terminal under supervision', async () => {
      const out = await driveChildLine(true, '   Token: SHOWTOKEN-SECRET-123')
      assert.match(out, /SHOWTOKEN-SECRET-123/, 'the real token reaches the terminal under --show-token')
      assert.doesNotMatch(out, /Token: \[REDACTED\]/, 'the connect-block Token line is not scrubbed')
    })

    it('#6566: --show-token reveals the full ?token= dashboard URL under supervision', async () => {
      const out = await driveChildLine(true, '   Dashboard: http://host:8765/dashboard?token=SHOWTOKEN-SECRET-123')
      assert.match(out, /\?token=SHOWTOKEN-SECRET-123/, 'the full ?token= URL reaches the terminal')
    })

    it('#6566: still redacts the token WITHOUT --show-token (default supervised path)', async () => {
      const out = await driveChildLine(false, '   Token: SHOWTOKEN-SECRET-123')
      assert.doesNotMatch(out, /SHOWTOKEN-SECRET-123/, 'the token is redacted when the flag is off')
      assert.match(out, /\[REDACTED\]/, 'the redacting logger still scrubs the token to disk + terminal')
    })

    it('--show-token does not write the child\'s token lines raw when stdout is not a terminal', async () => {
      const tokenLine = await driveChildLine(true, '   Token: SHOWTOKEN-SECRET-123', { terminal: false })
      assert.doesNotMatch(tokenLine, /SHOWTOKEN-SECRET-123/)
      const dashLine = await driveChildLine(true, '   Dashboard: http://host:8765/dashboard?token=SHOWTOKEN-SECRET-123', { terminal: false })
      assert.doesNotMatch(dashLine, /SHOWTOKEN-SECRET-123/)
    })

    // The child's REAL startup output (StartupDisplay, as the supervised child
    // renders it) pushed through the child's stdout pipe while the supervisor's
    // own stdout is not a terminal. Neither the captured stdout nor any logger line
    // may carry a QR, the pairing id or the API token.
    it('a supervised child\'s real startup output reaches neither stdout nor the log with a QR or a secret', async () => {
      const childToken = 'CHILD-TOKEN-SECRET-456'
      const pairingSecret = 'PAIRSECRET-9f3e'
      // The child's environment exactly as this supervisor (not on a terminal)
      // builds it, with a stale "terminal" value inherited from the parent env.
      const inherited = process.env.CHROXY_SUPERVISOR_STDOUT_TTY
      let childEnv
      try {
        process.env.CHROXY_SUPERVISOR_STDOUT_TTY = '1'
        const probe = setup({ showToken: true })
        probe.supervisor._stdoutIsTerminal = () => false
        probe.supervisor.startChild()
        childEnv = probe.supervisor._lastForkOpts.env
      } finally {
        if (inherited === undefined) delete process.env.CHROXY_SUPERVISOR_STDOUT_TTY
        else process.env.CHROXY_SUPERVISOR_STDOUT_TTY = inherited
      }
      assert.equal(childEnv.CHROXY_SUPERVISOR_STDOUT_TTY, '0', 'the supervisor overrides an inherited value')
      const pm = new EventEmitter()
      pm.setWsUrl = () => {}
      pm.refresh = () => {}
      Object.defineProperty(pm, 'currentPairingUrl', { get: () => `chroxy://localhost:8765?pair=${pairingSecret}` })
      const childOut = []
      const display = new StartupDisplay({
        pairingManager: pm,
        tokenManager: null,
        apiToken: childToken,
        // showToken as loaded by the child from a config file, which the
        // supervisor's environment cannot clear.
        showToken: true,
        logger: { info: () => {} },
        writeConnectionInfo: () => {},
        supervised: childEnv.CHROXY_SUPERVISED === '1',
        supervisorTerminal: supervisorReportsTerminal(childEnv, true),
        isTerminal: () => false,
      })
      const origLog = console.log
      console.log = (...a) => childOut.push(a.join(' ') + '\n')
      const origWrite = process.stdout.write
      process.stdout.write = stringWritesInto(childOut)
      try {
        await display.displayQr('ws://localhost:8765', 'http://localhost:8765', 'none')
      } finally {
        console.log = origLog
        process.stdout.write = origWrite
      }
      const childText = childOut.join('')
      assert.match(childText, /Server ready/, 'the child rendered its startup block')
      assert.ok(!childText.includes(childToken), 'the child itself writes no full token into the pipe')

      const { supervisor } = setup({ showToken: true })
      supervisor._stdoutIsTerminal = () => false
      supervisor._displayQr = Supervisor.prototype._displayQr
      const logLines = []
      const listener = (entry) => logLines.push(entry.message)
      addLogListener(listener)
      const chunks = []
      captureStdout(chunks)
      try {
        await supervisor.start()
        supervisor.lastChild.stdout.push(childText)
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
      } finally {
        mock.restoreAll()
        removeLogListener(listener)
        supervisor._shuttingDown = true
        if (supervisor._heartbeatInterval) clearInterval(supervisor._heartbeatInterval)
      }
      const everything = chunks.join('') + '\n' + logLines.join('\n')
      assert.ok(logLines.some((l) => l.includes('[child:out]') && l.includes('Server ready')), 'the child output was relayed')
      assert.doesNotMatch(everything, QR_BLOCKS, 'no QR block characters')
      assert.ok(!everything.includes(childToken), 'no child API token')
      assert.ok(!everything.includes('test-token-123'), 'no supervisor API token')
      assert.ok(!everything.includes(pairingSecret), 'no pairing id')
      assert.doesNotMatch(everything, /chroxy:\/\/[^\s]*token=/, 'no token-bearing connect URL')
    })

    it('#6566: isConnectBlockTokenLine matches only the connect-block token lines', () => {
      assert.equal(isConnectBlockTokenLine('   Token: abc123'), true)
      assert.equal(isConnectBlockTokenLine('   Dashboard: http://h/dashboard?token=abc123'), true)
      assert.equal(isConnectBlockTokenLine('some log line mentioning a token in prose'), false)
      assert.equal(isConnectBlockTokenLine('   URL:   ws://host:8765'), false)
    })

    it('exits when no API token configured', async () => {
      const { supervisor } = setup({ apiToken: undefined })
      supervisor._hasStartupToken = false
      await supervisor.start()

      assert.equal(supervisor._exitCalled, 1)
    })
  })

  describe('child ready', () => {
    it('resets restart count on child ready', async () => {
      const { supervisor } = setup()
      supervisor._restartCount = 5
      supervisor._metrics.consecutiveRestarts = 5

      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      assert.equal(supervisor._restartCount, 0)
      assert.equal(supervisor._metrics.consecutiveRestarts, 0)
      assert.equal(supervisor._childReady, true)
    })

    it('emits child_ready event', async () => {
      const { supervisor } = setup()
      let readyFired = false
      supervisor.on('child_ready', () => { readyFired = true })

      supervisor.startChild()
      supervisor.lastChild.simulateReady()

      assert.ok(readyFired)
    })
  })

  describe('child crash and restart', () => {
    it('restarts child after crash with backoff', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const firstChild = supervisor.lastChild

      assert.equal(supervisor._mockChildren.length, 1)

      // Simulate crash
      firstChild.simulateExit(1, null)

      assert.equal(supervisor._restartCount, 1)
      assert.equal(supervisor._metrics.totalRestarts, 1)
      assert.deepStrictEqual(supervisor._metrics.lastExitReason, { code: 1, signal: null })

      // Verify backoff was computed correctly (first restart uses RESTART_BACKOFFS[0] = 2000ms)
      assert.equal(supervisor._metrics.lastBackoffMs, 2000)

      // Child restart happens on setTimeout — verify state is correct
      assert.equal(supervisor._child, null)
      assert.equal(supervisor._childReady, false)
    })

    // Regression: the standby health server that runs while the child is down
    // binds `this._port`. Before the fix, it kept listening when the next child
    // forked, so the child hit EADDRINUSE, exited before `ready`, and the
    // `_stopStandbyServer()` on `ready` never ran — every restart hit the same
    // EADDRINUSE until the cap, bricking the daemon. startChild() must free the
    // port BEFORE forking. Uses a REAL listening socket so a mocked fork can't
    // hide the port conflict.
    it('frees the standby port before forking the replacement child (no EADDRINUSE crash-loop)', async () => {
      const port = await findFreePort()
      const { supervisor } = setup({ port })

      // Stand up a real standby health server, as the crash path does. Keep a
      // handle to the server object — _stopStandbyServer() nulls the field, but
      // we still need to observe its 'close' to prove the port is released.
      supervisor._startStandbyServer()
      const standby = supervisor._standbyServer
      await new Promise((resolve) => standby.once('listening', resolve))

      // Sanity: the standby genuinely holds the port (real-listener check) — a
      // fresh listener on it must fail, mirroring what the forked child sees.
      assert.equal(await tryListen(port), 'EADDRINUSE')

      // Capture the standby state at the moment the child would fork.
      let standbyAtForkTime = 'unset'
      const realFork = supervisor._fork.bind(supervisor)
      supervisor._fork = (script, args, opts) => {
        standbyAtForkTime = supervisor._standbyServer
        return realFork(script, args, opts)
      }

      supervisor.startChild()

      // startChild() must stop the standby before forking.
      assert.equal(standbyAtForkTime, null, 'standby server must be stopped before the replacement child forks')

      // …and the stop must ACTUALLY release the port, not just null the field:
      // once the standby socket finishes closing, the port is bindable again
      // (server.close() releases the listening socket; the real child cannot
      // call listen() before this tick — it is a separate forked process that
      // must spawn + init Node + load modules first, far longer than one loop
      // tick). This closes the "test passes while the port is still bound" gap.
      await new Promise((resolve) => standby.once('close', resolve))
      assert.equal(await tryListen(port), null, 'standby close must release the port for the child to bind')

      // No pending restart timer to leak into other tests.
      if (supervisor._restartTimer) { clearTimeout(supervisor._restartTimer); supervisor._restartTimer = null }
    })

    it('emits child_exit event on crash', async () => {
      const { supervisor } = setup()
      let exitEvent = null
      supervisor.on('child_exit', (ev) => { exitEvent = ev })

      supervisor.startChild()
      supervisor.lastChild.simulateExit(1, 'SIGKILL')

      assert.deepStrictEqual(exitEvent, { code: 1, signal: 'SIGKILL' })
    })

    it('emits max_restarts_exceeded when limit hit', async () => {
      const { supervisor } = setup({ maxRestarts: 1 })
      let maxExceeded = false
      supervisor.on('max_restarts_exceeded', () => { maxExceeded = true })

      supervisor.startChild()
      supervisor.lastChild.simulateExit(1, null)

      // restartCount is now 1, which is not > maxRestarts (1)
      assert.equal(maxExceeded, false)

      // Clear the pending restart timer from the first crash before manually
      // triggering the second crash — prevents the timer from firing during the
      // test and spawning unexpected extra mock children.
      if (supervisor._restartTimer) { clearTimeout(supervisor._restartTimer); supervisor._restartTimer = null }

      // Manually start and crash again (simulating the setTimeout restart)
      // The exit handler is async (push notification), so await the test_exit event
      supervisor.startChild()
      await new Promise((resolve) => {
        supervisor.once('test_exit', resolve)
        supervisor.lastChild.simulateExit(1, null)
      })

      // restartCount is now 2, which IS > maxRestarts (1)
      assert.ok(maxExceeded)
      assert.equal(supervisor._exitCalled, 1)
    })

    it('sends push notification before exiting after max restarts', async () => {
      const { supervisor } = setup({ maxRestarts: 1 })

      supervisor.startChild()
      supervisor.lastChild.simulateExit(1, null)

      // First crash: restartCount=1, not yet > maxRestarts(1) — no push
      assert.equal(supervisor._pushCalls.length, 0)

      // Clear the pending restart timer before manually triggering the second crash
      if (supervisor._restartTimer) { clearTimeout(supervisor._restartTimer); supervisor._restartTimer = null }

      // Second crash via manual startChild (simulates the setTimeout restart)
      supervisor.startChild()

      // Wait for async exit handler to complete
      await new Promise((resolve) => {
        supervisor.once('test_exit', resolve)
        supervisor.lastChild.simulateExit(1, null)
      })

      assert.equal(supervisor._pushCalls.length, 1)
      assert.equal(supervisor._pushCalls[0].category, 'activity_error')
      assert.ok(supervisor._pushCalls[0].title.length > 0, 'title should be non-empty')
      assert.ok(supervisor._pushCalls[0].body.length > 0, 'body should be non-empty')
      assert.equal(supervisor._exitCalled, 1)
    })

    it('exits cleanly even if push notification fails', async () => {
      const { supervisor } = setup({ maxRestarts: 1 })
      supervisor._pushShouldThrow = true

      supervisor.startChild()
      supervisor.lastChild.simulateExit(1, null)

      if (supervisor._restartTimer) { clearTimeout(supervisor._restartTimer); supervisor._restartTimer = null }

      supervisor.startChild()

      await new Promise((resolve) => {
        supervisor.once('test_exit', resolve)
        supervisor.lastChild.simulateExit(1, null)
      })

      // Should still exit even though push threw
      assert.equal(supervisor._exitCalled, 1)
    })

    it('does not start child when shutting down', () => {
      const { supervisor } = setup()
      supervisor._shuttingDown = true

      supervisor.startChild()

      assert.equal(supervisor._mockChildren.length, 0)
    })
  })

  describe('max restart enforcement', () => {
    /**
     * Helper: crash the current child N times without triggering the automatic
     * restart timer. Between crashes we manually call startChild() to simulate
     * what the timer would do, and we clear any pending timer immediately so it
     * cannot fire and create unexpected extra mock children.
     */
    async function crashNTimes(supervisor, n, { waitForExit = false } = {}) {
      for (let i = 0; i < n; i++) {
        const isLast = i === n - 1
        supervisor.startChild()
        const child = supervisor.lastChild

        if (isLast && waitForExit) {
          // The exit handler is async (push notification) — await test_exit so
          // the promise resolves only after _exit() has been called.
          await new Promise((resolve) => {
            supervisor.once('test_exit', resolve)
            child.simulateExit(1, null)
          })
        } else {
          child.simulateExit(1, null)
          // Cancel any restart timer queued by this crash so subsequent manual
          // startChild() calls are the sole source of new children.
          if (supervisor._restartTimer) {
            clearTimeout(supervisor._restartTimer)
            supervisor._restartTimer = null
          }
        }
      }
    }

    it('exits after exactly maxRestarts crashes', async () => {
      // maxRestarts=3: exits when restartCount becomes 4 (> 3).
      // Crash sequence: crash#1 → restartCount=1, crash#2 → 2, crash#3 → 3,
      // crash#4 → 4 > 3 → exit.
      const { supervisor } = setup({ maxRestarts: 3 })
      let exitCount = 0
      supervisor.on('test_exit', () => { exitCount++ })

      // First 3 crashes: restartCount goes 1, 2, 3 — should NOT exit yet
      await crashNTimes(supervisor, 3)
      assert.equal(supervisor._exitCalled, null, 'should not exit before max is exceeded')
      assert.equal(supervisor._restartCount, 3)

      // 4th crash: restartCount becomes 4 > maxRestarts(3) → exit
      await crashNTimes(supervisor, 1, { waitForExit: true })

      assert.equal(supervisor._exitCalled, 1, 'should exit with code 1')
      assert.equal(exitCount, 1, 'exit should be called exactly once')
    })

    it('records exactly maxRestarts restart attempts before exiting', async () => {
      const maxRestarts = 3
      const { supervisor } = setup({ maxRestarts })

      // Drive all crashes: 3 that survive + 1 that triggers exit
      await crashNTimes(supervisor, maxRestarts)
      assert.equal(supervisor._restartCount, maxRestarts, 'restart count should equal maxRestarts before the fatal crash')

      // One more crash should push restartCount over the limit
      await crashNTimes(supervisor, 1, { waitForExit: true })

      assert.equal(supervisor._restartCount, maxRestarts + 1, 'final restart count should be maxRestarts + 1')
      assert.equal(supervisor._metrics.totalRestarts, maxRestarts + 1, 'metrics.totalRestarts should match')
      assert.equal(supervisor._exitCalled, 1)
    })

    it('does not exit before maxRestarts is reached', async () => {
      const maxRestarts = 3
      const { supervisor } = setup({ maxRestarts })

      // Crash maxRestarts-1 times — supervisor must still be alive
      await crashNTimes(supervisor, maxRestarts - 1)
      assert.equal(supervisor._exitCalled, null, `should not exit after ${maxRestarts - 1} crashes`)
      assert.equal(supervisor._restartCount, maxRestarts - 1)

      // One more crash (the maxRestarts-th) — still alive because count === limit, not > limit
      await crashNTimes(supervisor, 1)
      assert.equal(supervisor._exitCalled, null, `should not exit after exactly ${maxRestarts} crashes (count must exceed, not equal, limit)`)
      assert.equal(supervisor._restartCount, maxRestarts)

      // Cancel any pending timer from the last crash before the final fatal one
      if (supervisor._restartTimer) { clearTimeout(supervisor._restartTimer); supervisor._restartTimer = null }

      // The next crash pushes restartCount to maxRestarts+1, which is > maxRestarts → exit
      await crashNTimes(supervisor, 1, { waitForExit: true })
      assert.equal(supervisor._exitCalled, 1, 'should exit after maxRestarts+1 crashes')
    })

    it('emits max_restarts_exceeded exactly once', async () => {
      const { supervisor } = setup({ maxRestarts: 2 })
      let exceededCount = 0
      supervisor.on('max_restarts_exceeded', () => { exceededCount++ })

      // 2 safe crashes (restartCount reaches 2, not > 2)
      await crashNTimes(supervisor, 2)
      assert.equal(exceededCount, 0, 'event must not fire before limit is exceeded')

      // 1 fatal crash
      await crashNTimes(supervisor, 1, { waitForExit: true })
      assert.equal(exceededCount, 1, 'event should fire exactly once on the fatal crash')
    })
  })

  describe('graceful restart (drain)', () => {
    it('sends drain message to child', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      await supervisor.restartChild()

      assert.ok(supervisor._draining)
      const sendCalls = child.send.mock.calls
      assert.equal(sendCalls.length, 1)
      assert.equal(sendCalls[0].arguments[0].type, 'drain')

      // Complete the drain to clear the timeout
      child.simulateDrainComplete()
      child.simulateExit(0, 'SIGTERM')
    })

    it('kills child after drain_complete', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      await supervisor.restartChild()
      child.simulateDrainComplete()

      assert.equal(supervisor._draining, false)
      const killCalls = child.kill.mock.calls
      assert.equal(killCalls.length, 1)
      assert.equal(killCalls[0].arguments[0], 'SIGTERM')

      // Simulate exit to clear restart timer
      child.simulateExit(0, 'SIGTERM')
    })

    it('ignores restart when already draining', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      await supervisor.restartChild()
      assert.ok(supervisor._draining)

      // Second restart should be ignored
      await supervisor.restartChild()
      const sendCalls = child.send.mock.calls
      assert.equal(sendCalls.length, 1) // only one drain sent

      // Clean up
      child.simulateDrainComplete()
      child.simulateExit(0, 'SIGTERM')
    })

    it('accepts a later restart after the child dies mid-drain', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const first = supervisor.lastChild
      first.simulateReady()

      await supervisor.restartChild()
      first.simulateExit(1, null) // no drain_complete
      assert.equal(supervisor._draining, false, 'the dead child cannot still be draining')

      supervisor.startChild()
      const second = supervisor.lastChild
      second.simulateReady()
      await supervisor.restartChild()
      assert.deepEqual(second.send.mock.calls.map((c) => c.arguments[0].type), ['drain'])

      second.simulateDrainComplete()
      second.simulateExit(0, 'SIGTERM')
    })

    it('keeps the child when its NODE_OPTIONS would stop a replacement from starting', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()
      supervisor._preflight = undefined // use the real probe
      supervisor._nodeArgs = []
      await supervisor.restartChild()
      assert.deepEqual(child.send.mock.calls.map(c => c.arguments[0].type), ['drain'], 'healthy control must drain')
      child.send.mock.resetCalls()
      supervisor._draining = false
      supervisor._deployAttempt = { failures: 1, stableTimer: null }
      const before = process.env.NODE_OPTIONS
      process.env.NODE_OPTIONS = '--require /missing/preload.cjs'
      try {
        await supervisor.restartChild()
      } finally {
        if (before === undefined) delete process.env.NODE_OPTIONS
        else process.env.NODE_OPTIONS = before
      }
      assert.equal(child.send.mock.calls.length, 0, 'the running child must not be drained')
      assert.equal(supervisor._draining, false)
      assert.equal(supervisor._deployAttempt.failures, 1, 'refusal preserves prior validation')
    })

    it('shares explicit fork flags with preflight and keeps inspector out of the probe', async () => {
      const { supervisor, tmpDir } = setup()
      const preload = join(tmpDir, 'preload.cjs')
      writeFileSync(preload, "console.log('healthy preload')")
      supervisor._nodeArgs = ['--require', preload, '--inspect-brk=0']
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()
      assert.deepEqual(supervisor._lastForkOpts.execArgv, supervisor._nodeArgs)
      supervisor._preflight = undefined
      unlinkSync(preload)
      await supervisor.restartChild()
      assert.equal(child.send.mock.calls.length, 0, 'missing inherited preload refuses before drain')
      writeFileSync(preload, "console.log('healthy preload')")
      await supervisor.restartChild()
      assert.equal(child.send.mock.calls.length, 1, 'healthy noisy preload and inspector permit drain')
      assert.equal(supervisor._deployAttempt.failures, 0, 'authorized drain starts fresh validation')
      child.simulateDrainComplete()
      child.simulateExit(0, 'SIGTERM')
    })

    it('starts fresh child when no child running', async () => {
      const { supervisor } = setup()
      supervisor._child = null

      await supervisor.restartChild()

      assert.equal(supervisor._mockChildren.length, 1)
    })

    for (const failure of ['unsupported version', 'probe exception']) {
      it(`preserves the child and deploy attempt after ${failure}`, async () => {
        const { supervisor, tmpDir } = setup()
        supervisor.startChild()
        const child = supervisor.lastChild
        child.simulateReady()
        const priorDeploy = supervisor._deployAttempt = { failures: 1, stableTimer: null }
        const before = existsSync(join(tmpDir, 'known-good-ref'))
        supervisor._preflight = async () => {
          if (failure === 'probe exception') throw new Error('test probe exception')
          return { ok: false, exe: '/bad/node', version: 'v22.12.0', code: 'unsupported-version' }
        }
        await supervisor.restartChild()
        assert.equal(child.send.mock.calls.length, 0)
        assert.equal(child.kill.mock.calls.length, 0)
        assert.equal(supervisor._child, child)
        assert.equal(supervisor._draining, false)
        assert.equal(supervisor._deployAttempt, priorDeploy)
        assert.equal(existsSync(join(tmpDir, 'known-good-ref')), before)
        supervisor._preflight = async () => ({ ok: true })
        await supervisor.restartChild()
        assert.equal(child.send.mock.calls.length, 1)
        child.simulateDrainComplete()
        child.simulateExit(0, 'SIGTERM')
      })
    }

    it('allows only one concurrent restart while preflight is pending', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()
      let finish, probes = 0
      supervisor._preflight = () => {
        probes++
        return new Promise(resolve => { finish = resolve })
      }
      const first = supervisor.restartChild()
      await supervisor.restartChild()
      assert.equal(probes, 1)
      assert.equal(child.send.mock.calls.length, 0)
      finish({ ok: true })
      await first
      assert.equal(child.send.mock.calls.length, 1)
      child.simulateDrainComplete()
      child.simulateExit(0, 'SIGTERM')
    })

    it('charges no deploy failure when SIGUSR2 preflight loses the existing child', { skip: process.platform === 'win32' }, async (t) => {
      const { supervisor } = setup()
      const events = ['SIGUSR2', 'SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection']
      const before = new Map(events.map(event => [event, process.listeners(event)]))
      t.after(() => {
        for (const event of events) for (const listener of process.listeners(event)) {
          if (!before.get(event).includes(listener)) process.removeListener(event, listener)
        }
      })
      Supervisor.prototype._registerSignals.call(supervisor)
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()
      let finish, pending
      supervisor._preflight = () => new Promise(resolve => { finish = resolve })
      const restart = supervisor.restartChild.bind(supervisor)
      supervisor.restartChild = () => { pending = restart(); return pending }
      process.emit('SIGUSR2')
      assert.equal(supervisor._deployAttempt, null, 'signal does not start the deploy deploy attempt')
      child.simulateExit(1, null)
      finish({ ok: false, code: 'sqlite-unavailable', exe: '/node' })
      await pending
      assert.equal(supervisor._deployAttempt, null)
      assert.equal(supervisor._deployAttempt?.failures ?? 0, 0)
      assert.equal(supervisor._rollbackCalls.length, 0)
      assert.equal(child.send.mock.calls.length, 0)
    })

    for (const race of ['shutdown', 'crash', 'replacement']) {
      it(`does not drain after a ${race} during preflight`, async () => {
        const { supervisor } = setup()
        supervisor.startChild()
        const child = supervisor.lastChild
        child.simulateReady()
        let finish
        supervisor._preflight = () => new Promise(resolve => { finish = resolve })
        const pending = supervisor.restartChild()
        assert.equal(supervisor._deployAttempt, null)
        if (race === 'shutdown') supervisor._shuttingDown = true
        else child.simulateExit(1, null)
        const restart = supervisor._restartTimer
        if (race === 'replacement') supervisor.startChild()
        if (race === 'crash') assert.ok(restart, 'normal crash restart scheduled')
        finish({ ok: true })
        await pending
        assert.equal(supervisor._deployAttempt?.failures ?? 0, 0)
        assert.equal(supervisor._rollbackCalls.length, 0)
        assert.equal(supervisor._draining, false)
        assert.equal(child.send.mock.calls.length, 0)
        assert.equal(child.kill.mock.calls.length, 0)
        if (race === 'crash') {
          assert.equal(supervisor._restartTimer, restart)
          assert.equal(supervisor._restartCount, 1)
          assert.equal(supervisor._child, null)
        }
        if (race === 'replacement') {
          assert.equal(supervisor.lastChild.send.mock.calls.length, 0)
          assert.equal(supervisor._child, supervisor.lastChild)
        }
      })
    }


  })

  describe('shutdown', () => {
    it('finishes cleanup when aborting the runtime probe rejects', async () => {
      const { supervisor } = setup()
      supervisor._tunnel = supervisor._mockTunnel
      supervisor._probeAbort = new AbortController()
      supervisor._runtimeProbe = new Promise((resolve, reject) => {
        supervisor._probeAbort.signal.addEventListener('abort', () => reject(new Error('probe aborted')))
      })
      await supervisor.shutdown('SIGTERM')
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 1)
      assert.equal(supervisor._probeAbort.signal.aborted, true)
    })

    it('sends shutdown to child and stops tunnel', async () => {
      const { supervisor } = setup()
      supervisor._tunnel = supervisor._mockTunnel
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      await supervisor.shutdown('SIGTERM')
      // Simulate child exiting to clear force-kill timer
      child.simulateExit(0, 'SIGTERM')

      assert.ok(supervisor._shuttingDown)
      const sendCalls = child.send.mock.calls
      assert.equal(sendCalls[0].arguments[0].type, 'shutdown')
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 1)
    })

    it('removes PID file on shutdown', async () => {
      const { supervisor, config } = setup()
      await supervisor.start()

      assert.equal(existsSync(config.pidFilePath), false)
      supervisor.lastChild.simulateReady()
      assert.ok(existsSync(config.pidFilePath))

      const child = supervisor.lastChild
      child.simulateReady()
      await supervisor.shutdown('SIGTERM')
      child.simulateExit(0, 'SIGTERM')

      assert.ok(!existsSync(config.pidFilePath))
    })

    it('is idempotent (second call is no-op)', async () => {
      const { supervisor } = setup()
      supervisor._tunnel = supervisor._mockTunnel
      supervisor.startChild()
      const child = supervisor.lastChild
      child.simulateReady()

      await supervisor.shutdown('SIGTERM')
      child.simulateExit(0, 'SIGTERM')
      await supervisor.shutdown('SIGTERM')

      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 1)
    })
  })

  describe('standby server', () => {
    it('starts standby server when child crashes', () => {
      const { supervisor } = setup()
      supervisor._port = 0 // OS-assigned port (bypass constructor falsy-0 default)
      supervisor.startChild()
      supervisor.lastChild.simulateExit(1, null)

      assert.ok(supervisor._standbyServer !== null)
    })

    it('serves restarting status on health endpoint', async () => {
      const { supervisor } = setup()

      // Force port 0 so the OS assigns an available port (bypass the falsy-0 default)
      supervisor._port = 0

      // Set metrics to verify they appear in the response
      supervisor._metrics.totalRestarts = 3
      supervisor._metrics.lastBackoffMs = 5000

      // Start standby manually (avoids child crash path with its restart timers)
      supervisor._startStandbyServer()
      assert.ok(supervisor._standbyServer !== null)

      // Wait for the server to start listening
      await new Promise((resolve) => {
        if (supervisor._standbyServer.listening) return resolve()
        supervisor._standbyServer.on('listening', resolve)
      })

      // Issue a real HTTP GET and verify the health response
      const addr = supervisor._standbyServer.address()
      const res = await fetch(`http://127.0.0.1:${addr.port}/`)
      const body = await res.json()

      assert.equal(res.status, 200)
      assert.equal(body.status, 'restarting')
      assert.equal(body.metrics.totalRestarts, 3)
      assert.equal(body.metrics.lastBackoffMs, 5000)
    })

    it('serves a terminal down status after giving up (#6022)', async () => {
      // Large grace so the timer does not fire mid-test; we probe then clean up.
      const { supervisor } = setup({ terminalDownGraceMs: 60000 })
      supervisor._port = 0
      supervisor._metrics.totalRestarts = 7
      supervisor._metrics.consecutiveRestarts = 4

      supervisor._serveTerminalDown()
      assert.equal(supervisor._terminalDown, true)
      assert.ok(supervisor._standbyServer !== null)

      await new Promise((resolve) => {
        if (supervisor._standbyServer.listening) return resolve()
        supervisor._standbyServer.on('listening', resolve)
      })

      const addr = supervisor._standbyServer.address()
      const res = await fetch(`http://127.0.0.1:${addr.port}/health`)
      const body = await res.json()

      // Explicit, non-transient terminal-down signal — distinct from 'restarting'.
      // 200 (not 503) so the client health probe (which discards non-2xx bodies)
      // can read it; `status:'down'` is the discriminator (#6022 / #6023).
      assert.equal(res.status, 200)
      assert.equal(body.status, 'down')
      assert.equal(body.reason, 'supervisor_gave_up')
      assert.equal(body.fatal, true)
      assert.equal(body.metrics.totalRestarts, 7)
      assert.equal(body.metrics.consecutiveRestarts, 4)

      // The grace timer is still pending — has not exited yet.
      assert.equal(supervisor._exitCalled, null)

      // Clean up the pending grace timer + socket.
      clearTimeout(supervisor._terminalDownTimer)
      supervisor._terminalDownTimer = null
      supervisor._stopStandbyServer()
    })

    it('exits(1) after the terminal-down grace window elapses (#6022)', async () => {
      const { supervisor } = setup({ terminalDownGraceMs: 0 })
      supervisor._port = 0

      await new Promise((resolve) => {
        supervisor.once('test_exit', resolve)
        supervisor._serveTerminalDown()
      })

      assert.equal(supervisor._exitCalled, 1)
      // The standby socket is released as part of the exit sequence.
      assert.equal(supervisor._standbyServer, null)
    })

    it('stops standby server when child becomes ready', () => {
      const { supervisor } = setup()
      supervisor._port = 0

      // Start standby manually
      supervisor._startStandbyServer()
      assert.ok(supervisor._standbyServer !== null)

      // Start child and simulate ready
      supervisor.startChild()
      supervisor.lastChild.simulateReady()

      assert.equal(supervisor._standbyServer, null)
    })

    it('gives up after max EADDRINUSE retries', () => {
      const { supervisor } = setup()
      supervisor._port = 0

      // Pre-set the retry counter to the limit
      supervisor._standbyRetries = 20

      // Attempt to start standby — should refuse due to exceeded retries
      supervisor._startStandbyServer()
      assert.equal(supervisor._standbyServer, null,
        'Should not start standby server after max retries exceeded')

      // Counter resets so future restart cycles can attempt standby again
      assert.equal(supervisor._standbyRetries, 0,
        'Retry counter should reset after giving up so future cycles can retry')
    })

    it('resets retry counter on successful standby start', async () => {
      const { supervisor } = setup()
      supervisor._port = 0

      // Pre-set some retries
      supervisor._standbyRetries = 5

      // Start standby — should succeed on port 0 and reset counter
      supervisor._startStandbyServer()
      assert.ok(supervisor._standbyServer !== null)

      // Wait for listen callback to fire (resets counter)
      await new Promise((resolve) => {
        supervisor._standbyServer.on('listening', () => setImmediate(resolve))
      })

      assert.equal(supervisor._standbyRetries, 0,
        'Retry counter should reset on successful listen')
    })

    it('tracks the EADDRINUSE retry timer and clears it on stop (no leaked timer)', async () => {
      const { supervisor } = setup()

      // Occupy a port so the standby server's listen() fails with EADDRINUSE,
      // exercising the retry-scheduling branch of the error handler. Bind the
      // blocker to port 0 and read the assigned port (no findFreePort TOCTOU gap).
      const blocker = createNetServer()
      await new Promise((resolve, reject) => {
        blocker.on('error', reject)
        blocker.listen(0, resolve)
      })
      const port = blocker.address().port

      try {
        supervisor._port = port

        // Capture the standby server handle before its listen() errors.
        supervisor._startStandbyServer()
        const standby = supervisor._standbyServer
        assert.ok(standby !== null, 'standby server object created')

        // Wait for the EADDRINUSE error handler to run.
        await new Promise((resolve) => standby.once('error', () => setImmediate(resolve)))

        assert.equal(supervisor._standbyRetries, 1, 'retry counter incremented on EADDRINUSE')
        assert.ok(supervisor._standbyRetryTimer !== null,
          'pending retry must be tracked on the instance so it can be cancelled')

        // Stopping must cancel the pending retry timer (and null it) so it cannot
        // fire across a stop/shutdown boundary.
        supervisor._stopStandbyServer()
        assert.equal(supervisor._standbyRetryTimer, null, 'retry timer cleared on stop')
        assert.equal(supervisor._standbyServer, null, 'standby server cleared on stop')

        // Prove the cancelled retry does not resurrect the standby after its delay
        // (STANDBY_EADDRINUSE_RETRY_DELAY_MS is 500ms; wait past it).
        await new Promise((resolve) => setTimeout(resolve, 600))
        assert.equal(supervisor._standbyServer, null,
          'cancelled retry must not restart the standby')
      } finally {
        await new Promise((resolve) => blocker.close(resolve))
      }
    })
  })

  describe('deploy attempt validation', () => {
    async function deploy(supervisor) {
      if (!supervisor._child) supervisor.startChild()
      supervisor.lastChild.simulateReady()
      await supervisor.restartChild()
      supervisor.lastChild.simulateDrainComplete()
      supervisor.lastChild.simulateExit(0, 'SIGTERM')
      supervisor.startChild()
      return supervisor.lastChild
    }

    it('three healthy drain-restarts never roll back (#10414)', async () => {
      const { supervisor } = setup()
      for (let i = 0; i < 3; i++) {
        const child = await deploy(supervisor)
        child.simulateReady()
        assert.equal(supervisor._deployAttempt.failures, 0)
      }
      assert.equal(supervisor._rollbackCalls.length, 0)
    })

    it("a retired child's exit is not counted after drain timeout", async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
      const { supervisor } = setup()
      supervisor.startChild()
      supervisor.lastChild.simulateReady()
      await supervisor.restartChild()
      t.mock.timers.tick(30000)
      assert.equal(supervisor.lastChild.kill.mock.calls.length, 1)
      supervisor.lastChild.simulateExit(null, 'SIGTERM')
      assert.equal(supervisor._deployAttempt.failures, 0)
    })

    it('retiring a replacement does not count against its old attempt', async () => {
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      child.simulateReady()
      const prior = supervisor._deployAttempt
      await supervisor.restartChild()
      child.simulateExit(0, 'SIGTERM')
      assert.equal(prior.failures, 0, 'a deliberate exit must not count on the retired attempt')
      assert.equal(supervisor._deployAttempt.failures, 0)
    })

    for (const wait of [0, 80000]) {
      it(`three replacement crashes roll back after ${wait}ms waiting for ready`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
        const { supervisor } = setup({ maxRestarts: 10 })
        await deploy(supervisor)
        for (let i = 0; i < 3; i++) {
          if (i) supervisor.startChild()
          t.mock.timers.tick(wait)
          supervisor.lastChild.simulateReady()
          supervisor.lastChild.simulateExit(1)
        }
        assert.equal(supervisor._deployAttempt.failures, 3)
        assert.equal(supervisor._rollbackCalls.length, 1)
        assert.equal(supervisor._exitCalled, 1)
      })
    }

    it('successful rollback clears validation and restarts', async () => {
      const { supervisor } = setup({ maxRestarts: 10 })
      supervisor._rollbackResult = true
      await deploy(supervisor)
      for (let i = 0; i < 3; i++) {
        if (i) supervisor.startChild()
        supervisor.lastChild.simulateExit(1)
      }
      assert.equal(supervisor._rollbackCalls.length, 1)
      assert.equal(supervisor._deployAttempt, null)
      assert.equal(supervisor._restartCount, 0)
      assert.equal(supervisor._restartDelayMs, 2000)
    })

    it('a second accepted deploy starts a fresh failure count', async () => {
      const { supervisor } = setup()
      await deploy(supervisor)
      supervisor.lastChild.simulateExit(1)
      const prior = supervisor._deployAttempt
      assert.equal(prior.failures, 1)
      await deploy(supervisor)
      assert.notEqual(supervisor._deployAttempt, prior)
      assert.equal(supervisor._deployAttempt.failures, 0)
      supervisor.lastChild.simulateExit(1)
      assert.equal(supervisor._deployAttempt.failures, 1)
    })

    it('refused preflight preserves the earlier attempt and its stable timer', async (t) => {
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      child.simulateReady()
      const prior = supervisor._deployAttempt
      const timer = prior.stableTimer
      t.after(() => clearTimeout(timer))
      supervisor._preflight = async () => ({ ok: false, code: 'sqlite-unavailable', exe: '/node' })
      await supervisor.restartChild()
      assert.ok(supervisor._deployAttempt === prior, 'the prior attempt must be preserved')
      assert.equal(prior.stableTimer, timer)
      child.simulateExit(1)
      assert.equal(prior.failures, 1)
    })

    it('cancels the stability timer on exit and on the next accepted deploy', async (t) => {
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      child.simulateReady()
      const crashedTimer = supervisor._deployAttempt.stableTimer
      t.after(() => clearTimeout(crashedTimer))
      child.simulateExit(1)
      assert.equal(crashedTimer._destroyed, true)
      supervisor.startChild()
      supervisor.lastChild.simulateReady()
      const retiredTimer = supervisor._deployAttempt.stableTimer
      t.after(() => clearTimeout(retiredTimer))
      await supervisor.restartChild()
      assert.equal(retiredTimer._destroyed, true)
      supervisor.lastChild.simulateExit(0, 'SIGTERM')
    })

    it('stability runs for 60s after ready, even with zero failures', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      t.mock.timers.tick(80000)
      assert.ok(supervisor._deployAttempt)
      child.simulateReady()
      t.mock.timers.tick(59999)
      assert.ok(supervisor._deployAttempt)
      t.mock.timers.tick(1)
      assert.equal(supervisor._deployAttempt, null)
      child.simulateExit(1)
      assert.equal(supervisor._rollbackCalls.length, 0)
    })

    it('an exited child cannot clear a newer attempt through its stable timer', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
      const { supervisor } = setup()
      const old = await deploy(supervisor)
      old.simulateReady()
      t.mock.timers.tick(30000)
      const child = await deploy(supervisor)
      child.simulateReady()
      const current = supervisor._deployAttempt
      t.mock.timers.tick(30000)
      assert.equal(supervisor._deployAttempt, current)
      t.mock.timers.tick(30000)
      assert.equal(supervisor._deployAttempt, null)
    })

    it('an already queued old stability callback cannot clear another child or attempt', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
      const callbacks = []
      const setTimer = globalThis.setTimeout
      t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        if (delay === 60000) callbacks.push(callback)
        return setTimer(callback, delay, ...args)
      })
      const { supervisor } = setup()
      const old = await deploy(supervisor)
      old.simulateReady()
      old.simulateExit(1)
      supervisor.startChild()
      supervisor.lastChild.simulateReady()
      const prior = supervisor._deployAttempt
      callbacks[0]()
      assert.ok(supervisor._deployAttempt === prior, 'exited child must not validate its successor')
      await deploy(supervisor)
      supervisor.lastChild.simulateReady()
      const current = supervisor._deployAttempt
      callbacks[1]()
      assert.ok(supervisor._deployAttempt === current, 'retired attempt must not validate a new deploy')
    })

    it('a retiring child cannot rearm or complete its old validation before exit', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
      const callbacks = []
      const setTimer = globalThis.setTimeout
      t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        if (delay === 60000) callbacks.push(callback)
        return setTimer(callback, delay, ...args)
      })
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      child.simulateReady()
      const prior = supervisor._deployAttempt
      const timer = prior.stableTimer
      await supervisor.restartChild()
      const current = supervisor._deployAttempt
      callbacks[0]()
      assert.equal(supervisor._deployAttempt, current, 'a queued callback cannot validate the next deploy')
      child.simulateReady()
      assert.ok(prior.stableTimer === timer, 'a retiring child cannot rearm its old attempt')
      child.simulateExit(0, 'SIGTERM')
    })

    it('a late drain_complete from a retired child cannot stop its replacement', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const old = supervisor.lastChild
      await deploy(supervisor)
      const child = supervisor.lastChild
      child.simulateReady()
      await supervisor.restartChild()
      assert.equal(supervisor._draining, true)
      old.simulateDrainComplete()
      assert.equal(supervisor._draining, true)
      assert.equal(child.kill.mock.calls.length, 0)
      child.simulateDrainComplete()
      child.simulateExit(0, 'SIGTERM')
    })

    it('a late exit from a retired child cannot reset its replacement', async () => {
      const { supervisor } = setup()
      supervisor.startChild()
      const old = supervisor.lastChild
      const child = await deploy(supervisor)
      child.simulateReady()
      const attempt = supervisor._deployAttempt
      const timer = attempt.stableTimer
      const restarts = supervisor._metrics.totalRestarts
      old.emit('exit', 1, null)
      assert.ok(supervisor._child === child, 'the replacement must remain current')
      assert.equal(supervisor._childReady, true)
      assert.equal(supervisor._metrics.totalRestarts, restarts)
      assert.equal(attempt.stableTimer, timer)
      assert.equal(attempt.failures, 0)
    })

    it('shutdown cancels the deploy stability timer', async () => {
      const { supervisor } = setup()
      const child = await deploy(supervisor)
      child.simulateReady()
      const timer = supervisor._deployAttempt.stableTimer
      try {
        await supervisor.shutdown('SIGTERM')
        assert.equal(timer._destroyed, true, 'shutdown must cancel pending deploy validation')
      } finally {
        clearTimeout(timer)
        child.simulateExit(0, 'SIGTERM')
      }
    })
  })

  describe('quick tunnel supervisor activation (#1712)', () => {
    it('supervisor constructor accepts quick tunnel config', () => {
      const { supervisor } = setup({ tunnel: 'quick' })
      assert.equal(supervisor._tunnelMode, 'quick')
    })
  })

  describe('showToken forwarding to child (#1903)', () => {
    it('forwards CHROXY_SHOW_TOKEN=1 when config.showToken is true', () => {
      const { supervisor } = setup({ showToken: true })
      supervisor._stdoutIsTerminal = () => true
      supervisor.startChild()
      assert.ok(supervisor._lastForkOpts, 'should have fork opts')
      assert.equal(supervisor._lastForkOpts.env.CHROXY_SHOW_TOKEN, '1')
    })

    it('always tells the child whether its own stdout is a terminal, never inheriting the value', () => {
      const inherited = process.env.CHROXY_SUPERVISOR_STDOUT_TTY
      try {
        process.env.CHROXY_SUPERVISOR_STDOUT_TTY = '1'
        const off = setup({})
        off.supervisor._stdoutIsTerminal = () => false
        off.supervisor.startChild()
        assert.equal(off.supervisor._lastForkOpts.env.CHROXY_SUPERVISOR_STDOUT_TTY, '0')
        process.env.CHROXY_SUPERVISOR_STDOUT_TTY = '0'
        const on = setup({})
        on.supervisor._stdoutIsTerminal = () => true
        on.supervisor.startChild()
        assert.equal(on.supervisor._lastForkOpts.env.CHROXY_SUPERVISOR_STDOUT_TTY, '1')
      } finally {
        if (inherited === undefined) delete process.env.CHROXY_SUPERVISOR_STDOUT_TTY
        else process.env.CHROXY_SUPERVISOR_STDOUT_TTY = inherited
      }
    })

    it('does not forward CHROXY_SHOW_TOKEN when stdout is not a terminal, inherited or configured', () => {
      const originalShowToken = process.env.CHROXY_SHOW_TOKEN
      try {
        process.env.CHROXY_SHOW_TOKEN = '1'
        const { supervisor } = setup({ showToken: true })
        supervisor._stdoutIsTerminal = () => false
        supervisor.startChild()
        assert.equal(supervisor._lastForkOpts.env.CHROXY_SHOW_TOKEN, undefined)
      } finally {
        if (originalShowToken === undefined) delete process.env.CHROXY_SHOW_TOKEN
        else process.env.CHROXY_SHOW_TOKEN = originalShowToken
      }
    })

    it('does not set CHROXY_SHOW_TOKEN when config.showToken is falsy', () => {
      const originalShowToken = process.env.CHROXY_SHOW_TOKEN
      try {
        delete process.env.CHROXY_SHOW_TOKEN
        const { supervisor } = setup({})
        supervisor.startChild()
        assert.ok(supervisor._lastForkOpts, 'should have fork opts')
        assert.equal(supervisor._lastForkOpts.env.CHROXY_SHOW_TOKEN, undefined)
      } finally {
        if (originalShowToken === undefined) {
          delete process.env.CHROXY_SHOW_TOKEN
        } else {
          process.env.CHROXY_SHOW_TOKEN = originalShowToken
        }
      }
    })
  })

  describe('token forwarding to child', () => {
    it('hands config.apiToken to the forked child env', () => {
      const token = ['fixture', 'api', 'token'].join('-')
      const { supervisor } = setup({ apiToken: token })
      supervisor.startChild()
      assert.equal(supervisor._lastForkOpts.env.API_TOKEN, token)
    })

    describe('token only in the environment', () => {
      const names = ['API_TOKEN', 'CHROXY_INGEST_SECRET']
      let savedEnv
      beforeEach(() => {
        savedEnv = {}
        for (const k of names) savedEnv[k] = process.env[k]
        process.env.API_TOKEN = ['fixture', 'env', 'token'].join('-')
        process.env.CHROXY_INGEST_SECRET = ['fixture', 'env', 'ingest'].join('-')
      })
      afterEach(() => {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      })

      it('start() removes the names from its own environment and the child still gets the token', async () => {
        const { supervisor } = setup({ apiToken: undefined })
        await supervisor.start()
        supervisor._shuttingDown = true
        clearInterval(supervisor._heartbeatInterval)
        for (const k of names) assert.equal(Object.hasOwn(process.env, k), false, k)
        const env = supervisor._lastForkOpts.env
        assert.equal(env.API_TOKEN, ['fixture', 'env', 'token'].join('-'))
        assert.equal(Object.hasOwn(env, 'CHROXY_INGEST_SECRET'), false)
      })

      it('a second fork of the child gets the token again', async () => {
        const { supervisor } = setup({ apiToken: undefined })
        await supervisor.start()
        supervisor._shuttingDown = true
        clearInterval(supervisor._heartbeatInterval)
        assert.equal(Object.hasOwn(process.env, 'API_TOKEN'), false)
        supervisor._shuttingDown = false
        supervisor.startChild()
        supervisor._shuttingDown = true
        assert.equal(supervisor._mockChildren.length, 2)
        assert.equal(supervisor._lastForkOpts.env.API_TOKEN, ['fixture', 'env', 'token'].join('-'))
      })
    })
  })

  describe('modeLabel instance storage (#1913)', () => {
    it('stores modeLabel on this._modeLabel after start()', async () => {
      const { supervisor } = setup({ tunnel: 'quick' })
      await supervisor.start()

      assert.ok(supervisor._modeLabel, 'should have _modeLabel set')
      assert.ok(supervisor._modeLabel.includes(':'), 'should be provider:mode format')

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })

    it('tunnel_recovered uses this._modeLabel without TDZ error', async () => {
      const { supervisor } = setup({ apiToken: 'abcdef1234567890fulltoken', tunnel: 'quick' })
      await supervisor.start()
      supervisor.lastChild.simulateReady()

      const chunks = []
      mock.method(process.stdout, 'write', stringWritesInto(chunks))

      try {
        supervisor._mockTunnel.emit('tunnel_recovered', {
          httpUrl: 'https://new-tunnel.example.com',
          wsUrl: 'wss://new-tunnel.example.com',
          attempt: 1,
        })
        await new Promise(r => setTimeout(r, 50))
      } finally {
        mock.restoreAll()
      }

      // Should not throw ReferenceError for modeLabel
      assert.ok(supervisor._modeLabel, 'modeLabel should be on instance')
      // Should have printed masked token in recovery output
      const output = chunks.join('')
      const tokenLine = output.split('\n').find(l => l.includes('Token:'))
      assert.ok(tokenLine, 'Should have a Token: line in recovery output')
      assert.ok(!tokenLine.includes('abcdef1234567890fulltoken'), 'Recovery token should be masked')

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })
  })

  describe('dynamic version in banner (#1915)', () => {
    it('startup banner includes package.json version', async () => {
      const { supervisor } = setup()
      const chunks = []
      mock.method(process.stdout, 'write', stringWritesInto(chunks))
      try {
        await supervisor.start()
      } finally {
        mock.restoreAll()
      }
      const output = chunks.join('')
      // Should contain the exact version from package.json
      const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))
      const expectedBanner = `Chroxy Supervisor v${version}`
      assert.ok(output.includes(expectedBanner), `Banner should contain "${expectedBanner}"`)

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })
  })

  // #5314 (WP-1.4) — supervisor crash safety + cloudflared boot leak.
  describe('crash safety (#5314)', () => {
    it('_onProcessError logs and stays alive (does not exit) when not shutting down', () => {
      const { supervisor } = setup()
      supervisor._onProcessError('uncaughtException', new Error('stray fault'))
      assert.equal(supervisor._exitCalled, null, 'supervisor must keep supervising after an uncaught error')
    })

    it('_onProcessError exits(1) when a shutdown is already underway', () => {
      const { supervisor } = setup()
      supervisor._shuttingDown = true
      supervisor._onProcessError('unhandledRejection', new Error('during shutdown'))
      assert.equal(supervisor._exitCalled, 1)
    })

    it('stops cloudflared and exits(1) when the tunnel is not routable on boot (no leak)', async () => {
      const { supervisor } = setup()
      // waitForTunnel throws on failure; the cloudflared child is already running.
      supervisor._waitForTunnel = () => Promise.reject(new Error('tunnel not routable'))
      await supervisor.start()
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 1, 'cloudflared stopped — not leaked')
      assert.equal(supervisor._exitCalled, 1, 'exits(1) on boot tunnel failure')
      assert.equal(supervisor._mockChildren.length, 0, 'never forked the child (failed before fork)')
    })

    it('keeps the child serving when its connection QR cannot be displayed', async () => {
      const { supervisor } = setup()
      supervisor._stdoutIsTerminal = () => true
      supervisor._displayQr = () => Promise.reject(new Error('QR encode failed'))
      await supervisor.start()
      supervisor.lastChild.simulateReady()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(supervisor._mockTunnel.stop.mock.callCount(), 0)
      assert.equal(supervisor._exitCalled, null)
      assert.equal(supervisor._mockChildren.length, 1)
      assert.equal(supervisor._childReady, true)
    })

    it('tunnel_recovered handler contains a waitForTunnel rejection (no unhandledRejection)', async () => {
      const { supervisor } = setup()
      await supervisor.start() // default _waitForTunnel resolves → handler wired
      // A routine DNS-settle failure on recovery: waitForTunnel rejects.
      supervisor._waitForTunnel = () => Promise.reject(new Error('DNS not settled'))

      const uncaught = []
      const onUnhandled = (e) => uncaught.push(e)
      process.on('unhandledRejection', onUnhandled)
      try {
        supervisor._mockTunnel.emit('tunnel_recovered', {
          httpUrl: 'https://new.example.com', wsUrl: 'wss://new.example.com', attempt: 1,
        })
        await new Promise((r) => setTimeout(r, 30))
      } finally {
        process.removeListener('unhandledRejection', onUnhandled)
      }
      assert.equal(uncaught.length, 0, 'a recovery waitForTunnel rejection must be contained, not crash the supervisor')

      supervisor._shuttingDown = true
      clearInterval(supervisor._heartbeatInterval)
    })
  })
})
