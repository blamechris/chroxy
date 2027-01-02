import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { principalMaySee, principalPolicyOptsFromCtx, frameForPrincipal } from '../src/principal-policy.js'
import { principalHandlers } from '../src/handlers/principal-handlers.js'
import { PrincipalJournal } from '../src/principal-journal.js'
import { WsServer } from '../src/ws-server.js'
import { PrincipalKillSwitch } from '../src/principal-kill-switch.js'
import { principalClient } from './principal-test-helpers.js'
import { createMockSessionManager } from './test-helpers.js'
import { insertPrincipal, tempPrincipalDir, testPrincipalStore } from './helpers/principal-store-fixture.js'

const cleanups = []
afterEach(() => { while (cleanups.length) cleanups.pop()(); mock.timers.reset(); mock.restoreAll(); syncBuiltinESMExports() })

function git(...args) { return execFileSync('git', args, { stdio: 'pipe', encoding: 'utf8', timeout: 10_000 }) }

function fixture(layout) {
  // The native form spells out a shortened Windows temp folder, as the server does.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'principal-folder-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const project = join(dir, 'projects', 'one')
  const outside = join(dir, 'elsewhere')
  const worktree = join(outside, 'sess-1')
  mkdirSync(project, { recursive: true })
  git('init', '--initial-branch=main', ...(layout === 'separate' ? ['--separate-git-dir', join(dir, 'common')] : []), project)
  if (layout === 'symlink') {
    renameSync(join(project, '.git'), join(dir, 'common'))
    symlinkSync(join(dir, 'common'), join(project, '.git'), 'dir')
  }
  git('-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@chroxy.test', 'commit', '--allow-empty', '-m', 'init')
  git('-C', project, 'worktree', 'add', '--detach', worktree)
  const entry = { cwd: worktree, worktreePath: worktree, worktreeOrigin: project, worktreeRepoDir: project }
  const manager = { _worktreeBase: outside, getSession: (id) => id === 'sess-1' ? entry : null }
  const ctx = { sessions: { sessionManager: manager } }
  const client = principalClient({ principal: { tier: 'observe', constraints: { cwdRoots: [project] } } })
  const opts = () => principalPolicyOptsFromCtx(ctx)
  const sees = () => principalMaySee(client, 'sess-1', 'observe', opts()).ok
  return { dir, project, outside, worktree, entry, ctx, client, opts, sees }
}

describe('principal folder scope uses recorded worktree origins', () => {
  for (const layout of ['separate', 'symlink']) {
    it(`checks an origin with a ${layout} Git directory against its real common directory`, () => {
      const f = fixture(layout)
      assert.equal(f.sees(), true)
      const common = join(f.dir, 'common')
      if (layout === 'separate') {
        const commondir = join(common, 'commondir')
        const backlink = join(common, 'gitdir')
        writeFileSync(backlink, `${join(f.project, '.git')}\n`)
        writeFileSync(commondir, `${common}\n`)
        assert.equal(f.sees(), true, 'a valid linked origin reaches the commondir read')
        writeFileSync(commondir, 'invalid\nextra\n')
        assert.equal(f.sees(), false, 'malformed commondir is not absence')
        writeFileSync(commondir, `${common}\n`)
        const open = fs.openSync
        mock.method(fs, 'openSync', (path, ...args) => {
          if (path === commondir) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
          return open(path, ...args)
        })
        syncBuiltinESMExports()
        assert.equal(f.sees(), false, 'unreadable commondir is not absence')
        mock.restoreAll()
        syncBuiltinESMExports()
        rmSync(commondir)
        rmSync(backlink)
        assert.equal(f.sees(), true)
      }
      const other = join(f.dir, 'other')
      git('init', other)
      rmSync(join(f.project, '.git'))
      if (layout === 'separate') writeFileSync(join(f.project, '.git'), `gitdir: ${join(other, '.git')}\n`)
      else symlinkSync(join(other, '.git'), join(f.project, '.git'), 'dir')
      assert.equal(f.sees(), false, 'a different common directory does not match')
    })
  }

  it('includes an isolated session by its project root, including outgoing frames', () => {
    const f = fixture()
    assert.equal(f.sees(), true)
    assert.ok(frameForPrincipal(f.client, { type: 'principal_live_fence', sessionId: 'sess-1', journalId: 'j', headSeq: 0 }, f.opts()))
    f.client.principal.constraints.cwdRoots = [f.worktree]
    assert.equal(f.sees(), true, 'the actual working folder still matches')
  })

  it('a manual worktree and a missing recorded origin do not match the project', () => {
    const f = fixture()
    delete f.entry.worktreePath
    assert.equal(f.sees(), false)
    f.entry.worktreePath = f.worktree
    delete f.entry.worktreeOrigin
    assert.equal(f.sees(), false)
  })

  it('rechecks a moved or deleted project even after a successful match', () => {
    const f = fixture()
    assert.equal(f.sees(), true)
    renameSync(f.project, join(f.outside, 'moved'))
    assert.equal(f.sees(), false)
    mkdirSync(f.project)
    assert.equal(f.sees(), false, 'empty replacement is not the recorded repository')
    rmSync(f.project, { recursive: true })
    assert.equal(f.sees(), false)
  })

  it('resolves links and dot segments for both roots and recorded origins', () => {
    const f = fixture()
    const link = join(f.project, 'link')
    symlinkSync(f.outside, link)
    f.entry.worktreeOrigin = link
    assert.equal(f.sees(), false)
    f.entry.worktreeOrigin = `${link}/../elsewhere`
    assert.equal(f.sees(), false)
    mkdirSync(join(f.project, 'child'))
    mkdirSync(join(f.dir, 'child'))
    f.entry.worktreeOrigin = `${link}/../child`
    assert.equal(f.sees(), false, 'dot segments follow the link before comparing the origin')
    f.entry.worktreeOrigin = join(f.project, 'child')
    f.client.principal.constraints.cwdRoots = [`${link}/../child`]
    // Windows removes '..' from a path before following links, so this root is the project's own child there.
    assert.equal(f.sees(), process.platform === 'win32', 'dot segments follow the system rules before comparing the root')
    f.entry.worktreeOrigin = f.project
    f.client.principal.constraints.cwdRoots = [`${link}/..`]
    assert.equal(f.sees(), false, 'stored roots must already be native real paths')
    f.client.principal.constraints.cwdRoots = [f.project]
    f.entry.worktreeOrigin = join(f.dir, 'projects', 'one-more')
    mkdirSync(f.entry.worktreeOrigin)
    assert.equal(f.sees(), false, 'a sibling prefix is outside the root')
  })

  it('rechecks a recorded origin link after it is retargeted', () => {
    const f = fixture()
    const origin = join(f.dir, 'origin')
    symlinkSync(f.project, origin)
    f.entry.worktreeOrigin = realpathSync(origin)
    assert.equal(f.sees(), true)
    rmSync(origin)
    symlinkSync(f.outside, origin)
    assert.equal(f.sees(), true, 'saved resolved origin is unchanged by retargeting')
    f.entry.worktreeOrigin = origin
    assert.equal(f.sees(), false, 'old unresolved saved origins do not match')
    rmSync(origin)
    symlinkSync(f.project, origin)
    assert.equal(f.sees(), false, 'an unresolved saved origin also fails after repointing inward')
  })


  it('matches again when the original project is moved back, but refuses replacement repositories', () => {
    const f = fixture()
    const moved = join(f.outside, 'moved')
    renameSync(f.project, moved)
    mkdirSync(f.project)
    assert.equal(f.sees(), false)
    git('init', f.project)
    assert.equal(f.sees(), false, 'a new repository at the old path differs')
    rmSync(f.project, { recursive: true })
    const other = join(f.dir, 'other')
    git('init', other)
    renameSync(other, f.project)
    assert.equal(f.sees(), false, 'another repository differs too')
    rmSync(f.project, { recursive: true })
    renameSync(moved, f.project)
    assert.equal(f.sees(), true)
  })

  it('checks subfolder origins and origins that are themselves linked worktrees', () => {
    const f = fixture()
    const child = join(f.project, 'child')
    mkdirSync(child)
    f.entry.worktreeOrigin = child
    assert.equal(f.sees(), true)
    const linked = join(f.dir, 'linked')
    git('-C', f.project, 'worktree', 'add', '--detach', linked)
    f.entry.worktreeOrigin = linked
    f.client.principal.constraints.cwdRoots = [linked]
    assert.equal(f.sees(), true)
    const dotgit = join(linked, '.git')
    const saved = readFileSync(dotgit, 'utf8')
    rmSync(dotgit)
    writeFileSync(dotgit, 'gitdir: missing\n')
    assert.equal(f.sees(), false, 'the origin link must also be valid')
    writeFileSync(dotgit, saved)
    assert.equal(f.sees(), true)
    const originGitdir = saved.trim().slice('gitdir: '.length)
    const sessionGitdir = readFileSync(join(f.worktree, '.git'), 'utf8').trim().slice('gitdir: '.length)
    const commonFiles = [join(originGitdir, 'commondir'), join(sessionGitdir, 'commondir')]
    const originals = commonFiles.map((path) => readFileSync(path, 'utf8'))
    const regular = join(f.dir, 'not-a-directory')
    writeFileSync(regular, '')
    for (const path of commonFiles) writeFileSync(path, `${regular}\n`)
    assert.equal(f.sees(), false, 'a shared common path must be a directory')
    commonFiles.forEach((path, i) => writeFileSync(path, originals[i]))
    assert.equal(f.sees(), true)
  })

  it('refuses missing, oversized, nonregular, linked and mismatched Git metadata', () => {
    const f = fixture()
    const dotgit = join(f.worktree, '.git')
    const gitdir = readFileSync(dotgit, 'utf8').trim().slice('gitdir: '.length)
    for (const file of [dotgit, join(gitdir, 'gitdir'), join(gitdir, 'commondir')]) {
      const saved = readFileSync(file, 'utf8')
      for (const text of ['', 'missing\n', 'x'.repeat(4097), saved + 'extra\n']) {
        rmSync(file) // Git hides this file on Windows, and a hidden file can't be overwritten in place.
        writeFileSync(file, text)
        assert.equal(f.sees(), false, file)
      }
      rmSync(file)
      assert.equal(f.sees(), false)
      mkdirSync(file)
      assert.equal(f.sees(), false)
      rmSync(file, { recursive: true })
      const backup = join(f.dir, 'metadata')
      writeFileSync(backup, saved)
      symlinkSync(backup, file)
      assert.equal(f.sees(), false)
      rmSync(file)
      writeFileSync(file, saved)
      assert.equal(f.sees(), true)
    }
    const originalOpen = fs.openSync
    mock.method(fs, 'openSync', (path, ...args) => {
      if (path === dotgit) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
      return originalOpen(path, ...args)
    })
    syncBuiltinESMExports()
    assert.equal(f.sees(), false)
  })

  it('requires the session binding and refuses removed or manually substituted worktrees', () => {
    const f = fixture()
    for (const fields of [
      { worktreeOrigin: '.' }, { worktreeOrigin: `${f.project}/.` },
      { worktreeOrigin: f.outside }, { worktreePath: '.' },
      { worktreePath: join(f.outside, 'other') }, { cwd: f.outside },
    ]) {
      const saved = { ...f.entry }
      Object.assign(f.entry, fields)
      assert.equal(f.sees(), false, JSON.stringify(fields))
      Object.assign(f.entry, saved)
    }
    // A manual worktree at the expected path supplies no Chroxy origin binding.
    delete f.entry.worktreeOrigin
    assert.equal(f.sees(), false)
    f.entry.worktreeOrigin = f.project
    git('-C', f.project, 'worktree', 'remove', f.worktree)
    assert.equal(f.sees(), false)
    const other = join(f.dir, 'manual-repo')
    git('init', other)
    git('-C', other, '-c', 'user.name=Test', '-c', 'user.email=test@chroxy.test', 'commit', '--allow-empty', '-m', 'init')
    git('-C', other, 'worktree', 'add', '--detach', f.worktree)
    assert.equal(f.sees(), false, 'a manual worktree at the expected path belongs to another repository')
    git('-C', other, 'worktree', 'remove', f.worktree)
    git('-C', f.project, 'worktree', 'add', '--detach', f.worktree)
    assert.equal(f.sees(), true, 'a complete live binding is checked, not path text alone')
  })

  it('resolves 64 distinct roots and one session link once for 256 readers per recorded event', async (t) => {
    const f = fixture()
    const roots = Array.from({ length: 63 }, (_, n) => join(f.dir, `root-${n}`))
    for (const root of roots) mkdirSync(root)
    roots.push(f.project)
    const d = tempPrincipalDir()
    cleanups.push(d.cleanup)
    const store = testPrincipalStore(d.path)
    const { manager } = createMockSessionManager([{ id: 'sess-1', cwd: f.worktree, name: 'One' }])
    manager._worktreeBase = f.outside
    Object.assign(manager.getSession('sess-1'), f.entry)
    const journal = new PrincipalJournal({ dir: join(d.dir, 'journal') })
    const server = new WsServer({ noEncrypt: true, sessionManager: manager, principalStore: store, principalJournal: journal })
    cleanups.push(() => server.close())
    while (journal._coverageWork !== null) await new Promise((resolve) => setImmediate(resolve))
    const readers = Array.from({ length: 256 }, (_, n) => ({
      principal: { principalId: `reader-${n}`, tier: 'observe', constraints: { cwdRoots: roots } },
      key: n.toString(16).padStart(64, '0'), since: 0,
    }))
    mock.method(store, 'historyReaders', () => readers)
    const original = fs.realpathSync.native
    const calls = []
    mock.method(fs.realpathSync, 'native', (path) => { calls.push(path); return original(path) })
    const open = fs.openSync
    let smallReads = 0
    mock.method(fs, 'openSync', (path, ...args) => {
      if ([join(f.worktree, '.git'), join(f.project, '.git', 'worktrees', 'sess-1', 'gitdir'), join(f.project, '.git', 'worktrees', 'sess-1', 'commondir')].includes(path)) smallReads++
      return open(path, ...args)
    })
    syncBuiltinESMExports()
    for (let n = 0; n < 2; n++) {
      calls.length = 0
      smallReads = 0
      journal.record({ type: 'message', messageType: 'response', sessionId: 'sess-1', content: `event-${n}` })
      assert.equal(store.historyReaders.mock.callCount(), n + 1)
      assert.ok(calls.length >= 64 && calls.length <= 72, `filesystem resolutions: ${calls.length}`)
      assert.equal(new Set(calls).size, calls.length, 'each path resolves once in the pass')
      assert.equal(smallReads, 3, 'one link check, shared by all readers')
      t.diagnostic(`event ${n + 1}: ${calls.length} realpaths, ${smallReads} metadata reads, 256 readers`)
      assert.equal(Object.keys(journal._sessions.get('sess-1').readers).length, 256)
      assert.equal(journal._sessions.get('sess-1').events.length, n + 1, 'the event is retained')
    }
  })

  it('documents the checked link, resolved legacy origins and per-pass lifetime', () => {
    const docs = readFileSync(new URL('../../../docs/security/agent-principals.md', import.meta.url), 'utf8')
    for (const text of ['old saved origins containing', 'whose `commondir` resolves', 'Nothing survives the pass']) {
      assert.ok(docs.includes(text), text)
    }
  })

  it('snapshot selection and journal coverage share the folder policy', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
    const f = fixture()
    const d = tempPrincipalDir()
    cleanups.push(d.cleanup)
    const killSwitch = new PrincipalKillSwitch({ path: join(d.dir, 'disabled.json'), now: () => Date.now() })
    const store = testPrincipalStore(d.path, { now: () => Date.now(), brakes: { killSwitch, auditAvailable: () => true } })
    const { entry: principal } = insertPrincipal(store, { scope: 'observe', constraints: { cwdRoots: [f.project] } })
    const { manager } = createMockSessionManager([{ id: 'sess-1', cwd: f.worktree, name: 'One' }])
    manager._worktreeBase = f.outside
    Object.assign(manager.getSession('sess-1'), f.entry)
    const journal = new PrincipalJournal({ dir: join(d.dir, 'journal'), now: () => Date.now() })
    const server = new WsServer({ noEncrypt: true, sessionManager: manager, principalStore: store, principalJournal: journal })
    cleanups.push(() => server.close())
    const sent = []
    const ctx = {
      sessions: { sessionManager: manager }, permissions: {},
      services: { principalAuditor: { readBatch: () => true } },
      transport: { send: (_ws, frame) => sent.push(frame) },
    }
    principalHandlers.principal_sessions_snapshot({}, f.client, { type: 'principal_sessions_snapshot', requestId: 'roster' }, ctx)
    assert.deepEqual(sent[0].sessions.map((s) => s.sessionId), ['sess-1'])
    mock.timers.tick(1)
    journal.record({ type: 'message', messageType: 'response', sessionId: 'sess-1', content: 'observed' })
    assert.equal(journal.readFrom('sess-1', 0, 50, undefined, principal.principalId).events.length, 1)
    rmSync(f.project, { recursive: true })
    journal.record({ type: 'message', messageType: 'response', sessionId: 'sess-1', content: 'later' })
    assert.equal(journal.readFrom('sess-1', 0, 50, undefined, principal.principalId).events.length, 0)
    while (journal._coverageWork !== null) await new Promise((resolve) => setImmediate(resolve))
  })
})


it('a granted root counts only while it resolves to the stored native path', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'principal-root-identity-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'granted'), other = join(dir, 'other'), saved = join(dir, 'saved')
  mkdirSync(root); mkdirSync(other)
  const client = principalClient({ principal: { tier: 'observe', constraints: { cwdRoots: [root] } } })
  const sees = () => principalMaySee(client, 's', 'observe', { sessionCwd: () => root }).ok
  assert.equal(sees(), true)
  renameSync(root, saved)
  symlinkSync(other, root)
  assert.equal(sees(), false)
  rmSync(root)
  renameSync(saved, root)
  assert.equal(sees(), true)
})
