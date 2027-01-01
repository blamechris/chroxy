import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { WsBroadcaster } from '../src/ws-broadcaster.js'
import { SdkSession } from '../src/sdk-session.js'
import { createMockSession, makeSessionIndexCtx, nsCtx } from './test-helpers.js'

// #10392: the user_input echo reaches the target session's viewers only. Frames
// go through a real WsBroadcaster and client index, so the recipients are the
// ones production picks.

function setup(session, { provider = 'claude-sdk', evaluateDraft } = {}) {
  const { clientManager, transport } = makeSessionIndexCtx()
  const received = new Map()
  const broadcaster = new WsBroadcaster({
    clients: clientManager.clients,
    clientManager,
    sendFn: (ws, msg) => received.get(ws).push(msg),
  })
  const connect = (id, { active, subscribed = [] }) => {
    const ws = { readyState: 1, bufferedAmount: 0 }
    const client = { id, authenticated: true, activeSessionId: null, subscribedSessionIds: new Set(), _ws: ws }
    clientManager.clients.set(ws, client)
    received.set(ws, [])
    clientManager.setActiveSession(client, active)
    for (const sid of subscribed) clientManager.subscribe(client, sid)
    return { client, ws, echoes: () => received.get(ws).filter((m) => m.type === 'user_input') }
  }
  const entry = { session, provider, name: 'S', cwd: '/tmp' }
  const ctx = nsCtx({
    ...transport,
    send: () => {},
    broadcast: (msg, filter) => broadcaster._broadcast(msg, filter),
    broadcastToSession: (sid, msg, filter) => broadcaster._broadcastToSession(sid, msg, filter),
    sessionManager: {
      getSession: (id) => (id === 'a' ? entry : { session: createMockSession(), cwd: '/tmp', name: 'B' }),
      isBudgetPaused: () => false,
      recordUserInput: () => {},
      recordSessionNotice: () => {},
      touchActivity: () => {},
      getHistoryCount: () => 0,
    },
    ...(evaluateDraft ? { evaluateDraft } : {}),
  })
  const sender = connect('sender', { active: 'a' })
  const peers = {
    sameSession: connect('same', { active: 'a' }),
    subscribed: connect('subscribed', { active: 'b', subscribed: ['a'] }),
    elsewhere: connect('elsewhere', { active: 'b', subscribed: ['b'] }),
  }
  const send = (data) => inputHandlers.input(sender.ws, sender.client, { type: 'input', data, sessionId: 'a' }, ctx)
  return { send, sender, ...peers }
}

const sites = [
  ['a forwarded input', 'please tidy the README', () => setup(createMockSession())],
  ['an input held by the evaluator', 'please make the thing better somehow', () => {
    const session = createMockSession()
    session.promptEvaluator = true
    return setup(session, { evaluateDraft: async () => ({ verdict: 'clarify', clarification: 'Which thing?' }) })
  }],
  ['a typed /model command', '/model claude-opus-5-6', () => {
    const session = createMockSession()
    session.constructor = SdkSession
    session.setModel = () => true
    return setup(session)
  }],
]

describe('user_input echo is scoped to the session (#10392)', () => {
  for (const [label, data, make] of sites) {
    it(`${label}: one copy per viewer, none for the sender or a client on another session`, async () => {
      const t = make()
      await t.send(data)
      assert.equal(t.sameSession.echoes().length, 1)
      assert.equal(t.subscribed.echoes().length, 1)
      assert.equal(t.elsewhere.echoes().length, 0)
      assert.equal(t.sender.echoes().length, 0)
      assert.equal(t.sameSession.echoes()[0].sessionId, 'a')
      assert.equal(t.sameSession.echoes()[0].text, data)
    })
  }
})
