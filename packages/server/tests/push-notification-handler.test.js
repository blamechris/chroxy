// #5368 slice (a): unit tests for PushNotificationHandler — the session_event
// → push path extracted from startCliServer. These re-assert the four races
// that were impossible to test while the logic was inline in the god function
// (#3866 dedupe, #3870 synchronous latch, #3871 wsServer-undefined guard,
// #3872 tool_start dedupe reset), plus the per-event push fan-out.

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PushNotificationHandler } from '../src/server-cli/push-notification-handler.js'

function makeFakes({ hasTokens = true, hasConfiguredSinks, sendResult = true, wsServer = undefined } = {}) {
  const sends = []
  // #5413 Phase 2: the handler gates on the sink-agnostic
  // hasConfiguredSinks(); `hasConfiguredSinks` defaults to mirroring
  // `hasTokens` so the pre-existing Expo-only cases keep their meaning.
  const sinksConfigured = hasConfiguredSinks ?? hasTokens
  const pushManager = {
    hasTokens,
    hasConfiguredSinks: () => sinksConfigured,
    send(category, title, body, data) {
      sends.push({ category, title, body, data })
      return Promise.resolve(sendResult)
    },
  }
  const sessionManager = new EventEmitter()
  sessionManager.getSession = (id) => ({ name: `name-${id}` })
  const logs = { debug: [], warn: [], error: [], info: [] }
  const logger = {
    debug: (m) => logs.debug.push(m),
    warn: (m) => logs.warn.push(m),
    error: (m) => logs.error.push(m),
    info: (m) => logs.info.push(m),
  }
  let currentWs = wsServer
  const handler = new PushNotificationHandler({
    sessionManager,
    pushManager,
    getWsServer: () => currentWs,
    logger,
  })
  handler.start()
  return { handler, sessionManager, pushManager, sends, logs, setWsServer: (w) => { currentWs = w } }
}

function fakeWsServer({ authenticatedClientCount = 0, activeViewers = false } = {}) {
  return {
    authenticatedClientCount,
    hasActiveViewersForSession: () => activeViewers,
  }
}

const tick = () => new Promise((r) => setImmediate(r))

describe('PushNotificationHandler — idle push (#3866 dedupe)', () => {
  it('fires one idle push on result when no clients are connected', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { duration: 1200 } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'activity_update')
    assert.equal(sends[0].data.state, 'idle')
    assert.equal(sends[0].data.elapsed, 1200)
  })

  it('a duplicate result does NOT fire a second idle push (per-session dedupe)', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 1, 'second result suppressed by the dedupe Set')
  })
})

describe('PushNotificationHandler — a turn stopped before any reply is not announced as idle (#9241)', () => {
  it('sends no "Session idle" push (Expo and Discord share this one send) and logs why', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends, logs } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { cost: null, duration: null, turnOutcome: 'stopped_before_output' } })
    assert.equal(sends.length, 0)
    assert.ok(logs.debug.some((m) => m.includes('stopped before any reply')))
  })

  it('does not latch the dedupe: the next real completion still pings', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { turnOutcome: 'stopped_before_output' } })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { turnOutcome: 'completed', duration: 5 } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].data.state, 'idle')
  })

  it('CONTROL: every other outcome still pings', () => {
    for (const turnOutcome of ['completed', 'truncated', 'refused', 'stopped', undefined]) {
      const ws = fakeWsServer({ authenticatedClientCount: 0 })
      const { sessionManager, sends } = makeFakes({ wsServer: ws })
      sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { turnOutcome } })
      assert.equal(sends.length, 1, String(turnOutcome))
    }
  })
})

describe('PushNotificationHandler — a failed turn is announced once, as an error', () => {
  it('error then a failure result sends exactly one push: the error, no "Session idle"', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends, logs } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'error', data: { message: 'HTTP 500: overloaded' } })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { interrupted: true, failureMessage: 'HTTP 500: overloaded', cost: null, usage: null } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'activity_error')
    assert.equal(sends[0].data.state, 'error')
    assert.ok(logs.debug.some((m) => m.includes('turn failed')))
  })

  it('a failure result arriving before its error (stall order) is not announced as idle either', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { interrupted: true, failureMessage: 'stalled' } })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'error', data: { message: 'stalled' } })
    assert.deepEqual(sends.map((s) => s.category), ['activity_error'])
  })

  it('does not latch the dedupe: the next real completion still pings', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { interrupted: true, failureMessage: 'x' } })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { turnOutcome: 'completed', duration: 5 } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].data.state, 'idle')
  })

  it('CONTROL: an interrupted result without a failure message still pings idle', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: { interrupted: true } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].data.state, 'idle')
  })
})

describe('PushNotificationHandler — #3870 synchronous latch', () => {
  it('two results in the SAME tick fire only one push (latched before send resolves)', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    // Both emitted synchronously — the latch must be set before send()'s promise
    // settles, so the second can't pass the !alreadyNotified gate.
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 1)
  })

  it('releases the latch on hard send failure so the next cycle gets a fresh push', async () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends, logs } = makeFakes({ wsServer: ws, sendResult: false })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    await tick() // let the send() promise resolve(false) and release the latch
    assert.ok(logs.warn.some((m) => m.includes('Idle push send failed')))
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 2, 'latch released → a fresh idle push fires next cycle')
  })
})

describe('PushNotificationHandler — #3872 dedupe reset on tool_start (Codex)', () => {
  it('tool_start (no stream_start) clears the dedupe so the next result fires', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 1)
    // A Codex tool-only turn emits tool_start with no preceding stream_start.
    sessionManager.emit('session_event', { sessionId: 's1', event: 'tool_start', data: {} })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 2, 'tool_start reset the latch (would stay stuck without #3872)')
  })

  it('stream_start also clears the dedupe', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'stream_start', data: {} })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 2)
  })
})

describe('PushNotificationHandler — #3871 wsServer-undefined guard', () => {
  it('a result before wsServer exists is suppressed (no crash), logged at debug', () => {
    const { sessionManager, sends, logs } = makeFakes({ wsServer: undefined })
    assert.doesNotThrow(() => {
      sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    })
    assert.equal(sends.length, 0)
    assert.ok(logs.debug.some((m) => m.includes('wsServer not yet initialized')))
  })

  it('routes correctly once wsServer is later assigned', () => {
    const fakes = makeFakes({ wsServer: undefined })
    fakes.setWsServer(fakeWsServer({ authenticatedClientCount: 0 }))
    fakes.sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(fakes.sends.length, 1)
  })
})

describe('PushNotificationHandler — active-viewer + token gating', () => {
  it('suppresses the idle push when a viewer is actively watching the session', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 1, activeViewers: true })
    const { sessionManager, sends, logs } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 0)
    assert.ok(logs.debug.some((m) => m.includes('active viewers present')))
  })

  it('sends nothing (and debug-logs) when no sink is configured', () => {
    const { sessionManager, sends, logs } = makeFakes({ hasTokens: false, wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 0)
    assert.ok(logs.debug.some((m) => m.includes('no configured notification sinks')))
  })
})

describe('PushNotificationHandler — sink-agnostic gate (#5413 Phase 2)', () => {
  it('a Discord-only setup (no Expo tokens, sink configured) still gets the idle push', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 0 })
    const { sessionManager, sends } = makeFakes({ hasTokens: false, hasConfiguredSinks: true, wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 1, 'hasTokens=false must not suppress when another sink is configured')
    assert.equal(sends[0].category, 'activity_update')
  })

  it('a Discord-only setup gets error and waiting pushes too', () => {
    const { sessionManager, sends } = makeFakes({ hasTokens: false, hasConfiguredSinks: true, wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'error', data: { message: 'boom' } })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'user_question', data: {} })
    assert.deepEqual(sends.map((s) => s.category), ['activity_error', 'activity_waiting'])
  })

  it('falls back to hasTokens for a legacy pushManager double without hasConfiguredSinks', () => {
    const sends = []
    const pushManager = {
      hasTokens: true,
      send(category, title, body, data) {
        sends.push({ category, title, body, data })
        return Promise.resolve(true)
      },
    }
    const sessionManager = new EventEmitter()
    sessionManager.getSession = () => ({ name: 'n' })
    const handler = new PushNotificationHandler({
      sessionManager,
      pushManager,
      getWsServer: () => fakeWsServer({ authenticatedClientCount: 0 }),
      logger: { debug: () => {}, warn: () => {}, error: () => {}, info: () => {} },
    })
    handler.start()
    sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(sends.length, 1)
  })
})

describe('PushNotificationHandler — per-event push fan-out', () => {
  it('error event sends an activity_error push', () => {
    const { sessionManager, sends } = makeFakes({ wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'error', data: { message: 'boom' } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'activity_error')
    assert.equal(sends[0].data.detail, 'boom')
  })

  // #9533: one prompt, one notification. The event normalizer's `permission`
  // push (it carries the requestId the lock-screen actions need) is the only
  // one for a permission_request; this handler used to send a second.
  it('permission_request sends no push from this handler (#9533)', () => {
    const { sessionManager, sends } = makeFakes({ wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'permission_request', data: { tool: 'Bash' } })
    assert.equal(sends.length, 0)
  })

  it('user_question sends an activity_waiting push', () => {
    const { sessionManager, sends } = makeFakes({ wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'user_question', data: {} })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'activity_waiting')
    assert.equal(sends[0].data.state, 'waiting')
  })

  // #9533: the question push names the session's agent, not "Claude".
  it('user_question names the session provider in the push body (#9533)', () => {
    const { sessionManager, sends } = makeFakes({ wsServer: fakeWsServer() })
    class FakeCodex { static get displayLabel() { return 'OpenAI Codex (app-server)' } }
    class FakeSdk { static get displayLabel() { return 'Claude Code (SDK)' } }
    sessionManager.getSession = (id) => ({ name: `name-${id}`, session: id === 'cx' ? new FakeCodex() : new FakeSdk() })
    sessionManager.emit('session_event', { sessionId: 'cx', event: 'user_question', data: {} })
    sessionManager.emit('session_event', { sessionId: 'sd', event: 'user_question', data: {} })
    assert.deepEqual(sends.map((s) => s.body), ['OpenAI Codex has a question', 'Claude Code has a question'])
    assert.equal(sends[0].data.sessionName, 'name-cx')
  })

  it('user_question with no known provider says "The agent" (#9533)', () => {
    const { sessionManager, sends } = makeFakes({ wsServer: fakeWsServer() })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'user_question', data: {} })
    assert.equal(sends[0].body, 'The agent has a question')
  })

  it('inactivity_warning pushes regardless of active viewers (#3899)', () => {
    const ws = fakeWsServer({ authenticatedClientCount: 1, activeViewers: true })
    const { sessionManager, sends } = makeFakes({ wsServer: ws })
    sessionManager.emit('session_event', { sessionId: 's1', event: 'inactivity_warning', data: { prefab: 'p', idleMs: 999 } })
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'inactivity_warning')
    assert.equal(sends[0].data.idleMs, 999)
  })
})

describe('PushNotificationHandler — #5438 ready-body enrichment', () => {
  const wireSession = (fakes, session) => { fakes.sessionManager.getSession = () => session }
  const emitResult = (fakes) =>
    fakes.sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })

  it('keeps the plain body when the session has no peekBackgroundTaskSnapshot (absent = no info)', () => {
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, { name: 'n' })
    emitResult(fakes)
    assert.equal(fakes.sends[0].body, 'Ready for next message')
  })

  it('keeps the plain body when the snapshot is null (degraded transcript scan)', () => {
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, { name: 'n', peekBackgroundTaskSnapshot: () => null })
    emitResult(fakes)
    assert.equal(fakes.sends[0].body, 'Ready for next message')
  })

  it('keeps the plain body for an explicit empty snapshot (authoritative nothing-outstanding)', () => {
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, {
      name: 'n',
      peekBackgroundTaskSnapshot: () => ({ backgroundTasks: [], scheduledWakeup: null }),
    })
    emitResult(fakes)
    assert.equal(fakes.sends[0].body, 'Ready for next message')
  })

  it('enriches the body with the most recent outstanding task (+N more)', () => {
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, {
      name: 'n',
      peekBackgroundTaskSnapshot: () => ({
        backgroundTasks: [
          { toolUseId: 'a', kind: 'bash', description: 'older watcher', startedAt: 1_000 },
          { toolUseId: 'b', kind: 'agent', description: 'deploy monitor', startedAt: 2_000 },
        ],
        scheduledWakeup: null,
      }),
    })
    emitResult(fakes)
    assert.equal(fakes.sends.length, 1)
    assert.equal(fakes.sends[0].body, 'Ready for input — still watching: deploy monitor +1 more')
    assert.equal(fakes.sends[0].category, 'activity_update')
    assert.equal(fakes.sends[0].data.state, 'idle')
  })

  it('enriches the body with an armed wakeup (relative offset + reason)', () => {
    // The handler composes without an explicit `now`, so the body is rendered
    // against Date.now() at test runtime (#5474). Pin `at` 12 minutes out and
    // assert with a tolerant regex so a few ms of runtime drift across the
    // round-to-minute boundary can't flake the assertion.
    const at = Date.now() + 12 * 60_000
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, {
      name: 'n',
      peekBackgroundTaskSnapshot: () => ({
        backgroundTasks: [],
        scheduledWakeup: { at, reason: 'poll the release build' },
      }),
    })
    emitResult(fakes)
    assert.match(fakes.sends[0].body, /^Ready for input — resumes in 1[12]m: poll the release build$/)
  })

  it('a throwing snapshot read degrades to the plain body (push still fires)', () => {
    const fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) })
    wireSession(fakes, {
      name: 'n',
      peekBackgroundTaskSnapshot: () => { throw new Error('transcript gone') },
    })
    assert.doesNotThrow(() => emitResult(fakes))
    assert.equal(fakes.sends.length, 1)
    assert.equal(fakes.sends[0].body, 'Ready for next message')
  })
})

describe('PushNotificationHandler — session_destroyed clears dedupe', () => {
  let fakes
  beforeEach(() => { fakes = makeFakes({ wsServer: fakeWsServer({ authenticatedClientCount: 0 }) }) })

  it('a destroyed-then-reused session id gets a fresh idle push', () => {
    fakes.sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(fakes.sends.length, 1)
    fakes.sessionManager.emit('session_destroyed', { sessionId: 's1' })
    fakes.sessionManager.emit('session_event', { sessionId: 's1', event: 'result', data: {} })
    assert.equal(fakes.sends.length, 2, 'dedupe cleared on destroy')
  })
})
