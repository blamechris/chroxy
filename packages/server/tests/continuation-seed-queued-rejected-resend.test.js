import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ReadableStream, WritableStream } from 'node:stream/web'
import * as acp from '@agentclientprotocol/sdk'
import { outcomeRecorder, assertSeedInvariant, assertSeedOutcome } from './helpers/continuation-seed-assertions.js'

// A fake child drives the real spawn/close/respawn handlers; no provider runs.
const childProcess = await import('node:child_process')
function fakeChild() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin.resume()
  child.exitCode = null
  child.kill = () => {
    if (child.killed) return
    child.killed = true
    child.exitCode = 1
    child.stdin.destroy()
    child.stdout.end()
    child.stderr.end()
    setImmediate(() => child.emit('close', 1, 'SIGKILL'))
  }
  process.nextTick(() => child.emit('spawn'))
  return child
}
mock.module('child_process', { namedExports: { ...childProcess, spawn: fakeChild } })

const gates = []
const ctl = { hold: false, refuse: false, failWrites: 0 }
const realSources = await import('../src/claude-setting-sources.js')
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => null,
    projectSettingsAllowedAsync: () => (ctl.hold ? new Promise((resolve) => { gates.push(resolve) }) : Promise.resolve(true)),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')
const { DockerSession } = await import('../src/docker-session.js')
const { createAcpSessionClass } = await import('../src/acp-session.js')
const { TurnDriver } = await import('../src/orchestration/turn-driver.js')
const { wakeSession } = await import('../src/session-wake.js')
const { CliSession } = await import('../src/cli-session.js')
const { CodexAppServerSession } = await import('../src/codex-app-server-session.js')
const { SessionManager } = await import('../src/session-manager.js')
const { handleSessionMessage } = await import('../src/ws-message-handlers.js')
const { buildContinuationSeed } = await import('../src/archive-continuation.js')
const { nsCtx } = await import('./test-helpers.js')

const root = mkdtempSync(join(tmpdir(), 'seed-resend-10093-'))
after(() => rmSync(root, { recursive: true, force: true }))
const MARK = 'the archived question about flags'
const IDLE = ['-e', 'setInterval(()=>{},1e6)']
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)) }
const until = async (cond, label) => {
  const deadline = Date.now() + 5000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((r) => setImmediate(r))
  }
}
const textOf = (d) => JSON.parse(String(d)).message.content.map((b) => b.text ?? '').join('')
const count = (s) => s.split(MARK).length - 1

let writes = []
const sessions = []
const spawned = []
const harnesses = []
afterEach((t) => {
  t.mock.timers.reset()
  for (const s of sessions.splice(0)) {
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer', '_respawnTimer']) {
      if (s[k]) {
        clearTimeout(s[k])
        s[k] = null 
      }
    }
    s._destroying = true
  }
  for (const c of spawned.splice(0)) { try { c.kill('SIGKILL') } catch {} }
  for (const g of gates.splice(0)) g(false)
  for (const h of harnesses.splice(0)) {
    h.mgr._persistence.cancelPersist()
  }
  writes = []
  ctl.hold = false
  ctl.refuse = false
  ctl.failWrites = 0
})

function boot({ hookManager = null, docker = false } = {}) {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(root, `state-${Math.random().toString(36).slice(2)}.json`) })
  const Session = docker ? DockerSession : CliSession
  const session = new Session({ cwd: root, skillsDir: root, repoSkillsDir: null })
  if (docker) {
    session._containerId = 'abcdef0123456789'
    session._spawnDocker = fakeChild 
  }
  sessions.push(session)
  const errors = []
  session.on('error', (e) => errors.push(e))
  if (hookManager) session._hookManager = hookManager
  session._gatedSpawnBinary = () => {
    if (ctl.refuse) throw Object.assign(new Error('gate refused'), { code: 'GATE' })
    return process.execPath
  }
  session._launchPersistent = () => {
    session._spawnPersistentProcess(IDLE)
    const c = session._child
    if (!c) return
    spawned.push(c)
    const orig = c.stdin.write.bind(c.stdin)
    c.stdin.write = (d, ...rest) => {
      const txt = textOf(d)
      if (txt !== 'warm') session.recorder.write(txt)
      if (ctl.failWrites > 0) {
        ctl.failWrites--
        throw new Error('EPIPE (test)') 
      }
      if (txt !== 'warm') writes.push(txt) // 'warm' = a daemon-style turn sent straight to the session (no seed), not an input under test
      return orig(d, ...rest)
    }
  }
  return wire(mgr, session, errors)
}

function seedFor() {
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content: MARK },
    { type: 'message', messageType: 'response', content: 'the archived answer' },
  ])
  return { seed: { ...seed, name: 'Old work', archivedAt: 99 }, claimed: false, claimedAt: 0, token: null }
}

function wire(mgr, session, errors) {
  mgr._sessions.set('s1', { session, name: 'S', cwd: root })
  mgr._continuationSeeds.set('s1', seedFor())
  const recorder = outcomeRecorder(session)
  session.recorder = recorder
  const seedText = mgr._continuationSeeds.get('s1').seed.text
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
  const client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
  const h = {
    mgr, session, sent, errors, recorder, seedText,
    send: async (data, id) => {
      await handleSessionMessage({}, client, { type: 'input', data, clientMessageId: id }, ctx)
      await settle()
      assertSeedInvariant(h) 
    },
    acks: (id) => sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === id).map((m) => `${m.status}${m.reason ? ':' + m.reason : ''}`),
    claimPending: () => mgr.continuationSeedClaimPending('s1'),
    held: () => mgr._continuationSeeds.get('s1'),
    startChild: async () => {
      session.start()
      await until(() => session._processReady, 'child ready')
      await settle() 
    },
  }
  harnesses.push(h)
  return h
}

/** Acceptance (1) + (2). `expectWrites`: how many prompts reached the child. */
async function accept(t, label, { expectWrites } = {}) {
  assert.equal(t.claimPending(), false, `${label}: (1) claim still pending`)
  assert.ok(writes.length >= 1, `${label}: nothing was written`)
  assert.equal(writes.reduce((n, w) => n + count(w), 0), 1, `${label}: (2) transcript count across writes: ${JSON.stringify(writes.map(count))}`)
  assert.ok(count(writes[0]) === 1, `${label}: (2) transcript not in the first-written prompt: ${JSON.stringify(writes.map(count))}`)
  if (expectWrites !== undefined) assert.equal(writes.length, expectWrites, `${label}: writes=${writes.length}`)
  await t.send('later plain input', 'later')
  for (let i = 0; i < 5; i++) {
    t.session._clearMessageState()
    await settle()
  }
  assertSeedOutcome(t, { seedText: t.seedText, acknowledgements: t.sent.filter((a) => a.type === 'input_ack' && a.clientMessageId === 'later') })
}
const notPending = (t, id, label) => {
  const a = t.acks(id)
  assert.ok(a.length > 0, `${label}: next input has an acknowledgement`)
  if (!['D1', 'E'].includes(label) || id !== 'u2') assert.ok(a.some((x) => x === 'accepted' || x === 'queued'), `${label}: next input is admitted`)
  assert.ok(!a.some((x) => x.includes('continuation_seed_pending')), `${label}: ${id} refused: ${JSON.stringify(a)}`)
}

describe('continuation seed #10395 ACP admission controls', () => {
  function bootAcp(request) {
    const Acp = createAcpSessionClass({ id: 'acp-seed-controls', command: 'unused-test-command' })
    const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(root, 'acp-controls.json') })
    const session = new Acp({ cwd: root, skillsDir: root, repoSkillsDir: null })
    sessions.push(session)
    const errors = []
    session.on('error', (e) => errors.push(e))
    session._processReady = true
    session._sessionId = 'acp-native'
    session._buildFirstTurnPrefix = () => ''
    session._connectionIsDown = async () => false
    session._connection = { close() {}, agent: { request } }
    return wire(mgr, session, errors)
  }

  // A scripted peer on an in-memory transport drives the real SDK's request /
  // matched-reply handling. No child or live provider is needed for these controls.
  function bootAcpWire(onFirstPrompt) {
    const h = bootAcp()
    let peer
    let prompts = 0
    const reply = (message) => peer.enqueue({ jsonrpc: '2.0', ...message })
    const notifications = []
    const sdkErrors = []
    const deltas = []
    const results = []
    const stopped = []
    h.session.on('stream_delta', (p) => deltas.push(p.delta))
    h.session.on('result', (p) => results.push(p))
    h.session.on('stopped', (p) => stopped.push(p))
    const connection = acp.client({ name: 'seed-controls' })
      .onNotification(acp.CLIENT_METHODS.session_update, (ctx) => h.session._onSessionUpdate(ctx.params))
      .connect({
        readable: new ReadableStream({ start(controller) { peer = controller } }),
        writable: new WritableStream({ write(message) {
          if (message.method !== acp.AGENT_METHODS.session_prompt) {
            notifications.push(message)
            return
          }
          h.recorder.write(message.params.prompt.map((i) => i.text).join(''))
          if (++prompts === 1) onFirstPrompt(message, reply)
          else reply({ id: message.id, result: { stopReason: 'end_turn' } })
        } }),
      })
    const request = connection.agent.request.bind(connection.agent)
    connection.agent.request = (...args) => {
      const pending = request(...args)
      pending.catch((err) => sdkErrors.push(err))
      return pending
    }
    h.session._connection = connection
    delete h.session._connectionIsDown
    return { ...h, notifications, sdkErrors, deltas, results, stopped }
  }

  it('returns the seed on a synchronous pre-dispatch failure; resend carries it exactly once', async () => {
    let calls = 0
    const h = bootAcp((_method, params) => {
      if (++calls === 1) throw new Error('synchronous failure before dispatch')
      h.recorder.write(params.prompt.map((i) => i.text).join(''))
      return Promise.resolve({ stopReason: 'end_turn' })
    })
    try {
      await h.send('first', 'u1')
      assert.equal(calls, 1, 'the request threw before admitting or writing the prompt')
      assert.equal(h.recorder.writes.length, 0)
      assert.equal(h.recorder.attempts[0].outcomes.length, 0, 'no admission was reported')
      assert.ok(h.errors.some((e) => e.message.includes('synchronous failure before dispatch')))
      assert.equal(h.claimPending(), false)
      assert.equal(h.held()?.claimed, false, 'the pre-dispatch failure returned the seed')
      await h.send('resend', 'u2')
      notPending(h, 'u2', 'ACP pre-dispatch')
      assert.ok(h.recorder.writes[0].text.endsWith('User request:\nresend'))
      await h.send('later plain input', 'u3')
      assert.equal(h.recorder.writes.length, 2)
      assertSeedOutcome(h, { seedText: h.seedText })
    } finally { await h.session.destroy() }
  })

  it('consumes the seed on the SDK-local invalidRequest for a malformed matched reply after admission', async () => {
    let malformed
    const h = bootAcpWire((message, reply) => {
      // Both result and error make this a response-shaped but invalid reply.
      // Its matching id routes it to SDK handleResponse, which constructs -32600.
      malformed = { jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' }, error: { code: -32000, message: 'ambiguous reply' } }
      reply(malformed)
    })
    try {
      await h.send('first', 'u1')
      assert.equal(h.sdkErrors.length, 1, 'the real SDK rejected the matched reply')
      assert.ok(h.sdkErrors[0] instanceof acp.RequestError)
      assert.equal(h.sdkErrors[0].code, -32600, 'SDK-local invalidRequest, not the peer error code')
      assert.deepEqual(h.sdkErrors[0].data, malformed)
      assert.ok(h.errors.some((e) => e.message.includes('Invalid request')))
      assert.equal(h.results.length, 0)
      assert.equal(h.held(), undefined, 'admission consumed the seed before the malformed reply')
      await h.send('resend', 'u2')
      notPending(h, 'u2', 'ACP malformed reply')
      assert.equal(h.recorder.writes.length, 2)
      assert.equal(h.recorder.writes[1].text, 'resend')
      assertSeedOutcome(h, { seedText: h.seedText })
    } finally { await h.session.destroy() }
  })

  it('consumes the seed when output is followed by a refusal stop reason', async () => {
    const h = bootAcpWire((message, reply) => {
      reply({ method: acp.CLIENT_METHODS.session_update, params: {
        sessionId: message.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } },
      } })
      reply({ id: message.id, result: { stopReason: 'refusal' } })
    })
    try {
      await h.send('first', 'u1')
      assert.deepEqual(h.deltas, ['Partial answer'], 'the refusal follows real streamed output')
      assert.equal(h.results.length, 1)
      assert.equal(h.results[0].turnOutcome, 'refused')
      assert.equal(h.errors.length, 0)
      assert.equal(h.held(), undefined, 'a refusal is an admitted end-of-turn outcome')
      await h.send('resend', 'u2')
      notPending(h, 'u2', 'ACP refusal')
      assert.equal(h.recorder.writes.length, 2)
      assert.equal(h.recorder.writes[1].text, 'resend')
      assertSeedOutcome(h, { seedText: h.seedText })
    } finally { await h.session.destroy() }
  })

  it('consumes the seed on a late prompt failure after Stop', async () => {
    let failAfterStop
    const h = bootAcpWire((message, reply) => {
      failAfterStop = () => reply({ id: message.id, error: { code: -32000, message: 'late failure after Stop' } })
    })
    try {
      await h.send('first', 'u1')
      assert.equal(h.recorder.writes.length, 1)
      assert.equal(h.recorder.pending, true, 'the admitted prompt is still running')
      await h.session.interrupt()
      assert.deepEqual(h.notifications.map((m) => m.method), [acp.AGENT_METHODS.session_cancel])
      assert.equal(h.stopped.length, 0, 'Stop precedes the late failure, which ends the turn')
      failAfterStop()
      await until(() => !h.recorder.pending, 'late prompt failure after Stop')
      assert.equal(h.sdkErrors.length, 1)
      assert.equal(h.sdkErrors[0].message, 'late failure after Stop')
      assert.equal(h.stopped.length, 1)
      assert.equal(h.errors.length, 0, 'the failure after Stop is reported as stopped')
      assert.equal(h.results.length, 0)
      assert.equal(h.held(), undefined, 'the late failure must not return the seed')
      await h.send('resend', 'u2')
      notPending(h, 'u2', 'ACP Stop then failure')
      assert.equal(h.recorder.writes.length, 2)
      assert.equal(h.recorder.writes[1].text, 'resend')
      assertSeedOutcome(h, { seedText: h.seedText })
    } finally { await h.session.destroy() }
  })
})

describe('continuation seed #10093 A: queued first input rejected not_dispatched at dispatch', () => {
  const modes = {
    'stdin write fails (real write_failed rejection)': () => { ctl.failWrites = 1 },
    'send ends with no admission (NOT_ADMITTED)': (t) => {
      const real = t.session.sendMessage.bind(t.session)
      t.session.sendMessage = (p, a, o) => (o?.clientMessageId === 'u1' ? Promise.resolve() : real(p, a, o))
    },
    'provider reports rejected/not_dispatched explicitly': (t) => {
      const real = t.session.sendMessage.bind(t.session)
      t.session.sendMessage = (p, a, o) => {
        if (o?.clientMessageId === 'u1') {
          o.onInputAdmission?.({ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'not_admitted' })
          return Promise.resolve() 
        }
        return real(p, a, o)
      }
    },
  }
  for (const [name, arm] of Object.entries(modes)) {
    it(`CLI child starting; ${name}`, async () => {
      const t = boot()
      await t.send('first', 'u1')
      assert.deepEqual(t.acks('u1'), ['queued'])
      assert.equal(t.held().claimed, false, 'queued item holds no claim')
      arm(t)
      await t.startChild()
      await settle()
      assert.equal(t.claimPending(), false, 'claim returned after rejection')
      await t.send('resend', 'u1b')
      notPending(t, 'u1b', name)
      await until(() => writes.length >= 1, 'a write')
      await accept(t, name, { expectWrites: 1 })
      assert.ok(writes[0].endsWith('User request:\nresend'))
    })
    it(`CLI busy (an in-flight 'warm' turn sent straight to the session; its result is synthesized via _clearMessageState); ${name}`, async () => {
      const t = boot()
      await t.startChild()
      await t.session.sendMessage('warm')
      assert.equal(t.session._isBusy, true)
      await t.send('first', 'u1')
      assert.deepEqual(t.acks('u1'), ['queued'])
      arm(t)
      t.session._clearMessageState()
      await settle()
      assert.equal(t.claimPending(), false, 'claim returned after rejection')
      await t.send('resend', 'u1b')
      notPending(t, 'u1b', name)
      await until(() => writes.length >= 1, 'a write')
      await accept(t, name, { expectWrites: 1 })
      assert.ok(writes[0].endsWith('User request:\nresend'))
    })
  }
})

describe('continuation seed #10093 B: queued first input refused at flush before dispatch', () => {
  const refusals = {
    'admitAtFlush returns false (FAKED onto the queued item; the input handler never sets it)': (t) => {
      t.session._outgoingQueue[0].sendOptions.admitAtFlush = () => false
    },
    'revoked connection': (t) => { t.session._outgoingQueue[0].sendOptions.isAuthorized = () => false },
    'stale /model (FAKED: queued prompt rewritten to "/model opus", session model differs)': (t) => {
      t.session.model = 'sonnet'
      t.session._outgoingQueue[0].prompt = '/model opus'
    },
  }
  for (const [name, arm] of Object.entries(refusals)) {
    it(`${name}`, async () => {
      const t = boot()
      await t.send('first', 'u1')
      assert.equal(t.session._outgoingQueue.length, 1)
      arm(t)
      await t.startChild()
      await settle()
      assert.equal(writes.length, 0, 'premise: refused before dispatch, nothing written')
      assert.equal(t.claimPending(), false)
      assert.equal(t.held()?.claimed, false, 'seed still owed')
      await t.send('resend', 'u1b')
      notPending(t, 'u1b', name)
      await until(() => writes.length >= 1, 'a write')
      await accept(t, name, { expectWrites: 1 })
    })
  }
})

describe('continuation seed #10093 C/D: CLI start paths', () => {
  it('C: Stop during startup (folder check pending) with the first input queued', async () => {
    const t = boot()
    ctl.hold = true
    t.session.start()
    assert.notEqual(t.session._pendingStartGen, null, 'premise: start pending')
    await t.send('first', 'u1')
    assert.equal(t.session._outgoingQueue.length, 1)
    t.session.interrupt()
    for (const g of gates.splice(0)) g(true)
    await settle()
    assert.equal(t.session._child, null, 'premise: no child launched')
    assert.equal(t.claimPending(), false)
    ctl.hold = false
    await t.send('resend', 'u2')
    notPending(t, 'u2', 'C')
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'C', { expectWrites: 1 })
    assert.ok(writes[0].endsWith('User request:\nresend'))
  })

  it('D1: spawn refusal at (re)spawn with the first input queued; refused input, then revival', async () => {
    const t = boot()
    await t.send('first', 'u1')
    ctl.refuse = true
    t.session.start()
    await until(() => t.session._spawnRefusal, 'refusal latched')
    assert.equal(t.claimPending(), false)
    await t.send('while-refused', 'u2')
    notPending(t, 'u2', 'D1')
    assert.equal(t.claimPending(), false, 'refused input returned its claim')
    ctl.refuse = false
    await t.send('after', 'u3')
    notPending(t, 'u3', 'D1')
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'D1', { expectWrites: 1 })
    assert.ok(writes[0].endsWith('User request:\nfirst'), `the older queued input goes first: ${writes[0].slice(-40)}`)
  })

  it('D2: failed hook-settings write at start with the first input queued', async () => {
    let fail = true
    const hook = { scopedSettingsPath: '/nonexistent/settings.json', register() {}, destroy() {}, prepareScopedSettings() {
      if (fail) throw new Error('EACCES')
      return '/nonexistent/settings.json' 
    } }
    const t = boot({ hookManager: hook })
    await t.send('first', 'u1')
    t.session.start()
    assert.ok(t.errors.some((e) => /hook settings/.test(e.message ?? '')), 'premise: write failure reported')
    assert.equal(t.session._child, null)
    assert.equal(t.claimPending(), false)
    fail = false
    await t.send('after', 'u2')
    notPending(t, 'u2', 'D2')
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'D2', { expectWrites: 1 })
    assert.ok(writes[0].endsWith('User request:\nfirst'))
  })
})

describe('continuation seed #10093 E/F: crash with the first input in _outgoingQueue', () => {
  /** Ready child, an in-flight 'warm' turn, the first input queued behind it, then a simulated SIGKILL. */
  async function crashed(tc) {
    const t = boot()
    await t.startChild()
    await t.session.sendMessage('warm')
    assert.equal(t.session._isBusy, true)
    await t.send('first', 'u1')
    assert.equal(t.session._outgoingQueue.length, 1)
    assert.equal(t.held().claimed, false)
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
      if (t.session[k]) {
        clearTimeout(t.session[k])
        t.session[k] = null 
      } 
    }
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    spawned.at(-1).kill('SIGKILL')
    await until(() => t.session._respawnScheduled, 'respawn scheduled')
    assert.equal(t.session._outgoingQueue.length, 1, 'still queued')
    assert.equal(t.claimPending(), false)
    return t
  }

  it('E: respawn refused by the gate; input refused meanwhile; then revival delivers the first input first', async (tc) => {
    const t = await crashed(tc)
    ctl.refuse = true
    tc.mock.timers.tick(1000)
    await until(() => t.session._spawnRefusal, 'refusal latched')
    assert.equal(t.claimPending(), false)
    await t.send('while-refused', 'u2')
    notPending(t, 'u2', 'E')
    assert.equal(t.claimPending(), false)
    ctl.refuse = false
    await t.send('after', 'u3')
    notPending(t, 'u3', 'E')
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'E')
    assert.ok(writes[0].endsWith('User request:\nfirst'), `first input first: ${writes[0].slice(-40)}`)
  })

  it('E2: respawn start() throws/refused hook write; next input revives', async (tc) => {
    const t = await crashed(tc)
    let fail = true
    t.session._hookManager = { scopedSettingsPath: '/nonexistent/s.json', register() {}, destroy() {}, prepareScopedSettings() {
      if (fail) throw new Error('EACCES')
      return '/nonexistent/s.json' 
    } }
    tc.mock.timers.tick(1000)
    await settle()
    assert.equal(t.session._child, null, 'premise: no child (hook write failed)')
    assert.equal(t.claimPending(), false)
    fail = false
    await t.send('after', 'u2')
    notPending(t, 'u2', 'E2')
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'E2')
    assert.ok(writes[0].endsWith('User request:\nfirst'))
  })

  it('F: respawn succeeds; the first input is delivered with no further send (#10094); next input plain', async (tc) => {
    const t = await crashed(tc)
    tc.mock.timers.tick(1000)
    await settle()
    assert.equal(writes.length, 1, 'spawn drains the queued first input without another send')
    assert.equal(writes.length, 1)
    assert.ok(writes[0].endsWith('User request:\nfirst'))
    assert.equal(t.claimPending(), false)
    await t.send('second', 'u2')
    notPending(t, 'u2', 'F')
    t.session._clearMessageState()
    await settle()
    await until(() => writes.length >= 2, 'second write after the result')
    assert.equal(writes[1], 'second')
    await accept(t, 'F', { expectWrites: 2 })
  })
})

describe('continuation seed #10093 G: dequeued item put back (_requeueDequeuedFirst) returns the flush claim', () => {
  it('CLI (cli-session ~1042): child gone at the dispatch tick', async () => {
    const t = boot()
    await t.send('first', 'u1')
    const realClaim = t.mgr.claimContinuationSeed.bind(t.mgr)
    let claimed = 0
    t.mgr.claimContinuationSeed = (id) => {
      claimed++
      const c = realClaim(id)
      t.session._processReady = false
      return c 
    }
    t.session.start()
    await until(() => claimed >= 1, 'flush claimed')
    await settle()
    t.mgr.claimContinuationSeed = realClaim
    assert.equal(writes.length, 0)
    assert.deepEqual(t.session._outgoingQueue.map((i) => i.prompt), ['first'], 'back at the front, plain')
    assert.equal(t.claimPending(), false, 'flush claim returned, not consumed')
    assert.equal(t.held()?.claimed, false)
    assert.deepEqual(t.acks('u1'), ['queued'], 'only the original queued report (the requeue must not consume)')
    t.session._processReady = true
    t.session._drainQueueOnReady()
    await settle()
    await until(() => writes.length >= 1, 'a write')
    await accept(t, 'G-cli', { expectWrites: 1 })
    assert.ok(writes[0].endsWith('User request:\nfirst'))
  })

  it('codex-app-server (~1472): a native turn opens between shift and the deferred send (FAKED via _isBusy flip)', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(root, `state-${Math.random().toString(36).slice(2)}.json`) })
    const s = new CodexAppServerSession({ cwd: '/tmp', skillsDir: root, repoSkillsDir: null })
    sessions.push(s)
    s.on('error', () => {})
    const turnTexts = []
    s._client = { request: async (method, params) => {
      if (method === 'turn/start') {
        turnTexts.push(JSON.stringify(params))
        s.recorder.write(params.input.map((i) => i.text ?? '').join('')) 
      } return { turn: { id: 't1' } } 
    } }
    s._processReady = true
    s._threadId = 'thr'
    const t = wire(mgr, s, [])
    s._isBusy = true // a turn is running, so the handler's first input queues
    await t.send('first', 'u1')
    assert.deepEqual(t.acks('u1'), ['queued'])
    assert.equal(s._outgoingQueue.length, 1)
    assert.equal(t.held().claimed, false)
    // The turn ends; the drain shifts the item; a native notification opens a turn before its deferred send.
    s._isBusy = false
    const realClaim = mgr.claimContinuationSeed.bind(mgr)
    let claimed = 0
    mgr.claimContinuationSeed = (id) => {
      claimed++
      const c = realClaim(id)
      s._isBusy = true
      return c 
    }
    s.dequeueNextOutgoing()
    await until(() => claimed >= 1, 'flush claimed')
    await settle()
    mgr.claimContinuationSeed = realClaim
    assert.equal(turnTexts.length, 0, 'nothing written')
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['first'], 'put back at the front, plain')
    assert.equal(t.claimPending(), false, 'flush claim returned, not consumed by the queued report')
    assert.equal(t.held()?.claimed, false)
    // The native turn ends; the item flushes again and carries the transcript once.
    s._isBusy = false
    s.dequeueNextOutgoing()
    await until(() => turnTexts.length >= 1, 'turn/start')
    await settle()
    assert.equal(turnTexts.length, 1)
    assert.equal(turnTexts.reduce((n, w) => n + count(w), 0), 1, 'transcript once')
    assert.match(turnTexts[0], /User request:\\nfirst/)
    assert.equal(t.claimPending(), false)
    assert.equal(t.held(), undefined, 'consumed by the accepted dispatch')
    // a new input is accepted
    s._isBusy = false
    await t.send('later', 'u2')
    notPending(t, 'u2', 'G-codex')
    assertSeedOutcome(t, { seedText: t.seedText })
  })
})


describe('continuation seed #10093 remaining queue routes', () => {
  it('cancel_queued leaves the seed owed to the resend', async () => {
    const h = boot()
    await h.send('first', 'u1')
    assert.equal(h.session.cancelQueuedMessage('u1'), true)
    assertSeedInvariant(h)
    await h.startChild()
    await h.send('resend', 'u2')
    await accept(h, 'cancel_queued', { expectWrites: 1 })
  })

  it('Docker inherits CLI queue settlement on its fake exec child', async () => {
    const h = boot({ docker: true })
    await h.send('first', 'u1')
    assertSeedInvariant(h)
    await h.startChild()
    await accept(h, 'Docker', { expectWrites: 1 })
  })

  for (const route of ['TurnDriver', 'wake']) {
    it(`${route} uses its real flush predicate and returns the seed before the resend`, async () => {
      const h = boot()
      let allowed = true
      let checks = 0
      const admit = () => {
        checks++
        return allowed 
      }
      let driver
      let outcome
      if (route === 'TurnDriver') {
        driver = new TurnDriver({ sessionManager: h.mgr })
        driver.driveTurn('s1', 'scheduled', { admit, label: 'seed-10093' }).then(
          (value) => { outcome = value }, (err) => { outcome = err.code },
        )
      } else {
        outcome = wakeSession(h.session, 'wake', { turnInput: true, clientMessageId: 'chroxy-bg-seed',
          admitAtFlush: admit, seedSource: { sessionManager: h.mgr, sessionId: 's1' },
        })
      }
      try {
        await settle()
        assert.equal(h.session._outgoingQueue.length, 1)
        assertSeedInvariant(h)
        allowed = false
        await h.startChild()
        assert.ok(checks >= 1, 'the real caller predicate ran')
        assert.equal(writes.length, 0, 'flush refused before any write')
        assert.equal(h.held()?.claimed, false)
        if (route === 'TurnDriver') assert.equal(outcome, 'NOT_ADMITTED')
        await h.send('resend', 'u2')
        await accept(h, route, { expectWrites: 1 })
      } finally { driver?.dispose() }
    })
  }

  it('claude-sdk real busy branch queues without a claim and flushes the complete seed once', async () => {
    const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(root, 'sdk-state.json') })
    const session = new SdkSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    sessions.push(session)
    session.on('error', () => {})
    session._fetchSupportedModels = () => {}
    session._callQuery = ({ prompt }) => {
      session.recorder.write(typeof prompt === 'string' ? prompt : session.recorder.attempts.at(-1).prompt)
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-test', model: 'claude-x', tools: [] }
        yield { type: 'result', session_id: 'sdk-test', total_cost_usd: 0, duration_ms: 1, num_turns: 1, usage: {} }
      })()
    }
    const h = wire(mgr, session, [])
    try {
      session._isBusy = true
      await h.send('first', 'u1')
      assert.deepEqual(h.acks('u1'), ['queued'])
      assertSeedInvariant(h)
      session._isBusy = false
      session.dequeueNextOutgoing()
      await until(() => !h.recorder.pending && h.recorder.writes.length === 1, 'SDK turn done')
      await h.send('later', 'u2')
      await until(() => !h.recorder.pending && h.recorder.writes.length === 2, 'SDK later turn done')
      assertSeedOutcome(h, { seedText: h.seedText })
    } finally { await session.destroy() }
  })

  for (const refusal of [false, true]) {
    it(`ACP real queue branch consumes at write${refusal ? ', even when the agent later refuses' : ''}`, async () => {
      const Acp = createAcpSessionClass({ id: 'acp-seed-test', command: 'unused-test-command' })
      const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(root, `acp-${refusal}.json`) })
      const session = new Acp({ cwd: root, skillsDir: root, repoSkillsDir: null })
      sessions.push(session)
      session.on('error', () => {})
      session._processReady = true
      session._sessionId = 'acp-native'
      session._buildFirstTurnPrefix = () => ''
      session._connectionIsDown = async () => false
      let calls = 0
      session._connection = { close() {}, agent: { request(_method, params) {
        session.recorder.write(params.prompt.map((i) => i.text).join(''))
        calls++
        if (refusal && calls === 1) return Promise.reject(Object.assign(new Error('refused after write'), { code: -32600 }))
        return Promise.resolve({ stopReason: 'end_turn' })
      } } }
      const h = wire(mgr, session, [])
      try {
        session._isBusy = true
        await h.send('first', 'u1')
        assertSeedInvariant(h)
        session._isBusy = false
        session.dequeueNextOutgoing()
        await settle()
        assert.equal(h.held(), undefined, 'ACP admission at write consumes the seed')
        await h.send('resend', 'u2')
        assertSeedOutcome(h, { seedText: h.seedText })
        assert.equal(h.recorder.writes[1].text, 'resend', 'ACP refusal after write stays consumed by design')
      } finally { await session.destroy() }
    })
  }
})
