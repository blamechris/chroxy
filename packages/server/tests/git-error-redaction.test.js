import { assertSessionGitPrefix } from './test-helpers.js'
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile, chmod, mkdir } from 'fs/promises'
import { join } from 'path'
import { tmpdir, homedir } from 'os'
import { execFileSync, execFile } from 'child_process'
import { promisify } from 'node:util'
import { createGitOps } from '../src/ws-file-ops/git.js'
import { GIT } from '../src/git.js'
import { rmDirRobustAsync } from './test-helpers.js'

/**
 * #8996 — `git_commit`, `git_create_pr` and its push/gh mappers kept the
 * actionable reason (hook rejection, remote rejection, gh failure) but must not
 * hand the client the command line, the git binary path, the temp root or the
 * home dir. Failures are forced for real (hooks, a rejecting remote) wherever
 * git is the process; gh goes through the injected exec seam.
 */

const realExec = promisify(execFile)
const offlineExec = (file, args, options) => {
  if (file === 'gh') throw new Error('Unexpected gh invocation in local git fixture')
  return realExec(file, args, options)
}

const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, stdio: 'pipe' })

// Hooks are shell scripts (git runs them through its own sh, also on Windows),
// so a path written into one uses forward slashes: a `\U` or `\r` in
// `C:\Users\...` would be read as an escape by `echo`.
const shPath = (p) => p.replaceAll('\\', '/')

function assertNoLeak(text, roots) {
  assert.equal(typeof text, 'string')
  for (const root of [...roots, homedir(), GIT]) {
    for (const form of new Set([root, shPath(root)])) {
      assert.ok(!text.includes(form), `client text leaked ${form}: ${text}`)
    }
  }
  assert.ok(!/Command failed/.test(text), `client text carries the command line: ${text}`)
  assert.ok(!/\s-m\s/.test(text), `client text carries argv: ${text}`)
}

describe('git failure reasons reach the client without paths (#8996)', () => {
  let root, repo, remoteDir, sshCommand
  const responses = []
  let savedGlobal

  function makeGit(exec, resolveSessionCwd = async (p) => realpath(p)) {
    const send = (_ws, m) => responses.push(m)
    return createGitOps(send, resolveSessionCwd, async () => ({ valid: true }), root, exec || offlineExec)
  }

  before(async () => {
    savedGlobal = process.env.GIT_CONFIG_GLOBAL
    root = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-git-redact-')))
    repo = join(root, 'repo')
    remoteDir = join(root, 'remote.git')
    await mkdir(repo)
    git(repo, 'init', '-q', '-b', 'feat/x')
    git(repo, 'config', 'user.email', 't@example.com')
    git(repo, 'config', 'user.name', 'T')
    git(repo, 'config', 'commit.gpgsign', 'false')
    await writeFile(join(repo, 'a.txt'), 'a')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-q', '-m', 'init')
    git(root, 'init', '-q', '--bare', remoteDir)
    // The trusted SSH command connects the two fixture repositories without a socket.
    sshCommand = join(root, 'fixture-ssh')
    await writeFile(sshCommand, `#!/bin/sh\nexec '${shPath(GIT)}' receive-pack '${shPath(remoteDir)}'\n`)
    await chmod(sshCommand, 0o755)
  })

  afterEach(() => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal
  })

  after(async () => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal
    await rmDirRobustAsync(root)
  })

  it('git_commit: a pre-commit hook rejection keeps its reason, loses the path and command line', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\necho "hook rejected: no WIP commits in $PWD/a.txt" >&2\nexit 1\n')
    await chmod(hook, 0o755)
    const global = join(root, 'global')
    await writeFile(global, `[core]\n hooksPath = "${shPath(join(repo, '.git', 'hooks'))}"\n`)
    process.env.GIT_CONFIG_GLOBAL = global
    await writeFile(join(repo, 'a.txt'), 'changed')
    git(repo, 'add', 'a.txt')

    responses.length = 0
    await makeGit().gitCommit({}, 'my message', repo)
    const res = responses[0]
    assert.equal(res.type, 'git_commit_result')
    assert.match(res.error, /hook rejected: no WIP commits in a\.txt/)
    assertNoLeak(res.error, [root, repo])
    await chmod(hook, 0o644)
  })

  it('git_commit: output-less failure falls back to a fixed text, not err.message', async () => {
    responses.length = 0
    const g = makeGit(undefined, async () => { throw Object.assign(new Error(`Command failed: ${GIT} commit -m x in ${repo}`), { code: 'ENOENT' }) })
    await g.gitCommit({}, 'my message', repo)
    assert.equal(responses[0].error, 'Not found')
    assertNoLeak(responses[0].error, [root, repo])
  })

  it('git_create_pr push: a rejecting remote keeps its reason, loses the path', async () => {
    const global = join(root, 'transport-global')
    await writeFile(global, `[core]\n sshCommand = "${shPath(sshCommand)}"\n[ssh]\n variant = ssh\n`)
    process.env.GIT_CONFIG_GLOBAL = global
    const hook = join(remoteDir, 'hooks', 'pre-receive')
    await writeFile(hook, `#!/bin/sh\necho "branch policy: refusing push to ${shPath(remoteDir)}" >&2\nexit 1\n`)
    await chmod(hook, 0o755)
    git(repo, 'remote', 'add', 'origin', 'ssh://fixture/repository')

    responses.length = 0
    await makeGit().gitCreatePR({}, { title: 't' }, repo)
    const res = responses[0]
    assert.match(res.error, /^Failed to push branch: /)
    assert.match(res.error, /branch policy: refusing push to remote\.git/)
    assertNoLeak(res.error, [root, repo, remoteDir])
  })

  it('git_create_pr push: a silent rejection surfaces the rejection line, not the `To <remote>` line', async () => {
    const global = join(root, 'transport-global')
    await writeFile(global, `[core]\n sshCommand = "${shPath(sshCommand)}"\n[ssh]\n variant = ssh\n`)
    process.env.GIT_CONFIG_GLOBAL = global
    const hook = join(remoteDir, 'hooks', 'pre-receive')
    await writeFile(hook, '#!/bin/sh\nexit 1\n')
    await chmod(hook, 0o755)

    responses.length = 0
    await makeGit().gitCreatePR({}, { title: 't' }, repo)
    const res = responses[0]
    assert.match(res.error, /^Failed to push branch: /)
    assert.match(res.error, /remote rejected/)
    assert.match(res.error, /pre-receive hook declined/)
    assert.ok(!/^Failed to push branch: To /.test(res.error), res.error)
    assertNoLeak(res.error, [root, repo, remoteDir])
  })

  it('caps the kept line at 500 characters', async () => {
    const exec = async (file, args) => {
      if (file === GIT) args = assertSessionGitPrefix(args)
      if (file === 'gh') throw Object.assign(new Error('x'), { stderr: `${'a'.repeat(2000)}\n` })
      return { stdout: file === GIT && args[0] === 'rev-parse' ? (args[2] === 'HEAD' ? 'feat/x\n' : 'origin/main\n') : '', stderr: '' }
    }
    responses.length = 0
    await makeGit(exec).gitCreatePR({}, { title: 't' }, repo)
    assert.equal(responses[0].error.length, 500)
  })

  it('git_create_pr gh: an unmapped gh failure keeps its line, loses paths and the command line', async () => {
    const exec = async (file, args) => {
      if (file === GIT) args = assertSessionGitPrefix(args)
      if (file === 'gh') {
        throw Object.assign(new Error(`Command failed: /opt/homebrew/bin/gh ${args.join(' ')}\nGraphQL: boom in ${repo}/x`), {
          stderr: `GraphQL: head branch rejected for ${repo}/x\nsecond line\n`,
        })
      }
      return { stdout: file === GIT && args[0] === 'rev-parse' ? (args[2] === 'HEAD' ? 'feat/x\n' : 'origin/main\n') : '', stderr: '' }
    }
    responses.length = 0
    await makeGit(exec).gitCreatePR({}, { title: 't' }, repo)
    const res = responses[0]
    assert.match(res.error, /GraphQL: head branch rejected for x/)
    assertNoLeak(res.error, [root, repo])
    assert.ok(!res.error.includes('/opt/homebrew'))
  })

  it('git_create_pr gh: a stderr-less gh failure does not fall back to err.message', async () => {
    const exec = async (file, args) => {
      if (file === GIT) args = assertSessionGitPrefix(args)
      if (file === 'gh') throw new Error(`Command failed: /opt/homebrew/bin/gh pr create --body-file ${repo}/b.md`)
      return { stdout: file === GIT && args[0] === 'rev-parse' ? (args[2] === 'HEAD' ? 'feat/x\n' : 'origin/main\n') : '', stderr: '' }
    }
    responses.length = 0
    await makeGit(exec).gitCreatePR({}, { title: 't' }, repo)
    assert.equal(responses[0].error, 'Failed to create pull request')
  })

  it('git_create_pr outer catch: an unexpected throw does not forward err.message', async () => {
    responses.length = 0
    const g = makeGit(undefined, async () => { throw new Error(`weird failure at ${repo}/secret in ${homedir()}`) })
    await g.gitCreatePR({}, { title: 't' }, repo)
    assert.equal(responses[0].error, 'Failed to create pull request')
  })
  it('git_commit: an `error:`/`fatal:` line beats a progress-style line and a word that merely starts with "error"', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\necho "errors in foo are not reasons" >&2\necho "fatal: policy: no WIP" >&2\nexit 1\n')
    await chmod(hook, 0o755)
    const global = join(root, 'global')
    await writeFile(global, `[core]\n hooksPath = "${shPath(join(repo, '.git', 'hooks'))}"\n`)
    process.env.GIT_CONFIG_GLOBAL = global
    await writeFile(join(repo, 'a.txt'), 'changed again')
    git(repo, 'add', 'a.txt')

    responses.length = 0
    await makeGit().gitCommit({}, 'my message', repo)
    assert.match(responses[0].error, /fatal: policy: no WIP/)
    await chmod(hook, 0o644)
  })
})
