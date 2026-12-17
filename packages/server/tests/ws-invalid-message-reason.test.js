import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { WsServer as _WsServer } from '../src/ws-server.js'
import { setLogListener } from '../src/logger.js'
import { createMockSession, waitFor } from './test-helpers.js'
import WebSocket from 'ws'

// Wrapper that defaults noEncrypt: true
class WsServer extends _WsServer {
  constructor(opts = {}) {
    super({ noEncrypt: true, ...opts })
  }
  start(...args) {
    super.start(...args)
    setLogListener(null)
  }
}

async function startServerAndGetPort(server) {
  server.start('127.0.0.1')
  const httpServer = server.httpServer
  await new Promise((resolve, reject) => {
    function onListening() {
      httpServer.removeListener('error', onError)
      resolve()
    }
    function onError(err) {
      httpServer.removeListener('listening', onListening)
      reject(err)
    }
    httpServer.once('listening', onListening)
    httpServer.once('error', onError)
  })
  return server.httpServer.address().port
}

async function createClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const messages = []

  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()))
    } catch {}
  })

  await new Promise((resolve, reject) => {
    function onOpen() {
      ws.removeListener('error', onError)
      resolve()
    }
    function onError(err) {
      ws.removeListener('open', onOpen)
      reject(err)
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
  })

  // Wait for auth_ok
  await waitFor(
    () => messages.find(m => m.type === 'auth_ok'),
    { timeoutMs: 2000, label: 'auth_ok' }
  )

  return { ws, messages }
}

function send(ws, msg) {
  ws.send(JSON.stringify(msg))
}

describe('INVALID_MESSAGE carries a reason people can read (#9785)', () => {
  let server

  afterEach(() => {
    if (server) {
      server.close()
      server = null
    }
  })

  async function rejectionFor(payload) {
    const mockSession = createMockSession()
    mockSession.isRunning = false
    const srv = new WsServer({ port: 0, apiToken: 'test-token', cliSession: mockSession, authRequired: false })
    server = srv
    const port = await startServerAndGetPort(server)
    const { ws, messages } = await createClient(port)
    send(ws, payload)
    const frame = await waitFor(
      () => messages.find(m => m.type === 'error' && m.code === 'INVALID_MESSAGE'),
      { timeoutMs: 2000, label: 'INVALID_MESSAGE' }
    )
    ws.close()
    srv.close()
    if (server === srv) server = null
    return frame
  }

  it('names the field of a too-long session name, and keeps details for older clients', async (t) => {
    const frame = await rejectionFor({ type: 'rename_session', sessionId: 's1', name: 'n'.repeat(201) })
    t.diagnostic(`too long: ${frame.message}`)
    assert.equal(typeof frame.message, 'string')
    assert.ok(frame.message.startsWith('name: '), frame.message)
    assert.ok(frame.message.includes('<=200'), frame.message)
    assert.ok(frame.message.length <= 300)
    assert.equal(typeof frame.details, 'string')
    assert.ok(frame.details.includes('<=200'))
    assert.equal(typeof frame.correlationId, 'string')
  })

  it('does not echo a long value sent in a wrong-typed field', async (t) => {
    const secret = ['value', 'sent', 'by', 'client'].join('-').repeat(40)
    const frame = await rejectionFor({ type: 'rename_session', sessionId: ['x'], name: 12345, extra: secret })
    t.diagnostic(`wrong type: ${frame.message}`)
    assert.ok(frame.message.includes('name'), frame.message)
    assert.ok(!frame.message.includes(secret.slice(0, 20)), 'the value must not appear')
    assert.ok(!frame.message.includes('12345'))
    assert.ok(frame.message.length <= 300)
  })

  it('does not echo an unknown message type, and names the field that is missing', async (t) => {
    const junk = ['not', 'a', 'type'].join('_').repeat(30)
    const frame = await rejectionFor({ type: junk })
    t.diagnostic(`unknown type: ${frame.message}`)
    assert.ok(!frame.message.includes(junk.slice(0, 20)), frame.message)
    assert.equal(frame.message, 'type: unknown message type')
    const missing = await rejectionFor({ type: 'rename_session', sessionId: 's1' })
    t.diagnostic(`missing: ${missing.message}`)
    assert.ok(missing.message.startsWith('name: '), missing.message)
  })
})
