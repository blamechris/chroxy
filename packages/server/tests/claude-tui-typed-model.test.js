import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { createSpy, nsCtx } from './test-helpers.js'

/**
 * #9958: a `/model <id>` typed into a claude-tui session used to reach the PTY,
 * so the TUI switched its own model while Chroxy's session model, cost and
 * context figures kept naming the old one. Chroxy cannot switch a live TUI's
 * model (modelSwitch: false), so the command is refused, like on the other
 * Claude providers, and never written to the PTY. A real ClaudeTuiSession
 * (fake PTY handle) behind the real input handler.
 */
describe('claude-tui: a typed /model is never written to the TUI (#9958)', () => {
  let skillsDir
  let sinkBase
  let session
  let writes

  beforeEach(() => {
    skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-tui-9958-skills-'))
    sinkBase = mkdtempSync(join(tmpdir(), 'chroxy-tui-9958-sink-'))
    writes = []
    const loginProbeRunner = async () => ({ status: 0, stdout: '{"loggedIn":true}', stderr: '' })
    session = new ClaudeTuiSession({
      cwd: '/tmp', skillsDir, repoSkillsDir: null, loginProbeRunner,
      model: 'claude-sonnet-5-5', resultTimeoutMs: 300, hardTimeoutMs: 300,
    })
    session._processReady = true
    session._sessionId = 'sess-9958'
    session._sinkDir = join(sinkBase, 's-test')
    mkdirSync(session._sinkDir, { recursive: true, mode: 0o700 })
    session._waitForPrompt = async () => true
    session._writePtyTextThrottled = async (text) => { writes.push(text); return true }
    session._term = { write: (d) => writes.push(d), kill: () => {}, pid: undefined }
  })

  afterEach(async () => {
    if (session) { try { await session.destroy() } catch { /* ignore */ } session = null }
    rmSync(skillsDir, { recursive: true, force: true })
    rmSync(sinkBase, { recursive: true, force: true })
  })

  function makeCtx() {
    const sent = []
    const toSession = []
    const recorded = []
    const entry = { session, provider: 'claude-tui', name: 'S', cwd: '/tmp' }
    const ctx = nsCtx({
      send: createSpy((_ws, msg) => { sent.push(msg) }),
      broadcast: createSpy(),
      broadcastToSession: createSpy((sid, msg) => { toSession.push(msg) }),
      updatePrimary: createSpy(),
      getPrimary: () => undefined,
      sessionManager: {
        getSession: () => entry,
        isBudgetPaused: () => false,
        recordUserInput: createSpy((...a) => { recorded.push(a) }),
        touchActivity: createSpy(),
        getHistoryCount: () => 0,
        recordSessionNotice: createSpy(() => true),
      },
      checkpointManager: { createCheckpoint: createSpy(async () => {}) },
    })
    return { ctx, sent, toSession, recorded }
  }
  const client = { id: 'client-1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1']) }

  it('through the input handler: refused, model unchanged, nothing written, no model_changed', async () => {
    const { ctx, sent, toSession, recorded } = makeCtx()
    await inputHandlers.input({}, client, { data: '/model claude-opus-5-6', sessionId: 's1', clientMessageId: 'cm-9958-a' }, ctx)
    assert.deepEqual(writes, [], 'nothing reached the PTY')
    assert.equal(session.model, 'claude-sonnet-5-5', 'the session model did not move')
    assert.deepEqual(toSession.filter((m) => m.type === 'model_changed'), [], 'no model_changed')
    assert.deepEqual(recorded, [], 'not recorded as a prompt')
    const ack = sent.find((m) => m.type === 'input_ack')
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.retrySafe, true)
    assert.equal(ack.reason, 'model_command_refused')
    assert.match(ack.message, /does not support model switching/)
    assert.doesNotMatch(ack.message, /model list/, 'no list to pick from on a provider that cannot switch')
    assert.equal(sent.filter((m) => m.type === 'session_error').length, 1)
  })

  it('a bare /model is still left to the TUI (it only reports the model)', async () => {
    const { ctx } = makeCtx()
    const p = inputHandlers.input({}, client, { data: '/model', sessionId: 's1', clientMessageId: 'cm-9958-b' }, ctx)
    await p.catch(() => {})
    assert.ok(writes.some((w) => String(w).includes('/model')), 'the bare command was written to the PTY')
  })

  it('sendMessage backstop: a /model <id> from another route is refused before any write', async () => {
    const errors = []
    const admissions = []
    session.on('error', (e) => errors.push(e))
    const r = await session.sendMessage('/model claude-opus-5-6', undefined, {
      onInputAdmission: (a) => admissions.push(a),
    })
    assert.equal(r?.ok, false)
    assert.deepEqual(writes, [])
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.equal(session._isBusy, false, 'no turn started')
    assert.equal(errors[0]?.code, 'model_command_refused')
    assert.equal(errors[0]?.recoverable, true)
  })

  it('sendMessage backstop: the session\'s own exact model id is let through', async () => {
    const errors = []
    session.on('error', (e) => errors.push(e))
    await session.sendMessage('/model claude-sonnet-5-5')
    assert.ok(writes.some((w) => String(w).includes('/model claude-sonnet-5-5')), 'written to the PTY')
    assert.equal(errors.some((e) => e.code === 'model_command_refused'), false)
  })
})
