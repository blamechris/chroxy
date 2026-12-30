import { describe, it, afterEach, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '../src/session-manager.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { sendSessionInfo } from '../src/ws-history.js'
import { addLogListener, getLogLevel, removeLogListener, setLogLevel } from '../src/logger.js'
import { registerProviderRegistry, getRegistryForProvider, updateModels, resetModels, isClaudeProvider, resolveRosterProvider } from '../src/models.js'
// Importing providers.js registers the real provider classes so
// getRegisteredProviderNames()/isClaudeProvider() resolve the real
// claude-cli/claude-sdk/claude-tui/claude-channel/claude-byok roster (#7895) —
// ws-forwarding.js already pulls this in transitively via roster-broadcast.js,
// but the direct import documents why the parity tests below see the real
// registry rather than an empty one.
import '../src/providers.js'
import { getProvider, getRegisteredProviderNames, DEFAULT_PROVIDER, registerProvider } from '../src/providers.js'

/**
 * ws-forwarding.js unit tests (#1732, #2376)
 *
 * Tests cover:
 * - onFlush wiring: normalizer delta flush → broadcast
 * - models_updated: broadcasts available_models to ALL clients
 * - models_updated: provider-aware registry lookup (#2993)
 * - models_updated: per-recipient roster tagging, not one hardcoded tag (#7895)
 * - stream_start: broadcasts session_activity with isBusy=true
 * - result: broadcasts session_activity with isBusy=false + cost
 * - session_updated: broadcasts session name change
 * - Normal session_event: routes to broadcastToSession
 * - setupCliForwarding: forwards events through normalizer, models_updated broadcast
 * - setupCliForwarding: models_updated tags the roster with the daemon's
 *   resolved default, not a hardcoded 'claude-cli' (#7895)
 * - executeSideEffects: session_list refresh, push notification trigger, flush_deltas
 * - executeRegistrations: permissionSessionMap/questionSessionMap population
 */

// #7895 — find the broadcast call (from a `mock.fn()` broadcast spy) whose
// filter accepts `client`. Several call sites now fan a roster out over
// MULTIPLE `broadcast(msg, filter)` calls (one per known Claude-family tag
// plus a residual), so "the message" is no longer `calls[0].arguments[0]` —
// it is whichever call's filter says this particular client should receive.
// A call with no filter (unconditional broadcast) always matches.
function findBroadcastFor(broadcastMock, client) {
  return broadcastMock.mock.calls.find((c) => {
    const filter = c.arguments[1]
    return typeof filter !== 'function' || filter(client)
  })
}

// #8873: the forwarder's start-outcome session_list goes out on setImmediate.
// An immediate queued here runs after every immediate queued before it.
const nextLoopTurn = () => new Promise((resolve) => setImmediate(resolve))

function restoreFailure(sessionId) {
  return {
    sessionId, name: 'Codex', provider: 'codex', errorCode: 'START_FAILED',
    errorMessage: 'boom', originalHistoryPreserved: true,
  }
}

function makeCtx(overrides = {}) {
  const sm = new EventEmitter()
  sm.getSession = mock.fn(() => null)
  sm.listSessions = mock.fn(() => [])
  sm.getSessionContext = mock.fn(() => Promise.resolve(null))
  const normalizer = new EventNormalizer()
  const devPreview = new EventEmitter()
  devPreview.handleToolResult = mock.fn()
  devPreview.closeSession = mock.fn()
  const checkpointManager = new EventEmitter()

  return {
    normalizer,
    sessionManager: sm,
    cliSession: null,
    devPreview,
    checkpointManager,
    pushManager: null,
    permissionSessionMap: new Map(),
    questionSessionMap: new Map(),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    ...overrides,
  }
}

describe('setupForwarding', () => {

  it('refreshes the same session-scoped runtime snapshot on ready and for late joiners', () => {
    class RuntimeSession {
      static customizationDescriptor = getProvider('codex').customizationDescriptor
      get providerBinaryVersion() { return this.version || 'unknown' }
      get providerRuntimeCapabilities() { return this.runtimeCapabilities || {} }
      get providerInstructionProjection() { return this.projection }
    }
    const unknownProjection = {
      status: 'unknown', enforcement: 'instructional', compilerVersion: '1',
      budgetBytes: 0, totalBytes: 0, sources: [], rules: [], includedRequiredRuleIds: [],
    }
    const sessionA = Object.assign(new RuntimeSession(), {
      version: null,
      runtimeCapabilities: { approvals: 'unknown' },
      projection: unknownProjection,
      isReady: false,
      model: null,
      bootedModel: null,
      permissionMode: 'approve',
    })
    const sessionB = Object.assign(new RuntimeSession(), {
      version: null,
      runtimeCapabilities: {},
      projection: unknownProjection,
      isReady: false,
      model: null,
      bootedModel: null,
      permissionMode: 'approve',
    })
    const entries = new Map([
      ['sess-a', { provider: 'codex', session: sessionA }],
      ['sess-b', { provider: 'codex', session: sessionB }],
    ])
    const ctx = makeCtx()
    ctx.sessionManager.getSession = mock.fn(id => entries.get(id) || null)

    const initial = []
    sendSessionInfo({
      sessionManager: ctx.sessionManager,
      send: (_ws, frame) => initial.push(frame),
      clients: new Map(),
    }, {}, 'sess-a', { skipModels: true })
    assert.equal(initial.find(frame => frame.type === 'provider_runtime_info').binaryVersion, 'unknown')

    setupForwarding(ctx)
    sessionA.version = '1.2.3'
    sessionA.runtimeCapabilities = { approvals: true }
    sessionA.projection = {
      status: 'delivered', enforcement: 'instructional', compilerVersion: '1',
      budgetBytes: 98304, totalBytes: 321,
      sources: [{ id: 'project:AGENTS.md', sha256: '0'.repeat(64), bytes: 120, endByte: 321 }],
      rules: [{ id: 'project-overview', sourceId: 'project:AGENTS.md', endByte: 321 }],
      includedRequiredRuleIds: ['project-overview'],
    }
    ctx.sessionManager.emit('session_event', { sessionId: 'sess-a', event: 'ready', data: { model: 'codex' } })
    const updates = ctx.broadcastToSession.mock.calls
      .filter(call => call.arguments[1]?.type === 'provider_runtime_info')
    assert.equal(updates.length, 1)
    assert.equal(updates[0].arguments[0], 'sess-a')
    assert.equal(updates[0].arguments[1].binaryVersion, '1.2.3')
    assert.equal(updates[0].arguments[1].projectInstructions.status, 'delivered')
    assert.equal('text' in updates[0].arguments[1].projectInstructions, false)
    assert.equal('cwd' in updates[0].arguments[1], false)

    const lateJoin = []
    sendSessionInfo({
      sessionManager: ctx.sessionManager,
      send: (_ws, frame) => lateJoin.push(frame),
      clients: new Map(),
    }, {}, 'sess-a', { skipModels: true })
    const lateRuntime = lateJoin.find(frame => frame.type === 'provider_runtime_info')
    assert.equal(lateRuntime.binaryVersion, '1.2.3')
    assert.equal(lateRuntime.projectInstructions.enforcement, 'instructional')
    assert.equal(ctx.broadcastToSession.mock.calls.some(call => call.arguments[0] === 'sess-b' && call.arguments[1]?.type === 'provider_runtime_info'), false)
  })

  // #8909 — a backend model refusal must reach every same-provider session's picker.
  describe('model_unsupported refreshes provider_runtime_info (#8909)', () => {
    const setup = () => {
      const mk = (rejected) => ({
        providerBinaryVersion: '0.163.0', providerRejectedModels: rejected,
        isReady: true, model: null, bootedModel: null, permissionMode: 'approve',
      })
      const entries = new Map([
        ['a', { provider: 'codex', session: mk(['gpt-6.1-sol']) }],
        ['b', { provider: 'codex', session: mk(['gpt-6.1-sol']) }],
        ['c', { provider: 'claude-sdk', session: mk([]) }],
        ['d', { provider: 'codex', session: { ...mk([]), boom: true, get providerRejectedModels() { throw new Error('bad') } } }],
      ])
      const ctx = makeCtx()
      ctx.sessionManager.getSession = mock.fn(id => entries.get(id) || null)
      ctx.sessionManager.listSessions = mock.fn(() => [...entries.keys()].map(sessionId => ({ sessionId })))
      setupForwarding(ctx)
      return ctx
    }
    const frames = (ctx) => ctx.broadcastToSession.mock.calls
      .filter(c => c.arguments[1]?.type === 'provider_runtime_info')

    it('resends the frame to each same-provider session, not other providers, surviving one failure', () => {
      const ctx = setup()
      ctx.sessionManager.emit('session_event', { sessionId: 'a', event: 'error', data: { message: 'refused', code: 'model_unsupported' } })
      const sent = frames(ctx)
      assert.deepEqual(sent.map(c => c.arguments[0]).sort(), ['a', 'b'])
      for (const c of sent) assert.deepEqual(c.arguments[1].rejectedModels, ['gpt-6.1-sol'])
      const errIdx = ctx.broadcastToSession.mock.calls.findIndex(c => c.arguments[1]?.type === 'error' || c.arguments[1]?.type === 'message')
      assert.ok(errIdx >= 0 && errIdx < ctx.broadcastToSession.mock.calls.indexOf(sent[0]), 'the error goes out before the refresh')
    })

    it('a throwing listSessions does not skip the afterEffects that follow the refresh', () => {
      const releasePermission = mock.fn()
      const normalizer = new EventNormalizer()
      normalizer.normalize = () => ({ messages: [], afterEffects: [{ type: 'release_permission', requestId: 'req-1' }] })
      const ctx = makeCtx({ normalizer, releasePermission })
      ctx.sessionManager.getSession = mock.fn(() => ({ provider: 'codex', session: {} }))
      ctx.sessionManager.listSessions = mock.fn(() => { throw new Error('enumeration failed') })
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_event', { sessionId: 'a', event: 'error', data: { message: 'refused', code: 'model_unsupported' } })
      assert.equal(ctx.sessionManager.listSessions.mock.callCount(), 1, 'the refresh ran and hit the throw')
      assert.equal(releasePermission.mock.callCount(), 1, 'the afterEffects step still ran')
    })

    it('does nothing for an error without the model_unsupported code', () => {
      const ctx = setup()
      ctx.sessionManager.emit('session_event', { sessionId: 'a', event: 'error', data: { message: 'other' } })
      ctx.sessionManager.emit('session_event', { sessionId: 'a', event: 'error', data: { message: 'x', code: 'something_else' } })
      assert.equal(frames(ctx).length, 0)
    })
  })

  // #7096 — the legacy-cli forwarder normalises with `sessionId: null`, and several
  // server schemas declare `sessionId: z.string().optional()` where `undefined` is legal
  // but `null` is NOT. `permission_expired` stamped it unguarded, so every frame it
  // forwarded on this path was wire-illegal.
  //
  // Driven through the REAL setupForwarding + EventNormalizer rather than a hand-built
  // payload — a literal frame would prove nothing about what this path actually emits.
  describe('#7096 forwarded frames must not carry sessionId: null', () => {
    const driveLegacy = (event, payload) => {
      // sessionManager MUST be null: setupForwarding wires the legacy CLI path only in
      // the `else if (cliSession)` branch, so leaving the default manager in place
      // silently exercises the multi-session path instead — which is what the CONTROL
      // below caught on the first run.
      const cliSession = new EventEmitter()
      const ctx = makeCtx({ cliSession, sessionManager: null })
      setupForwarding(ctx)
      cliSession.emit(event, payload)
      // Extract per SOURCE, not by arity. `broadcast` is (msg) or (msg, filter) and
      // `broadcastToSession` is (sessionId, msg) — an arity test returns the FILTER
      // function for a filtered broadcast, so a frame would be silently skipped rather
      // than asserted on.
      return [
        ...ctx.broadcast.mock.calls.map((c) => c.arguments[0]),
        ...ctx.broadcastToSession.mock.calls.map((c) => c.arguments[1]),
      ]
    }

    it('CONTROL: the legacy path really does forward permission_expired', () => {
      // Without this, "no null sessionId" would pass because nothing was emitted at all.
      const frames = driveLegacy('permission_expired', { requestId: 'req-1', message: 'expired' })
      const frame = frames.find((f) => f?.type === 'permission_expired')
      assert.ok(frame, `expected a permission_expired frame, got ${JSON.stringify(frames.map((f) => f?.type))}`)
      assert.equal(frame.requestId, 'req-1', 'and it carries the real payload')
    })

    it('omits sessionId rather than stamping null', () => {
      const frame = driveLegacy('permission_expired', { requestId: 'req-1', message: 'expired' })
        .find((f) => f?.type === 'permission_expired')
      assert.equal('sessionId' in frame, false, `sessionId must be ABSENT, got ${JSON.stringify(frame.sessionId)}`)
    })

    it('still carries sessionId on the multi-session path (the guard is not a removal)', () => {
      // The guard must only suppress the null case — a real session id still ships, or
      // the dashboard loses the routing key it needs.
      const normalizer = new EventNormalizer()
      const out = normalizer.normalize(
        'permission_expired',
        { requestId: 'req-1', message: 'expired' },
        { sessionId: 'sess-42', mode: 'multi', getSessionEntry: () => ({ session: {} }) },
      )
      const msg = out.messages[0].msg
      assert.equal(msg.sessionId, 'sess-42')
    })

    // NOTE: the exhaustive sweep that used to live here has moved to
    // event-normalizer-schema.test.js, which re-runs EVERY emitter against the real
    // schemas under a legacy-cli context and iterates the exported FORWARDED_CLI_EVENTS.
    // The version here iterated a hardcoded 7-event copy of that list, so it could not
    // fail when the production list grew — it asserted protection it did not provide.
  })

  describe('normalizer flush wiring', () => {
    it('flushes buffered thinking before an error and idle snapshot without a response stream_end (#9822)', async () => {
      const frames = []
      const ctx = makeCtx({
        broadcast: mock.fn(msg => frames.push(msg)),
        broadcastToSession: mock.fn((sessionId, msg) => frames.push({ ...msg, sessionId })),
      })
      ctx.sessionManager.listSessions = mock.fn(() => [{ sessionId: 'sess-1', isBusy: false }])
      setupForwarding(ctx)
      try {
        for (const delta of ['think ', 'harder']) {
          ctx.sessionManager.emit('session_event', {
            sessionId: 'sess-1', event: 'stream_delta',
            data: { messageId: 'm1-thinking-0', delta, thinking: true },
          })
        }
        assert.equal(frames.length, 0, 'thinking is still buffered')
        // Another session must keep its own coalescing window.
        ctx.normalizer.bufferDelta('sess-2', 'm2-thinking-0', 'other', undefined, true)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-1', event: 'error', data: { message: 'Query failed' },
        })
        assert.deepEqual(frames.map(m => m.type), ['stream_delta', 'message'])
        assert.equal(frames[0].delta, 'think harder')
        assert.equal(frames[0].thinking, true)
        assert.equal(frames[0].messageId, 'm1-thinking-0')
        assert.equal(frames[0].sessionId, 'sess-1')
        assert.equal(frames[1].messageType, 'error')
        // The snapshot is queued on a microtask; observe it before the other
        // session's real coalescing timer gets a chance to run.
        await Promise.resolve()
        const snapshot = frames.find(m => m.type === 'session_list')
        assert.ok(snapshot, 'the turn-end snapshot is sent')
        assert.equal(snapshot.sessions[0].isBusy, false)
        assert.deepEqual(frames.map(m => m.type), ['stream_delta', 'message', 'session_list'])
        assert.equal(ctx.normalizer.flushSession('sess-1').length, 0, 'no late delta remains for the failed turn')
        assert.equal(ctx.normalizer.flushSession('sess-2')[0].delta, 'other')
        ctx.normalizer._flushDeltas()
        assert.equal(frames.length, 3, 'the timer cannot redeliver the flushed text')
      } finally {
        ctx.normalizer.destroy()
      }
    })

    it('wires onFlush to broadcastToSession for session deltas', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      // Simulate normalizer flush with session delta
      ctx.normalizer._onFlush([
        { sessionId: 'sess-1', messageId: 'msg-1', delta: 'hello' },
      ])

      assert.equal(ctx.broadcastToSession.mock.calls.length, 1)
      const [sessionId, msg] = ctx.broadcastToSession.mock.calls[0].arguments
      assert.equal(sessionId, 'sess-1')
      assert.equal(msg.type, 'stream_delta')
      assert.equal(msg.messageId, 'msg-1')
      assert.equal(msg.delta, 'hello')
    })

    it('wires onFlush to broadcast for non-session deltas', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.normalizer._onFlush([
        { sessionId: null, messageId: 'msg-2', delta: 'world' },
      ])

      assert.equal(ctx.broadcast.mock.calls.length, 1)
      const msg = ctx.broadcast.mock.calls[0].arguments[0]
      assert.equal(msg.type, 'stream_delta')
    })

    // #6818: a flushed THINKING entry stamps `thinking: true` back onto the wire
    // so the coalesced frame routes to the reasoning bubble; a response entry
    // carries no such flag.
    it('stamps thinking:true on a flushed thinking delta and omits it for response deltas', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.normalizer._onFlush([
        { sessionId: 'sess-1', messageId: 'm1-thinking-0', delta: 'reason', thinking: true },
        { sessionId: 'sess-1', messageId: 'm1', delta: 'answer' },
      ])

      const byId = Object.fromEntries(
        ctx.broadcastToSession.mock.calls.map(c => [c.arguments[1].messageId, c.arguments[1]]),
      )
      assert.equal(byId['m1-thinking-0'].thinking, true, 'thinking frame carries the flag on the wire')
      assert.equal(byId['m1'].thinking, undefined, 'response frame carries no thinking flag')
    })

    // #6818 end-to-end: a thinking stream_delta is buffered (coalesced), then the
    // thinking stream_end flushes it as a `thinking: true` frame BEFORE the
    // stream_end finalisation — preserving the "Thinking… → Thought" ordering.
    it('coalesces thinking deltas and flushes them (thinking:true) before the thinking stream_end', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1', event: 'stream_delta',
        data: { messageId: 'm1-thinking-0', delta: 'think ', thinking: true },
      })
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1', event: 'stream_delta',
        data: { messageId: 'm1-thinking-0', delta: 'harder', thinking: true },
      })
      // No per-token broadcast yet — coalesced in the buffer.
      const preEnd = ctx.broadcastToSession.mock.calls.map(c => c.arguments[1]).filter(m => m.type === 'stream_delta')
      assert.equal(preEnd.length, 0, 'thinking deltas are buffered, not broadcast per-token')

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1', event: 'stream_end',
        data: { messageId: 'm1-thinking-0', thinking: true },
      })

      const msgs = ctx.broadcastToSession.mock.calls.map(c => c.arguments[1])
      const deltaIdx = msgs.findIndex(m => m.type === 'stream_delta')
      const endIdx = msgs.findIndex(m => m.type === 'stream_end')
      assert.ok(deltaIdx !== -1, 'one coalesced thinking delta frame emitted')
      assert.equal(msgs[deltaIdx].delta, 'think harder', 'two thinking deltas coalesced into one')
      assert.equal(msgs[deltaIdx].thinking, true)
      assert.equal(msgs[endIdx].thinking, true)
      assert.ok(deltaIdx < endIdx, 'coalesced thinking delta lands before the stream_end')
    })
  })

  // #5515 (epic #5514): latency instrumentation — broadcast-time serverTs.
  describe('serverTs stamping (#5515)', () => {
    it('stamps a wall-clock serverTs on flushed stream_delta (session path)', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      const before = Date.now()
      ctx.normalizer._onFlush([
        { sessionId: 'sess-1', messageId: 'msg-1', delta: 'hello' },
      ])
      const after = Date.now()
      const msg = ctx.broadcastToSession.mock.calls[0].arguments[1]
      assert.equal(typeof msg.serverTs, 'number')
      assert.ok(msg.serverTs >= before && msg.serverTs <= after, `serverTs ${msg.serverTs} not in [${before}, ${after}]`)
    })

    it('stamps serverTs on flushed stream_delta (broadcast/legacy path)', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      ctx.normalizer._onFlush([
        { sessionId: null, messageId: 'msg-2', delta: 'world' },
      ])
      const msg = ctx.broadcast.mock.calls[0].arguments[0]
      assert.equal(typeof msg.serverTs, 'number')
    })

    it('stamps serverTs on stream_start / stream_end broadcast through the normalizer', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'stream_start',
        data: { messageId: 'm1' },
      })
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'stream_end',
        data: { messageId: 'm1' },
      })
      const stamped = ctx.broadcastToSession.mock.calls
        .map((c) => c.arguments[1])
        .filter((m) => m && (m.type === 'stream_start' || m.type === 'stream_end'))
      assert.ok(stamped.length >= 2, `expected stream_start+stream_end, got ${stamped.map((m) => m.type)}`)
      for (const m of stamped) {
        assert.equal(typeof m.serverTs, 'number', `${m.type} missing serverTs`)
      }
    })

    it('does not stamp serverTs on non-stream messages (e.g. session_activity)', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'stream_start',
        data: { messageId: 'm1' },
      })
      const activity = ctx.broadcast.mock.calls
        .map((c) => c.arguments[0])
        .find((m) => m && m.type === 'session_activity')
      assert.ok(activity, 'expected a session_activity broadcast')
      assert.equal(activity.serverTs, undefined)
    })
  })

  describe('models_updated event', () => {
    it('broadcasts available_models to a client with no active session', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'models_updated',
        data: { models: [{ id: 'claude-opus-4-6' }] },
      })

      // #7895 — a default-registry roster now fans out over multiple
      // broadcast(msg, filter) calls (one per known Claude-family tag plus a
      // residual), so "the message" is whichever call's filter accepts a
      // given client — see findBroadcastFor.
      const idleClient = { activeSessionId: null }
      const call = findBroadcastFor(ctx.broadcast, idleClient)
      assert.ok(call, 'expected a broadcast reaching a client with no active session')
      const msg = call.arguments[0]
      assert.equal(msg.type, 'available_models')
      assert.deepEqual(msg.models, [{ id: 'claude-opus-4-6' }])
      // Must NOT call broadcastToSession (session-specific) for models
      assert.equal(ctx.broadcastToSession.mock.calls.length, 0)
    })

    it('uses provider-scoped registry defaultModel for a non-Claude provider session (#2993)', () => {
      // Seed the global Claude registry with a known non-null default so the
      // assertion can distinguish "used codex registry" from "used Claude global".
      updateModels([{ value: 'claude-sonnet-4-6', displayName: 'Default (Claude Sonnet)' }])

      // Register a fake non-Claude provider with its own fallback models
      const FakeProvider = class {
        static getFallbackModels() {
          return [
            { id: 'codex-mini', label: 'Codex Mini', fullId: 'codex-mini-latest', contextWindow: 100_000 },
          ]
        }
        static getModelMetadata(fullId) {
          if (fullId === 'codex-mini-latest') {
            return { id: 'codex-mini', label: 'Codex Mini', fullId: 'codex-mini-latest', contextWindow: 100_000 }
          }
          return null
        }
      }
      registerProviderRegistry('codex-sdk', FakeProvider)
      const codexRegistry = getRegistryForProvider('codex-sdk')

      // Codex registry has no SDK-reported default — getDefaultModelId() returns null.
      // The broadcast must use the codex registry value (null), NOT the Claude global (sonnet-4-6).
      const ctx = makeCtx()
      // Make getSession return an entry whose provider is 'codex-sdk'
      ctx.sessionManager.getSession = mock.fn(() => ({ provider: 'codex-sdk' }))
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-codex',
        event: 'models_updated',
        data: { models: [{ id: 'codex-mini-latest' }] },
      })

      // A non-Claude tag is NOT fanned out — exactly one exact-match broadcast
      // (#7895: `broadcastRosterPerRecipient`'s `!tagIsDefault` branch).
      assert.equal(ctx.broadcast.mock.calls.length, 1)
      const msg = ctx.broadcast.mock.calls[0].arguments[0]
      assert.equal(msg.type, 'available_models')
      // defaultModel must come from the codex provider's registry (null — no SDK default yet),
      // not the Claude global (which is now 'sonnet-4-6'). This ensures the test is non-vacuous.
      assert.equal(msg.defaultModel, codexRegistry.getDefaultModelId())
      assert.notEqual(msg.defaultModel, 'sonnet-4-6')

      // Restore global registry state so this test doesn't bleed into others
      resetModels()
    })

    it('falls back to the daemon default when session lookup returns null (#2993)', () => {
      const ctx = makeCtx({ defaultProvider: 'claude-sdk' })
      // getSession returning null simulates an already-destroyed session
      ctx.sessionManager.getSession = mock.fn(() => null)
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-gone',
        event: 'models_updated',
        data: { models: [{ id: 'claude-sonnet-4-6' }] },
      })

      // A client with no active session resolves to the daemon's configured
      // default ('claude-sdk' here), not a hardcoded literal (#7895).
      const idleClient = { activeSessionId: null }
      const call = findBroadcastFor(ctx.broadcast, idleClient)
      assert.ok(call, 'expected a broadcast reaching a client with no active session')
      const msg = call.arguments[0]
      assert.equal(msg.type, 'available_models')
      // Falls back to Claude default — must still produce a valid broadcast
      assert.ok('defaultModel' in msg)
      assert.equal(msg.provider, 'claude-sdk')
    })

    // #7895 — a NON-Claude daemon default (e.g. a codex-default install) is
    // the case that distinguishes `resolveRosterProvider(providerName,
    // defaultProvider)` from the pre-fix `providerName ?? 'claude-sdk'`: both
    // forms agree whenever a real session is found (session provider always
    // wins), and even a Claude-family default and 'claude-sdk' resolve to the
    // SAME shared registry — so this is the only shape that actually
    // distinguishes them. Without this, a codex-default daemon's idle client
    // was wrongly told it's on the Claude roster (which it might then be
    // offered a `set_model` for), instead of being correctly excluded and
    // fed the codex roster.
    it('does not mislabel a no-session client as Claude-family when the daemon default is non-Claude (#7895)', () => {
      const ctx = makeCtx({ defaultProvider: 'codex' })
      ctx.sessionManager.getSession = mock.fn((id) => (
        id === 'sess-tui' ? { provider: 'claude-tui' } : null
      ))
      setupForwarding(ctx)

      // The event itself comes from a session lookup miss (sessionId 'sess-gone'
      // resolves to null via the mock above).
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-gone',
        event: 'models_updated',
        data: { models: [{ id: 'gpt-5.5' }] },
      })

      // A codex-default roster must not fan out over the Claude family at
      // all — exactly one exact-match broadcast, tagged 'codex'. Pre-fix
      // (`providerName ?? 'claude-sdk'`), a no-session event on a
      // codex-default daemon was mislabeled 'claude-sdk' and fanned out to
      // EVERY Claude-family client (claude-cli/claude-tui/…), each wrongly
      // told the codex model list (`gpt-5.5`) is now theirs.
      assert.equal(ctx.broadcast.mock.calls.length, 1, 'a non-Claude default roster must not fan out over Claude-family tags')
      assert.equal(ctx.broadcast.mock.calls[0].arguments[0].provider, 'codex')

      const tuiClient = { activeSessionId: 'sess-tui' }
      const call = findBroadcastFor(ctx.broadcast, tuiClient)
      assert.equal(call, undefined, 'a claude-tui-active client must NOT be told it shares a codex-tagged roster')
    })

    it('includes provider field in available_models broadcast so clients can route correctly (#2993)', () => {
      const ctx = makeCtx()
      ctx.sessionManager.getSession = mock.fn((id) => (id === 'sess-claude' ? { provider: 'claude-sdk' } : null))
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-claude',
        event: 'models_updated',
        data: { models: [{ id: 'claude-sonnet-4-6' }] },
      })

      const claudeSdkClient = { activeSessionId: 'sess-claude' }
      const call = findBroadcastFor(ctx.broadcast, claudeSdkClient)
      assert.ok(call, 'expected a broadcast reaching a claude-sdk client')
      assert.equal(call.arguments[0].type, 'available_models')
      assert.equal(call.arguments[0].provider, 'claude-sdk')
    })

    // #7895 — the issue this PR fixes: a client whose active session runs a
    // DIFFERENT Claude-family provider than the session that triggered
    // models_updated used to be sent a roster hardcoded `'claude-sdk'` (or,
    // with no session at all, still `'claude-sdk'`), which its store discards
    // because it keys rosters by EXACT tag (store-core/models-by-provider.ts).
    // These fail on main.
    describe('#7895 per-recipient roster tagging', () => {
      function makeMultiClientCtx(defaultProvider) {
        const ctx = makeCtx(defaultProvider === undefined ? {} : { defaultProvider })
        ctx.sessionManager.getSession = mock.fn((id) => {
          if (id === 'sess-origin') return { provider: 'claude-sdk' }
          if (id === 'sess-cli') return { provider: 'claude-cli' }
          if (id === 'sess-tui') return { provider: 'claude-tui' }
          if (id === 'sess-codex') return { provider: 'codex' }
          return null
        })
        return ctx
      }

      it('a claude-cli client receives its OWN tag, not the originating session\'s tag', () => {
        const ctx = makeMultiClientCtx()
        setupForwarding(ctx)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-origin',
          event: 'models_updated',
          data: { models: [{ id: 'claude-sonnet-4-6' }] },
        })

        const cliClient = { activeSessionId: 'sess-cli' }
        const call = findBroadcastFor(ctx.broadcast, cliClient)
        assert.ok(call, 'expected a broadcast reaching the claude-cli client')
        assert.equal(call.arguments[0].provider, 'claude-cli')
        assert.deepEqual(call.arguments[0].models, [{ id: 'claude-sonnet-4-6' }])
      })

      it('a claude-tui client likewise receives its OWN tag', () => {
        const ctx = makeMultiClientCtx()
        setupForwarding(ctx)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-origin',
          event: 'models_updated',
          data: { models: [{ id: 'claude-sonnet-4-6' }] },
        })

        const tuiClient = { activeSessionId: 'sess-tui' }
        const call = findBroadcastFor(ctx.broadcast, tuiClient)
        assert.ok(call, 'expected a broadcast reaching the claude-tui client')
        assert.equal(call.arguments[0].provider, 'claude-tui')
      })

      it('a codex-active client does not receive a Claude-origin roster', () => {
        const ctx = makeMultiClientCtx()
        setupForwarding(ctx)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-origin',
          event: 'models_updated',
          data: { models: [{ id: 'claude-sonnet-4-6' }] },
        })

        const codexClient = { activeSessionId: 'sess-codex' }
        const call = findBroadcastFor(ctx.broadcast, codexClient)
        assert.equal(call, undefined, 'a codex-active client must not receive a Claude-family roster')
      })

      it('a non-Claude provider (codex) roster is untouched — single broadcast, exact tag', () => {
        const ctx = makeMultiClientCtx()
        setupForwarding(ctx)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-codex',
          event: 'models_updated',
          data: { models: [{ id: 'gpt-5.5' }] },
        })

        assert.equal(ctx.broadcast.mock.calls.length, 1, 'a non-Claude roster is not fanned out')
        const [msg, filter] = ctx.broadcast.mock.calls[0].arguments
        assert.equal(msg.provider, 'codex')
        assert.equal(filter({ activeSessionId: 'sess-codex' }), true)
        assert.equal(filter({ activeSessionId: 'sess-cli' }), false)
      })

      // Extends #7891/#7756's parity idea to this send site: for every
      // registered Claude-family provider, the tag this path produces for a
      // client of that provider equals the tag `resolveRosterProvider` (the
      // same resolution ws-history.js's connect path uses) would give it.
      it('parity: every Claude-family provider gets EXACTLY the tag the connect path would give it', () => {
        const ctx = makeCtx({ defaultProvider: 'claude-sdk' })
        ctx.sessionManager.getSession = mock.fn((id) => (
          id === 'sess-origin' ? { provider: 'claude-tui' } : { provider: id }
        ))
        setupForwarding(ctx)
        ctx.sessionManager.emit('session_event', {
          sessionId: 'sess-origin',
          event: 'models_updated',
          data: { models: [{ id: 'claude-sonnet-4-6' }] },
        })

        const claudeFamilyNames = getRegisteredProviderNames().filter((name) => isClaudeProvider(name))
        assert.ok(claudeFamilyNames.length >= 4, 'sanity: the real registry has multiple Claude-family names')
        for (const name of claudeFamilyNames) {
          const client = { activeSessionId: name }
          const expectedTag = resolveRosterProvider(name, ctx.defaultProvider)
          const call = findBroadcastFor(ctx.broadcast, client)
          assert.ok(call, `expected a broadcast reaching a ${name} client`)
          assert.equal(call.arguments[0].provider, expectedTag, `${name} client must receive a roster tagged '${expectedTag}'`)
        }
      })
    })
  })

  describe('session_activity', () => {
    it('broadcasts isBusy=true on stream_start', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'stream_start',
        data: {},
      })

      const activityCall = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_activity'
      )
      assert.ok(activityCall, 'Expected session_activity broadcast')
      assert.equal(activityCall.arguments[0].isBusy, true)
      assert.equal(activityCall.arguments[0].sessionId, 'sess-1')
    })

    it('broadcasts isBusy=false with cost on result', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'result',
        data: { cost: 0.0012 },
      })

      const activityCall = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_activity'
      )
      assert.ok(activityCall)
      assert.equal(activityCall.arguments[0].isBusy, false)
      assert.equal(activityCall.arguments[0].lastCost, 0.0012)
    })
  })

  // #5835 Phase 2: a terminal_resize session_event broadcasts terminal_size to
  // the SAME audience as terminal_output (opted-in terminal subscribers who are
  // also session viewers), so observers re-letterbox to the authoritative grid.
  describe('terminal_resize → terminal_size broadcast', () => {
    it('broadcasts terminal_size to terminal subscribers with the resized grid', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-1',
        event: 'terminal_resize',
        data: { cols: 160, rows: 48 },
      })

      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'terminal_size'
      )
      assert.ok(call, 'Expected a terminal_size broadcastToSession call')
      const [sessionId, msg, filter] = call.arguments
      assert.equal(sessionId, 'sess-1')
      assert.deepEqual(
        { type: msg.type, sessionId: msg.sessionId, cols: msg.cols, rows: msg.rows },
        { type: 'terminal_size', sessionId: 'sess-1', cols: 160, rows: 48 },
      )

      // The filter admits only a client opted into THIS session's terminal AND
      // viewing it; opt-in alone, or viewing without opt-in, must be excluded.
      const viewerOptedIn = { terminalSessionIds: new Set(['sess-1']), activeSessionId: 'sess-1' }
      const viewerNoOptIn = { terminalSessionIds: new Set(), activeSessionId: 'sess-1' }
      const optInNotViewing = { terminalSessionIds: new Set(['sess-1']), activeSessionId: 'other', subscribedSessionIds: new Set() }
      const optInSubscribed = { terminalSessionIds: new Set(['sess-1']), activeSessionId: 'other', subscribedSessionIds: new Set(['sess-1']) }
      assert.equal(filter(viewerOptedIn), true)
      assert.equal(filter(viewerNoOptIn), false)
      assert.equal(filter(optInNotViewing), false)
      assert.equal(filter(optInSubscribed), true)
    })
  })

  describe('session_updated event', () => {
    it('broadcasts session name change to all clients', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_updated', { sessionId: 'sess-1', name: 'New Name' })

      const call = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_updated'
      )
      assert.ok(call)
      assert.equal(call.arguments[0].name, 'New Name')
      assert.equal(call.arguments[0].sessionId, 'sess-1')
    })
  })

  describe('session_restore_failed event (#2954)', () => {
    it('broadcasts restore failure to all clients with full payload', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_restore_failed', {
        sessionId: 'sess-bad',
        name: 'Gemini',
        provider: 'gemini-cli',
        cwd: '/bad',
        model: null,
        permissionMode: 'approve',
        errorCode: 'RESTORE_FAILED',
        errorMessage: 'GEMINI_API_KEY environment variable is not set',
        originalHistoryPreserved: true,
        historyLength: 2,
      })

      const call = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_restore_failed'
      )
      assert.ok(call, 'should broadcast session_restore_failed')
      const msg = call.arguments[0]
      assert.equal(msg.sessionId, 'sess-bad')
      assert.equal(msg.name, 'Gemini')
      assert.equal(msg.provider, 'gemini-cli')
      assert.equal(msg.cwd, '/bad')
      assert.equal(msg.model, null)
      assert.equal(msg.permissionMode, 'approve')
      assert.equal(msg.errorCode, 'RESTORE_FAILED')
      assert.equal(msg.errorMessage, 'GEMINI_API_KEY environment variable is not set')
      assert.equal(msg.originalHistoryPreserved, true)
      assert.equal(msg.historyLength, 2)
    })

    // #8861 / #8092: a session re-parked after an async start failure was in the
    // last session_list and its teardown never emits session_destroyed, so the
    // forwarder must re-send the list or every sidebar keeps a dead entry.
    it('refreshes the session list so a re-parked session leaves every sidebar (#8861)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-bad'))

      assert.ok(
        ctx.broadcast.mock.calls.some((c) => c.arguments[0].type === 'session_restore_failed'),
        'the failure itself is broadcast at once',
      )
      await nextLoopTurn()
      assert.equal(broadcastSessionList.mock.callCount(), 1, 'a single failure still refreshes within one loop turn')
    })

    it('coalesces late boot failures into the owner recovery report and keeps legacy alerts (#9863)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_start_settled', { sessionId: 'control' })
      ctx.sessionManager.emit('session_restore_failed', restoreFailure('late'), 'failure-id', { replayed: true })
      const toast = ctx.broadcast.mock.calls.find(call => call.arguments[0].type === 'session_restore_failed')
      assert.ok(toast)
      const filter = toast.arguments[1]
      const clientCapabilities = new Set(['startup_restore_report_v1'])
      assert.equal(filter({ isPrimaryToken: true, clientCapabilities }), false)
      // #9927: any unbound client that renders the report gets it instead of the toast.
      assert.equal(filter({ isPrimaryToken: false, clientCapabilities }), false)
      assert.equal(filter({ isPrimaryToken: false, boundSessionId: 'late', clientCapabilities }), true)
      assert.equal(filter({ isPrimaryToken: true }), true)
      await nextLoopTurn()
      assert.equal(broadcastSessionList.mock.callCount(), 1)
      assert.deepEqual(broadcastSessionList.mock.calls[0].arguments, [{ refreshStartupRestoreReport: true }])
    })

    // #9927: a boot retry of an ACKNOWLEDGED parked failure keeps its identity and its
    // acknowledgement, so no client is told about it again; the list still refreshes.
    it('does not announce an acknowledged failure again, but still refreshes the list (#9927)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_restore_failed', restoreFailure('acked'), 'failure-id', { replayed: true, acknowledged: true })
      ctx.sessionManager.emit('session_restore_failed', restoreFailure('fresh'), 'failure-id-2', { replayed: true, acknowledged: false })
      const toasts = ctx.broadcast.mock.calls.filter(call => call.arguments[0].type === 'session_restore_failed')
      assert.deepEqual(toasts.map(call => call.arguments[0].sessionId), ['fresh'])
      await nextLoopTurn()
      assert.equal(broadcastSessionList.mock.callCount(), 1)
    })

    // #8873: restored sessions start together at boot, so their failures arrive
    // together; each one used to cost a full list build and a send per client.
    it('coalesces a burst of failures in one call stack into one session_list (#8873)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      for (let i = 0; i < 5; i++) ctx.sessionManager.emit('session_restore_failed', restoreFailure(`sess-${i}`))
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 1, 'five failures, one list')
      const failures = ctx.broadcast.mock.calls.filter((c) => c.arguments[0].type === 'session_restore_failed')
      assert.equal(failures.length, 5, 'every failure is still announced on its own')
    })

    // Timer and I/O callbacks each get a microtask drain of their own, so this is
    // the case a microtask-scoped coalescer would miss: the #8876 deadline
    // timers of sessions restored together expire as separate callbacks.
    it('coalesces failures emitted from separate callbacks of one loop turn (#8873)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      for (let i = 0; i < 3; i++) {
        setImmediate(() => ctx.sessionManager.emit('session_restore_failed', restoreFailure(`sess-${i}`)))
      }
      await nextLoopTurn()
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 1, 'three callbacks, one list')
    })

    it('shares one refresh between a failure and a settled start in the same turn (#8873)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-bad'))
      ctx.sessionManager.emit('session_start_settled', { sessionId: 'sess-ok' })
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 1)
    })

    it('refreshes again for a failure after the previous refresh went out (#8873)', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-a'))
      await nextLoopTurn()
      ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-b'))
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 2, 'a later failure is not swallowed by the earlier one')
    })

    it('logs a refresh that throws and still refreshes for the next failure (#8873)', async () => {
      let throwOnce = true
      const broadcastSessionList = mock.fn(() => {
        if (throwOnce) { throwOnce = false; throw new Error('transport closed') }
      })
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)
      const errors = []
      const listener = (entry) => { if (entry.level === 'error') errors.push(entry.message) }
      addLogListener(listener)
      try {
        ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-a'))
        await nextLoopTurn()
        ctx.sessionManager.emit('session_restore_failed', restoreFailure('sess-b'))
        await nextLoopTurn()
      } finally {
        removeLogListener(listener)
      }

      assert.equal(broadcastSessionList.mock.callCount(), 2)
      assert.ok(errors.some((m) => m.includes('transport closed')), 'the throw is logged')
    })
  })

  describe('session_start_settled event (#8872)', () => {
    it('refreshes the session list so a session listed as starting becomes openable', async () => {
      const broadcastSessionList = mock.fn()
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_start_settled', { sessionId: 'sess-1' })
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 1, 'session list re-broadcast once')
    })
  })

  describe('session_persist_failed event (#5714)', () => {
    it('broadcasts a persist failure to all clients', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_persist_failed', { sessionId: 'sess-1', name: 'My Session' })

      const call = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_persist_failed'
      )
      assert.ok(call, 'should broadcast session_persist_failed')
      assert.equal(call.arguments[0].sessionId, 'sess-1')
      assert.equal(call.arguments[0].name, 'My Session')
    })

    it('forwards a null name (destroy path) without throwing', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_persist_failed', { sessionId: 'sess-gone', name: null })

      const call = ctx.broadcast.mock.calls.find(c =>
        c.arguments[0].type === 'session_persist_failed'
      )
      assert.ok(call)
      assert.equal(call.arguments[0].name, null)
    })
  })

  describe('checkpoint_persist_failed event (#5731 T3)', () => {
    it('surfaces a checkpoint persist failure as a per-session session_error', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.checkpointManager.emit('checkpoint_persist_failed', { sessionId: 'sess-1', checkpointId: 'cp-1', operation: 'create' })

      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error' && c.arguments[1]?.code === 'CHECKPOINT_PERSIST_FAILED'
      )
      assert.ok(call, 'should broadcast a CHECKPOINT_PERSIST_FAILED session_error to the session')
      const [sessionId, msg] = call.arguments
      assert.equal(sessionId, 'sess-1')
      assert.equal(msg.sessionId, 'sess-1')
      assert.equal(msg.recoverable, true)
      assert.match(msg.message, /lost on restart/)
    })

    it('does not throw when checkpointManager is absent (legacy single-session ctx)', () => {
      const ctx = makeCtx({ checkpointManager: null })
      assert.doesNotThrow(() => setupForwarding(ctx))
    })
  })

  describe('session_create_failed event (#5731 T6)', () => {
    it('surfaces a fresh-session start failure as a per-session session_error', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_create_failed', {
        sessionId: 'sess-1',
        name: 'Doomed',
        provider: 'claude-tui',
        cwd: '/tmp',
        model: null,
        errorCode: 'START_FAILED',
        errorMessage: 'claude PTY exited during warmup (code=1)',
      })

      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error' && c.arguments[1]?.code === 'START_FAILED'
      )
      assert.ok(call, 'should broadcast a START_FAILED session_error to the session')
      const [sessionId, msg] = call.arguments
      assert.equal(sessionId, 'sess-1')
      assert.equal(msg.sessionId, 'sess-1')
      assert.equal(msg.recoverable, false, 'fresh-session failure has no retry affordance')
      assert.equal(msg.category, 'create_failed', 'clients key the coded chat error off this category (#8981)')
      assert.match(msg.message, /failed to start/)
      assert.match(msg.message, /warmup/, 'includes the provider rejection reason when present')
    })

    it('falls back to SESSION_START_FAILED + provider-named message when fields are sparse', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_create_failed', { sessionId: 'sess-2', provider: 'claude-tui' })

      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error' && c.arguments[1]?.sessionId === 'sess-2'
      )
      assert.ok(call, 'should still broadcast with default code')
      const msg = call.arguments[1]
      assert.equal(msg.code, 'SESSION_START_FAILED')
      assert.match(msg.message, /\(claude-tui\)/)
    })

    it('queues one session_list AFTER the destroy that follows a create failure (#8981)', async () => {
      let destroyed = false
      const seenDestroyed = []
      const broadcastSessionList = mock.fn(() => { seenDestroyed.push(destroyed) })
      const ctx = makeCtx({ broadcastSessionList })
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_create_failed', { sessionId: 'sess-1', errorCode: 'START_FAILED', errorMessage: 'boom' })
      assert.equal(broadcastSessionList.mock.callCount(), 0, 'not synchronously, before the session is destroyed')
      destroyed = true // SessionManager.destroySession runs synchronously after the emit
      await nextLoopTurn()

      assert.equal(broadcastSessionList.mock.callCount(), 1, 'exactly one list')
      assert.deepEqual(seenDestroyed, [true], 'the list was built after the destroy, so it omits the session')
    })

    it('omits the failed session from the list a REAL SessionManager builds after a create failure (#8988)', async () => {
      // The registry is process-global and files run in parallel: unique name.
      class RejectingStart8988 extends EventEmitter {
        constructor(opts) { super(); this.cwd = opts.cwd; this.isRunning = false }
        static get capabilities() { return {} }
        async start() { throw new Error('refused at start') }
        destroy() {} sendMessage() {} interrupt() {} setModel() {} setPermissionMode() {}
      }
      declareUnknownCustomization(RejectingStart8988)
      registerProvider('test-create-failure-list-8988', RejectingStart8988)

      const dir = mkdtempSync(join(tmpdir(), 'chroxy-8988-'))
      let sm = null
      try {
        sm = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: join(dir, 'session-state.json') })
        const listsSent = []
        // Stub mirrors ws-server.js's broadcastSessionList, which reads listSessions() at fire time.
        const broadcastSessionList = mock.fn(() => {
          listsSent.push(sm.listSessions().map((r) => r.sessionId))
        })
        const ctx = makeCtx({ sessionManager: sm, broadcastSessionList })
        setupForwarding(ctx)
        // Wait on the real event, registered before the create triggers it.
        const failed = new Promise((resolve) => sm.once('session_create_failed', resolve))

        const id = sm.createSession({ cwd: dir, name: 'Doomed', provider: 'test-create-failure-list-8988' })
        assert.ok(sm.listSessions().some((r) => r.sessionId === id), 'listed while its start is pending')
        const failedEvent = await failed
        assert.equal(failedEvent.sessionId, id, 'the start rejection surfaced as session_create_failed')
        assert.equal(broadcastSessionList.mock.callCount(), 0, 'not synchronously, inside the emit')
        await nextLoopTurn()

        assert.equal(listsSent.length, 1, 'exactly one list')
        assert.ok(!listsSent[0].includes(id), 'the list built when the queued turn fires omits the failed session')
      } finally {
        sm?.destroyAll()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('ignores a session_create_failed with no sessionId', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      ctx.sessionManager.emit('session_create_failed', { errorMessage: 'oops' })
      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error'
      )
      assert.equal(call, undefined, 'no broadcast without a session to scope to')
    })
  })

  describe('dev_preview_stop_failed event (#5731)', () => {
    it('surfaces a tunnel-stop failure as a per-session session_error', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.devPreview.emit('dev_preview_stop_failed', { sessionId: 'sess-1', port: 3000, error: 'kill failed' })

      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error' && c.arguments[1]?.code === 'DEV_PREVIEW_STOP_FAILED'
      )
      assert.ok(call, 'should broadcast a DEV_PREVIEW_STOP_FAILED session_error to the session')
      const [sessionId, msg] = call.arguments
      assert.equal(sessionId, 'sess-1')
      assert.equal(msg.recoverable, true)
      assert.match(msg.message, /port 3000/)
      assert.match(msg.message, /may still be exposed/)
    })

    it('ignores a dev_preview_stop_failed with no sessionId', () => {
      const ctx = makeCtx()
      setupForwarding(ctx)
      ctx.devPreview.emit('dev_preview_stop_failed', { port: 3000, error: 'x' })
      const call = ctx.broadcastToSession.mock.calls.find(c =>
        c.arguments[1]?.type === 'session_error' && c.arguments[1]?.code === 'DEV_PREVIEW_STOP_FAILED'
      )
      assert.equal(call, undefined)
    })
  })

  // #4756 — `stopped` event surfaces through the normalizer as a
  // `session_stopped` broadcast targeted at subscribers of the affected
  // session (NOT global broadcast). Pairs with the wiring in
  // session-manager.js's `_wireSessionEvents` (transient list) and the
  // `stopped` handler in event-normalizer.js.
  describe('stopped event (#4756)', () => {
    it('broadcasts session_stopped via broadcastToSession (not global)', async () => {
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-stop',
        event: 'stopped',
        data: { code: 0 },
      })

      // Must route per-session — only subscribers of sess-stop should see
      // the confirmation, not every connected client.
      // #8497: exactly one confirmation, followed by the per-session idle frame.
      const stoppedCalls = ctx.broadcastToSession.mock.calls.filter(c => c.arguments[1].type === 'session_stopped')
      assert.equal(stoppedCalls.length, 1)
      const [sid, msg] = stoppedCalls[0].arguments
      assert.equal(sid, 'sess-stop')
      assert.equal(msg.type, 'session_stopped')
      assert.equal(msg.sessionId, 'sess-stop')
      assert.equal(msg.code, 0)
      // The session list is deferred until the provider's teardown ran (#8497).
      await Promise.resolve()
      // The confirmation itself is never a global broadcast; the only global
      // frames are the idle ping and the session list refresh (#8497).
      assert.equal(ctx.broadcast.mock.calls.some(c => c.arguments[0]?.type === 'session_stopped'), false)
      assert.deepEqual(
        ctx.broadcast.mock.calls.map(c => c.arguments[0].type),
        ['session_activity', 'session_list'],
      )
    })

    it('announces the session idle when the turn ended without a result (#8497)', () => {
      // `stopped` is the ONLY turn-ending signal ACP / Codex app-server / the
      // jsonl-subprocess providers give a requested Stop. Without an idle ping and
      // an agent_idle the client stays busy forever. It is still a quiet
      // confirmation: no `result`, so no chip.
      const ctx = makeCtx()
      setupForwarding(ctx)

      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-stop',
        event: 'stopped',
        data: { code: 0 },
      })

      const activityCall = ctx.broadcast.mock.calls.find(
        c => c.arguments[0]?.type === 'session_activity',
      )
      assert.deepEqual(activityCall.arguments[0], { type: 'session_activity', sessionId: 'sess-stop', isBusy: false, lastCost: null })
      const types = ctx.broadcastToSession.mock.calls.map(c => c.arguments[1].type)
      assert.deepEqual(types, ['session_stopped', 'agent_idle'])
    })
  })

  describe('setupForwarding with cliSession', () => {
    it('sets up CLI forwarding when cliSession provided (no sessionManager)', () => {
      const cliSession = new EventEmitter()
      const devPreview = new EventEmitter()
      devPreview.handleToolResult = mock.fn()
      devPreview.closeSession = mock.fn()
      const normalizer = new EventNormalizer()
      const ctx = {
        normalizer,
        sessionManager: null,
        cliSession,
        devPreview,
        pushManager: null,
        permissionSessionMap: new Map(),
        questionSessionMap: new Map(),
        broadcast: mock.fn(),
        broadcastToSession: mock.fn(),
      }
      // Should not throw
      assert.doesNotThrow(() => setupForwarding(ctx))
    })
  })
})

function makeCliCtx(overrides = {}) {
  const cliSession = new EventEmitter()
  const devPreview = new EventEmitter()
  devPreview.handleToolResult = mock.fn()
  devPreview.closeSession = mock.fn()
  const normalizer = new EventNormalizer()

  return {
    normalizer,
    sessionManager: null,
    cliSession,
    devPreview,
    pushManager: null,
    permissionSessionMap: new Map(),
    questionSessionMap: new Map(),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    ...overrides,
  }
}

describe('setupCliForwarding', () => {
  it('forwards a ready event through the normalizer and broadcasts claude_ready', () => {
    const ctx = makeCliCtx()
    // Provide a minimal cliSession entry for the normalizer's getSessionEntry
    ctx.cliSession.model = null
    ctx.cliSession.permissionMode = 'approve'
    setupForwarding(ctx)

    ctx.cliSession.emit('ready', {})

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const readyMsg = calls.find(m => m.type === 'claude_ready')
    assert.ok(readyMsg, 'expected claude_ready broadcast')
  })

  it('forwards a message event through the normalizer and broadcasts message', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('message', {
      type: 'assistant',
      content: 'Hello',
      tool: null,
      options: null,
      timestamp: 1000,
    })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const msgCall = calls.find(m => m.type === 'message')
    assert.ok(msgCall, 'expected message broadcast')
    assert.equal(msgCall.content, 'Hello')
  })

  it('buffers stream_delta and does not immediately broadcast', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('stream_delta', { messageId: 'msg-1', delta: 'chunk' })

    // Buffered — no broadcast yet
    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const deltaCall = calls.find(m => m.type === 'stream_delta')
    assert.equal(deltaCall, undefined, 'stream_delta should be buffered, not immediately broadcast')
  })

  it('broadcasts models_updated as available_models bypassing the normalizer', () => {
    // #7895 — the daemon is configured for the legacy claude-cli provider
    // here, so the roster is tagged 'claude-cli'. This is no longer a
    // hardcoded literal in production (see the tests below) — it is the
    // resolved value of `resolveRosterProvider(null, defaultProvider)` for
    // THIS daemon's configured default, so the test configures it explicitly
    // rather than relying on an implementation-detail default.
    const ctx = makeCliCtx({ defaultProvider: 'claude-cli' })
    setupForwarding(ctx)

    ctx.cliSession.emit('models_updated', {
      models: [{ id: 'claude-opus-4-6', label: 'Claude Opus' }],
    })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const modelsMsg = calls.find(m => m.type === 'available_models')
    assert.ok(modelsMsg, 'expected available_models broadcast')
    assert.deepEqual(modelsMsg.models, [{ id: 'claude-opus-4-6', label: 'Claude Opus' }])
    assert.ok('defaultModel' in modelsMsg, 'expected defaultModel field')
    // CLI mode is always Claude — provider field should be present (#2993)
    assert.ok('provider' in modelsMsg, 'expected provider field in available_models (#2993)')
    assert.equal(modelsMsg.provider, 'claude-cli')
  })

  // #7895 — the legacy single-session path used to hardcode `provider:
  // 'claude-cli'` regardless of the daemon's actual configured default,
  // discarding the roster on a claude-tui/claude-byok daemon (whose client
  // keys rosters by EXACT tag, store-core/models-by-provider.ts). It must
  // instead send the SAME tag `ws-history.js`'s legacy connect path
  // (`resolveRosterProvider(null, billingCanary?.defaultProvider)`) sends for
  // this session. Fails on main (asserts 'claude-tui', main always sends
  // 'claude-cli').
  it('#7895 tags the roster with the daemon default, not a hardcoded claude-cli', () => {
    const ctx = makeCliCtx({ defaultProvider: 'claude-tui' })
    setupForwarding(ctx)

    ctx.cliSession.emit('models_updated', {
      models: [{ id: 'claude-opus-4-6' }],
    })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const modelsMsg = calls.find(m => m.type === 'available_models')
    assert.ok(modelsMsg, 'expected available_models broadcast')
    assert.equal(modelsMsg.provider, 'claude-tui')
  })

  it('#7895 falls back to DEFAULT_PROVIDER when no defaultProvider is configured', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('models_updated', { models: [{ id: 'claude-opus-4-6' }] })

    const modelsMsg = ctx.broadcast.mock.calls.map(c => c.arguments[0]).find(m => m.type === 'available_models')
    assert.ok(modelsMsg)
    assert.equal(modelsMsg.provider, DEFAULT_PROVIDER)
  })

  // #7895 parity sweep — extends #7891/#7756's parity idea to the legacy
  // single-session send site: for every plausible daemon default, the tag
  // this path produces equals `resolveRosterProvider(null, defaultProvider)`,
  // the exact resolution `ws-history.js`'s legacy connect path uses.
  it('#7895 parity: the legacy tag equals resolveRosterProvider(null, defaultProvider) for every configured default', () => {
    for (const defaultProvider of ['claude-sdk', 'claude-cli', 'claude-tui', 'claude-byok']) {
      const ctx = makeCliCtx({ defaultProvider })
      setupForwarding(ctx)

      ctx.cliSession.emit('models_updated', { models: [{ id: 'claude-opus-4-6' }] })

      const modelsMsg = ctx.broadcast.mock.calls.map(c => c.arguments[0]).find(m => m.type === 'available_models')
      assert.ok(modelsMsg, `expected available_models broadcast for defaultProvider=${defaultProvider}`)
      assert.equal(modelsMsg.provider, resolveRosterProvider(null, defaultProvider), `mismatch for defaultProvider=${defaultProvider}`)
    }
  })

  it('does not broadcast available_models when models_updated has no models field', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('models_updated', {})

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const modelsMsg = calls.find(m => m.type === 'available_models')
    assert.equal(modelsMsg, undefined)
  })

  it('does not forward unrecognised events', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    // 'custom_internal' is not in FORWARDED_EVENTS — should be silently dropped
    ctx.cliSession.emit('custom_internal', { foo: 'bar' })

    assert.equal(ctx.broadcast.mock.calls.length, 0)
  })

  // #5731: legacy CLI path must also surface a tunnel-stop failure (global
  // broadcast) instead of silently claiming a clean stop.
  it('broadcasts a DEV_PREVIEW_STOP_FAILED session_error for a legacy stop failure', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.devPreview.emit('dev_preview_stop_failed', { sessionId: '__legacy__', port: 3000, error: 'kill failed' })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const errMsg = calls.find(m => m.type === 'session_error' && m.code === 'DEV_PREVIEW_STOP_FAILED')
    assert.ok(errMsg, 'expected a DEV_PREVIEW_STOP_FAILED session_error broadcast')
    assert.equal(errMsg.recoverable, true)
    assert.match(errMsg.message, /port 3000/)
    assert.match(errMsg.message, /may still be exposed/)
  })

  it('does not broadcast a stop failure for a non-legacy sessionId in cli mode', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.devPreview.emit('dev_preview_stop_failed', { sessionId: 'sess-x', port: 3000, error: 'x' })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    assert.equal(calls.find(m => m.type === 'session_error'), undefined)
  })

  // #4756: legacy-cli mode must also forward the `stopped` event so the
  // single-CLI confirmation reaches connected clients. The legacy path
  // uses `broadcast` (no per-session routing) since there's only one CLI.
  it('forwards stopped event as session_stopped broadcast (#4756)', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('stopped', { code: 0 })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const stoppedMsg = calls.find(m => m.type === 'session_stopped')
    assert.ok(stoppedMsg, 'expected session_stopped broadcast from legacy-cli')
    assert.equal(stoppedMsg.code, 0)
    // Legacy-cli path: ctx.sessionId is null → normalizer omits sessionId
    assert.ok(!('sessionId' in stoppedMsg), 'legacy-cli session_stopped should omit sessionId')
  })

  // #3240: skill_changed must reach legacy single-CLI users so the trust
  // mismatch UX (#3205) is consistent regardless of session mode. The
  // normaliser fills in `sessionId: null` from the legacy-cli context.
  it('forwards a skill_changed event through the normalizer with null sessionId', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('skill_changed', {
      name: 'coding-style',
      source: '/abs/path/to/coding-style.md',
      oldHash: 'a'.repeat(64),
      newHash: 'b'.repeat(64),
      blocked: false,
      mode: 'warn',
    })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const skillMsg = calls.find(m => m.type === 'skill_changed')
    assert.ok(skillMsg, 'expected skill_changed broadcast')
    assert.equal(skillMsg.skillName, 'coding-style')
    assert.equal(skillMsg.sessionId, null)
    assert.equal(skillMsg.oldHashPrefix, 'a'.repeat(8))
    assert.equal(skillMsg.newHashPrefix, 'b'.repeat(8))
    assert.equal(skillMsg.mode, 'warn')
  })
})

describe('executeSideEffects (via setupCliForwarding)', () => {
  it('session_list side-effect: broadcasts session_list when sessionManager present', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [{ id: 's1' }])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    // stream_start triggers a session_list side-effect
    sm.emit('session_event', {
      sessionId: 'sess-1',
      event: 'stream_start',
      data: { messageId: 'msg-1' },
    })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const listMsg = calls.find(m => m.type === 'session_list')
    assert.ok(listMsg, 'expected session_list broadcast')
    assert.deepEqual(listMsg.sessions, [{ id: 's1' }])
    assert.equal(sm.listSessions.mock.calls.length >= 1, true)
  })

  it('session_list side-effect: skipped when sessionManager is null (CLI mode)', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    // stream_start via CLI; normalizer returns session_list side-effect but sessionManager is null
    ctx.cliSession.emit('stream_start', { messageId: 'msg-1' })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const listMsg = calls.find(m => m.type === 'session_list')
    assert.equal(listMsg, undefined, 'session_list must not broadcast without sessionManager')
  })

  it('refresh_context side-effect: logs a warning and never rejects when getSessionContext rejects (#5383)', async () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.reject(new Error('ctx boom')))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    const warnings = []
    const logSpy = (entry) => {
      if (entry.level === 'warn' && entry.component === 'ws-forwarding') warnings.push(entry.message)
    }
    // Pin the log level so the non-critical warn isn't suppressed if another
    // test left the level at 'error' (#5386 review).
    const priorLevel = getLogLevel()
    setLogLevel('warn')
    // Explicitly prove the rejection never escapes as an unhandledRejection.
    const rejections = []
    const onUnhandled = (reason) => rejections.push(reason)
    process.on('unhandledRejection', onUnhandled)
    addLogListener(logSpy)
    try {
      // A `result` event in multi-session mode emits a refresh_context side
      // effect, which calls getSessionContext — here it rejects. The rejection
      // must be swallowed (logged) and never propagate to crash the daemon.
      sm.emit('session_event', {
        sessionId: 'sess-1',
        event: 'result',
        data: { cost: 0, duration: 1, usage: {}, sessionId: 'sess-1' },
      })
      // Let the rejected getSessionContext().catch() settle.
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
    } finally {
      removeLogListener(logSpy)
      process.removeListener('unhandledRejection', onUnhandled)
      setLogLevel(priorLevel)
    }

    assert.deepEqual(rejections, [], 'the rejection must be swallowed — no unhandledRejection')
    assert.equal(sm.getSessionContext.mock.calls.length, 1, 'getSessionContext was attempted')
    assert.ok(
      warnings.some((m) => /Failed to refresh session context for sess-1/.test(m)),
      `expected the refresh-context warning, got: ${JSON.stringify(warnings)}`,
    )
    // The rejection must not produce a session_context broadcast.
    const broadcasts = ctx.broadcastToSession.mock.calls.map((c) => c.arguments[1]).filter(Boolean)
    assert.ok(!broadcasts.some((m) => m && m.type === 'session_context'), 'no session_context broadcast on rejection')
  })

  it('push side-effect: calls pushManager.send with correct args', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const pushManager = { send: mock.fn() }
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    // permission_request triggers a push side-effect
    sm.emit('session_event', {
      sessionId: 'sess-1',
      event: 'permission_request',
      data: {
        requestId: 'req-1',
        tool: 'bash',
        description: 'run a script',
        input: { command: 'ls' },
        remainingMs: 30000,
      },
    })

    assert.equal(pushManager.send.mock.calls.length, 1)
    const [category, title, body] = pushManager.send.mock.calls[0].arguments
    assert.equal(category, 'permission')
    assert.equal(title, 'Permission needed')
    assert.match(body, /bash/)
  })

  it('push side-effect: skipped when pushManager is null', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    // Should not throw even though pushManager is null
    assert.doesNotThrow(() => {
      sm.emit('session_event', {
        sessionId: 'sess-1',
        event: 'permission_request',
        data: {
          requestId: 'req-1',
          tool: 'bash',
          description: 'run',
          input: {},
          remainingMs: 30000,
        },
      })
    })
  })

  it('flush_deltas side-effect: flushes buffered deltas before stream_end broadcast', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    // Buffer a delta manually
    normalizer.bufferDelta('sess-1', 'msg-1', 'accumulated text')

    // stream_end triggers flush_deltas side-effect
    sm.emit('session_event', {
      sessionId: 'sess-1',
      event: 'stream_end',
      data: { messageId: 'msg-1' },
    })

    const sessionCalls = ctx.broadcastToSession.mock.calls
    const deltaCall = sessionCalls.find(c => c.arguments[1]?.type === 'stream_delta')
    assert.ok(deltaCall, 'expected stream_delta broadcast from flush_deltas')
    assert.equal(deltaCall.arguments[0], 'sess-1')
    assert.equal(deltaCall.arguments[1].delta, 'accumulated text')
    assert.equal(deltaCall.arguments[1].messageId, 'msg-1')
  })

  it('flush_deltas in CLI mode broadcasts without sessionId', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    // Buffer a delta in legacy (null sessionId) mode
    ctx.normalizer.bufferDelta(null, 'msg-99', 'legacy delta')

    // stream_end triggers flush_deltas
    ctx.cliSession.emit('stream_end', { messageId: 'msg-99' })

    const calls = ctx.broadcast.mock.calls.map(c => c.arguments[0])
    const deltaMsg = calls.find(m => m.type === 'stream_delta')
    assert.ok(deltaMsg, 'expected stream_delta broadcast in CLI mode')
    assert.equal(deltaMsg.delta, 'legacy delta')
    assert.equal(deltaMsg.messageId, 'msg-99')
  })
})

describe('custom event type forwarding (registerEventType)', () => {
  it('forwards a provider-registered event type through the normalizer to broadcastToSession', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)

    // Register a custom event type on the normalizer
    ctx.normalizer.registerEventType('provider_health', (data) => ({
      messages: [{ msg: { type: 'provider_health', status: data.status } }],
    }))

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-1',
      event: 'provider_health',
      data: { status: 'ok' },
    })

    const call = ctx.broadcastToSession.mock.calls.find(c =>
      c.arguments[1]?.type === 'provider_health'
    )
    assert.ok(call, 'expected provider_health to be broadcast to session')
    assert.equal(call.arguments[0], 'sess-1')
    assert.equal(call.arguments[1].status, 'ok')

    // Clean up
    delete ctx.normalizer._onFlush
    ctx.normalizer.destroy()
  })

  it('unknown custom events with no registered handler are silently dropped', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-1',
      event: 'totally_unknown_event',
      data: { foo: 'bar' },
    })

    // Should not throw, and no broadcast should happen for this unknown event
    // (session_activity for certain events may fire, but not broadcastToSession
    //  with type 'totally_unknown_event')
    const call = ctx.broadcastToSession.mock.calls.find(c =>
      c.arguments[1]?.type === 'totally_unknown_event'
    )
    assert.equal(call, undefined)
  })
})

describe('executeRegistrations (via setupCliForwarding)', () => {
  it('registers permission requestId in permissionSessionMap', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const permissionSessionMap = new Map()
    const questionSessionMap = new Map()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap,
      questionSessionMap,
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    sm.emit('session_event', {
      sessionId: 'sess-42',
      event: 'permission_request',
      data: {
        requestId: 'req-abc',
        tool: 'bash',
        description: 'run',
        input: {},
        remainingMs: 30000,
      },
    })

    assert.equal(permissionSessionMap.has('req-abc'), true)
    assert.equal(permissionSessionMap.get('req-abc'), 'sess-42')
  })

  it('registers question toolUseId in questionSessionMap', () => {
    const sm = new EventEmitter()
    sm.getSession = mock.fn(() => null)
    sm.listSessions = mock.fn(() => [])
    sm.getSessionContext = mock.fn(() => Promise.resolve(null))
    const normalizer = new EventNormalizer()
    const devPreview = new EventEmitter()
    devPreview.handleToolResult = mock.fn()
    devPreview.closeSession = mock.fn()
    const permissionSessionMap = new Map()
    const questionSessionMap = new Map()
    const ctx = {
      normalizer,
      sessionManager: sm,
      cliSession: null,
      devPreview,
      pushManager: null,
      permissionSessionMap,
      questionSessionMap,
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
    }
    setupForwarding(ctx)

    sm.emit('session_event', {
      sessionId: 'sess-99',
      event: 'user_question',
      data: {
        toolUseId: 'tool-xyz',
        questions: ['Are you sure?'],
      },
    })

    assert.equal(questionSessionMap.has('tool-xyz'), true)
    assert.equal(questionSessionMap.get('tool-xyz'), 'sess-99')
  })

  it('registers question in CLI mode (sessionId stored as null)', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    ctx.cliSession.emit('user_question', {
      toolUseId: 'tool-cli-1',
      questions: ['Proceed?'],
    })

    assert.equal(ctx.questionSessionMap.has('tool-cli-1'), true)
    assert.equal(ctx.questionSessionMap.get('tool-cli-1'), null)
  })

  it('does not throw when both maps are empty and no registrations needed', () => {
    const ctx = makeCliCtx()
    setupForwarding(ctx)

    assert.doesNotThrow(() => {
      ctx.cliSession.emit('message', {
        type: 'assistant',
        content: 'Hi',
        tool: null,
        options: null,
        timestamp: 0,
      })
    })

    assert.equal(ctx.permissionSessionMap.size, 0)
    assert.equal(ctx.questionSessionMap.size, 0)
  })
})

describe('[session-binding-create] diagnostic log (#2832, #2855, #2854)', () => {
  let currentListener = null
  let priorLogLevel = null
  beforeEach(() => {
    // Capture the level configured at suite start (typically from
    // process.env.LOG_LEVEL, but may have been changed by another suite)
    // so afterEach can round-trip it — never hard-code 'info'. (#2889)
    priorLogLevel = getLogLevel()
  })
  afterEach(() => {
    if (currentListener) {
      removeLogListener(currentListener)
      currentListener = null
    }
    // Restore the prior level so unrelated suites are unaffected.
    setLogLevel(priorLogLevel)
  })

  it('emits [session-binding-create] when SDK permission_request is registered with the event sessionId', () => {
    // #2854: gated at debug level — enable for this assertion.
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx()
    setupForwarding(ctx)

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-create-1',
      event: 'permission_request',
      data: {
        requestId: 'req-create-1',
        tool: 'Write',
        description: '/tmp/foo',
        input: {},
        remainingMs: 300_000,
      },
    })

    const createLog = entries.find((e) =>
      e.level === 'debug' && e.message.includes('[session-binding-create]'),
    )
    assert.ok(createLog, 'expected a [session-binding-create] debug log entry')
    // Correlation key (requestId) and origin session must both be present for
    // grep-based triage of #2832 SESSION_TOKEN_MISMATCH rejections.
    assert.match(createLog.message, /permission req-create-1 created/)
    assert.match(createLog.message, /sessionId=sess-create-1/)
    // The map must also reflect the registration so downstream
    // [session-binding-resend] uses the same origin session id.
    assert.equal(ctx.permissionSessionMap.get('req-create-1'), 'sess-create-1')
  })

  it('emits [session-binding-create] with registration-provided value when the normalizer overrides sessionId', () => {
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx()
    setupForwarding(ctx)

    // Register a custom event type whose registration carries an explicit
    // sessionId value — the create log must honour that override, because
    // the permission actually belongs to that nested session.
    ctx.normalizer.registerEventType('nested_perm', (data) => ({
      messages: [{ msg: { type: 'permission_request', requestId: data.requestId } }],
      registrations: [{ map: 'permission', key: data.requestId, value: data.originSessionId }],
    }))

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-outer',
      event: 'nested_perm',
      data: { requestId: 'req-nested-1', originSessionId: 'sess-inner' },
    })

    const createLog = entries.find((e) =>
      e.level === 'debug' && e.message.includes('[session-binding-create]'),
    )
    assert.ok(createLog, 'expected a [session-binding-create] debug log entry for nested registration')
    assert.match(createLog.message, /sessionId=sess-inner/)
    assert.equal(ctx.permissionSessionMap.get('req-nested-1'), 'sess-inner')

    ctx.normalizer.destroy()
  })

  it('does not emit [session-binding-create] for question registrations', () => {
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx()
    setupForwarding(ctx)

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-q-1',
      event: 'user_question',
      data: {
        toolUseId: 'tool-q-1',
        questions: ['Go ahead?'],
      },
    })

    const createLog = entries.find((e) =>
      e.level === 'debug' && e.message.includes('[session-binding-create]'),
    )
    assert.equal(createLog, undefined,
      'question registrations must not emit the permission-scoped diagnostic log')
    // Sanity: the question registration itself still happened
    assert.equal(ctx.questionSessionMap.get('tool-q-1'), 'sess-q-1')
  })

  it('does NOT emit [session-binding-create] at default (info) log level (#2854)', () => {
    // Default log level is 'info' — debug-gated diagnostic log must be silent.
    // This is the whole point of #2854: high-volume permission traffic in
    // auto/accept-all sessions must not spam prod logs.
    setLogLevel('info')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx()
    setupForwarding(ctx)

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-silent',
      event: 'permission_request',
      data: {
        requestId: 'req-silent',
        tool: 'Bash',
        description: 'ls',
        input: {},
        remainingMs: 300_000,
      },
    })

    const createLog = entries.find((e) => e.message.includes('[session-binding-create]'))
    assert.equal(createLog, undefined,
      '[session-binding-create] must be silent at info level to avoid spamming prod logs')
    // Sanity: the registration itself still happened — only the log is gated.
    assert.equal(ctx.permissionSessionMap.get('req-silent'), 'sess-silent')
  })
})

// #5313 (WP-1.3): the forwarding listeners run synchronously inside the
// SessionManager / CliSession EventEmitter's emit(). An uncaught throw there
// unwinds emit() and can crash the whole daemon — taking down every session —
// over one bad event. Both listeners now wrap their body in try/catch + log.
describe('forwarding listener throw containment (#5313)', () => {
  let currentListener = null
  let priorLogLevel = null
  afterEach(() => {
    if (currentListener) {
      removeLogListener(currentListener)
      currentListener = null
    }
    if (priorLogLevel != null) {
      setLogLevel(priorLogLevel)
      priorLogLevel = null
    }
  })

  it('multi-session session_event listener swallows a throwing broadcast (does not unwind emit)', () => {
    const ctx = makeCtx({
      // stream_start broadcasts session_activity synchronously at the top of
      // the listener — make that broadcast throw.
      broadcast: mock.fn(() => { throw new Error('boom: broadcast failed') }),
    })
    setupForwarding(ctx)

    // emit() must NOT throw — the listener contains the fault.
    assert.doesNotThrow(() => {
      ctx.sessionManager.emit('session_event', {
        sessionId: 'sess-throw-1',
        event: 'stream_start',
        data: { messageId: 'm1' },
      })
    }, 'a throwing broadcast must not unwind the SessionManager emit()')
  })

  it('multi-session session_event listener logs the contained error with the session id', () => {
    priorLogLevel = getLogLevel()
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx({
      broadcast: mock.fn(() => { throw new Error('boom') }),
    })
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-throw-2',
      event: 'stream_start',
      data: { messageId: 'm1' },
    })

    const errLog = entries.find((e) =>
      e.level === 'error' && e.message.includes('sess-throw-2') && e.message.includes('session_event forwarding threw'))
    assert.ok(errLog, 'expected an error log naming the session and the containment site')
  })

  it('a sibling one-liner forwarder (session_updated) is contained via safeForward (#5313 review)', () => {
    // The small sibling listeners (session_updated/restore_failed/dev_preview*/
    // session_destroyed + the legacy-cli siblings) share the same crash shape as
    // the two big listeners and are wrapped via the safeForward() helper.
    priorLogLevel = getLogLevel()
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCtx({ broadcast: mock.fn(() => { throw new Error('boom: session_updated broadcast') }) })
    setupForwarding(ctx)

    assert.doesNotThrow(() => {
      ctx.sessionManager.emit('session_updated', { sessionId: 's-upd', name: 'Renamed' })
    }, 'a throwing session_updated broadcast must not unwind the SessionManager emit()')

    const errLog = entries.find((e) =>
      e.level === 'error' && e.message.includes('session_updated') && e.message.includes('forwarding listener'))
    assert.ok(errLog, 'safeForward logs the contained sibling-listener error with its label')
  })

  it('multi-session forwarding stays functional after a throwing event — a later good event still routes', () => {
    let shouldThrow = true
    const ctx = makeCtx({
      broadcast: mock.fn(() => { if (shouldThrow) throw new Error('boom') }),
    })
    setupForwarding(ctx)

    // First event throws inside the listener (contained).
    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-throw-3',
      event: 'stream_start',
      data: { messageId: 'm1' },
    })
    // A subsequent good event must still route normally.
    shouldThrow = false
    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-throw-3',
      event: 'result',
      data: { cost: 0.01 },
    })
    const activity = ctx.broadcast.mock.calls
      .map((c) => c.arguments[0])
      .find((m) => m.type === 'session_activity' && m.isBusy === false)
    assert.ok(activity, 'forwarding still delivers after a prior contained throw')
  })

  it('legacy-cli forwarding listener swallows a throwing broadcast (does not unwind emit)', () => {
    const ctx = makeCliCtx({
      broadcast: mock.fn(() => { throw new Error('boom: broadcast failed') }),
    })
    setupForwarding(ctx)

    assert.doesNotThrow(() => {
      ctx.cliSession.emit('message', {
        type: 'assistant',
        content: 'Hello',
        tool: null,
        options: null,
        timestamp: 1000,
      })
    }, 'a throwing broadcast must not unwind the CliSession emit()')
  })

  it('legacy-cli forwarding listener logs the contained error with the event name', () => {
    priorLogLevel = getLogLevel()
    setLogLevel('debug')
    const entries = []
    currentListener = (e) => entries.push(e)
    addLogListener(currentListener)

    const ctx = makeCliCtx({
      broadcast: mock.fn(() => { throw new Error('boom') }),
    })
    setupForwarding(ctx)
    ctx.cliSession.emit('message', {
      type: 'assistant',
      content: 'Hi',
      tool: null,
      options: null,
      timestamp: 1,
    })

    const errLog = entries.find((e) =>
      e.level === 'error' && e.message.includes('legacy-cli forwarding threw') && e.message.includes('event=message'))
    assert.ok(errLog, 'expected an error log naming the event and the containment site')
  })
})

describe('terminal_output forwarding (#5835)', () => {
  it('broadcasts terminal_output ONLY to clients opted into the session terminal', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)

    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-1',
      event: 'terminal_output',
      data: { data: '\x1b[31mhi\x1b[0m' },
    })

    assert.equal(ctx.broadcastToSession.mock.callCount(), 1)
    const [sid, msg, filter] = ctx.broadcastToSession.mock.calls[0].arguments
    assert.equal(sid, 'sess-1')
    assert.equal(msg.type, 'terminal_output')
    assert.equal(msg.sessionId, 'sess-1')
    assert.equal(msg.data, '\x1b[31mhi\x1b[0m')
    // The filter admits only a client that is BOTH a viewer of the session AND
    // opted into its terminal — opt-in alone must not bypass session scoping.
    assert.equal(typeof filter, 'function')
    assert.equal(filter({ terminalSessionIds: new Set(['sess-1']), subscribedSessionIds: new Set(['sess-1']) }), true)
    assert.equal(filter({ terminalSessionIds: new Set(['sess-1']), activeSessionId: 'sess-1' }), true) // active counts as viewing
    assert.equal(filter({ terminalSessionIds: new Set(['sess-1']) }), false) // opted in but NOT subscribed → excluded
    assert.equal(filter({ terminalSessionIds: new Set(['other']), subscribedSessionIds: new Set(['sess-1']) }), false) // opted into a different session
    assert.equal(filter({ subscribedSessionIds: new Set(['sess-1']) }), false) // chat-only subscriber, not opted in
    assert.equal(filter({}), false)
  })

  it('coerces a non-string/absent data payload to an empty string', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', { sessionId: 'sess-1', event: 'terminal_output', data: {} })
    const [, msg] = ctx.broadcastToSession.mock.calls[0].arguments
    assert.equal(msg.data, '')
  })

  it('does not record terminal_output to history or touch activity', () => {
    const ctx = makeCtx()
    // session_event for terminal_output must not go through the normalizer path
    // (no history write). It returns early — only broadcastToSession fires.
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', { sessionId: 'sess-1', event: 'terminal_output', data: { data: 'x' } })
    assert.equal(ctx.broadcast.mock.callCount(), 0) // not a global broadcast (no session_activity)
  })
})

describe('user_input forwarding for a daemon-authored turn (#8301)', () => {
  it('relays a user_input session_event to the session with no clientId', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', {
      sessionId: 'sess-1',
      event: 'user_input',
      data: { text: 'CI finished on PR #9', messageId: 'chroxy-ci-wake-abc-1', timestamp: 1234, source: 'daemon' },
    })
    assert.equal(ctx.broadcastToSession.mock.callCount(), 1)
    const [sid, msg, filter] = ctx.broadcastToSession.mock.calls[0].arguments
    assert.equal(sid, 'sess-1')
    assert.deepEqual(msg, {
      type: 'user_input',
      sessionId: 'sess-1',
      text: 'CI finished on PR #9',
      messageId: 'chroxy-ci-wake-abc-1',
      timestamp: 1234,
      source: 'daemon',
    })
    assert.equal('clientId' in msg, false, 'no sender, so every viewer renders it')
    assert.equal(filter, undefined, 'default session scoping, no custom recipient filter')
  })

  it('omits source for anything but "daemon" (additive, never a guess)', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', { sessionId: 'sess-1', event: 'user_input', data: { text: 'x', source: 'user' } })
    const [, msg] = ctx.broadcastToSession.mock.calls[0].arguments
    assert.equal('source' in msg, false)
  })

  it('coerces a malformed payload rather than throwing', () => {
    const ctx = makeCtx()
    setupForwarding(ctx)
    ctx.sessionManager.emit('session_event', { sessionId: 'sess-1', event: 'user_input', data: {} })
    const [, msg] = ctx.broadcastToSession.mock.calls[0].arguments
    assert.equal(msg.text, '')
    assert.equal(typeof msg.timestamp, 'number')
  })
})
