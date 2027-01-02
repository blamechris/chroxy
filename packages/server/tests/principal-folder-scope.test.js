import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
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
afterEach(() => { while (cleanups.length) cleanups.pop()(); mock.timers.reset() })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'principal-folder-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const project = join(dir, 'projects', 'one')
  const outside = join(dir, 'elsewhere')
  const worktree = join(outside, 'worktree')
  for (const path of [project, worktree]) mkdirSync(path, { recursive: true })
  const entry = { cwd: worktree, worktreePath: worktree, worktreeRepoDir: project }
  const manager = { getSession: (id) => id === 'sess-1' ? entry : null }
  const ctx = { sessions: { sessionManager: manager } }
  const client = principalClient({ principal: { tier: 'observe', constraints: { cwdRoots: [project] } } })
  const opts = () => principalPolicyOptsFromCtx(ctx)
  const sees = () => principalMaySee(client, 'sess-1', 'observe', opts()).ok
  return { dir, project, outside, worktree, entry, ctx, client, opts, sees }
}

describe('principal folder scope uses recorded worktree origins', () => {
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
    delete f.entry.worktreeRepoDir
    assert.equal(f.sees(), false)
  })

  it('rechecks a moved or deleted project even after a successful match', () => {
    const f = fixture()
    assert.equal(f.sees(), true)
    renameSync(f.project, join(f.outside, 'moved'))
    assert.equal(f.sees(), false)
    mkdirSync(f.project)
    assert.equal(f.sees(), true)
    rmSync(f.project, { recursive: true })
    assert.equal(f.sees(), false)
  })

  it('resolves links and dot segments for both roots and recorded origins', () => {
    const f = fixture()
    const link = join(f.project, 'link')
    symlinkSync(f.outside, link)
    f.entry.worktreeRepoDir = link
    assert.equal(f.sees(), false)
    f.entry.worktreeRepoDir = `${link}/../elsewhere`
    assert.equal(f.sees(), false)
    mkdirSync(join(f.project, 'child'))
    mkdirSync(join(f.dir, 'child'))
    f.entry.worktreeRepoDir = `${link}/../child`
    assert.equal(f.sees(), false, 'dot segments follow the link before comparing the origin')
    f.entry.worktreeRepoDir = join(f.project, 'child')
    f.client.principal.constraints.cwdRoots = [`${link}/../child`]
    assert.equal(f.sees(), false, 'dot segments follow the link before comparing the root')
    f.entry.worktreeRepoDir = f.project
    f.client.principal.constraints.cwdRoots = [`${link}/..`]
    assert.equal(f.sees(), true, 'roots follow filesystem dot-segment semantics')
    f.client.principal.constraints.cwdRoots = [f.project]
    f.entry.worktreeRepoDir = join(f.dir, 'projects', 'one-more')
    mkdirSync(f.entry.worktreeRepoDir)
    assert.equal(f.sees(), false, 'a sibling prefix is outside the root')
  })

  it('rechecks a recorded origin link after it is retargeted', () => {
    const f = fixture()
    const origin = join(f.dir, 'origin')
    symlinkSync(f.project, origin)
    f.entry.worktreeRepoDir = origin
    assert.equal(f.sees(), true)
    rmSync(origin)
    symlinkSync(f.outside, origin)
    assert.equal(f.sees(), false)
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
