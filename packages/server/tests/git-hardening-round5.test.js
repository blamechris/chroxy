import { describe, it, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as cp from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, statSync, lstatSync, readdirSync, rmSync, renameSync, symlinkSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, sep } from 'node:path'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import { runCli } from './cli/__helpers/spawn-cli.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const execAsync = promisify(cp.execFile)
const WIN = process.platform === 'win32'
// Windows reports synthetic POSIX mode bits and has no uid, FIFOs, or unprivileged file symlinks.
const skipOnWin = reason => ({ skip: WIN ? reason : false })
const dirLinkType = WIN ? 'junction' : 'dir'
const posixMode = (stat, expected) => { if (!WIN) assert.equal(stat.mode & 0o777, expected) }
const posixOwner = stat => { if (!WIN) assert.equal(stat.uid, process.getuid()) }
let foreignDir
mock.module('node:fs', { namedExports: { ...fs, lstatSync: (path, ...args) => {
  const stat = fs.lstatSync(path, ...args)
  if (path !== foreignDir) return stat
  foreignDir = undefined
  return Object.assign(Object.create(stat), { uid: stat.uid + 1 })
} } })
const indexes = []
const legacyHooks = new Set()
after(() => { for (const path of legacyHooks) rmSync(path, { recursive: true, force: true }) })
const trackedExec = (file, args, ...rest) => cp.execFile(file, args, ...rest)
trackedExec[promisify.custom] = (file, args, opts) => {
  if (opts?.env?.GIT_INDEX_FILE) indexes.push({ path: opts.env.GIT_INDEX_FILE, stat: lstatSync(dirname(opts.env.GIT_INDEX_FILE)) })
  return execAsync(file, args, opts)
}
mock.module('node:child_process', { namedExports: { ...cp, execFile: trackedExec } })
const isolation = await import('../src/session-isolation.js')
const hardening = await import('../src/git-hardening.js')
const { emptyGitHooksDir, createPrivateGitTempDir, removeOwnWindowsHooksDir } = await import('../src/git-private-dir.js')
const { CheckpointManager } = await import('../src/checkpoint-manager.js')
const { SessionManager } = await import('../src/session-manager.js')
const { registerProvider } = await import('../src/providers.js')
const { createGitOps } = await import('../src/ws-file-ops/git.js')
const { trustFolder, scanFolderSettings } = await import('../src/folder-trust.js')
const { addLogListener, removeLogListener } = await import('../src/logger.js')
const { getGitBinary } = await import('../src/git-binary.js')
const GIT = getGitBinary()
class RestoreProvider extends EventEmitter {
  static capabilities = {}
  constructor(opts) { super(); this.cwd = opts.cwd }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() { return false }
  setPermissionMode() { return false }
}
declareUnknownCustomization(RestoreProvider)
registerProvider('test-round5-restore', RestoreProvider)

describe('daemon git private directories and registration lifecycle', () => {
  let root, repo, env, savedEnv
  const gitAt = (cwd, ...args) => cp.execFileSync(GIT, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
  const git = (...args) => gitAt(repo, ...args)
  const registry = () => join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json')
  const roots = () => JSON.parse(readFileSync(registry(), 'utf8')).roots
  const saveRoots = records => {
    mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(registry(), JSON.stringify({ version: 1, roots: records }))
  }
  const remember = (cwd = repo) => isolation.rememberSessionGitBoundary({ cwd, sandbox: true })
  const hooks = async () => {
    const path = (await hardening.sessionGitConfigArgs(repo, { env })).args.find(a => a.startsWith('core.hooksPath=')).slice('core.hooksPath='.length)
    if (!path.startsWith(root + sep)) legacyHooks.add(path)
    return path
  }
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-round5-')))
    savedEnv = { ...process.env }
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    process.env.GIT_CONFIG_GLOBAL = join(root, 'global')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Test\n email = test@example.com\n[commit]\n gpgSign = false\n')
    env = { ...process.env }
    repo = join(root, 'repo')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial')
    indexes.length = 0
  })
  afterEach(() => {
    for (const path of legacyHooks) {
      rmSync(path, { recursive: true, force: true })
      mkdirSync(path, { mode: 0o700 })
    }
    for (const key of ['CHROXY_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps empty hooks under the live config root', async () => {
    const path = await hooks()
    assert.equal(dirname(path), process.env.CHROXY_CONFIG_DIR)
    posixMode(lstatSync(path), 0o700)
    posixOwner(lstatSync(path))
    assert.deepEqual(readdirSync(path), [])
    process.env.CHROXY_CONFIG_DIR = join(root, 'second-config')
    assert.equal(dirname(await hooks()), process.env.CHROXY_CONFIG_DIR)
  })
  const skipOnWin2 = alteration => skipOnWin(alteration === 'mode' ? 'directory mode bits cannot be changed on Windows' : false)
  for (const alteration of ['content', 'mode', 'symlink']) {
    it(`recreates empty hooks after changed ${alteration}`, skipOnWin2(alteration), async () => {
      const path = await hooks()
      if (alteration === 'content') writeFileSync(join(path, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
      if (alteration === 'mode') chmodSync(path, 0o755)
      if (alteration === 'symlink') {
        rmSync(path, { recursive: true })
        const target = join(root, 'other-hooks')
        mkdirSync(target)
        writeFileSync(join(target, 'keep'), 'keep')
        symlinkSync(target, path, dirLinkType)
      }
      // Windows replaces the folder with a new unpredictable one instead of reusing a fixed name.
      const next = await hooks()
      if (WIN) assert.notEqual(next, path)
      else assert.equal(next, path)
      assert.ok(lstatSync(next).isDirectory() && !lstatSync(next).isSymbolicLink())
      posixMode(lstatSync(next), 0o700)
      assert.deepEqual(readdirSync(next), [])
      if (WIN) assert.equal(existsSync(path), false)
      if (alteration === 'symlink') assert.equal(readFileSync(join(root, 'other-hooks', 'keep'), 'utf8'), 'keep')
    })
  }
  it('recreates an empty hooks directory whose owner differs', skipOnWin('Windows has no POSIX owner ids'), async () => {
    const path = await hooks()
    const before = lstatSync(path)
    const backup = join(root, 'old-hooks')
    renameSync(path, backup)
    mkdirSync(path, { mode: 0o700 })
    const fd = fs.openSync(path, 'r')
    try {
      foreignDir = path
      assert.equal(await hooks(), path)
      assert.equal(foreignDir, undefined)
      assert.notEqual(lstatSync(path).ino, fs.fstatSync(fd).ino)
      assert.equal(lstatSync(path).uid, process.getuid())
      assert.deepEqual(readdirSync(path), [])
      assert.equal(lstatSync(backup).ino, before.ino)
    } finally { fs.closeSync(fd) }
  })
  it('commits without running a hook added to the empty directory', async () => {
    const path = await hooks()
    writeFileSync(join(path, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    await hardening.execFileWithGitConfig(GIT, ['commit', '--allow-empty', '-qm', 'next'], { cwd: repo, env })
    assert.equal(git('log', '-1', '--format=%s').trim(), 'next')
    // Windows swaps in a new empty folder; elsewhere the fixed folder is emptied in place.
    if (WIN) assert.deepEqual(readdirSync(await hooks()), [])
    else assert.deepEqual(readdirSync(path), [])
  })
  it('refuses and removes a private directory whose owner-only ACL cannot be set', () => {
    const stamp = () => { throw new Error('ACL unavailable') }
    assert.throws(() => emptyGitHooksDir({ onWindows: true, stamp }), /Git private directory is unavailable/)
    assert.throws(() => createPrivateGitTempDir({ onWindows: true, stamp }), /Git private directory is unavailable/)
    assert.deepEqual(readdirSync(process.env.CHROXY_CONFIG_DIR).filter(name => name.startsWith('git-')), [])
  })
  it('stamps an owner-only ACL on new private directories only on Windows', () => {
    const stamped = []
    const stamp = (path, options) => stamped.push({ path, options })
    const hooksDir = emptyGitHooksDir({ onWindows: false, stamp })
    const tempDir = createPrivateGitTempDir({ onWindows: false, stamp })
    assert.deepEqual(stamped, [])
    assert.equal(hooksDir, join(process.env.CHROXY_CONFIG_DIR, 'git-empty-hooks'))
    rmSync(tempDir, { recursive: true })
    createPrivateGitTempDir({ onWindows: true, stamp })
    assert.equal(stamped.length, 1)
    assert.ok(stamped.every(entry => entry.options.inherit === true))
  })
  it('never reuses the fixed-name hooks folder on Windows and removes it', () => {
    removeOwnWindowsHooksDir()
    const stamped = []
    const stamp = path => stamped.push(path)
    const fixed = join(process.env.CHROXY_CONFIG_DIR, 'git-empty-hooks')
    mkdirSync(fixed, { recursive: true })
    const used = emptyGitHooksDir({ onWindows: true, stamp })
    assert.notEqual(used, fixed)
    assert.match(used, /git-empty-hooks-[A-Za-z0-9]+$/)
    assert.deepEqual(stamped, [used])
    assert.deepEqual(readdirSync(used), [])
    assert.equal(existsSync(fixed), false)
    assert.equal(emptyGitHooksDir({ onWindows: true, stamp }), used)
    assert.equal(stamped.length, 1)
  })
  it('leaves hooks folders of other processes untouched on Windows', () => {
    removeOwnWindowsHooksDir()
    const other = join(process.env.CHROXY_CONFIG_DIR, 'git-empty-hooks-other1')
    const busy = join(process.env.CHROXY_CONFIG_DIR, 'git-empty-hooks-other2')
    mkdirSync(other, { recursive: true })
    mkdirSync(busy)
    writeFileSync(join(busy, 'file'), 'in use')
    const used = emptyGitHooksDir({ onWindows: true, stamp: () => {} })
    assert.ok(!['git-empty-hooks-other1', 'git-empty-hooks-other2'].includes(used.split(/[\\/]/).pop()))
    assert.equal(existsSync(other), true)
    assert.equal(readFileSync(join(busy, 'file'), 'utf8'), 'in use')
  })
  it('removes its own previous hooks folder when the cache is replaced and at exit', () => {
    removeOwnWindowsHooksDir()
    const stamp = () => {}
    const first = emptyGitHooksDir({ onWindows: true, stamp })
    writeFileSync(join(first, 'pre-commit'), 'planted')
    const second = emptyGitHooksDir({ onWindows: true, stamp })
    assert.notEqual(second, first)
    assert.equal(existsSync(first), false)
    assert.equal(existsSync(second), true)
    removeOwnWindowsHooksDir()
    assert.equal(existsSync(second), false)
    assert.doesNotThrow(() => removeOwnWindowsHooksDir())
  })
  it('refuses git if the private hooks directory cannot be recreated', skipOnWin('read-only directory mode bits do not block creation on Windows'), async () => {
    const path = await hooks()
    writeFileSync(join(path, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true, mode: 0o700 })
    chmodSync(process.env.CHROXY_CONFIG_DIR, 0o500)
    try {
      await assert.rejects(hardening.execFileWithGitConfig(GIT, ['status', '--porcelain'], { cwd: repo, env }), /safely|private/i)
    } finally { chmodSync(process.env.CHROXY_CONFIG_DIR, 0o700) }
  })
  it('keeps checkpoint indexes privately under config', async () => {
    writeFileSync(join(repo, 'file.txt'), 'changed\n')
    const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
    assert.ok(await manager._createGitSnapshot(repo, 'round5'))
    assert.ok(indexes.length >= 3)
    for (const item of indexes) {
      assert.equal(dirname(dirname(item.path)), process.env.CHROXY_CONFIG_DIR)
      posixMode(item.stat, 0o700)
      posixOwner(item.stat)
      assert.equal(existsSync(dirname(item.path)), false)
    }
  })
  it('writes PR bodies privately and removes the directory after a mocked command', async () => {
    let bodyFile
    const responses = []
    const exec = async (file, args) => {
      if (file === 'gh') {
        bodyFile = args[args.indexOf('--body-file') + 1]
        assert.equal(dirname(dirname(bodyFile)), process.env.CHROXY_CONFIG_DIR)
        posixMode(lstatSync(dirname(bodyFile)), 0o700)
        posixMode(lstatSync(bodyFile), 0o600)
        assert.equal(readFileSync(bodyFile, 'utf8'), 'description')
        return { stdout: 'https://github.com/example/example/pull/1' }
      }
      return { stdout: args.includes('HEAD') ? 'feature\n' : '' }
    }
    const ops = createGitOps((_ws, msg) => responses.push(msg), async cwd => cwd, async () => ({ valid: true }), repo, exec)
    await ops.gitCreatePR({}, { title: 'Title', body: 'description', base: 'main' }, repo)
    assert.equal(responses[0].error, null)
    assert.ok(bodyFile)
    assert.equal(existsSync(dirname(bodyFile)), false)
  })
  for (const metadata of ['fifo', 'loop', 'malformed']) {
    const reason = metadata === 'fifo' ? 'FIFOs do not exist on Windows' : metadata === 'loop' ? 'file symlinks need a privilege on Windows' : false
    it(`registers path and identity with null layout for ${metadata} .git`, skipOnWin(reason), () => {
      rmSync(join(repo, '.git'), { recursive: true })
      if (metadata === 'fifo') cp.execFileSync('mkfifo', [join(repo, '.git')])
      if (metadata === 'loop') symlinkSync('.git', join(repo, '.git'))
      if (metadata === 'malformed') writeFileSync(join(repo, '.git'), 'invalid')
      assert.doesNotThrow(() => remember())
      const record = roots().find(r => r.path === repo)
      assert.equal(record.gitDir, null)
      assert.equal(record.commonDir, null)
      assert.equal(record.ino, String(statSync(repo, { bigint: true }).ino))
      assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
    })
  }
  it('boots restoreState with a FIFO .git and registers the saved path', skipOnWin('FIFOs do not exist on Windows'), () => {
    const stateFilePath = join(root, 'sessions.json')
    const manager = new SessionManager({ skipPreflight: true, stateFilePath, defaultCwd: repo, providerType: 'test-round5-restore' })
    try {
      const id = manager.createSession({ sandbox: true })
      const state = manager.serializeState()
      manager.destroySession(id)
      writeFileSync(stateFilePath, JSON.stringify(state))
      rmSync(join(repo, '.git'), { recursive: true })
      cp.execFileSync('mkfifo', [join(repo, '.git')])
      rmSync(registry())
      assert.doesNotThrow(() => manager.restoreState())
      assert.ok(roots().some(r => r.path === repo && r.gitDir === null && r.commonDir === null))
    } finally { manager.destroyAll() }
  })
  it('contains registration errors per session while restoring other saved sessions', () => {
    const stateFilePath = join(root, 'sessions.json')
    const manager = new SessionManager({ skipPreflight: true, stateFilePath, defaultCwd: repo, providerType: 'test-round5-restore' })
    try {
      const bad = manager.createSession({ name: 'bad' })
      const good = manager.createSession({ name: 'good' })
      const state = manager.serializeState()
      manager.destroySession(bad)
      manager.destroySession(good)
      writeFileSync(stateFilePath, JSON.stringify(state))
      const original = manager._rememberGitBoundary.bind(manager)
      mock.method(manager, '_rememberGitBoundary', entry => {
        if (entry.name === 'bad') throw new Error('Registration unavailable')
        return original(entry)
      })
      assert.doesNotThrow(() => manager.restoreState())
      assert.ok(manager._failedRestores.has(bad))
      assert.ok(manager.getSession(good))
    } finally { manager.destroyAll() }
  })
  it('retains descendant roots after reviewed parent folder trust succeeds', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    remember(child)
    const digest = scanFolderSettings(repo).digest
    assert.equal((await trustFolder(repo, 'stale')).ok, false)
    assert.equal(roots().length, 1)
    assert.equal((await trustFolder(repo, digest)).ok, true)
    assert.ok(roots().some(record => record.path === child))
    assert.throws(() => isolation.assertHostGitAllowed(child), /isolated sessions/)
    assert.equal((await trustFolder(child, scanFolderSettings(child).digest)).ok, true)
    assert.deepEqual(roots(), [])
  })
  it('retains registrations when reviewed folder trust cannot be saved', async () => {
    remember()
    mkdirSync(join(process.env.CHROXY_CONFIG_DIR, 'folder-trust.json'))
    const digest = scanFolderSettings(repo).digest
    await assert.rejects(trustFolder(repo, digest))
    assert.ok(roots().some(record => record.path === repo))
  })
  it('lists and releases persisted registrations through the CLI', async () => {
    remember()
    const options = { home: root, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR } }
    const listed = await runCli(['isolation', 'list'], options)
    assert.equal(listed.code, 0, listed.stderr)
    assert.ok(listed.stdout.includes(repo))
    const released = await runCli(['isolation', 'release', repo], options)
    assert.equal(released.code, 0, released.stderr)
    assert.deepEqual(roots(), [])
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(repo))
    const empty = await runCli(['isolation', 'list'], options)
    assert.equal(empty.code, 0)
    assert.match(empty.stdout, /no isolated/i)
  })
  it('keeps listing read-only and compacts duplicate roots during registration', async () => {
    const child = join(repo, 'child')
    mkdirSync(child)
    const record = { path: repo, commonDir: null, gitDir: null }
    saveRoots([{ ...record, path: child }, record, record])
    const result = await runCli(['isolation', 'list'], { home: root, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR } })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(roots(), [{ ...record, path: child }, record, record])
    remember()
    assert.equal(roots().filter(root => root.path === repo && root.ino == null).length, 1)
    assert.ok(roots().some(root => root.path === child))
  })
  it('logs a refused root once with its release command', async () => {
    remember()
    const messages = []
    const listener = entry => messages.push(entry.message)
    addLogListener(listener)
    try {
      for (let i = 0; i < 2; i++) await assert.rejects(hardening.execFileWithGitConfig(GIT, ['status'], { cwd: repo, env }), /isolated sessions/)
      const notices = messages.filter(s => s.includes('chroxy isolation release'))
      assert.equal(notices.length, 1)
      assert.ok(notices[0].includes(repo))
    } finally { removeLogListener(listener) }
  })
  it('does not match inode identity while the recorded path exists', () => {
    const other = join(root, 'other')
    mkdirSync(other)
    const stat = statSync(other, { bigint: true })
    saveRoots([{ path: repo, gitDir: null, commonDir: null, dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) }])
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(other))
    assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
  })
  it('compares birthtime for missing roots and still matches renames', () => {
    remember()
    const record = roots()[0]
    const moved = join(root, 'moved')
    renameSync(repo, moved)
    assert.throws(() => isolation.assertHostGitAllowed(moved), /isolated sessions/)
    assert.equal(record.birthtimeNs, String(statSync(moved, { bigint: true }).birthtimeNs))
    saveRoots([{ ...record, birthtimeNs: String(BigInt(record.birthtimeNs) + 1n), gitDir: null, commonDir: null }])
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(moved))
  })
  it('follows a symlinked .git and uses its canonical target for containment', () => {
    const target = join(root, 'metadata')
    renameSync(join(repo, '.git'), target)
    symlinkSync(target, join(repo, '.git'), dirLinkType)
    const layout = isolation.gitRepositoryLayout(repo)
    assert.equal(layout.gitDir, target)
    assert.equal(layout.commonDir, target)
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(repo))
    remember(target)
    assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
  })
  it('does not globally disable lazy fetch and pins transports in every runner', async () => {
    assert.equal(hardening.gitConfigEnv([], {}).GIT_NO_LAZY_FETCH, undefined)
    const config = await hardening.sessionGitConfigArgs(repo, { env })
    assert.equal(hardening.gitConfigEnv(config.args, env).GIT_PROXY_COMMAND, '')
    assert.equal(hardening.gitConfigEnv(config.args, env).GIT_SSH_COMMAND, 'ssh')
    for (const key of ['core.gitProxy', 'credential.helper']) {
      const args = ['config', '--get', key]
      assert.equal((await hardening.execFileWithGitConfig(GIT, args, { cwd: repo, env })).stdout.trim(), '')
      assert.equal(hardening.execFileWithGitConfigSync(GIT, args, { cwd: repo, env, encoding: 'utf8' }).trim(), '')
      const result = hardening.spawnWithGitConfigSync(GIT, args, { cwd: repo, env, encoding: 'utf8' })
      assert.equal(result.status, 0)
      assert.equal(result.stdout.trim(), '')
    }
  })
  it('limits protocols even when user config or environment enables another protocol', async () => {
    git('config', '--global', 'protocol.custom.allow', 'always')
    const opts = { cwd: repo, env: { ...env, GIT_ALLOW_PROTOCOL: 'file:custom:ext:https' } }
    const result = await hardening.execFileWithGitConfig(GIT, ['config', '--get', 'protocol.custom.allow'], opts)
    assert.equal(result.stdout.trim(), 'never')
    assert.equal(hardening.gitConfigEnv([], opts.env).GIT_ALLOW_PROTOCOL, 'https')
    assert.equal(hardening.gitConfigEnv([], opts.env).GIT_PROTOCOL_FROM_USER, '0')
  })
  it('retains a trusted transport denial when the environment previously allowed it', async () => {
    const ssh = join(root, 'unused-ssh')
    writeFileSync(ssh, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    git('config', '--global', 'core.sshCommand', ssh)
    git('config', '--global', 'protocol.ssh.allow', 'never')
    await assert.rejects(hardening.execFileWithGitConfig(GIT, ['ls-remote', 'ssh://fixture/repository'], { cwd: repo, env: { ...env, GIT_ALLOW_PROTOCOL: 'ssh' } }), /transport 'ssh' not allowed/)
  })
  it('pins remote upload and receive programs before non-push operations', async () => {
    for (const [key, expected] of [['remote.origin.uploadpack', 'git-upload-pack'], ['remote.origin.receivepack', 'git-receive-pack']]) {
      git('config', key, 'unused-local-program')
      const result = await hardening.execFileWithGitConfig(GIT, ['config', '--get', key], { cwd: repo, env })
      assert.equal(result.stdout.trim(), expected)
    }
    git('config', 'remote.origin.vcs', 'custom')
    await assert.rejects(hardening.execFileWithGitConfig(GIT, ['status'], { cwd: repo, env }), /disabled/)
  })

  it('lazily fetches missing blobs through trusted SSH without a local proxy', skipOnWin('the SSH fixture is a /bin/sh script'), async () => {
    git('config', 'uploadpack.allowFilter', 'true')
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(repo, 'file.txt'), `version ${i}\n`)
      git('add', 'file.txt')
      git('commit', '-qm', `version ${i}`)
    }
    const clone = join(root, 'partial')
    gitAt(root, '-c', 'protocol.file.allow=always', 'clone', '--filter=blob:none', '--no-checkout', `file://${repo}`, clone)
    assert.ok(gitAt(clone, 'rev-list', '--objects', '--all', '--missing=print').split('\n').some(line => line.startsWith('?')), 'fixture must have missing blobs')
    const ssh = join(root, 'trusted-ssh')
    writeFileSync(ssh, `#!/bin/sh\nexec '${GIT}' upload-pack '${repo}'\n`, { mode: 0o700 })
    git('config', '--global', 'core.sshCommand', ssh)
    gitAt(clone, 'config', 'remote.origin.url', 'ssh://fixture/repository')
    assert.equal(hardening.gitConfigEnv((await hardening.sessionGitConfigArgs(clone, { env })).args, env).GIT_PROXY_COMMAND, '')
    gitAt(clone, 'config', 'core.sshCommand', 'unused-local-ssh')
    const result = await hardening.execFileWithGitConfig(GIT, ['diff', 'HEAD~3', 'HEAD'], { cwd: clone, env: { ...env, GIT_SSH_VARIANT: 'ssh' }, timeout: 10000 })
    assert.ok(result.stdout.includes('-initial') && result.stdout.includes('+version 3'))
  })
})
