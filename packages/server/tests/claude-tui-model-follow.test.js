import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { SessionManager } from '../src/session-manager.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { registerProvider } from '../src/providers.js'
import { transcriptPathForSessionFile } from '../src/transcript-tasks.js'
import { toShortModelId } from '../src/models.js'

// Only replace the native process. Transcript scanning, model setters, event
// forwarding, persistence serialization and cost attribution remain real.
class FakeTuiSession extends ClaudeTuiSession {
  start() {
    this.writes = []
    this._term = { pid: 2 ** 30, write: data => this.writes.push(data), kill() {} }
    this._sessionId = 'model-follow-conversation'
    this._processReady = true
    this.emit('ready', { sessionId: this._sessionId, model: this.model, tools: [] })
  }
}
registerProvider('claude-tui', FakeTuiSession)

describe('claude-tui follows the transcript model (#10007)', () => {
  let dir
  let manager
  let savedEnv

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-tui-follow-'))
    savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR }
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    process.env.CHROXY_CONFIG_DIR = join(dir, '.chroxy')
  })

  afterEach(async () => {
    const sessions = manager ? [...manager._sessions.values()].map(entry => entry.session) : []
    manager?.destroyAll()
    await Promise.all(sessions.map(session => session.destroy()))
    manager = null
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  function fixture(model = 'claude-haiku-5-5') {
    manager = new SessionManager({
      providerType: 'claude-tui', skipPreflight: true, defaultCwd: dir,
      stateFilePath: join(dir, 'sessions.json'),
    })
    const id = manager.createSession({ model })
    const entry = manager.getSession(id)
    const { session } = entry
    const sessionFile = join(dir, '.claude', 'sessions', `${session._term.pid}.json`)
    mkdirSync(dirname(sessionFile), { recursive: true })
    writeFileSync(sessionFile, JSON.stringify({ pid: session._term.pid, sessionId: session._sessionId, cwd: dir }))
    const transcript = transcriptPathForSessionFile(sessionFile)
    mkdirSync(dirname(transcript), { recursive: true })
    writeFileSync(transcript, '')
    const messages = []
    const normalizer = new EventNormalizer()
    manager.on('session_event', ({ event, data }) => {
      const result = normalizer.normalize(event, data, { sessionId: id, mode: 'multi', getSessionEntry: () => entry })
      if (result?.messages) messages.push(...result.messages.map(({ msg }) => msg))
    })
    const report = observed => appendFileSync(transcript, JSON.stringify({
      type: 'assistant', message: { role: 'assistant', model: observed, content: [{ type: 'text', text: 'ok' }] },
    }) + '\n')
    const changed = () => messages.filter(msg => msg.type === 'model_changed').map(msg => msg.model)
    return { id, session, sessionFile, transcript, report, messages, changed }
  }

  it('a switched model follows through the setter, wire frame, persistence, later cost and context window', () => {
    const { id, session, report, messages, changed } = fixture()
    report('claude-haiku-5-5')
    session._clearTurnEndState()
    manager.getSession(id).session.emit('result', { cost: 0.25 })
    messages.length = 0
    const applied = []
    const setModel = session.setModel.bind(session)
    session.setModel = model => { applied.push(model); return setModel(model) }

    report('claude-opus-5-6')
    // A ready/result consumer can scan first. It must not swallow the change.
    session.getBackgroundTaskSnapshot()
    session._isBusy = true
    session._clearTurnEndState()

    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(applied, ['claude-opus-5-6'])
    assert.deepEqual(changed(), [toShortModelId('claude-opus-5-6')])
    assert.equal(JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).sessions[0].model, 'claude-opus-5-6')
    assert.equal(manager.serializeState().sessions[0].model, 'claude-opus-5-6')
    assert.equal(ClaudeTuiSession.getModelMetadata(manager.listSessions()[0].model).contextWindow, 1_000_000)
    session.emit('result', { cost: 0.5 })
    assert.deepEqual(manager.getCostByModel(), { 'claude-haiku-5-5': 0.25, 'claude-opus-5-6': 0.5 })
    assert.deepEqual(session.writes, [], 'observation never writes a /model command or keystroke')
    assert.equal(messages.some(msg => msg.type === 'session_error' && msg.code === 'model_command_refused'), false)
  })

  for (const requested of ['sonnet', 'sonnet-5-5', 'claude-sonnet-5-5[1m]']) {
    it(`equivalent transcript ids for ${requested} do not broadcast a change`, () => {
      const { session, report, messages, changed } = fixture(requested)
      report('claude-sonnet-5-5')
      session._clearTurnEndState()
      messages.length = 0
      report('claude-sonnet-5-5[1m]')
      session._clearTurnEndState()
      report('claude-sonnet-5-5-20261001')
      session._clearTurnEndState()
      session._clearTurnEndState()
      assert.deepEqual(changed(), [])
      assert.deepEqual(session.writes, [])
    })
  }

  it('a raw-terminal turn is observed even without sendMessage, and polling stops on PTY exit', t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { session, report, messages, changed } = fixture()
    t.mock.method(session, '_scheduleRespawn', () => {})
    report('claude-haiku-5-5')
    t.mock.timers.tick(1000)
    messages.length = 0
    report('claude-opus-5-6')
    t.mock.timers.tick(1000)
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(changed(), [toShortModelId('claude-opus-5-6')])
    assert.deepEqual(session.writes, [])
    session._onPtyGone({ exitCode: 0 }, 'exit')
    assert.equal(session._observedModelPollTimer, null)
    report('claude-haiku-5-5')
    messages.length = 0
    t.mock.timers.tick(2000)
    assert.deepEqual(changed(), [])
    assert.equal(session.model, 'claude-opus-5-6')
  })

  it('baselines resumed history without changing the requested model, persistence or wire', () => {
    const { session, report, changed } = fixture('claude-opus-5-6')
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    assert.equal(session.bootedModel, 'claude-haiku-5-5', 'historical mismatch remains observable')
    assert.equal(session.modelEvidence.status, 'mismatch')
    assert.equal(session.model, 'claude-opus-5-6')
    assert.equal(manager.serializeState().sessions[0].model, 'claude-opus-5-6')
    assert.deepEqual(changed(), [])

    // Even another reader advancing the scanner must not consume a fresh switch.
    report('claude-sonnet-5-5')
    session.getBackgroundTaskSnapshot()
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5')])
  })

  it('an in-app selection consumes older unscanned entries but a fresh entry still wins', () => {
    const { session, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    report('claude-sonnet-5-5')
    assert.equal(session.setModel('claude-opus-5-6'), true)
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(changed(), [])
    report('claude-sonnet-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5')])
  })

  for (const requested of ['default', 'best']) {
    it(`${requested} follows a later concrete Sonnet -> Opus switch`, () => {
      const { session, report, changed } = fixture(requested)
      session._refreshObservedModel() // empty history baseline
      report('claude-sonnet-5-5')
      session._refreshObservedModel()
      assert.equal(session.model, 'claude-sonnet-5-5', 'the first fresh concrete selection uses the in-app setter too')
      assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5')])
      report('claude-sonnet-5-5[1m]')
      session._refreshObservedModel()
      assert.equal(changed().length, 1, 'equivalent concrete spelling does not broadcast')
      report('claude-opus-5-6')
      session._refreshObservedModel()
      assert.equal(session.model, 'claude-opus-5-6')
      assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5'), toShortModelId('claude-opus-5-6')])
      assert.equal(manager.serializeState().sessions[0].model, 'claude-opus-5-6')
    })

    it(`${requested} keeps historical Sonnet as evidence and follows fresh Opus`, () => {
      const { session, report, changed } = fixture(requested)
      report('claude-sonnet-5-5')
      session._refreshObservedModel()
      assert.equal(session.model, requested)
      assert.deepEqual(changed(), [])
      report('claude-opus-5-6')
      session._refreshObservedModel()
      assert.equal(session.model, 'claude-opus-5-6')
      assert.deepEqual(changed(), [toShortModelId('claude-opus-5-6')])
    })
  }

  for (const wrapper of [false, true]) {
    it(`follows /clear in the live ${wrapper ? 'wrapper' : 'PTY'} process without hand-updating the conversation id`, () => {
      const { session, sessionFile, report, changed } = fixture()
      const pid = session._term.pid + (wrapper ? 1 : 0)
      const liveFile = join(dirname(sessionFile), `${pid}.json`)
      writeFileSync(liveFile, JSON.stringify({ pid, sessionId: session._sessionId, cwd: dir, startedAt: Date.now() }))
      if (wrapper) rmSync(sessionFile)
      report('claude-haiku-5-5')
      session._refreshObservedModel()
      const oldScanner = session._transcriptTaskScanner
      writeFileSync(liveFile, JSON.stringify({ pid, sessionId: 'after-clear', cwd: dir, startedAt: Date.now() }))
      const transcript = transcriptPathForSessionFile(liveFile)
      writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6' } }) + '\n')
      session._refreshObservedModel()
      assert.equal(session._sessionId, 'after-clear')
      assert.notEqual(session._transcriptTaskScanner, oldScanner)
      assert.equal(session.bootedModel, 'claude-opus-5-6')
      assert.equal(session.model, 'claude-haiku-5-5', 'replacement history is baselined')
      assert.deepEqual(changed(), [])
      appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-5' } }) + '\n')
      session._refreshObservedModel()
      assert.equal(session.model, 'claude-sonnet-5-5')
      assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5')])
    })
  }

  it('rejects a stale process file even when its pid and conversation id match', () => {
    const { session, sessionFile, report } = fixture()
    session._ptySpawnStartedAt = Date.now()
    writeFileSync(sessionFile, JSON.stringify({ pid: session._term.pid, sessionId: session._sessionId, cwd: dir, startedAt: Date.now() - 60_000 }))
    report('claude-opus-5-6')
    session._refreshObservedModel()
    assert.equal(session.bootedModel, null)
    assert.equal(session._resolveTranscriptPath(), null)
    writeFileSync(sessionFile, JSON.stringify({ pid: session._term.pid, sessionId: session._sessionId, cwd: dir, startedAt: session._ptySpawnStartedAt - 1000 }))
    session._refreshObservedModel()
    assert.equal(session.bootedModel, 'claude-opus-5-6', 'small clock slack is allowed')
  })

  it('rejects a foreign pid after resolving the live process, even with a matching conversation id', () => {
    const { session, sessionFile, report } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    writeFileSync(sessionFile, JSON.stringify({ pid: session._term.pid + 1, sessionId: session._sessionId, cwd: dir }))
    assert.equal(session._resolveTranscriptPath(), null)
  })

  it('shares the unresolved directory-scan throttle across transcript readers and readiness', async t => {
    const { session, sessionFile } = fixture()
    rmSync(sessionFile)
    let now = 0
    t.mock.method(session, '_nowMonotonic', () => now)
    const resolve = ClaudeTuiSession.resolveSessionFile.bind(ClaudeTuiSession)
    const scans = []
    t.mock.method(ClaudeTuiSession, 'resolveSessionFile', (...args) => {
      if (args[2]?.allowDirScan) scans.push(now)
      return resolve(...args)
    })
    session._resolveTranscriptScanner()
    session._refreshObservedModel()
    session.peekBackgroundTaskSnapshot()
    const ready = session._waitForPrompt(100)
    now = 101
    await ready
    assert.deepEqual(scans, [0], 'all readers share one directory scan within 500ms')
    now = 500
    session._resolveTranscriptPath()
    assert.deepEqual(scans, [0, 500])
  })

  it('takes the model baseline after the setter hook rescans', t => {
    const { session, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    const onChanged = session._onModelChanged.bind(session)
    t.mock.method(session, '_onModelChanged', model => {
      report('claude-sonnet-5-5') // flushed between the initial scan and setter's scan
      onChanged(model)
    })
    report('claude-opus-5-6')
    session._refreshObservedModel()
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-opus-5-6', 'entries consumed by the setter cannot win on the next poll')
    assert.deepEqual(changed(), [toShortModelId('claude-opus-5-6')])
  })

  it('a fresh entry on the historical model can override a different requested model', () => {
    const { session, report, changed } = fixture('claude-opus-5-6')
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(changed(), [])
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [toShortModelId('claude-haiku-5-5')])
  })

  it('a wrapper session file works without any PTY PID file', () => {
    const { session, sessionFile, report, changed } = fixture()
    writeFileSync(join(dirname(sessionFile), `${session._term.pid + 1}.json`), readFileSync(sessionFile))
    rmSync(sessionFile)
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    assert.equal(session.bootedModel, 'claude-haiku-5-5')
    report('claude-opus-5-6')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(changed(), [toShortModelId('claude-opus-5-6')])
  })

  it('without a known session id no transcript model is followed', () => {
    const { session, report, changed } = fixture()
    session._sessionId = null
    report('claude-opus-5-6')
    session._refreshObservedModel()
    assert.equal(session.bootedModel, null)
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
  })

  it('wrapper session files follow the known conversation even with a foreign PTY PID file', () => {
    const { session, sessionFile, report, changed } = fixture()
    const wrapperFile = join(dirname(sessionFile), `${session._term.pid + 1}.json`)
    writeFileSync(wrapperFile, readFileSync(sessionFile))
    writeFileSync(sessionFile, JSON.stringify({ sessionId: 'foreign-conversation', cwd: dir }))
    const foreignTranscript = transcriptPathForSessionFile(sessionFile)
    writeFileSync(foreignTranscript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6' } }) + '\n')
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    assert.equal(session.bootedModel, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
    report('claude-sonnet-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(changed(), [toShortModelId('claude-sonnet-5-5')])
  })

  it('a session file that changes ownership is ignored even after it was cached', () => {
    const { session, sessionFile, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    writeFileSync(sessionFile, JSON.stringify({ sessionId: 'foreign-conversation', cwd: dir }))
    const foreignTranscript = transcriptPathForSessionFile(sessionFile)
    writeFileSync(foreignTranscript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6' } }) + '\n')
    const logs = []
    session._log = { debug: msg => logs.push(msg), info() {}, warn() {} }
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
    assert.ok(logs.length > 0, 'unresolvable ownership is debug logged')
  })

  it('a changed transcript path establishes a new history baseline', () => {
    const { session, sessionFile, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    const newCwd = join(dir, 'moved')
    writeFileSync(sessionFile, JSON.stringify({ pid: session._term.pid, sessionId: session._sessionId, cwd: newCwd }))
    const transcript = transcriptPathForSessionFile(sessionFile)
    mkdirSync(dirname(transcript), { recursive: true })
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6' } }) + '\n')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
    appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-5' } }) + '\n')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
  })

  it('a respawn baselines entries from the previous PTY before following fresh entries', async t => {
    const { session, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    report('claude-opus-5-6')
    t.mock.method(session, '_spawnPty', () => {})
    await session._spawnPtyTracked(false)
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
    report('claude-sonnet-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
  })

  it('truncated history is baselined again before fresh entries can switch the model', () => {
    const { session, transcript, report, changed } = fixture()
    report('claude-haiku-5-5')
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6' } }) + '\n')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
    report('claude-sonnet-5-5')
    session._refreshObservedModel()
    assert.equal(session.model, 'claude-sonnet-5-5')
  })

  it('sidechain and synthetic entries cannot cause a model switch', () => {
    const { session, transcript, report, changed } = fixture()
    report('claude-haiku-5-5')
    session._refreshObservedModel()
    for (const entry of [
      { type: 'assistant', isSidechain: true, message: { model: 'claude-opus-5-6' } },
      { type: 'assistant', message: { model: '<synthetic>' } },
    ]) {
      appendFileSync(transcript, JSON.stringify(entry) + '\n')
      session._refreshObservedModel()
    }
    assert.equal(session.model, 'claude-haiku-5-5')
    assert.deepEqual(changed(), [])
  })

  it('destroy stops the observed-model poll', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { session, report, changed } = fixture()
    report('claude-haiku-5-5')
    t.mock.timers.tick(1000)
    assert.ok(session._observedModelPollTimer)
    await session.destroy()
    assert.equal(session._observedModelPollTimer, null)
    report('claude-opus-5-6')
    t.mock.timers.tick(2000)
    assert.deepEqual(changed(), [])
  })
})
