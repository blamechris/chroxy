import { afterEach, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { PrincipalJournal } from '../src/principal-journal.js'
import { PrincipalKillSwitch } from '../src/principal-kill-switch.js'
import { PrincipalStore } from '../src/principal-store.js'
import { PrincipalSubscriptions } from '../src/principal-subscriptions.js'
import { WsServer } from '../src/ws-server.js'
import { principalHandlers } from '../src/handlers/principal-handlers.js'
import { principalClient } from './principal-test-helpers.js'
import { createMockSessionManager } from './test-helpers.js'
import { fakeClock, insertPrincipal, tempPrincipalDir, testPrincipalStore } from './helpers/principal-store-fixture.js'
import { writeDurableFile } from '../src/durable-write.js'

const cleanups = []
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
  while (cleanups.length) cleanups.pop()()
})
const say = (journal, content = 'text', sessionId = 'sess-1') => journal.record({ type: 'message', sessionId, messageType: 'response', content })
const turn = () => new Promise((resolve) => setImmediate(resolve))
async function settle(journal) { while (journal._coverageWork !== null) await turn() }
function fixture({ grants = 1, timers } = {}) {
  const d = tempPrincipalDir()
  cleanups.push(d.cleanup)
  const clock = fakeClock()
  const sw = new PrincipalKillSwitch({ path: join(d.dir, 'disabled.json'), now: clock.now })
  const store = testPrincipalStore(d.path, { now: clock.now, brakes: { killSwitch: sw, auditAvailable: () => true } })
  for (let i = 1; i <= grants; i++) insertPrincipal(store, { principalId: `pr-${i}`, label: `label-${i}`, scope: 'observe' })
  clock.advance(10)
  const { manager } = createMockSessionManager([{ id: 'sess-1', cwd: d.dir }, { id: 'sess-2', cwd: d.dir }])
  const journal = new PrincipalJournal({ dir: join(d.dir, 'journal'), now: clock.now })
  const server = new WsServer({ noEncrypt: true, principalStore: store, principalJournal: journal, sessionManager: manager, principalTimers: timers })
  cleanups.push(() => server.close())
  return { d, clock, sw, store, journal, server, manager }
}

it('rollback and unloaded sidecars cannot reuse an earlier label reader identity', () => {
  const f = fixture({ grants: 2 })
  say(f.journal, 'before')
  const before = f.store.historyReaders()[0].key
  f.journal.close()
  f.clock.advance(-50_000)
  f.sw.disable({ label: 'label-1' })
  f.sw.enable({ label: 'label-1' })
  assert.notEqual(f.store.historyReaders().find((r) => r.principal.principalId === 'pr-1').key, before)
  const journal = new PrincipalJournal({ dir: join(f.d.dir, 'journal'), now: f.clock.now })
  cleanups.push(() => journal.close())
  journal.setCoverage(() => new Map(f.store.historyReaders().map((r) => [r.principal.principalId, { key: r.key, since: r.since }])))
  assert.deepEqual(journal.readFrom('sess-1', 0, 10, undefined, 'pr-1').events, [])
  assert.equal(journal.readFrom('sess-1', 0, 10, undefined, 'pr-2').events[0].data.content, 'before')
})

it('new creation and switch stamps exceed earlier observation stamps, including after reload', () => {
  const f = fixture()
  const first = f.store.list().principals[0].createdAt
  f.clock.advance(-50_000)
  const second = insertPrincipal(f.store, { principalId: 'pr-2', label: 'second' }).entry
  assert.ok(second.createdAt > first)
  f.sw.disable({ label: 'label-1' })
  const off = f.sw.historyWindow('label-1')
  f.sw.enable({ label: 'label-1' })
  const on = f.sw.historyWindow('label-1')
  assert.ok(off.since > second.createdAt)
  assert.ok(on.since > off.since)
  assert.ok(BigInt(on.labelGeneration) > BigInt(off.labelGeneration))
  const sw = new PrincipalKillSwitch({ path: f.sw.path, now: f.clock.now })
  const store = testPrincipalStore(f.d.path, { now: f.clock.now, brakes: { killSwitch: sw, auditAvailable: () => true } })
  const third = insertPrincipal(store, { principalId: 'pr-3', label: 'third' }).entry
  assert.ok(third.createdAt > on.since)
})

for (const mode of ['off', 'new-grant']) {
  it(`a prompt and declared text observed before rollback stay hidden after ${mode}`, () => {
    const f = fixture({ grants: mode === 'new-grant' ? 0 : 1 })
    if (mode === 'off') f.sw.disable({ label: 'label-1' })
    f.clock.advance(50_000)
    const time = f.clock.now()
    const data = { tool: 'Read', description: 'earlier prompt', floored: false, createdAt: time, remainingMs: 100_000 }
    const entry = f.manager.getSession('sess-1')
    entry.session._pendingPermissions = new Map([['prompt', {}]])
    entry.session._lastPermissionData = new Map([['prompt', data]])
    entry.declaredStatus = { state: 'running', summary: 'earlier declaration', updatedAt: time, source: 'api' }
    f.journal.record({ type: 'permission_request', sessionId: 'sess-1', requestId: 'prompt', ...data })
    say(f.journal, 'text before new grant')
    f.clock.advance(-50_000)
    if (mode === 'off') f.sw.enable({ label: 'label-1' })
    else insertPrincipal(f.store, { label: 'label-1', scope: 'observe' })
    const since = f.store.historyReaders()[0].since
    assert.ok(since > time)
    const sent = []
    const ctx = {
      sessions: { sessionManager: f.manager }, services: { principalStore: f.store, principalJournal: f.journal },
      permissions: { pendingPermissions: new Map([['hook', { data }]]), permissionSessionMap: new Map([['hook', 'sess-1']]) },
      runtime: { pendingEvaluatorAwaits: new Map() }, transport: { send: (_ws, frame) => sent.push(frame) },
    }
    const client = principalClient({ principal: { label: 'label-1', scope: 'observe', tier: 'observe' } })
    principalHandlers.principal_pending_permissions({}, client, { type: 'principal_pending_permissions', requestId: 'p' }, ctx)
    assert.deepEqual(sent.at(-1).permissions, [])
    principalHandlers.principal_sessions_snapshot({}, client, { type: 'principal_sessions_snapshot', requestId: 's' }, ctx)
    assert.equal(sent.at(-1).sessions[0].declaredStatus, null)
    say(f.journal, 'below boundary')
    assert.deepEqual(f.journal.readFrom('sess-1', 0, 10, undefined, 'pr-1').events, [])
    f.clock.t = since + 1
    say(f.journal, 'after catchup')
    assert.deepEqual(f.journal.readFrom('sess-1', 0, 10, undefined, 'pr-1').events.map((e) => e.data.content), ['after catchup'])
  })
}

it('upkeep records a clock high even without sign-ins or frames', () => {
  const f = fixture({ grants: 0 })
  f.clock.advance(50_000)
  f.store.prune()
  const high = f.clock.now()
  f.clock.advance(-50_000)
  assert.ok(insertPrincipal(f.store).entry.createdAt > high)
})

it('upkeep durably retries an unsaved revoke before any retention deadline', () => {
  const f = fixture()
  f.store._writeDurable = () => { throw new Error('unavailable') }
  assert.equal(f.store.revoke({ principalId: 'pr-1' }).durable, false)
  f.store._writeDurable = writeDurableFile
  assert.deepEqual(f.store.prune(), { removed: 0, durable: true })
  const reloaded = new PrincipalStore({ path: f.d.path, now: f.clock.now })
  reloaded.refresh()
  assert.equal(reloaded.state('pr-1'), 'revoked')
})

it('zero-sign-in record calls do no reads, deletes, hashes or IDs; covered calls decide coverage once', () => {
  const f = fixture({ grants: 0 })
  const counts = { read: 0, unlink: 0, hash: 0, id: 0 }
  f.journal._readFile = () => { counts.read++; return { status: 'absent' } }
  f.journal._newId = () => { counts.id++; return 'id' }
  mock.method(fs, 'unlinkSync', () => { counts.unlink++ })
  const originalHash = crypto.createHash
  mock.method(crypto, 'createHash', (...args) => { counts.hash++; return originalHash(...args) })
  syncBuiltinESMExports()
  for (let i = 0; i < 5; i++) say(f.journal)
  assert.deepEqual(counts, { read: 0, unlink: 0, hash: 0, id: 0 })
  mock.restoreAll()
  syncBuiltinESMExports()
  insertPrincipal(f.store)
  f.clock.advance(10)
  const coverage = f.journal._coverage
  let calls = 0
  f.journal._coverage = (id) => { calls++; return coverage(id) }
  say(f.journal, 'covered')
  assert.equal(calls, 1)
})

for (const action of ['disable', 'revoke']) {
  it(`${action} refuses readers before saving and saves before scheduling journal work`, async () => {
    const f = fixture()
    say(f.journal)
    await settle(f.journal)
    const order = []
    const owner = action === 'disable' ? f.sw : f.store
    owner._writeDurable = () => {
      assert.notEqual(f.store.state('pr-1'), 'live')
      order.push('saved')
      return { durable: true }
    }
    mock.method(f.journal, 'scheduleCoverage', () => { order.push('journal') })
    if (action === 'disable') f.sw.disable({ label: 'label-1' })
    else f.store.revoke({ principalId: 'pr-1' })
    assert.equal(order[0], 'saved')
    assert.ok(order.includes('journal'))
    assert.deepEqual(f.journal.readFrom('sess-1', 0, 10, undefined, 'pr-1').events, [])
  })
}

it('coverage reconciliation yields between sessions', async () => {
  const f = fixture()
  insertPrincipal(f.store, { principalId: 'pr-2', label: 'second', constraints: { sessionIds: ['sess-2'] } })
  f.clock.advance(10)
  say(f.journal)
  say(f.journal, 'two', 'sess-2')
  await settle(f.journal)
  const seen = []
  const original = f.journal._syncCoverage.bind(f.journal)
  mock.method(f.journal, '_syncCoverage', (...args) => { seen.push(args[0].sessionId); return original(...args) })
  f.journal.scheduleCoverage()
  await turn()
  assert.ok(seen.length < 2)
  await settle(f.journal)
  assert.deepEqual(seen.sort(), ['sess-1', 'sess-2'])
})

it('boot pruning removes only exact event temporary names and leaves unrelated files intact', () => {
  const d = tempPrincipalDir()
  cleanups.push(d.cleanup)
  const hash = 'a'.repeat(32)
  const own = `${hash}.events.json.123.012345abcdef.tmp`
  const keep = ['notes.meta.json', 'notes.events.json', `${hash}.events.json.123.short.tmp`, `${hash}.meta.json.123.012345abcdef.tmp`, `${hash}.events.json.123.012345abcdef.tmp.bak`]
  for (const name of [own, ...keep]) fs.writeFileSync(join(d.dir, name), 'content', { mode: 0o600 })
  const journal = new PrincipalJournal({ dir: d.dir })
  cleanups.push(() => journal.close())
  journal.prune(() => false)
  assert.deepEqual(fs.readdirSync(d.dir).sort(), keep.sort())
})

it('both daemon timer delays are bounded at one hour after a large rollback', () => {
  const delays = []
  const timers = { setTimeout: (_fn, delay) => { delays.push(delay); return { unref() {} } }, clearTimeout() {} }
  const f = fixture({ timers })
  f.clock.advance(-3_000_000_000)
  f.server._refreshPrincipalCoverage()
  const client = principalClient({ principal: { expiresAt: f.store.list().principals[0].expiresAt } })
  f.server._armPrincipalExpiry({}, client)
  assert.deepEqual(delays.slice(-2), [3_600_000, 3_600_000])
})

for (const selector of ['label', 'principalId']) {
  it(`overlapping labels stay refused after expiry and can each be revoked by ${selector}`, () => {
    const f = fixture({ grants: 2 })
    const doc = JSON.parse(fs.readFileSync(f.d.path, 'utf8'))
    doc.principals[1].label = doc.principals[0].label
    doc.principals[0].expiresAt = f.clock.now() + 10
    fs.writeFileSync(f.d.path, JSON.stringify(doc), { mode: 0o600 })
    f.store.refresh()
    assert.equal(f.store.state('pr-1'), 'invalid')
    assert.equal(f.store.state('pr-2'), 'invalid')
    f.clock.advance(11)
    f.store.refresh()
    assert.equal(f.store.state('pr-2'), 'invalid')
    for (const id of ['pr-2', 'pr-1']) {
      assert.equal(f.store.revoke(selector === 'label' ? { label: 'label-1' } : { principalId: id }).principalId, id)
      assert.equal(f.store.state(id), 'revoked')
    }
  })
}

it('unknown or earlier journal cursors always report unknown_cursor, including beneath a new boundary', () => {
  const f = fixture()
  say(f.journal)
  const old = f.journal.head('sess-1').journalId
  insertPrincipal(f.store, { principalId: 'pr-2', label: 'second' })
  for (const id of ['unknown', old]) {
    if (id === old) f.journal.resetSession('sess-1')
    for (const seq of [0, 1]) {
      assert.equal(f.journal.resolveCursor('sess-1', { sessionId: 'sess-1', journalId: id, seq }, 'pr-2').gap?.reason, 'unknown_cursor')
    }
  }
})

for (const change of ['add', 'remove']) {
  it(`${change} reader preserves continuing readers' in-flight text and excludes new readers`, () => {
    const f = fixture({ grants: 2 })
    f.journal.record({ type: 'stream_start', sessionId: 'sess-1', messageId: 'm' })
    f.journal.record({ type: 'stream_delta', sessionId: 'sess-1', messageId: 'm', delta: 'before ' })
    if (change === 'add') insertPrincipal(f.store, { principalId: 'pr-3', label: 'third' })
    else f.store.revoke({ principalId: 'pr-2' })
    f.clock.advance(10)
    f.journal.record({ type: 'stream_delta', sessionId: 'sess-1', messageId: 'm', delta: 'after' })
    f.journal.record({ type: 'stream_end', sessionId: 'sess-1', messageId: 'm' })
    assert.equal(f.journal.readFrom('sess-1', 0, 10, undefined, 'pr-1').events[0]?.data.text, 'before after')
    if (change === 'add') assert.deepEqual(f.journal.readFrom('sess-1', 0, 10, undefined, 'pr-3').events, [])
  })
}

it('held events are checked against the current reader boundary before release', async () => {
  const f = fixture()
  say(f.journal, 'one')
  say(f.journal, 'two')
  let release
  const sent = []
  const client = principalClient()
  const subs = new PrincipalSubscriptions({ journal: f.journal, replayBatch: 1, send: (_ws, frame) => sent.push(frame), yieldFn: () => new Promise((resolve) => { release = resolve }) })
  subs.subscribe({ ws: {}, client, requestId: 'sub', sessions: [{ sessionId: 'sess-1' }] })
  say(f.journal, 'held before off')
  f.sw.disable({ label: 'label-1' })
  f.sw.enable({ label: 'label-1' })
  f.clock.advance(10)
  say(f.journal, 'after on')
  release()
  await turn()
  assert.equal(sent.some((frame) => frame.type === 'principal_event' && frame.data.content === 'held before off'), false)
  assert.equal(sent.some((frame) => frame.type === 'principal_event' && frame.data.content === 'after on'), true)
  subs.removeClient(client)
})

it('an unconfirmed boundary write stops recording even if the next write would succeed', () => {
  const f = fixture()
  say(f.journal, 'earlier')
  insertPrincipal(f.store, { principalId: 'pr-2', label: 'second' })
  const oldHead = f.journal._sessions.get('sess-1').nextSeq
  const writes = []
  f.journal._writeDurable = (path) => { writes.push(path); return { durable: writes.length !== 1, unconfirmed: 'directory' } }
  say(f.journal, 'must be withheld')
  assert.equal(writes.length, 1)
  assert.equal(f.journal._sessions.get('sess-1').nextSeq, oldHead)
  assert.equal(f.journal._sessions.get('sess-1').events.some((e) => e.data.content === 'must be withheld'), false)
})

it('daemon starts upkeep and close clears coverage timer, closes store and removes both listeners', () => {
  const scheduled = new Set()
  const cleared = []
  const f = fixture({ timers: { setTimeout: () => { const t = {}; scheduled.add(t); return t }, clearTimeout: (t) => { cleared.push(t); scheduled.delete(t) } } })
  assert.notEqual(f.store._upkeepTimer, null)
  const timer = f.server._principalCoverageTimer
  assert.ok(timer)
  const close = mock.method(f.store, 'close')
  assert.equal(f.store.listenerCount('change'), 1)
  assert.equal(f.sw.listenerCount('change'), 1)
  f.server.close()
  assert.equal(close.mock.callCount(), 1)
  assert.equal(f.store._upkeepTimer, null)
  assert.ok(cleared.includes(timer))
  assert.equal(f.store.listenerCount('change'), 0)
  assert.equal(f.sw.listenerCount('change'), 0)
})

it('label pruning retains memory and disk on an unconfirmed boundary write', () => {
  const f = fixture({ grants: 0 })
  f.sw.disable({ label: 'retired' })
  f.sw.enable({ label: 'retired' })
  const before = f.sw.historyWindow('retired')
  f.sw._writeDurable = () => ({ durable: false, unconfirmed: 'directory' })
  f.sw.pruneHistoryLabels([])
  assert.deepEqual(f.sw.historyWindow('retired'), before)
})

it('label pruning retains a grant created exactly on the boundary millisecond', () => {
  const f = fixture({ grants: 0 })
  f.sw.disable({ label: 'equal' })
  f.sw.enable({ label: 'equal' })
  const before = f.sw.historyWindow('equal')
  f.sw.pruneHistoryLabels([{ label: 'equal', createdAt: before.since }])
  assert.deepEqual(f.sw.historyWindow('equal'), before)
})

it('retiring label metadata keeps other windows and places a reused label after it', () => {
  const f = fixture({ grants: 1 })
  const reader = f.store.historyReaders()[0]
  f.sw.disable({ label: 'retired' })
  f.sw.enable({ label: 'retired' })
  const { since } = f.sw.historyWindow('retired')
  f.sw.pruneHistoryLabels([])
  assert.deepEqual(f.store.historyReaders()[0], reader)
  f.clock.advance(-50_000)
  assert.ok(f.store.nextStamp() > since)
  const restarted = new PrincipalKillSwitch({ path: f.sw.path, now: f.clock.now })
  assert.ok(restarted.observeTime() >= since)
})
