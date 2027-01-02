import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { probeRuntimeSync, probeRuntime, probeNodeVersionSync, keeperScriptFor, RuntimeRefusedError, formatRuntimeRefusal, keeperArgs, keeperNodeArgs, keeperNodeOptions, cleanEnv } from '../src/runtime-preflight.js'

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
  it('applies NODE_OPTIONS only when the caller passes it', async () => {
    const broken = '--invalid-inherited-option'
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

  it('uses the replacement preloads in both probes and refuses a broken launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-preload-'))
    try {
      const preload = join(dir, 'preload.cjs')
      writeFileSync(preload, "throw new Error('replacement cannot start')")
      for (const probe of [probeRuntimeSync, probeRuntime]) {
        assert.equal((await probe({ exe: process.execPath, keeper, nodeArgs: ['--require', preload, '--inspect-brk=0'] })).ok, false)
        assert.equal((await probe({ exe: process.execPath, keeper, nodeOptions: `--require ${preload} "--inspect-brk=0"` })).ok, false)
        assert.equal((await probe({ exe: process.execPath, keeper, nodeArgs: ['--no-experimental-sqlite'] })).code, 'sqlite-unavailable')
        assert.equal((await probe({ exe: process.execPath, keeper, nodeOptions: '--no-experimental-sqlite' })).code, 'sqlite-unavailable')
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('refuses a missing require file in arguments and NODE_OPTIONS', async () => {
    for (const probe of [probeRuntimeSync, probeRuntime]) {
      for (const launch of [{ nodeArgs: ['--require', '/missing-chroxy-preload.cjs'] }, { nodeOptions: '--require /missing-chroxy-preload.cjs' }]) {
        assert.equal((await probe({ exe: process.execPath, keeper, ...launch })).ok, false)
      }
    }
  })

  it('removes inspectors but preserves preloads in the effective probe launch', async () => {
    for (const async of [false, true]) {
      const calls = []
      const launch = { exe: '/chosen/node', keeper, nodeArgs: ['--inspect-port', '0', '--inspect-brk=0', '--require', '/literal.cjs'], nodeOptions: '"--inspect-brk=0" --require /literal.cjs' }
      const report = async
        ? await probeRuntime({ ...launch, spawn: fakeSpawn([version, success], calls) })
        : probeRuntimeSync({ ...launch, spawnSync: (...args) => { calls.push(args); return calls.length === 1 ? version : success } })
      assert.equal(report.ok, true)
      assert.deepEqual(calls[1][1].slice(1, 4), ['--require', '/literal.cjs', keeper])
      assert.ok(!calls[1][1].some(arg => arg.startsWith('--inspect')))
      assert.equal(calls[1][2].env.NODE_OPTIONS, '--require /literal.cjs')
    }
  })

  it('preserves delimiters and inspector text inside a quoted preload filename', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-delimiter-'))
    try {
      const preload = join(dir, 'file --inspect=0 preload.cjs')
      writeFileSync(preload, "process.stdout.write('unterminated')")
      for (const probe of [probeRuntimeSync, probeRuntime]) {
        assert.equal((await probe({ exe: process.execPath, keeper, nodeArgs: ['--'] })).ok, true)
        assert.equal((await probe({ exe: process.execPath, keeper, nodeOptions: `--require "${preload.replaceAll('\\', '\\\\')}" --inspect=0` })).ok, true)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('removes underscore loader aliases from arguments and NODE_OPTIONS', () => {
    for (const flag of ['--experimental_loader', '--experimental-loader']) {
      assert.deepEqual(keeperNodeArgs([flag, 'loader.mjs', '--no-warnings']), ['--no-warnings'])
      assert.deepEqual(keeperNodeArgs([`${flag}=loader.mjs`, '--no-warnings']), ['--no-warnings'])
      assert.equal(keeperNodeOptions(`${flag}=loader.mjs --max_old_space_size=512`), '--max_old_space_size=512')
    }
  })

  it('removes inherited eval print and input-type flags while preserving runtime flags', () => {
    for (const flag of ['--eval', '--print', '--input-type', '--input_type', '-e', '-p']) {
      assert.deepEqual(keeperNodeArgs([flag, 'payload', '--no-warnings']), ['--no-warnings'])
      assert.deepEqual(keeperNodeArgs([`${flag}=payload`, '--no-warnings']), ['--no-warnings'])
    }
    assert.deepEqual(keeperNodeArgs(['-eprocess.exit(1)', '-pprocess.pid', '-rpreload.cjs', '--import=preload.mjs', '--max_old_space_size=512']), ['--max_old_space_size=512'])
  })

  it('shares safe launch arguments and environment with own mode', () => {
    const flags = ['--require', 'a b.cjs', '-rattached.cjs', '-r=attached.cjs', '--import=x.mjs', '--loader', 'x.mjs', '--experimental-loader=x.mjs', '--max-old-space-size=512', '--expose-gc']
    assert.deepEqual(keeperNodeArgs(flags), ['--max-old-space-size=512'])
    assert.equal(keeperNodeOptions(String.raw`--requ\ire "a \"quoted\" name.cjs" --max-old-space-size=512`), '--max-old-space-size=512')
    assert.equal(keeperNodeOptions('--require "a name.cjs" --import="x y.mjs" "--loader" "other file.mjs" --experimental-loader=x --max-old-space-size=512'), '--max-old-space-size=512')
    assert.deepEqual(keeperArgs(flags, '/keeper', ['--own', '--dir', '/data']), ['--disable-warning=ExperimentalWarning', '--max-old-space-size=512', '/keeper', '--own', '--dir', '/data'])
    const saved = process.env.LD_LIBRARY_PATH
    process.env.LD_LIBRARY_PATH = '/runtime/lib'
    try {
      const env = cleanEnv(keeperNodeOptions('--require "missing preload.cjs" --max-old-space-size=512'))
      assert.equal(env.LD_LIBRARY_PATH, '/runtime/lib')
      assert.equal(env.NODE_OPTIONS, '--max-old-space-size=512')
    } finally {
      if (saved === undefined) delete process.env.LD_LIBRARY_PATH
      else process.env.LD_LIBRARY_PATH = saved
    }
  })

  it('allows only numeric memory flags, sqlite and plain warning switches for keepers', () => {
    const allowed = ['--experimental-sqlite', '--no-warnings', '--disable-warning=ExperimentalWarning', '--disable-warning=DEP0040', '--disable-warning=TEST_WARNING']
    for (const flag of ['max-old-space-size', 'max-semi-space-size', 'stack-size']) {
      for (const spelling of [flag, flag.replaceAll('-', '_')]) {
        allowed.push(`--${spelling}=512`, `--${spelling}`, '1024')
      }
    }
    assert.deepEqual(keeperNodeArgs(allowed), allowed)
    assert.equal(keeperNodeOptions(allowed.join(' ')), allowed.join(' '))
    const rejected = ['--experimental-config-file', 'config.json', '--experimental-default-config-file', '--test-rerun-failures', 'results.json', '--test-new-operand', 'words', '--expose-gc', '--', '--max-old-space-size=-1', '--stack-size=1.5', '--max-semi-space-size', 'NaN', '--disable-warning=bad/path', '--no-warnings=1']
    assert.deepEqual(keeperNodeArgs(rejected), [])
    assert.equal(keeperNodeOptions(rejected.join(' ')), '')
    assert.equal(keeperNodeOptions(String.raw`--requ\ire preload.cjs "--no-warnings" '--experimental-sqlite' --stack-size=\512 --max-old-space-size=512`), '--max-old-space-size=512')
    assert.equal(keeperNodeOptions(String.raw`--require "/a --max-old-space-size=1 \" --no-warnings b.cjs" --stack-size=900`), '--stack-size=900')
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

  it('formats paths and repairs at every site without environment values', () => {
    const reasons = ['unsupported-version', 'wrapper-unreadable', 'wrapper-unparseable', 'service-unresolved', 'probe-script-missing', 'write-failed', 'lock-failed']
    for (const code of reasons) for (const site of ['service', 'doctor', 'deploy', 'supervisor', 'preview']) {
      const report = { code, exe: '/bad/node', wrapper: '/fixture/wrapper', keeper: '/fixture/state-keeper.js', detail: 'PRIVATE_ENV_VALUE' }
      const text = formatRuntimeRefusal(report, site)
      assert.ok(text.includes('/bad/node') && text.includes('/fixture/state-keeper.js'))
      assert.ok(!text.includes('PRIVATE_ENV_VALUE') && !text.includes('brew upgrade'))
      assert.ok(!text.includes('Node.js at undefined'))
      if (site === 'service') assert.ok(text.includes('--force from the intended tree'))
      if (site === 'deploy') assert.ok(text.includes('next deploy tick'))
      const error = new RuntimeRefusedError(report, site)
      assert.equal(error.message, text)
      assert.equal(error.report, report)
    }
    assert.ok(formatRuntimeRefusal({ code: 'wrapper-unreadable', wrapper: '/fixture/wrapper' }, 'doctor').includes('/fixture/wrapper'))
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

  it('preserves host paths but clears Node options and secrets, bounds output and time, and removes the temp directory', () => {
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
        assert.equal(options.env.HOME, process.env.HOME)
        assert.equal(options.env.PATH, process.env.PATH)
        assert.ok(Object.keys(options.env).every(k => !/TOKEN|SECRET|CHROXY_|API_KEY/.test(k)))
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

  it('reaps an aborted probe before removing its temporary folder', async () => {
    const controller = new AbortController()
    const calls = []
    const fake = fakeSpawn([version, success], calls)
    const report = await probeRuntime({ exe: '/node', keeper, signal: controller.signal, spawn: (...args) => {
      const child = fake(...args)
      if (args[1].includes('--probe')) controller.abort()
      return child
    } })
    assert.equal(report.ok, false)
    assert.equal(existsSync(calls[1][1].at(-1)), false)
  })

  for (const cause of ['timeout', 'bad-output']) {
    it(`reaps the ${cause} child before returning`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let child, killed = false, settled = false
      const pending = probeRuntime({ exe: '/chosen/node', keeper, spawn: () => {
        child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = signal => { assert.equal(signal, 'SIGKILL'); killed = true }
        return child
      } }).then(report => { settled = true; return report })
      if (cause === 'timeout') t.mock.timers.tick(5000)
      else child.stdout.write('x'.repeat(65537))
      assert.equal(killed, true)
      assert.equal(child.stdout.destroyed, true)
      assert.equal(child.stderr.destroyed, true)
      await Promise.resolve()
      assert.equal(settled, false)
      child.emit('close', null, 'SIGKILL')
      assert.equal((await pending).code, cause)
    })
  }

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
