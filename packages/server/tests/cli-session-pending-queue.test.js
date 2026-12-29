import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Writable, Readable } from 'node:stream'
import { CliSession } from '../src/cli-session.js'

/**
 * Input that arrives while the CLI child is not ready (pre-spawn, respawn).
 *
 * #10103: it waits in the shared outgoing queue (BaseSession `_outgoingQueue`),
 * the same queue a busy session uses, instead of a CLI-only startup queue, so
 * every queued send leaves in arrival order. Verifies FIFO ordering, the shared
 * overflow cap, and that the warmup drain (`_drainQueueOnReady`) sends one item
 * and the rest follow turn by turn. The cross-queue ordering itself is pinned in
 * cli-session-queue-arrival-order.test.js.
 */

// #6027: destroy() every constructed session after each test so the
// sendMessage-armed _hardTimeout/_streamStallTimeout don't outlive the suite
// (keeping it alive without --test-force-exit). destroy() is idempotent.
const _createdSessions = []
afterEach(() => {
  for (const s of _createdSessions) {
    // Null the mock child first: destroy() otherwise arms a 3s forceKillTimer
    // cleared only by a real child's 'close' event, which the mock never emits.
    s._child = null
    try { const r = s.destroy(); if (r && typeof r.catch === 'function') r.catch(() => {}) } catch {}
  }
  _createdSessions.length = 0
})

function createSession(opts = {}) {
  const session = new CliSession({ cwd: '/tmp', ...opts })
  _createdSessions.push(session)
  return session
}

function createMockChild() {
  const child = new EventEmitter()
  child.stdin = new Writable({ write(chunk, enc, cb) { cb() } })
  child.stdout = new Readable({ read() {} })
  child.stderr = new Readable({ read() {} })
  child.pid = 12345
  child.kill = () => true
  child.killed = false
  return child
}

const tick = () => new Promise((r) => process.nextTick(r))

function captureWrites(session) {
  const written = []
  const mockChild = createMockChild()
  mockChild.stdin = new Writable({ write(chunk, enc, cb) { written.push(chunk.toString()); cb() } })
  session._child = mockChild
  return written
}
const promptOf = (line) => JSON.parse(line.trim()).message.content[0].text

function clearTurnTimers(session) {
  for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
    if (session[k]) { clearTimeout(session[k]); session[k] = null }
  }
}

describe('CliSession not-ready input — initial state', () => {
  it('has no separate startup queue (#10103)', () => {
    const session = createSession()
    assert.equal(session._pendingQueue, undefined)
    assert.deepEqual(session._outgoingQueue, [])
  })

  it('does not have _pendingMessage property', () => {
    const session = createSession()
    assert.ok(!Object.prototype.hasOwnProperty.call(session, '_pendingMessage'))
  })
})

describe('CliSession not-ready input — queuing when not ready', () => {
  it('enqueues a single message in the outgoing queue when process not ready', () => {
    const session = createSession()
    session._processReady = false
    const queued = []
    session.on('message_queued', (e) => queued.push(e))

    session.sendMessage('first')

    assert.equal(session._outgoingQueue.length, 1)
    const id = session._outgoingQueue[0].sendOptions.clientMessageId
    assert.ok(/^srv-[a-f0-9]{32}$/.test(id))
    assert.deepStrictEqual(session._outgoingQueue[0], { prompt: 'first', attachments: undefined, sendOptions: { clientMessageId: id } })
    assert.equal(session._isBusy, false)
    assert.deepEqual(queued, [{ clientMessageId: id, origin: 'daemon', text: 'first', queueLength: 1 }])
  })

  it('enqueues several messages in FIFO order', () => {
    const session = createSession()
    session._processReady = false

    session.sendMessage('msg-1')
    session.sendMessage('msg-2')
    session.sendMessage('msg-3')

    assert.deepEqual(session._outgoingQueue.map((m) => m.prompt), ['msg-1', 'msg-2', 'msg-3'])
  })

  it('preserves attachments and options in queued entry', () => {
    const session = createSession()
    session._processReady = false
    const attachments = [{ type: 'image', data: 'base64data' }]
    const options = { isVoice: true }

    session.sendMessage('with-attachments', attachments, options)

    assert.equal(session._outgoingQueue.length, 1)
    assert.deepStrictEqual(session._outgoingQueue[0].attachments, attachments)
    const id = session._outgoingQueue[0].sendOptions.clientMessageId
    assert.ok(/^srv-[a-f0-9]{32}$/.test(id))
    assert.deepStrictEqual(session._outgoingQueue[0].sendOptions, { ...options, clientMessageId: id })
    assert.deepStrictEqual(options, { isVoice: true })
  })
})

describe('CliSession not-ready input — overflow guard (the shared outgoing cap)', () => {
  it('emits a queue_full error and discards the 11th message', () => {
    const session = createSession()
    session._processReady = false
    const errors = []
    const admissions = []
    session.on('error', (e) => errors.push(e))

    for (let i = 1; i <= 10; i++) session.sendMessage(`msg-${i}`)
    assert.equal(errors.length, 0, 'no error while within the cap')
    session.sendMessage('msg-11-overflow', undefined, { onInputAdmission: (a) => admissions.push(a) })

    assert.equal(session._outgoingQueue.length, 10, 'queue must stay at 10')
    assert.equal(errors.length, 1, 'exactly one error emitted')
    assert.equal(errors[0].code, 'queue_full')
    assert.ok(!session._outgoingQueue.some((m) => m.prompt === 'msg-11-overflow'))
    assert.equal(admissions[0]?.reason, 'queue_full')
  })
})

describe('CliSession not-ready input — warmup drain (_drainQueueOnReady)', () => {
  it('sends the first queued message on the next tick and keeps the rest queued', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('first-pending')
    session.sendMessage('second-pending')

    const written = captureWrites(session)
    session._processReady = true
    session._drainQueueOnReady()
    assert.equal(written.length, 0, 'the dispatch is deferred like every outgoing flush')
    assert.equal(session.hasDequeueInFlight, true)
    await tick()
    clearTurnTimers(session)

    assert.deepEqual(written.map(promptOf), ['first-pending'])
    assert.deepEqual(session._outgoingQueue.map((m) => m.prompt), ['second-pending'])
    assert.equal(session._isBusy, true)
  })

  it('does not drain when the session is already busy', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('should-stay')
    const written = captureWrites(session)
    session._processReady = true
    session._isBusy = true
    session._drainQueueOnReady()
    await tick()
    assert.equal(written.length, 0)
    assert.deepEqual(session._outgoingQueue.map((m) => m.prompt), ['should-stay'])
  })

  it('does not drain a second item while one is already on its way', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('a')
    session.sendMessage('b')
    const written = captureWrites(session)
    session._processReady = true
    session._drainQueueOnReady()
    session._drainQueueOnReady()
    await tick()
    clearTurnTimers(session)
    assert.deepEqual(written.map(promptOf), ['a'])
    assert.deepEqual(session._outgoingQueue.map((m) => m.prompt), ['b'])
  })

  it('does not drain while the process is not ready', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('queued')
    const written = captureWrites(session)
    session._drainQueueOnReady()
    await tick()
    assert.equal(written.length, 0)
    assert.equal(session._outgoingQueue.length, 1)
  })
})

describe('CliSession not-ready input — drain via _clearMessageState', () => {
  it('full chain: warmup + each result drain all 3 queued messages in FIFO order', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('first')
    session.sendMessage('second')
    session.sendMessage('third')

    const written = captureWrites(session)
    session._processReady = true
    session._drainQueueOnReady()
    await tick()
    clearTurnTimers(session)
    assert.deepEqual(written.map(promptOf), ['first'])

    for (const expected of [['first', 'second'], ['first', 'second', 'third']]) {
      session._clearMessageState()
      await tick()
      clearTurnTimers(session)
      assert.deepEqual(written.map(promptOf), expected)
    }
    assert.equal(session._outgoingQueue.length, 0)
  })

  it('does not drain when process is not ready (mid-respawn)', async () => {
    const session = createSession()
    const written = captureWrites(session)
    session._processReady = false
    session.sendMessage('queued')

    session._isBusy = true
    session._clearMessageState()
    await tick()

    assert.equal(session._outgoingQueue.length, 1)
    assert.equal(written.length, 0)
  })

  it('does not drain after destroy() is called', async () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('should-not-send')
    const written = captureWrites(session)
    session._processReady = true

    session._isBusy = true
    session._clearMessageState()
    session._destroying = true
    await tick()

    assert.equal(written.length, 0, 'no message should be written after destroy()')
  })
})

describe('CliSession not-ready input — busy path uses the same queue', () => {
  it('queues a busy send into _outgoingQueue behind input queued while not ready', () => {
    const session = createSession()
    session._processReady = false
    session.sendMessage('startup')
    session._processReady = true
    session._child = createMockChild()
    session._isBusy = true
    const errors = []
    session.on('error', (e) => errors.push(e))

    session.sendMessage('follow-up')

    assert.equal(errors.length, 0)
    assert.deepEqual(session._outgoingQueue.map((m) => m.prompt), ['startup', 'follow-up'])
  })
})
