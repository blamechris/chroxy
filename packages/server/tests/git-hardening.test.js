import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync, rmSync, utimesSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { createGitOps } from '../src/ws-file-ops/git.js'
import { createReaderOps } from '../src/ws-file-ops/reader.js'
import { resolveSessionCwd, validatePathWithinCwd } from '../src/ws-file-ops/common.js'
import { readSessionContext } from '../src/session-context.js'
import { CheckpointManager } from '../src/checkpoint-manager.js'
import { gitConfigEnv, sessionGitConfigArgs, sessionGitConfigArgsSync, parseSessionGitConfig, assertSessionGitConfig } from '../src/git-hardening.js'
import { isGitRepo, isGitRepoSync } from '../src/utils/git-repo.js'
import { SessionManager } from '../src/session-manager.js'
import { fileHandlers } from '../src/handlers/file-handlers.js'
import { sessionRunsIsolated, rememberSessionGitBoundary } from '../src/session-isolation.js'
import { surveySessionPrStatus } from '../src/session-pr-status.js'
import { resolveActiveRepos, surveyRepos } from '../src/control-room/survey.js'
import { createGitOps as createOrchestrationGitOps } from '../src/orchestration/git-ops.js'
import { GIT, disableRepoAutoGc, rmDirRobust } from './test-helpers.js'

const execAsync = promisify(execFile)
// Quotes for the POSIX shell git runs scripts and hooks with.
const quote = value => `'${value.replaceAll("'", "'\\''")}'`

describe('session git config', () => {
  let root, repo, marker, ops, replies, resolveCwd, validate
  const git = (...args) => execFileSync(GIT, args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', timeout: 10000 })
  const put = (file, text) => writeFileSync(join(repo, file), text)
  const command = () => `${quote(process.execPath.replaceAll('\\', '/'))} -e ${quote(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)}`
  const hook = (dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'pre-commit'), `#!/bin/sh\n${command()}\n`)
    chmodSync(join(dir, 'pre-commit'), 0o755)
  }
  const absent = () => assert.equal(existsSync(marker), false, 'repository program must not run')

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-git-config-')))
    repo = join(root, 'repo')
    marker = join(root, 'marker')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    disableRepoAutoGc(repo)
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    git('config', 'commit.gpgSign', 'false')
    put('file.txt', 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial')
    replies = []
    const cache = new Map()
    resolveCwd = (cwd) => resolveSessionCwd(cwd, cache, 0)
    validate = (path, cwd) => validatePathWithinCwd(path, cwd, cache, 0)
    ops = createGitOps((_ws, msg) => replies.push(msg), resolveCwd, validate, root)
  })
  afterEach(() => rmDirRobust(root))

  it('positive control: plain status runs the configured fsmonitor', () => {
    git('config', 'core.fsmonitor', command())
    git('status', '--porcelain')
    assert.equal(existsSync(marker), true)
  })

  it('gitStatus succeeds without the local fsmonitor', async () => {
    git('config', 'core.fsmonitor', command())
    put('file.txt', 'changed\n')
    await ops.gitStatus({}, repo)
    assert.equal(replies[0].error, null)
    assert.equal(replies[0].unstaged.length, 1)
    absent()
  })

  for (const custom of [false, true]) {
    it(`commit succeeds without ${custom ? 'local hooksPath' : '.git/hooks'}`, async () => {
      const hooks = custom ? join(root, 'hooks') : join(repo, '.git', 'hooks')
      hook(hooks)
      if (custom) git('config', 'core.hooksPath', hooks)
      put('file.txt', 'changed\n')
      git('add', 'file.txt')
      await ops.gitCommit({}, 'change', repo)
      assert.equal(replies[0].error, null)
      assert.ok(replies[0].hash)
      absent()
    })
  }

  it('stage refuses a required local clean filter without changing the index', async () => {
    put('.gitattributes', '* filter=x\n')
    git('config', 'filter.x.clean', command())
    git('config', 'filter.x.required', 'true')
    put('file.txt', 'changed\n')
    await ops.gitStage({}, ['file.txt'], repo)
    assert.ok(replies[0].error.includes('disabled'))
    assert.equal(git('show', ':file.txt'), 'initial\n')
    assert.equal(git('diff', '--cached', '--name-only'), '')
    absent()
  })

  it('reader diff succeeds without local textconv', async () => {
    put('.gitattributes', '* diff=x\n')
    git('config', 'diff.x.textconv', command())
    put('file.txt', 'changed\n')
    const reader = createReaderOps((_ws, msg) => replies.push(msg), resolveCwd, validate)
    await reader.getDiff({}, 'HEAD', repo)
    assert.equal(replies[0].error, null)
    assert.ok(replies[0].files.some(f => f.path === 'file.txt'))
    absent()
  })

  it('checkpoint create and rewind succeed without smudge or merge driver programs', async () => {
    put('.gitattributes', '* filter=x merge=x\n')
    git('config', 'filter.x.smudge', command())
    git('config', 'merge.x.driver', command())
    put('file.txt', 'snapshot\n')
    const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
    const cp = await manager.createCheckpoint({ sessionId: 'test', cwd: repo, name: 'snapshot' })
    assert.ok(cp.gitRef, 'snapshot was created')
    put('file.txt', 'later\n')
    await manager.restoreCheckpoint('test', cp.id)
    // core.autocrlf (on by default in Git for Windows) may restore CRLF endings.
    assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'snapshot\n')
    absent()
  })

  it('session context status succeeds without the local fsmonitor', async () => {
    git('config', 'core.fsmonitor', command())
    put('file.txt', 'changed\n')
    const ctx = await readSessionContext(repo)
    assert.equal(ctx.gitBranch, 'main')
    assert.equal(ctx.gitDirty, 1)
    absent()
  })
  it('parses alternating scope fields, multiline values and valueless keys', () => {
    assert.deepEqual(parseSessionGitConfig('global\0core.editor\ntrusted\0local\0diff.MiXeD.textconv\nline1\nline2\0local\0core.bare\0'), [
      { scope: 'global', key: 'core.editor', value: 'trusted' },
      { scope: 'local', key: 'diff.MiXeD.textconv', value: 'line1\nline2' },
      { scope: 'local', key: 'core.bare', value: null },
    ])
    assert.throws(() => parseSessionGitConfig('local\0'), /Invalid git config/)
    const newlineKey = 'diff.MiX\ned.textconv'
    assert.equal(parseSessionGitConfig(`local\0${newlineKey}\nmarker\0`, `local\0${newlineKey}\0`)[0].key, newlineKey)
  })

  it('uses real config scopes, follows includes and preserves subsection case', async () => {
    const included = join(root, 'included')
    writeFileSync(included, '[diff "MiXeD"]\n textconv = marker\n')
    git('config', 'include.path', included)
    const global = join(root, 'global')
    // Forward slashes keep the quoted config value free of backslash escapes on Windows.
    const trustedHooks = join(root, 'trusted-hooks').replaceAll('\\', '/')
    writeFileSync(global, `[core]\n hooksPath = "${trustedHooks}"\n editor = trusted-editor\n`)
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const config = await sessionGitConfigArgs(repo, { execImpl })
    assert.ok(config.args.includes('diff.MiXeD.textconv='))
    assert.ok(config.args.includes(`core.hooksPath=${trustedHooks}`))
    assert.ok(config.blockedBy.includes('include.path'))
    assert.ok(!config.args.some(a => a.startsWith('core.editor=')))
    git('config', 'core.hooksPath', join(root, 'local-hooks'))
    const overridden = await sessionGitConfigArgs(repo, { execImpl })
    assert.ok(overridden.args.includes(`core.hooksPath=${trustedHooks}`))
  })

  it('keeps a global hook working when local config also names a hook directory', async () => {
    const globalHooks = join(root, 'global-hooks')
    hook(globalHooks)
    const localHooks = join(root, 'local-hooks')
    mkdirSync(localHooks)
    writeFileSync(join(localHooks, 'pre-commit'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(localHooks, 'pre-commit'), 0o755)
    git('config', 'core.hooksPath', localHooks)
    const global = join(root, 'global')
    writeFileSync(global, `[core]\n hooksPath = "${globalHooks.replaceAll('\\', '/')}"\n`)
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const trustedOps = createGitOps((_ws, msg) => replies.push(msg), resolveCwd, validate, root, execImpl)
    put('file.txt', 'changed\n')
    git('add', 'file.txt')
    await trustedOps.gitCommit({}, 'change', repo)
    assert.equal(replies[0].error, null)
    assert.equal(existsSync(marker), true, 'global hook remains effective')
  })

  it('refuses unreadable config in both helpers', async () => {
    const missing = join(root, 'missing')
    await assert.rejects(sessionGitConfigArgs(missing), /config/i)
    assert.throws(() => sessionGitConfigArgsSync(missing), /config/i)
  })

  it('refuses malformed and oversized config', async () => {
    writeFileSync(join(repo, '.git', 'config'), '[broken\n')
    await assert.rejects(sessionGitConfigArgs(repo), /config/i)
    assert.throws(() => sessionGitConfigArgsSync(repo), /config/i)
    writeFileSync(join(repo, '.git', 'config'), '[test]\n value = ' + 'x'.repeat(17 * 1024 * 1024) + '\n')
    await assert.rejects(sessionGitConfigArgs(repo), /config/i)
    assert.throws(() => sessionGitConfigArgsSync(repo), /config/i)
    await assert.rejects(sessionGitConfigArgs(repo, { execImpl: async () => ({ stdout: 'invalid\0' }) }), /config/i)
  })

  it('always pins trusted fsmonitor, hooks and automatic maintenance', async () => {
    const global = join(root, 'global')
    // Forward slashes keep the quoted config value free of backslash escapes on Windows.
    const trustedHooks = join(root, 'trusted-hooks').replaceAll('\\', '/')
    writeFileSync(global, `[core]\n fsmonitor = trusted-monitor\n hooksPath = "${trustedHooks}"\n`)
    git('config', 'core.fsmonitor', command())
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const config = await sessionGitConfigArgs(repo, { execImpl })
    for (const value of ['core.fsmonitor=trusted-monitor', `core.hooksPath=${trustedHooks}`, 'gc.auto=0', 'maintenance.auto=false']) {
      assert.ok(config.args.includes(value), value)
    }
    absent()
  })

  it('preserves a required trusted filter when restoring its command', async () => {
    const global = join(root, 'global')
    writeFileSync(global, '[filter "x"]\n clean = false\n required = true\n')
    git('config', 'filter.x.clean', command())
    put('.gitattributes', '* filter=x\n')
    put('file.txt', 'changed\n')
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const config = await sessionGitConfigArgs(repo, { execImpl })
    assert.ok(!config.args.includes('filter.x.required=false'))
    const trustedOps = createGitOps((_ws, msg) => replies.push(msg), resolveCwd, validate, root, execImpl)
    await trustedOps.gitStage({}, ['file.txt'], repo)
    assert.ok(replies.pop().error, 'required failing trusted filter refuses staging')
    absent()
  })

  for (const key of ['core.worktree', 'core.bare']) {
    it(`refuses local ${key}`, async () => {
      git('config', key, key === 'core.bare' ? 'true' : repo)
      const config = await sessionGitConfigArgs(repo)
      assert.ok(config.blockedBy.includes(key.toLowerCase()))
      await ops.gitStatus({}, repo)
      assert.ok(replies.pop().error)
      absent()
    })
  }

  it('disables configured hooks on commit', async () => {
    git('config', 'hook.local.command', command())
    git('config', 'hook.local.event', 'pre-commit')
    git('commit', '--allow-empty', '-qm', 'configured hook control')
    assert.equal(existsSync(marker), true)
    rmSync(marker)
    put('file.txt', 'changed\n')
    git('add', 'file.txt')
    await ops.gitCommit({}, 'change', repo)
    assert.equal(replies.pop().error, null)
    absent()
  })

  it('disables local SSH key discovery and recent-object hooks', async () => {
    git('config', 'gpg.ssh.defaultKeyCommand', command())
    git('config', 'gc.recentObjectsHook', command())
    put('orphan.txt', 'unreachable\n')
    const orphan = git('hash-object', '-w', 'orphan.txt').trim()
    utimesSync(join(repo, '.git', 'objects', orphan.slice(0, 2), orphan.slice(2)), new Date(0), new Date(0))
    git('gc', '--cruft')
    assert.equal(existsSync(marker), true, 'explicit gc exercises recentObjectsHook')
    rmSync(marker)
    assert.throws(() => git('-c', 'gpg.format=ssh', '-c', 'commit.gpgSign=true', 'commit', '--allow-empty', '-m', 'key discovery control'))
    assert.equal(existsSync(marker), true, 'signing exercises defaultKeyCommand')
    rmSync(marker)
    const config = await sessionGitConfigArgs(repo)
    assert.ok(config.args.includes('gpg.ssh.defaultkeycommand='))
    assert.ok(config.args.includes('gc.recentobjectshook='))
    // Explicit gc bypasses the automatic-maintenance pins for this fixture.
    git(...config.args, 'gc', '--cruft')
    assert.throws(() => git(...config.args, '-c', 'gpg.format=ssh', '-c', 'commit.gpgSign=true', 'commit', '--allow-empty', '-m', 'signed'))
    absent()
  })

  it('does not invoke a custom remote helper during dashboard push', async () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const helper = join(bin, 'git-remote-foo')
    writeFileSync(helper, `#!/bin/sh\n${command()}\nexit 1\n`)
    chmodSync(helper, 0o755)
    git('config', 'remote.origin.url', 'foo::bar')
    git('config', 'protocol.foo.allow', 'always')
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, ...opts.env, PATH: bin + ':' + process.env.PATH } })
    const pushOps = createGitOps((_ws, msg) => replies.push(msg), resolveCwd, validate, root, execImpl)
    await pushOps.gitCreatePR({}, { title: 'change', base: 'other' }, repo)
    assert.ok(replies.pop().error)
    absent()
  })

  for (const isolation of ['container', 'sandbox', 'environment']) {
    it(`runs no git for ${isolation} dashboard operations, context and checkpoints`, async () => {
      class ContainerProvider { static capabilities = { containerized: true } }
      const entry = isolation === 'container'
        ? { session: new ContainerProvider(), isolation: 'worktree', cwd: repo }
        : isolation === 'sandbox' ? { isolation: 'sandbox', cwd: repo } : { environmentId: 'env', cwd: repo }
      const isolated = true
      let calls = 0
      const execImpl = async () => { calls++; throw new Error('git must not run') }
      const isolatedOps = createGitOps((_ws, msg) => replies.push(msg), resolveCwd, validate, root, execImpl)
      const reader = createReaderOps((_ws, msg) => replies.push(msg), resolveCwd, validate, execImpl)
      for (const run of [
        () => isolatedOps.gitStatus({}, repo, { isolated }),
        () => isolatedOps.gitBranches({}, repo, { isolated }),
        () => isolatedOps.gitStage({}, ['file.txt'], repo, undefined, { isolated }),
        () => isolatedOps.gitUnstage({}, ['file.txt'], repo, undefined, { isolated }),
        () => isolatedOps.gitCommit({}, 'change', repo, undefined, { isolated }),
        () => isolatedOps.gitCreatePR({}, { title: 'change' }, repo, undefined, { isolated }),
        () => reader.getDiff({}, 'HEAD', repo, { isolated }),
      ]) {
        await run()
        assert.match(replies.pop().error, /unavailable for isolated sessions/)
      }
      assert.equal(calls, 0)
      git('config', 'core.fsmonitor', command())
      const context = await readSessionContext(repo, entry)
      assert.equal(context.gitBranch, null)
      assert.equal(context.gitDirty, 0)
      const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
      await assert.rejects(manager.createCheckpoint({ sessionId: 'test', cwd: repo, entry }), /isolated sessions/)
      absent()
    })
  }

  it('retains an isolated worktree during asynchronous provider teardown without probing git', () => {
    class ContainerProvider { static capabilities = { containerized: true } }
    const entry = { session: new ContainerProvider(), isolation: 'worktree', cwd: repo }
    let configReads = 0
    const manager = { _lifecycleGitArgs: () => { configReads++; throw new Error('unexpected config read') } }
    SessionManager.prototype._removeWorktree.call(manager, repo, repo, 'test', { entry })
    assert.equal(configReads, 0)
    assert.ok(existsSync(repo))
  })

  it('threads provider isolation through every dashboard git handler', async () => {
    class ContainerProvider { static capabilities = { containerized: true } }
    const entry = { session: new ContainerProvider(), isolation: 'worktree', cwd: repo }
    const calls = []
    const fileOps = Object.fromEntries(['gitStatus', 'gitBranches', 'gitStage', 'gitUnstage', 'gitCommit', 'gitCreatePR', 'getDiff', 'checkGitRepo'].map(name => [name, (...args) => calls.push({ name, options: args.at(-1) })]))
    const ctx = { sessions: { sessionManager: { getSession: () => entry } }, services: { fileOps } }
    const client = { activeSessionId: 'test', boundSessionId: null }
    for (const type of ['git_status', 'git_branches', 'git_stage', 'git_unstage', 'git_commit', 'git_create_pr', 'get_diff', 'check_git_repo']) {
      fileHandlers[type]({}, client, { type, files: ['file.txt'], message: 'change', title: 'change', path: repo }, ctx)
    }
    assert.equal(calls.length, 8)
    for (const call of calls) assert.equal(call.options.isolated, true, call.name)
  })

  it('accepts config above the old default buffer limit', async () => {
    writeFileSync(join(repo, '.git', 'config'), '[core]\n bare = false\n[test]\n value = ' + 'x'.repeat(2 * 1024 * 1024) + '\n')
    assert.ok((await sessionGitConfigArgs(repo)).args.includes('gc.auto=0'))
    assert.ok(sessionGitConfigArgsSync(repo).args.includes('gc.auto=0'))
  })

  it('does not widen trusted transport restrictions', async () => {
    const global = join(root, 'global')
    writeFileSync(global, '[protocol]\n allow = never\n[protocol "ssh"]\n allow = always\n')
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const config = await sessionGitConfigArgs(repo, { execImpl })
    for (const pin of ['protocol.allow=never', 'protocol.https.allow=never', 'protocol.git.allow=never', 'protocol.ssh.allow=always']) assert.ok(config.args.includes(pin), pin)
  })

  it('uses the provider capability even when worktree isolation takes precedence', () => {
    class ContainerProvider { static capabilities = { containerized: true } }
    assert.equal(sessionRunsIsolated({ session: new ContainerProvider(), isolation: 'worktree' }), true)
    assert.equal(sessionRunsIsolated({ sandbox: true, isolation: 'worktree' }), true)
    assert.equal(sessionRunsIsolated({ environmentId: 'env' }), true)
    assert.equal(sessionRunsIsolated({ isolation: 'worktree' }), false)
    assert.equal(sessionRunsIsolated(null), false)
  })

  it('directory-only callers skip git in an isolated session folder', async () => {
    class ContainerProvider { static capabilities = { containerized: true } }
    const entry = { session: new ContainerProvider(), cwd: repo, isolation: 'worktree' }
    rememberSessionGitBoundary(entry)
    let calls = 0
    const execFn = async () => { calls++; return { stdout: 'main' } }
    const status = await surveySessionPrStatus({ sessionId: 'test', cwd: repo, entry, _execFile: execFn })
    assert.match(status.reason, /isolated sessions/)
    assert.deepEqual(await resolveActiveRepos([repo], { execFn }), [])
    await surveyRepos([{ path: repo, name: 'test' }], { _execFile: execFn })
    assert.equal(calls, 0)
    await assert.rejects(createOrchestrationGitOps().captureHead(repo), /isolated sessions/)
    const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
    await assert.rejects(manager.createCheckpoint({ sessionId: 'test', cwd: repo }), /isolated sessions/)
    // A saved snapshot from before the session became isolated cannot be restored.
    manager._checkpoints.set('test', [{ id: 'old', cwd: repo, gitRef: 'HEAD' }])
    await assert.rejects(manager.restoreCheckpoint('test', 'old', { entry }), /isolated sessions/)
    assert.equal(await isGitRepo(repo), false)
    assert.equal(isGitRepoSync(repo), false)
  })

  it('shares one empty hooks directory between async and sync calls', async () => {
    const config = await sessionGitConfigArgs(repo)
    const setting = config.args.find(a => a.startsWith('core.hooksPath='))
    assert.ok(setting)
    assert.ok(existsSync(setting.slice('core.hooksPath='.length)))
    assert.deepEqual(config, sessionGitConfigArgsSync(repo))
    assert.ok(!config.args.some(a => /^commit\.gpgsign=/i.test(a)))
  })

  for (const subsection of ['MiX=ed']) {
    it(`refuses all daemon operations for an unrepresentable subsection ${JSON.stringify(subsection)}`, async () => {
      git('config', `diff.${subsection}.textconv`, command())
      const config = await sessionGitConfigArgs(repo)
      assert.equal(config.blockedBy.length, 1)
      assert.throws(() => assertSessionGitConfig(config), /unsupported subsection/)
      for (const run of [
        () => ops.gitStatus({}, repo),
        () => ops.gitBranches({}, repo),
        () => ops.gitStage({}, ['file.txt'], repo),
        () => ops.gitUnstage({}, ['file.txt'], repo),
        () => ops.gitCommit({}, 'change', repo),
        () => ops.gitCreatePR({}, { title: 'change' }, repo),
        () => createReaderOps((_ws, msg) => replies.push(msg), resolveCwd, validate).getDiff({}, 'HEAD', repo),
      ]) {
        await run()
        assert.match(replies.pop().error, /unsupported subsection/)
      }
      await assert.rejects(readSessionContext(repo), /unsupported subsection/)
      assert.equal(await isGitRepo(repo), false)
      assert.equal(isGitRepoSync(repo), false)
      const manager = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
      await assert.rejects(manager.createCheckpoint({ sessionId: 'test', cwd: repo }), /unsupported subsection/)
      absent()
    })
  }

  it('handles worktree-scoped command settings', async () => {
    git('config', 'extensions.worktreeConfig', 'true')
    git('config', '--worktree', 'filter.MiXeD.clean', command())
    const config = await sessionGitConfigArgs(repo)
    assert.ok(config.args.includes('filter.MiXeD.clean='))
    assert.ok(!config.args.includes('filter.MiXeD.required=false'))
    absent()
  })

  for (const key of ['core.sshCommand', 'core.gitProxy', 'core.alternateRefsCommand', 'credential.helper', 'credential.https://example.invalid.helper', 'remote.MiXeD.uploadpack', 'remote.MiXeD.receivepack', 'remote.MiXeD.vcs']) {
    it(`applies local operation and dashboard transport policy for ${key}`, async () => {
      git('config', key, command())
      const config = await sessionGitConfigArgs(repo)
      assert.equal(config.transportBlockedBy.length, 1)
      if (/^credential\./.test(key)) assert.ok(config.args.includes(`${key}=`))
      else if (key === 'core.sshCommand') {
        assert.ok(!config.args.includes('core.sshcommand='))
        assert.equal(gitConfigEnv(config.args).GIT_SSH_COMMAND, 'ssh')
      } else if (/\.(uploadpack|receivepack)$/.test(key)) assert.ok(config.args.includes(`${key}=${key.endsWith('.uploadpack') ? 'git-upload-pack' : 'git-receive-pack'}`))
      else if (key !== 'core.alternateRefsCommand') assert.ok(!config.args.some(arg => arg.startsWith(key + '=')))
      await ops.gitStatus({}, repo)
      if (key.endsWith('.vcs') || key === 'core.gitProxy') assert.match(replies.pop().error, /unsupported subsection/)
      else assert.equal(replies.pop().error, null)
      await ops.gitCreatePR({}, { title: 'change' }, repo)
      assert.match(replies.pop().error, (key.endsWith('.vcs') || key === 'core.gitProxy') ? /unsupported subsection/ : /push from the dashboard is disabled/)
      absent()
    })
  }

  for (const key of ['core.askpass', 'core.editor', 'core.pager', 'sequence.editor', 'diff.external', 'diff.MiXeD.textconv', 'diff.MiXeD.command', 'filter.MiXeD.clean', 'filter.MiXeD.smudge', 'filter.MiXeD.process', 'interactive.diffFilter', 'trailer.MiXeD.cmd', 'trailer.MiXeD.command', 'uploadpack.packObjectsHook', 'difftool.MiXeD.cmd', 'difftool.MiXeD.path', 'mergetool.MiXeD.cmd', 'mergetool.MiXeD.path', 'guitool.MiXeD.cmd', 'browser.MiXeD.cmd', 'browser.MiXeD.path', 'man.MiXeD.cmd', 'man.MiXeD.path', 'pager.status', 'sendemail.ccCmd', 'sendemail.headerCmd', 'sendemail.toCmd', 'sendemail.smtpServer']) {
    it(`neutralizes ${key} while status, stage, diff and commit succeed`, async () => {
      git('config', key, command())
      const config = await sessionGitConfigArgs(repo)
      assert.ok(config.args.includes(key.replace(/[^.]+$/, part => part.toLowerCase()) + '='))
      put('.gitattributes', '* filter=MiXeD diff=MiXeD\n')
      put('file.txt', 'changed\n')
      for (const run of [
        () => ops.gitStatus({}, repo),
        () => ops.gitStage({}, ['file.txt'], repo),
        () => createReaderOps((_ws, msg) => replies.push(msg), resolveCwd, validate).getDiff({}, 'HEAD', repo),
        () => ops.gitCommit({}, 'change', repo),
      ]) {
        await run()
        assert.equal(replies.pop().error, null)
      }
      absent()
    })
  }

  for (const [key, program] of [['gpg.program', 'gpg'], ['gpg.openpgp.program', 'gpg'], ['gpg.x509.program', 'gpgsm'], ['gpg.ssh.program', 'ssh-keygen']]) {
    it(`restores the default signing program for local ${key}`, async () => {
      git('config', key, command())
      const config = await sessionGitConfigArgs(repo)
      assert.ok(config.args.includes(`${key}=${program}`))
      git(...config.args, 'commit', '--allow-empty', '-m', 'unsigned')
      absent()
    })
  }

  for (const key of ['credential.helper', 'credential.https://example.invalid.helper']) {
    it(`empty ${key} resets earlier helpers without contacting a remote`, () => {
      const opts = { cwd: repo, encoding: 'utf8', input: 'protocol=https\nhost=example.invalid\n\n', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: 'pipe' }
      assert.throws(() => execFileSync(GIT, ['-c', `credential.helper=!${command()}`, '-c', `${key}=`, 'credential', 'fill'], opts))
      absent()
    })
  }

  it('a neutralized merge driver preserves conflict contents and the stash', async () => {
    put('.gitattributes', 'file.txt merge=MiXeD\n')
    git('add', '.gitattributes')
    git('commit', '-qm', 'attributes')
    put('file.txt', 'stashed\n')
    git('stash', 'push', '-qm', 'pending')
    put('file.txt', 'head\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'head')
    git('config', 'merge.MiXeD.driver', command())
    const config = await sessionGitConfigArgs(repo)
    assert.throws(() => git(...config.args, 'stash', 'pop'))
    const content = readFileSync(join(repo, 'file.txt'), 'utf8')
    assert.ok(content.includes('stashed') && content.includes('head') && content.includes('<<<<<<<'))
    assert.ok(git('stash', 'list').includes('pending'))
    absent()
  })


  it('preserves a trusted signing program across the openpgp alias', async () => {
    const global = join(root, 'global')
    writeFileSync(global, '[gpg]\n program = trusted-gpg\n')
    git('config', 'gpg.openpgp.program', command())
    const execImpl = (file, args, opts) => execAsync(file, args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: global } })
    const config = await sessionGitConfigArgs(repo, { execImpl })
    assert.ok(config.args.includes('gpg.openpgp.program=trusted-gpg'))
  })

})
