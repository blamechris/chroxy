import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { WsServer } from '../src/ws-server.js'
import { validateCwdAllowed } from '../src/handler-utils.js'
import { createGitOps } from '../src/ws-file-ops/git.js'
import { createFileOps } from '../src/ws-file-ops/index.js'
import { configPath } from '../src/config-dir.js'
import { fileHandlers } from '../src/handlers/file-handlers.js'
import { GIT, disableRepoAutoGc, rmDirRobust } from './test-helpers.js'

describe('Git uses the session creation cwd policy (#9935)', () => {
  let root, startup, sibling, outside, outsideHome, protectedCwd, subdir, worktree, otherWorktree, configRepo, server
  const replies = []
  const ws = {}
  const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: 'pipe' })
  const index = (cwd) => git(cwd, 'ls-files', '--stage')
  const last = () => replies.at(-1)

  before(() => {
    // _setup.mjs supplies an isolated HOME; all repositories are disposable.
    root = mkdtempSync(join(homedir(), 'git-cwd-policy-'))
    startup = join(root, 'startup')
    sibling = join(root, 'sibling')
    outside = join(root, 'outside')
    outsideHome = mkdtempSync(join(tmpdir(), 'git-default-cwd-'))
    protectedCwd = join(homedir(), '.ssh', 'git-cwd-policy')
    worktree = configPath('worktrees', 'git-cwd-policy-session')
    otherWorktree = configPath('worktrees', 'git-cwd-policy-other')
    configRepo = configPath('git-cwd-policy-repo')
    for (const cwd of [startup, sibling, outside, outsideHome, protectedCwd, worktree, otherWorktree, configRepo]) {
      mkdirSync(join(cwd, 'sub'), { recursive: true })
      git(cwd, 'init', '-b', 'main')
      disableRepoAutoGc(cwd)
      git(cwd, 'config', 'user.name', 'Test')
      git(cwd, 'config', 'user.email', 'test@example.com')
      writeFileSync(join(cwd, 'file.txt'), 'original\n')
      writeFileSync(join(cwd, 'sub', 'inside.txt'), 'original\n')
      git(cwd, 'add', '--', 'file.txt', 'sub/inside.txt')
      git(cwd, 'commit', '-m', 'Initial fixture')
      writeFileSync(join(cwd, 'file.txt'), 'modified\n')
      writeFileSync(join(cwd, 'sub', 'inside.txt'), 'modified\n')
    }
    subdir = join(sibling, 'sub')
    symlinkSync(join(startup, 'file.txt'), join(subdir, 'escape.txt'))
    symlinkSync(join(otherWorktree, 'file.txt'), join(worktree, 'escape.txt'))
    symlinkSync(otherWorktree, join(worktree, 'escape-dir'))
    symlinkSync(configRepo, configPath('worktrees', 'git-cwd-policy-escape'))
  })

  after(() => {
    if (root) rmDirRobust(root)
    if (outsideHome) rmDirRobust(outsideHome)
    if (protectedCwd) rmDirRobust(protectedCwd)
    for (const cwd of [worktree, otherWorktree, configRepo]) if (cwd) rmDirRobust(cwd)
    unlinkSync(configPath('worktrees', 'git-cwd-policy-escape'))
  })

  beforeEach(() => {
    for (const cwd of [startup, sibling, outside, outsideHome, protectedCwd, worktree, otherWorktree, configRepo]) git(cwd, 'reset', '--mixed', 'HEAD')
    replies.length = 0
    // Exercise the production factory wiring without starting a listener.
    server = new WsServer({
      sessionManager: { defaultCwd: startup },
      config: { workspaceRoots: [startup, sibling] },
    })
    server._send = (_ws, reply) => replies.push(reply)
  })

  afterEach(async () => { await server?.close() })

  for (const policy of ['home fallback', 'configured roots']) {
    it(`status works in a sibling project allowed by ${policy}`, async () => {
      if (policy === 'home fallback') server.config = null
      assert.equal(validateCwdAllowed(sibling, server.config), null)
      await server._fileOps.gitStatus(ws, sibling)
      assert.equal(last().type, 'git_status_result')
      assert.equal(last().error, null)
      assert.ok(last().unstaged.some((entry) => entry.path === 'file.txt'))
    })

    it(`stage works in a sibling project allowed by ${policy}`, async () => {
      if (policy === 'home fallback') server.config = null
      assert.equal(validateCwdAllowed(sibling, server.config), null)
      await server._fileOps.gitStage(ws, ['file.txt'], sibling)
      assert.equal(last().type, 'git_stage_result')
      assert.equal(last().error, null)
      assert.equal(git(sibling, 'diff', '--cached', '--name-only').trim(), 'file.txt')
      assert.equal(git(startup, 'diff', '--cached', '--name-only'), '')
    })
  }

  it('file reads and get_diff use the same sibling session cwd', async () => {
    await server._fileOps.readFile(ws, 'file.txt', sibling)
    assert.equal(last().error, null)
    assert.equal(last().content, 'modified\n')
    await server._fileOps.getDiff(ws, undefined, sibling)
    assert.equal(last().error, null)
    assert.ok(last().files.some((entry) => entry.path === 'file.txt'))
  })

  for (const op of ['gitStatus', 'gitStage']) {
    it(`${op} refuses a session outside every configured root`, async () => {
      assert.ok(validateCwdAllowed(outside, server.config), 'creation must refuse the fixture')
      const beforeIndex = index(outside)
      if (op === 'gitStage') await server._fileOps[op](ws, ['file.txt'], outside)
      else await server._fileOps[op](ws, outside)
      assert.ok(last().error?.includes('Access denied'), last().error)
      assert.equal(index(outside), beforeIndex)
    })

    for (const location of ['default cwd', 'default cwd subdirectory']) {
      it(`${op} allows the ${location} when workspaceRoots excludes it`, async () => {
        server.config = { workspaceRoots: [sibling] }
        const cwd = location === 'default cwd' ? startup : join(startup, 'sub')
        const file = location === 'default cwd' ? 'file.txt' : 'inside.txt'
        assert.ok(validateCwdAllowed(cwd, server.config), 'creation must refuse the fixture')
        if (op === 'gitStage') await server._fileOps[op](ws, [file], cwd)
        else await server._fileOps[op](ws, cwd)
        assert.equal(last().error, null)
        if (op === 'gitStage') {
          assert.equal(git(cwd, 'diff', '--cached', '--name-only', '--relative').trim(), file)
        } else {
          assert.ok(last().unstaged.some((entry) => entry.path === file))
        }
      })
    }

    it(`${op} allows a default cwd outside HOME`, async () => {
      await server.close()
      server = new WsServer({ sessionManager: { defaultCwd: outsideHome }, config: null })
      server._send = (_ws, reply) => replies.push(reply)
      assert.equal(validateCwdAllowed(outsideHome, server.config), 'Directory must be within your home directory')
      if (op === 'gitStage') await server._fileOps[op](ws, ['file.txt'], outsideHome)
      else await server._fileOps[op](ws, outsideHome)
      assert.equal(last().error, null)
      if (op === 'gitStage') assert.equal(git(outsideHome, 'diff', '--cached', '--name-only').trim(), 'file.txt')
      else assert.ok(last().unstaged.some((entry) => entry.path === 'file.txt'))
    })

    it(`${op} retains the legacy string root without an extra protected-directory denial`, async () => {
      assert.ok(validateCwdAllowed(protectedCwd, server.config))
      const ops = createFileOps((_ws, reply) => replies.push(reply), protectedCwd)
      if (op === 'gitStage') await ops[op](ws, ['file.txt'], protectedCwd)
      else await ops[op](ws, protectedCwd)
      assert.equal(last().error, null)
      if (op === 'gitStage') assert.equal(git(protectedCwd, 'diff', '--cached', '--name-only').trim(), 'file.txt')
      else assert.ok(last().unstaged.some((entry) => entry.path === 'file.txt'))
    })
  }

  it('uses the current workspace policy when settings are replaced', async () => {
    server.config = { workspaceRoots: [startup] }
    await server._fileOps.gitStatus(ws, sibling)
    assert.ok(last().error)
    server.config = { workspaceRoots: [sibling] }
    await server._fileOps.gitStatus(ws, sibling)
    assert.equal(last().error, null)
    server.config = { workspaceRoots: [startup] }
    await server._fileOps.gitStatus(ws, sibling)
    assert.ok(last().error?.includes('Access denied'), last().error)
  })

  for (const rule of ['creation policy', 'default root']) {
    for (const op of ['gitStatus', 'gitStage']) {
      it(`${op} re-checks a cached execution cwd against the ${rule}`, async () => {
        const alias = join(root, 'alias')
        symlinkSync(outside, alias)
        try {
          // File reads and Git share the cwd resolver cache. Seed it before the
          // alias changes, then authorize only the new target of that alias.
          await server._fileOps.readFile(ws, 'file.txt', alias)
          assert.equal(last().error, null)
          unlinkSync(alias)
          symlinkSync(rule === 'creation policy' ? sibling : startup, alias)
          server.config = { workspaceRoots: [sibling] }
          if (rule === 'creation policy') assert.equal(validateCwdAllowed(alias, server.config), null)
          else assert.ok(validateCwdAllowed(alias, server.config), 'only the default-root rule allows the alias')
          assert.ok(validateCwdAllowed(outside, server.config))
          const beforeIndex = index(outside)
          if (op === 'gitStage') await server._fileOps[op](ws, ['file.txt'], alias)
          else await server._fileOps[op](ws, alias)
          assert.ok(last().error?.includes('Access denied'), last().error)
          assert.equal(index(outside), beforeIndex)
        } finally {
          unlinkSync(alias)
        }
      })
    }
  }

  const invokeWorktree = (op, cwd, worktreeRoot = worktree) => op === 'gitStage'
    ? server._fileOps.gitStage(ws, ['file.txt'], cwd, undefined, { worktreeRoot })
    : server._fileOps.gitStatus(ws, cwd, { worktreeRoot })

  function invokeHandler(op, entry, msg = {}) {
    let pending
    const ctx = {
      sessions: { sessionManager: { getSession: () => entry } },
      services: { fileOps: { [op]: (...args) => { pending = server._fileOps[op](...args) } } },
    }
    fileHandlers[op === 'gitStage' ? 'git_stage' : 'git_status'](ws, { activeSessionId: 'session' }, { files: ['file.txt'], ...msg }, ctx)
    return pending
  }

  for (const op of ['gitStatus', 'gitStage']) {
    it(`${op} uses the session entry worktree through the file handler`, async () => {
      await invokeHandler(op, { cwd: worktree, worktreePath: worktree }, { worktreeRoot: configRepo })
      assert.equal(last().error, null)
      if (op === 'gitStage') assert.equal(git(worktree, 'diff', '--cached', '--name-only').trim(), 'file.txt')
      else assert.ok(last().unstaged.some((entry) => entry.path === 'file.txt'))
    })

    it(`${op} ignores client worktree paths for a non-worktree session`, async () => {
      const beforeIndex = index(worktree)
      await invokeHandler(op, { cwd: worktree, worktreePath: null }, {
        cwd: worktree, worktreePath: worktree, worktreeRoot: worktree,
      })
      assert.ok(last().error?.includes('Access denied'), last().error)
      assert.equal(index(worktree), beforeIndex)
    })

    it(`${op} allows the recorded worktree when the default cwd excludes the config dir`, async () => {
      assert.ok(validateCwdAllowed(worktree, server.config), 'creation must still deny the config directory')
      await invokeWorktree(op, worktree)
      assert.equal(last().error, null)
      if (op === 'gitStage') {
        assert.equal(git(worktree, 'diff', '--cached', '--name-only').trim(), 'file.txt')
        assert.equal(git(startup, 'diff', '--cached', '--name-only'), '')
      } else {
        assert.ok(last().unstaged.some((entry) => entry.path === 'file.txt'))
      }
    })

    it(`${op} confines worktree authorization to the recorded root`, async () => {
      await invokeWorktree(op, worktree)
      assert.equal(last().error, null, 'positive control: the owned worktree is allowed')
      for (const cwd of [otherWorktree, configRepo, join(worktree, 'escape-dir')]) {
        const beforeIndex = index(cwd)
        await invokeWorktree(op, cwd)
        assert.equal(last().error, 'Access denied: git operations are restricted to the workspace directory')
        assert.equal(index(cwd), beforeIndex)
      }
    })

    it(`${op} refuses a recorded worktree root outside the expected worktrees directory`, async () => {
      await invokeWorktree(op, worktree)
      assert.equal(last().error, null, 'positive control: the owned worktree is allowed')
      for (const invalidRoot of [configRepo, configPath('worktrees', 'git-cwd-policy-escape'), configPath('worktrees')]) {
        const cwd = invalidRoot === configPath('worktrees') ? worktree : configRepo
        const beforeIndex = index(cwd)
        await invokeWorktree(op, cwd, invalidRoot)
        assert.ok(last().error?.includes('Access denied'), last().error)
        assert.equal(last().error.includes(cwd), false, 'errors must not expose absolute paths')
        assert.equal(index(cwd), beforeIndex)
      }
    })

    it(`${op} re-checks the cached execution cwd against the recorded worktree`, async () => {
      const alias = join(worktree, 'cached-alias')
      symlinkSync(otherWorktree, alias)
      try {
        await server._fileOps.readFile(ws, 'file.txt', alias)
        assert.equal(last().error, null)
        unlinkSync(alias)
        symlinkSync(join(worktree, 'sub'), alias)
        await invokeWorktree(op, worktree)
        assert.equal(last().error, null, 'positive control: worktree authorization is active')
        const beforeIndex = index(otherWorktree)
        await invokeWorktree(op, alias)
        assert.ok(last().error?.includes('Access denied'), last().error)
        assert.equal(index(otherWorktree), beforeIndex)
      } finally {
        unlinkSync(alias)
      }
    })
  }

  for (const op of ['gitStage', 'gitUnstage']) {
    for (const file of ['../git-cwd-policy-other/file.txt', 'escape.txt']) {
      it(`${op} keeps per-file confinement in an authorized worktree for ${file}`, async () => {
        await invokeWorktree('gitStage', worktree)
        assert.equal(last().error, null, 'positive control: ordinary worktree files can be staged')
        if (op === 'gitUnstage') {
          git(worktree, 'add', '--', 'escape.txt')
          await server._fileOps.gitUnstage(ws, ['file.txt'], worktree, undefined, { worktreeRoot: worktree })
          assert.equal(last().error, null)
        }
        const beforeIndex = index(worktree)
        const beforeOtherIndex = index(otherWorktree)
        await server._fileOps[op](ws, [file], worktree, undefined, { worktreeRoot: worktree })
        assert.ok(last().error?.includes('Access denied'), last().error)
        assert.equal(index(worktree), beforeIndex)
        assert.equal(index(otherWorktree), beforeOtherIndex)
      })
    }
  }

  const deniedCalls = [
    ['gitStatus', (ops, cwd) => ops.gitStatus(ws, cwd)],
    ['gitBranches', (ops, cwd) => ops.gitBranches(ws, cwd)],
    ['gitStage', (ops, cwd) => ops.gitStage(ws, ['file.txt'], cwd)],
    ['gitUnstage', (ops, cwd) => ops.gitUnstage(ws, ['file.txt'], cwd)],
    ['gitCommit', (ops, cwd) => ops.gitCommit(ws, 'Test', cwd)],
    ['gitCreatePR', (ops, cwd) => ops.gitCreatePR(ws, { title: 'Test' }, cwd)],
  ]
  for (const [op, invoke] of deniedCalls) {
    it(`${op} applies creation's protected-directory policy before execution`, async () => {
      const protectedCwd = join(root, '.ssh')
      mkdirSync(protectedCwd, { recursive: true })
      const policy = { homeOverride: root, workspaceRoots: [root] }
      assert.ok(validateCwdAllowed(protectedCwd, policy))
      let resolutions = 0
      const ops = createGitOps(
        (_ws, reply) => replies.push(reply),
        async () => {
          resolutions++
          throw new Error('Must refuse before cwd resolution')
        },
        async () => { throw new Error('Must refuse before file validation') },
        { getConfig: () => policy, defaultRoot: startup },
        async () => { throw new Error('Must refuse before command execution') },
      )
      await invoke(ops, protectedCwd)
      assert.ok(last().error?.includes('Access denied'), last().error)
      assert.equal(resolutions, 0)
    })
  }

  for (const op of ['gitStage', 'gitUnstage']) {
    for (const file of ['../file.txt', 'escape.txt']) {
      it(`${op} still refuses ${file} in an allowed sibling session`, async () => {
        assert.equal(validateCwdAllowed(subdir, server.config), null)
        // Positive control: the session is authorized, and ordinary paths work.
        await server._fileOps.gitStage(ws, ['inside.txt'], subdir)
        assert.equal(last().error, null)
        if (op === 'gitUnstage') {
          // Both outside selections really are staged, so a refusal must leave
          // their index entries intact rather than merely report an error.
          git(sibling, 'add', '--', 'file.txt', 'sub/escape.txt')
          await server._fileOps.gitUnstage(ws, ['inside.txt'], subdir)
          assert.equal(last().error, null)
        }
        const beforeIndex = index(sibling)
        await server._fileOps[op](ws, [file], subdir)
        assert.ok(last().error?.includes('Access denied'), last().error)
        assert.equal(index(sibling), beforeIndex, 'refused paths must leave the index unchanged')
      })
    }
  }
})
