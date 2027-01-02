import { it } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once, EventEmitter } from 'node:events'
import { Supervisor } from '../src/supervisor.js'
import { DISCOVERY_PROTOCOL } from '../src/discovery-publisher.js'

for (const code of [75, 78, 74, 70]) {
  for (const ready of [false, true]) {
    it(`forked child exits ${code} ${ready ? 'after' : 'before'} ready`, { timeout: 5000 }, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-exit-'))
      const savedDir = process.env.CHROXY_CONFIG_DIR
      process.env.CHROXY_CONFIG_DIR = dir
      const script = join(dir, 'child.cjs')
      writeFileSync(script, ready
        ? `process.send({ type: 'ready', discoveryProtocol: '${DISCOVERY_PROTOCOL}' }, () => setTimeout(() => process.exit(${code}), 10))`
        : `process.exit(${code})`)
      const supervisor = new Supervisor({ apiToken: 'test-token', pidFilePath: join(dir, 'supervisor.pid') })
      supervisor._nodeArgs = []
      supervisor._log = { info() {}, error(message) { messages.push(message) } }
      const messages = []
      let forks = 0, stops = 0, rollbacks = 0
      supervisor._tunnel = { async stop() { stops++ } }
      supervisor._fork = (_script, args, opts) => { forks++; return fork(script, args, opts) }
      supervisor._startStandbyServer = () => {}
      supervisor._showCurrentConnection = async () => {}
      supervisor._rollbackToKnownGood = () => { rollbacks++; return true }
      supervisor._exit = (exitCode) => supervisor.emit('test_exit', exitCode)
      supervisor._deployAttempt = { id: Symbol('test'), failures: 2, stableTimer: null }
      t.after(() => {
        supervisor._shuttingDown = true
        clearTimeout(supervisor._restartTimer)
        clearTimeout(supervisor._deployAttempt?.stableTimer)
        supervisor._removeDiscovery()
        supervisor._child?.kill()
        if (savedDir === undefined) delete process.env.CHROXY_CONFIG_DIR
        else process.env.CHROXY_CONFIG_DIR = savedDir
        rmSync(dir, { recursive: true, force: true })
      })
      if (!ready && code !== 70) {
        // Foreign discovery must survive a child that never acquired ownership.
        writeFileSync(join(dir, 'supervisor.pid'), '123456')
        writeFileSync(join(dir, 'connection.json'), '{"pid":123456}')
        const exited = Promise.race([
          once(supervisor, 'test_exit'),
          once(supervisor, 'child_exit').then(() => ['unexpected retry']),
        ])
        supervisor.startChild()
        assert.deepEqual(await exited, [code])
        assert.equal(forks, 1)
        assert.equal(stops, 1)
        assert.equal(rollbacks, 0)
        assert.equal(supervisor._deployAttempt.failures, 2)
        assert.equal(supervisor._restartTimer, null)
        assert.equal(readFileSync(join(dir, 'supervisor.pid'), 'utf8'), '123456')
        assert.equal(readFileSync(join(dir, 'connection.json'), 'utf8'), '{"pid":123456}')
        const wording = { 75: 'Another Chroxy server is already using this data folder', 78: "Chroxy can't lock its data folder", 74: "Chroxy couldn't open the lock file" }
        assert.ok(messages.some(message => message.includes(wording[code]) && message.includes(dir)))
      } else {
        // Start at zero so this ordinary crash schedules a replacement.
        supervisor._deployAttempt.failures = 0
        const exited = Promise.race([
          once(supervisor, 'child_exit').then(() => 'retry'),
          once(supervisor, 'test_exit').then(() => 'stopped'),
        ])
        supervisor.startChild()
        assert.equal(await exited, 'retry', 'ordinary crashes must retry')
        assert.equal(supervisor._deployAttempt.failures, 1)
        assert.ok(supervisor._restartTimer)
        assert.equal(stops, 0)
        assert.equal(rollbacks, 0)
        assert.equal(existsSync(join(dir, 'connection.json')), false)
        supervisor.startChild()
        assert.equal(forks, 2)
        const child = supervisor._child
        supervisor._shuttingDown = true
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    })
  }
}

it('a signalled typed exit is an ordinary crash', async () => {
  const supervisor = new Supervisor({ apiToken: 'test-token' })
  const child = new EventEmitter()
  supervisor._fork = () => child
  supervisor._startStandbyServer = () => {}
  let exited = null
  supervisor._exit = (code) => { exited = code }
  supervisor._deployAttempt = { id: Symbol('test'), failures: 0, stableTimer: null }
  supervisor.startChild()
  child.emit('exit', 75, 'SIGTERM')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(exited, null)
  assert.equal(supervisor._deployAttempt.failures, 1)
  assert.ok(supervisor._restartTimer)
  clearTimeout(supervisor._restartTimer)
})
