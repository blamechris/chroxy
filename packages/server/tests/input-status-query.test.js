import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { createMockSession, nsCtx } from './test-helpers.js'
import { principalClient } from './principal-test-helpers.js'
import { CodexAppServerSession, TURN_START_ADMISSION_DEADLINE_MS } from '../src/codex-app-server-session.js'
import { WsServer } from '../src/ws-server.js'
import { PRINCIPAL_OUTGOING_ALLOWED } from '../src/principal-policy.js'
import { INPUT_DEDUP_MAX_PER_SESSION, INPUT_RELEASED_MAX_PER_SESSION } from '../src/handlers/input-handlers.js'

function fixture(overrides = {}) {
  let now = 1_000
  let finish
  let querySocket
  const frames = []
  const session = createMockSession()
  session.sendMessage = (_text, _attachments, opts) => { finish = opts.onInputAdmission }
  const ctx = nsCtx({
    sessionManager: {
      getSession: (id) => id === 's1' ? { session, cwd: '/tmp' } : null,
      isBudgetPaused: () => false,
      recordUserInput: () => {}, touchActivity: () => {},
      getHistoryCount: () => 0,
    },
    send: (ws, frame) => { if (!ws.closed) frames.push({ ws, frame }) },
    broadcast: () => {}, broadcastToSession: () => {}, updatePrimary: () => {},
    getPrimary: () => null,
    checkpointManager: { createCheckpoint: async () => {} },
  })
  ctx.now = () => now
  ctx.inputDedupTtlMs = 100
  const client = {
    id: 'old', authenticated: true, isPrimaryToken: true, activeSessionId: 's1',
    clientCapabilities: new Set(['input_context_v1', 'input_status_query_v1', 'queued_outcome_v1']),
    ...overrides,
  }
  const ws = {}
  let register = () => {}
  const query = async (who = { ...client, id: 'new' }, requests = [{ clientMessageId: 'm1' }], sessionId = 's1') => {
    const socket = {}
    querySocket = socket
    register(socket, who)
    await handleSessionMessage(socket, who, { type: 'input_status_query', sessionId, requests }, ctx)
    return frames.filter((row) => row.ws === socket).map((row) => row.frame)
  }
  return {
    ctx, client, ws, frames, query,
    get querySocket() { return querySocket },
    onSocket: (fn) => { register = fn },
    replaceSession: (value) => { ctx.sessions.sessionManager.getSession = (id) => id === 's1' ? { session: value, cwd: '/tmp' } : null },
    send: (clientMessageId = 'm1') => handleSessionMessage(ws, client, { type: 'input', sessionId: 's1', data: 'hello', clientMessageId }, ctx),
    finish: (admission) => finish(admission),
    advance: () => { now += 101 },
  }
}

const uncertain = { status: 'uncertain', delivery: 'unknown', reason: 'provider_admission_uncertain', message: 'May not have been delivered', retrySafe: false }
const refused = { status: 'rejected', delivery: 'not_dispatched', reason: 'not_admitted', message: 'Not sent', retrySafe: true }

describe('input status recovery after reconnect', () => {
  it('reclaims pending-pull slots from closed sockets even before garbage collection', async () => {
    const f = fixture()
    await f.send()
    f.ws.closed = true
    const closed = []
    for (let i = 0; i < 64; i++) {
      await f.query({ ...f.client, id: `closed-${i}` })
      f.querySocket.readyState = 3
      closed.push(f.querySocket)
    }
    await f.query({ ...f.client, id: 'current' })
    const socket = f.querySocket
    f.finish(uncertain)
    assert.equal(f.frames.find(row => row.ws === socket)?.frame.status, 'uncertain')
    assert.equal(closed.length, 64, 'old socket references remain live throughout the assertion')
  })

  it('bounds concurrent pending pulls on a retained record', async () => {
    const f = fixture()
    await f.send()
    f.ws.closed = true
    const sockets = []
    for (let i = 0; i < 65; i++) {
      await f.query({ ...f.client, id: `live-${i}` })
      sockets.push(f.querySocket)
    }
    f.finish(uncertain)
    assert.equal(f.frames.filter(row => sockets.includes(row.ws)).length, 64)
    assert.ok(!f.frames.some(row => row.ws === sockets[64]))
  })

  for (const outcome of [uncertain, refused]) {
    it(`answers a pending pull when ${outcome.status} settles after reconnect`, async () => {
      const f = fixture()
      await f.send()
      f.ws.closed = true
      assert.deepEqual(await f.query(), [])
      const socket = f.querySocket
      f.finish(outcome)
      f.finish(outcome)
      const acks = f.frames.filter(row => row.ws === socket).map(row => row.frame)
      assert.equal(acks.length, 1)
      assert.equal(acks[0].status, outcome.status)
    })
  }

  for (const change of ['revoked', 'scope', 'expired', 'closed', 'credential']) {
    it(`drops a pending pull when ${change} before settlement`, async () => {
      const f = fixture()
      await f.send()
      f.ws.closed = true
      const client = { ...f.client, id: 'new' }
      await f.query(client)
      const socket = f.querySocket
      if (change === 'revoked') f.ctx.transport.isConnectionAuthorized = () => false
      if (change === 'scope') client.boundSessionId = 's2'
      if (change === 'expired') f.advance()
      if (change === 'closed') socket.readyState = 3
      if (change === 'credential') { client.isPrimaryToken = false; client.pairingCredential = 'other' }
      f.finish(uncertain)
      assert.deepEqual(f.frames.filter(row => row.ws === socket), [])
    })
  }

  it('recovers the actual Codex admission deadline on a reconnected socket', async tc => {
    tc.mock.timers.enable({ apis: ['setTimeout'] })
    const session = new CodexAppServerSession({ cwd: '/tmp', skillsDir: '/tmp', repoSkillsDir: null })
    const rpc = Promise.withResolvers()
    session._client = { kill() {}, request: () => rpc.promise }
    session._processReady = true
    session._threadId = 'thread'
    session._buildCombinedSkillsPrefix = () => ''
    session._observeNativeSettings = () => {}
    tc.after(async () => { await session.destroy(); rpc.resolve({ turn: { id: 'cleanup' } }) })
    const f = fixture()
    f.ctx.inputDedupTtlMs = 60_000
    f.replaceSession(session)
    await f.send()
    f.ws.closed = true
    await f.query()
    const socket = f.querySocket
    tc.mock.timers.tick(TURN_START_ADMISSION_DEADLINE_MS)
    const ack = f.frames.find(row => row.ws === socket)?.frame
    assert.equal(ack?.status, 'uncertain')
    assert.equal(ack?.reason, 'turn_start_uncertain')
    assert.equal(ack?.attempt, 1)
  })

  for (const outcome of [uncertain, refused, { status: 'accepted', delivery: 'dispatch_started' }, { status: 'queued', delivery: 'queued' }]) {
    it(`recovers ${outcome.status} settled after the original socket closed`, async () => {
      const f = fixture()
      await f.send()
      assert.equal(f.frames.at(-1).frame.reason, 'admission_pending')
      f.ws.closed = true
      f.finish(outcome)
      const [ack] = await f.query()
      assert.ok(ack, 'a reconnect must recover the final ack')
      assert.equal(ack.status, outcome.status)
      assert.equal(ack.delivery, outcome.delivery)
      assert.equal(ack.reason, outcome.reason)
      assert.equal(ack.attempt, 1)
      assert.equal(ack.retrySafe, outcome.retrySafe === true)
      assert.equal(f.frames.length, 2, 'only provisional and queried acknowledgements are delivered')
    })
  }

  it('replays exactly the live acknowledgement without changing its fields', async () => {
    const f = fixture()
    await f.send()
    f.finish(uncertain)
    const liveAck = structuredClone(f.frames.at(-1).frame)
    assert.deepEqual(await f.query(), [liveAck])
  })

  for (const outcome of [uncertain, refused, { status: 'accepted', delivery: 'dispatch_started' }]) {
    it(`retains post-queue ${outcome.status} independently of the original socket's capabilities`, async () => {
      const f = fixture({ clientCapabilities: new Set(['input_context_v1']) })
      await f.send()
      f.finish({ status: 'queued', delivery: 'queued' })
      const before = f.frames.length
      const newer = { ...f.client, id: 'new', clientCapabilities: new Set(['input_status_query_v1']) }
      assert.equal((await f.query(newer))[0]?.status, 'queued')
      const socket = f.querySocket
      f.finish(outcome)
      assert.equal(f.frames.filter(row => row.ws === f.ws).length, before, 'legacy live sender gets no post-queue ack')
      const acks = f.frames.filter(row => row.ws === socket).map(row => row.frame)
      assert.deepEqual(acks.map(ack => ack.status), ['queued', outcome.status])
      assert.equal(acks.at(-1).afterQueued, true)
    })
  }

  it('does not answer a pending admission, unknown id, wrong attempt, expired record or absent capability', async () => {
    const f = fixture()
    await f.send()
    assert.deepEqual(await f.query(), [])
    f.finish(uncertain)
    assert.deepEqual(await f.query(f.client, [{ clientMessageId: 'unknown' }]), [])
    assert.deepEqual(await f.query(f.client, [{ clientMessageId: 'm1', attempt: 2 }]), [])
    assert.equal((await f.query(f.client, [{ clientMessageId: 'm1', attempt: 1 }])).length, 1)
    assert.deepEqual(await f.query({ ...f.client, clientCapabilities: new Set() }), [])
    f.advance()
    assert.deepEqual(await f.query(), [])
  })

  it('isolates pairing credentials and bound sessions even when device ids match', async () => {
    const f = fixture({ isPrimaryToken: false, pairingCredential: 'credential-a', boundSessionId: 's1', deviceInfo: { deviceId: 'same' } })
    await f.send()
    f.ws.closed = true
    f.finish(refused)
    assert.equal((await f.query()).length, 1)
    for (const over of [{ pairingCredential: 'credential-b' }, { boundSessionId: 's2' }, { pairingCredential: null, isPrimaryToken: true }]) {
      assert.deepEqual(await f.query({ ...f.client, ...over }), [])
    }
    assert.deepEqual(await f.query(f.client, [{ clientMessageId: 'm1' }], 's2'), [])
    const record = f.ctx.runtime.inputDedupRecords.get('s1').get('m1')
    assert.ok(!JSON.stringify(record).includes('credential-a'), 'retained record must not contain a raw credential')
  })

  it('does not answer an anonymous or unauthorized connection', async () => {
    const f = fixture()
    await f.send()
    f.finish(uncertain)
    assert.deepEqual(await f.query({ ...f.client, isPrimaryToken: false }), [])
    f.ctx.transport.isConnectionAuthorized = () => false
    assert.deepEqual(await f.query(), [])
  })

  it('bounds the list and emits each requested id only once', async () => {
    const f = fixture()
    await f.send()
    f.finish(uncertain)
    assert.deepEqual(await f.query(f.client, Array.from({ length: 65 }, () => ({ clientMessageId: 'm1' }))), [])
    assert.equal((await f.query(f.client, Array.from({ length: 64 }, () => ({ clientMessageId: 'm1' })))).length, 1)
  })

  it('keeps a refusal recoverable while allowing an explicit resend with a new attempt', async () => {
    const f = fixture()
    await f.send()
    f.finish(refused)
    assert.equal((await f.query())[0]?.status, 'rejected')
    await f.send()
    f.finish(uncertain)
    assert.equal((await f.query())[0]?.attempt, 2)
    assert.deepEqual(await f.query(f.client, [{ clientMessageId: 'm1', attempt: 1 }]), [])
  })

  it('checks principal identity and current session grant before replying', async () => {
    const f = fixture()
    await f.send()
    f.finish(uncertain)
    // Principal input remains independently gated; seed its retained ownership to
    // exercise the read path without bypassing that mutation gate.
    const record = f.ctx.runtime.inputDedupRecords.get('s1').get('m1')
    record.ownerKey = 'principal:pr-1'
    const client = principalClient({ clientCapabilities: f.client.clientCapabilities, principal: { constraints: { sessionIds: ['s1'] } } })
    assert.equal((await f.query(client)).length, 1)
    assert.deepEqual(await f.query({ ...client, principal: { ...client.principal, principalId: 'pr-2' } }), [])
    assert.deepEqual(await f.query({ ...client, principal: { ...client.principal, constraints: { sessionIds: ['s2'] } } }), [])
  })

  function seedAdmitted(f, count) {
    const records = new Map()
    for (let i = 0; i < count; i++) {
      records.set(`seed-${i}`, { sessionId: 's1', clientMessageId: `seed-${i}`, hash: 'seed', status: 'uncertain', delivery: 'unknown', expiresAt: 1e12, tombstoneExpiresAt: 1e12 })
    }
    f.ctx.runtime.inputDedupRecords = new Map([['s1', records]])
    return records
  }
  const capacityAcks = (f) => f.frames.filter(row => row.frame.reason === 'dedup_capacity')

  it('does not let a retained refusal take an admission slot', async () => {
    const f = fixture()
    const records = seedAdmitted(f, INPUT_DEDUP_MAX_PER_SESSION - 1)
    await f.send('m1')
    f.finish(refused)
    assert.equal(records.get('m1')?.released, true, 'the refusal stays recoverable')
    await f.send('m2')
    assert.deepEqual(capacityAcks(f), [], 'a new send is admitted as on main')
    assert.equal(records.get('m2')?.released, undefined)
    assert.equal((await f.query(f.client, [{ clientMessageId: 'm1' }]))[0]?.status, 'rejected')
  })

  it('still refuses a new send once admission reservations are full', async () => {
    const f = fixture()
    seedAdmitted(f, INPUT_DEDUP_MAX_PER_SESSION)
    await f.send('m1')
    assert.equal(capacityAcks(f).length, 1)
  })

  it('does not let a resend of a released id exceed admission capacity', async () => {
    const f = fixture()
    const records = seedAdmitted(f, INPUT_DEDUP_MAX_PER_SESSION - 1)
    await f.send('m1')
    f.finish(refused)
    records.set('filler', { sessionId: 's1', clientMessageId: 'filler', hash: 'seed', status: 'uncertain', delivery: 'unknown', expiresAt: 1e12, tombstoneExpiresAt: 1e12 })
    await f.send('m1')
    assert.equal(capacityAcks(f).length, 1)
  })

  it('bounds retained refusals separately and drops the oldest first', async () => {
    const f = fixture()
    f.ctx.inputDedupTtlMs = 60_000
    for (let i = 0; i <= INPUT_RELEASED_MAX_PER_SESSION; i++) {
      await f.send(`r${i}`)
      f.finish(refused)
    }
    const records = f.ctx.runtime.inputDedupRecords.get('s1')
    const released = [...records.values()].filter(record => record.released)
    assert.equal(released.length, INPUT_RELEASED_MAX_PER_SESSION)
    assert.equal(records.has('r0'), false)
    assert.equal(records.get(`r${INPUT_RELEASED_MAX_PER_SESSION}`)?.released, true)
  })

  it('drops the least recently released refusal, not the id reserved first', async () => {
    const f = fixture()
    f.ctx.inputDedupTtlMs = 60_000
    for (let i = 0; i < INPUT_RELEASED_MAX_PER_SESSION; i++) {
      await f.send(`r${i}`)
      f.finish(refused)
    }
    // r0 is refused again: a fresh refusal under the id that was reserved first.
    await f.send('r0')
    f.finish(refused)
    const renewed = f.ctx.runtime.inputDedupRecords.get('s1').get('r0').attempt
    await f.send('extra')
    f.finish(refused)
    const records = f.ctx.runtime.inputDedupRecords.get('s1')
    assert.equal(records.has('r1'), false, 'the oldest refusal is dropped')
    assert.equal(records.get('r0')?.attempt, renewed)
    assert.equal((await f.query(f.client, [{ clientMessageId: 'r0', attempt: renewed }]))[0]?.status, 'rejected')
  })

  it('forgets a retained refusal when its recovery window ends', async () => {
    const f = fixture()
    await f.send('m1')
    f.finish(refused)
    f.advance()
    await f.send('m2')
    assert.equal(f.ctx.runtime.inputDedupRecords.get('s1').has('m1'), false)
  })

  // The production outbound choke point (WsServer._send and its connection
  // check), in place of the fixture's pass-through send.
  function productionSend(f, { live = () => true, principalState = () => 'live' } = {}) {
    const server = Object.create(WsServer.prototype)
    server.clients = new Map([[f.ws, f.client]])
    server.sessionManager = f.ctx.sessions.sessionManager
    server._principalLeases = null
    server._pairingManager = { isSessionTokenLive: (credential) => live(credential) }
    server._principalState = (client) => principalState(client)
    server._clientSend = (ws, _client, frame) => { if (!ws.closed) f.frames.push({ ws, frame }); return true }
    server._endCredentialConnection = (ws) => { ws.closed = true }
    f.ctx.transport.send = (ws, frame) => server._send(ws, frame)
    f.ctx.transport.isConnectionAuthorized = (client) => server._isConnectionAuthorized(client)
    f.onSocket((socket, who) => server.clients.set(socket, who))
    return server
  }

  it('delivers a recovered acknowledgement to a bound paired client through the production send', async () => {
    const f = fixture({ isPrimaryToken: false, pairingCredential: 'cred-a', boundSessionId: 's1' })
    productionSend(f)
    await f.send()
    f.ws.closed = true
    f.finish(uncertain)
    const acks = await f.query()
    assert.equal(acks.length, 1)
    assert.equal(acks[0].type, 'input_ack')
    assert.equal(acks[0].status, 'uncertain')
  })

  it('suppresses a delayed recovered acknowledgement once the pairing credential is no longer live', async () => {
    let live = true
    const f = fixture({ isPrimaryToken: false, pairingCredential: 'cred-a', boundSessionId: 's1' })
    productionSend(f, { live: () => live })
    await f.send()
    f.ws.closed = true
    assert.deepEqual(await f.query(), [])
    const socket = f.querySocket
    live = false
    f.finish(uncertain)
    assert.deepEqual(f.frames.filter(row => row.ws === socket), [])
    assert.equal(socket.closed, true, 'the production check also ends the stale connection')
  })

  it('filters a recovered acknowledgement for a principal through frameForPrincipal', async () => {
    let state = 'live'
    const f = fixture()
    productionSend(f, { principalState: () => state })
    await f.send()
    f.ws.closed = true
    // Principal input is gated elsewhere, so seed ownership to reach the read path.
    f.ctx.runtime.inputDedupRecords.get('s1').get('m1').ownerKey = 'principal:pr-1'
    const granted = principalClient({ id: 'p-granted', clientCapabilities: f.client.clientCapabilities, principal: { constraints: { sessionIds: ['s1'] } } })
    assert.deepEqual(await f.query(granted), [])
    const socket = f.querySocket
    f.finish(uncertain)
    const acks = f.frames.filter(row => row.ws === socket).map(row => row.frame)
    assert.equal(acks.length, 1)
    for (const key of Object.keys(acks[0])) assert.ok(PRINCIPAL_OUTGOING_ALLOWED.input_ack.includes(key), key)
    const narrow = principalClient({ id: 'p-narrow', clientCapabilities: f.client.clientCapabilities, principal: { constraints: { sessionIds: ['s2'] } } })
    assert.deepEqual(await f.query(narrow), [])
    state = 'revoked'
    assert.deepEqual(await f.query(granted), [])
  })

  it('refuses another credential\'s input id without any field of the retained record', async () => {
    const f = fixture({ isPrimaryToken: false, pairingCredential: 'cred-a' })
    await f.send()
    f.finish({ status: 'accepted', delivery: 'dispatch_started' })
    const record = structuredClone({ ...f.ctx.runtime.inputDedupRecords.get('s1').get('m1'), statusQueries: undefined, finalAck: undefined })
    const other = {}
    const sendAs = (who, socket) => handleSessionMessage(socket, who, { type: 'input', sessionId: 's1', data: 'hello', clientMessageId: 'm1' }, f.ctx)
    await sendAs({ ...f.client, id: 'b', pairingCredential: 'cred-b' }, other)
    const acks = f.frames.filter(row => row.ws === other).map(row => row.frame)
    assert.equal(acks.length, 1)
    assert.equal(acks[0].status, 'rejected')
    assert.equal(acks[0].reason, 'payload_mismatch')
    assert.equal(acks[0].acceptedAt, undefined)
    assert.notEqual(acks[0].attempt, record.attempt)
    const after = f.ctx.runtime.inputDedupRecords.get('s1').get('m1')
    assert.equal(after.delivery, 'dispatch_started')
    assert.equal(after.attempt, record.attempt)
    // The same credential on another device still deduplicates.
    const same = {}
    await sendAs({ ...f.client, id: 'a2' }, same)
    assert.equal(f.frames.find(row => row.ws === same)?.frame.status, 'duplicate')
  })
})
