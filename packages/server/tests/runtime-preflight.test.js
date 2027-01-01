import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { probeRuntimeSync, probeRuntime, probeNodeVersionSync, keeperScriptFor, RuntimeRefusedError, formatRuntimeRefusal } from '../src/runtime-preflight.js'

const keeper = fileURLToPath(new URL('../src/state-keeper.js', import.meta.url))
const preflight = fileURLToPath(new URL('../src/runtime-preflight.js', import.meta.url))
const success = { status: 0, stdout: JSON.stringify({ ok: true, probe: 1, code: 'ok' }) + '\n' }
const version = { status: 0, stdout: 'v22.13.0\n' }

function syncProbe(probeResult, versionResult = version) {
  const calls = []
  const report = probeRuntimeSync({ exe: '/chosen/node', keeper, spawnSync: (...args) => {
    calls.push(args)
    return calls.length === 1 ? versionResult : probeResult
  } })
  return { report, calls }
}

function fakeSpawn(results, calls) {
  return (...args) => {
    calls.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const result = results.shift()
    child.kill = () => {
      queueMicrotask(() => child.emit('close', null, 'SIGKILL'))
      return true
    }
    queueMicrotask(() => {
      if (result.error) child.emit('error', result.error)
      if (result.stdout) child.stdout.write(result.stdout)
      if (result.stderr) child.stderr.write(result.stderr)
      child.emit('close', result.status ?? null, result.signal ?? null)
    })
    return child
  }
}

describe('replacement runtime preflight', () => {
  it('runs the real probe synchronously and asynchronously', async () => {
    assert.equal(probeRuntimeSync({ exe: process.execPath, keeper }).ok, true)
    assert.equal((await probeRuntime({ exe: process.execPath, keeper })).ok, true)
  })

  it('applies NODE_OPTIONS only when the caller passes it', async () => {
    const broken = '--require /missing/preload.cjs'
    const before = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = broken
    try {
      assert.equal((await probeRuntime({ exe: process.execPath, keeper })).ok, true)
      assert.equal((await probeRuntime({ exe: process.execPath, keeper, nodeOptions: broken })).ok, false)
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = before
    }
  })

  it('uses explicit launch flags in both probes and tolerates noisy preloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-preload-'))
    try {
      const preload = join(dir, 'preload.cjs')
      writeFileSync(preload, "console.log('healthy preload loaded')")
      for (const probe of [probeRuntimeSync, probeRuntime]) {
        assert.equal((await probe({ exe: process.execPath, keeper, nodeArgs: ['--require', preload, '--inspect-brk=0'] })).ok, true)
        assert.equal((await probe({ exe: process.execPath, keeper, nodeOptions: `--require ${preload} --inspect-brk=0` })).ok, true)
        assert.equal((await probe({ exe: process.execPath, keeper, nodeArgs: ['--no-experimental-sqlite'] })).code, 'sqlite-unavailable')
        assert.equal((await probe({ exe: process.execPath, keeper, nodeOptions: '--no-experimental-sqlite' })).code, 'sqlite-unavailable')
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('removes only inspector switches from the effective probe launch', async () => {
    for (const async of [false, true]) {
      const calls = []
      const launch = { exe: '/chosen/node', keeper, nodeArgs: ['--inspect-port', '0', '--inspect-brk=0', '--require', '/literal.cjs'], nodeOptions: '--inspect-brk=0 --require /literal.cjs' }
      const report = async
        ? await probeRuntime({ ...launch, spawn: fakeSpawn([version, success], calls) })
        : probeRuntimeSync({ ...launch, spawnSync: (...args) => { calls.push(args); return calls.length === 1 ? version : success } })
      assert.equal(report.ok, true)
      assert.deepEqual(calls[1][1].slice(0, 2), ['--require', '/literal.cjs'])
      assert.ok(!calls[1][1].some(arg => arg.startsWith('--inspect')))
      assert.equal(calls[1][2].env.NODE_OPTIONS.trim(), '--require /literal.cjs')
    }
  })

  it('selects exactly one JSON probe frame and reports the correct timeout stage', () => {
    assert.equal(syncProbe({ ...success, stdout: 'startup noise\n{}\n' + success.stdout + 'after noise\n' }).report.ok, true)
    assert.equal(syncProbe({ ...success, stdout: 'noise\n{"probe":1,broken}\n' + success.stdout }).report.code, 'bad-output')
    assert.equal(syncProbe({ ...success, stdout: 'x'.repeat(65536) + '\n' + success.stdout }).report.code, 'bad-output')
    const timeout = syncProbe(success, { error: { code: 'ETIMEDOUT' } }).report
    assert.equal(timeout.timeoutMs, 5000)
    assert.ok(formatRuntimeRefusal(timeout, 'service').includes('within 5 seconds'))
    const probeTimeout = syncProbe({ error: { code: 'ETIMEDOUT' } }).report
    assert.equal(probeTimeout.timeoutMs, 15000)
    assert.ok(formatRuntimeRefusal(probeTimeout, 'service').includes('within 15 seconds'))
  })

  it('never formats environment-bearing error details and gives cause-specific repairs', () => {
    for (const code of ['wrapper-unreadable', 'wrapper-unparseable', 'service-unresolved', 'node-options-unreadable', 'probe-script-missing', 'write-failed', 'lock-failed']) {
      const text = formatRuntimeRefusal({ code, detail: 'PRIVATE_ENV_VALUE' }, 'service')
      assert.ok(!text.includes('PRIVATE_ENV_VALUE'))
      assert.ok(!text.includes('brew upgrade'))
      assert.ok(text.includes('--force from the intended tree'))
      assert.ok(!text.includes('Node.js at undefined'))
    }
  })

  it('resolves a symlinked CLI to the real keeper directory', { skip: process.platform === 'win32' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-symlink-'))
    try {
      const cli = join(dir, 'chroxy')
      symlinkSync(join(dirname(keeper), 'cli.js'), cli)
      assert.equal(keeperScriptFor(cli), keeper)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('refuses a missing script before starting an executable', async () => {
    let calls = 0
    const opts = { exe: '/chosen/node', keeper: '/absent/state-keeper.js', spawnSync: () => { calls++ }, spawn: () => { calls++ } }
    assert.equal(probeRuntimeSync(opts).code, 'probe-script-missing')
    assert.equal((await probeRuntime(opts)).code, 'probe-script-missing')
    assert.equal(calls, 0)
  })

  for (const [error, expected] of [['ENOENT', 'not-found'], ['EACCES', 'not-executable'], ['EPERM', 'not-executable'], ['ETIMEDOUT', 'timeout'], ['ENOBUFS', 'bad-output']]) {
    it(`maps ${error} and never probes after a failed version command`, async () => {
      const failure = { error: Object.assign(new Error('test failure'), { code: error }) }
      const { report, calls } = syncProbe(success, failure)
      assert.equal(report.code, expected)
      assert.equal(calls.length, 1)
      const asyncCalls = []
      const actual = await probeRuntime({ exe: '/chosen/node', keeper, spawn: fakeSpawn([failure], asyncCalls) })
      assert.equal(actual.code, expected)
      assert.equal(asyncCalls.length, 1)
    })
  }

  it('version-gates before using flags or importing SQLite', async () => {
    const badVersion = { status: 0, stdout: 'v22.12.0\n' }
    const { report, calls } = syncProbe(success, badVersion)
    assert.equal(report.code, 'unsupported-version')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0][1], ['--version'])
    const asyncCalls = []
    const actual = await probeRuntime({ exe: '/chosen/node', keeper, spawn: fakeSpawn([badVersion], asyncCalls) })
    assert.equal(actual.code, 'unsupported-version')
    assert.equal(asyncCalls.length, 1)
  })

  it('clears the environment, bounds output and time, and removes the temp directory', () => {
    const saved = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--invalid-inherited-option'
    try {
      const { report, calls } = syncProbe({ status: 5, stdout: JSON.stringify({ ok: false, probe: 1, detail: 'test write refusal' }) })
      assert.equal(report.code, 'write-failed')
      assert.equal(calls.length, 2)
      assert.equal(calls[0][2].timeout, 5000)
      assert.equal(calls[1][2].timeout, 15000)
      for (const [, , options] of calls) {
        assert.equal(options.env.NODE_OPTIONS, undefined)
        assert.ok(Object.keys(options.env).every(k => ['SystemRoot', 'windir'].includes(k)))
        assert.equal(options.maxBuffer, 65536)
        assert.equal(options.killSignal, 'SIGKILL')
        assert.equal(options.windowsHide, true)
      }
      assert.equal(existsSync(calls[1][1].at(-1)), false)
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = saved
    }
  })

  for (const [status, code] of [[1, 'unexpected'], [2, 'usage'], [3, 'sqlite-unavailable'], [4, 'lock-failed'], [5, 'write-failed']]) {
    it(`maps probe exit ${status} to ${code} in both runners`, async () => {
      const output = { status, stdout: JSON.stringify({ ok: false, probe: 1, detail: 'test failure' }) }
      const { report, calls } = syncProbe(output)
      assert.equal(report.code, code)
      assert.equal(report.ok, false)
      assert.equal(existsSync(calls[1][1].at(-1)), false)
      const asyncCalls = []
      const actual = await probeRuntime({ exe: '/chosen/node', keeper, spawn: fakeSpawn([version, output], asyncCalls) })
      assert.equal(actual.code, code)
      assert.equal(existsSync(asyncCalls[1][1].at(-1)), false)
    })
  }

  for (const output of [
    { status: 0, stdout: 'not JSON' },
    { status: 0, stdout: '{"ok":true}' },
    { status: 0, stdout: '{"ok":true,"probe":2}' },
    { status: 0, stdout: '{"ok":false,"probe":1}' },
    { status: 1, stdout: '{"ok":true,"probe":1}' },
    { status: 0, stdout: success.stdout + success.stdout },
  ]) {
    it(`refuses invalid success output ${JSON.stringify(output)}`, async () => {
      assert.equal(syncProbe(output).report.ok, false)
      assert.equal((await probeRuntime({ exe: '/chosen/node', keeper, spawn: fakeSpawn([version, output], []) })).ok, false)
    })
  }

  it('waits for a timed-out child to be reaped before returning', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let child, killed = false, settled = false
    const pending = probeRuntime({ exe: '/chosen/node', keeper, spawn: () => {
      child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = (signal) => { assert.equal(signal, 'SIGKILL'); killed = true }
      return child
    } }).then(report => { settled = true; return report })
    t.mock.timers.tick(5000)
    assert.equal(killed, true)
    assert.equal(child.stdout.destroyed, true)
    assert.equal(child.stderr.destroyed, true)
    await Promise.resolve()
    assert.equal(settled, false)
    child.emit('close', null, 'SIGKILL')
    assert.equal((await pending).code, 'timeout')
  })

  it('kills an output-flooding child and waits for close', async () => {
    let child, killed = false, settled = false
    const pending = probeRuntime({ exe: '/chosen/node', keeper, spawn: () => {
      child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = (signal) => { assert.equal(signal, 'SIGKILL'); killed = true }
      return child
    } }).then(report => { settled = true; return report })
    child.stdout.write('x'.repeat(65537))
    assert.equal(killed, true)
    assert.equal(child.stdout.destroyed, true)
    assert.equal(child.stderr.destroyed, true)
    await Promise.resolve()
    assert.equal(settled, false)
    child.emit('close', null, 'SIGKILL')
    assert.equal((await pending).code, 'bad-output')
  })

  it('bounds and reaps real flooding and hung interpreters', { skip: process.platform === 'win32', timeout: 12000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-bounds-'))
    try {
      const flood = join(dir, 'flood')
      writeFileSync(flood, `#!${process.execPath}\nprocess.stdout.write('x'.repeat(1000000)); setInterval(() => {}, 1000)\n`, { mode: 0o700 })
      assert.equal(probeNodeVersionSync({ exe: flood }).code, 'bad-output')
      assert.equal((await probeRuntime({ exe: flood, keeper })).code, 'bad-output')
      const hung = join(dir, 'hung')
      const pidfile = join(dir, 'pid')
      writeFileSync(hung, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); setInterval(() => {}, 1000)\n`, { mode: 0o700 })
      const result = await probeRuntime({ exe: hung, keeper })
      assert.equal(result.code, 'timeout')
      const pid = Number(readFileSync(pidfile, 'utf8'))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('finishes a timeout even when a descendant holds the interpreter pipes open', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-inherited-pipe-'))
    const pidfile = join(dir, 'pids')
    const stopfile = join(dir, 'stop')
    const exe = join(dir, 'node')
    const descendant = `const fs=require('node:fs');setInterval(() => {if(fs.existsSync(${JSON.stringify(stopfile)}))process.exit(0)},10);setTimeout(() => process.exit(0),10000)`
    writeFileSync(exe, `#!${process.execPath}\nconst {spawn}=require('node:child_process')\nconst child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','inherit','inherit']})\nrequire('node:fs').writeFileSync(${JSON.stringify(pidfile)}, JSON.stringify([process.pid,child.pid]))\nsetInterval(() => {}, 1000)\n`, { mode: 0o700 })
    let report, deadline
    const pending = probeRuntime({ exe, keeper }).then(value => { report = value })
    try {
      await Promise.race([pending, new Promise(resolve => { deadline = setTimeout(resolve, 6500) })])
      assert.ok(report, 'preflight must finish after killing the interpreter despite inherited output pipes')
      assert.equal(report.code, 'timeout')
      const [pid] = JSON.parse(readFileSync(pidfile, 'utf8'))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      clearTimeout(deadline)
      writeFileSync(stopfile, '')
      await pending
      if (existsSync(pidfile)) {
        const [, pid] = JSON.parse(readFileSync(pidfile, 'utf8'))
        const until = Date.now() + 1000
        while (Date.now() < until) {
          try { process.kill(pid, 0) } catch { break }
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('formats every replacement site and carries the report on errors', () => {
    const report = { exe: '/bad/node', version: 'v22.12.0', code: 'unsupported-version' }
    for (const [site, step] of [['service', 'chroxy service install'], ['deploy', 'next deploy tick'], ['supervisor', 'Node.js 22.13'], ['preview', 'PREVIEW_DAEMON_NODE_DIR']]) {
      const text = formatRuntimeRefusal(report, site)
      assert.ok(text.includes('/bad/node'))
      assert.ok(text.includes('22.13'))
      assert.ok(text.includes(step))
      const error = new RuntimeRefusedError(report, site)
      assert.equal(error.message, text)
      assert.equal(error.report, report)
    }
  })

  it('offers a bounded CLI for shell callers', () => {
    const result = spawnSync(process.execPath, [preflight, '--exe', process.execPath, '--keeper', keeper, '--site', 'preview'], { encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
    const bad = spawnSync(process.execPath, [preflight, '--exe', '/missing/node', '--keeper', keeper, '--site', 'preview'], { encoding: 'utf8', timeout: 20000 })
    assert.equal(bad.status, 1)
    assert.ok(bad.stderr.includes('PREVIEW_DAEMON_NODE_DIR'))
  })

  it('refuses through a symlinked CLI path instead of silently skipping main', { skip: process.platform === 'win32' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'preflight-entry-'))
    try {
      const entry = join(dir, 'preflight.js')
      symlinkSync(preflight, entry)
      const result = spawnSync(process.execPath, [entry, '--exe', '/missing/node', '--keeper', keeper, '--site', 'preview'], { encoding: 'utf8', timeout: 20000 })
      assert.equal(result.status, 1)
      assert.ok(result.stderr.includes('PREVIEW_DAEMON_NODE_DIR'))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
