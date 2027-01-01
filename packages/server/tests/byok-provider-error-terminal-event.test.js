import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAnthropicCompatibleSessionClass } from '../src/anthropic-compatible-session.js'
import { createOpenAiCompatibleSessionClass } from '../src/openai-compatible-session.js'

/**
 * A BYOK turn that fails at the provider (HTTP error once the SDK's retries are
 * spent, a stream cut mid-response, an unreachable server) must end the way every
 * other provider's failed turn does: the `error`, then a terminal `result` marked
 * `interrupted` with a `failureMessage` (which clients turn into `agent_idle`), and
 * the session must accept the next input. Before, only the `error` was emitted, so a
 * consumer that waits for a turn end (the agent-control API) never saw one.
 */

const OVERLOADED = { type: 'error', error: { type: 'overloaded_error', message: 'x' } }

function startServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      requests.push({ url: req.url, body })
      handler(req, res, requests.length)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      requests,
      url: `http://127.0.0.1:${server.address().port}`,
    }))
  })
}

const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
const startMessage = (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  sse(res, 'message_start', { type: 'message_start', message: {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  } })
}
const okMessage = (res) => {
  startMessage(res)
  sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

const open = []
afterEach(async () => {
  for (const s of open.splice(0)) await s.destroy().catch(() => {})
})

async function turn(url, prompt = 'go') {
  const Cls = createAnthropicCompatibleSessionClass({ id: 'local-test', baseUrl: url, defaultModel: 'm' })
  const session = new Cls({ cwd: '/tmp' })
  session.setPermissionMode('auto')
  open.push(session)
  const events = []
  for (const name of ['stream_end', 'error', 'result']) session.on(name, (data) => events.push({ name, data }))
  await session.start()
  await session.sendMessage(prompt)
  return { session, events }
}

function assertFailedTurnEnded(events, code) {
  const names = events.map((e) => e.name)
  assert.deepEqual(names.filter((n) => n !== 'stream_end'), ['error', 'result'], `events: ${names}`)
  const error = events.find((e) => e.name === 'error').data
  const result = events.find((e) => e.name === 'result').data
  if (code instanceof RegExp) assert.match(error.code, code)
  else assert.equal(error.code, code)
  assert.equal(result.interrupted, true)
  assert.equal(result.failureMessage, error.message)
  // Spend is carried once, on the error; the terminal result must not bill it again.
  assert.equal(result.cost, null)
  assert.equal(result.usage, null)
}

describe('BYOK provider error ends the turn (terminal result)', () => {
  it('HTTP 500 after retries: error then terminal result, session idle and usable', async () => {
    let healthy = false
    const { server, requests, url } = await startServer((_req, res) => {
      if (healthy) return okMessage(res)
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify(OVERLOADED))
    })
    try {
      const { session, events } = await turn(url)
      assert.ok(requests.length >= 1)
      assertFailedTurnEnded(events, 'HTTP_500')
      assert.equal(session.isRunning, false)

      // The session takes another input once the server recovers.
      healthy = true
      events.length = 0
      await session.sendMessage('again')
      const second = events.filter((e) => e.name === 'result')
      assert.equal(second.length, 1)
      assert.notEqual(second[0].data.interrupted, true)
      assert.equal(events.filter((e) => e.name === 'error').length, 0)
    } finally { server.close() }
  })

  it('stream cut mid-response: error then terminal result, second input accepted', async () => {
    let healthy = false
    const { server, url } = await startServer((_req, res) => {
      if (healthy) return okMessage(res)
      startMessage(res)
      sse(res, 'error', { type: 'error', error: { type: 'overloaded_error', message: 'cut' } })
      res.end()
    })
    try {
      const { session, events } = await turn(url)
      assertFailedTurnEnded(events, /./)
      assert.equal(session.isRunning, false)
      healthy = true
      events.length = 0
      await session.sendMessage('again')
      assert.equal(events.filter((e) => e.name === 'result' && e.data.interrupted !== true).length, 1)
    } finally { server.close() }
  })

  it('unreachable server: error then terminal result, session idle', async () => {
    const { server, url } = await startServer(() => {})
    await new Promise((r) => server.close(r)) // nothing listens on this port now
    const { session, events } = await turn(url)
    assertFailedTurnEnded(events, 'STREAM_ERROR')
    assert.equal(session.isRunning, false)
  })

  it('OpenAI-compatible path: HTTP 500 ends the turn the same way', async () => {
    const { server, url } = await startServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'x', type: 'server_error' } }))
    })
    try {
      const Cls = createOpenAiCompatibleSessionClass({ id: 'local-oa', baseUrl: url, defaultModel: 'm' })
      const session = new Cls({ cwd: '/tmp' })
      session.setPermissionMode('auto')
      open.push(session)
      const events = []
      for (const name of ['stream_end', 'error', 'result']) session.on(name, (data) => events.push({ name, data }))
      await session.start()
      await session.sendMessage('go')
      assertFailedTurnEnded(events, /./)
      assert.equal(session.isRunning, false)
    } finally { server.close() }
  })
})
