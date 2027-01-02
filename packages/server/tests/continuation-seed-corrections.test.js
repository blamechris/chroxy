import { after, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { JsonlSubprocessSession } from '../src/jsonl-subprocess-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { SessionManager } from '../src/session-manager.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'
import { wakeSession } from '../src/session-wake.js'

const root = mkdtempSync(join(tmpdir(), 'seed-corrections-'))
after(() => rmSync(root, { recursive: true, force: true }))
const tick = () => new Promise(resolve => setImmediate(resolve))
const seed = () => buildContinuationSeed([
  { type: 'message', messageType: 'user_input', content: 'Archived correction question' },
  { type: 'message', messageType: 'response', content: 'Archived correction answer' },
])

function fixture(t, Session = DockerSession) {
  const session = new Session({ cwd: root, skillsDir: root, repoSkillsDir: null })
  session.on('error', () => {})
  const manager = new SessionManager({ skipPreflight: true, stateFilePath: join(root, `${Math.random()}.json`) })
  manager._sessions.set('s1', { session, name: 'S', cwd: root })
  manager._continuationSeeds.set('s1', { seed: seed(), claimed: false, claimedAt: 0, token: null })
  const writes = []
  const dequeues = []
  const barriers = []
  session.on('message_dequeued', event => dequeues.push(event))
  if (Session === DockerSession) {
    session._containerId = 'abcdef0123456789'
    session._spawnDocker = () => {
      const c = new EventEmitter()
      c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
      c.kill = () => {}
      c.stdin.on('data', data => writes.push(JSON.parse(String(data)).message.content.map(b => b.text).join('')))
      return c
    }
  }
  if (Session === CodexAppServerSession) {
    session._threadId = 'thread-corrections'
    session._processReady = true
    session._client = { kill() {}, request(method, params) {
      if (method === 'turn/start') {
        writes.push(params.input.map(i => i.text ?? '').join(''))
        return Promise.resolve({ turn: { id: `turn-${writes.length}` } })
      }
      return Promise.resolve({})
    } }
  }
  const hold = () => {
    const entered = Promise.withResolvers()
    const barrier = Promise.withResolvers()
    barriers.push(barrier)
    const writer = manager._persistence._writer
    let held = false
    manager._persistence._writer = request => {
      if (!request.durable || held) return writer(request)
      held = true
      entered.resolve()
      return barrier.promise.then(() => writer(request))
    }
    return { entered: entered.promise, release: barrier.resolve }
  }
  const idle = async () => {
    for (let i = 0; i < 3; i++) { await manager._persistence.whenIdle(); await tick() }
  }
  const send = text => sendWithContinuationSeed({ sessionManager: manager, sessionId: 's1', session, text,
    sendOptions: { clientMessageId: text } })
  const end = async () => {
    if (Session === CodexAppServerSession) session._finishTurn({ status: 'completed' })
    else session._clearMessageState()
    await idle()
  }
  t.after(async () => {
    barriers.forEach(b => b.resolve())
    session._destroying = true
    await session.destroy()
    await manager.destroyAll()
    await manager._persistence.whenIdle()
  })
  return { session, manager, writes, dequeues, hold, send, end, idle }
}

for (const state of ['starting', 'running']) {
  it(`Docker FIFO while ${state}: A queues before B and only A claims at dispatch`, { timeout: 5000 }, async t => {
    const h = fixture(t)
    if (state === 'running') { h.session.start(); h.session._isBusy = true }
    const barrier = h.hold()
    const a = h.send('A')
    const b = h.send('B')
    assert.equal(h.manager._continuationSeeds.get('s1').claimed, false)
    assert.deepEqual(h.session._outgoingQueue.map(i => i.prompt), ['A', 'B'])
    await a
    await b
    if (state === 'starting') h.session.start()
    else h.session._clearMessageState()
    await barrier.entered
    assert.deepEqual(h.writes, [])
    barrier.release()
    await h.idle()
    assert.equal(h.writes.length, 1)
    assert.ok(h.writes[0].includes('Archived correction answer'))
    assert.ok(h.writes[0].endsWith('User request:\nA'))
    await h.end()
    assert.deepEqual(h.writes.slice(1), ['B'])
    assert.deepEqual(h.dequeues.map(e => [e.clientMessageId, e.reason]), [['A', 'flush'], ['B', 'flush']])
  })
}

it('Codex drains older queued input before newer direct input at turn end', { timeout: 5000 }, async t => {
  const h = fixture(t, CodexAppServerSession)
  h.session._isBusy = true
  const barrier = h.hold()
  const older = h.send('older')
  const newer = h.send('newer')
  assert.equal(h.manager._continuationSeeds.get('s1').claimed, false)
  assert.deepEqual(h.session._outgoingQueue.map(i => i.prompt), ['older', 'newer'])
  await older
  await newer
  h.session._isBusy = false
  h.session._maybeDequeue()
  await barrier.entered
  barrier.release()
  await h.idle()
  assert.equal(h.writes.length, 1)
  assert.ok(h.writes[0].endsWith('User request:\nolder'))
  await h.end()
  assert.deepEqual(h.writes.slice(1), ['newer'])
})

it('a queued input waits for somebody else to return the seed, then sends with it', { timeout: 5000 }, async t => {
  const h = fixture(t)
  await h.send('A')
  const other = await h.manager.claimContinuationSeed('s1')
  h.session.start()
  await tick()
  assert.deepEqual(h.writes, [])
  assert.deepEqual(h.dequeues, [], 'waiting is not a refusal')
  await h.manager.settleContinuationSeed('s1', other.token, false)
  await h.idle()
  assert.equal(h.writes.length, 1)
  assert.ok(h.writes[0].endsWith('User request:\nA'))
  assert.deepEqual(h.dequeues.map(e => e.reason), ['flush'])
})

it('Stop wakes a queued attachment waiting on somebody else’s seed claim', { timeout: 5000 }, async t => {
  const h = fixture(t)
  await h.send('A')
  const other = await h.manager.claimContinuationSeed('s1')
  h.session.start()
  await tick()
  assert.equal(h.session.hasDequeueInFlight, true)
  await h.session.interrupt()
  await tick()
  assert.equal(h.session.hasDequeueInFlight, false, 'Stop releases the shifted item without the other claim settling')
  assert.equal(h.manager._continuationSeeds.get('s1').token, other.token)
  assert.deepEqual(h.dequeues.map(e => [e.clientMessageId, e.reason]), [['A', 'interrupted']])
  assert.equal(h.manager.listenerCount('continuation_seed_available'), 0, 'aborted wait removes its listener')
})

it('Stop during a busy-claim answer is checked before subscribing to availability', { timeout: 5000 }, async t => {
  const h = fixture(t)
  await h.send('A')
  const answer = Promise.withResolvers()
  const entered = Promise.withResolvers()
  h.manager.claimContinuationSeed = () => { entered.resolve(); return answer.promise }
  let waited = false
  h.manager.waitForContinuationSeed = () => { waited = true; return new Promise(() => {}) }
  h.session.start()
  await entered.promise
  await h.session.interrupt()
  answer.resolve({ busy: true })
  await tick()
  assert.equal(waited, false)
  assert.equal(h.session.hasDequeueInFlight, false)
  assert.deepEqual(h.dequeues.map(e => e.reason), ['interrupted'])
})

it('preparation ending without a send resumes a ready Docker drain', { timeout: 5000 }, async t => {
  const h = fixture(t)
  h.session.start()
  const barrier = h.hold()
  let admitted = true
  const first = sendWithContinuationSeed({ sessionManager: h.manager, sessionId: 's1', session: h.session, text: 'cancelled', canDispatch: () => admitted })
  await barrier.entered
  await h.send('B')
  admitted = false
  h.session._drainQueueOnReady()
  barrier.release()
  assert.equal((await first).refused.reason, 'input_cancelled')
  await h.idle()
  assert.equal(h.writes.length, 1)
  assert.ok(h.writes[0].endsWith('User request:\nB'))
})

for (const Session of [ClaudeByokSession, ClaudeTuiSession, JsonlSubprocessSession]) {
  it(`${Session.name} real idle interrupt cancels a held seed preparation`, { timeout: 5000 }, async t => {
    const h = fixture(t, Session)
    h.session._processReady = true
    h.session.sendMessage = prompt => h.writes.push(prompt)
    const barrier = h.hold()
    const sent = h.send('cancelled')
    await barrier.entered
    await h.session.interrupt()
    barrier.release()
    assert.equal((await sent).refused.reason, 'input_cancelled')
    assert.deepEqual(h.writes, [])
    assert.equal(h.manager._continuationSeeds.get('s1').claimed, false)
  })
}

for (const refusal of [false, true]) {
  it(`a rejecting provider promise is observed before an awaited ${refusal ? 'refusal release' : 'consumption write'}`, { timeout: 5000 }, async () => {
    const release = Promise.withResolvers()
    const failed = Promise.reject(new Error('provider rejected'))
    const session = { sendMessage(_p, _a, options) {
      options.onInputAdmission(refusal ? { status: 'rejected', delivery: 'not_dispatched' } : { status: 'accepted', delivery: 'dispatch_started' })
      return failed
    } }
    const pending = sendWithContinuationSeed({ session, sessionId: 's1', text: 'hello',
      sessionManager: { claimContinuationSeed: () => ({ token: 't', item: {} }), settleContinuationSeed: () => release.promise },
      buildText: () => 'hello',
    })
    await tick()
    release.resolve(true)
    const sent = await pending
    assert.equal(sent.result, failed, 'caller gets the original promise')
    await assert.rejects(sent.result, /provider rejected/)
  })
}

it('a wake fallback retains the Stop generation across a failed seed build and release await', { timeout: 5000 }, async t => {
  const h = fixture(t)
  h.session.start()
  h.session.sendMessage = prompt => h.writes.push(prompt)
  const release = Promise.withResolvers()
  const releasing = Promise.withResolvers()
  const pending = wakeSession(h.session, 'wake', { turnInput: true, seedSource: { sessionId: 's1', sessionManager: {
    claimContinuationSeed: () => ({ token: 't', item: { lifetime: 'one_turn', get kind() { throw new Error('seed text failed') } } }),
    settleContinuationSeed: () => { releasing.resolve(); return release.promise },
  } } })
  await releasing.promise
  await h.session.interrupt()
  release.resolve(true)
  assert.equal(await pending, 'rejected')
  assert.deepEqual(h.writes, [])
})

it('an asynchronous background follow-up handler error releases its id', { timeout: 5000 }, async t => {
  const session = new SdkSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
  t.after(() => session.destroy())
  const barrier = Promise.withResolvers()
  session._backgroundStopFollowupHandler = () => barrier.promise
  session._offerBackgroundStopFollowup({ turnSeq: session._turnSeq, stopped: [{ id: 'task', description: 'background task' }] })
  await tick()
  assert.equal(session._followupMessageIds.size, 1)
  barrier.resolve('error')
  await tick()
  assert.equal(session._followupMessageIds.size, 0)
})
