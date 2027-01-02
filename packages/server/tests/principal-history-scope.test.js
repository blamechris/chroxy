import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PrincipalJournal } from '../src/principal-journal.js'
import { PrincipalKillSwitch } from '../src/principal-kill-switch.js'
import { PrincipalSubscriptions } from '../src/principal-subscriptions.js'
import { WsServer } from '../src/ws-server.js'
import { principalHandlers } from '../src/handlers/principal-handlers.js'
import { principalClient } from './principal-test-helpers.js'
import { createMockSessionManager } from './test-helpers.js'
import { fakeClock, insertPrincipal, tempPrincipalDir, testPrincipalStore } from './helpers/principal-store-fixture.js'

const cleanups = []
afterEach(() => { while (cleanups.length) cleanups.pop()(); mock.restoreAll(); syncBuiltinESMExports(); mock.timers.reset() })

async function settled(journal) {
  while (journal._coverageWork !== null) await new Promise((resolve) => setImmediate(resolve))
}

function fixture() {
  const d = tempPrincipalDir()
  cleanups.push(d.cleanup)
  const clock = fakeClock()
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: clock.t })
  const now = () => Date.now()
  let killSwitch = new PrincipalKillSwitch({ path: join(d.dir, 'disabled.json'), now })
  let store = testPrincipalStore(d.path, { now, brakes: { killSwitch, auditAvailable: () => true } })
  const { manager } = createMockSessionManager([
    { id: 'sess-1', name: 'One', cwd: d.dir }, { id: 'sess-2', name: 'Two', cwd: d.dir },
  ])
  const journals = []
  const servers = []
  cleanups.push(() => { for (const s of servers) s.close(); for (const j of journals) j.close() })
  const boot = () => {
    const journal = new PrincipalJournal({ dir: join(d.dir, 'journal'), now })
    journals.push(journal)
    const server = new WsServer({ sessionManager: manager, principalStore: store, principalJournal: journal, noEncrypt: true })
    servers.push(server)
    return { journal, server }
  }
  const add = (over = {}) => {
    const made = insertPrincipal(store, { scope: 'observe', ...over })
    mock.timers.tick(Math.max(0, made.entry.createdAt - Date.now()))
    return made
  }
  const say = (journal, content, sessionId = 'sess-1') => journal.record({ type: 'message', messageType: 'response', sessionId, content })
  const contents = (journal, principalId = 'pr-1') => journal.readFrom('sess-1', 0, 100, undefined, principalId).events.map((e) => e.data.content)
  const restartStore = () => {
    killSwitch = new PrincipalKillSwitch({ path: killSwitch.path, now })
    store = testPrincipalStore(d.path, { now, brakes: { killSwitch, auditAvailable: () => true } })
  }
  return { d, get store() { return store }, get killSwitch() { return killSwitch }, restartStore, boot, add, say, contents, manager }
}

describe('principal history follows live session coverage', () => {
  it('records only covered sessions and keeps nothing with no live principal', async () => {
    const f = fixture()
    const { journal } = f.boot()
    f.say(journal, 'uncovered')
    assert.equal(journal._sessions.size, 0)
    f.add()
    f.say(journal, 'covered')
    f.say(journal, 'other', 'sess-2')
    assert.deepEqual([...journal._sessions.keys()], ['sess-1'])
    assert.deepEqual(f.contents(journal), ['covered'])
    f.store.revoke({ principalId: 'pr-1' })
    await settled(journal)
    assert.equal(journal._sessions.size, 0)
    assert.deepEqual(readdirSync(join(f.d.dir, 'journal')), [])
    f.say(journal, 'after revoke')
    assert.equal(journal._sessions.size, 0)
  })

  it('a later principal gets no earlier events through pages, arbitrary cursors or replay', async () => {
    const f = fixture()
    f.add()
    const { journal, server } = f.boot()
    f.say(journal, 'first')
    const old = journal.head('sess-1')
    f.add({ principalId: 'pr-2', label: 'second' })
    f.say(journal, 'second')
    assert.deepEqual(f.contents(journal), ['first', 'second'])
    assert.deepEqual(f.contents(journal, 'pr-2'), ['second'])
    const client = principalClient({ principal: { principalId: 'pr-2', tier: 'observe', scope: 'observe' } })
    for (const cursor of [undefined, { sessionId: 'sess-1', journalId: old.journalId, seq: 0 }, { sessionId: 'sess-1', journalId: 'other', seq: 10 }]) {
      const sent = []
      const ctx = { sessions: { sessionManager: server.sessionManager }, services: { principalJournal: journal }, transport: { send: (_ws, frame) => sent.push(frame) } }
      principalHandlers.principal_events_read({}, client, { type: 'principal_events_read', requestId: 'page', sessionId: 'sess-1', cursor }, ctx)
      assert.deepEqual(sent[0].events.map((e) => e.data.content), ['second'])
      const replay = []
      const subs = new PrincipalSubscriptions({ journal, send: (_ws, frame) => replay.push(frame) })
      subs.subscribe({ ws: {}, client, requestId: 'replay', sessions: [{ sessionId: 'sess-1', cursor }] })
      await Promise.resolve()
      assert.deepEqual(replay.filter((e) => e.type === 'principal_event').map((e) => e.data.content), ['second'])
      subs.removeClient(client)
    }
  })

  it('expiry removes history and files without frames, connections or a store write', async () => {
    const f = fixture()
    f.add({ ttlMs: 100 })
    const { journal } = f.boot()
    f.say(journal, 'one')
    journal.flush()
    mock.timers.tick(100)
    await settled(journal)
    assert.equal(journal._sessions.size, 0)
    assert.deepEqual(readdirSync(join(f.d.dir, 'journal')), [])
  })

  it('expiry of one covering principal retains the other principal history', async () => {
    const f = fixture()
    f.add({ ttlMs: 100 })
    f.add({ principalId: 'pr-2', label: 'second', ttlMs: 1000 })
    const { journal } = f.boot()
    f.say(journal, 'one')
    mock.timers.tick(100)
    f.say(journal, 'two')
    assert.deepEqual(f.contents(journal, 'pr-2'), ['one', 'two'])
    assert.deepEqual(f.contents(journal), [])
    mock.timers.tick(901)
    await settled(journal)
    assert.equal(journal._sessions.size, 0)
  })

  it('an off/on interval remains unreadable while another principal records it', () => {
    const f = fixture()
    f.add()
    f.add({ principalId: 'pr-2', label: 'second' })
    const { journal } = f.boot()
    f.say(journal, 'before')
    f.killSwitch.disable({ label: 'supervisor' })
    f.say(journal, 'off')
    f.killSwitch.enable({ label: 'supervisor' })
    mock.timers.tick(2)
    f.say(journal, 'after')
    assert.deepEqual(f.contents(journal), ['after'])
  })

  for (const all of [false, true]) {
    it(`${all ? 'all' : 'one label'} off/on preserves the appropriate windows and cursors across a full restart`, () => {
      const f = fixture()
      f.add()
      f.add({ principalId: 'pr-2', label: 'second' })
      let { journal, server } = f.boot()
      f.say(journal, 'before')
      const before = new Map(f.store.historyReaders().map((r) => [r.principal.principalId, r]))
      const cursor = journal.head('sess-1')
      const afterSeq = journal.visibleAfter('sess-1', 'pr-2')
      mock.timers.tick(10)
      const selector = all ? { all: true } : { label: 'supervisor' }
      assert.equal(f.killSwitch.disable(selector).ok, true)
      f.say(journal, 'off')
      if (!all) {
        assert.equal(f.store.historyReaders()[0].key, before.get('pr-2').key)
        assert.equal(journal.visibleAfter('sess-1', 'pr-2'), afterSeq)
      }
      mock.timers.tick(10)
      assert.equal(f.killSwitch.enable(selector).ok, true)
      f.say(journal, 'after')
      const after = new Map(f.store.historyReaders().map((r) => [r.principal.principalId, r]))
      assert.notEqual(after.get('pr-1').key, before.get('pr-1').key)
      assert.ok(after.get('pr-1').since >= Date.now())
      if (all) assert.notEqual(after.get('pr-2').key, before.get('pr-2').key)
      else assert.deepEqual(after.get('pr-2'), before.get('pr-2'))
      const check = () => {
        assert.deepEqual(f.contents(journal), ['after'])
        assert.deepEqual(f.contents(journal, 'pr-2'), all ? ['after'] : ['before', 'off', 'after'])
        if (!all) {
          assert.equal(journal.visibleAfter('sess-1', 'pr-2'), afterSeq)
          assert.equal(journal.resolveCursor('sess-1', { ...cursor, sessionId: 'sess-1', seq: cursor.headSeq }, 'pr-2').gap, null)
          assert.deepEqual(journal.readFrom('sess-1', cursor.headSeq, 100, undefined, 'pr-2').events.map((e) => e.data.content), ['off', 'after'])
        }
      }
      check()
      server.close()
      f.restartStore()
      ;({ journal, server } = f.boot())
      assert.deepEqual(f.store.historyReaders(), [...after.values()])
      check()
    })
  }

  it('recorded frames reuse cached reader keys until a store or switch change and still expire by time', async () => {
    const f = fixture()
    f.add({ ttlMs: 1000 })
    f.add({ principalId: 'pr-2', label: 'second', ttlMs: 2000 })
    const { journal } = f.boot()
    f.say(journal, 'warm')
    const spy = mock.method(crypto, 'createHash')
    syncBuiltinESMExports()
    for (let i = 0; i < 3; i++) f.say(journal, `cached-${i}`)
    assert.equal(spy.mock.callCount(), 0, 'unchanged recorded frames do no hashing')
    // A reload also hashes the journal's on-disk paths; test unchanged store reloads
    // separately below, without a journal, so this counter covers frame work only.
    f.killSwitch.disable({ label: 'supervisor' })
    f.killSwitch.enable({ label: 'supervisor' })
    f.store.historyReaders()
    assert.ok(spy.mock.callCount() > 0, 'a switch change refreshes keys when next read')
    await settled(journal)
    spy.mock.resetCalls()
    f.say(journal, 'new window')
    f.store.historyReaders()
    assert.equal(spy.mock.callCount(), 0)
    mock.timers.tick(1000)
    assert.deepEqual(f.store.historyReaders().map((r) => r.principal.principalId), ['pr-2'])
    await settled(journal)
    spy.mock.resetCalls()
    f.say(journal, 'after expiry')
    assert.equal(spy.mock.callCount(), 0, 'expiry filters cached keys without hashing')
    f.store.revoke({ principalId: 'pr-2' })
    assert.deepEqual(f.store.historyReaders(), [])
  })

  it('reader key hashes refresh on store changes but not unchanged reloads or elapsed time', () => {
    const f = fixture()
    f.add({ ttlMs: 1000 })
    f.store.historyReaders()
    const spy = mock.method(crypto, 'createHash')
    syncBuiltinESMExports()
    f.store.refresh()
    f.store.historyReaders()
    assert.equal(spy.mock.callCount(), 0, 'an unchanged store reload keeps the keys')
    f.killSwitch.load()
    f.store.historyReaders()
    assert.equal(spy.mock.callCount(), 0, 'an unchanged kill-switch reload keeps the keys')
    const doc = JSON.parse(readFileSync(f.d.path, 'utf8'))
    doc.principals[0].constraints.sessionIds.push('sess-2')
    writeFileSync(f.d.path, JSON.stringify(doc), { mode: 0o600 })
    f.store.refresh()
    f.store.historyReaders()
    assert.equal(spy.mock.callCount(), 1, 'changed grant metadata refreshes its key')
    spy.mock.resetCalls()
    mock.timers.tick(1000)
    assert.deepEqual(f.store.historyReaders(), [])
    assert.equal(spy.mock.callCount(), 0)
  })

  it('a stream begun before a grant is not backfilled when it ends', () => {
    const f = fixture()
    f.add()
    const { journal } = f.boot()
    journal.record({ type: 'stream_start', sessionId: 'sess-1', messageId: 'm' })
    journal.record({ type: 'stream_delta', sessionId: 'sess-1', messageId: 'm', delta: 'before' })
    f.add({ principalId: 'pr-2', label: 'second' })
    journal.record({ type: 'stream_delta', sessionId: 'sess-1', messageId: 'm', delta: 'after' })
    journal.record({ type: 'stream_end', sessionId: 'sess-1', messageId: 'm' })
    assert.deepEqual(journal.readFrom('sess-1', 0, 100, undefined, 'pr-2').events, [])
  })

  it('a restart preserves live read boundaries and deletes expired coverage', () => {
    const f = fixture()
    f.add({ ttlMs: 100 })
    let { journal, server } = f.boot()
    f.say(journal, 'before')
    f.add({ principalId: 'pr-2', label: 'second', ttlMs: 200 })
    f.say(journal, 'after')
    server.close()
    ;({ journal, server } = f.boot())
    assert.deepEqual(f.contents(journal, 'pr-2'), ['after'])
    server.close()
    mock.timers.tick(201)
    ;({ journal } = f.boot())
    assert.equal(journal._sessions.size, 0)
    assert.deepEqual(readdirSync(join(f.d.dir, 'journal')), [])
  })

  it('an uncovered daemon startup removes persisted history before any read', () => {
    const f = fixture()
    f.add()
    const first = f.boot()
    f.say(first.journal, 'before')
    first.server.close()
    f.store.revoke({ principalId: 'pr-1' })
    const { journal } = f.boot()
    assert.equal(journal._sessions.size, 0)
    assert.deepEqual(readdirSync(join(f.d.dir, 'journal')), [])
  })
  it('a journal reset starts current readers at the new generation', () => {
    const f = fixture()
    f.add()
    const { journal } = f.boot()
    f.say(journal, 'one')
    f.add({ principalId: 'pr-2', label: 'second' })
    f.say(journal, 'two')
    journal.resetSession('sess-1')
    f.say(journal, 'new generation')
    assert.deepEqual(f.contents(journal, 'pr-2'), ['new generation'])
  })

  it('a sidecar without reader provenance serves no saved events to a new reader', () => {
    const f = fixture()
    f.add()
    const first = f.boot()
    f.say(first.journal, 'old window')
    first.server.close()
    const dir = join(f.d.dir, 'journal')
    const path = join(dir, readdirSync(dir).find((name) => name.endsWith('.meta.json')))
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    delete doc.readers
    writeFileSync(path, JSON.stringify(doc), { mode: 0o600 })
    const { journal } = f.boot()
    assert.deepEqual(f.contents(journal), [])
    f.say(journal, 'current window')
    assert.deepEqual(f.contents(journal), ['current window'])
  })

  it('boot removes orphaned or unreadable journal sidecars with no coverage', () => {
    const f = fixture()
    f.add()
    const first = f.boot()
    f.say(first.journal, 'one')
    first.server.close()
    const dir = join(f.d.dir, 'journal')
    const metaPath = join(dir, readdirSync(dir).find((name) => name.endsWith('.meta.json')))
    writeFileSync(metaPath, '{', { mode: 0o600 })
    f.store.revoke({ principalId: 'pr-1' })
    f.boot()
    assert.deepEqual(readdirSync(dir), [])
  })

  it('expiry after a restart removes sidecars that have not been loaded', async () => {
    const f = fixture()
    f.add({ ttlMs: 100 })
    const first = f.boot()
    f.say(first.journal, 'one')
    first.server.close()
    const { journal } = f.boot()
    assert.equal(journal._sessions.size, 0)
    assert.equal(readdirSync(join(f.d.dir, 'journal')).length, 2)
    mock.timers.tick(100)
    await settled(journal)
    assert.deepEqual(readdirSync(join(f.d.dir, 'journal')), [])
  })

  for (const boundary of ['grant', 'reenable']) {
    it(`pending snapshots include only prompts after the ${boundary} boundary on both pipelines`, () => {
      const f = fixture()
      f.add()
      const { journal } = f.boot()
      const holder = f.manager.getSession('sess-1').session
      holder._pendingPermissions = new Map()
      holder._lastPermissionData = new Map()
      const hooks = new Map()
      const owners = new Map()
      const raise = (suffix, createdAt = Date.now()) => {
        const data = { tool: 'Bash', floored: false, description: suffix, createdAt, remainingMs: 10_000 }
        holder._pendingPermissions.set(`in-${suffix}`, {})
        holder._lastPermissionData.set(`in-${suffix}`, data)
        hooks.set(`hook-${suffix}`, { data })
        owners.set(`hook-${suffix}`, 'sess-1')
      }
      mock.timers.tick(10)
      if (boundary === 'reenable') f.killSwitch.disable({ label: 'supervisor' })
      raise('earlier')
      raise('unknown', null)
      mock.timers.tick(10)
      if (boundary === 'grant') f.add({ principalId: 'pr-2', label: 'second' })
      else f.killSwitch.enable({ label: 'supervisor' })
      raise('same-millisecond')
      mock.timers.tick(1)
      raise('current')
      const sent = []
      const client = principalClient({ principal: { principalId: boundary === 'grant' ? 'pr-2' : 'pr-1', tier: 'observe', scope: 'observe' } })
      const ctx = {
        sessions: { sessionManager: f.manager }, services: { principalStore: f.store, principalJournal: journal },
        permissions: { pendingPermissions: hooks, permissionSessionMap: owners },
        transport: { send: (_ws, frame) => sent.push(frame) },
      }
      principalHandlers.principal_pending_permissions({}, client, { type: 'principal_pending_permissions', requestId: 'pending' }, ctx)
      assert.deepEqual(sent[0].permissions.map((r) => r.requestId).sort(), ['hook-current', 'in-current'])
      assert.equal(holder._pendingPermissions.size, 4)
      assert.equal(hooks.size, 4)
    })
  }

  it('roster snapshots expose declared text only after the current observation boundary', () => {
    const f = fixture()
    f.add()
    const { journal } = f.boot()
    mock.timers.tick(10)
    const oldTime = Date.now()
    mock.timers.tick(10)
    f.add({ principalId: 'pr-2', label: 'second' })
    const entry = f.manager.getSession('sess-1')
    const client = principalClient({ principal: { principalId: 'pr-2', tier: 'observe', scope: 'observe' } })
    const sent = []
    const ctx = {
      sessions: { sessionManager: f.manager }, services: { principalStore: f.store, principalJournal: journal },
      runtime: { pendingEvaluatorAwaits: new Map() }, transport: { send: (_ws, frame) => sent.push(frame) },
    }
    const read = (updatedAt) => {
      entry.declaredStatus = { state: 'running', summary: 'working', updatedAt, source: 'api' }
      principalHandlers.principal_sessions_snapshot({}, client, { type: 'principal_sessions_snapshot', requestId: 'roster' }, ctx)
      return sent.at(-1).sessions[0].declaredStatus
    }
    assert.equal(read(oldTime), null)
    assert.equal(read(Date.now()), null)
    mock.timers.tick(1)
    assert.equal(read(Date.now()).summary, 'working')
    f.killSwitch.disable({ label: 'second' })
    mock.timers.tick(1)
    const offTime = Date.now()
    mock.timers.tick(1)
    f.killSwitch.enable({ label: 'second' })
    assert.equal(read(offTime), null)
  })

})
