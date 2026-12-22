import { test } from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession } from '../src/base-session.js'
import { registerProvider } from '../src/providers.js'
import { startSessionSignalRelay } from '../src/notifications/session-signal-relay.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
class ReviewProvider extends BaseSession {
  static get capabilities() { return { resume: true } }
  start() {}
  sendMessage() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
  destroy() { this._destroyPendingBackgroundShells(); this.removeAllListeners() }
}
declareUnknownCustomization(ReviewProvider)
registerProvider('test-review-8854-persistence', ReviewProvider)
class RejectingRestoreProvider extends ReviewProvider {
  async start() {
    await Promise.resolve()
    this.emit('error', { recoverable: false, message: 'Fixture restore failed' })
    throw new Error('Fixture restore failed')
  }
}
declareUnknownCustomization(RejectingRestoreProvider)
registerProvider('test-relay-rejecting-restore', RejectingRestoreProvider)
class DeferredRestoreProvider extends ReviewProvider {
  static get customEvents() { return ['respawn_exhausted'] }
  get defersStartupReady() { return true }
  async start() {}
}
declareUnknownCustomization(DeferredRestoreProvider)
registerProvider('test-relay-deferred-restore', DeferredRestoreProvider)

test('daemon boot removes old blockers and emits zero notices for restored blocked sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'relay-boot-replay-'))
  const stateFilePath = join(root, 'state.json')
  const directory = join(root, 'relay')
  const managers = []
  const deliveries = []
  const startDaemon = () => {
    const manager = new SessionManager({ skipPreflight: true, stateFilePath })
    const relay = startSessionSignalRelay({
      config: { enabled: true, claudeDelivery: 'gmail', gmailSender: 'relay.fixture@gmail.com', gmailRecipient: 'relay.fixture@gmail.com' },
      directory,
      sessionManager: manager,
      getPushManager: () => null,
      logger: { warn() {} },
      makeGmailSender: () => async (_id, notice) => {
        deliveries.push(notice.state)
        return { outcome: 'accepted' }
      },
    })
    managers.push({ manager, relay })
    return { manager, relay }
  }
  t.after(() => {
    for (const { manager, relay } of managers.reverse()) {
      relay.stop()
      manager.destroyAll()
    }
    rmSync(root, { recursive: true, force: true })
  })

  const first = startDaemon()
  const ids = Array.from({ length: 5 }, () => first.manager.createSession({
    cwd: root, provider: 'test-review-8854-persistence',
  }))
  for (const id of ids) first.manager.setDeclaredStatus(id, { state: 'blocked', summary: 'Waiting' })
  first.relay.stop()
  first.manager.destroyAll()
  assert.equal(readdirSync(join(directory, 'outbox')).length, 5)

  const saved = JSON.parse(readFileSync(stateFilePath, 'utf8'))
  for (const entry of saved.sessions) {
    entry.provider = ids.slice(0, 3).includes(entry.id) ? 'test-relay-rejecting-restore' : 'test-relay-deferred-restore'
  }
  writeFileSync(stateFilePath, JSON.stringify(saved))
  const { manager } = startDaemon()
  manager.restoreState()
  await setImmediate()
  assert.equal(manager.getFailedRestores().length, 3, 'boot errors stay visible for recovery')
  assert.equal(manager.getSession(ids[3]).declaredStatus.state, 'blocked')
  const deferred = manager.getSession(ids[4])
  assert.equal(deferred._starting, false, 'the deferred provider already resolved start()')
  deferred.session.emit('ready', {}, { startupConfirmed: false })
  deferred.session.emit('respawn_exhausted', { reason: 'Fixture failure before ready' })
  await setImmediate()
  assert.deepEqual(deliveries, [])
  assert.deepEqual(readdirSync(join(directory, 'outbox')), [])
  assert.equal(existsSync(join(directory, 'codex-indy')), false)

  manager.setDeclaredStatus(ids[3], { state: 'done', summary: 'Replayed marker' }, 'marker')
  await setImmediate()
  assert.deepEqual(deliveries, [], 'provider status during boot is not live')
  manager.setDeclaredStatus(ids[3], { state: 'blocked', summary: 'Operator decision', decision: 'Pick a route' }, 'api')
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris'], 'an explicit API change can notify before provider readiness')
  manager.getSession(ids[3]).session.emit('ready', {})
  manager.setDeclaredStatus(ids[3], { state: 'running', summary: 'Retrying', decision: 'none' })
  manager.setDeclaredStatus(ids[3], { state: 'blocked', summary: 'A new blocker' })
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris', 'blocked'], 'a fresh live change still sends')
  assert.equal((await manager.retryFailedRestore(ids[0])).ok, false)
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris', 'blocked', 'blocked'], 'an explicit failed retry is a live incident')
})

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'declared-status-state-'))
  const managers = []
  function manager(name) {
    const sm = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, `${name}.json`) })
    managers.push(sm)
    return sm
  }
  const sm = manager('first')
  const id = sm.createSession({ cwd: dir, provider: 'test-review-8854-persistence' })
  sm.getSession(id).session.setActivitySessionId(id)
  const set = (m, decision, summary = decision) => m.setDeclaredStatus(id, { state: 'blocked', summary, decision })
  function restore() {
    sm.serializeState()
    const restored = manager('second')
    writeFileSync(join(dir, 'second.json'), readFileSync(join(dir, 'first.json')))
    restored.restoreState()
    assert.ok(restored.getSession(id), 'real boot restore retains session id')
    restored.getSession(id).session.setActivitySessionId(id)
    return restored
  }
  return { sm, id, set, restore, close() { for (const m of managers) m.destroyAll(); rmSync(dir, { recursive: true, force: true }) } }
}

test('real boot restore keeps name provenance and seeds status without a new declaration', () => {
  const h = harness()
  try {
    h.sm.renameSession(h.id, 'Release helper')
    const created = []
    h.sm.on('session_event', event => { if (event.event === 'session_status') created.push(event) })
    h.set(h.sm, 'Choose target')
    assert.equal(created.length, 1)
    assert.equal(created[0].liveDeclaration, true)
    const restored = h.restore()
    assert.equal(restored.getSession(h.id).nameOrigin, 'explicit')
    assert.equal(restored.getSession(h.id).name, 'Release helper')
    assert.equal(restored.getSession(h.id).declaredStatus.updatedAt, created[0].data.declaredStatus.updatedAt)
    const declarations = []
    restored.on('session_event', event => { if (event.event === 'session_status') declarations.push(event) })
    h.set(restored, 'Choose target')
    assert.deepEqual(declarations, [])
  } finally { h.close() }
})

test('a prompt label stays classified across disk restore', () => {
  const h = harness()
  try {
    const original = h.sm.getSession(h.id)
    original.name = 'New Session'
    h.sm.recordUserInput(h.id, 'First synthetic prompt')
    assert.equal(original.name, 'First synthetic prompt')
    assert.equal(original.nameOrigin, 'prompt')
    assert.equal(h.restore().getSession(h.id).nameOrigin, 'prompt')
  } finally { h.close() }
})

test('the manager forwards live provider restart signals without treating ready as restart', () => {
  const h = harness()
  try {
    const events = []
    const { session } = h.sm.getSession(h.id)
    h.sm.on('session_provider_restarting', event => events.push(event))
    session.emit('ready', {})
    assert.deepEqual(events, [])
    session.emit('provider_restarting')
    assert.deepEqual(events, [{ sessionId: h.id }])
  } finally { h.close() }
})

test('retained decision keeps original lifetime start through real disk restore', () => {
  const h = harness(); const now = Date.now; let clock = 1800000000000; Date.now = () => clock
  try {
    h.set(h.sm, 'Pick target')
    const before = h.sm.getSession(h.id).session.getActivitySnapshot().entries[0]
    clock += 1000
    h.sm.setDeclaredStatus(h.id, { state: 'running', summary: 'Still checking' })
    const restored = h.restore()
    const after = restored.getSession(h.id).session.getActivitySnapshot().entries[0]
    console.log('retained lifetime', { before: before.startedAt, after: after.startedAt })
    assert.equal(after.startedAt, before.startedAt)
  } finally { Date.now = now; h.close() }
})
test('same-clock pending-clear-pending retains epoch through disk restore and rejects delayed old end', () => {
  const h = harness(); const now = Date.now; Date.now = () => 1800000000000
  try {
    const session = h.sm.getSession(h.id).session
    const deltas = []; session.on('activity_delta', d => deltas.push(d))
    h.set(h.sm, 'First')
    h.set(h.sm, 'none')
    const oldEnd = deltas.find(d => d.op === 'ended')
    assert.ok(oldEnd)
    h.set(h.sm, 'Second')
    const before = session.getActivitySnapshot().entries[0]
    assert.ok(before.startedAt > oldEnd.entry.endedAt, 'positive control: live epoch is newer')
    const restored = h.restore()
    const snapshot = restored.getSession(h.id).session.getActivitySnapshot()
    assert.equal(snapshot.entries[0].startedAt, before.startedAt, 'restored lifetime keeps the reducer identity')
    assert.ok(snapshot.entries[0].startedAt > oldEnd.entry.endedAt, 'delayed old end remains older than the restored lifetime')
  } finally { Date.now = now; h.close() }
})
test('clear then restart preserves ended lifetime fence for the next decision', () => {
  const h = harness(); const now = Date.now; Date.now = () => 1800000000000
  try {
    h.set(h.sm, 'First'); h.set(h.sm, 'none')
    const restored = h.restore()
    h.set(restored, 'Second')
    const start = restored.getSession(h.id).session.getActivitySnapshot().entries[0].startedAt
    console.log('clear/restart/new', { start, oldEnded: Date.now() })
    assert.ok(start > Date.now(), 'new lifetime must advance beyond pre-restart endedAt')
  } finally { Date.now = now; h.close() }
})
test('failed restore retry retains decision on real recovery recipe', async () => {
  const h = harness()
  try {
    h.set(h.sm, 'First'); h.set(h.sm, 'none'); h.set(h.sm, 'Choose recovery target')
    const originalStart = h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].startedAt
    const saved = h.sm.serializeState().sessions[0]
    h.sm._sessions.delete(h.id)
    h.sm._failedRestores.set(h.id, { saved, error: new Error('temporary start failure') })
    const result = await h.sm.retryFailedRestore(h.id)
    assert.equal(result.ok, true)
    assert.equal(h.sm.getSession(h.id).declaredStatus.decision, 'Choose recovery target')
    assert.equal(h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].label, 'Choose recovery target')
    assert.equal(h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].startedAt, originalStart)
  } finally { h.close() }
})
test('archive native restore retains decision on real recovery recipe', async () => {
  const h = harness()
  try {
    h.sm._claudeTranscriptExists = () => true
    h.sm.getSession(h.id).session.resumeSessionId = 'review-conversation'
    h.set(h.sm, 'First'); h.set(h.sm, 'none'); h.set(h.sm, 'Choose archive target')
    const originalStart = h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].startedAt
    h.sm._history.setHistory(h.id, [{ type: 'message', messageType: 'user_input', content: 'review archive conversation' }])
    h.sm.destroySession(h.id)
    await h.sm.whenArchiveIdle()
    const row = h.sm.listArchivedSessions().sessions.find(row => row.sessionId === h.id)
    assert.ok(row)
    const result = await h.sm.restoreArchivedSession(row.archiveId, 'native')
    assert.equal(result.ok, true)
    assert.equal(h.sm.getSession(h.id).declaredStatus.decision, 'Choose archive target')
    assert.equal(h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].label, 'Choose archive target')
    assert.equal(h.sm.getSession(h.id).session.getActivitySnapshot().entries[0].startedAt, originalStart)
  } finally { h.close() }
})

// Child startup (Node boot + sandbox setup + module graph) scales with host load, so it
// gets its own generous budget. The post-signal budget covers only what is under test.
const CHILD_STARTUP_BUDGET_MS = 30000
const CHILD_EXIT_BUDGET_MS = 5000

async function writeThenCrash(dir, mode = 'kill') {
  const child = spawn(process.execPath, ['--import', './tests/_setup.mjs', '--experimental-test-module-mocks', fileURLToPath(new URL('./fixtures/declared-status-crash-writer.mjs', import.meta.url)), dir, mode], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = '', startupTimer, exitTimer
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192) })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const ready = new Promise((resolve) => child.on('message', (message) => {
    if (message?.type === 'declared-state-ready') resolve()
  }))
  const startupDeadline = new Promise((_, reject) => { startupTimer = setTimeout(() => reject(new Error(`Crash writer never became ready within ${CHILD_STARTUP_BUDGET_MS} ms`)), CHILD_STARTUP_BUDGET_MS) })
  try {
    await Promise.race([ready, exited.then(() => { throw new Error(`Child exited before state ready: ${stderr}`) }), startupDeadline])
    clearTimeout(startupTimer)
    const saved = JSON.parse(readFileSync(join(dir, 'crash.json'), 'utf8')).sessions[0]
    assert.equal(saved.declaredStatus.decision, 'Pick crash target', 'readiness must follow successful persistence')
    if (mode === 'graceful') child.send('finish-gracefully')
    else assert.equal(child.kill('SIGKILL'), true, 'parent must actually issue the abrupt termination')
    const exitDeadline = new Promise((_, reject) => { exitTimer = setTimeout(() => reject(new Error(`Crash writer did not exit within ${CHILD_EXIT_BUDGET_MS} ms of the signal`)), CHILD_EXIT_BUDGET_MS) })
    const exit = await Promise.race([exited, exitDeadline])
    assert.equal(exit.signal, 'SIGKILL', 'recovery proof requires parent-triggered SIGKILL')
    assert.equal(existsSync(join(dir, 'graceful-exit')), false, 'no shutdown cleanup may run')
    return saved
  } finally {
    clearTimeout(startupTimer)
    clearTimeout(exitTimer)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      let cleanupTimer
      try {
        await Promise.race([exited, new Promise((_, reject) => {
          cleanupTimer = setTimeout(() => reject(new Error('Crash writer did not exit after cleanup kill')), 2000)
        })])
      } finally { clearTimeout(cleanupTimer) }
    }
  }
}

test('abrupt parent SIGKILL after ready then boot restore keeps persisted decision without shutdown cleanup', { timeout: 45000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'declared-status-crash-'))
  let sm
  try {
    const saved = await writeThenCrash(dir)
    sm = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, 'crash.json') })
    sm.restoreState()
    assert.equal(sm.getSession(saved.id).declaredStatus.decision, 'Pick crash target')
    assert.equal(sm.getSession(saved.id).session.getActivitySnapshot().entries[0].label, 'Pick crash target')
    assert.equal(sm.getSession(saved.id).session.getActivitySnapshot().entries[0].startedAt, saved.decisionActivity.startedAt)
    assert.ok(saved.decisionActivity.startedAt > saved.decisionActivity.endedAt)
  } finally { sm?.destroyAll(); rmSync(dir, { recursive: true, force: true }) }
})

test('crash recovery proof rejects a child exiting before persistence readiness', { timeout: 45000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'declared-status-early-exit-'))
  try {
    await assert.rejects(writeThenCrash(dir, 'exit-before-ready'), /Child exited before state ready/)
    assert.equal(existsSync(join(dir, 'crash.json')), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('crash recovery proof rejects graceful shutdown after persistence readiness', { timeout: 45000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'declared-status-graceful-'))
  try {
    await assert.rejects(writeThenCrash(dir, 'graceful'), /requires parent-triggered SIGKILL/)
    assert.equal(existsSync(join(dir, 'graceful-exit')), true, 'negative control actually ran exit cleanup')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


test('reordered semantic status fields do not emit a duplicate or advance updatedAt', () => {
  const h = harness()
  try {
    h.set(h.sm, 'Keep')
    const entry = h.sm.getSession(h.id)
    entry.declaredStatus = Object.fromEntries(Object.entries(entry.declaredStatus).reverse())
    const previous = entry.declaredStatus.updatedAt
    let changes = 0
    h.sm.on('session_event', ({ event }) => { if (event === 'session_status') changes++ })
    const next = h.sm.setDeclaredStatus(h.id, { decision: 'Keep', summary: 'Keep', state: 'blocked' })
    assert.equal(changes, 0)
    assert.equal(next.updatedAt, previous)
  } finally { h.close() }
})
