// Mailbox live-interrupt routes (agent-comm-system delivery layer).
//
// Pins:
//   - auth: ONLY the daemon-level ingest secret (constant-time); missing/wrong
//     token -> 401 with no body detail
//   - POST /api/mailbox: notifies via PushManager (category 'mailbox') and
//     injects a wakeup ONLY into a live, idle claude-tui recipient; busy /
//     non-tui / unknown / pty-dead recipients are notify-only with the right
//     reason
//   - POST /api/mailbox/register: maps agentCommId -> sessionId (404 unknown)
//   - SessionManager registry: register/resolve/unregister + cleanup on removal
//
// All SessionManager state paths are temp (#4633 sandbox guard applies).

import { describe, it, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleMailboxPing, handleMailboxRegister, _owedNudgesForTest } from '../src/mailbox-route.js'
import { SessionManager } from '../src/session-manager.js'

const SECRET = 'test-ingest-secret-mailbox-0123456789'
const bearer = (t) => ({ authorization: `Bearer ${t}` })

function makeReq({ headers = {}, body = '' }) {
  const req = new Readable({ read() {} })
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  process.nextTick(() => {
    if (body) req.push(body)
    req.push(null)
  })
  return req
}

function invoke(handler, server, { headers = {}, body = '' } = {}) {
  return new Promise((resolve) => {
    const req = makeReq({ headers, body })
    const res = {
      statusCode: 0,
      _body: '',
      writeHead(status) {
        this.statusCode = status
      },
      end(payload) {
        if (payload !== undefined) this._body = payload
        let parsed = null
        try {
          parsed = this._body ? JSON.parse(this._body) : null
        } catch {
          parsed = this._body
        }
        resolve({ status: this.statusCode, body: parsed })
      },
    }
    handler(server, req, res)
  })
}

function makePushManager() {
  const calls = []
  return {
    calls,
    send: (category, title, body, data) => {
      calls.push({ category, title, body, data })
      return Promise.resolve(true)
    },
  }
}

function idleTuiSession() {
  return {
    // As in ClaudeTuiSession: `isRunning` reports a turn in progress (`_isBusy`).
    _isBusy: false,
    get isRunning() { return this._isBusy },
    set isRunning(v) { this._isBusy = v },
    writes: [],
    // #5984: injectWakeup gates on the positive claude-tui discriminator
    // (session.constructor.isClaudeTui), not duck-typed writeTerminalInput.
    // A claude-tui-shaped fake must carry the marker to be a wakeup target.
    constructor: { isClaudeTui: true },
    writeTerminalInput(text) {
      this.writes.push(text)
      return true
    },
  }
}

function makeServer(sessionForId = {}, { pushManager = makePushManager() } = {}) {
  const recordedMailboxEvents = []
  return {
    _ingestSecret: SECRET,
    pushManager,
    sessionManager: {
      resolveSessionByAgentCommId: (id) => sessionForId[id] || null,
      isAgentCommIdTurnDriven: () => false,
      registerAgentCommId: (sid) => sid !== 'no-such-session',
      recordMailboxEvent: (ev) => recordedMailboxEvents.push(ev),
      recordedMailboxEvents,
    },
  }
}

describe('POST /api/mailbox — auth', () => {
  it('rejects a missing bearer with 401', async () => {
    const res = await invoke(handleMailboxPing, makeServer(), { body: JSON.stringify({ to: 'coder' }) })
    assert.equal(res.status, 401)
    assert.equal(res.body, null)
  })

  it('rejects a wrong bearer with 401', async () => {
    const res = await invoke(handleMailboxPing, makeServer(), {
      headers: bearer('nope'),
      body: JSON.stringify({ to: 'coder' }),
    })
    assert.equal(res.status, 401)
  })
})

describe('POST /api/mailbox — ping behavior', () => {
  it('injects a wakeup into a live idle claude-tui recipient and notifies', async () => {
    const session = idleTuiSession()
    const push = makePushManager()
    const server = makeServer({ coder: session }, { pushManager: push })
    const res = await invoke(handleMailboxPing, server, {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', from: 'alice', id: 'alice-1', unread_count: 3 }),
    })

    assert.equal(res.status, 200)
    assert.equal(res.body.injected, true)
    assert.equal(res.body.reason, 'injected')
    assert.equal(session.writes.length, 1)
    assert.match(session.writes[0], /3 unread mailbox message\(s\)/)
    assert.match(session.writes[0], /receive_next/)
    assert.ok(session.writes[0].endsWith('\r'), 'submits with a carriage return')

    assert.equal(push.calls.length, 1)
    assert.equal(push.calls[0].category, 'mailbox')
    assert.equal(push.calls[0].data.to, 'coder')
    assert.equal(push.calls[0].data.unread_count, 3)

    // The delivery is recorded for the Control Room "Mailbox" tab.
    const recorded = server.sessionManager.recordedMailboxEvents
    assert.equal(recorded.length, 1)
    assert.deepEqual(recorded[0], { to: 'coder', from: 'alice', unreadCount: 3, outcome: 'injected' })
  })

  it('does NOT inject when the recipient is mid-turn (busy) but still notifies', async () => {
    const session = { isRunning: true, writes: [], constructor: { isClaudeTui: true }, writeTerminalInput(t) { this.writes.push(t); return true } }
    const push = makePushManager()
    const server = makeServer({ coder: session }, { pushManager: push })
    const res = await invoke(handleMailboxPing, server, {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', unread_count: 1 }),
    })

    assert.equal(res.body.reason, 'busy')
    assert.equal(res.body.injected, false)
    assert.equal(session.writes.length, 0)
    assert.equal(push.calls.length, 1)
  })

  it('reports not-tui for a session without writeTerminalInput', async () => {
    const server = makeServer({ coder: { isRunning: false } })
    const res = await invoke(handleMailboxPing, server, {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder' }),
    })
    assert.equal(res.body.reason, 'not-tui')
    assert.equal(res.body.injected, false)
  })

  // #5984 (epic #5982) — swarm-audit finding C2: a non-claude-tui session that
  // ALSO exposes writeTerminalInput (the future user-shell, #5983) must NOT be a
  // mailbox-injection target. The gate is the positive `isClaudeTui` class
  // discriminator, so duck-typing writeTerminalInput can never inject an
  // executed line into a root shell via the weaker ingest secret.
  it('reports not-tui for a writeTerminalInput-bearing NON-claude-tui session (user-shell)', async () => {
    const shellWrites = []
    const session = {
      isRunning: false,
      constructor: { isClaudeTui: false },
      writeTerminalInput(t) { shellWrites.push(t); return true },
    }
    const res = await invoke(handleMailboxPing, makeServer({ coder: session }), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', unread_count: 2 }),
    })
    assert.equal(res.body.reason, 'not-tui')
    assert.equal(res.body.injected, false)
    assert.equal(shellWrites.length, 0, 'must NEVER write into a non-claude-tui PTY')
  })

  // #8301: the CI watcher's turn-input route is opt-in per caller. The mailbox
  // wake keeps its PTY-only gate (#7437 owns changing that), so a session that
  // DOES declare `daemonTurnInput` must still read not-tui here and must never
  // be sent a turn by a mailbox ping.
  it('reports not-tui for a daemonTurnInput-capable session (the mailbox wake is PTY-only)', async () => {
    const sent = []
    const session = {
      isRunning: false,
      constructor: { capabilities: { daemonTurnInput: true } },
      sendMessage(...args) { sent.push(args) },
    }
    const res = await invoke(handleMailboxPing, makeServer({ coder: session }), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', unread_count: 1 }),
    })
    assert.equal(res.body.reason, 'not-tui')
    assert.equal(res.body.injected, false)
    assert.equal(sent.length, 0, 'a mailbox ping must never become a user turn')
  })

  it('reports no-session for an unregistered recipient', async () => {
    const res = await invoke(handleMailboxPing, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'ghost' }),
    })
    assert.equal(res.body.reason, 'no-session')
  })

  it('reports pty-dead when the PTY write fails', async () => {
    const session = { isRunning: false, constructor: { isClaudeTui: true }, writeTerminalInput: () => false }
    const res = await invoke(handleMailboxPing, makeServer({ coder: session }), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder' }),
    })
    assert.equal(res.body.reason, 'pty-dead')
  })

  it('400s when `to` is missing', async () => {
    const res = await invoke(handleMailboxPing, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ from: 'alice' }),
    })
    assert.equal(res.status, 400)
  })

  it('400s when `to` contains control characters (injection guard)', async () => {
    const res = await invoke(handleMailboxPing, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'co\nder' }),
    })
    assert.equal(res.status, 400)
  })

  it('treats a negative / fractional unread_count as null (no count in the prompt)', async () => {
    const session = idleTuiSession()
    const res = await invoke(handleMailboxPing, makeServer({ coder: session }), {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', unread_count: -5 }),
    })
    assert.equal(res.body.reason, 'injected')
    assert.equal(session.writes.length, 1)
    // The fixed no-count wording, not "-5 unread".
    assert.match(session.writes[0], /unread mailbox messages —/)
    assert.doesNotMatch(session.writes[0], /-5/)
  })

  it('rejects when the pre-auth per-IP rate limit is exceeded (429)', async () => {
    const server = makeServer()
    server._mailboxIpRateLimiter = { check: () => ({ allowed: false, retryAfterMs: 1000 }) }
    const res = await invoke(handleMailboxPing, server, {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder' }),
    })
    assert.equal(res.status, 429)
  })
})

describe('POST /api/mailbox/register', () => {
  it('registers a valid id -> session mapping', async () => {
    const res = await invoke(handleMailboxRegister, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ agentCommId: 'coder', sessionId: 'sid-1' }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
  })

  it('404s for an unknown session', async () => {
    const res = await invoke(handleMailboxRegister, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ agentCommId: 'coder', sessionId: 'no-such-session' }),
    })
    assert.equal(res.status, 404)
  })

  it('400s when fields are missing', async () => {
    const res = await invoke(handleMailboxRegister, makeServer(), {
      headers: bearer(SECRET),
      body: JSON.stringify({ agentCommId: 'coder' }),
    })
    assert.equal(res.status, 400)
  })

  it('rejects a missing bearer with 401', async () => {
    const res = await invoke(handleMailboxRegister, makeServer(), {
      body: JSON.stringify({ agentCommId: 'coder', sessionId: 'sid-1' }),
    })
    assert.equal(res.status, 401)
  })
})

describe('SessionManager agent-comm registry', () => {
  let mgr
  let tmpDir

  function makeMgr() {
    tmpDir = mkdtempSync(join(tmpdir(), 'sm-mailbox-'))
    mgr = new SessionManager({
      skipPreflight: true,
      maxSessions: 10,
      defaultCwd: '/tmp',
      stateFilePath: join(tmpDir, 'state.json'),
    })
    return mgr
  }

  afterEach(() => {
    try {
      mgr?._sessions?.clear()
      mgr?.destroyAll?.()
    } catch {
      // teardown best-effort
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    mgr = null
    tmpDir = null
  })

  it('registers and resolves an id to the live session', () => {
    makeMgr()
    const session = idleTuiSession()
    mgr._sessions.set('sid-1', { session })

    assert.equal(mgr.registerAgentCommId('sid-1', 'coder'), true)
    assert.equal(mgr.resolveSessionByAgentCommId('coder'), session)
    assert.equal(mgr.resolveSessionByAgentCommId('unknown'), null)
  })

  it('rejects registering an unknown session', () => {
    makeMgr()
    assert.equal(mgr.registerAgentCommId('nope', 'coder'), false)
    assert.equal(mgr.resolveSessionByAgentCommId('coder'), null)
  })

  it('reassigning an id moves it to the new session and clears the old entry', () => {
    makeMgr()
    const s1 = idleTuiSession()
    const s2 = idleTuiSession()
    mgr._sessions.set('sid-1', { session: s1 })
    mgr._sessions.set('sid-2', { session: s2 })

    mgr.registerAgentCommId('sid-1', 'coder')
    mgr.registerAgentCommId('sid-2', 'coder')

    assert.equal(mgr.resolveSessionByAgentCommId('coder'), s2)
    assert.equal(mgr._sessions.get('sid-1').agentCommId, null)
    assert.equal(mgr._sessions.get('sid-2').agentCommId, 'coder')
  })

  it('giving a session a new id drops its previous id from the map', () => {
    makeMgr()
    const session = idleTuiSession()
    mgr._sessions.set('sid-1', { session })

    mgr.registerAgentCommId('sid-1', 'old')
    mgr.registerAgentCommId('sid-1', 'new')

    assert.equal(mgr.resolveSessionByAgentCommId('old'), null)
    assert.equal(mgr.resolveSessionByAgentCommId('new'), session)
  })

  it('clears the reverse map when the session is removed', () => {
    makeMgr()
    const session = idleTuiSession()
    mgr._sessions.set('sid-1', { session })
    mgr.registerAgentCommId('sid-1', 'coder')

    mgr._cleanupSessionMaps('sid-1')

    assert.equal(mgr.resolveSessionByAgentCommId('coder'), null)
    assert.equal(mgr._agentCommIds.has('coder'), false)
  })

  it('unregisterAgentCommId removes the mapping', () => {
    makeMgr()
    const session = idleTuiSession()
    mgr._sessions.set('sid-1', { session })
    mgr.registerAgentCommId('sid-1', 'coder')

    assert.equal(mgr.unregisterAgentCommId('coder'), true)
    assert.equal(mgr.resolveSessionByAgentCommId('coder'), null)
    assert.equal(mgr.unregisterAgentCommId('coder'), false)
  })

  it('rejects an id with control characters (hygiene / route parity)', () => {
    makeMgr()
    mgr._sessions.set('sid-1', { session: idleTuiSession() })
    // The id is only a routing key (never itself injected into the PTY — the
    // wakeup is a fixed template), but control chars are rejected for parity
    // with the route's cleanField contract and to keep ids well-formed.
    assert.equal(mgr.registerAgentCommId('sid-1', 'coder\r\nrm -rf'), false)
    assert.equal(mgr.registerAgentCommId('sid-1', 'tab\tid'), false)
    assert.equal(mgr.resolveSessionByAgentCommId('coder\r\nrm -rf'), null)
  })

  it('rejects an over-length id (>200 chars)', () => {
    makeMgr()
    mgr._sessions.set('sid-1', { session: idleTuiSession() })
    assert.equal(mgr.registerAgentCommId('sid-1', 'a'.repeat(201)), false)
    assert.equal(mgr.registerAgentCommId('sid-1', 'a'.repeat(200)), true)
  })

  it('trims the id and rejects whitespace-only (canonical stored key)', () => {
    makeMgr()
    mgr._sessions.set('sid-1', { session: idleTuiSession() })
    // Whitespace-only → rejected (no confusing empty-ish mapping).
    assert.equal(mgr.registerAgentCommId('sid-1', '   '), false)
    // Leading/trailing space is trimmed; the canonical 'coder' resolves.
    assert.equal(mgr.registerAgentCommId('sid-1', '  coder  '), true)
    assert.equal(mgr.resolveSessionByAgentCommId('coder'), mgr._sessions.get('sid-1').session)
  })
})

describe('createSession auto-registers AGENT_COMM_ID', () => {
  // createSession spawns a provider, so unit-test the auto-register seam at the
  // method level by stubbing the spawn: register through the SAME path
  // createSession uses (entry in _sessions, then registerAgentCommId).
  let mgr
  let tmpDir

  afterEach(() => {
    try {
      mgr?._sessions?.clear()
      mgr?.destroyAll?.()
    } catch {
      // best-effort teardown
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    mgr = null
    tmpDir = null
  })

  it('serializes agentCommId so it survives a restart, and skips it when absent', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sm-mailbox-persist-'))
    mgr = new SessionManager({
      skipPreflight: true,
      maxSessions: 10,
      defaultCwd: '/tmp',
      stateFilePath: join(tmpDir, 'state.json'),
    })
    // Stand in for a created session entry, then register as createSession does.
    const session = idleTuiSession()
    session.resumeSessionId = undefined
    session.model = null
    mgr._sessions.set('sid-1', { session, name: 'Coder', cwd: '/tmp', createdAt: 1 })
    mgr.registerAgentCommId('sid-1', 'coder')

    const serialized = mgr._serializeSessionEntry('sid-1', mgr._sessions.get('sid-1'))
    assert.equal(serialized.agentCommId, 'coder', 'registered id must persist for restore')

    // A session with no mailbox identity serializes agentCommId: null.
    mgr._sessions.set('sid-2', { session: idleTuiSession(), name: 'Plain', cwd: '/tmp', createdAt: 2 })
    const plain = mgr._serializeSessionEntry('sid-2', mgr._sessions.get('sid-2'))
    assert.equal(plain.agentCommId, null)
  })
})

describe('SessionManager mailbox observability (Control Room snapshot)', () => {
  let mgr
  let tmpDir

  function makeMgr() {
    tmpDir = mkdtempSync(join(tmpdir(), 'sm-mailbox-obs-'))
    mgr = new SessionManager({
      skipPreflight: true,
      maxSessions: 10,
      defaultCwd: '/tmp',
      stateFilePath: join(tmpDir, 'state.json'),
    })
    return mgr
  }

  afterEach(() => {
    try {
      mgr?._sessions?.clear()
      mgr?.destroyAll?.()
    } catch {
      // best-effort teardown
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    mgr = null
    tmpDir = null
  })

  it('records mailbox events newest-first and ignores malformed ones', () => {
    makeMgr()
    mgr.recordMailboxEvent({ to: 'coder', from: 'alice', unreadCount: 3, outcome: 'injected' })
    mgr.recordMailboxEvent({ to: 'coder', from: 'bob', unreadCount: 1, outcome: 'busy' })
    // Malformed (missing `to` / `outcome`) — ignored, no throw.
    mgr.recordMailboxEvent({ from: 'x' })
    mgr.recordMailboxEvent(null)
    // Negative/fractional unreadCount coerces to null.
    mgr.recordMailboxEvent({ to: 'coder', outcome: 'no-session', unreadCount: -2 })

    const events = mgr.getMailboxEvents()
    assert.equal(events.length, 3)
    assert.equal(events[0].outcome, 'no-session', 'newest first')
    assert.equal(events[0].unreadCount, null)
    assert.equal(events[0].from, 'unknown', 'missing from defaults to unknown')
    assert.equal(events[2].outcome, 'injected', 'oldest last')
    assert.ok(typeof events[0].at === 'number')
  })

  it('caps the ring buffer at MAILBOX_EVENT_LIMIT (oldest dropped)', () => {
    makeMgr()
    const limit = SessionManager.MAILBOX_EVENT_LIMIT
    for (let i = 0; i < limit + 10; i++) {
      mgr.recordMailboxEvent({ to: `m${i}`, outcome: 'injected' })
    }
    const events = mgr.getMailboxEvents()
    assert.equal(events.length, limit)
    // The 10 oldest were dropped; newest is the last recorded.
    assert.equal(events[0].to, `m${limit + 9}`)
    assert.equal(events[limit - 1].to, 'm10')
  })

  it('lists live agentCommId registrations with busy/tui flags, skipping dead sessions', () => {
    makeMgr()
    const tui = idleTuiSession()
    const busyTui = { isRunning: true, constructor: { isClaudeTui: true }, writeTerminalInput() { return true } }
    // #5984: a non-claude-tui session is isTui:false even if it had a PTY write.
    const nonTui = { isRunning: false }
    mgr._sessions.set('sid-1', { session: tui, name: 'Coder' })
    mgr._sessions.set('sid-2', { session: busyTui, name: 'Builder' })
    mgr._sessions.set('sid-3', { session: nonTui, name: 'Sdk' })
    mgr.registerAgentCommId('sid-1', 'coder')
    mgr.registerAgentCommId('sid-2', 'builder')
    mgr.registerAgentCommId('sid-3', 'sdk')
    // An id whose session has gone is skipped.
    mgr._agentCommIds.set('ghost', 'sid-gone')

    const regs = mgr.listAgentCommRegistrations()
    const byId = Object.fromEntries(regs.map((r) => [r.agentCommId, r]))
    assert.equal(regs.length, 3, 'ghost id skipped')
    assert.deepEqual(byId.coder, { agentCommId: 'coder', sessionId: 'sid-1', sessionName: 'Coder', isBusy: false, isTui: true })
    assert.equal(byId.builder.isBusy, true)
    assert.equal(byId.builder.isTui, true)
    assert.equal(byId.sdk.isTui, false)
    assert.equal(byId.sdk.isBusy, false)
  })
})

describe('POST /api/mailbox — a continued session that still owes its archived transcript (#10116)', () => {
  const MARK = 'the archived question about flags'
  const NUDGE = /You have 1 unread mailbox message\(s\)/
  let mgr
  let tmpDir
  afterEach(() => {
    mock.timers.reset()
    try { mgr?._sessions?.clear(); mgr?.destroyAll?.() } catch { /* best-effort */ }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    mgr = null
    tmpDir = null
  })

  async function setup() {
    const { buildContinuationSeed } = await import('../src/archive-continuation.js')
    tmpDir = mkdtempSync(join(tmpdir(), 'sm-mailbox-seed-'))
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 10, defaultCwd: '/tmp', stateFilePath: join(tmpDir, 'state.json') })
    const session = idleTuiSession()
    session.turns = []
    session.failNext = false
    // Like ClaudeTuiSession.sendMessage: busy from the moment the send starts, its admission
    // reported after an await (so the wake comes back `pending`), a busy session refused.
    session.sendMessage = async function (prompt, _a, opts = {}) {
      if (this._isBusy) {
        opts.onInputAdmission?.({ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'busy' })
        return { ok: false, reason: 'busy' }
      }
      this._isBusy = true
      await new Promise((r) => setImmediate(r))
      this._isBusy = false
      if (this.failNext) {
        this.failNext = false
        opts.onInputAdmission?.({ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'not_runnable' })
        return { ok: false, reason: 'not_runnable' }
      }
      this.turns.push(String(prompt))
      opts.onInputAdmission?.({ status: 'accepted', delivery: 'dispatch_started' })
      return undefined
    }
    mgr._sessions.set('sid-1', { session, name: 'Coder', cwd: '/tmp' })
    assert.equal(mgr.registerAgentCommId('sid-1', 'coder'), true)
    const seed = buildContinuationSeed([
      { type: 'message', messageType: 'user_input', content: MARK },
      { type: 'message', messageType: 'response', content: 'the archived answer' },
    ])
    mgr._continuationSeeds.set('sid-1', { seed: { ...seed, name: 'Old', archivedAt: 1 }, claimed: false, claimedAt: 0, token: null })
    const events = []
    const realRecord = mgr.recordMailboxEvent.bind(mgr)
    mgr.recordMailboxEvent = (ev) => { events.push(ev.outcome); return realRecord(ev) }
    const server = { _ingestSecret: SECRET, pushManager: null, sessionManager: mgr }
    const ping = () => invoke(handleMailboxPing, server, {
      headers: bearer(SECRET),
      body: JSON.stringify({ to: 'coder', from: 'alice', id: 'alice-1', unread_count: 1 }),
    })
    return { session, ping, events, owed: () => _owedNudgesForTest(mgr).get('coder') }
  }
  const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  const otherClaimOpen = () => Object.assign(mgr._continuationSeeds.get('sid-1'), { claimed: true, claimedAt: Date.now(), token: 'other' })
  /** The claim cannot be recorded durably (`continuation_seed_unpersisted`) until `recover()`. */
  const diskFails = () => {
    const real = mgr._flushPersistConfirmedDurable
    mgr._flushPersistConfirmedDurable = () => false
    return () => { mgr._flushPersistConfirmedDurable = real }
  }
  const fakeClock = () => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  /** Advance the fake clock a second at a time, letting each attempt's async send finish. */
  const advance = async (ms) => { for (let t = 0; t < ms; t += 1000) { mock.timers.tick(1000); await ticks() } }

  it('the nudge goes through sendMessage with the transcript, not the PTY', async () => {
    const { session, ping } = await setup()
    const res = await ping()
    assert.equal(res.body.reason, 'pending', 'claude-tui reports its admission after the send starts')
    await ticks()
    assert.deepEqual(session.writes, [], 'nothing typed into the PTY')
    assert.equal(session.turns.length, 1)
    assert.ok(session.turns[0].includes(MARK) && /User request:\nYou have 1 unread mailbox message\(s\)/.test(session.turns[0]))
    assert.equal(mgr._continuationSeeds.has('sid-1'), false, 'consumed')
  })

  it('a nudge refused while another input\'s claim is open is owed, and delivered at once when that claim settles', async () => {
    const { session, ping, owed } = await setup()
    otherClaimOpen()
    const res = await ping()
    assert.equal(res.body.reason, 'seed-pending')
    assert.equal(res.body.injected, false)
    assert.deepEqual(session.writes, [])
    assert.equal(session.turns.length, 0)
    mgr.settleContinuationSeed('sid-1', 'other', false) // the other input wrote nothing
    await ticks()
    assert.equal(session.turns.length, 1, 'the owed nudge was delivered on the settle, no timer needed')
    assert.ok(session.turns[0].includes(MARK), 'with the transcript')
    assert.equal(mgr._continuationSeeds.has('sid-1'), false)
    assert.equal(owed(), undefined, 'its pending send was accepted: nothing owed, its retry cancelled')
  })

  it('an owed nudge goes to the PTY once the other input consumed the seed', async () => {
    const { session, ping, owed } = await setup()
    otherClaimOpen()
    assert.equal((await ping()).body.reason, 'seed-pending')
    mgr.settleContinuationSeed('sid-1', 'other', true)
    await ticks()
    assert.equal(session.writes.length, 1, 'delivered')
    assert.match(session.writes[0], NUDGE)
    assert.equal(session.turns.length, 0)
    assert.equal(owed(), undefined)
  })

  it('an owed nudge whose claim could not be recorded is delivered by the retry once the disk recovers, with no other input', async () => {
    fakeClock()
    const { session, ping, owed } = await setup()
    const recover = diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    assert.ok(owed()?.retry, 'owed with the retry')
    await advance(15_000)
    assert.equal(session.turns.length, 0, 'the first retry is refused too')
    recover()
    await advance(30_000)
    assert.equal(session.turns.length, 1, 'the next retry delivered it')
    assert.ok(session.turns[0].includes(MARK), 'with the transcript')
    assert.equal(owed(), undefined)
    await advance(35 * 60_000)
    assert.equal(session.turns.length, 1, 'delivered once: the accepted pending send cleared it')
    assert.deepEqual(session.writes, [])
  })

  it('a retried nudge whose send is refused after it started is owed again, and delivered by the next attempt', async () => {
    fakeClock()
    const { session, ping, owed } = await setup()
    otherClaimOpen()
    assert.equal((await ping()).body.reason, 'seed-pending')
    session.failNext = true
    mgr.settleContinuationSeed('sid-1', 'other', false) // retried at once; that send is refused after it started
    await ticks()
    assert.equal(session.turns.length, 0)
    assert.ok(owed(), 'owed again')
    // Its refusal returned the seed claim; that settle does not retry it in a loop.
    await advance(30_000)
    assert.equal(session.turns.length, 1, 'delivered by the next attempt (the next step of the backoff)')
    assert.ok(session.turns[0].includes(MARK))
    assert.equal(owed(), undefined)
  })

  it('a retried nudge refused because the session is busy stays owed for the next attempt', async () => {
    fakeClock()
    const { session, ping, owed } = await setup()
    const recover = diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    recover()
    session._isBusy = true
    await advance(15_000)
    assert.equal(session.turns.length, 0)
    assert.ok(owed(), 'still owed')
    session._isBusy = false
    await advance(30_000)
    assert.equal(session.turns.length, 1)
    assert.equal(owed(), undefined)
  })

  it('a claim that is never settled expires; the retry then delivers the plain nudge', async () => {
    fakeClock()
    const { session, ping, owed } = await setup()
    otherClaimOpen()
    assert.equal((await ping()).body.reason, 'seed-pending')
    await advance(7 * 60_000)
    assert.equal(session.writes.length, 1, 'delivered to the PTY once the stale claim counted as consumed')
    assert.match(session.writes[0], NUDGE)
    assert.equal(owed(), undefined)
  })

  it('gives up after 30 minutes: dropped, and recorded for the Control Room', async () => {
    fakeClock()
    const { session, ping, owed, events } = await setup()
    diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    await advance(31 * 60_000)
    assert.equal(owed(), undefined, 'no longer owed')
    assert.ok(events.includes('deferred:gave-up'))
    assert.equal(session.turns.length, 0)
    assert.deepEqual(session.writes, [])
  })

  it('the retry stops when the session is destroyed', async () => {
    fakeClock()
    const { ping, owed } = await setup()
    diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    const { retry } = owed()
    mgr.emit('session_destroyed', { sessionId: 'sid-1' })
    assert.equal(owed(), undefined)
    assert.equal(retry.finished, true, 'its timer cancelled')
  })

  /** Make the mailbox id read as driven (or not) by a TurnDriver. */
  const drivenWhile = () => {
    const state = { driven: true }
    mgr.isAgentCommIdTurnDriven = () => state.driven
    return state
  }

  it('a ping refused orchestrated keeps the running retry: it still fires and gives up at 30 minutes', async () => {
    fakeClock()
    const { ping, owed, events, session } = await setup()
    diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    const { retry } = owed()
    const drive = drivenWhile()
    assert.equal((await ping()).body.reason, 'orchestrated')
    assert.equal(owed()?.retry, retry, 'the same retry')
    drive.driven = false
    await advance(31 * 60_000)
    assert.ok(events.filter((e) => e === 'deferred:seed-pending').length > 1, 'its attempts kept firing')
    assert.ok(events.includes('deferred:gave-up'), 'and it gave up at 30 minutes')
    assert.equal(owed(), undefined)
    assert.equal(session.turns.length, 0)
  })

  it('an owed nudge whose session becomes driven goes to the release path: delivered once on release, even after 30 minutes', async () => {
    fakeClock()
    const { ping, owed, session } = await setup()
    const recover = diskFails()
    assert.equal((await ping()).body.reason, 'seed-pending')
    const drive = drivenWhile()
    await advance(31 * 60_000)
    assert.ok(owed(), 'still owed after the retry\'s 30 minutes')
    assert.equal(owed().retry, null, 'handed to the release path, its retry ended')
    recover()
    drive.driven = false
    mgr.emit('turn_driven_released', { sessionId: 'sid-1' })
    await ticks()
    assert.equal(session.turns.length, 1, 'delivered once')
    assert.ok(session.turns[0].includes(MARK))
    assert.equal(owed(), undefined)
    await advance(10 * 60_000)
    assert.equal(session.turns.length, 1)
  })
})
