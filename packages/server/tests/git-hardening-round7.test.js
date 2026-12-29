import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync, utimesSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as isolation from '../src/session-isolation.js'
import * as hardening from '../src/git-hardening.js'
import { getGitBinary } from '../src/git-binary.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { runCli } from './cli/__helpers/spawn-cli.js'

const GIT = getGitBinary()
const quote = value => process.platform === 'win32'
  ? `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, ch => ch + ch)}'`
  : `'${value.replaceAll("'", "'\\''")}'`
// Echo a quoted argument back through the shell its quoting targets.
const shellEcho = (argument, env) => process.platform === 'win32'
  ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write(${argument})`], { env, encoding: 'utf8' })
  : execFileSync('/bin/sh', ['-c', `printf '%s' ${argument}`], { env, encoding: 'utf8' })

describe('host proxy selection and isolation registry locking', () => {
  let root, repo, env, saved
  const git = (...args) => execFileSync(GIT, args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
  const remember = cwd => isolation.rememberSessionGitBoundary({ cwd, sandbox: true })
  const lockPath = () => join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json.lock')
  const writeLock = value => {
    mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true })
    writeFileSync(lockPath(), value)
  }
  const proxy = name => {
    const marker = join(root, `${name}.json`)
    const bridge = join(root, `${name}.cjs`)
    // Serve the git protocol through pipes, without opening a network socket.
    writeFileSync(bridge, `const fs = require('node:fs')
const cp = require('node:child_process')
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))
function read(n) { const b = Buffer.alloc(n); let p = 0; while (p < n) { const k = fs.readSync(0, b, p, n - p, null); if (!k) throw Error('short request'); p += k } return b }
read(parseInt(read(4).toString(), 16) - 4)
const r = cp.spawnSync(${JSON.stringify(GIT)}, ['upload-pack', ${JSON.stringify(repo)}], { stdio: 'inherit' })
process.exit(r.status ?? 1)
`)
    const path = join(root, name)
    writeFileSync(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(bridge)} "$@"\n`, { mode: 0o700 })
    return { path, marker }
  }
  beforeEach(() => {
    saved = { ...process.env }
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-round7-')))
    process.env.HOME = join(root, 'home')
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    process.env.GIT_CONFIG_GLOBAL = join(process.env.HOME, '.gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    mkdirSync(process.env.HOME)
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '')
    env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_CONFIG_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key]
    }
    for (const key of ['GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL']) delete env[key]
    repo = join(root, 'repo')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
  })
  afterEach(() => {
    for (const key of ['HOME', 'CHROXY_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('leaves a host-limited proxy in git config and runs it for its matching host', async () => {
    const limited = proxy('limited')
    git('config', '--global', 'core.gitProxy', `${limited.path} for example.invalid`)
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    const configuredEnv = hardening.gitConfigEnv(config.args, { ...env, GIT_PROXY_COMMAND: 'inherited' })
    assert.equal(Object.hasOwn(configuredEnv, 'GIT_PROXY_COMMAND'), false)
    const result = await hardening.execFileWithGitConfig(GIT, ['ls-remote', 'git://example.invalid/repository'], { cwd: repo, env, timeout: 5000 })
    assert.equal(result.stdout, '')
    assert.deepEqual(JSON.parse(readFileSync(limited.marker, 'utf8')), ['example.invalid', '9418'])
  })

  it('preserves host selection across trusted proxy entries for other hosts', async () => {
    const limited = proxy('limited')
    const fallback = proxy('fallback')
    git('config', '--global', '--add', 'core.gitProxy', `${limited.path} for example.invalid`)
    git('config', '--global', '--add', 'core.gitProxy', fallback.path)
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    assert.equal(Object.hasOwn(hardening.gitConfigEnv(config.args, env), 'GIT_PROXY_COMMAND'), false)
    for (const host of ['other.invalid', 'example.invalid']) {
      const result = await hardening.execFileWithGitConfig(GIT, ['ls-remote', `git://${host}/repository`], { cwd: repo, env, timeout: 5000 })
      assert.equal(result.stdout, '')
    }
    assert.deepEqual(JSON.parse(readFileSync(fallback.marker, 'utf8')), ['other.invalid', '9418'])
    assert.deepEqual(JSON.parse(readFileSync(limited.marker, 'utf8')), ['example.invalid', '9418'])
  })

  it('leaves multiple unrestricted trusted proxies to git selection', async () => {
    const first = proxy('first')
    const second = proxy('second')
    git('config', '--global', '--add', 'core.gitProxy', first.path)
    git('config', '--global', '--add', 'core.gitProxy', second.path)
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    assert.equal(Object.hasOwn(hardening.gitConfigEnv(config.args, env), 'GIT_PROXY_COMMAND'), false)
    await hardening.execFileWithGitConfig(GIT, ['ls-remote', 'git://example.invalid/repository'], { cwd: repo, env, timeout: 5000 })
    assert.equal(existsSync(first.marker), true)
    assert.equal(existsSync(second.marker), false)
  })

  it('maps a single trusted none proxy to an empty environment value', async () => {
    git('config', '--global', 'core.gitProxy', 'none')
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    assert.ok(config.args.includes('core.gitproxy=none'))
    assert.equal(hardening.gitConfigEnv(config.args, { ...env, GIT_PROXY_COMMAND: 'inherited' }).GIT_PROXY_COMMAND, '')
  })

  it('still refuses a local proxy in every runner when a global proxy is host-limited', async () => {
    const limited = proxy('limited')
    const local = proxy('local')
    git('config', '--global', 'core.gitProxy', `${limited.path} for example.invalid`)
    git('config', 'core.gitProxy', local.path)
    const args = ['ls-remote', 'git://example.invalid/repository']
    await assert.rejects(hardening.execFileWithGitConfig(GIT, args, { cwd: repo, env }), /disabled/)
    assert.throws(() => hardening.execFileWithGitConfigSync(GIT, args, { cwd: repo, env }), /disabled/)
    assert.throws(() => hardening.spawnWithGitConfigSync(GIT, args, { cwd: repo, env }), /disabled/)
    assert.equal(existsSync(local.marker), false)
    assert.equal(existsSync(limited.marker), false)
  })

  it('names the blocking registration and shell-quotes its release command in errors and logs', () => {
    const parent = join(root, "parent's \u2019 $folder `name`")
    const child = join(parent, 'child')
    mkdirSync(child, { recursive: true })
    remember(parent)
    const messages = []
    const listener = entry => messages.push(entry.message)
    addLogListener(listener)
    try {
      const command = `chroxy isolation release ${quote(parent)}`
      assert.throws(() => isolation.assertHostGitAllowed(child), err => err.message.endsWith(command))
      assert.ok(messages.some(message => message.endsWith(command)))
      const argument = command.slice('chroxy isolation release '.length)
      assert.equal(shellEcho(argument, env), parent)
      assert.equal(isolation.isolatedGitError(parent).endsWith(command), true)
      assert.ok(isolation.releaseIsolatedRoot(parent).removed > 0)
      assert.doesNotThrow(() => isolation.assertHostGitAllowed(child))
    } finally { removeLogListener(listener) }
  })

  it('names the ancestor that still covers a path after CLI release', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    remember(repo)
    remember(child)
    const result = await runCli(['isolation', 'release', child], { home: process.env.HOME, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR } })
    assert.equal(result.code, 0, result.stderr)
    const line = result.stdout.split('\n').find(line => line.startsWith('An ancestor registration'))
    assert.ok(line?.includes(repo), result.stdout)
    assert.equal(isolation.listIsolatedRoots().length, 1)
  })

  it('keeps a dead-pid registry lock and names its holder and quoted path on timeout', () => {
    const child = spawnSync(process.execPath, ['-e', ''], { env, timeout: 5000 })
    assert.equal(child.status, 0)
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
    process.env.CHROXY_CONFIG_DIR = join(root, "holder's $config `name`")
    const body = JSON.stringify({ pid: child.pid, timestamp: Date.now() - 60000 })
    writeLock(body)
    assert.throws(() => remember(repo), err => {
      assert.ok(/lock.*timed out/i.test(err.message), err.message)
      assert.ok(err.message.includes(`pid: ${child.pid}`), err.message)
      assert.ok(/age: 6\d{4}ms/.test(err.message), err.message)
      const suffix = `if no chroxy process is running, remove ${quote(lockPath())}`
      assert.ok(err.message.endsWith(suffix), err.message)
      assert.equal(shellEcho(quote(lockPath()), env), lockPath())
      return true
    })
    assert.equal(readFileSync(lockPath(), 'utf8'), body)
    assert.deepEqual(isolation.listIsolatedRoots(), [])
  })

  it('keeps a live-pid lock even after 30 seconds and names its path on timeout', () => {
    const body = JSON.stringify({ pid: process.pid, timestamp: Date.now() - 60000 })
    writeLock(body)
    const old = new Date(Date.now() - 60000)
    utimesSync(lockPath(), old, old)
    assert.throws(() => remember(repo), err => /lock.*timed out/i.test(err.message) && err.message.includes(lockPath()))
    assert.equal(readFileSync(lockPath(), 'utf8'), body)
    assert.deepEqual(isolation.listIsolatedRoots(), [])
  })

  it('keeps an old lock when its holder cannot be confirmed', () => {
    writeLock('held')
    const old = new Date(Date.now() - 31000)
    utimesSync(lockPath(), old, old)
    assert.throws(() => remember(repo), err => /lock.*timed out/i.test(err.message) && /pid: unknown, age: 3\d{4}ms/.test(err.message))
    assert.equal(readFileSync(lockPath(), 'utf8'), 'held')
    assert.deepEqual(isolation.listIsolatedRoots(), [])
  })

  for (const change of ['replace', 'remove']) {
    it(`keeps registration successful when its lock is ${change === 'replace' ? 'replaced by another holder' : 'removed'} before cleanup`, t => {
      const rename = fs.renameSync
      const unlink = fs.unlinkSync
      const registry = join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json')
      const replacement = JSON.stringify({ pid: process.pid, timestamp: Date.now(), holder: 'replacement' })
      let metadata
      t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to)
        if (to !== registry) return
        metadata = JSON.parse(readFileSync(lockPath(), 'utf8'))
        if (change === 'replace') {
          rename(lockPath(), `${lockPath()}.original`)
          writeFileSync(lockPath(), replacement, { flag: 'wx' })
        } else unlink(lockPath())
      })
      syncBuiltinESMExports()
      try {
        assert.doesNotThrow(() => remember(repo))
        assert.equal(metadata.pid, process.pid)
        assert.ok(Number.isFinite(metadata.timestamp) && metadata.timestamp > 0)
        assert.ok(isolation.listIsolatedRoots().some(record => record.path === repo))
        if (change === 'replace') assert.equal(readFileSync(lockPath(), 'utf8'), replacement)
        else assert.equal(existsSync(lockPath()), false)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    })
  }

  it('keeps a successful update successful when lock cleanup is unavailable', t => {
    const unlink = fs.unlinkSync
    t.mock.method(fs, 'unlinkSync', path => {
      if (path === lockPath()) throw Object.assign(new Error('Lock cleanup unavailable'), { code: 'EACCES' })
      return unlink(path)
    })
    syncBuiltinESMExports()
    try {
      assert.doesNotThrow(() => remember(repo))
      assert.ok(isolation.listIsolatedRoots().some(record => record.path === repo))
      assert.equal(existsSync(lockPath()), true)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })

  it('accounts for every concurrent registration with a stale lock and after manual removal', { timeout: 20000 }, async () => {
    const child = spawnSync(process.execPath, ['-e', ''], { env, timeout: 5000 })
    assert.equal(child.status, 0)
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
    const body = JSON.stringify({ pid: child.pid, timestamp: Date.now() - 60000 })
    writeLock(body)
    const registry = join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json')
    const previous = Array.from({ length: 30000 }, (_, i) => ({ path: join(root, `previous-${i}`), commonDir: null }))
    writeFileSync(registry, JSON.stringify({ version: 1, roots: previous }))
    const module = new URL('../src/session-isolation.js', import.meta.url).href
    const worker = `
      const { rememberSessionGitBoundary } = await import(${JSON.stringify(module)})
      process.send('ready')
      process.once('message', cwd => {
        const now = Date.now
        let ticks = 0
        // Advance the deadline clock to keep contention waits short.
        Date.now = () => now() + (ticks += 100)
        let result
        try {
          rememberSessionGitBoundary({ cwd, sandbox: true })
          result = { cwd, registered: true }
        } catch (err) { result = { cwd, registered: false, error: err.message, code: err.code } }
        Date.now = now
        process.stdout.write(JSON.stringify(result))
        process.disconnect()
      })
    `
    for (const phase of ['stale', 'available']) {
      const contenders = Array.from({ length: 12 }, (_, i) => {
        const cwd = join(root, `${phase}-${i}`)
        mkdirSync(cwd)
        const child = spawn(process.execPath, ['--import', './tests/_setup.mjs', '--input-type=module', '-e', worker], {
          env, timeout: 10000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        })
        let stdout = '', stderr = ''
        child.stdout.on('data', data => { stdout += data })
        child.stderr.on('data', data => { stderr += data })
        const ready = new Promise((resolve, reject) => {
          child.once('message', message => message === 'ready' ? resolve() : reject(new Error(String(message))))
          child.once('error', reject)
          child.once('close', () => reject(new Error(`Worker closed before ready: ${stderr}`)))
        })
        const done = new Promise((resolve, reject) => {
          child.once('error', reject)
          child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
        })
        return { child, cwd, ready, done }
      })
      try {
        await Promise.all(contenders.map(contender => contender.ready))
        for (const contender of contenders) contender.child.send(contender.cwd)
        const results = await Promise.all(contenders.map(contender => contender.done))
        const paths = new Set(isolation.listIsolatedRoots().map(record => record.path))
        assert.ok(previous.every(record => paths.has(record.path)), 'existing registrations remain present')
        let registered = 0
        for (const result of results) {
          assert.equal(result.code, 0, result.stderr || String(result.signal))
          assert.equal(result.stderr, '')
          const outcome = JSON.parse(result.stdout)
          assert.equal(paths.has(outcome.cwd), outcome.registered, `registration outcome for ${outcome.cwd}`)
          if (outcome.registered) registered++
          else {
            assert.ok(/lock.*timed out/i.test(outcome.error), outcome.error)
            assert.equal(outcome.code, undefined, 'cleanup did not throw a filesystem error')
          }
        }
        if (phase === 'stale') {
          assert.equal(registered, 0, 'the stale lock remains held until manually removed')
          assert.equal(readFileSync(lockPath(), 'utf8'), body)
          rmSync(lockPath())
        } else {
          assert.ok(registered > 0, 'contenders can register after manual removal')
          assert.equal(existsSync(lockPath()), false)
        }
      } finally {
        for (const contender of contenders) {
          if (contender.child.exitCode === null && contender.child.signalCode === null) contender.child.kill('SIGKILL')
        }
        await Promise.allSettled(contenders.map(contender => contender.done))
      }
    }
  })
})
