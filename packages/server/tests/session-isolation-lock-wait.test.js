import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { rememberSessionGitBoundary } from '../src/session-isolation.js'

describe('isolation registry lock wait (#10171)', () => {
  let root, config, savedConfig

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-registry-wait-')))
    config = mkdtempSync(join(root, 'config-'))
    savedConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = config
  })

  afterEach(() => {
    if (savedConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedConfig
    rmSync(root, { recursive: true, force: true })
  })

  it('backs off with jitter and caps the total synchronous wait at five seconds', t => {
    const lock = join(config, 'isolated-git-roots.json.lock')
    const body = JSON.stringify({ pid: process.pid, timestamp: 1000 })
    writeFileSync(lock, body)
    let now = 1000
    const waits = []
    t.mock.method(Date, 'now', () => now)
    let draws = 0
    t.mock.method(Math, 'random', () => draws++ % 2 ? 0.5 : 0)
    t.mock.method(Atomics, 'wait', (_array, _index, _value, timeout) => {
      waits.push(timeout)
      now += timeout
      return 'timed-out'
    })

    assert.throws(() => rememberSessionGitBoundary({ cwd: join(root, 'project'), sandbox: true }), /registry lock timed out/)

    assert.equal(now, 6000)
    assert.deepEqual(waits.slice(0, 5), [2.5, 7.5, 10, 30, 25])
    assert.ok(waits.every(ms => ms > 0 && ms <= 50), 'every sleep respects the backoff cap and remaining deadline')
    assert.equal(draws, waits.length, 'each sleep draws new jitter')
    assert.equal(readFileSync(lock, 'utf8'), body, 'timeout leaves the held lock untouched')
    assert.equal(existsSync(join(config, 'isolated-git-roots.json')), false)
  })

  it('retains all 60 registrations started together in separate processes', { timeout: 30000 }, async t => {
    const start = join(root, 'start')
    const ready = join(root, 'ready')
    mkdirSync(ready)
    const module = new URL('../src/session-isolation.js', import.meta.url).href
    const script = `
      import { existsSync, writeFileSync } from 'node:fs'
      import { rememberSessionGitBoundary } from ${JSON.stringify(module)}
      const { LOCK_TEST_CWD: cwd, LOCK_TEST_READY: ready, LOCK_TEST_START: start } = process.env
      writeFileSync(ready, '')
      const deadline = Date.now() + 20000
      const wait = new Int32Array(new SharedArrayBuffer(4))
      while (!existsSync(start)) {
        if (Date.now() >= deadline) throw new Error('Registration start barrier timed out')
        Atomics.wait(wait, 0, 0, 10)
      }
      rememberSessionGitBoundary({ cwd, sandbox: true })
    `
    const children = []
    t.after(async () => {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      await Promise.all(children.map(({ done }) => done))
    })
    const folders = Array.from({ length: 60 }, (_, i) => join(root, `project-${i}`))
    for (const [i, cwd] of folders.entries()) {
      mkdirSync(cwd)
      const home = mkdtempSync(join(root, 'home-'))
      let child
      const done = new Promise(resolve => {
        child = execFile(process.execPath, ['--input-type=module', '-e', script], {
          env: {
            ...process.env, HOME: home, USERPROFILE: home, CHROXY_CONFIG_DIR: config,
            LOCK_TEST_CWD: cwd, LOCK_TEST_READY: join(ready, String(i)), LOCK_TEST_START: start,
          },
          timeout: 25000,
          killSignal: 'SIGKILL',
        }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
      })
      children.push({ child, done })
    }
    const deadline = Date.now() + 20000
    while (readdirSync(ready).length < folders.length && Date.now() < deadline) await delay(10)
    assert.equal(readdirSync(ready).length, folders.length, 'all 60 children are ready before the shared start')
    writeFileSync(start, '')

    const results = await Promise.all(children.map(({ done }) => done))
    const failures = results.flatMap(({ error, stderr }, i) => error ? [`child ${i}: ${error.message}\n${stderr}`] : [])
    assert.equal(failures.length, 0, `every registration succeeds; first failures:\n${failures.slice(0, 3).join('\n')}`)
    const registry = JSON.parse(readFileSync(join(config, 'isolated-git-roots.json'), 'utf8'))
    assert.equal(registry.version, 1)
    assert.deepEqual(registry.roots.map(record => record.path).sort(), [...folders].sort())
    assert.equal(existsSync(join(config, 'isolated-git-roots.json.lock')), false)
  })
})
