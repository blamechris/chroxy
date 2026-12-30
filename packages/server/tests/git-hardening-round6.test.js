import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync, renameSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as isolation from '../src/session-isolation.js'
import * as hardening from '../src/git-hardening.js'
import { getGitBinary } from '../src/git-binary.js'
import { trustFolder, scanFolderSettings } from '../src/folder-trust.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { createGitOps } from '../src/ws-file-ops/git.js'
import { createReaderOps } from '../src/ws-file-ops/reader.js'
import { CheckpointManager } from '../src/checkpoint-manager.js'
import { surveySessionPrStatus } from '../src/session-pr-status.js'
import { surveySessionPrThreads } from '../src/session-pr-threads.js'
import { runCli } from './cli/__helpers/spawn-cli.js'

const GIT = getGitBinary()
const execAsync = promisify(execFile)
const quote = isolation.shellQuote
// Quotes for scripts run by the POSIX shell git uses.
const posixQuote = value => `'${value.replaceAll("'", "'\\''")}'`

describe('git transport and persistent boundary behavior', () => {
  let root, repo, env, saved
  const gitAt = (cwd, ...args) => execFileSync(GIT, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
  const git = (...args) => gitAt(repo, ...args)
  const registry = () => join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json')
  const remember = cwd => isolation.rememberSessionGitBoundary({ cwd, sandbox: true })
  const saveRoots = roots => {
    mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true })
    writeFileSync(registry(), JSON.stringify({ version: 1, roots }))
  }
  const init = path => { mkdirSync(path); gitAt(path, 'init', '-q', '-b', 'main') }
  const script = (name, body) => {
    const path = join(root, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
    return path
  }
  beforeEach(() => {
    saved = { ...process.env }
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-round6-')))
    const home = join(root, 'home')
    mkdirSync(home)
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Test\n email = test@example.com\n[commit]\n gpgSign = false\n')
    env = { ...process.env, HOME: home }
    for (const key of ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH']) delete env[key]
    repo = join(root, 'repo')
    init(repo)
    writeFileSync(join(repo, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial')
  })
  afterEach(() => {
    for (const key of ['CHROXY_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('uses the trusted proxy during a real git-protocol lazy fetch and refuses local proxy config in every runner', async () => {
    git('config', 'uploadpack.allowFilter', 'true')
    git('config', 'uploadpack.allowAnySHA1InWant', 'true')
    const clone = join(root, 'partial')
    gitAt(root, '-c', 'protocol.file.allow=always', 'clone', '--filter=blob:none', '--no-checkout', `file://${repo}`, clone)
    const blob = git('rev-parse', 'HEAD:file.txt').trim()
    assert.ok(gitAt(clone, 'rev-list', '--objects', '--all', '--missing=print').includes(`?${blob}`))
    const marker = join(root, 'local-proxy-ran')
    const local = script('local-proxy', `echo ran > ${posixQuote(marker)}\nexit 1`)
    // Consume the git protocol's initial request, then serve upload-pack over
    // the existing pipes. This exercises git:// without opening a socket.
    const bridge = join(root, 'proxy.cjs')
    writeFileSync(bridge, `const fs = require('node:fs')\nconst cp = require('node:child_process')\nfunction read(n) { const b = Buffer.alloc(n); let p = 0; while (p < n) { const k = fs.readSync(0, b, p, n - p, null); if (!k) throw Error('short request'); p += k } return b }\nconst size = parseInt(read(4).toString(), 16)\nread(size - 4)\nconst r = cp.spawnSync(${JSON.stringify(GIT)}, ['upload-pack', ${JSON.stringify(repo)}], { stdio: 'inherit' })\nprocess.exit(r.status ?? 1)\n`)
    const trusted = script('trusted-proxy', `exec ${posixQuote(process.execPath)} ${posixQuote(bridge)}`)
    git('config', '--global', 'core.gitProxy', trusted)
    gitAt(clone, 'config', 'remote.origin.url', 'git://fixture/repository')
    gitAt(clone, 'config', 'core.gitProxy', local)
    const config = await hardening.sessionGitConfigArgs(clone, { env })
    const result = await execAsync(GIT, [...config.args, 'cat-file', '-p', blob], { cwd: clone, env: hardening.gitConfigEnv(config.args, env), timeout: 5000 })
    assert.equal(existsSync(marker), false, 'local proxy must not run during lazy fetch')
    assert.equal(result.stdout, 'initial\n')
    assert.ok(config.blockedBy.includes('core.gitproxy'))
    await assert.rejects(hardening.execFileWithGitConfig(GIT, ['cat-file', '-p', blob], { cwd: clone, env }), /disabled/)
    assert.throws(() => hardening.execFileWithGitConfigSync(GIT, ['status'], { cwd: clone, env }), /disabled/)
    assert.throws(() => hardening.spawnWithGitConfigSync(GIT, ['status'], { cwd: clone, env }), /disabled/)
  })

  it('refuses a git-protocol promisor with a local proxy before lazy fetch invokes it', async () => {
    const marker = join(root, 'proxy-ran')
    const proxy = script('local-proxy', `echo ran > ${posixQuote(marker)}\nexit 1`)
    git('config', 'extensions.partialClone', 'origin')
    git('config', 'remote.origin.promisor', 'true')
    git('config', 'remote.origin.url', 'git://fixture/repository')
    git('config', 'core.gitProxy', proxy)
    await assert.rejects(hardening.execFileWithGitConfig(GIT, ['cat-file', '-p', '1234567890123456789012345678901234567890'], { cwd: repo, env, timeout: 5000 }))
    assert.equal(existsSync(marker), false, 'local proxy must not run during missing-blob lookup')
  })

  it('sets an empty proxy environment value when there is no trusted proxy', async () => {
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    assert.equal(hardening.gitConfigEnv(config.args, { ...env, GIT_PROXY_COMMAND: 'inherited-proxy' }).GIT_PROXY_COMMAND, '')
  })

  for (const order of ['parent-first', 'child-first', 'loaded']) {
    it(`keeps an external common directory and descendant identity with ${order} roots`, () => {
      const parent = join(root, 'parent')
      mkdirSync(parent)
      const wt = join(parent, 'wt')
      git('worktree', 'add', '--detach', wt, 'HEAD')
      if (order === 'parent-first') remember(parent)
      remember(wt)
      if (order === 'child-first') remember(parent)
      if (order === 'loaded') {
        const records = isolation.listIsolatedRoots()
        saveRoots([{ path: parent, commonDir: null, gitDir: null }, ...records])
      }
      assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
      const moved = join(root, 'moved')
      renameSync(wt, moved)
      rmSync(join(moved, '.git'))
      assert.throws(() => isolation.assertHostGitAllowed(moved), /isolated sessions/)
    })
  }

  it('trusts only the exact canonical registration and keeps descendants registered', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    remember(child)
    const scan = scanFolderSettings(repo)
    assert.equal((await trustFolder(repo, scan.digest)).ok, true)
    assert.ok(isolation.listIsolatedRoots().some(r => r.path === child))
    assert.throws(() => isolation.assertHostGitAllowed(child), /isolated sessions/)
    remember(repo)
    const alias = join(root, 'alias')
    symlinkSync(repo, alias)
    assert.equal((await trustFolder(alias, scanFolderSettings(alias).digest)).ok, true)
    assert.ok(!isolation.listIsolatedRoots().some(r => r.path === repo))
    assert.ok(isolation.listIsolatedRoots().some(r => r.path === child))
  })

  for (const source of ['default', 'GIT_SSH', 'global', 'inherited']) {
    const posixOnly = process.platform === 'win32' && (source === 'default' || source === 'global')
    it(`supports SSH push and lazy fetch with ${source} SSH selection and ignores local sshCommand`, { skip: posixOnly ? 'the fixture ssh is a POSIX shell script found through a colon-separated PATH or an unquoted sshCommand path' : false }, async () => {
      const remote = join(root, 'remote.git')
      gitAt(root, 'init', '-q', '--bare', remote)
      git('config', 'uploadpack.allowFilter', 'true')
      const clone = join(root, 'partial')
      gitAt(root, '-c', 'protocol.file.allow=always', 'clone', '--filter=blob:none', '--no-checkout', `file://${repo}`, clone)
      const marker = join(root, 'local-ssh-ran')
      const local = script('local-ssh', `echo ran > ${posixQuote(marker)}\nexit 1`)
      const ssh = script('ssh', `case "$*" in *git-receive-pack*) exec ${posixQuote(GIT)} receive-pack ${posixQuote(remote)};; *) exec ${posixQuote(GIT)} upload-pack ${posixQuote(repo)};; esac`)
      const unused = script('unused', 'exit 1')
      const sshEnv = { ...env, GIT_SSH_VARIANT: 'ssh' }
      if (source === 'default') sshEnv.PATH = `${root}:${env.PATH}`
      if (source === 'GIT_SSH') {
        const spaced = join(root, 'ssh with spaces')
        writeFileSync(spaced, readFileSync(ssh), { mode: 0o700 })
        sshEnv.GIT_SSH = spaced
      }
      if (source === 'global' || source === 'inherited') {
        git('config', '--global', 'core.sshCommand', source === 'global' ? ssh : unused)
        sshEnv.GIT_SSH = unused
      }
      if (source === 'inherited') sshEnv.GIT_SSH_COMMAND = posixQuote(ssh)
      git('config', 'core.sshCommand', local)
      gitAt(clone, 'config', 'core.sshCommand', local)
      gitAt(clone, 'config', 'remote.origin.url', 'ssh://fixture/repository')
      const result = await hardening.execFileWithGitConfig(GIT, ['cat-file', '-p', git('rev-parse', 'HEAD:file.txt').trim()], { cwd: clone, env: sshEnv, timeout: 5000 })
      assert.equal(result.stdout, 'initial\n')
      await hardening.execFileWithGitConfig(GIT, ['push', 'ssh://fixture/repository', 'HEAD:refs/heads/main'], { cwd: repo, env: sshEnv, timeout: 5000 })
      assert.equal(gitAt(remote, 'rev-parse', 'refs/heads/main'), git('rev-parse', 'HEAD'))
      assert.equal(existsSync(marker), false)
      const config = await hardening.sessionGitConfigArgs(repo, { env: sshEnv })
      assert.ok(!config.args.includes('core.sshcommand='))
    })
  }

  it('refuses host git when its config directory is inside a legacy registered root', async () => {
    process.env.CHROXY_CONFIG_DIR = join(repo, 'config')
    // New registrations refuse this folder; existing registries still block host git.
    saveRoots([{ path: repo, commonDir: null, gitDir: null }])
    const other = join(root, 'other')
    init(other)
    let calls = 0
    await assert.rejects(hardening.sessionGitConfigArgs(other, { env, execImpl: async () => { calls++; return { stdout: '' } } }), /config directory.*isolated root/i)
    assert.equal(calls, 0)
  })

  it('does not write the registry while listing duplicate or nested legacy entries', async () => {
    const record = { path: repo, commonDir: null, gitDir: null }
    saveRoots([record, record, { ...record, path: join(repo, 'child') }])
    const before = readFileSync(registry(), 'utf8')
    const result = await runCli(['isolation', 'list'], { home: root, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR } })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(readFileSync(registry(), 'utf8'), before)
  })

  it('serializes registration and release against an existing registry lock', async () => {
    remember(repo)
    const before = readFileSync(registry(), 'utf8')
    const lock = `${registry()}.lock`
    writeFileSync(lock, 'held', { flag: 'wx' })
    try {
      assert.throws(() => remember(join(root, 'other')), /lock.*timed out/i)
      assert.throws(() => isolation.releaseIsolatedRoot(repo), /lock.*timed out/i)
      assert.equal(readFileSync(registry(), 'utf8'), before)
    } finally { rmSync(lock) }
    isolation.releaseIsolatedRoot(repo)
    assert.equal(isolation.listIsolatedRoots().length, 0)
    assert.equal(existsSync(lock), false)
  })

  it('retains concurrent registrations from separate processes', async () => {
    const module = new URL('../src/session-isolation.js', import.meta.url).href
    const paths = Array.from({ length: 12 }, (_, i) => join(root, `child-${i}`))
    for (const path of paths) mkdirSync(path)
    await Promise.all(paths.map(path => execAsync(process.execPath, ['--input-type=module', '-e', `import { rememberSessionGitBoundary } from ${JSON.stringify(module)}; rememberSessionGitBoundary({ cwd: ${JSON.stringify(path)}, sandbox: true })`], { env, timeout: 10000 })))
    assert.deepEqual(isolation.listIsolatedRoots().map(r => r.path).sort(), paths.sort())
  })

  it('intersects inherited protocol restrictions with the allowed and trusted sets', async () => {
    for (const [inherited, expected] of [['https', 'https'], ['file:ext:git:ssh', 'git:ssh'], ['', '']]) {
      const config = await hardening.sessionGitConfigArgs(repo, { env })
      assert.equal(hardening.gitConfigEnv(config.args, { ...env, GIT_ALLOW_PROTOCOL: inherited }).GIT_ALLOW_PROTOCOL, expected)
    }
    for (const denial of ['never', 'user']) {
      git('config', '--global', 'protocol.ssh.allow', denial)
      const config = await hardening.sessionGitConfigArgs(repo, { env })
      assert.equal(hardening.gitConfigEnv(config.args, { ...env, GIT_ALLOW_PROTOCOL: 'ssh:https' }).GIT_ALLOW_PROTOCOL, 'https')
    }
    await assert.rejects(hardening.execFileWithGitConfig(GIT, ['ls-remote', 'ssh://fixture/repository'], { cwd: repo, env: { ...env, GIT_ALLOW_PROTOCOL: 'https' } }), /transport 'ssh' not allowed/)
  })

  it('names the blocking root in client refusals and the session root for isolated requests', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    remember(repo)
    const replies = []
    const ops = createGitOps((_ws, msg) => replies.push(msg), async path => path, async () => ({ valid: true }), child)
    const reader = createReaderOps((_ws, msg) => replies.push(msg), async path => path, async () => ({ valid: true }))
    for (const isolated of [false, true]) {
      for (const run of [
        () => ops.gitStatus({}, child, { isolated }),
        () => ops.gitBranches({}, child, { isolated }),
        () => ops.gitStage({}, ['file.txt'], child, undefined, { isolated }),
        () => ops.gitUnstage({}, ['file.txt'], child, undefined, { isolated }),
        () => ops.gitCommit({}, 'change', child, undefined, { isolated }),
        () => ops.gitCreatePR({}, { title: 'change' }, child, undefined, { isolated }),
        () => reader.getDiff({}, 'HEAD', child, { isolated }),
      ]) {
        await run()
        const error = replies.pop().error
        const releasePath = isolated ? child : repo
        assert.ok(error.includes(`chroxy isolation release ${quote(releasePath)}`), error)
        if (isolated) assert.ok(!error.replaceAll(child, '').includes(repo), 'isolated requests use the session root')
      }
    }
  })

  it('includes release guidance in isolated checkpoint and PR survey results', async () => {
    const entry = { cwd: repo, sandbox: true }
    const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
    const command = `chroxy isolation release ${quote(repo)}`
    await assert.rejects(manager.createCheckpoint({ sessionId: 'isolated', cwd: repo, entry }), err => err.message.includes(command))
    await assert.rejects(manager.restoreCheckpoint('isolated', 'old', { entry }), err => err.message.includes(command))
    for (const survey of [surveySessionPrStatus, surveySessionPrThreads]) {
      const result = await survey({ sessionId: 'isolated', cwd: repo, entry })
      assert.ok(result.reason.includes(command), result.reason)
    }
  })

  it('reports release counts and a remaining ancestor registration in the CLI', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    remember(repo)
    remember(child)
    const options = { home: root, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR } }
    const result = await runCli(['isolation', 'release', child], options)
    assert.equal(result.code, 0, result.stderr)
    assert.ok(/Released 1 .*registration/i.test(result.stdout), result.stdout)
    assert.ok(/ancestor registration still covers/i.test(result.stdout), result.stdout)
    const bulk = await runCli(['isolation', 'release', repo], options)
    assert.equal(bulk.code, 0, bulk.stderr)
    assert.ok(/Released 1 .*registration/i.test(bulk.stdout), bulk.stdout)
  })

  it('treats ENOTDIR as missing when matching the identity of a moved root', () => {
    const parent = join(root, 'parent')
    mkdirSync(parent)
    const child = join(parent, 'child')
    mkdirSync(child)
    remember(child)
    const moved = join(root, 'moved')
    renameSync(child, moved)
    rmSync(parent, { recursive: true })
    writeFileSync(parent, 'file')
    assert.throws(() => isolation.assertHostGitAllowed(moved), /isolated sessions/)
  })

  it('keeps folder trust successful and logs an isolation release failure', async () => {
    mkdirSync(process.env.CHROXY_CONFIG_DIR)
    mkdirSync(registry())
    const messages = []
    const listener = entry => messages.push(entry.message)
    addLogListener(listener)
    try {
      const result = await trustFolder(repo, scanFolderSettings(repo).digest)
      assert.equal(result.ok, true)
      assert.ok(readFileSync(join(process.env.CHROXY_CONFIG_DIR, 'folder-trust.json'), 'utf8').includes(JSON.stringify(repo).slice(1, -1)))
      assert.ok(messages.some(message => /isolation.*release|release.*isolation/i.test(message)))
    } finally { removeLogListener(listener) }
  })
})
