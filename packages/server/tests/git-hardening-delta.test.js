import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync, utimesSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const gitCalls = []
const ghCalls = []
const record = (file, args) => { if (/(?:^|[/\\])git(?:\.exe)?$/.test(file)) gitCalls.push(args) }
const execAsync = promisify(childProcess.execFile)
const trackedExecFile = (file, args, ...rest) => { record(file, args); return childProcess.execFile(file, args, ...rest) }
trackedExecFile[promisify.custom] = (file, args, opts) => {
  if (/(?:^|[/\\])gh$/.test(file)) { ghCalls.push({ args, opts }); return Promise.resolve({ stdout: '[]', stderr: '' }) }
  record(file, args)
  return execAsync(file, args, opts)
}
mock.module('node:child_process', { namedExports: {
  ...childProcess,
  execFileSync: (file, args, opts) => { record(file, args); return childProcess.execFileSync(file, args, opts) },
  execFile: trackedExecFile,
} })

const isolation = await import('../src/session-isolation.js')
const hardening = await import('../src/git-hardening.js')
const { SessionManager } = await import('../src/session-manager.js')
const { registerProvider } = await import('../src/providers.js')
const { EnvironmentManager } = await import('../src/environment-manager.js')
const { Supervisor } = await import('../src/supervisor.js')
const { planRepoGc, applyPlan, sweepOrphanChroxyWorktrees, worktreeUnsavedWorkReport } = await import('../src/worktree-gc.js')
const { surveySessionPrThreads } = await import('../src/session-pr-threads.js')
const { resolveActiveRepos, surveyRepos } = await import('../src/control-room/survey.js')
const { getGitBinary } = await import('../src/git-binary.js')
const GIT = getGitBinary()

class BoundaryProvider extends EventEmitter {
  static capabilities = { nativeSandbox: true }
  constructor(opts = {}) { super(); this.opts = opts; this.cwd = opts.cwd; this.model = opts.model; this.permissionMode = opts.permissionMode }
  getCodexSandbox() { return this.opts.codexSandbox || 'danger-full-access' }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() { return false }
  setPermissionMode() { return false }
}
declareUnknownCustomization(BoundaryProvider)
registerProvider('test-git-boundary', BoundaryProvider)

describe('durable host git boundary and host config delta', () => {
  let root, repo, global, env, manager, originalConfig
  const gitAt = (cwd, ...args) => childProcess.execFileSync(GIT, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 10000 })
  const git = (...args) => gitAt(repo, ...args)
  const config = () => hardening.sessionGitConfigArgs(repo, { env })
  const remember = (cwd = repo) => isolation.rememberSessionGitBoundary({ cwd, sandbox: true })
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-git-delta-')))
    repo = join(root, 'repo')
    global = join(root, 'global')
    mkdirSync(repo)
    writeFileSync(global, '')
    originalConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_LFS_SKIP_SMUDGE: '1' }
    git('init', '-q', '-b', 'main')
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgSign', 'false'], ['gc.auto', '0']]) git('config', key, value)
    writeFileSync(join(repo, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial')
    manager = new SessionManager({ skipPreflight: true, stateFilePath: join(root, 'state.json'), providerType: 'test-git-boundary', defaultCwd: repo })
    gitCalls.length = 0
    ghCalls.length = 0
  })
  afterEach(() => {
    manager.destroyAll()
    if (originalConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = originalConfig
    rmSync(root, { recursive: true, force: true })
  })

  it('recognizes every native sandbox except explicit full access', () => {
    for (const mode of ['workspace-write', 'read-only', 'future-mode']) {
      assert.equal(isolation.sessionRunsIsolated({ session: new BoundaryProvider({ codexSandbox: mode }) }), true, mode)
    }
    assert.equal(isolation.sessionRunsIsolated({ session: new BoundaryProvider() }), false)
  })

  it('SessionManager refuses worktree creation in a live isolated repository before any git', () => {
    manager.createSession({ sandbox: true })
    gitCalls.length = 0
    assert.throws(() => manager.createSession({ worktree: true }), /isolated sessions/)
    assert.equal(gitCalls.length, 0)
  })

  it('SessionManager serializes and restores the per-session SDK sandbox', () => {
    const sandbox = { enabled: true, allowUnsandboxedCommands: false }
    const id = manager.createSession({ sandbox })
    const saved = manager.serializeState().sessions.find(s => s.id === id)
    assert.equal(saved.sandbox, true)
    manager.destroySession(id)
    const restored = manager._attemptRestoreOne(saved, true)
    const entry = manager.getSession(restored)
    assert.equal(entry.sandbox, true)
    assert.deepEqual(entry.session.opts.sandbox, sandbox)
    assert.equal(isolation.sessionRunsIsolated(entry), true)
  })

  it('registers the environment host mount, including a failed restore', () => {
    const mount = join(root, 'mount')
    mkdirSync(mount)
    const environments = new EnvironmentManager({ statePath: join(root, 'environments.json') })
    environments._environments.set('env', { cwd: mount, status: 'running', sessions: [] })
    manager._environmentManager = environments
    manager.createSession({ environmentId: 'env' })
    assert.throws(() => isolation.assertHostGitAllowed(mount), /isolated sessions/)
    const failed = join(root, 'failed')
    mkdirSync(failed)
    manager._registerFailedRestore({ id: 'a'.repeat(32), cwd: failed, sandbox: true }, new Error('not available'))
    assert.throws(() => isolation.assertHostGitAllowed(failed), /isolated sessions/)
  })

  it('loads a restricted registry after reload and before supervisor rollback probes', async () => {
    remember()
    const file = join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json')
    // Windows reports synthetic POSIX mode bits.
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.ok(readFileSync(file, 'utf8').includes(JSON.stringify(repo).slice(1, -1)))
    const reloaded = await import(`../src/session-isolation.js?restart=${Date.now()}`)
    assert.throws(() => reloaded.assertHostGitAllowed(repo), /isolated sessions/)
    const ref = join(root, 'known-good-ref')
    writeFileSync(ref, git('rev-parse', 'HEAD').trim())
    const cwd = process.cwd()
    try {
      process.chdir(repo)
      gitCalls.length = 0
      const logs = []
      assert.equal(Supervisor.prototype._rollbackToKnownGood.call({ _knownGoodFile: ref, _log: { error: x => logs.push(x), info() {} } }), false)
      assert.equal(gitCalls.length, 0)
      assert.ok(logs.some(x => x.includes('isolated sessions')))
    } finally { process.chdir(cwd) }
  })

  it('refuses sibling directories in one repository and worktrees sharing its common dir', () => {
    const linked = join(root, 'linked')
    git('worktree', 'add', '--detach', linked, 'HEAD')
    const isolated = join(repo, 'isolated')
    const sibling = join(repo, 'sibling')
    mkdirSync(isolated)
    mkdirSync(sibling)
    remember(isolated)
    assert.throws(() => isolation.assertHostGitAllowed(sibling), /isolated sessions/)
    assert.throws(() => isolation.assertHostGitAllowed(linked), /isolated sessions/)
  })

  it('the shared runner refuses a registered worktree destination before config discovery', () => {
    const destination = join(root, 'destination')
    mkdirSync(destination)
    remember(destination)
    gitCalls.length = 0
    assert.throws(() => hardening.execFileWithGitConfigSync(GIT, ['worktree', 'add', '--detach', join(destination, 'linked'), 'HEAD'], { cwd: repo, env }), /isolated sessions/)
    assert.equal(gitCalls.length, 0)
  })

  it('stops config discovery when the folder becomes isolated between reads', async () => {
    let calls = 0
    await assert.rejects(hardening.sessionGitConfigArgs(repo, { env, execImpl: async () => {
      calls++
      remember()
      return { stdout: '' }
    } }), /isolated sessions|config/)
    assert.equal(calls, 1)
  })

  it('refuses a missing destination below a symlink to a registered folder', () => {
    const folder = join(root, 'folder')
    mkdirSync(folder)
    const alias = join(root, 'alias')
    symlinkSync(folder, alias, 'junction')
    remember(folder)
    assert.throws(() => isolation.assertHostGitAllowed(join(alias, 'new')), /isolated sessions/)
  })

  it('continues to resolve a registered folder alias after its target changes', () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    const alias = join(root, 'alias')
    mkdirSync(first)
    mkdirSync(second)
    symlinkSync(first, alias, 'junction')
    remember(alias)
    rmSync(alias)
    symlinkSync(second, alias, 'junction')
    assert.throws(() => isolation.assertHostGitAllowed(second), /isolated sessions/)
    assert.throws(() => isolation.assertHostGitAllowed(first), /isolated sessions/)
  })

  it('GC, boot sweep, survey and thread seams skip registered roots without executing', async () => {
    const base = join(root, 'orphans')
    const orphan = join(base, 'b'.repeat(32))
    mkdirSync(orphan, { recursive: true })
    remember(orphan)
    remember()
    let calls = 0
    const run = () => { calls++; return '' }
    planRepoGc(repo, { git: run })
    applyPlan(repo, { items: [{ path: orphan, action: 'remove' }] }, { git: run })
    worktreeUnsavedWorkReport(repo, { git: run })
    sweepOrphanChroxyWorktrees({ worktreeBase: base, liveSessionIds: new Set(), deps: { git: run } })
    const execFn = async () => { calls++; return { stdout: '' } }
    assert.deepEqual(await resolveActiveRepos([repo], { execFn }), [])
    await surveyRepos([{ path: repo, name: 'repo' }], { _execFile: execFn })
    await surveySessionPrThreads({ cwd: repo, _execFile: execFn })
    assert.equal(calls, 0)
  })

  it('refuses conditional includes even when their condition does not match', async () => {
    git('config', 'includeIf.gitdir:/unmatched/.path', join(root, 'optional-config'))
    const result = await config()
    assert.ok(result.blockedBy.some(k => k.toLowerCase().startsWith('includeif.')))
    assert.throws(() => hardening.assertSessionGitConfig(result))
  })

  it('pins submodule settings and avoids refreshing a populated submodule on status', async () => {
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    gitAt(sub, 'init', '-q')
    gitAt(sub, 'config', 'user.name', 'Test')
    gitAt(sub, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(sub, 'nested.txt'), 'nested\n')
    gitAt(sub, 'add', 'nested.txt')
    gitAt(sub, 'commit', '-qm', 'nested')
    const head = gitAt(sub, 'rev-parse', 'HEAD').trim()
    git('update-index', '--add', '--cacheinfo', `160000,${head},sub`)
    git('commit', '-qm', 'gitlink')
    git('config', 'submodule.sub.ignore', 'none')
    gitAt(sub, 'config', 'filter.refresh.clean', 'false')
    gitAt(sub, 'config', 'filter.refresh.required', 'true')
    writeFileSync(join(sub, '.gitattributes'), 'nested.txt filter=refresh\n')
    utimesSync(join(sub, 'nested.txt'), new Date(), new Date(Date.now() + 10000))
    const result = await config()
    for (const pin of ['submodule.recurse=false', 'diff.ignoreSubmodules=all', 'status.submoduleSummary=false', 'submodule.sub.ignore=all']) assert.ok(result.args.includes(pin), pin)
    assert.equal(git(...result.args, 'status', '--porcelain').trim(), '')
  })

  it('refuses local git-lfs program settings', async t => {
    try { childProcess.execFileSync(GIT, ['lfs', 'version'], { env, stdio: 'pipe', timeout: 5000 }) } catch { t.skip('git-lfs unavailable'); return }
    for (const key of ['lfs.customtransfer.local.path', 'lfs.standalonetransferagent', 'lfs.extension.local.clean']) {
      git('config', key, 'false')
      assert.ok((await config()).blockedBy.includes(key))
    }
  })

  it('refuses a local command for a trusted required filter or the lfs driver', async () => {
    writeFileSync(global, '[filter "required"]\n required = true\n')
    for (const driver of ['required', 'lfs']) {
      git('config', `filter.${driver}.clean`, 'cat')
      const result = await config()
      assert.ok(result.blockedBy.includes(`filter.${driver}.clean`))
      assert.ok(!result.args.includes(`filter.${driver}.required=false`))
    }
  })

  it('treats a valueless trusted required filter as required', async () => {
    writeFileSync(global, '[filter "required"]\n required\n')
    git('config', 'filter.required.clean', 'cat')
    const result = await config()
    assert.ok(result.blockedBy.includes('filter.required.clean'))
    assert.ok(!result.args.includes('filter.required.required=false'))
  })

  it('restores a trusted configured hook with the same name', async () => {
    writeFileSync(global, '[hook "shared"]\n command = false\n event = pre-commit\n')
    git('config', 'hook.shared.command', 'true')
    git('config', 'hook.shared.event', 'post-commit')
    const result = await config()
    assert.ok(!result.args.includes('hook.shared.enabled=false'))
    assert.ok(result.args.includes('hook.shared.command=false'))
    assert.throws(() => git(...result.args, 'commit', '--allow-empty', '-qm', 'trusted hook'), 'the trusted pre-commit hook must remain effective')
  })

  it('permits a linked worktree of a bare repository', async () => {
    const bare = join(root, 'bare.git')
    const linked = join(root, 'bare-linked')
    git('init', '--bare', '-q', bare)
    gitAt(bare, 'fetch', repo, 'main:main')
    gitAt(bare, 'worktree', 'add', '-q', linked, 'main')
    const result = await hardening.sessionGitConfigArgs(linked, { env })
    assert.deepEqual(result.blockedBy, [])
    assert.equal(gitAt(linked, ...result.args, 'status', '--porcelain'), '')
    assert.ok((await hardening.sessionGitConfigArgs(bare, { env })).blockedBy.includes('core.bare'))
    gitAt(linked, 'config', 'extensions.worktreeConfig', 'true')
    gitAt(linked, 'config', '--worktree', 'core.bare', 'true')
    assert.ok((await hardening.sessionGitConfigArgs(linked, { env })).blockedBy.includes('core.bare'))
  })

  it('replaces a relative trusted hooksPath with the empty hooks directory', async () => {
    writeFileSync(global, '[core]\n hooksPath = relative-hooks\n')
    const result = await config()
    const pin = result.args.find(a => a.startsWith('core.hooksPath='))
    assert.ok(pin && !pin.endsWith('=relative-hooks'))
    assert.deepEqual((await import('node:fs')).readdirSync(pin.slice('core.hooksPath='.length)), [])
  })

  it('resets credential helpers and sshCommand and propagates pins to repository gh calls', async () => {
    git('config', 'credential.helper', 'local-helper')
    git('config', 'core.sshCommand', 'local-ssh')
    const result = await config()
    assert.ok(result.args.includes('credential.helper='))
    assert.ok(!result.args.includes('core.sshcommand='))
    assert.equal(hardening.gitConfigEnv(result.args, env).GIT_SSH_COMMAND, 'ssh')
    assert.equal(typeof hardening.gitConfigEnv, 'function')
    const pinned = hardening.gitConfigEnv(result.args, env)
    assert.equal(pinned.GIT_LFS_SKIP_SMUDGE, '1')
    assert.ok(Number(pinned.GIT_CONFIG_COUNT) > 0)
    await hardening.execFileWithGitConfig('gh', ['pr', 'list'], { cwd: repo, env })
    assert.equal(ghCalls.length, 1)
    assert.equal(ghCalls[0].opts.env.GIT_LFS_SKIP_SMUDGE, '1')
    const keys = Object.entries(ghCalls[0].opts.env).filter(([key]) => key.startsWith('GIT_CONFIG_KEY_')).map(([, value]) => value)
    assert.ok(keys.includes('credential.helper'))
    remember()
    gitCalls.length = 0
    await assert.rejects(hardening.execFileWithGitConfig('gh', ['pr', 'list'], { cwd: repo, env }), /isolated sessions/)
    assert.equal(ghCalls.length, 1)
    assert.equal(gitCalls.length, 0)
  })
})
