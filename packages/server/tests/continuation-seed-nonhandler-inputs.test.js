/**
 * #10116 (#8866): a continued session's archived transcript goes with the first input that
 * is WRITTEN, wherever that input came from. Before #10116 only the websocket input handler
 * claimed and attached the seed; a TurnDriver turn (scheduler, orchestration, build) or a
 * daemon wake (the CI watcher, the background-stop follow-up) called the session's
 * `sendMessage` with no seed, so when one of them was the first input the transcript was
 * never delivered. Every route now goes through `sendWithContinuationSeed`.
 *
 * Production wiring: a real SessionManager whose session comes from `createSession`, the
 * real TurnDriver, `wakeSession` reached through the manager's own wake seam and the CI
 * watcher's production builder, and the real input handler for the person's later input.
 * The provider is a DockerSession on a fake exec child (as in
 * continuation-seed-attach-at-dispatch); every prompt the child receives is recorded.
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
import { TurnDriver, TurnError } from '../src/orchestration/turn-driver.js'
import { buildSessionCiWatcher } from '../src/session-ci-watcher.js'
import { wakeSession } from '../src/session-wake.js'
import { nsCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const dir = mkdtempSync(join(tmpdir(), 'chroxy-seed-nonhandler-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const WS = {}
const MARK = 'the archived question about flags'
const TIMERS = ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)) }

/** Every prompt the fake child received on stdin, in order. */
let writes = []
let holdStart = true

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
registerProvider('seed-docker-10116', SeedDockerSession)

const managers = []
const drivers = []
afterEach(() => {
  for (const d of drivers.splice(0)) d.dispose()
  for (const m of managers.splice(0)) {
    for (const [, entry] of m._sessions) entry.session.clearTimers?.()
    m.destroyAll()
  }
  writes = []
  holdStart = true
})

function seedOf(content) {
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content },
    { type: 'message', messageType: 'response', content: 'the archived answer' },
  ])
  return { ...seed, name: 'Old work', archivedAt: 99 }
}

/** A continued session owing the archived transcript; its child is held until `startChild`. */
function boot() {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: dir, stateFilePath: join(dir, `state-${Math.random().toString(36).slice(2)}.json`) })
  managers.push(mgr)
  const sid = mgr.createSession({ cwd: dir, provider: 'seed-docker-10116' })
  mgr._continuationSeeds.set(sid, { seed: seedOf(MARK), claimed: false, claimedAt: 0, token: null })
  const settles = []
  const realSettle = mgr.settleContinuationSeed.bind(mgr)
  mgr.settleContinuationSeed = (id, token, consumed) => { settles.push(consumed); return realSettle(id, token, consumed) }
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
  const driver = new TurnDriver({ sessionManager: mgr })
  drivers.push(driver)
  return {
    mgr, sid, session, sent, settles, driver,
    /** A person's input, through the real handler. */
    send: async (data, id) => { await handleSessionMessage(WS, client, { type: 'input', data, clientMessageId: id }, ctx); await settle() },
    startChild: async () => { holdStart = false; session.start(); await settle(); session.clearTimers() },
    turnEnds: async () => { session.clearTimers(); session._clearMessageState(); await settle(); session.clearTimers() },
    held: () => mgr._continuationSeeds.get(sid),
    /** A TurnDriver turn; its promise is observed so a later dispose cannot leak a rejection. */
    drive: (prompt, opts) => {
      const p = driver.driveTurn(sid, prompt, { label: 'sched', ...opts })
      const out = { settled: null }
      p.then((v) => { out.settled = { ok: v } }, (e) => { out.settled = { err: e } })
      return out
    },
  }
}

const carriesTranscript = (w) => w.includes(MARK)

describe('continuation seed: inputs that do not come through the input handler (#10116)', () => {
  it('a TurnDriver turn that is the first input written carries the transcript; a later person\'s input is plain', async () => {
    const t = boot()
    await t.startChild()
    t.drive('scheduled prompt')
    await settle()
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]), 'the driven turn carries the archived transcript')
    assert.ok(writes[0].endsWith('User request:\nscheduled prompt'), 'followed by the turn\'s own prompt')
    assert.equal(t.held(), undefined, 'consumed once written')
    assert.deepEqual(t.settles, [true])
    await t.turnEnds()
    await t.send('next', 'u1')
    assert.equal(writes.length, 2)
    assert.equal(writes[1], 'next', 'the person\'s later input is the plain text')
    assert.equal(writes.filter(carriesTranscript).length, 1, 'the transcript went once')
  })

  it('a TurnDriver turn queued while the child starts is held as plain text and flushed with the transcript', async () => {
    const t = boot()
    t.drive('scheduled prompt')
    await settle()
    assert.deepEqual(writes, [])
    assert.equal(t.session._outgoingQueue[0]?.prompt, 'scheduled prompt', 'queued as its own text')
    assert.equal(t.held()?.claimed, false, 'no claim is held while it waits')
    await t.startChild()
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nscheduled prompt'))
    assert.equal(t.held(), undefined)
  })

  it('a TurnDriver turn while another input\'s claim is open is refused retry-safe, and nothing is written', async () => {
    const t = boot()
    await t.startChild()
    Object.assign(t.held(), { claimed: true, claimedAt: Date.now(), token: 'other' })
    const turn = t.drive('scheduled prompt')
    await settle()
    assert.deepEqual(writes, [])
    assert.ok(turn.settled?.err instanceof TurnError, 'the turn ended')
    assert.equal(turn.settled.err.code, 'SEND_FAILED')
    assert.match(turn.settled.err.message, /still being delivered/)
    assert.ok(t.held(), 'the seed is still owed')
  })

  it('a session-wake (background-stop follow-up) that is the first input written carries the transcript; history shows the line', async () => {
    const t = boot()
    await t.startChild()
    const outcome = t.mgr._sendBackgroundStopFollowup(t.sid, t.session, {
      text: 'Background work stopped; continue.', messageId: 'chroxy-bg-1', stillWanted: () => true, release: () => {},
    })
    await settle()
    assert.equal(outcome, 'injected')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]), 'the wake carries the archived transcript')
    assert.ok(writes[0].endsWith('User request:\nBackground work stopped; continue.'))
    assert.equal(t.held(), undefined, 'consumed once written')
    const entry = t.mgr.getHistory(t.sid).find((e) => e.type === 'message' && e.messageType === 'user_input' && e.messageId === 'chroxy-bg-1')
    assert.equal(entry?.content, 'Background work stopped; continue.', 'history records the wake line, not the transcript')
    await t.turnEnds()
    await t.send('next', 'u1')
    assert.equal(writes[1], 'next', 'the person\'s later input is the plain text')
  })

  it('a CI wake through the watcher\'s production wiring, as the first input written, carries the transcript', async () => {
    const t = boot()
    await t.startChild()
    const watcher = buildSessionCiWatcher({ config: {}, sessionManager: t.mgr, survey: async () => null })
    const outcome = watcher._sendWake(t.sid, { prNumber: 7, verdict: 'success', counts: { total: 2, passed: 2, failed: 0 } })
    await settle()
    assert.equal(outcome, 'injected')
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]))
    assert.ok(writes[0].endsWith('User request:\nCI finished on PR #7: 2 of 2 checks passed. You did not need to poll for this.'))
    assert.equal(t.held(), undefined)
  })

  it('a turn-input wake the provider queues is held as plain text and flushed with the transcript, ahead of a later person\'s input', async () => {
    // The manager's own wake seams refuse a session that is not ready (daemonTurnRefusal),
    // so `wakeSession` is called directly here: the provider queues the wake while its
    // child starts, as it would behind any turn that wrote nothing.
    const t = boot()
    const outcome = wakeSession(t.session, 'Background work stopped; continue.', {
      turnInput: true, clientMessageId: 'chroxy-bg-2', seedSource: { sessionManager: t.mgr, sessionId: t.sid },
    })
    await settle()
    assert.equal(outcome, 'queued')
    assert.equal(t.session._outgoingQueue[0]?.prompt, 'Background work stopped; continue.', 'queued as its own line')
    assert.equal(t.held()?.claimed, false, 'no claim is held while it waits')
    await t.send('typed while starting', 'u1')
    assert.deepEqual(writes, [])
    await t.startChild()
    assert.equal(writes.length, 1)
    assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith('User request:\nBackground work stopped; continue.'))
    await t.turnEnds()
    assert.equal(writes[1], 'typed while starting', 'the person\'s input is plain')
    assert.equal(writes.filter(carriesTranscript).length, 1)
  })

  it('a wake while another input\'s claim is open is refused (seed-pending) and nothing is written', async () => {
    const t = boot()
    await t.startChild()
    Object.assign(t.held(), { claimed: true, claimedAt: Date.now(), token: 'other' })
    let released = 0
    const outcome = t.mgr._sendBackgroundStopFollowup(t.sid, t.session, {
      text: 'Background work stopped; continue.', messageId: 'chroxy-bg-3', stillWanted: () => true, release: () => { released++ },
    })
    await settle()
    assert.equal(outcome, 'seed-pending', 'the caller is told why, so it can keep the wake')
    assert.equal(released, 1, 'the caller saw the rejection')
    assert.deepEqual(writes, [])
  })
})

const ciSnapshot = (number = 7, headRefOid = 'h1') => ({
  pr: { number, headRefOid, title: 'T', url: null },
  repo: null,
  checks: { counts: { total: 2, passed: 2, failed: 0, pending: 0 } },
})
const CI_LINE = 'CI finished on PR #7: 2 of 2 checks passed. You did not need to poll for this.'

/** The CI watcher from its production builder, listening for releases and seed settles. */
function ciWatcher(mgr, sid) {
  const watcher = buildSessionCiWatcher({ config: {}, sessionManager: mgr, survey: async () => null })
  watcher._attachReleases()
  // `_fire` runs once the sweep has recorded the head it announces.
  watcher._stateFor(sid).lastFired = { number: 7, headRefOid: 'h1' }
  return watcher
}
const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }

describe('continuation seed: a wake refused because the seed cannot be claimed is kept and delivered later (#10116)', () => {
  it('a CI wake while another input\'s claim is open is parked; when that claim is returned, the wake is delivered with the transcript', async () => {
    const t = boot()
    await t.startChild()
    Object.assign(t.held(), { claimed: true, claimedAt: Date.now(), token: 'other' })
    const watcher = ciWatcher(t.mgr, t.sid)
    try {
      watcher._fire(t.sid, ciSnapshot(), 'success')
      await ticks()
      assert.deepEqual(writes, [], 'nothing sent while the claim is open')
      assert.equal(watcher._deferred.get(t.sid)?.has(7), true, 'the wake is parked')
      t.mgr.settleContinuationSeed(t.sid, 'other', false) // the other input wrote nothing
      await ticks()
      assert.equal(writes.length, 1, 'the parked wake was delivered')
      assert.ok(carriesTranscript(writes[0]) && writes[0].endsWith(`User request:\n${CI_LINE}`), 'with the transcript')
      assert.equal(t.held(), undefined, 'consumed')
      assert.equal(watcher._deferred.has(t.sid), false, 'delivered once')
    } finally {
      watcher.stop()
    }
  })

  it('a parked CI wake is delivered as the plain line once the other input consumed the seed', async () => {
    const t = boot()
    await t.startChild()
    Object.assign(t.held(), { claimed: true, claimedAt: Date.now(), token: 'other' })
    const watcher = ciWatcher(t.mgr, t.sid)
    try {
      watcher._fire(t.sid, ciSnapshot(), 'success')
      await ticks()
      assert.deepEqual(writes, [])
      t.mgr.settleContinuationSeed(t.sid, 'other', true)
      await ticks()
      assert.deepEqual(writes, [CI_LINE], 'delivered, plain')
    } finally {
      watcher.stop()
    }
  })
})

/**
 * A claude-tui stand-in. The PTY route types into it. Its sendMessage is like
 * ClaudeTuiSession's: busy from the moment the send starts, the admission reported after an
 * await (so a wake comes back `pending`), and a send while busy refused retry-safe.
 */
function fakeTui() {
  class FakeTui extends EventEmitter {
    static isClaudeTui = true
    constructor() {
      super()
      this._isBusy = false
      this.typed = []
      this.turns = []
    }

    // As in ClaudeTuiSession: a turn in progress is what `isRunning` reports.
    get isRunning() { return this._isBusy }
    writeTerminalInput(text) { this.typed.push(text); return true }
    async sendMessage(prompt, _attachments, opts = {}) {
      if (this._isBusy) {
        opts.onInputAdmission?.({ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'busy' })
        return { ok: false, reason: 'busy' }
      }
      this._isBusy = true
      await new Promise((r) => setImmediate(r))
      this._isBusy = false
      this.turns.push(String(prompt))
      opts.onInputAdmission?.({ status: 'accepted', delivery: 'dispatch_started' })
      return undefined
    }

    destroy() {}
  }
  return new FakeTui()
}

/** A continued claude-tui session owing the archived transcript, with the CI watcher on it. */
function bootTui() {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: dir, stateFilePath: join(dir, `state-${Math.random().toString(36).slice(2)}.json`) })
  managers.push(mgr)
  const session = fakeTui()
  mgr._sessions.set('tui-1', { session, name: 'TUI', cwd: dir })
  mgr._continuationSeeds.set('tui-1', { seed: seedOf(MARK), claimed: false, claimedAt: 0, token: null })
  const watcher = ciWatcher(mgr, 'tui-1')
  watchers.push(watcher)
  return {
    mgr, sid: 'tui-1', session, watcher,
    parked: () => watcher._deferred.get('tui-1')?.get(7),
    /** The claim cannot be recorded durably (`continuation_seed_unpersisted`) until the returned recover(). */
    diskFails: () => {
      const real = mgr._flushPersistConfirmedDurable
      mgr._flushPersistConfirmedDurable = () => false
      return () => { mgr._flushPersistConfirmedDurable = real }
    },
  }
}
const watchers = []
afterEach(() => {
  for (const w of watchers.splice(0)) w.stop()
  mock.timers.reset()
})
const fakeClock = () => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
/** Advance the fake clock a second at a time, letting each attempt's async send finish. */
const advance = async (ms) => { for (let t = 0; t < ms; t += 1000) { mock.timers.tick(1000); await ticks() } }
const carriesCiLine = (turn) => turn.includes(MARK) && turn.endsWith(`User request:\n${CI_LINE}`)

describe('continuation seed: claude-tui wakes (#10116)', () => {
  it('a wake while the transcript is owed goes through sendMessage with the transcript, not the PTY', async () => {
    const t = bootTui()
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    assert.deepEqual(t.session.typed, [], 'nothing typed into the PTY')
    assert.equal(t.session.turns.length, 1)
    assert.ok(carriesCiLine(t.session.turns[0]))
    assert.equal(t.mgr._continuationSeeds.has(t.sid), false, 'consumed')
  })
})

describe('continuation seed: the bounded retry of a parked CI wake (#10116)', () => {
  it('a wake whose claim could not be recorded is delivered by the retry once the disk recovers, with no other input; a busy session only delays it', async () => {
    fakeClock()
    const t = bootTui()
    const recover = t.diskFails()
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    assert.ok(t.parked()?.retry, 'parked with the retry')
    await advance(15_000)
    assert.equal(t.session.turns.length, 0, 'the first retry is refused too')
    recover()
    t.session._isBusy = true
    await advance(30_000)
    assert.equal(t.session.turns.length, 0, 'the session was busy')
    assert.ok(t.parked(), 'still parked')
    t.session._isBusy = false
    await advance(60_000)
    assert.equal(t.session.turns.length, 1, 'delivered')
    assert.ok(carriesCiLine(t.session.turns[0]), 'with the transcript')
    assert.equal(t.parked(), undefined, 'no longer parked')
    await advance(35 * 60_000)
    assert.equal(t.session.turns.length, 1, 'delivered once')
    assert.deepEqual(t.session.typed, [])
  })

  it('a claim that is never settled expires; the retry then delivers the plain line', async () => {
    fakeClock()
    const t = bootTui()
    Object.assign(t.mgr._continuationSeeds.get(t.sid), { claimed: true, claimedAt: Date.now(), token: 'other' })
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    assert.ok(t.parked())
    await advance(7 * 60_000)
    assert.deepEqual(t.session.typed, [`${CI_LINE}\r`], 'typed once the stale claim counted as consumed')
    assert.equal(t.parked(), undefined)
  })

  it('an older head\'s refusal does not replace the wake parked for a newer head', async () => {
    const t = bootTui()
    Object.assign(t.mgr._continuationSeeds.get(t.sid), { claimed: true, claimedAt: Date.now(), token: 'other' })
    t.watcher._fire(t.sid, ciSnapshot(7, 'h1'), 'success')
    await ticks()
    const older = t.parked().event
    t.watcher._stateFor(t.sid).lastFired = { number: 7, headRefOid: 'h2' }
    t.watcher._fire(t.sid, ciSnapshot(7, 'h2'), 'success')
    await ticks()
    assert.equal(t.parked().event.headRefOid, 'h2')
    // A late refusal of the h1 wake (one that queued, refused at its flush) arrives now.
    t.watcher._parkSeedWake(t.sid, older)
    assert.equal(t.parked().event.headRefOid, 'h2', 'the newer head stays parked')
    t.mgr.settleContinuationSeed(t.sid, 'other', false)
    await ticks()
    assert.equal(t.session.turns.length, 1, 'one wake delivered')
    assert.ok(t.session.turns[0].includes(MARK))
  })

  it('gives up after 30 minutes and drops the wake', async () => {
    fakeClock()
    const t = bootTui()
    t.diskFails()
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    const { retry } = t.parked()
    await advance(31 * 60_000)
    assert.equal(t.parked(), undefined)
    assert.equal(retry.finished, true)
    assert.equal(t.session.turns.length, 0)
  })

  it('stopping the watcher cancels the retry', async () => {
    fakeClock()
    const t = bootTui()
    t.diskFails()
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    const { retry } = t.parked()
    t.watcher.stop()
    assert.equal(retry.finished, true)
    assert.equal(t.watcher._deferred.size, 0)
  })

  const pendingSnapshot = (headRefOid) => ({
    pr: { number: 7, headRefOid, title: 'T', url: null },
    repo: null,
    checks: { counts: { total: 2, passed: 0, failed: 0, pending: 2 } },
  })

  it('a late seed refusal for a head whose successor is already running parks nothing', async () => {
    const t = bootTui()
    Object.assign(t.mgr._continuationSeeds.get(t.sid), { claimed: true, claimedAt: Date.now(), token: 'other' })
    t.watcher._fire(t.sid, ciSnapshot(7, 'h1'), 'success')
    await ticks()
    const h1 = t.parked().event
    assert.equal(t.watcher._reconcile(t.sid, pendingSnapshot('h2')), 'armed', 'premise: h2 is running')
    // A late refusal of the h1 wake (one that queued, refused at its flush) arrives now.
    t.watcher._parkSeedWake(t.sid, h1)
    assert.equal(t.parked(), undefined, 'the stale h1 wake is not parked again')
    t.mgr.settleContinuationSeed(t.sid, 'other', false)
    await ticks()
    assert.deepEqual(t.session.turns, [], 'nothing delivered for h1')
  })

  it('a retry tick for a head whose successor is already running drops it, undelivered', async () => {
    fakeClock()
    const t = bootTui()
    const recover = t.diskFails()
    t.watcher._fire(t.sid, ciSnapshot(7, 'h1'), 'success')
    await ticks()
    assert.ok(t.parked()?.retry)
    // A dashboard survey sees h2 running (it arms h2 and leaves the parked wake alone).
    assert.equal(t.watcher._reconcile(t.sid, pendingSnapshot('h2'), { fire: false }), 'armed')
    recover()
    await advance(15_000)
    assert.deepEqual(t.session.turns, [], 'nothing delivered for h1')
    assert.equal(t.parked(), undefined, 'dropped')
  })

  it('a parked wake whose session becomes driven goes to the release path: delivered once on release, even after 30 minutes', async () => {
    fakeClock()
    const t = bootTui()
    const recover = t.diskFails()
    t.watcher._fire(t.sid, ciSnapshot(), 'success')
    await ticks()
    assert.ok(t.parked()?.retry)
    let driven = true
    const realRefusal = t.mgr.daemonTurnRefusal.bind(t.mgr)
    t.mgr.daemonTurnRefusal = (...a) => (driven ? 'orchestrated' : realRefusal(...a))
    await advance(31 * 60_000)
    assert.ok(t.parked(), 'still owed after the retry\'s 30 minutes')
    assert.equal(t.parked().retry, undefined, 'handed to the release path, its retry ended')
    recover()
    driven = false
    t.mgr.emit('turn_driven_released', { sessionId: t.sid })
    await ticks()
    assert.equal(t.session.turns.length, 1, 'delivered once')
    assert.ok(carriesCiLine(t.session.turns[0]))
    await advance(10 * 60_000)
    assert.equal(t.session.turns.length, 1)
  })
})
