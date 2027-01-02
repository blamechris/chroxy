import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { handleSessionMessage, handleCliMessage } from '../src/ws-message-handlers.js'
import { createSpy, createMockSession, createMockSessionManager, nsCtx } from './test-helpers.js'

/**
 * Tests for cross-device input conflict resolution (#1119).
 * 1. Echo: broadcast user_input to other clients
 * 2. Conflict: reject input when session is busy from a different client
 */

function createMockCtx(sessionManager, opts = {}) {
  const broadcastSpy = createSpy()
  const sendSpy = createSpy()
  const updatePrimarySpy = createSpy()
  // #5563: the input_conflict gate reads `ctx.transport.getPrimary(sid)` now
  // (not a `primaryClients` Map field). Back getPrimary/isPrimary by the
  // optional `primaryClients` seed Map so existing conflict tests keep working.
  const { primaryClients, ...rest } = opts
  const primaryMap = primaryClients instanceof Map ? primaryClients : new Map()
  return nsCtx({
    sessionManager,
    broadcast: broadcastSpy,
    // The input echo is session-scoped (#10392); record it on the same spy.
    broadcastToSession: (_sid, msg, filter) => broadcastSpy(msg, filter),
    send: sendSpy,
    updatePrimary: updatePrimarySpy,
    getPrimary: (sid) => primaryMap.get(sid),
    isPrimary: (sid, cid) => primaryMap.get(sid) === cid,
    claimPrimary: createSpy((sid, cid, o = {}) => {
      const current = primaryMap.get(sid)
      if (current === cid) return { changed: false, primaryClientId: current }
      if (current && !o.force) return { changed: false, rejected: true, primaryClientId: current }
      primaryMap.set(sid, cid)
      return { changed: true, primaryClientId: cid }
    }),
    clearPrimary: createSpy((sid) => { primaryMap.delete(sid) }),
    checkpointManager: { createCheckpoint: async () => {} },
    ...rest,
    _spies: { broadcast: broadcastSpy, send: sendSpy, updatePrimary: updatePrimarySpy },
  })
}

describe('cross-device input echo (#1119)', () => {
  describe('handleSessionMessage', () => {
    let ctx, sessionManager, client, ws

    beforeEach(() => {
      const { manager } = createMockSessionManager([
        { id: 'sess-1', name: 'Test', cwd: '/tmp' },
      ])
      sessionManager = manager
      ctx = createMockCtx(sessionManager)
      client = { id: 'client-A', activeSessionId: 'sess-1' }
      ws = {}
    })

    it('records the user input before a response while its seed consumption write is held', { timeout: 5000 }, async () => {
      const gate = Promise.withResolvers()
      const entered = Promise.withResolvers()
      sessionManager.claimContinuationSeed = () => ({ token: 'held', item: null })
      sessionManager.settleContinuationSeed = () => { entered.resolve(); return gate.promise }
      const session = sessionManager.getSession('sess-1').session
      session.sendMessage = (_prompt, _attachments, options) => {
        options.onInputAdmission({ status: 'accepted', delivery: 'dispatch_started' })
      }
      const handling = handleSessionMessage(ws, client, {
        type: 'input', data: 'hello', sessionId: 'sess-1', clientMessageId: 'history-order',
      }, ctx)
      try {
        await entered.promise
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(ctx._spies.broadcast.callCount, 1, 'the user echo must precede a streamed answer, without waiting for consumption')
        assert.equal(ctx._spies.broadcast.lastCall[0].type, 'user_input')
      } finally { gate.resolve() }
      await handling
    })

    it('broadcasts user_input to other clients after sending message', async () => {
      const msg = { type: 'input', data: 'hello world', sessionId: 'sess-1' }
      await handleSessionMessage(ws, client, msg, ctx)

      assert.equal(ctx._spies.broadcast.callCount, 1)
      const [broadcastMsg, filterFn] = ctx._spies.broadcast.lastCall
      assert.equal(broadcastMsg.type, 'user_input')
      assert.equal(broadcastMsg.sessionId, 'sess-1')
      assert.equal(broadcastMsg.clientId, 'client-A')
      assert.equal(broadcastMsg.text, 'hello world')
      assert.ok(broadcastMsg.timestamp > 0)

      // Filter should exclude the sending client
      assert.equal(filterFn({ id: 'client-A' }), false)
      assert.equal(filterFn({ id: 'client-B', activeSessionId: 'sess-1' }), true)
      assert.equal(filterFn({ id: 'client-B', activeSessionId: 'sess-2' }), false)
    })

    it('does not broadcast for empty messages', async () => {
      const msg = { type: 'input', data: '   ', sessionId: 'sess-1' }
      await handleSessionMessage(ws, client, msg, ctx)

      assert.equal(ctx._spies.broadcast.callCount, 0)
    })

    it('trims message text in broadcast', async () => {
      const msg = { type: 'input', data: '  padded  ', sessionId: 'sess-1' }
      await handleSessionMessage(ws, client, msg, ctx)

      const [broadcastMsg] = ctx._spies.broadcast.lastCall
      assert.equal(broadcastMsg.text, 'padded')
    })
  })

  describe('input conflict rejection', () => {
    let ctx, sessionManager, ws

    beforeEach(() => {
      const { manager } = createMockSessionManager([
        { id: 'sess-1', name: 'Test', cwd: '/tmp', isRunning: true },
      ])
      sessionManager = manager
      const primaryClients = new Map([['sess-1', 'client-A']])
      ctx = createMockCtx(sessionManager, { primaryClients })
    })

    it('rejects input from different client when session is busy', async () => {
      ws = {}
      const clientB = { id: 'client-B', activeSessionId: 'sess-1' }
      const msg = { type: 'input', data: 'conflicting input', sessionId: 'sess-1' }
      await handleSessionMessage(ws, clientB, msg, ctx)

      // Should send error to client B, not forward the message
      const errorMsg = ctx._spies.send.calls.find(c => c[1]?.type === 'session_error')
      assert.ok(errorMsg, 'should send session_error')
      assert.equal(errorMsg[1].category, 'input_conflict')

      // Should NOT broadcast user_input
      assert.equal(ctx._spies.broadcast.callCount, 0)
    })

    it('#5281: echoes the session id and rejected clientMessageId so the dashboard can clean up', async () => {
      ws = {}
      const clientB = { id: 'client-B', activeSessionId: 'sess-1' }
      const msg = { type: 'input', data: 'conflicting input', sessionId: 'sess-1', clientMessageId: 'user-123' }
      await handleSessionMessage(ws, clientB, msg, ctx)

      const errorMsg = ctx._spies.send.calls.find(c => c[1]?.type === 'session_error')
      assert.ok(errorMsg)
      assert.equal(errorMsg[1].category, 'input_conflict')
      assert.equal(errorMsg[1].sessionId, 'sess-1')
      assert.equal(errorMsg[1].clientMessageId, 'user-123')
    })

    it('#5281: does not echo a malformed clientMessageId', async () => {
      ws = {}
      const clientB = { id: 'client-B', activeSessionId: 'sess-1' }
      const msg = { type: 'input', data: 'conflicting input', sessionId: 'sess-1', clientMessageId: 'bad id with spaces!' }
      await handleSessionMessage(ws, clientB, msg, ctx)

      const errorMsg = ctx._spies.send.calls.find(c => c[1]?.type === 'session_error')
      assert.ok(errorMsg)
      assert.equal(errorMsg[1].category, 'input_conflict')
      // Session id still echoed; the malformed id is dropped rather than reflected.
      assert.equal(errorMsg[1].sessionId, 'sess-1')
      assert.equal(errorMsg[1].clientMessageId, undefined)
    })

    it('allows input from the same client even when busy', async () => {
      ws = {}
      const clientA = { id: 'client-A', activeSessionId: 'sess-1' }
      const msg = { type: 'input', data: 'follow-up', sessionId: 'sess-1' }
      await handleSessionMessage(ws, clientA, msg, ctx)

      // Should NOT send error
      const errorMsg = ctx._spies.send.calls.find(c => c[1]?.type === 'session_error')
      assert.ok(!errorMsg, 'should not send session_error for same client')

      // Should broadcast user_input
      assert.equal(ctx._spies.broadcast.callCount, 1)
    })

    it('allows input when session is not busy', async () => {
      // Override isRunning to false
      const { manager } = createMockSessionManager([
        { id: 'sess-1', name: 'Test', cwd: '/tmp', isRunning: false },
      ])
      const primaryClients = new Map([['sess-1', 'client-A']])
      const idleCtx = createMockCtx(manager, { primaryClients })

      ws = {}
      const clientB = { id: 'client-B', activeSessionId: 'sess-1' }
      const msg = { type: 'input', data: 'new input', sessionId: 'sess-1' }
      await handleSessionMessage(ws, clientB, msg, idleCtx)

      // Should NOT send error
      const errorMsg = idleCtx._spies.send.calls.find(c => c[1]?.type === 'session_error')
      assert.ok(!errorMsg, 'should not send session_error when idle')
    })
  })

  describe('handleCliMessage', () => {
    let ctx, client, ws

    beforeEach(() => {
      const mockSession = createMockSession()
      mockSession.cwd = '/tmp'
      ctx = createMockCtx(null, { cliSession: mockSession })
      client = { id: 'client-X', activeSessionId: 'default' }
      ws = {}
    })

    it('broadcasts user_input to other clients after sending message', async () => {
      const msg = { type: 'input', data: 'cli hello' }
      await handleCliMessage(ws, client, msg, ctx)

      assert.equal(ctx._spies.broadcast.callCount, 1)
      const [broadcastMsg, filterFn] = ctx._spies.broadcast.lastCall
      assert.equal(broadcastMsg.type, 'user_input')
      assert.equal(broadcastMsg.sessionId, 'default')
      assert.equal(broadcastMsg.clientId, 'client-X')
      assert.equal(broadcastMsg.text, 'cli hello')

      // Filter excludes sending client
      assert.equal(filterFn({ id: 'client-X' }), false)
      assert.equal(filterFn({ id: 'client-Y', activeSessionId: 'default' }), true)
    })

    it('does not broadcast for empty messages', () => {
      const msg = { type: 'input', data: '' }
      handleCliMessage(ws, client, msg, ctx)

      assert.equal(ctx._spies.broadcast.callCount, 0)
    })
  })
})
