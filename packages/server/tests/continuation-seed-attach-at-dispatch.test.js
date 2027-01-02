/**
 * #10103 (#8866): a continued session's archived transcript goes with the input that is
 * WRITTEN first. Input that arrives while the claude-cli child is starting waits in the
 * outgoing queue; it is held there as the user's own text, holds no claim on the seed, and
 * its flush claims the seed (durably, before the write) and writes it with the input.
 *
 * Production wiring end to end: the real input handler, a real SessionManager whose session
 * comes from `createSession` (so its events reach the manager's persistence wiring), and a
 * DockerSession with a fake exec child. What "reaches disk" is what the manager's own
 * persistence calls write, captured by an in-memory sink in place of the file; a restart is
 * a new manager restoring from that sink.
 */
import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { SessionManager } from '../src/session-manager.js'
import { DockerSession } from '../src/docker-session.js'
import { registerProvider } from '../src/providers.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { nsCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const dir = mkdtempSync(join(tmpdir(), 'chroxy-seed-dispatch-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const WS = {}
const MARK = 'the archived question about flags'
const TIMERS = ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)) }

/** Every prompt the fake child received on stdin, in order, across every session. */
let writes = []
let holdStart = true

/** A DockerSession on a fake exec child; `start()` is held until the test lets it run. */
class SeedDockerSession extends DockerSession {
  constructor(opts = {}) {
    super({ ...opts, cwd: dir })
    this._containerId = 'abcdef0123456789'
    this.on('error', () => {})
    this._spawnDocker = () => {
      const c = new EventEmitter()
      c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
      c.pid = undefined; c.kill = () => {}
      c.stdin.on('data', (d) => writes.push(JSON.parse(String(d)).message.content.map((b) => b.text).join('')))
      return c
    }
  }

  start() {
    if (holdStart) return undefined
    return super.start()
  }

  clearTimers() { for (const k of TIMERS) { if (this[k]) { clearTimeout(this[k]); this[k] = null } } }
}
declareUnknownCustomization(SeedDockerSession)
registerProvider('seed-docker-10103', SeedDockerSession)

/**
 * The persistence sink: the manager's own write calls (sync and async) land here as the
 * JSON a state file would hold. `failDurable` makes the next durable writes throw, as a
 * full disk would.
 */
function memoryDisk() {
  return { state: null, writes: 0, failDurable: false, durable: [] }
}
function attachDisk(mgr, disk) {
  const p = mgr._persistence
  const land = (state) => { disk.state = JSON.parse(JSON.stringify(state)); disk.writes++ }
  p.serializeState = (state, { durable = false } = {}) => {
    p.lastDurabilityUnconfirmed = null
    if (durable && disk.failDurable) throw new Error('ENOSPC: no space left on device')
    land(state)
    if (durable) disk.durable.push(JSON.parse(JSON.stringify(state)))
    return Object.defineProperty(state, 'done', { value: Promise.resolve({ result: 'published' }) })
  }
  p.writeStateAsync = async (state) => { land(state); return { written: true } }
  p.restoreState = () => (disk.state ? JSON.parse(JSON.stringify(disk.state)) : null)
  return mgr
}

const managers = []
afterEach(() => {
  for (const m of managers.splice(0)) {
    for (const [, entry] of m._sessions) entry.session.clearTimers?.()
    m.destroyAll()
  }
  writes = []
  holdStart = true
})

function newManager(disk) {
  const mgr = attachDisk(new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: dir, stateFilePath: join(dir, 'unused.json') }), disk)
  managers.push(mgr)
  return mgr
}

function seedOf(content) {
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content },
    { type: 'message', messageType: 'response', content: 'the archived answer' },
  ])
  return { ...seed, name: 'Old work', archivedAt: 99 }
}

/** A continued session whose child has not started, owing the archived transcript. */
function boot({ seedContent = MARK } = {}) {
  const disk = memoryDisk()
  const mgr = newManager(disk)
  const sid = mgr.createSession({ cwd: dir, provider: 'seed-docker-10103' })
  mgr._continuationSeeds.set(sid, { seed: seedOf(seedContent), claimed: false, claimedAt: 0, token: null })
  return wire({ disk, mgr, sid })
}

function wire({ disk, mgr, sid }) {
  const sent = []
  const ctx = nsCtx({
    sessionManager: mgr,
    send: mock.fn((_ws, m) => sent.push(m)),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    updatePrimary: mock.fn(),
    getPrimary: mock.fn(),
    checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
    permissionSessionMap: new Map(),
    questionSessionMap: new Map(),
    pendingPermissions: new Map(),
    clients: new Map(),
  })
  const client = { id: 'c1', activeSessionId: sid, clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
  const session = mgr._sessions.get(sid).session
  return {
    disk, mgr, sid, session, sent,
    send: async (data, id) => { await handleSessionMessage(WS, client, { type: 'input', data, clientMessageId: id }, ctx); await settle() },
    /** Let the held start run (the child comes up and the warmup drains the queue). */
    startChild: async () => { holdStart = false; session.start(); await settle(); session.clearTimers() },
    turnEnds: async () => { session.clearTimers(); session._clearMessageState(); await settle(); session.clearTimers() },
    saved: () => disk.state.sessions.find((s) => s.id === sid),
    held: () => mgr._continuationSeeds.get(sid),
    userEntry: (id) => mgr.getHistory(sid).find((e) => e.type === 'message' && e.messageType === 'user_input' && e.messageId === id),
  }
}

/** A restart: a new manager restoring from what reached the sink. */
function restart(t) {
  const mgr = newManager(t.disk)
  const sid = mgr.restoreState()
  assert.ok(sid, 'restored')
  return wire({ disk: t.disk, mgr, sid })
}

const carriesTranscript = (w, mark = MARK) => w.includes(mark)

describe('continuation seed: attached when the input is written, not when it is queued (#10103)', () => {
  it('a normal continued first send (child up, idle) carries the transcript exactly once', async () => {
    const t = boot()
    await t.startChild()
    await t.send('first', 'u1')
    await t.turnEnds()
    await t.send('second', 'u2')
    assert.equal(writes.length, 2)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nfirst'))
    assert.equal(carriesTranscript(writes[1]), false, 'used once')
    assert.equal(writes[1], 'second')
    assert.equal(t.held(), undefined)
    assert.equal(t.saved().continuationSeed, undefined, 'the consumed seed is gone from disk')
  })

  it('startup input is queued as the user\'s text with no claim; the flush writes it with the transcript', async () => {
    const t = boot()
    await t.send('first', 'u1')
    assert.deepEqual(writes, [])
    assert.equal(t.held()?.claimed, false, 'no claim is held while it waits')
    assert.deepEqual(t.saved().pendingFollowUps, [{ id: 'u1', text: 'first' }], 'on disk: the user\'s own text')
    assert.equal(t.saved().continuationSeed.claimed, undefined, 'on disk: the seed is still owed')
    assert.deepEqual(t.disk.durable.map(state => !!state.sessions[0].continuationSeed?.claimed), [true, false], 'startup input claims, then returns the unused seed when the provider queues it')
    await t.startChild()
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nfirst'))
    assert.equal(t.held(), undefined, 'consumed once written')
    assert.equal(t.saved().continuationSeed, undefined)
  })

  it('a restart with the startup input still queued reports it "Not sent" with the user\'s text, and the seed is still owed', async () => {
    const t = boot()
    await t.send('first', 'u1')
    await t.mgr._persistence.whenIdle?.()
    const after = restart(t)
    const entry = after.userEntry('u1')
    assert.ok(entry?.notSentReason, 'reported not sent')
    assert.equal(entry.content, 'first', 'with what the user typed, not the transcript')
    assert.equal(after.held()?.claimed, false, 'the seed survived the restart, unclaimed')
    await after.startChild()
    await after.send('again', 'u2')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nagain'), 'the next input carries the transcript')
  })

  it('a long transcript (over 4,000 characters) never displaces the request in what is persisted', async () => {
    const longMark = `${MARK} ${'x'.repeat(6000)}`
    const t = boot({ seedContent: longMark })
    const request = 'please refactor the flag parser'
    await t.send(request, 'u1')
    assert.deepEqual(t.saved().pendingFollowUps, [{ id: 'u1', text: request }])
    assert.equal(t.userEntry('u1').content, request)
    await t.startChild()
    assert.ok(carriesTranscript(writes[0], 'xxxxxxxxxx') && writes[0].endsWith(`User request:\n${request}`), 'the write still carries it')
  })

  it('a seed that cannot be recorded durably at the flush refuses the queued sends, explained once; the seed stays owed and the next input carries it', async () => {
    const t = boot()
    const errors = []
    t.session.on('error', (e) => errors.push(e))
    await t.send('first', 'u1')
    await t.send('second', 'u2')
    await t.send('third', 'u3')
    t.disk.failDurable = true
    await t.startChild()
    t.disk.failDurable = false
    assert.deepEqual(writes, [], 'not written without a durable in-flight record')
    for (const id of ['u1', 'u2', 'u3']) {
      assert.ok(t.userEntry(id).notSentReason, `${id} reported not sent`)
      const ack = t.sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === id).at(-1)
      assert.equal(ack?.status, 'rejected')
      assert.equal(ack?.reason, 'continuation_seed_unpersisted')
    }
    assert.deepEqual(errors.map((e) => e.code), ['continuation_seed_unpersisted'], 'one session error says why, for all three')
    assert.match(errors[0].message, /state file was not written/)
    assert.equal(t.held()?.claimed, false, 'still owed')
    await t.send('next', 'u2')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nnext'))
  })

  it('Stop drops the queued first input; the next delivered input carries the transcript', async () => {
    const t = boot()
    await t.send('first', 'u1')
    t.session.interrupt()
    await t.startChild()
    assert.deepEqual(writes, [], 'the stopped input is never written')
    await t.send('next', 'u2')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nnext'))
  })

  it('cancel_queued drops the queued first input; the next delivered input carries the transcript', async () => {
    const t = boot()
    await t.send('first', 'u1')
    assert.equal(t.session.cancelQueuedMessage('u1'), true)
    await t.startChild()
    await t.send('next', 'u2')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nnext'))
  })

  it('a second input while the first is queued is accepted and queued behind it; only the first carries the transcript', async () => {
    const t = boot()
    await t.send('first', 'u1')
    await t.send('second', 'u2')
    const ack = t.sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === 'u2').at(-1)
    assert.equal(ack?.status, 'queued', 'not refused')
    await t.startChild()
    await t.turnEnds()
    assert.equal(writes.length, 2)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nfirst'))
    assert.equal(writes[1], 'second')
  })

  it('an item whose child went away in the dispatch tick is put back as the user\'s text, and the seed is owed again', async () => {
    const t = boot()
    await t.send('first', 'u1')
    const realClaim = t.mgr.claimContinuationSeed.bind(t.mgr)
    t.mgr.claimContinuationSeed = (id) => {
      const claim = realClaim(id)
      t.session._processReady = false // the child is gone when the deferred send runs
      return claim
    }
    await t.startChild()
    t.mgr.claimContinuationSeed = realClaim
    assert.deepEqual(writes, [])
    assert.deepEqual(t.session._outgoingQueue.map((i) => i.prompt), ['first'], 'back at the front, plain')
    assert.equal(t.held()?.claimed, false, 'the flush\'s claim was returned')
    await t.mgr._persistence.whenIdle?.()
    assert.deepEqual(t.saved().pendingFollowUps, [{ id: 'u1', text: 'first' }])
    t.session._processReady = true
    t.session._drainQueueOnReady()
    await settle()
    t.session.clearTimers()
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nfirst'))
  })

  it('a flushed send that ends without reporting any outcome returns the claim; the next input carries the transcript', async () => {
    const t = boot()
    await t.send('first', 'u1')
    const realSend = t.session.sendMessage.bind(t.session)
    let dropped = 0
    t.session.sendMessage = (prompt, attachments, opts) => {
      if (opts?.clientMessageId === 'u1') { dropped++; return Promise.resolve() } // no admission, nothing written
      return realSend(prompt, attachments, opts)
    }
    await t.startChild()
    assert.equal(dropped, 1, 'premise: the flush handed u1 over')
    assert.equal(t.held()?.claimed, false, 'the claim came back')
    await t.send('next', 'u2')
    const ack = t.sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === 'u2').at(-1)
    assert.notEqual(ack?.reason, 'continuation_seed_pending')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nnext'))
  })

  it('a latching start failure, then another input: the child restarts and the transcript is delivered first', async () => {
    const t = boot()
    await t.send('first', 'u1')
    holdStart = false
    t.session._refuseSpawn(Object.assign(new Error('gate refused'), { code: 'GATE' }), { error: () => {} })
    assert.ok(t.session._spawnRefusal, 'latched: nothing will start the child on its own')
    let starts = 0
    const realStart = t.session.start.bind(t.session)
    t.session.start = () => { starts++; return realStart() }
    await t.send('second', 'u2')
    t.session.clearTimers()
    assert.ok(starts >= 1, 'the input revived the child')
    assert.ok(writes.length >= 1, 'something was written')
    assert.ok(carriesTranscript(writes[0]), 'the first write carries the transcript')
    const acks = t.sent.filter((m) => m.type === 'input_ack').map((m) => [m.clientMessageId, m.status])
    assert.deepEqual(acks, [['u1', 'queued'], ['u2', 'queued'], ['u1', 'accepted']], 'the second input is not refused')
    assert.ok(writes[0].endsWith('User request:\nfirst'), 'the older input, written first with the transcript')
    assert.equal(writes.filter((w) => carriesTranscript(w)).length, 1)
  })
})
