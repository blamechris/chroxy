import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import * as daemonCommit from '../src/daemon-commit.js'
import { assertHostGitAllowed, rememberSessionGitBoundary } from '../src/session-isolation.js'
import { SessionManager } from '../src/session-manager.js'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const OTHER_SHA = 'a'.repeat(40)

describe('daemon commit from text (#10191)', () => {
  let root, repo, gitDir, savedConfig
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const resolve = () => daemonCommit.resolveRepoCommitFromFiles(repo)

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-commit-text-')))
    repo = join(root, 'projects', 'daemon')
    gitDir = join(repo, '.git')
    mkdirSync(gitDir, { recursive: true })
    savedConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
  })

  afterEach(() => {
    if (savedConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedConfig
    rmSync(root, { recursive: true, force: true })
  })

  function worktree() {
    rmSync(gitDir, { recursive: true })
    const common = join(root, 'main', '.git')
    gitDir = join(common, 'worktrees', 'daemon')
    put(join(repo, '.git'), `gitdir: ${relative(repo, gitDir)}\n`)
    put(join(gitDir, 'gitdir'), `${join(repo, '.git')}\n`)
    put(join(gitDir, 'commondir'), '../..\n')
    return common
  }

  function noProcesses(t) {
    const calls = []
    for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      t.mock.method(childProcess, method, () => {
        calls.push(method)
        throw new Error('No process may run during the text fallback')
      })
    }
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    return calls
  }

  it('reads a detached HEAD without spawning a process', t => {
    put(join(gitDir, 'HEAD'), `${SHA}\n`)
    const calls = noProcesses(t)
    assert.equal(resolve(), SHA)
    assert.deepEqual(calls, [])
  })

  it('reads a symbolic HEAD and loose ref (including CRLF)', () => {
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\r\n')
    put(join(gitDir, 'refs/heads/main'), `${SHA}\r\n`)
    put(join(gitDir, 'packed-refs'), `${OTHER_SHA} refs/heads/main\n`)
    assert.equal(resolve(), SHA)
  })

  for (const file of ['HEAD', 'refs/heads/main']) {
    it(`returns null promptly for a FIFO at ${file}`, { skip: process.platform === 'win32', timeout: 5000 }, () => {
      if (file !== 'HEAD') {
        put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
        put(join(gitDir, 'packed-refs'), `${SHA} refs/heads/main\n`)
      }
      const target = join(gitDir, file)
      mkdirSync(dirname(target), { recursive: true })
      childProcess.execFileSync('mkfifo', [target], { timeout: 1000, killSignal: 'SIGKILL' })
      // A subprocess timeout can interrupt a blocking synchronous FIFO open.
      const output = childProcess.execFileSync(process.execPath, [
        '--import', './tests/_setup.mjs', '--input-type=module', '-e',
        `import { resolveRepoCommitFromFiles } from ${JSON.stringify(new URL('../src/daemon-commit.js', import.meta.url).href)}
console.log(JSON.stringify(resolveRepoCommitFromFiles(process.env.PROBE_REPO)))`,
      ], {
        // TMPDIR under the fixture root: a killed child cannot clean up its own test home.
        env: { ...process.env, HOME: root, CHROXY_CONFIG_DIR: join(root, 'config'), TMPDIR: root, PROBE_REPO: repo },
        timeout: 2000, killSignal: 'SIGKILL', encoding: 'utf8',
      })
      assert.equal(output.trim(), 'null')
    })
  }

  it('reads a packed-only ref with comments and peeled tags', () => {
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    put(join(gitDir, 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${OTHER_SHA} refs/tags/v1\n^${SHA}\n${SHA} refs/heads/main\n`)
    assert.equal(resolve(), SHA)
  })

  for (const mode of ['detached', 'loose', 'packed']) {
    it(`reads a verified worktree gitdir with ${mode} HEAD`, () => {
      const common = worktree()
      put(join(gitDir, 'HEAD'), mode === 'detached' ? SHA : 'ref: refs/heads/main\n')
      if (mode === 'loose') put(join(common, 'refs/heads/main'), SHA)
      if (mode === 'packed') put(join(common, 'packed-refs'), `${SHA} refs/heads/main\n`)
      assert.equal(resolve(), SHA)
    })
  }

  for (const head of ['', 'a'.repeat(39), 'A'.repeat(40), `${SHA}\nextra`, ` ${SHA}`, `${SHA}\n\n`, 'ref: HEAD', 'ref: refs/heads/../main', 'ref: refs/heads/a..b', 'ref: /refs/heads/main', 'ref: refs/heads/a\\b', 'ref: refs/heads/main.lock', 'ref: refs//main', 'ref: refs/heads/main\0', 'x'.repeat(4097)]) {
    it(`returns null for malformed HEAD ${JSON.stringify(head.slice(0, 65))}`, () => {
      put(join(gitDir, 'HEAD'), head)
      // These would otherwise resolve, proving the ref-name check itself.
      if (['ref: refs/heads/a..b', 'ref: refs/heads/main.lock'].includes(head)) {
        put(join(gitDir, head.slice(5)), SHA)
      }
      assert.equal(resolve(), null)
    })
  }

  for (const value of ['A'.repeat(40), 'a'.repeat(39), `${SHA}\nextra`, 'ref: refs/heads/other', 'x'.repeat(4097)]) {
    it(`refuses an invalid loose ref ${JSON.stringify(value.slice(0, 65))} even if packed refs has a match`, () => {
      put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      put(join(gitDir, 'refs/heads/main'), value)
      put(join(gitDir, 'packed-refs'), `${SHA} refs/heads/main\n`)
      assert.equal(resolve(), null)
    })
  }

  for (const packed of [`${'A'.repeat(40)} refs/heads/main\n`, `${SHA} refs/heads/../main\n`, `${SHA} refs/heads/main\ninvalid\n`, `${SHA} refs/heads/main\n^invalid\n`, `${SHA} refs/heads/main\n${OTHER_SHA} refs/heads/main\n`, `#${'x'.repeat(1024 * 1024)}\n${SHA} refs/heads/main\n`]) {
    it(`refuses malformed or oversized packed refs ${JSON.stringify(packed.slice(0, 70))}`, () => {
      put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      put(join(gitDir, 'packed-refs'), packed)
      assert.equal(resolve(), null)
    })
  }

  for (const file of ['HEAD', 'refs/heads/main', 'packed-refs']) {
    it(`refuses ${file} symlinking outside the git directory`, () => {
      put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      const outside = join(root, 'outside')
      put(outside, file === 'packed-refs' ? `${SHA} refs/heads/main\n` : SHA)
      const target = join(gitDir, file)
      rmSync(target, { force: true })
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(outside, target)
      assert.equal(resolve(), null)
    })
  }

  it('refuses an escaping ref directory, including a missing loose ref', () => {
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    put(join(gitDir, 'packed-refs'), `${SHA} refs/heads/main\n`)
    mkdirSync(join(root, 'outside'))
    symlinkSync(join(root, 'outside'), join(gitDir, 'refs'), 'junction')
    assert.equal(resolve(), null)
  })

  it('refuses a symlink in place of .git', () => {
    rmSync(gitDir, { recursive: true })
    put(join(root, 'outside', 'HEAD'), SHA)
    symlinkSync(join(root, 'outside'), gitDir, 'junction')
    assert.equal(resolve(), null)
  })

  for (const metadata of ['.git', 'gitdir', 'commondir']) {
    it(`refuses oversized worktree ${metadata}`, () => {
      worktree()
      put(join(gitDir, 'HEAD'), SHA)
      put(metadata === '.git' ? join(repo, '.git') : join(gitDir, metadata), 'x'.repeat(4097))
      assert.equal(resolve(), null)
    })
  }

  it('refuses a worktree whose backlink names another checkout', () => {
    worktree()
    put(join(gitDir, 'HEAD'), SHA)
    put(join(root, 'other', '.git'), `gitdir: ${gitDir}\n`)
    put(join(gitDir, 'gitdir'), `${join(root, 'other', '.git')}\n`)
    assert.equal(resolve(), null)
  })

  it('refuses a worktree whose common directory escapes its verified layout', () => {
    worktree()
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    put(join(root, 'outside', 'refs/heads/main'), SHA)
    put(join(gitDir, 'commondir'), `${join(root, 'outside')}\n`)
    assert.equal(resolve(), null)
  })

  for (const name of ['gitdir', 'commondir']) {
    it(`refuses an escaping worktree ${name} symlink`, () => {
      worktree()
      put(join(gitDir, 'HEAD'), SHA)
      const target = join(gitDir, name)
      const outside = join(root, 'outside')
      put(outside, name === 'gitdir' ? join(repo, '.git') : '../..')
      rmSync(target)
      symlinkSync(outside, target)
      assert.equal(resolve(), null)
    })
  }

  it('refuses a gitdir pointer without a worktree backlink', () => {
    rmSync(gitDir, { recursive: true })
    const other = join(root, 'other', '.git')
    put(join(other, 'HEAD'), SHA)
    put(join(repo, '.git'), `gitdir: ${other}\n`)
    assert.equal(resolve(), null)
  })

  it('returns null for missing metadata and an unborn branch', () => {
    assert.equal(resolve(), null)
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    assert.equal(resolve(), null)
    mkdirSync(join(gitDir, 'refs/heads/main'), { recursive: true })
    put(join(gitDir, 'packed-refs'), `${SHA} refs/heads/main\n`)
    assert.equal(resolve(), null, 'a directory is not an absent loose ref')
  })

  it('returns null for a subdirectory rather than discovering an ancestor checkout', () => {
    put(join(gitDir, 'HEAD'), SHA)
    const subdir = join(repo, 'node_modules', 'package')
    mkdirSync(subdir, { recursive: true })
    assert.equal(daemonCommit.resolveRepoCommitFromFiles(subdir), null)
    assert.equal(daemonCommit.resolveRepoCommit(subdir, { spawn: () => { throw new Error('refused') } }), null)
  })

  it('falls back after the restored parent folder is registered and host git is refused', t => {
    put(join(gitDir, 'HEAD'), SHA)
    // Restoration registers saved isolated entries before the commit probe.
    rememberSessionGitBoundary({ cwd: dirname(repo), sandbox: true })
    assert.throws(() => assertHostGitAllowed(repo), /unavailable for isolated sessions/)
    const calls = noProcesses(t)
    assert.equal(daemonCommit.resolveRepoCommit(repo), SHA)
    assert.deepEqual(calls, [], 'the refusal must still prevent all host processes')
    assert.throws(() => assertHostGitAllowed(repo), /unavailable for isolated sessions/)
  })

  it('falls back when git fails or throws', () => {
    put(join(gitDir, 'HEAD'), SHA)
    for (const spawn of [() => ({ status: 1, stdout: '' }), () => { throw new Error('missing') }]) {
      assert.equal(daemonCommit.resolveRepoCommit(repo, { spawn }), SHA)
    }
  })

  it('reports the commit after real saved-session restoration registers the parent', async t => {
    put(join(gitDir, 'HEAD'), SHA)
    const stateFilePath = join(root, 'state.json')
    put(stateFilePath, JSON.stringify({
      version: 1, timestamp: Date.now(), sessions: [{
        id: 'saved-parent', name: 'Saved parent', cwd: dirname(repo), sandbox: true,
        provider: 'codex', lastActivityAt: Date.now() - 25 * 60 * 60 * 1000,
        history: [{ type: 'message', messageType: 'user_input', content: 'Saved fixture' }],
        // A parked session is registered on boot without starting a provider.
        failedRestore: { code: 'CODEX_NATIVE_LOCATOR_MISSING', message: 'Fixture has no native locator' },
      }],
    }))
    const manager = new SessionManager({ stateFilePath, skipPreflight: true })
    try {
      manager.restoreState()
      assert.equal(manager.getFailedRestores().length, 1)
      assert.throws(() => assertHostGitAllowed(repo), /unavailable for isolated sessions/)
      const calls = noProcesses(t)
      assert.equal(daemonCommit.resolveRepoCommit(repo), SHA)
      assert.deepEqual(calls, [])
    } finally {
      manager.destroyAll()
      await manager.whenArchiveIdle()
    }
  })
})
