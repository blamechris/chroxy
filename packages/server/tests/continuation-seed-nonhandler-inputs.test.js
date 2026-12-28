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

/** A claude-tui stand-in: the PTY route types into it; its sendMessage records a turn. */
function fakeTui() {
  class FakeTui extends EventEmitter {
    static isClaudeTui = true
    constructor() {
      super()
      this.isRunning = false
      this.typed = []
      this.turns = []
    }

    writeTerminalInput(text) { this.typed.push(text); return true }
    sendMessage(prompt, _attachments, opts = {}) {
      this.turns.push(String(prompt))
      opts.onInputAdmission?.({ status: 'accepted', delivery: 'dispatch_started' })
      return Promise.resolve()
    }

    destroy() {}
  }
  return new FakeTui()
}

function bootTui() {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: dir, stateFilePath: join(dir, `state-${Math.random().toString(36).slice(2)}.json`) })
  managers.push(mgr)
  const session = fakeTui()
  mgr._sessions.set('tui-1', { session, name: 'TUI', cwd: dir })
  mgr._continuationSeeds.set('tui-1', { seed: seedOf(MARK), claimed: false, claimedAt: 0, token: null })
  const ctx = nsCtx({
    sessionManager: mgr,
    send: mock.fn(),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    updatePrimary: mock.fn(),
    getPrimary: mock.fn(),
    claimPrimary: mock.fn(() => ({})),
    checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
    permissionSessionMap: new Map(),
    questionSessionMap: new Map(),
    pendingPermissions: new Map(),
    clients: new Map(),
  })
  const client = { id: 'c1', activeSessionId: 'tui-1', clientCapabilities: new Set(['input_context_v1']) }
  return {
    mgr, sid: 'tui-1', session,
    typeInPane: (data) => handleSessionMessage(WS, client, { type: 'terminal_input', sessionId: 'tui-1', data }, ctx),
  }
}

describe('continuation seed: claude-tui wakes (#10116)', () => {
  it('a wake while the transcript is owed goes through sendMessage with the transcript, not the PTY', async () => {
    const t = bootTui()
    const watcher = ciWatcher(t.mgr, t.sid)
    try {
      watcher._fire(t.sid, ciSnapshot(), 'success')
      await ticks()
      assert.deepEqual(t.session.typed, [], 'nothing typed into the PTY')
      assert.equal(t.session.turns.length, 1)
      assert.ok(t.session.turns[0].includes(MARK) && t.session.turns[0].endsWith(`User request:\n${CI_LINE}`))
      assert.equal(t.mgr._continuationSeeds.has(t.sid), false, 'consumed')
    } finally {
      watcher.stop()
    }
  })

  it('pane-only use forfeits the seed; a later CI wake is delivered to the PTY', async () => {
    const t = bootTui()
    await t.typeInPane('hello from the pane\r')
    assert.deepEqual(t.session.typed, ['hello from the pane\r'], 'premise: the line reached the PTY')
    assert.equal(t.mgr._continuationSeeds.has(t.sid), false, 'the seed was forfeited')
    const note = t.mgr.getHistory(t.sid).find((e) => e.type === 'message' && e.messageType === 'system' && /archived conversation was not sent/.test(e.content))
    assert.ok(note, 'the history says the transcript was not sent')
    const watcher = ciWatcher(t.mgr, t.sid)
    try {
      watcher._fire(t.sid, ciSnapshot(), 'success')
      await ticks()
      assert.deepEqual(t.session.typed.slice(1), [`${CI_LINE}\r`], 'the CI wake was typed into the PTY')
      assert.equal(t.session.turns.length, 0)
    } finally {
      watcher.stop()
    }
  })

  it('a line submitted while another input\'s claim is open leaves the seed to that claim', async () => {
    const t = bootTui()
    Object.assign(t.mgr._continuationSeeds.get(t.sid), { claimed: true, claimedAt: Date.now(), token: 'other' })
    await t.typeInPane('hello\r')
    assert.equal(t.mgr._continuationSeeds.get(t.sid)?.claimed, true, 'not forfeited under an open claim')
  })

  it('keystrokes without a submitted line do not forfeit the seed', async () => {
    const t = bootTui()
    await t.typeInPane('partial')
    assert.equal(t.mgr._continuationSeeds.has(t.sid), true)
  })
})
