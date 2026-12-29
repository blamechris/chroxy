import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, renameSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as isolation from '../src/session-isolation.js'
import { sessionGitConfigArgs, execFileWithGitConfig, execFileWithGitConfigSync, spawnWithGitConfigSync, gitConfigEnv } from '../src/git-hardening.js'
import { getGitBinary } from '../src/git-binary.js'
import { CheckpointManager } from '../src/checkpoint-manager.js'
import { StatusLineManager } from '../src/statusline.js'
import { EnvironmentManager } from '../src/environment-manager.js'
import { resolveSessionCwd } from '../src/ws-file-ops/common.js'

const execAsync = promisify(execFile)
const GIT = getGitBinary()

describe('host git boundary and working tree behavior', () => {
  let root, repo, global, env, previousEnv
  const gitAt = (cwd, ...args) => execFileSync(GIT, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
  const git = (...args) => gitAt(repo, ...args)
  const remember = (cwd = repo) => isolation.rememberSessionGitBoundary({ cwd, sandbox: true })
  const init = path => { mkdirSync(path); gitAt(path, 'init', '-q', '-b', 'main') }
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-git-round4-')))
    repo = join(root, 'repo')
    global = join(root, 'global')
    previousEnv = { ...process.env }
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    process.env.GIT_CONFIG_GLOBAL = global
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    delete process.env.GIT_LFS_SKIP_SMUDGE
    env = { ...process.env }
    writeFileSync(global, '[user]\n name = Test\n email = test@example.com\n[commit]\n gpgSign = false\n')
    init(repo)
    writeFileSync(join(repo, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial')
  })
  afterEach(() => {
    for (const key of ['CHROXY_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_LFS_SKIP_SMUDGE']) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('refuses a linked git directory within a registered root before spawning git', async () => {
    const linked = join(root, 'linked')
    const other = join(root, 'other')
    init(other)
    git('worktree', 'add', '--detach', linked, 'HEAD')
    const layout = isolation.gitRepositoryLayout(linked)
    remember()
    writeFileSync(join(layout.gitDir, 'commondir'), join(other, '.git') + '\n')
    assert.throws(() => isolation.assertHostGitAllowed(linked), /isolated sessions/)
    let calls = 0
    await assert.rejects(sessionGitConfigArgs(linked, { env, execImpl: async () => { calls++; return { stdout: '' } } }), /isolated sessions/)
    assert.equal(calls, 0)
  })

  it('refuses a common directory within a registered root before spawning git', async () => {
    const nested = join(repo, 'nested')
    const linked = join(root, 'linked')
    init(nested)
    gitAt(nested, 'commit', '--allow-empty', '-qm', 'initial')
    gitAt(nested, 'worktree', 'add', '--detach', linked, 'HEAD')
    remember()
    let calls = 0
    await assert.rejects(sessionGitConfigArgs(linked, { env, execImpl: async () => { calls++; return { stdout: '' } } }), /isolated sessions/)
    assert.equal(calls, 0)
  })

  it('canonicalizes case aliases at registration and synchronous and asynchronous checks', async t => {
    const alias = join(root, 'REPO')
    if (!existsSync(alias) || statSync(alias).ino !== statSync(repo).ino) { t.skip('temporary filesystem is case-sensitive'); return }
    assert.equal(await resolveSessionCwd(alias, new Map(), 0), repo)
    remember(alias)
    const roots = JSON.parse(readFileSync(join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json'), 'utf8')).roots
    assert.ok(roots.some(r => r.path === repo))
    assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
    await assert.rejects(sessionGitConfigArgs(alias, { env }), /isolated sessions/)
  })

  for (const trusted of [false, true]) {
    it(`refuses staging when a neutralized filter is required by ${trusted ? 'trusted' : 'local'} config`, async () => {
      writeFileSync(join(repo, '.gitattributes'), 'file.txt filter=content\n')
      git('config', 'filter.content.clean', 'cat')
      gitAt(repo, 'config', ...(trusted ? ['--global'] : []), 'filter.content.required', 'true')
      writeFileSync(join(repo, 'file.txt'), 'changed\n')
      const config = await sessionGitConfigArgs(repo, { env })
      assert.ok(config.blockedBy.includes('filter.content.clean'))
      assert.ok(!config.args.some(a => /^filter\..*\.required=false$/.test(a)))
      await assert.rejects(execFileWithGitConfig(GIT, ['add', '--', 'file.txt'], { cwd: repo, env }), /disabled/)
      assert.equal(git('diff', '--cached', '--name-only'), '')
      assert.equal(git('show', ':file.txt'), 'initial\n')
    })
  }

  it('never forces optional filters required=false', async () => {
    git('config', 'filter.content.clean', 'cat')
    const config = await sessionGitConfigArgs(repo, { env })
    assert.ok(!config.args.some(a => /^filter\..*\.required=false$/.test(a)))
    assert.equal((await execFileWithGitConfig(GIT, ['status', '--porcelain'], { cwd: repo, env })).stdout, '')
  })

  it('refuses a neutralized filter whose local required value is a nonzero integer', async () => {
    git('config', 'filter.content.clean', 'cat')
    git('config', 'filter.content.required', '2')
    assert.equal(git('config', '--bool', 'filter.content.required').trim(), 'true')
    const config = await sessionGitConfigArgs(repo, { env })
    assert.ok(config.blockedBy.includes('filter.content.clean'))
  })

  it('preserves the host lazy-fetch setting independently of proxy configuration', async () => {
    const config = await sessionGitConfigArgs(repo, { env })
    assert.equal(gitConfigEnv(config.args, { ...env, GIT_NO_LAZY_FETCH: '0' }).GIT_NO_LAZY_FETCH, '0')
    assert.equal((await execFileWithGitConfig(GIT, ['status', '--porcelain'], { cwd: repo, env })).stdout, '')
  })

  it('refuses every local LFS override including required and non-program values', async () => {
    for (const [key, value] of [['filter.lfs.required', 'false'], ['filter.lfs.custom', 'value']]) {
      git('config', key, value)
      assert.ok((await sessionGitConfigArgs(repo, { env })).blockedBy.includes(key))
    }
  })

  for (const trusted of ['', 'trusted-proxy']) {
    it(`refuses local core.gitProxy with ${trusted || 'empty'} trusted proxy for every runner`, async () => {
      if (trusted) git('config', '--global', 'core.gitProxy', trusted)
      git('config', 'core.gitProxy', 'local-proxy')
      const config = await sessionGitConfigArgs(repo, { env })
      assert.ok(config.args.includes(`core.gitproxy=${trusted}`))
      const args = ['config', '--get', 'core.gitProxy']
      const opts = { cwd: repo, env, encoding: 'utf8' }
      assert.equal(gitConfigEnv(config.args, env).GIT_PROXY_COMMAND, trusted)
      assert.ok(config.blockedBy.includes('core.gitproxy'))
      await assert.rejects(execFileWithGitConfig(GIT, args, opts), /disabled/)
      assert.throws(() => execFileWithGitConfigSync(GIT, args, opts), /disabled/)
      assert.throws(() => spawnWithGitConfigSync(GIT, args, opts), /disabled/)
      assert.equal(gitConfigEnv(config.args, { ...env, GIT_NO_LAZY_FETCH: '0' }).GIT_NO_LAZY_FETCH, '0')
    })
  }

  it('expands a trusted home-relative hooksPath before checking whether it is absolute', async () => {
    git('config', '--global', 'core.hooksPath', '~/trusted-hooks')
    const config = await sessionGitConfigArgs(repo, { env })
    assert.ok(config.args.includes(`core.hooksPath=${join(homedir(), 'trusted-hooks')}`))
    assert.equal((await execFileWithGitConfig(GIT, ['config', '--get', 'core.hooksPath'], { cwd: repo, env })).stdout.trim(), join(homedir(), 'trusted-hooks'))
  })

  it('keeps trusted global LFS content through checkpoint restore and host tree writers', async t => {
    try { git('lfs', 'version') } catch { t.skip('git-lfs unavailable'); return }
    git('lfs', 'install', '--skip-repo')
    writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n')
    const content = 'checkpoint content\n'.repeat(100)
    writeFileSync(join(repo, 'asset.bin'), content)
    git('add', '.gitattributes', 'asset.bin')
    git('commit', '-qm', 'asset')
    assert.ok(git('show', 'HEAD:asset.bin').startsWith('version https://git-lfs.github.com/spec/v1'))
    const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
    writeFileSync(join(repo, 'asset.bin'), 'snapshot content\n'.repeat(100))
    const cp = await manager.createCheckpoint({ sessionId: 'lfs', cwd: repo })
    git('restore', '--', 'asset.bin')
    await manager.restoreCheckpoint('lfs', cp.id)
    assert.equal(readFileSync(join(repo, 'asset.bin'), 'utf8'), 'snapshot content\n'.repeat(100))
    for (const command of [['checkout', 'HEAD', '--', 'asset.bin'], ['restore', '--source=HEAD', '--', 'asset.bin']]) {
      rmSync(join(repo, 'asset.bin'))
      await execFileWithGitConfig(GIT, command, { cwd: repo, env })
      assert.equal(readFileSync(join(repo, 'asset.bin'), 'utf8'), content)
    }
    writeFileSync(join(repo, 'asset.bin'), 'stashed content\n')
    git('stash', 'push', '-qm', 'content')
    await execFileWithGitConfig(GIT, ['stash', 'pop'], { cwd: repo, env })
    assert.equal(readFileSync(join(repo, 'asset.bin'), 'utf8'), 'stashed content\n')
  })

  it('checks unrelated repositories using recorded layouts without opening a root commondir FIFO', async t => {
    if (process.platform === 'win32') { t.skip('requires POSIX FIFO'); return }
    const other = join(root, 'other')
    init(other)
    remember()
    execFileSync('mkfifo', [join(repo, '.git', 'commondir')])
    const moduleUrl = new URL('../src/session-isolation.js', import.meta.url).href
    const code = `import { assertHostGitAllowed } from ${JSON.stringify(moduleUrl)}; assertHostGitAllowed(${JSON.stringify(other)}); console.log('allowed')`
    const result = await execAsync(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 2000 })
    assert.equal(result.stdout.trim(), 'allowed')
  })

  it('keeps unrelated checks available when a root path can no longer be resolved', async () => {
    const other = join(root, 'other')
    init(other)
    remember()
    renameSync(repo, join(root, 'moved'))
    const { symlinkSync } = await import('node:fs')
    symlinkSync(repo, repo, 'junction')
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(other))
    assert.equal((await execFileWithGitConfig(GIT, ['status', '--porcelain'], { cwd: other, env })).stdout, '')
  })

  it('refuses a target with a nonregular commondir without opening it', async t => {
    if (process.platform === 'win32') { t.skip('requires POSIX FIFO'); return }
    execFileSync('mkfifo', [join(repo, '.git', 'commondir')])
    const moduleUrl = new URL('../src/session-isolation.js', import.meta.url).href
    const code = `import { gitRepositoryLayout } from ${JSON.stringify(moduleUrl)}; import assert from 'node:assert/strict'; assert.throws(() => gitRepositoryLayout(${JSON.stringify(repo)}), /regular file/); console.log('refused')`
    const result = await execAsync(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 2000 })
    assert.equal(result.stdout.trim(), 'refused')
  })

  it('keeps registration across directory disappearance and later recreation', () => {
    remember()
    rmSync(repo, { recursive: true })
    const other = join(root, 'other')
    init(other)
    remember(other)
    mkdirSync(repo)
    assert.throws(() => isolation.assertHostGitAllowed(repo), /isolated sessions/)
  })

  it('records directory identity and refuses a registered root after rename', () => {
    const nested = join(repo, 'sub')
    mkdirSync(nested)
    remember()
    const renamed = join(root, 'renamed')
    renameSync(repo, renamed)
    const roots = JSON.parse(readFileSync(join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json'), 'utf8')).roots
    const saved = roots.find(r => r.path === repo)
    assert.equal(String(saved.dev), String(statSync(renamed, { bigint: true }).dev))
    assert.equal(String(saved.ino), String(statSync(renamed, { bigint: true }).ino))
    assert.throws(() => isolation.assertHostGitAllowed(renamed), /isolated sessions/)
    assert.throws(() => isolation.assertHostGitAllowed(join(renamed, 'sub')), /isolated sessions/)
  })

  it('only releases a registered root explicitly', () => {
    remember()
    assert.equal(typeof isolation.releaseIsolatedRoot, 'function')
    isolation.releaseIsolatedRoot(repo)
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(repo))
  })

  it('does not spawn a user status-line script in a registered root', async () => {
    remember()
    let calls = 0
    const manager = new StatusLineManager({
      readFileFn: async () => JSON.stringify({ statusLine: { type: 'command', command: 'pwd' } }),
      readProjectSettingsFn: () => null,
      spawnFn: () => { calls++; throw new Error('unexpected spawn') },
    })
    try {
      const result = await manager.run({ sessionId: 'isolated', cwd: repo })
      assert.equal(calls, 0)
      assert.equal(result.active, false)
    } finally { manager.stopAll() }
  })

  it('rechecks the root after resolving status-line settings and before spawning', async () => {
    let calls = 0
    const manager = new StatusLineManager({
      readFileFn: async () => {
        remember()
        return JSON.stringify({ statusLine: { type: 'command', command: 'pwd' } })
      },
      readProjectSettingsFn: () => null,
      spawnFn: () => { calls++; throw new Error('unexpected spawn') },
    })
    try {
      const result = await manager.run({ sessionId: 'isolated', cwd: repo })
      assert.equal(calls, 0)
      assert.equal(result.active, false)
    } finally { manager.stopAll() }
  })

  for (const compose of [undefined, 'compose.yaml']) {
    it(`uses the same trimmed cwd in the ${compose ? 'compose' : 'container'} backend, record and registration`, async () => {
      let mounted
      const create = async opts => { mounted = opts.cwd; return { containerId: 'container', containerCliPath: '/cli', services: [] } }
      const manager = new EnvironmentManager({ statePath: join(root, 'environments.json'), backend: { createEnvironment: create, createComposeEnvironment: create } })
      const result = await manager.create({ name: 'test', cwd: ` ${repo} `, compose })
      assert.equal(mounted, repo)
      assert.equal(result.cwd, mounted)
      isolation.rememberSessionGitBoundary({ environmentId: result.id, cwd: result.cwd }, { environmentCwd: result.cwd })
      assert.throws(() => isolation.assertHostGitAllowed(mounted), /isolated sessions/)
    })
  }
})
