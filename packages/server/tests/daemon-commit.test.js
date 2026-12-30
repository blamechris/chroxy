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

  it('accepts ordinary config and missing config files', () => {
    put(join(gitDir, 'HEAD'), SHA)
    assert.equal(resolve(), SHA)
    put(join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = "https://example.invalid/repo#name" # comment\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    assert.equal(resolve(), SHA)
    put(join(gitDir, 'config.worktree'), '[core]\n\tfilemode\n')
    assert.equal(resolve(), SHA)
  })

  for (const file of ['config', 'config.worktree']) {
    it(`accepts a large realistic ${file} with many tracked branches`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      const config = '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\thooksPath = .git/hooks\n[remote "origin"]\n\turl = https://example.invalid/repo.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' +
        Array.from({ length: 1400 }, (_, i) => `[branch "topic-${i}"]\n\tremote = origin\n\tmerge = refs/heads/topic-${i}\n`).join('')
      assert.ok(Buffer.byteLength(config) > 90 * 1024, 'the fixture exceeds the metadata cap by a realistic margin')
      put(join(gitDir, file), config)
      assert.equal(resolve(), SHA)
    })

    it(`checks a near-cap ${file} line with a long interior blank run in linear time`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      // A backtracking trim takes minutes on this input; the bound only catches that.
      put(join(gitDir, file), `[core]\n\tbare = false\n[remote "origin"]\n\turl = a${' '.repeat(1000 * 1000)}b\n`)
      const started = process.hrtime.bigint()
      assert.equal(resolve(), SHA)
      assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 5000, 'config validation finished within 5 s')
    })

    it(`accepts one leading UTF-8 BOM in ${file}`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      put(join(gitDir, file), '\ufeff[core]\n\tbare = false\n')
      assert.equal(resolve(), SHA)
      put(join(gitDir, file), '\ufeff[core]\n\tworktree = /elsewhere\n')
      assert.equal(resolve(), null)
    })

    for (const bare of ['true', 'YES', 'On', '1', '"TrUe" # comment', 'true ; comment', undefined]) {
      it(`refuses ${file} core.bare ${bare ?? '(valueless)'} for an ordinary checkout`, () => {
        put(join(gitDir, 'HEAD'), SHA)
        put(join(gitDir, file), `[CoRe]\n\tBaRe${bare === undefined ? '' : ` = ${bare}`}\n`)
        assert.equal(resolve(), null)
      })
    }

    it(`accepts ${file} core.bare=false for an ordinary checkout`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      put(join(gitDir, file), '[core]\n\tbare = false\n')
      assert.equal(resolve(), SHA)
    })
  }

  it('accepts a linked worktree whose common repository is bare', () => {
    const common = worktree()
    put(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    put(join(common, 'refs/heads/main'), SHA)
    put(join(common, 'config'), '[core]\n\tbare = true\n')
    assert.equal(resolve(), SHA)
    put(join(gitDir, 'config.worktree'), '[core]\n\tbare = false\n')
    assert.equal(resolve(), SHA)
    put(join(gitDir, 'config.worktree'), '[core]\n\tbare = true\n')
    assert.equal(resolve(), null)
  })

  for (const absolute of [false, true]) {
    it(`refuses a directory-form .git with ${absolute ? 'absolute' : 'relative'} commondir`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      assert.equal(resolve(), SHA)
      const common = join(root, 'common')
      put(join(common, 'config'), '[core]\n\tbare = false\n')
      put(join(gitDir, 'commondir'), `${absolute ? common : relative(gitDir, common)}\n`)
      assert.equal(resolve(), null)
    })
  }

  for (const config of [
    '[core]\nworktree = /elsewhere\n',
    '[Core]\nWorkTree = /elsewhere\n',
    '[core ""]\nworktree = /elsewhere\n',
    '[core "other"]\nworktree = /elsewhere\n',
    '[CORE.old]\nWORKTREE = /elsewhere\n',
    '[include]\npath = /elsewhere\n',
    '[IncludeIf "gitdir:/somewhere/"]\npath = /elsewhere\n',
    '[include]\n',
    '[core\nworktree = /elsewhere\n',
    'worktree = /elsewhere\n',
    '[core]\ninvalid key = value\n',
    '[core]\nvalue = "unterminated\n',
    '[core]\nvalue = bad\\q\n',
    '[core]\nvalue = continued\\\n[core]\nworktree = /elsewhere\n',
    '[core]\nvalue = x\0\n',
    '# oversized' + 'x'.repeat(1024 * 1024),
  ]) {
    for (const file of ['config', 'config.worktree']) {
      it(`refuses unsafe ${file} ${JSON.stringify(config.slice(0, 65))} with valid HEAD`, () => {
        put(join(gitDir, 'HEAD'), SHA)
        put(join(gitDir, file), config)
        assert.equal(resolve(), null)
        const spawn = () => ({ status: null, error: Object.assign(new Error('missing git'), { code: 'ENOENT' }) })
        assert.equal(daemonCommit.resolveRepoCommit(repo, { spawn }), null)
      })
    }
  }

  for (const file of ['config', 'config.worktree']) {
    it(`refuses a non-regular or escaping ${file}`, () => {
      put(join(gitDir, 'HEAD'), SHA)
      const target = join(gitDir, file)
      mkdirSync(target)
      assert.equal(resolve(), null)
      rmSync(target, { recursive: true })
      const outside = join(root, 'outside-config')
      put(outside, '[core]\nfilemode = true\n')
      symlinkSync(outside, target)
      assert.equal(resolve(), null)
    })

    it(`checks linked-worktree ${file} before accepting its HEAD`, () => {
      const common = worktree()
      put(join(gitDir, 'HEAD'), SHA)
      const target = join(file === 'config' ? common : gitDir, file)
      put(target, '[core]\nfilemode = true\n')
      assert.equal(resolve(), SHA)
      put(target, '[Core]\nWorkTree = /elsewhere\n')
      assert.equal(resolve(), null)
    })
  }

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

  it('falls back when git cannot run, including a config probe spawn error', () => {
    put(join(gitDir, 'HEAD'), SHA)
    const missing = Object.assign(new Error('missing git'), { code: 'ENOENT' })
    const denied = Object.assign(new Error('cannot execute git'), { code: 'EACCES' })
    for (const spawn of [
      () => ({ status: null, error: missing }),
      () => { throw missing },
      () => { throw denied },
      () => { throw new Error('Git config could not be read safely; daemon git operations are disabled for this repository', { cause: missing }) },
      () => ({ status: null, signal: 'SIGTERM' }),
    ]) {
      assert.equal(daemonCommit.resolveRepoCommit(repo, { spawn }), SHA)
    }
  })

  it('preserves an actual config-wrapper spawn failure for the fallback', t => {
    put(join(gitDir, 'HEAD'), SHA)
    let calls = 0
    t.mock.method(childProcess, 'execFileSync', () => {
      calls++
      throw Object.assign(new Error('missing git'), { code: 'ENOENT' })
    })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    assert.equal(daemonCommit.resolveRepoCommit(repo), SHA)
    assert.equal(calls, 2, 'both attempts fail before the git config can be read')
  })

  it('does not retry or fall back after a definite or ambiguous refusal despite valid metadata', () => {
    put(join(gitDir, 'HEAD'), SHA)
    assert.equal(resolve(), SHA, 'the on-disk fallback is valid')
    for (const result of [
      { status: 0, stdout: `${root}\n${SHA}\n` },
      { status: 128, stdout: '' },
      { status: 1, stdout: `${repo}\n${SHA}\n` },
      { status: 0, stdout: `${repo}\n${SHA}\nextra\n` },
      { status: 0, stdout: `${repo}\n${SHA}\n\n` },
      { status: 0, stdout: `${repo}\n${SHA} \n` },
      { status: 0, stdout: `${repo}\ninvalid\n` },
      { status: 0, stdout: Buffer.from(`${repo}\n${SHA}\n`) },
      { status: null, error: new Error('ambiguous failure') },
      undefined,
      new Error('This repository\'s local git config contains an unsupported subsection, include, program or repository layout setting; daemon git operations are disabled for it'),
      new Error('Git config could not be read safely; daemon git operations are disabled for this repository'),
      new Error('Git config could not be read safely; daemon git operations are disabled for this repository', {
        cause: Object.assign(new Error('config inaccessible'), { code: 'EACCES', syscall: 'open' }),
      }),
    ]) {
      let calls = 0
      const spawn = () => { calls++; if (result instanceof Error) throw result; return result }
      assert.equal(daemonCommit.resolveRepoCommit(repo, { spawn }), null)
      assert.equal(calls, 1, 'a refusal is terminal')
    }
  })

  it('does not fall back if the retry after a timeout refuses the layout', () => {
    put(join(gitDir, 'HEAD'), SHA)
    let calls = 0
    const spawn = () => ++calls === 1
      ? { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }
      : { status: 0, stdout: `${root}\n${SHA}\n` }
    assert.equal(daemonCommit.resolveRepoCommit(repo, { spawn }), null)
    assert.equal(calls, 2)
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
