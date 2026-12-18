import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { createFileOps } from '../src/ws-file-ops/index.js'
import { createGitOps } from '../src/ws-file-ops/git.js'
import { resolveSessionCwd, validatePathWithinCwd } from '../src/ws-file-ops/common.js'
import { GIT } from '../src/git.js'
import { disableRepoAutoGc, rmDirRobustAsync } from './test-helpers.js'

/**
 * #9156 — `git_status_result` marks a row whose REAL path leaves the session
 * folder (a symlink inside it pointing out). The flag comes from the same check
 * git_stage / git_unstage run, so a flagged row is exactly one staging refuses.
 *
 * Creating a symlink can be refused (Windows without the privilege). Such a
 * test is SKIPPED, with the reason in the skip text, and never passes.
 */
describe('git status flags rows whose real path leaves the session folder (#9156)', () => {
  let repoDir
  let outsideDir
  let fileOps
  let linkSupported = true
  const responses = []
  const send = (_ws, msg) => responses.push(msg)
  const ws = {}

  const git = (...args) => execFileSync(GIT, args, { cwd: repoDir, encoding: 'utf-8' })

  async function status() {
    responses.length = 0
    await fileOps.gitStatus(ws, repoDir)
    assert.equal(responses.length, 1)
    assert.equal(responses[0].error, null, `status errored: ${responses[0].error}`)
    return responses[0]
  }
  async function stageError(path) {
    responses.length = 0
    await fileOps.gitStage(ws, [path], repoDir)
    return responses[0].error
  }
  async function unstageError(path) {
    responses.length = 0
    await fileOps.gitUnstage(ws, [path], repoDir)
    return responses[0].error
  }

  before(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'chroxy-outside-flag-'))
    outsideDir = await mkdtemp(join(tmpdir(), 'chroxy-outside-target-'))
    fileOps = createFileOps(send, repoDir)
    git('init')
    disableRepoAutoGc(repoDir)
    git('config', 'user.email', 'test@test.com')
    git('config', 'user.name', 'Test')
    await writeFile(join(repoDir, 'tracked.txt'), 'one')
    await writeFile(join(repoDir, 'real.txt'), 'real')
    await writeFile(join(outsideDir, 'secret.txt'), 'outside')
    git('add', '--', 'tracked.txt', 'real.txt')
    git('commit', '-m', 'init')
    try {
      await symlink(outsideDir, join(repoDir, 'probe-link'))
      await rm(join(repoDir, 'probe-link'))
    } catch {
      linkSupported = false
    }
  })

  after(async () => {
    await rmDirRobustAsync(repoDir)
    await rmDirRobustAsync(outsideDir)
  })

  it('a plain changed file and a plain untracked file carry no flag', async () => {
    await writeFile(join(repoDir, 'tracked.txt'), 'two')
    await writeFile(join(repoDir, 'fresh.txt'), 'new')
    const res = await status()
    const entry = res.unstaged.find((e) => e.path === 'tracked.txt')
    assert.ok(entry, 'tracked.txt is listed')
    assert.equal('outsideCwd' in entry, false, 'the field is omitted, not false')
    assert.ok(res.untracked.includes('fresh.txt'))
    assert.equal('untrackedOutsideCwd' in res, false, 'omitted when nothing is outside')
    assert.equal(await stageError('tracked.txt'), null)
    assert.equal(await stageError('fresh.txt'), null)
    git('reset', 'HEAD', '--', 'tracked.txt', 'fresh.txt')
  })

  it('an untracked symlink pointing outside is flagged, and staging it is refused', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink(outsideDir, join(repoDir, 'out-dir-link'))
    const res = await status()
    assert.ok(res.untracked.includes('out-dir-link'), `listed: ${JSON.stringify(res.untracked)}`)
    assert.deepEqual(res.untrackedOutsideCwd, ['out-dir-link'])
    assert.match(String(await stageError('out-dir-link')), /outside project directory/)
  })

  it('an untracked symlink pointing inside is not flagged, and staging it works', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink(join(repoDir, 'real.txt'), join(repoDir, 'in-link'))
    const res = await status()
    assert.ok(res.untracked.includes('in-link'))
    assert.ok(!(res.untrackedOutsideCwd || []).includes('in-link'))
    assert.equal(await stageError('in-link'), null)
    git('reset', 'HEAD', '--', 'in-link')
  })

  it('a changed tracked symlink retargeted outside is flagged unstaged and staged, and both actions refuse it', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink(join(repoDir, 'real.txt'), join(repoDir, 'moving-link'))
    git('add', '--', 'moving-link')
    git('commit', '-m', 'add link')
    await rm(join(repoDir, 'moving-link'))
    await symlink(join(outsideDir, 'secret.txt'), join(repoDir, 'moving-link'))

    const unstagedRes = await status()
    const unstagedEntry = unstagedRes.unstaged.find((e) => e.path === 'moving-link')
    assert.ok(unstagedEntry, `listed: ${JSON.stringify(unstagedRes.unstaged)}`)
    assert.equal(unstagedEntry.outsideCwd, true)
    assert.match(String(await stageError('moving-link')), /outside project directory/)

    // Put it in the index with git itself (the daemon refuses to).
    git('add', '--', 'moving-link')
    const stagedRes = await status()
    const stagedEntry = stagedRes.staged.find((e) => e.path === 'moving-link')
    assert.ok(stagedEntry, `listed: ${JSON.stringify(stagedRes.staged)}`)
    assert.equal(stagedEntry.outsideCwd, true)
    assert.match(String(await unstageError('moving-link')), /outside project directory/)
    git('reset', 'HEAD', '--', 'moving-link')
  })

  it('the flag and the stage check agree for every listed row', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    const res = await status()
    const rows = [
      ...res.staged.map((e) => ({ path: e.path, flagged: e.outsideCwd === true })),
      ...res.unstaged.map((e) => ({ path: e.path, flagged: e.outsideCwd === true })),
      ...res.untracked.map((p) => ({ path: p, flagged: (res.untrackedOutsideCwd || []).includes(p) })),
    ]
    assert.ok(rows.some((r) => r.flagged) && rows.some((r) => !r.flagged), 'fixture has both kinds')
    for (const row of rows) {
      const refused = (await stageError(row.path)) !== null
      assert.equal(row.flagged, refused, `${row.path}: flagged=${row.flagged} but stage refused=${refused}`)
      if (!refused) git('reset', 'HEAD', '--', row.path)
    }
  })
})

describe('a path that cannot be resolved is flagged because staging refuses it (#9156)', () => {
  let repoDir
  const sent = []
  const send = (_ws, msg) => sent.push(msg)

  before(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'chroxy-outside-unresolvable-'))
    execFileSync(GIT, ['init'], { cwd: repoDir })
    disableRepoAutoGc(repoDir)
    await mkdir(join(repoDir, 'd'))
    await writeFile(join(repoDir, 'bad.txt'), 'x')
    await writeFile(join(repoDir, 'good.txt'), 'x')
  })
  after(async () => {
    await rmDirRobustAsync(repoDir)
  })

  it('flags the row the validator throws on, and stage refuses it too', async () => {
    const resolveCwd = (cwd) => resolveSessionCwd(cwd, new Map(), 60_000)
    const validate = async (absPath, sessionCwd) => {
      if (absPath.endsWith('bad.txt')) throw Object.assign(new Error('resolution failed'), { code: 'EIO' })
      const cwdReal = await resolveCwd(sessionCwd)
      return { valid: true, realPath: absPath, cwdReal }
    }
    const ops = createGitOps(send, resolveCwd, validate, repoDir)
    sent.length = 0
    await ops.gitStatus({}, repoDir)
    const res = sent[0]
    assert.equal(res.error, null)
    assert.deepEqual(res.untrackedOutsideCwd, ['bad.txt'])
    sent.length = 0
    await ops.gitStage({}, ['bad.txt'], repoDir)
    assert.ok(sent[0].error, 'stage refuses the unresolvable path')
    sent.length = 0
    await ops.gitStage({}, ['good.txt'], repoDir)
    assert.equal(sent[0].error, null)
  })
})

/**
 * #9156 — rows a person must still be able to stage, and rows stage refuses,
 * each in its own real repository. For every row: flagged exactly when stage
 * (or unstage, for a staged row) refuses it.
 */
describe('git status flag agrees with stage for the awkward rows (#9156)', () => {
  let root
  let repoDir
  let outsideDir
  let fileOps
  let linkSupported = true
  const responses = []
  const send = (_ws, msg) => responses.push(msg)

  const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, encoding: 'utf-8' })

  async function freshRepo(name) {
    const dir = join(root, name)
    await mkdir(dir)
    git(dir, 'init')
    disableRepoAutoGc(dir)
    git(dir, 'config', 'user.email', 'test@test.com')
    git(dir, 'config', 'user.name', 'Test')
    return dir
  }
  async function statusOf(cwd) {
    responses.length = 0
    await fileOps.gitStatus({}, cwd)
    assert.equal(responses[0].error, null, `status errored: ${responses[0].error}`)
    return responses[0]
  }
  const stageRefused = async (cwd, path) => {
    responses.length = 0
    await fileOps.gitStage({}, [path], cwd)
    return responses[0].error !== null
  }
  const unstageRefused = async (cwd, path) => {
    responses.length = 0
    await fileOps.gitUnstage({}, [path], cwd)
    return responses[0].error !== null
  }
  const flagOf = (res, path) => {
    const entries = [...res.staged, ...res.unstaged].filter((e) => e.path === path)
    if (entries.length > 0) return entries.some((e) => e.outsideCwd === true)
    assert.ok(res.untracked.includes(path), `${path} is listed: ${JSON.stringify(res)}`)
    return (res.untrackedOutsideCwd || []).includes(path)
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'chroxy-outside-edge-'))
    outsideDir = join(root, 'outside')
    await mkdir(outsideDir)
    await writeFile(join(outsideDir, 'secret.txt'), 'outside')
    fileOps = createFileOps(send, root)
    repoDir = await freshRepo('repo')
    await writeFile(join(repoDir, 'gone.txt'), 'x')
    git(repoDir, 'add', '--', 'gone.txt')
    git(repoDir, 'commit', '-m', 'init')
    try {
      await symlink(outsideDir, join(root, 'probe-link'))
      await rm(join(root, 'probe-link'))
    } catch {
      linkSupported = false
    }
  })

  after(async () => {
    await rmDirRobustAsync(root)
  })

  it('a tracked file deleted from the working tree is not flagged and can be staged', async () => {
    await rm(join(repoDir, 'gone.txt'))
    const res = await statusOf(repoDir)
    const entry = res.unstaged.find((e) => e.path === 'gone.txt')
    assert.ok(entry && entry.status === 'deleted', `listed: ${JSON.stringify(res.unstaged)}`)
    assert.equal(flagOf(res, 'gone.txt'), false)
    assert.equal(await stageRefused(repoDir, 'gone.txt'), false)
    git(repoDir, 'reset', 'HEAD', '--', 'gone.txt')
  })

  it('a dangling link whose target name is inside the folder is not flagged and can be staged', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink('no-such-file.txt', join(repoDir, 'dangling-in'))
    const res = await statusOf(repoDir)
    assert.equal(flagOf(res, 'dangling-in'), false)
    assert.equal(await stageRefused(repoDir, 'dangling-in'), false)
  })

  it('a dangling link whose target is outside the folder is flagged and stage refuses it', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink(join(outsideDir, 'missing.txt'), join(repoDir, 'dangling-out'))
    const res = await statusOf(repoDir)
    assert.equal(flagOf(res, 'dangling-out'), true)
    assert.equal(await stageRefused(repoDir, 'dangling-out'), true)
  })

  it('a symlink loop: the flag and stage agree (both refuse)', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    await symlink('loop-b', join(repoDir, 'loop-a'))
    await symlink('loop-a', join(repoDir, 'loop-b'))
    const res = await statusOf(repoDir)
    const refused = await stageRefused(repoDir, 'loop-a')
    assert.equal(flagOf(res, 'loop-a'), refused)
    assert.equal(flagOf(res, 'loop-b'), await stageRefused(repoDir, 'loop-b'))
    assert.equal(refused, true, 'stage refuses a link that cannot be resolved')
  })

  it('a staged rename whose OLD path is the refused half is flagged, and unstage refuses it', async (t) => {
    if (!linkSupported) return t.skip('cannot create symlinks here (skipped, NOT a pass)')
    const dir = await freshRepo('rename-repo')
    await mkdir(join(dir, 'moved'))
    await writeFile(join(dir, 'moved', 'file.txt'), 'rename me, with enough text to be matched as a rename')
    git(dir, 'add', '--', 'moved/file.txt')
    git(dir, 'commit', '-m', 'init')
    git(dir, 'mv', 'moved/file.txt', 'top-file.txt')
    await rm(join(dir, 'moved'), { recursive: true })
    await symlink(outsideDir, join(dir, 'moved'))
    const res = await statusOf(dir)
    const entry = res.staged.find((e) => e.status === 'renamed')
    assert.ok(entry, `a rename is listed: ${JSON.stringify(res.staged)}`)
    assert.equal(entry.path, 'top-file.txt')
    assert.equal(entry.oldPath, 'moved/file.txt')
    assert.equal(entry.outsideCwd, true)
    assert.equal(await unstageRefused(dir, entry.oldPath), true, 'the old half is refused')
    assert.equal(await unstageRefused(dir, entry.path), false, 'the new half alone is not')
  })

  it('a session folder below the repository root: a changed file above it is flagged and refused', async () => {
    const dir = await freshRepo('sub-repo')
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'top.txt'), 'a')
    await writeFile(join(dir, 'sub', 'in.txt'), 'a')
    git(dir, 'add', '--', 'top.txt', 'sub/in.txt')
    git(dir, 'commit', '-m', 'init')
    await writeFile(join(dir, 'top.txt'), 'b')
    await writeFile(join(dir, 'sub', 'in.txt'), 'b')
    const res = await statusOf(join(dir, 'sub'))
    const sub = join(dir, 'sub')
    assert.equal(flagOf(res, '../top.txt'), true)
    assert.equal(await stageRefused(sub, '../top.txt'), true)
    assert.equal(flagOf(res, 'in.txt'), false)
    assert.equal(await stageRefused(sub, 'in.txt'), false)
  })
})

describe('the outside check runs once per distinct path, at most 16 at a time (#9156)', () => {
  let repoDir
  const sent = []
  const send = (_ws, msg) => sent.push(msg)
  const cwdCache = new Map()
  const resolveCwd = (cwd) => resolveSessionCwd(cwd, cwdCache, 60_000)

  before(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'chroxy-outside-bounds-'))
    execFileSync(GIT, ['init'], { cwd: repoDir })
    disableRepoAutoGc(repoDir)
    execFileSync(GIT, ['config', 'user.email', 'test@test.com'], { cwd: repoDir })
    execFileSync(GIT, ['config', 'user.name', 'Test'], { cwd: repoDir })
    await writeFile(join(repoDir, 'both.txt'), 'a')
    execFileSync(GIT, ['add', '--', 'both.txt'], { cwd: repoDir })
    execFileSync(GIT, ['commit', '-m', 'init'], { cwd: repoDir })
    // both.txt appears twice: once staged, once unstaged.
    await writeFile(join(repoDir, 'both.txt'), 'b')
    execFileSync(GIT, ['add', '--', 'both.txt'], { cwd: repoDir })
    await writeFile(join(repoDir, 'both.txt'), 'c')
    for (let i = 0; i < 40; i++) await writeFile(join(repoDir, `new-${i}.txt`), 'x')
  })
  after(async () => {
    await rmDirRobustAsync(repoDir)
  })

  async function statusWith(validate) {
    const ops = createGitOps(send, resolveCwd, validate, repoDir)
    sent.length = 0
    await ops.gitStatus({}, repoDir)
    assert.equal(sent[0].error, null, `status errored: ${sent[0].error}`)
    return sent[0]
  }

  it('checks a path that is in two groups once', async () => {
    const calls = []
    const res = await statusWith(async (absPath, sessionCwd) => {
      calls.push(absPath)
      return validatePathWithinCwd(absPath, sessionCwd, cwdCache, 60_000)
    })
    assert.ok(res.staged.some((e) => e.path === 'both.txt') && res.unstaged.some((e) => e.path === 'both.txt'))
    const both = calls.filter((p) => p.endsWith('both.txt'))
    assert.equal(both.length, 1, `both.txt checked ${both.length} times`)
    assert.equal(new Set(calls).size, calls.length, 'no path is checked twice')
    assert.equal(calls.length, 41)
  })

  it('never has more than 16 checks in flight, and does use all 16', async () => {
    let inFlight = 0
    let peak = 0
    await statusWith(async (absPath, sessionCwd) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      try {
        await new Promise((r) => setTimeout(r, 5))
        return await validatePathWithinCwd(absPath, sessionCwd, cwdCache, 60_000)
      } finally {
        inFlight--
      }
    })
    assert.equal(peak, 16, `peak concurrency was ${peak}`)
  })
})
