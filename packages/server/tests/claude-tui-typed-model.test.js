import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { bracketedPasteBody } from '../src/claude-tui/pty-driver.js'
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
    session.on('error', () => {})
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
    assert.match(ack.message, /The active provider 'claude-tui' does not support model switching/)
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
    assert.match(errors[0]?.message, /The active provider 'claude-tui' does not support model switching/)
  })

  // The REAL writer and sanitiser, with only the PTY handle underneath faked.
  function realWriter() {
    session._writePtyTextThrottled = ClaudeTuiSession.prototype._writePtyTextThrottled
    session._term = { write: (d) => writes.push(d), kill: () => {}, pid: undefined }
  }
  const written = () => writes.join('')

  it('"/model\\r claude-opus-5-6": the control byte the writer strips cannot make a command (real writer)', async () => {
    realWriter()
    const errors = []
    session.on('error', (e) => errors.push(e))
    const r = await session.sendMessage('/model\r claude-opus-5-6')
    assert.equal(r?.ok, false)
    assert.equal(written(), '', 'no byte reached the PTY')
    assert.equal(session._isBusy, false, 'no turn started')
    assert.equal(errors[0]?.code, 'model_command_refused')
    assert.match(errors[0].message, /does not support model switching/)
    assert.doesNotMatch(errors[0].message, /model list/)
  })

  it('the same through the input handler (real writer)', async () => {
    realWriter()
    const { ctx, sent } = makeCtx()
    await inputHandlers.input({}, client, { data: '/model\x1b[0m\x07 claude-opus-5-6', sessionId: 's1', clientMessageId: 'cm-9958-c' }, ctx).catch(() => {})
    for (let i = 0; i < 50 && !sent.some((m) => m.type === 'input_ack' && m.status === 'rejected'); i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(written(), '', 'no byte reached the PTY')
    const rejected = sent.find((m) => m.type === 'input_ack' && m.status === 'rejected')
    assert.equal(rejected?.reason, 'model_command_refused', JSON.stringify(sent.map((m) => [m.type, m.status])))
  })

  it('a bare /model with an attachment would become "/model [I attached ...]": refused before the turn', async () => {
    realWriter()
    const errors = []
    session.on('error', (e) => errors.push(e))
    const att = { type: 'document', mediaType: 'text/plain', data: Buffer.from('x').toString('base64'), name: 'a.txt' }
    const r = await session.sendMessage('/model', [att])
    assert.equal(r?.ok, false)
    assert.equal(written(), '')
    assert.equal(session._isBusy, false)
    assert.equal(errors[0]?.code, 'model_command_refused')
  })

  it('through the input handler: /model <the session\'s own id> passes through (nothing to change)', async () => {
    const { ctx, sent, toSession } = makeCtx()
    const p = inputHandlers.input({}, client, { data: '/model claude-sonnet-5-5', sessionId: 's1', clientMessageId: 'cm-9958-d' }, ctx)
    await p.catch(() => {})
    assert.equal(sent.some((m) => m.type === 'session_error'), false)
    assert.equal(sent.some((m) => m.type === 'input_ack' && m.status === 'rejected'), false)
    assert.ok(writes.some((w) => String(w).includes('/model claude-sonnet-5-5')), 'written to the PTY as typed')
    assert.deepEqual(toSession.filter((m) => m.type === 'model_changed'), [])
    assert.equal(session.model, 'claude-sonnet-5-5')
  })

  it('every refusal on claude-tui is the capability message: attachments and malformed forms', async () => {
    let seq = 0
    for (const [data, extra] of [
      ['/model claude-opus-5-6', { attachments: [{ type: 'image', mediaType: 'image/png', data: 'AA==', name: 'a.png' }] }],
      ['/model not a model id', {}],
      ['/model claude-opus-5-6\nsecond line', {}],
    ]) {
      const { ctx, sent } = makeCtx()
      await inputHandlers.input({}, client, { data, sessionId: 's1', clientMessageId: `cm-9958-r${++seq}`, ...extra }, ctx).catch(() => {})
      const ack = sent.find((m) => m.type === 'input_ack')
      assert.equal(ack?.status, 'rejected', data)
      assert.match(ack.message, /The active provider 'claude-tui' does not support model switching\.$/, ack.message)
    }
    assert.deepEqual(writes, [])
  })

  it('sendMessage backstop: the session\'s own exact model id is let through', async () => {
    const errors = []
    session.on('error', (e) => errors.push(e))
    await session.sendMessage('/model claude-sonnet-5-5')
    assert.ok(writes.some((w) => String(w).includes('/model claude-sonnet-5-5')), 'written to the PTY')
    assert.equal(errors.some((e) => e.code === 'model_command_refused'), false)
  })
  // A paste-end marker split around another one: removing the inner marker in
  // one pass joins `\x1b[20` and `1~` into a new marker, which would end the
  // paste early and leave `/model <id>` as typed input followed by submit.
  const NESTED_MARKER_MODEL = '\x1b[20\x1b[201~1~/model claude-opus-5-6\n\x1b[201~'

  it('a nested paste-end marker cannot survive into the paste body', () => {
    assert.equal(bracketedPasteBody(NESTED_MARKER_MODEL), '/model claude-opus-5-6')
    assert.equal(bracketedPasteBody('a\x1b[2\x1b[20\x1b[201~1~0\x1b[201~1~b\n').includes('\x1b[201~'), false)
  })

  it('a /model hidden behind a nested paste-end marker is refused before any write (real writer)', async () => {
    realWriter()
    const errors = []
    session.on('error', (e) => errors.push(e))
    const r = await session.sendMessage(NESTED_MARKER_MODEL)
    assert.equal(r?.ok, false)
    assert.equal(written(), '', 'no byte reached the PTY')
    assert.equal(errors[0]?.code, 'model_command_refused')
  })

  it('the same through the input handler (real writer)', async () => {
    realWriter()
    const { ctx, sent } = makeCtx()
    await inputHandlers.input({}, client, { data: NESTED_MARKER_MODEL, sessionId: 's1', clientMessageId: 'cm-9958-n' }, ctx).catch(() => {})
    for (let i = 0; i < 50 && !sent.some((m) => m.type === 'input_ack' && m.status === 'rejected'); i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(written(), '', 'no byte reached the PTY')
    const rejected = sent.find((m) => m.type === 'input_ack' && m.status === 'rejected')
    assert.equal(rejected?.reason, 'model_command_refused', JSON.stringify(sent.map((m) => [m.type, m.status])))
  })
  it('a tab is never typed into the TUI, where it completes "/mode" to "/model" (real writer)', async () => {
    realWriter()
    await session.sendMessage('/mode\t claude-opus-5-6')
    assert.equal(written().includes('\t'), false, 'no Tab keystroke reached the PTY')
    assert.ok(written().includes('/mode  claude-opus-5-6'), JSON.stringify(written()))
  })
})
