import { it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ClaudeByokSession } from '../src/byok-session.js'
import { DockerByokSession } from '../src/docker-byok-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { JsonlSubprocessSession } from '../src/jsonl-subprocess-session.js'
import { CliSession } from '../src/cli-session.js'
import { DockerSession } from '../src/docker-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { createAcpSessionClass } from '../src/acp-session.js'
import { emergencyCleanupSync } from '../src/server-cli.js'
import { SessionManager } from '../src/session-manager.js'
import { buildContinuationSeed, coerceContinuationSeed } from '../src/archive-continuation.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'

const root = mkdtempSync(join(tmpdir(), 'seed-lane-'))
after(() => rmSync(root, { recursive: true, force: true }))
const tick = () => new Promise(resolve => setImmediate(resolve))
const seed = () => buildContinuationSeed([
  { type: 'message', messageType: 'response', content: 'Archived lane answer' },
])

class JsonlSession extends JsonlSubprocessSession {
  static get resolvedBinary() { return process.execPath }
  static get providerName() { return 'lane-jsonl' }
  static get displayLabel() { return 'Lane JSONL' }
  static get messageIdPrefix() { return 'lane' }
  static get apiKeyEnv() { return null }
  _buildArgs(text) {
    this.writes.push(text)
    return ['-e', 'setInterval(() => {}, 1000)']
  }
  _parseEvent() { return null }
  _buildChildEnv() { return { PATH: process.env.PATH } }
}
const AcpSession = createAcpSessionClass({ id: 'lane-acp', label: 'Lane ACP', command: process.execPath, args: [], env: {} })

function fixture(t, Session) {
  const session = new Session({ cwd: root, skillsDir: root, repoSkillsDir: null })
  session.on('error', () => {})
  const stateFilePath = join(root, `${Math.random()}.json`)
  const manager = new SessionManager({ skipPreflight: true, stateFilePath })
  manager._sessions.set('s', { session, name: 'Lane', cwd: root, provider: 'claude-cli' })
  manager._continuationSeeds.set('s', { seed: seed(), claimed: false, claimedAt: 0, token: null })
  const writes = []
  session.writes = writes
  session._processReady = true
  const model = Promise.withResolvers()
  const network = Promise.withResolvers()
  if (Session === ClaudeByokSession || Session === DockerByokSession) {
    session._client = { messages: { stream(params) {
      writes.push(params.messages.at(-1).content)
      network.resolve()
      return {
        async *[Symbol.asyncIterator]() { await model.promise },
        async finalMessage() { return { content: [], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } } },
      }
    } } }
  } else if (Session === ClaudeTuiSession) {
    session._sinkDir = mkdtempSync(join(root, 'sink-'))
    session._term = { write() {}, kill() {} }
    session._waitForPrompt = async () => true
    session._writePtyTextThrottled = async text => { writes.push(text); network.resolve(); return true }
  } else if (Session === CliSession || Session === DockerSession) {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    child.stdin.on('data', data => { writes.push(JSON.parse(String(data)).message.content.map(b => b.text).join('')); network.resolve() })
    session._child = child
  } else if (Session === CodexAppServerSession) {
    session._threadId = 'lane-thread'
    session._client = { kill() {}, request(method, params) {
      if (method === 'turn/start') { writes.push(params.input.map(i => i.text ?? '').join('')); network.resolve() }
      return Promise.resolve({ turn: { id: 'lane-turn' } })
    } }
  } else if (Session === AcpSession) {
    session._sessionId = 'lane-session'
    session._connection = { agent: { request(_method, params) { writes.push(params.prompt[0].text); network.resolve(); return model.promise } } }
  } else if (Session === SdkSession) {
    session._callQuery = ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        const { value } = await prompt[Symbol.asyncIterator]().next()
        writes.push(value.message.content.map(b => b.text).join(''))
        network.resolve()
        await model.promise
      },
      async interrupt() {}, close() { model.resolve({ stopReason: 'end_turn' }) },
    })
  }
  let release = () => {}
  const hold = () => {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const writer = manager._persistence._writer
    let first = true
    let started = false
    manager._persistence._writer = request => {
      if (!first) return writer(request)
      first = false
      started = true
      entered.resolve()
      return gate.promise.then(() => writer(request))
    }
    release = gate.resolve
    return { entered: entered.promise, release, isEntered: () => started }
  }
  t.after(async () => {
    release()
    model.resolve({ stopReason: 'end_turn' })
    await manager.destroyAll()
    await manager._persistence.whenIdle()
    await tick()
    await session.destroy()
  })
  const admissions = []
  const send = (text, extra = {}) => sendWithContinuationSeed({ sessionManager: manager, sessionId: 's', session, text,
    sendOptions: { clientMessageId: text, onInputAdmission: a => admissions.push([text, a]), ...extra } })
  return { session, manager, stateFilePath, writes, hold, send, network: network.promise, admissions }
}

for (const Session of [ClaudeByokSession, DockerByokSession, ClaudeTuiSession, JsonlSession, CliSession, DockerSession, CodexAppServerSession, SdkSession, AcpSession]) {
  for (const held of [true, false]) {
    it(`${Session.name}: A then B in one tick with ${held ? 'held' : 'normal'} writer`, { timeout: 5000 }, async t => {
      const h = fixture(t, Session)
      const gate = held ? h.hold() : null
      const a = h.send('A')
      const b = h.send('B')
      if (gate) {
        await gate.entered
        assert.deepEqual(h.writes, [])
        assert.equal(h.admissions.length, 0, 'neither input is admitted while A is still being prepared')
        gate.release()
      }
      const [sentA, sentB] = await Promise.all([a, b])
      if (Session === JsonlSession) await sentA.result
      else await h.network
      await sentB.result
      assert.equal(h.writes.length, 1)
      assert.ok(h.writes[0].includes('Archived lane answer'))
      assert.ok(h.writes[0].endsWith('User request:\nA'))
      if (Session === JsonlSession) {
        assert.equal(sentB.refused.reason, 'continuation_seed_pending', 'main refuses while the first child has not yet reported spawn')
      } else if ([ClaudeByokSession, DockerByokSession, ClaudeTuiSession].includes(Session)) {
        assert.ok(h.admissions.some(([text, admission]) => text === 'B' && admission.status === 'rejected' && admission.reason === 'busy'))
      } else assert.deepEqual(h.session._outgoingQueue.map(i => i.prompt), ['B'])
    })
  }
}

it('TUI revival after a refused spawn sends its first input with the transcript', { timeout: 5000 }, async t => {
  const h = fixture(t, ClaudeTuiSession)
  h.session._spawnRefusal = { code: 'BINARY_UNAVAILABLE' }
  h.session._processReady = false
  h.session._term = null
  h.session._respawnPty = async () => {
    h.session._spawnRefusal = null
    h.session._processReady = true
    h.session._term = { write() {}, kill() {} }
  }
  await h.send('A')
  await h.network
  assert.equal(h.writes.length, 1)
  assert.ok(h.writes[0].includes('Archived lane answer'))
})

for (const finish of ['shutdown', 'crash', 'single destroy']) {
  it(`${finish} returns an unsent preparing claim before taking its saved copy`, { timeout: 5000 }, async t => {
    const h = fixture(t, CliSession)
    const gate = h.hold()
    const a = h.send('A')
    await gate.entered
    let final
    if (finish === 'single destroy') {
      h.manager._sessionArchive.enqueue = record => { final = record.saved ?? record; return true }
      // Capture the exact saved session offered to the archive before teardown.
      const archive = h.manager._queueLiveEntryForArchive.bind(h.manager)
      h.manager._queueLiveEntryForArchive = (...args) => { final = h.manager._buildPersistState().sessions[0]; return archive(...args) }
      h.manager.destroySession('s')
    } else {
      if (finish === 'crash') void emergencyCleanupSync({ sessionManager: h.manager, logger: { warn() {}, error() {} } })
      final = h.manager.destroyAll()
      assert.equal(h.manager.destroyAll(), final)
    }
    gate.release()
    assert.equal((await a).refused.reason, 'input_cancelled')
    if (finish !== 'single destroy') {
      await final
      final = JSON.parse(readFileSync(h.stateFilePath, 'utf8')).sessions[0]
    }
    assert.deepEqual(h.writes, [])
    assert.notEqual(final.continuationSeed.claimed, true)
    assert.ok(coerceContinuationSeed(final.continuationSeed))
  })
}

for (const Session of [CliSession, DockerSession]) {
  it(`${Session.name}: child loss during A preparation keeps A ahead of B`, { timeout: 5000 }, async t => {
    const h = fixture(t, Session)
    const gate = h.hold()
    const a = h.send('A')
    await gate.entered
    const b = h.send('B')
    h.session._processReady = false
    gate.release()
    await a
    await b
    assert.deepEqual(h.session._outgoingQueue.map(i => i.prompt), ['A', 'B'])
    h.session._processReady = true
    h.session._drainQueueOnReady()
    await h.network
    assert.ok(h.writes[0].endsWith('User request:\nA'))
    h.session._clearMessageState()
    await tick()
    assert.deepEqual(h.writes.slice(1), ['B'])
  })
}

for (const Session of [CliSession, DockerSession, CodexAppServerSession]) {
  it(`${Session.name}: an older provider queue stays ahead when a turn ends during preparation`, { timeout: 5000 }, async t => {
    const h = fixture(t, Session)
    h.session._isBusy = true
    await h.send('older')
    const gate = h.hold()
    const newer = h.send('newer')
    await tick()
    assert.equal(gate.isEntered(), true, 'new input claims the owed seed before consulting the provider queue')
    await gate.entered
    h.session._isBusy = false
    if (Session === CodexAppServerSession) h.session._maybeDequeue()
    else h.session._drainQueueOnReady()
    gate.release()
    await newer
    await h.network
    assert.ok(h.writes[0].endsWith('User request:\nolder'))
    if (Session === CodexAppServerSession) h.session._finishTurn({ status: 'completed' })
    else h.session._clearMessageState()
    await tick()
    assert.deepEqual(h.writes.slice(1), ['newer'])
  })
}

it('a thrown preparation releases the lane and returns the seed to the next real CLI send', { timeout: 5000 }, async t => {
  const h = fixture(t, CliSession)
  const gate = h.hold()
  const first = sendWithContinuationSeed({ sessionManager: h.manager, sessionId: 's', session: h.session, text: 'A',
    buildText: item => { if (item) throw new Error('preparation failed'); return 'A' },
  })
  const rejected = assert.rejects(first, /preparation failed/)
  await gate.entered
  const second = h.send('B')
  gate.release()
  await rejected
  await second
  await h.network
  assert.equal(h.writes.length, 1)
  assert.ok(h.writes[0].endsWith('User request:\nB'))
  assert.ok(h.writes[0].includes('Archived lane answer'))
})

it('an input waiting in the lane rechecks admission even after the preceding send consumes the seed', { timeout: 5000 }, async t => {
  const h = fixture(t, CliSession)
  const gate = h.hold()
  const first = h.send('A')
  await gate.entered
  let allowed = true
  const second = sendWithContinuationSeed({ sessionManager: h.manager, sessionId: 's', session: h.session, text: 'B', canDispatch: () => allowed })
  allowed = false
  gate.release()
  await first
  assert.equal((await second).refused.reason, 'input_cancelled')
  assert.equal(h.writes.length, 1)
  assert.equal(h.session._outgoingQueue.length, 0)
})

it('shutdown keeps a claim whose real TUI send has started but has no dispatch verdict yet', { timeout: 5000 }, async t => {
  const h = fixture(t, ClaudeTuiSession)
  const entered = Promise.withResolvers()
  const prompt = Promise.withResolvers()
  h.session._waitForPrompt = () => { entered.resolve(); return prompt.promise }
  const sending = h.send('A')
  await entered.promise
  const final = h.manager.destroyAll()
  prompt.resolve(true)
  const sent = await sending
  await sent.result
  await final
  await h.session.destroy()
  const saved = JSON.parse(readFileSync(h.stateFilePath, 'utf8')).sessions[0]
  assert.equal(saved.continuationSeed.claimed, true, 'a send already handed to the provider remains uncertain')
})

it('a handoff and a drain both see an input that is still being prepared', { timeout: 5000 }, async t => {
  const h = fixture(t, CliSession)
  const gate = h.hold()
  const sending = h.send('A')
  const behind = h.send('B')
  await gate.entered
  assert.deepEqual(h.manager.getHandoffBlockers('s'), [{ code: 'queued_prompts', detail: { count: 2 } }])
  assert.equal(h.manager.allIdle(), false)
  gate.release()
  await sending
  await behind
  await h.network
  assert.equal(h.session.preparingInputCount, 0)
  assert.deepEqual(h.manager.getHandoffBlockers('s').map(b => b.code), ['turn_active', 'queued_prompts'])
  assert.deepEqual(h.manager.getHandoffBlockers('s')[1].detail, { count: 1 })
})

it('a drain sees a queued input whose preparation starts when the turn ends', { timeout: 5000 }, async t => {
  const h = fixture(t, CliSession)
  h.session._isBusy = true
  await h.send('queued')
  assert.deepEqual(h.session._outgoingQueue.map(i => i.prompt), ['queued'])
  const gate = h.hold()
  h.session._isBusy = false
  h.session._drainQueueOnReady()
  await gate.entered
  assert.equal(h.session.isRunning, false)
  assert.equal(h.manager.allIdle(), false)
  assert.deepEqual(h.manager.getHandoffBlockers('s'), [{ code: 'queued_prompts', detail: { count: 1 } }])
  gate.release()
  await h.network
  assert.equal(h.session.hasPreparingInput, false)
})
