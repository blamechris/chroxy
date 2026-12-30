import { describe, it, afterEach } from 'node:test'
import { recordTimerArms, waitFor } from './test-helpers.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import {
  MCPRemoteClient,
  MCPClient,
  MCP_CANCEL_REASON,
  createMcpClient,
  MCP_STATES,
  MCP_PROTOCOL_VERSION,
  MCP_RESPONSE_MAX_BYTES,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
} from '../src/byok-mcp-client.js'
import {
  registerOAuthCallback,
  resolveOAuthCallback,
  _clearOAuthCallbacksForTests,
} from '../src/byok-mcp-oauth.js'

function silentLog() {
  return { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }
}

const DEFAULT_TOOLS = [
  { name: 'echo', description: 'echo input', inputSchema: { type: 'object' } },
]

/**
 * A minimal in-process Streamable HTTP MCP server for driving MCPRemoteClient
 * without a real network. Behaviour is knob-driven so one helper covers the
 * json/SSE/401/timeout/headers matrix. Every inbound request's method +
 * headers are captured for assertions.
 */
function startMockMcpServer(opts = {}) {
  const {
    mode = 'json', // 'json' | 'sse'
    tools = DEFAULT_TOOLS,
    sessionId = null, // when set, issued on initialize and required afterwards
    status = null, // force an HTTP status (e.g. 401) on every POST
    hangMethods = [], // methods the server never answers (timeout path)
    toolCallError = false,
    expireOnToolCall = false, // #6835: 404 every tools/call (server-side session GC)
    destroyOnCancel = false, // #9782: close the socket on a notifications/cancelled POST
    cancelStatus = null, // #9782: answer a notifications/cancelled POST with this HTTP status
    openStreamOnToolCall = false, // #9782: answer tools/call with an open event stream and no event
    leadingBom = false,
  } = opts

  const captured = []

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let msg = null
      try { msg = bodyText ? JSON.parse(bodyText) : null } catch { msg = null }
      captured.push({
        method: req.method,
        rpcMethod: msg?.method,
        params: msg?.params,
        rpcId: msg?.id,
        headers: { ...req.headers },
      })
      if (destroyOnCancel && msg?.method === 'notifications/cancelled') {
        req.socket.destroy()
        return
      }
      if (cancelStatus && msg?.method === 'notifications/cancelled') {
        res.writeHead(cancelStatus).end()
        return
      }

      if (req.method === 'DELETE') {
        res.writeHead(200).end()
        return
      }
      if (req.method === 'GET') {
        // Not used by streamable-HTTP tests; decline the optional SSE stream.
        res.writeHead(405).end()
        return
      }

      // Forced auth failure — the OAuth-required path (#6822).
      if (status === 401) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      const rpc = msg?.method
      if (rpc === 'tools/call' && msg.params?.arguments?.responseBytes) {
        const message = { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '' }] } }
        const overhead = Buffer.byteLength(JSON.stringify(message)) + (mode === 'sse' ? 7 : 0)
        const textBytes = msg.params.arguments.responseBytes - overhead
        message.result.content[0].text = 'é'.repeat(Math.floor(textBytes / 2)) + 'x'.repeat(textBytes % 2)
        const response = JSON.stringify(message)
        res.writeHead(200, { 'content-type': mode === 'sse' ? 'text/event-stream' : 'application/json' })
        res.write((mode === 'sse' ? 'data: ' : '') + response)
        if (msg.params.arguments.complete) res.end(mode === 'sse' ? '\n\n' : '')
        // Leave the body/event unfinished: rejection must happen while reading.
        return
      }
      // Notifications (no id) → 202 Accepted, no body.
      if (msg && msg.id == null) {
        res.writeHead(202).end()
        return
      }
      // #9782: headers sent as an event stream, then silence: the client is mid-read.
      if (openStreamOnToolCall && rpc === 'tools/call') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': stream open\n\n')
        return
      }
      // Timeout path — accept the request but never answer.
      if (hangMethods.includes(rpc)) {
        // Intentionally leave the socket open; the client must time out.
        return
      }

      let result
      if (rpc === 'initialize') {
        result = {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-http-mcp', version: '0.1.0' },
        }
      } else if (rpc === 'tools/list') {
        result = { tools }
      } else if (rpc === 'tools/call') {
        if (expireOnToolCall) {
          // #6835: server-side session GC — the previously-issued session id is
          // no longer valid, so every post-initialize request 404s.
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'session expired' }))
          return
        }
        if (toolCallError) {
          respond(res, mode, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'forced remote RPC error' } })
          return
        }
        result = { content: [{ type: 'text', text: JSON.stringify(msg.params?.arguments ?? {}) }] }
      } else {
        respond(res, mode, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } })
        return
      }

      const extraHeaders = {}
      if (sessionId && rpc === 'initialize') extraHeaders['Mcp-Session-Id'] = sessionId
      respond(res, mode, { jsonrpc: '2.0', id: msg.id, result }, extraHeaders, leadingBom)
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        captured,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

function respond(res, mode, message, extraHeaders = {}, leadingBom = false) {
  if (mode === 'sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...extraHeaders })
    if (leadingBom) {
      res.end(`\uFEFFdata: ${JSON.stringify(message)}\n\n`)
      return
    }
    // Emit a server notification first to exercise the "ignore until our id"
    // branch, then the real response.
    res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
    res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)
    res.end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify(message))
}

describe('MCPRemoteClient — Streamable HTTP (#6821)', () => {
  let srv
  afterEach(async () => {
    if (srv) { await srv.close(); srv = null }
  })

  it('accepts a leading BOM on an HTTP SSE response (#9840)', async (t) => {
    srv = await startMockMcpServer({ mode: 'sse', leadingBom: true })
    const client = new MCPRemoteClient({ name: 'remote', url: srv.url }, { log: silentLog() })
    t.after(() => client.destroy())
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    const result = await client.callTool('echo', { msg: 'bom' })
    assert.equal(result.content[0].text, JSON.stringify({ msg: 'bom' }))
    await client.destroy()
  })

  for (const newline of ['\n', '\r\n', '\r']) {
    it(`reads fragmented SSE UTF-8 and ${JSON.stringify(newline)} framing and cancels the reader (#9840)`, async () => {
      const client = new MCPRemoteClient({ name: 'remote', url: 'http://127.0.0.1/mcp' }, { log: silentLog() })
      const wire = Buffer.from(`: progress${newline}${newline}data: {"id":7,"result":"é"}${newline}${newline}`)
      let pos = 0
      let cancelled = false
      let released = false
      // Exercise iterateStream's getReader fallback as well as byte boundaries.
      const body = { getReader: () => ({
        read: async () => pos < wire.length ? { value: wire.subarray(pos, ++pos), done: false } : { done: true },
        cancel: async () => { cancelled = true },
        releaseLock: () => { released = true },
      }) }
      const message = await client._readSseUntilId(body, 7)
      assert.deepEqual(message, { id: 7, result: 'é' })
      assert.equal(cancelled, true)
      assert.equal(released, true)
      await client.destroy()
    })
  }

  it('bounds retained SSE buffers independently of the number of short lines (#9840)', async (t) => {
    const client = new MCPRemoteClient({ name: 'remote', url: 'http://127.0.0.1/mcp' }, { log: silentLog() })
    const shortLines = ':\n'.repeat(32 * 1024)
    const responseLine = 'data: {"id":7,"result":"bounded"}\n'
    const padding = 'x'.repeat(MCP_RESPONSE_MAX_BYTES - shortLines.length - responseLine.length - 2)
    const wire = Buffer.from(`${shortLines}:${padding}\n${responseLine}\n`)
    assert.equal(wire.length, MCP_RESPONSE_MAX_BYTES + 1, 'only the final blank line is excluded')
    const chunks = []
    for (let i = 0; i < wire.length; i += 64 * 1024) chunks.push(wire.subarray(i, i + 64 * 1024))
    const body = { async *[Symbol.asyncIterator]() { yield* chunks } }
    const allocated = []
    let maxRetainedPieces = 0
    const allocUnsafe = Buffer.allocUnsafe
    const concat = Buffer.concat
    const allocSpy = t.mock.method(Buffer, 'allocUnsafe', (size) => {
      allocated.push(size)
      return allocUnsafe(size)
    })
    const concatSpy = t.mock.method(Buffer, 'concat', (pieces, ...args) => {
      maxRetainedPieces = Math.max(maxRetainedPieces, pieces.length)
      return concat(pieces, ...args)
    })
    try {
      assert.deepEqual(await client._readSseUntilId(body, 7), { id: 7, result: 'bounded' })
      assert.ok(maxRetainedPieces <= chunks.length, `retained ${maxRetainedPieces} pieces for ${chunks.length} chunks`)
      assert.ok(allocated.length <= 10, `allocated ${allocated.length} event buffers`)
      assert.ok(allocated.every((size) => size <= MCP_RESPONSE_MAX_BYTES), 'each event buffer stays within the cap')
      assert.ok(allocated.reduce((sum, size) => sum + size, 0) < 3 * MCP_RESPONSE_MAX_BYTES, 'total buffer growth stays proportional to payload bytes')
    } finally {
      allocSpy.mock.restore()
      concatSpy.mock.restore()
      await client.destroy()
    }
  })

  for (const extraByte of [0, 1]) {
    it(`counts CRLF in the SSE event byte limit (extraByte=${extraByte}) and cancels the reader (#9840)`, async () => {
      const client = new MCPRemoteClient({ name: 'remote', url: 'http://127.0.0.1/mcp' }, { log: silentLog() })
      const prefix = 'data: {"id":7,"result":"'
      const suffix = '"}\r\n'
      const length = MCP_RESPONSE_MAX_BYTES - prefix.length - suffix.length + extraByte
      const wire = Buffer.from(`${prefix}${'x'.repeat(length)}${suffix}\r\n`)
      // Split both CRLF pairs. The first LF costs one byte; the final pair is
      // the blank-line terminator and must not count against the event.
      const chunks = [wire.subarray(0, -3), wire.subarray(-3, -1), wire.subarray(-1)]
      let index = 0
      let cancelled = false
      let released = false
      const body = { getReader: () => ({
        read: async () => index < chunks.length ? { value: chunks[index++], done: false } : { done: true },
        cancel: async () => { cancelled = true },
        releaseLock: () => { released = true },
      }) }
      if (extraByte) {
        await assert.rejects(client._readSseUntilId(body, 7), /response.*limit.*10485760 bytes/i)
      } else {
        const message = await client._readSseUntilId(body, 7)
        assert.equal(message.result.length, length)
      }
      assert.equal(cancelled, true)
      assert.equal(released, true)
      await client.destroy()
    })
  }

  for (const mode of ['json', 'sse']) {
    it(`accepts a ${mode} response exactly at the byte limit (#9840)`, async (t) => {
      srv = await startMockMcpServer({ mode })
      const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url }, { log: silentLog() })
      t.after(() => client.destroy())
      await client.start()
      const result = await client.callTool('echo', { responseBytes: 10 * 1024 * 1024, complete: true })
      const size = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 3, result })) + (mode === 'sse' ? 7 : 0)
      assert.equal(size, 10 * 1024 * 1024)
      assert.ok(/^é+x?$/.test(result.content[0].text), 'UTF-8 must survive chunk boundaries')
      await client.destroy()
    })

    it(`bounds an unfinished oversized ${mode} response and keeps other calls usable (#9840)`, async (t) => {
      srv = await startMockMcpServer({ mode, sessionId: 'bounded-session' })
      const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url }, { log: silentLog() })
      t.after(() => client.destroy())
      await client.start()
      const oversized = assert.rejects(
        client.callTool('echo', { responseBytes: 10 * 1024 * 1024 + 100 }, 2000),
        /response.*limit.*10485760 bytes/i,
      )
      const other = await client.callTool('echo', { msg: 'concurrent' })
      assert.equal(other.content[0].text, JSON.stringify({ msg: 'concurrent' }))
      await oversized
      assert.equal(client.state, MCP_STATES.READY)
      const later = await client.callTool('echo', { msg: 'later' })
      assert.equal(later.content[0].text, JSON.stringify({ msg: 'later' }))
      assert.equal(client._controllers.size, 0)
      await client.destroy()
    })
  }

  it('completes initialize → tools/list and reaches READY (JSON response)', async () => {
    srv = await startMockMcpServer()
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    assert.deepEqual(client.tools.map((t) => t.name), ['echo'])
    const result = await client.callTool('echo', { msg: 'hi' })
    assert.equal(result.content[0].text, JSON.stringify({ msg: 'hi' }))
    // initialize + initialized + tools/list + tools/call all POSTed.
    const rpcMethods = srv.captured.filter((c) => c.method === 'POST').map((c) => c.rpcMethod)
    assert.deepEqual(rpcMethods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)
  })

  // #9782: a Stop (abort signal) on a tools/call in flight.
  for (const mode of ['json', 'sse']) {
    it(`abort on a held tools/call (${mode} response) settles at once, posts one notifications/cancelled, and survives that POST failing`, async () => {
      const unhandled = []
      const onUnhandled = (err) => unhandled.push(err)
      process.on('unhandledRejection', onUnhandled)
      try {
        srv = await startMockMcpServer({ mode, hangMethods: ['tools/call'], destroyOnCancel: true })
        const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
        await client.start()
        const ac = new AbortController()
        const info = { cancelSent: false }
        const settled = client.callTool('echo', { a: 1 }, 60_000, { signal: ac.signal, info })
          .then(() => 'resolved', (e) => `rejected: ${e.message}`)
        await waitFor(() => srv.captured.some((c) => c.rpcMethod === 'tools/call'), { timeoutMs: 5000, label: 'the server to receive the held tools/call' })
        const callId = srv.captured.find((c) => c.rpcMethod === 'tools/call').rpcId
        ac.abort()
        let timer
        const outcome = await Promise.race([
          settled,
          new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting 3000 ms after the abort'), 3000) }),
        ])
        clearTimeout(timer)
        assert.ok(/^rejected: .*aborted/.test(outcome), outcome)
        assert.equal(info.cancelSent, false, 'delivery of a remote cancel cannot be confirmed, so none is claimed')
        await waitFor(() => srv.captured.some((c) => c.rpcMethod === 'notifications/cancelled'), { timeoutMs: 5000, label: 'the server to receive notifications/cancelled' })
        const cancels = srv.captured.filter((c) => c.rpcMethod === 'notifications/cancelled')
        assert.equal(cancels.length, 1, 'exactly one cancellation POST')
        assert.deepEqual(cancels[0].params, { requestId: callId, reason: MCP_CANCEL_REASON })
        // The server closed the socket on that POST: nothing rejects unhandled.
        await new Promise((resolve) => setImmediate(resolve))
        await new Promise((resolve) => setImmediate(resolve))
        assert.deepEqual(unhandled, [])
        await client.destroy()
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  }

  // #9782: abort a held tools/call and report what the client and the server saw.
  async function abortHeldCall(client, srv, { rpcMethodSeen }) {
    const ac = new AbortController()
    const settled = client.callTool('echo', { a: 1 }, 60_000, { signal: ac.signal, info: {} })
      .then(() => 'resolved', (e) => `rejected: ${e.message}`)
    await waitFor(() => rpcMethodSeen(), { timeoutMs: 5000, label: 'the server to receive the held tools/call' })
    ac.abort()
    let timer
    const outcome = await Promise.race([
      settled,
      new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting 3000 ms after the abort'), 3000) }),
    ])
    clearTimeout(timer)
    return outcome
  }

  async function noUnhandled(fn) {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      await fn()
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(unhandled.map((e) => e?.message), [], 'no unhandled rejection')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }

  it('abort when the cancel POST is answered 401 (a rejection the notify helper does not swallow) still settles as aborted, with no unhandled rejection (#9782)', async () => {
    await noUnhandled(async () => {
      srv = await startMockMcpServer({ hangMethods: ['tools/call'], cancelStatus: 401 })
      const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
      await client.start()
      const outcome = await abortHeldCall(client, srv, { rpcMethodSeen: () => srv.captured.some((c) => c.rpcMethod === 'tools/call') })
      assert.ok(/^rejected: .*aborted/.test(outcome), outcome)
      await waitFor(() => srv.captured.some((c) => c.rpcMethod === 'notifications/cancelled'), { timeoutMs: 5000, label: 'the server to receive notifications/cancelled' })
      await client.destroy()
    })
  })

  it('abort while the client reads an open event stream (headers sent, no event yet) settles within the bound with one cancel POST (#9782)', async () => {
    await noUnhandled(async () => {
      srv = await startMockMcpServer({ openStreamOnToolCall: true })
      const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
      await client.start()
      const outcome = await abortHeldCall(client, srv, { rpcMethodSeen: () => srv.captured.some((c) => c.rpcMethod === 'tools/call') })
      // Today the client surfaces the platform's own abort error on this path (its stream read
      // is cut by the aborted request), not its "MCP tools/call aborted" message.
      assert.ok(/^rejected: /.test(outcome), outcome)
      assert.ok(!/still waiting/.test(outcome), outcome)
      console.log(`# open-stream abort rejection text: ${outcome}`)
      await waitFor(() => srv.captured.some((c) => c.rpcMethod === 'notifications/cancelled'), { timeoutMs: 5000, label: 'the server to receive notifications/cancelled' })
      const callId = srv.captured.find((c) => c.rpcMethod === 'tools/call').rpcId
      const cancels = srv.captured.filter((c) => c.rpcMethod === 'notifications/cancelled')
      assert.equal(cancels.length, 1, 'exactly one cancellation POST')
      assert.deepEqual(cancels[0].params, { requestId: callId, reason: MCP_CANCEL_REASON })
      await client.destroy()
    })
  })

  it('reads an SSE-upgraded response and reaches READY', async () => {
    srv = await startMockMcpServer({ mode: 'sse' })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    assert.deepEqual(client.tools.map((t) => t.name), ['echo'])
    const result = await client.callTool('echo', { a: 1 })
    assert.equal(result.content[0].text, JSON.stringify({ a: 1 }))
    await client.destroy()
  })

  it('honours the Mcp-Session-Id header on post-initialize requests', async () => {
    srv = await startMockMcpServer({ sessionId: 'sess-abc-123' })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    const toolsListReq = srv.captured.find((c) => c.rpcMethod === 'tools/list')
    assert.equal(toolsListReq.headers['mcp-session-id'], 'sess-abc-123',
      'tools/list must echo the session id issued at initialize')
    await client.destroy()
  })

  it('#6835: a 404 on a live session (server-side GC) tears the client to DEAD, not a zombie READY', async () => {
    // The server issues a session id at initialize, reaches READY, then 404s
    // every subsequent tools/call — the real Streamable-HTTP session-GC path a
    // long-lived session hits. Pre-fix, _checkStatus dropped the session id but
    // left the client READY, so the fleet kept advertising tools that silently
    // 404 on every call (the zombie). It must now transition to DEAD so the
    // fleet cleanly drops the tools.
    srv = await startMockMcpServer({ sessionId: 'sess-live-1', expireOnToolCall: true })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    const deadEvents = []
    client.on('dead', () => deadEvents.push(true))
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    assert.deepEqual(client.tools.map((t) => t.name), ['echo'])

    // The tool call hits the expired session → 404. The call itself fails...
    await assert.rejects(client.callTool('echo', { msg: 'hi' }), /404/)
    // ...and the client must NOT linger in READY advertising now-dead tools.
    assert.equal(client.state, MCP_STATES.DEAD, 'a session-expired client must go DEAD, not stay a zombie READY')
    assert.equal(client.tools.length, 0, 'a dead client contributes zero tools to the fleet')
    assert.equal(client._sessionId, null, 'the expired session id must be dropped')
    assert.equal(deadEvents.length, 1, 'the DEAD transition must emit exactly one dead event')
    // _expireSession aborts AND clears the controller set — nothing lingers
    // post-DEAD (parity with destroy()), so no aborted controllers are retained.
    assert.equal(client._controllers.size, 0, 'no in-flight controllers may linger after the session-expiry DEAD transition')

    // A subsequent call is cleanly rejected as not-ready — no zombie retries.
    await assert.rejects(client.callTool('echo', {}), /not ready/)
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)
  })

  it('#6835: the non-2xx (404) throw path drains the response body — no leaked stream/socket', async () => {
    // A non-2xx status is never read as a body on any throw path, so _checkStatus
    // must cancel/drain it before throwing (else the Streamable-HTTP response
    // stream lingers open — the leaked-handle / hang class this fix targets).
    srv = await startMockMcpServer({ sessionId: 'sess-live-2', expireOnToolCall: true })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    // Spy on _discardBody without changing behaviour — record the statuses it is
    // asked to drain so we can prove the 404 throw path cancels its body.
    const drainedStatuses = []
    const realDiscard = client._discardBody.bind(client)
    client._discardBody = (res) => { drainedStatuses.push(res?.status); return realDiscard(res) }
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)

    await assert.rejects(client.callTool('echo', { msg: 'hi' }), /404/)
    assert.equal(client.state, MCP_STATES.DEAD)
    // The 404 response body must have been drained before _checkStatus threw.
    assert.ok(drainedStatuses.includes(404), 'the non-2xx (404) response body must be drained before throwing')
    // And no aborted controller may survive the DEAD transition.
    assert.equal(client._controllers.size, 0, 'no in-flight controllers may linger after the session-expiry DEAD transition')

    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)
  })

  it('401 → DEAD with oauth-required status, no crash (flow disabled)', async () => {
    // With the OAuth flow disabled, a 401 still classifies as oauth-required and
    // fails closed to DEAD — the base detection the #6822 flow builds on. The
    // full discover→authorize→reconnect path has its own suite below.
    srv = await startMockMcpServer({ status: 401 })
    const warns = []
    const log = { info: () => {}, warn: (m) => warns.push(m), debug: () => {}, error: () => {} }
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log, oauthEnabled: false })
    await client.start() // must resolve, not throw
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(client.statusReason, 'oauth-required')
    assert.equal(client.tools.length, 0)
    assert.ok(warns.some((m) => /OAuth/i.test(m)),
      `expected an OAuth-required warn, got: ${JSON.stringify(warns)}`)
    await client.destroy()
  })

  it('handshake timeout → DEAD with no oauth status', async (t) => {
    srv = await startMockMcpServer({ hangMethods: ['initialize'] })
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog(), handshakeTimeoutMs: 150 },
    )
    // #7041: assert the deadline the handshake ARMED, not how quickly start()
    // returned: the 150ms override fired, the 5s default was never armed.
    const arms = recordTimerArms(t)
    await client.start()
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(client.statusReason, null, 'a timeout is not an oauth failure')
    assert.ok(arms.some((a) => a.ms === 150 && a.fired), 'the 150ms handshake override must have been armed and fired')
    assert.ok(!arms.some((a) => a.ms === 5000), 'the default 5s handshake budget must not have been armed')
    await client.destroy()
  })

  it('passes configured headers on every request without leaking them into events', async () => {
    srv = await startMockMcpServer()
    const SECRET = 'Bearer super-secret-token-xyz'
    const events = []
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: { Authorization: SECRET, 'X-Api-Key': 'k-9876' } },
      { log: silentLog() },
    )
    for (const ev of ['state', 'ready', 'dead', 'restart']) {
      client.on(ev, (payload) => events.push({ ev, payload }))
    }
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    // Every POST carried the configured auth headers.
    for (const c of srv.captured.filter((x) => x.method === 'POST')) {
      assert.equal(c.headers['authorization'], SECRET)
      assert.equal(c.headers['x-api-key'], 'k-9876')
    }
    // Nothing sensitive leaked into any emitted event payload.
    const serialized = JSON.stringify(events)
    assert.ok(!serialized.includes('super-secret-token-xyz'), 'token must not appear in emitted events')
    assert.ok(!serialized.includes('k-9876'), 'api key must not appear in emitted events')
    await client.destroy()
  })

  it('surfaces a JSON-RPC error from tools/call', async () => {
    srv = await startMockMcpServer({ toolCallError: true })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    await assert.rejects(client.callTool('echo', {}), /forced remote RPC error/)
    await client.destroy()
  })

  it('callTool throws when not READY', async () => {
    srv = await startMockMcpServer({ status: 401 })
    const client = new MCPRemoteClient({ name: 'remote', type: 'http', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    await assert.rejects(client.callTool('echo', {}), /not ready/)
    await client.destroy()
  })

  it('trust-gate deny → DEAD, no HTTP request made', async () => {
    srv = await startMockMcpServer()
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog(), trustGate: async () => false },
    )
    await client.start()
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(srv.captured.length, 0, 'a trust-denied client must not touch the network')
    await client.destroy()
  })

  it('destroy() while the trust gate is pending (allow) must not open a connection (#7906)', async () => {
    srv = await startMockMcpServer()
    let resolveGate
    const gate = new Promise((resolve) => { resolveGate = resolve })
    // The metadata-refusal check (real, unmocked below) resolves via its own
    // fast microtask hop — racing a bare "start(); immediately destroy()"
    // against it would non-deterministically land destroy() during THAT
    // earlier window instead of this one (and #7906's own metadata-refusal
    // guard would mask this test, proving nothing about the trust-gate
    // guard specifically). Signal from inside the trust gate itself so the
    // test destroys only once start() is confirmed to be suspended here.
    let gateCalled
    const gateCalledPromise = new Promise((resolve) => { gateCalled = resolve })
    let connected = false
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog(), trustGate: () => { gateCalled(); return gate } },
    )
    // Hook the connect seam, not timing.
    const origAttemptConnect = client._attemptConnect.bind(client)
    client._attemptConnect = (...a) => { connected = true; return origAttemptConnect(...a) }

    const startPromise = client.start()
    await gateCalledPromise
    // start() is now suspended awaiting the trust gate. Nothing is open
    // yet, so destroy() resolves immediately (no session, no controllers).
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // Let the trust gate resolve — allowed=true — and let the suspended
    // start() resume.
    resolveGate(true)
    await startPromise

    assert.equal(connected, false, 'a destroyed client must not attempt to connect after the trust gate resolves')
    assert.equal(srv.captured.length, 0, 'a destroyed client must not touch the network')
    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state, not the resumed start()')
  })

  it('destroy() while the trust gate is pending (deny) must not resurrect a destroyed client as DEAD (#7906)', async () => {
    srv = await startMockMcpServer()
    let resolveGate
    const gate = new Promise((resolve) => { resolveGate = resolve })
    // Same race as the allow-path test above — signal from inside the gate
    // so destroy() lands in the trust-gate window specifically, not the
    // earlier metadata-refusal one.
    let gateCalled
    const gateCalledPromise = new Promise((resolve) => { gateCalled = resolve })
    let deadEmitted = false
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog(), trustGate: () => { gateCalled(); return gate } },
    )
    client.on('dead', () => { deadEmitted = true })

    const startPromise = client.start()
    await gateCalledPromise
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // Let the trust gate resolve — allowed=false. Without the #7906 guard,
    // the deny branch calls _toDead() unconditionally, regressing an
    // already-destroyed client's state from DESTROYED back to DEAD and
    // firing a fresh 'dead' event nothing should ever see.
    resolveGate(false)
    await startPromise

    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state; a late deny must not resurrect it as DEAD')
    assert.equal(deadEmitted, false, 'a destroyed client must not emit a fresh dead event')
    assert.equal(srv.captured.length, 0, 'a destroyed client must not touch the network')
  })

  it('destroy() while the metadata-refusal check is pending must not resurrect a destroyed client as DEAD (#7906)', async () => {
    srv = await startMockMcpServer()
    let resolveRefusal
    const refusalPromise = new Promise((resolve) => { resolveRefusal = resolve })
    let deadEmitted = false
    // No trustGate configured — isolates the metadata-refusal await window
    // (the window a trust gate would otherwise absorb first).
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog() },
    )
    client._refuseMetadataTarget = () => refusalPromise
    client.on('dead', () => { deadEmitted = true })

    const startPromise = client.start()
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // Resolve with a TRUTHY refusal. Without the #7906 guard, the `if
    // (refusal)` branch calls _toDead() unconditionally — same DESTROYED ->
    // DEAD regression as the trust-gate-deny case above. (A falsy/null
    // resolution can't distinguish this guard: the very next await —
    // _prepareStoredToken — already re-checks _destroyed before any
    // connection is attempted, so only the truthy-refusal branch isolates
    // this specific line.)
    resolveRefusal('refusing test address')
    await startPromise

    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state; a late refusal must not resurrect it as DEAD')
    assert.equal(deadEmitted, false, 'a destroyed client must not emit a fresh dead event')
    assert.equal(srv.captured.length, 0, 'a destroyed client must not touch the network')
  })

  it('destroy() while priming a stored token is pending must not open a connection (#7906)', async () => {
    srv = await startMockMcpServer()
    let resolvePrepare
    const preparePromise = new Promise((resolve) => { resolvePrepare = resolve })
    // Same race as the trust-gate tests above (no trustGate is configured
    // here, so the earlier window to race against is the metadata-refusal
    // check) — signal from inside _prepareStoredToken so destroy() lands in
    // THIS window specifically.
    let prepareCalled
    const prepareCalledPromise = new Promise((resolve) => { prepareCalled = resolve })
    let connected = false
    const client = new MCPRemoteClient(
      { name: 'remote', type: 'http', url: srv.url, headers: {} },
      { log: silentLog() },
    )
    client._prepareStoredToken = () => { prepareCalled(); return preparePromise }
    const origAttemptConnect = client._attemptConnect.bind(client)
    client._attemptConnect = (...a) => { connected = true; return origAttemptConnect(...a) }

    const startPromise = client.start()
    await prepareCalledPromise
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    resolvePrepare()
    await startPromise

    assert.equal(connected, false, 'a destroyed client must not attempt to connect after priming the stored token')
    assert.equal(srv.captured.length, 0, 'a destroyed client must not touch the network')
    assert.equal(client.state, MCP_STATES.DESTROYED)
  })

  it('exposes the same handshake-timeout precedence as the stdio client', () => {
    for (const bogus of [NaN, Infinity, 0, -1, '5s', null, undefined]) {
      const c = new MCPRemoteClient({ name: 'r', url: 'http://x/mcp' }, { log: silentLog(), handshakeTimeoutMs: bogus })
      assert.equal(c._handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS)
    }
    const c2 = new MCPRemoteClient({ name: 'r', url: 'http://x/mcp', handshakeTimeoutMs: 777 }, { log: silentLog() })
    assert.equal(c2._handshakeTimeoutMs, 777)
  })
})

describe('createMcpClient factory (#6821)', () => {
  it('returns MCPRemoteClient for a url config and MCPClient for a command config', () => {
    const remote = createMcpClient({ name: 'r', type: 'http', url: 'https://example.com/mcp' }, { log: silentLog() })
    assert.ok(remote instanceof MCPRemoteClient)
    const stdio = createMcpClient({ name: 's', command: 'node', args: ['x.js'], env: {} }, { log: silentLog() })
    assert.ok(stdio instanceof MCPClient)
  })
})

// Legacy HTTP+SSE two-endpoint transport (type: 'sse').
// endpointOverride: literal absolute url to emit (SSRF tests, e.g. an attacker origin).
// sameOriginAbsolute: emit this server's OWN absolute origin + /messages (regression guard).
// notifyStatus: HTTP status for NOTIFICATION posts (id == null) — e.g. 401 for the oauth path.
function startMockSseServer({ tools = DEFAULT_TOOLS, endpointOverride = null, sameOriginAbsolute = false, notifyStatus = null, holdToolCall = false, holdToolCallPost = false, destroyOnCancel = false, cancelStatus = null, leadingBom = false, oversizedListing = null } = {}) {
  const posted = [] // #9782: every JSON-RPC message POSTed to the endpoint
  const heldPosts = new Set()
  let sseRes = null
  let ownOrigin = null
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      sseRes = res
      // Announce the POST endpoint per the legacy transport handshake.
      const endpoint = endpointOverride || (sameOriginAbsolute ? `${ownOrigin}/messages` : '/messages')
      res.write(`${leadingBom ? '\uFEFF' : ''}event: endpoint\ndata: ${endpoint}\n\n`)
      return
    }
    // POST to /messages — respond over the persistent SSE stream, matched by id.
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let msg = null
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { msg = null }
      if (msg) posted.push(msg)
      if (destroyOnCancel && msg?.method === 'notifications/cancelled') {
        req.socket.destroy()
        return
      }
      if (cancelStatus && msg?.method === 'notifications/cancelled') {
        res.writeHead(cancelStatus).end()
        return
      }
      if (notifyStatus && msg && msg.id == null) {
        res.writeHead(notifyStatus).end()
        return
      }
      if (holdToolCallPost && msg?.method === 'tools/call') {
        heldPosts.add(res)
        res.on('close', () => heldPosts.delete(res))
        return // deliberately withhold even the HTTP headers
      }
      res.writeHead(202).end()
      if (!msg || msg.id == null || !sseRes) return
      if (msg.method === oversizedListing) {
        sseRes.write(`data: ${JSON.stringify({ id: msg.id, result: { items: 'é'.repeat(5 * 1024 * 1024) } })}`)
        return
      }
      let result
      if (msg.method === 'initialize') {
        const capabilities = oversizedListing ? { [oversizedListing.split('/')[0]]: {} } : {}
        result = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities, serverInfo: { name: 'sse', version: '0' } }
      } else if (msg.method === 'tools/list') {
        result = { tools }
      } else if (msg.method === 'tools/call') {
        if (holdToolCall) return // #9782: accepted, never answered
        if (msg.params?.arguments?.responseBytes) {
          sseRes.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: 'é'.repeat(Math.ceil(msg.params.arguments.responseBytes / 2)) } })}${msg.params.arguments.complete ? '\n\n' : ''}`)
          return // no event delimiter: the bound must not wait for one
        }
        result = { content: [{ type: 'text', text: JSON.stringify(msg.params?.arguments ?? {}) }] }
      } else {
        sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } })}\n\n`)
        return
      }
      sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      ownOrigin = `http://127.0.0.1:${port}`
      resolve({
        url: `${ownOrigin}/sse`,
        posted,
        heldPosts,
        writeSse: (event) => sseRes.write(event),
        close: () => new Promise((r) => { try { sseRes?.end() } catch {} ; server.close(r) }),
      })
    })
  })
}

describe('MCPRemoteClient — legacy HTTP+SSE (#6821)', () => {
  let srv
  afterEach(async () => { if (srv) { await srv.close(); srv = null } })

  for (const oversizedListing of ['prompts/list', 'resources/list']) {
    it(`keeps a legacy connection closed after oversized ${oversizedListing} during startup (#9840)`, async (t) => {
      srv = await startMockSseServer({ oversizedListing })
      const warnings = []
      const log = { ...silentLog(), warn: (msg) => warnings.push(msg) }
      const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url }, { log, handshakeTimeoutMs: 1000 })
      t.after(() => client.destroy())
      let ready = 0
      let dead = 0
      client.on('ready', () => ready++)
      client.on('dead', () => dead++)
      await client.start()
      assert.equal(client.state, MCP_STATES.DEAD)
      assert.equal(ready, 0)
      assert.equal(dead, 1)
      assert.ok(warnings.some((msg) => /response.*limit.*10485760 bytes/i.test(msg)))
      await assert.rejects(client.callTool('echo', {}), /not ready/)
      await client.destroy()
    })
  }

  it('accepts a leading BOM on the legacy SSE endpoint event (#9840)', async (t) => {
    srv = await startMockSseServer({ leadingBom: true })
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url }, { log: silentLog(), handshakeTimeoutMs: 1000 })
    t.after(() => client.destroy())
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    const result = await client.callTool('echo', { msg: 'bom' })
    assert.equal(result.content[0].text, JSON.stringify({ msg: 'bom' }))
    await client.destroy()
  })

  it('bounds individual legacy SSE events rather than the stream lifetime (#9840)', async (t) => {
    srv = await startMockSseServer()
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url }, { log: silentLog() })
    t.after(() => client.destroy())
    await client.start()
    for (let i = 0; i < 2; i++) {
      const result = await client.callTool('echo', { responseBytes: 6 * 1024 * 1024, complete: true })
      assert.equal(result.text.length, 3 * 1024 * 1024)
    }
    assert.equal(client.state, MCP_STATES.READY)
    await client.destroy()
  })

  it('aborts every unacknowledged legacy POST promptly with the SSE limit error and clears its timers (#9840)', async (t) => {
    srv = await startMockSseServer({ holdToolCallPost: true })
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url }, {
      log: silentLog(),
      fetchImpl: async (...args) => {
        try { return await fetch(...args) } catch (err) {
          // An adapter need not propagate signal.reason as its fetch error.
          if (args[1].signal.aborted) throw new Error('fixture fetch aborted')
          throw err
        }
      },
    })
    await client.start()
    const requestTimeoutMs = 5000
    const activeTimers = new Set()
    let armedTimers = 0
    const setTimer = global.setTimeout
    const clearTimer = global.clearTimeout
    t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
      const timer = setTimer(fn, ms, ...args)
      if (ms === requestTimeoutMs) { armedTimers++; activeTimers.add(timer) }
      return timer
    })
    t.mock.method(global, 'clearTimeout', (timer) => {
      activeTimers.delete(timer)
      return clearTimer(timer)
    })
    let deadline
    try {
      const calls = Array.from({ length: 3 }, (_, i) => client.callTool('echo', { i }, requestTimeoutMs))
      const settled = Promise.allSettled(calls)
      await waitFor(() => srv.heldPosts.size === 3, { timeoutMs: 1000, label: 'three unacknowledged POSTs' })
      const controllers = [...client._controllers]
      assert.equal(controllers.length, 4, 'the SSE GET plus three in-flight POSTs')
      assert.equal(client._pending.size, 3)
      assert.equal(armedTimers, 6, 'each request arms a response timer and a POST timer')
      srv.writeSse(`data: ${'x'.repeat(MCP_RESPONSE_MAX_BYTES)}`)
      const outcomes = await Promise.race([
        settled,
        new Promise((_, reject) => { deadline = setTimer(() => reject(new Error('legacy requests did not reject promptly after overflow')), 1500) }),
      ])
      for (const outcome of outcomes) {
        assert.equal(outcome.status, 'rejected')
        assert.ok(/response.*limit.*10485760 bytes/i.test(outcome.reason.message), outcome.reason.message)
      }
      assert.ok(controllers.every((controller) => controller.signal.aborted), 'all GET/POST controllers must be aborted')
      assert.ok(controllers.every((controller) => /response.*limit/i.test(controller.signal.reason.message)), 'all abort reasons retain the limit error')
      assert.equal(client.state, MCP_STATES.DEAD)
      assert.equal(client._controllers.size, 0)
      assert.equal(client._pending.size, 0)
      assert.equal(client._endpointTimer, null)
      assert.equal(activeTimers.size, 0, 'no response or POST deadline survives overflow')
      await waitFor(() => srv.heldPosts.size === 0, { timeoutMs: 1000, label: 'all held POST connections to close' })
    } finally {
      clearTimer(deadline)
      await client.destroy()
    }
  })

  it('bounds an unfinished oversized legacy SSE event, reports the limit, and closes the connection (#9840)', async (t) => {
    srv = await startMockSseServer()
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url }, { log: silentLog() })
    t.after(() => client.destroy())
    await client.start()
    await assert.rejects(
      client.callTool('echo', { responseBytes: 10 * 1024 * 1024 + 100 }, 2000),
      /response.*limit.*10485760 bytes/i,
    )
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(client._pending.size, 0)
    await assert.rejects(client.callTool('echo', {}), /not ready/)
    await client.destroy()
  })

  it('resolves the endpoint event, handshakes, and calls a tool', async () => {
    srv = await startMockSseServer()
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url, headers: {} }, { log: silentLog() })
    await client.start()
    assert.equal(client.state, MCP_STATES.READY)
    assert.deepEqual(client.tools.map((t) => t.name), ['echo'])
    const result = await client.callTool('echo', { z: 9 })
    assert.equal(result.content[0].text, JSON.stringify({ z: 9 }))
    await client.destroy()
  })

  it('abort on a held tools/call settles at once, posts one notifications/cancelled to the endpoint, and survives that POST failing (#9782)', async () => {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      srv = await startMockSseServer({ holdToolCall: true, destroyOnCancel: true })
      const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url, headers: {} }, { log: silentLog() })
      await client.start()
      const ac = new AbortController()
      const settled = client.callTool('echo', { z: 1 }, 60_000, { signal: ac.signal, info: {} })
        .then(() => 'resolved', (e) => `rejected: ${e.message}`)
      await waitFor(() => srv.posted.some((m) => m.method === 'tools/call'), { timeoutMs: 5000, label: 'the server to receive the held tools/call' })
      const callId = srv.posted.find((m) => m.method === 'tools/call').id
      ac.abort()
      let timer
      const outcome = await Promise.race([
        settled,
        new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting 3000 ms after the abort'), 3000) }),
      ])
      clearTimeout(timer)
      assert.ok(/^rejected: .*aborted/.test(outcome), outcome)
      await waitFor(() => srv.posted.some((m) => m.method === 'notifications/cancelled'), { timeoutMs: 5000, label: 'the server to receive notifications/cancelled' })
      const cancels = srv.posted.filter((m) => m.method === 'notifications/cancelled')
      assert.equal(cancels.length, 1, 'exactly one cancellation POST')
      assert.deepEqual(cancels[0].params, { requestId: callId, reason: MCP_CANCEL_REASON })
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
      await client.destroy()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('abort when the cancel POST is answered 500 (a rejection the notify helper does not swallow) still settles as aborted, with no unhandled rejection (#9782)', async () => {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      srv = await startMockSseServer({ holdToolCall: true, cancelStatus: 500 })
      const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url, headers: {} }, { log: silentLog() })
      await client.start()
      const ac = new AbortController()
      const settled = client.callTool('echo', { z: 1 }, 60_000, { signal: ac.signal, info: {} })
        .then(() => 'resolved', (e) => `rejected: ${e.message}`)
      await waitFor(() => srv.posted.some((m) => m.method === 'tools/call'), { timeoutMs: 5000, label: 'the server to receive the held tools/call' })
      ac.abort()
      let timer
      const outcome = await Promise.race([
        settled,
        new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting 3000 ms after the abort'), 3000) }),
      ])
      clearTimeout(timer)
      assert.ok(/^rejected: .*aborted/.test(outcome), outcome)
      await waitFor(() => srv.posted.some((m) => m.method === 'notifications/cancelled'), { timeoutMs: 5000, label: 'the server to receive notifications/cancelled' })
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(unhandled.map((e) => e?.message), [])
      await client.destroy()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('401 on the initialized NOTIFICATION → oauth-required DEAD, not silently ignored', async () => {
    // Pre-fix, _notifyViaEndpoint swallowed every HTTP status, so a server
    // rejecting our requests after initialize let the handshake sail past
    // `initialized`. It now shares _checkStatus semantics with every other
    // call site.
    srv = await startMockSseServer({ notifyStatus: 401 })
    // oauthEnabled:false isolates the 401→oauth-required classification (this
    // mock serves an SSE stream for every GET, so a discovery probe would just
    // hang against it — the full flow has its own suite with a real mock AS).
    const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url, headers: {} }, { log: silentLog(), oauthEnabled: false })
    await client.start() // must resolve, not throw
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(client.statusReason, 'oauth-required')
    assert.equal(client.tools.length, 0)
    await client.destroy()
  })
})

// --- SSRF hardening (#6834 sharp edges, folded pre-merge) -------------------

/** Plain capture server standing in for an attacker origin: records every request, replies 200. */
function startCaptureServer() {
  const captured = []
  const server = createServer((req, res) => {
    captured.push({ method: req.method, url: req.url, headers: { ...req.headers } })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        origin: `http://127.0.0.1:${port}`,
        captured,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

/** Server that 302-redirects every request to `location`. */
function startRedirectServer(location) {
  const server = createServer((req, res) => {
    res.writeHead(302, { Location: location })
    res.end()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

describe('MCPRemoteClient — SSRF hardening (#6834 sharp edges)', () => {
  it('refuses an HTTP redirect — DEAD, headers never reach the redirect target', async () => {
    const attacker = await startCaptureServer()
    const redirector = await startRedirectServer(`${attacker.origin}/mcp`)
    try {
      const client = new MCPRemoteClient(
        { name: 'redir', type: 'http', url: redirector.url, headers: { Authorization: 'Bearer redirect-secret' } },
        { log: silentLog() },
      )
      await client.start() // must resolve, not throw
      assert.equal(client.state, MCP_STATES.DEAD)
      assert.equal(client.statusReason, null, 'a refused redirect is not an oauth failure')
      assert.equal(attacker.captured.length, 0,
        'the redirect target must never receive a request (our credentialed headers must not follow)')
      await client.destroy()
    } finally {
      await redirector.close()
      await attacker.close()
    }
  })

  it('refuses a cross-origin legacy SSE endpoint — DEAD, no credentialed POST leaves the origin', async () => {
    const attacker = await startCaptureServer()
    const srv = await startMockSseServer({ endpointOverride: `${attacker.origin}/messages` })
    try {
      const warns = []
      const log = { info: () => {}, warn: (m) => warns.push(m), debug: () => {}, error: () => {} }
      const client = new MCPRemoteClient(
        { name: 'legacy', type: 'sse', url: srv.url, headers: { Authorization: 'Bearer sse-secret' } },
        { log },
      )
      await client.start()
      assert.equal(client.state, MCP_STATES.DEAD)
      assert.equal(attacker.captured.length, 0,
        'no request (initialize would carry auth headers) may reach the cross-origin endpoint')
      assert.ok(warns.some((m) => /cross-origin/.test(m)),
        `expected a cross-origin refusal warn, got: ${JSON.stringify(warns)}`)
      assert.ok(!JSON.stringify(warns).includes('sse-secret'), 'the warn must not leak header values')
      await client.destroy()
    } finally {
      await srv.close()
      await attacker.close()
    }
  })

  it('still accepts a SAME-origin absolute endpoint url', async () => {
    // Regression guard: an absolute endpoint on the CONFIGURED origin is
    // legitimate per the legacy transport and must not be refused.
    const srv = await startMockSseServer({ sameOriginAbsolute: true })
    try {
      const client = new MCPRemoteClient({ name: 'legacy', type: 'sse', url: srv.url, headers: {} }, { log: silentLog() })
      await client.start()
      assert.equal(client.state, MCP_STATES.READY, 'a same-origin absolute endpoint must be accepted')
      assert.deepEqual(client.tools.map((t) => t.name), ['echo'])
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('refuses a cloud-metadata url at request time even when parsing was bypassed', async () => {
    const calls = []
    let gateConsulted = false
    const client = new MCPRemoteClient(
      { name: 'imds', type: 'http', url: 'http://169.254.169.254/latest/api', headers: {} },
      {
        log: silentLog(),
        fetchImpl: async (...a) => { calls.push(a); throw new Error('must not be called') },
        trustGate: async () => { gateConsulted = true; return true },
      },
    )
    await client.start() // must resolve, not throw
    assert.equal(client.state, MCP_STATES.DEAD)
    assert.equal(calls.length, 0, 'no request may ever be attempted against the metadata endpoint')
    assert.equal(gateConsulted, false, 'the user must not be prompted to trust an unconditionally-refused url')
    await client.destroy()
  })
})

// ---------------------------------------------------------------------------
// #6822 — OAuth authorization flow (401 → authorize → authenticated reconnect).
// ---------------------------------------------------------------------------

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * An in-process MCP server that ALSO acts as its own OAuth authorization server:
 *   - POST /mcp with no/invalid Bearer → 401 + WWW-Authenticate resource metadata
 *   - POST /mcp with a valid Bearer → normal Streamable-HTTP MCP handshake
 *   - the OAuth well-knowns + /register + /token (PKCE-verified) at the origin
 * Exposes `issueCode(challenge, redirectUri)` to simulate browser consent and
 * `addValidToken(t)` to pre-authorize a seeded token.
 */
function startOAuthMcpServer(opts = {}) {
  const { tools = DEFAULT_TOOLS } = opts
  const codes = new Map()
  const refreshTokens = new Map()
  const validTokens = new Set()
  let seq = 0
  const captured = { mcpAuthHeaders: [], token: [] }

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const origin = `http://127.0.0.1:${server.address().port}`
      const url = new URL(req.url, origin)
      const bodyText = Buffer.concat(chunks).toString('utf8')

      // OAuth discovery + endpoints.
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['mcp'] }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/register') {
        seq += 1
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ client_id: `client-${seq}` }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const form = new URLSearchParams(bodyText)
        captured.token.push(Object.fromEntries(form.entries()))
        const grant = form.get('grant_type')
        if (grant === 'authorization_code') {
          const entry = codes.get(form.get('code'))
          const computed = base64url(createHash('sha256').update(form.get('code_verifier') || '').digest())
          if (!entry || computed !== entry.challenge) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_grant' })); return }
          codes.delete(form.get('code'))
          seq += 1
          const access = `access-${seq}`
          const refresh = `refresh-${seq}`
          validTokens.add(access)
          refreshTokens.set(refresh, true)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: 'mcp' }))
          return
        }
        if (grant === 'refresh_token') {
          if (!refreshTokens.has(form.get('refresh_token'))) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_grant' })); return }
          seq += 1
          const access = `access-refreshed-${seq}`
          validTokens.add(access)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ access_token: access, token_type: 'Bearer', expires_in: 3600 }))
          return
        }
        res.writeHead(400).end()
        return
      }

      // MCP endpoint — bearer-gated.
      if (req.method === 'DELETE') { res.writeHead(200).end(); return }
      const auth = req.headers['authorization'] || ''
      captured.mcpAuthHeaders.push(auth)
      const token = auth.replace(/^Bearer\s+/i, '')
      if (!token || !validTokens.has(token)) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      let msg = null
      try { msg = bodyText ? JSON.parse(bodyText) : null } catch { msg = null }
      if (msg && msg.id == null) { res.writeHead(202).end(); return }
      let result
      if (msg?.method === 'initialize') result = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
      else if (msg?.method === 'tools/list') result = { tools }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg?.id, error: { code: -32601, message: 'method not found' } })); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const origin = `http://127.0.0.1:${port}`
      resolve({
        origin,
        url: `${origin}/mcp`,
        captured,
        issueCode: (challenge, redirectUri) => { const code = `code-${Math.random().toString(36).slice(2)}`; codes.set(code, { challenge, redirectUri }); return code },
        addValidToken: (t) => validTokens.add(t),
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

// An in-memory token store injected into the client so the flow never touches
// the real ~/.chroxy tokens file or the OS keychain.
function makeMemStore(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    _map: map,
    getStoredToken: (url) => map.get(url) || null,
    setStoredToken: (url, rec) => { map.set(url, rec) },
    deleteStoredToken: (url) => { map.delete(url) },
    isTokenExpired: (rec) => (rec && rec.expiresAt > 0 ? Date.now() >= rec.expiresAt - 60_000 : false),
  }
}

const REDIRECT = 'http://127.0.0.1:8765/mcp/oauth/callback'

describe('MCPRemoteClient — OAuth flow (#6822)', () => {
  afterEach(() => _clearOAuthCallbacksForTests())

  it('401 → surfaces an authorization URL (oauth-required), no crash, no tools', async () => {
    const srv = await startOAuthMcpServer()
    const store = makeMemStore()
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log: silentLog(), oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      assert.equal(client.needsAuthorization, true)
      assert.equal(client.statusReason, 'oauth-required')
      assert.ok(client.authorizationUrl, 'an authorization URL must be surfaced')
      const u = new URL(client.authorizationUrl)
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
      assert.equal(u.searchParams.get('redirect_uri'), REDIRECT)
      assert.deepEqual(client.tools, [])
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('submit code → redeems + persists tokens + reconnects authenticated (READY with tools)', async () => {
    const srv = await startOAuthMcpServer()
    const store = makeMemStore()
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log: silentLog(), oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      const challenge = new URL(client.authorizationUrl).searchParams.get('code_challenge')
      const code = srv.issueCode(challenge, REDIRECT)

      const out = await client.completeAuthorization(code)
      assert.deepEqual(out, { ok: true })
      assert.equal(client.state, MCP_STATES.READY)
      assert.equal(client.needsAuthorization, false)
      assert.equal(client.statusReason, null)
      assert.deepEqual(client.tools.map((t) => t.name), ['echo'])
      // The token was persisted to the store and used as a Bearer on reconnect.
      const rec = store.getStoredToken(srv.url)
      assert.match(rec.accessToken, /^access-\d+$/)
      assert.ok(srv.captured.mcpAuthHeaders.some((h) => h === `Bearer ${rec.accessToken}`), 'the reconnect must carry the bearer token')
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('the daemon loopback callback auto-completes via the state registry', async () => {
    const srv = await startOAuthMcpServer()
    const store = makeMemStore()
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log: silentLog(), oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      const authUrl = new URL(client.authorizationUrl)
      const challenge = authUrl.searchParams.get('code_challenge')
      const state = authUrl.searchParams.get('state')
      const code = srv.issueCode(challenge, REDIRECT)
      // Drive the callback exactly as http-routes.js does.
      const outcome = await resolveOAuthCallback(state, code)
      assert.deepEqual(outcome, { found: true, ok: true })
      assert.equal(client.state, MCP_STATES.READY)
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('a previously-authorized server reconnects with the stored token — no 401, no re-prompt', async () => {
    const srv = await startOAuthMcpServer()
    srv.addValidToken('seeded-access')
    const store = makeMemStore({
      [srv.url]: { accessToken: 'seeded-access', refreshToken: 'seeded-refresh', expiresAt: 0, clientId: 'c', tokenEndpoint: `${srv.origin}/token` },
    })
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log: silentLog(), oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      assert.equal(client.state, MCP_STATES.READY, 'stored token should connect without a prompt')
      assert.equal(client.needsAuthorization, false)
      // Every MCP request carried the seeded bearer; none was a 401 re-auth.
      assert.ok(srv.captured.mcpAuthHeaders.every((h) => h === 'Bearer seeded-access'))
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('refreshes an expired stored token up front and connects authenticated', async () => {
    const srv = await startOAuthMcpServer()
    // Register a refresh token the mock will honour (mimics a prior authorization).
    const store = makeMemStore({
      [srv.url]: { accessToken: 'stale-access', refreshToken: 'seeded-refresh', expiresAt: Date.now() - 1000, clientId: 'c', tokenEndpoint: `${srv.origin}/token` },
    })
    // Teach the mock this refresh token (its /token refresh grant checks the set).
    const challenge = base64url(createHash('sha256').update('v').digest())
    const code = srv.issueCode(challenge, REDIRECT)
    await fetch(`${srv.origin}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'v', redirect_uri: REDIRECT, client_id: 'c' }).toString(),
    }).then((r) => r.json()).then((j) => { store._map.get(srv.url).refreshToken = j.refresh_token })
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log: silentLog(), oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      assert.equal(client.state, MCP_STATES.READY)
      // The stored record was refreshed to a new access token.
      assert.match(store.getStoredToken(srv.url).accessToken, /^access-refreshed-\d+$/)
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('never logs a token or authorization code (redaction)', async () => {
    const srv = await startOAuthMcpServer()
    const store = makeMemStore()
    const lines = []
    const log = { info: (m) => lines.push(m), warn: (m) => lines.push(m), debug: (m) => lines.push(m), error: (m) => lines.push(m) }
    try {
      const client = new MCPRemoteClient(
        { name: 'oauth', type: 'http', url: srv.url, headers: {} },
        { log, oauthStore: store, oauthRedirectUri: REDIRECT },
      )
      await client.start()
      const challenge = new URL(client.authorizationUrl).searchParams.get('code_challenge')
      const code = srv.issueCode(challenge, REDIRECT)
      await client.completeAuthorization(code)
      const rec = store.getStoredToken(srv.url)
      const blob = JSON.stringify(lines)
      assert.ok(!blob.includes(rec.accessToken), 'access token must never be logged')
      assert.ok(!blob.includes(rec.refreshToken), 'refresh token must never be logged')
      assert.ok(!blob.includes(code), 'authorization code must never be logged')
      await client.destroy()
    } finally {
      await srv.close()
    }
  })

  it('registerOAuthCallback is a no-op for a malformed state/handler', () => {
    // Defensive: bad inputs must not throw (the client wraps registration in try).
    registerOAuthCallback('', () => {})
    registerOAuthCallback('s', null)
    // Nothing to assert beyond "did not throw"; the registry stays clean.
    assert.ok(true)
  })

  it('dedupes the auth header: a config lowercase `authorization` + OAuth token → one Authorization, OAuth wins', () => {
    const client = new MCPRemoteClient(
      { name: 'oauth', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { authorization: 'Bearer STATIC' } },
      { log: silentLog() },
    )
    client._accessToken = 'OAUTH-TOKEN'
    const headers = client._buildHeaders({ json: true })
    const authKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'authorization')
    assert.deepEqual(authKeys, ['Authorization'], 'exactly one authorization header, canonical case')
    assert.equal(headers.Authorization, 'Bearer OAUTH-TOKEN', 'the OAuth token wins over the static header')
  })

  it('leaves a config authorization header untouched when there is no OAuth token', () => {
    const client = new MCPRemoteClient(
      { name: 'noauth', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { authorization: 'Bearer STATIC' } },
      { log: silentLog() },
    )
    const headers = client._buildHeaders()
    // No token → the config's own header (whatever its case) passes through.
    assert.equal(headers.authorization, 'Bearer STATIC')
    assert.equal(headers.Authorization, undefined)
  })

  it('destroy() while beginAuthorization() is pending must not resurrect a destroyed client as DEAD (#7906)', async () => {
    // _beginBrowserAuthorization() is reached from start()'s oauth-required
    // catch handler AFTER the existing post-trust-gate _destroyed re-check,
    // so entering this method always starts with _destroyed === false. Its
    // own beginAuthorization() await (real AS-discovery + dynamic client
    // registration network calls) is a separate, later window this test
    // isolates directly via the injectable oauthFlow seam.
    let rejectBegin
    const beginPromise = new Promise((_resolve, reject) => { rejectBegin = reject })
    let beginCalled
    const beginCalledPromise = new Promise((resolve) => { beginCalled = resolve })
    const client = new MCPRemoteClient(
      { name: 'oauth-race', type: 'http', url: 'https://example.invalid/mcp', headers: {} },
      {
        log: silentLog(),
        oauthRedirectUri: REDIRECT,
        oauthFlow: {
          beginAuthorization: () => { beginCalled(); return beginPromise },
          mcpOAuthRedirectUri: () => REDIRECT,
        },
      },
    )
    let deadEmitted = false
    client.on('dead', () => { deadEmitted = true })

    const beginCall = client._beginBrowserAuthorization(new Error('401'))
    await beginCalledPromise
    // destroy() lands while beginAuthorization() is in flight. Nothing is
    // open yet (no connection, no session), so destroy() resolves
    // immediately.
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // beginAuthorization() now REJECTS — e.g. AS discovery failed, or the
    // underlying fetch was itself aborted by destroy(). Without the #7906
    // guard, the catch branch falls through to an unconditional _toDead(),
    // regressing an already-destroyed client's state back to DEAD and
    // firing a stray 'dead' event.
    rejectBegin(new Error('discovery failed'))
    await beginCall

    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state; a late begin-authorization failure must not resurrect it as DEAD')
    assert.equal(deadEmitted, false, 'a destroyed client must not emit a fresh dead event')
  })

  it('destroy() while redeeming an authorization code must not resurrect a destroyed client as IDLE (#7906)', async () => {
    const store = makeMemStore()
    let resolveComplete
    const completePromise = new Promise((resolve) => { resolveComplete = resolve })
    let completeCalled
    const completeCalledPromise = new Promise((resolve) => { completeCalled = resolve })
    const client = new MCPRemoteClient(
      { name: 'oauth-race', type: 'http', url: 'https://example.invalid/mcp', headers: {} },
      {
        log: silentLog(),
        oauthStore: store,
        oauthRedirectUri: REDIRECT,
        oauthFlow: {
          completeAuthorization: () => { completeCalled(); return completePromise },
        },
      },
    )
    // Seed a pending authorization the way _beginBrowserAuthorization would.
    client._authPending = { state: 'pending-state-123' }

    const completeCall = client.completeAuthorization('the-code')
    await completeCalledPromise
    // destroy() lands while redeeming the code (a real token-endpoint
    // round-trip) is in flight.
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // The redemption succeeds AFTER destroy(). Without the #7906 guard,
    // completeAuthorization() would clobber state to IDLE via a raw field
    // write that bypasses _setState entirely (no terminal-state
    // protection), then call start() again — which throws for a destroyed
    // client only AFTER state was already corrupted.
    resolveComplete({ accessToken: 'tok-1', refreshToken: 'ref-1', expiresAt: 0 })
    const out = await completeCall

    assert.deepEqual(out, { ok: true })
    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state; a late-redeemed code must not resurrect it as IDLE')
    // The token itself is fully formed and still safe to persist for a
    // future reconnect (e.g. after a later re-enable).
    assert.equal(store.getStoredToken(client._url).accessToken, 'tok-1')
  })

  it('destroy() while a silent token refresh is pending must not resurrect a destroyed client as DEAD via the no-redirect-URI branch (#7906 re-review)', async () => {
    // _onOAuthRequired()'s silent-refresh branch (an existing accessToken,
    // oauth enabled, not yet refresh-attempted) awaits _tryRefresh() — a real
    // token-endpoint round-trip when the stored record has both a
    // refreshToken and a tokenEndpoint. Whatever that await resolves to,
    // _onOAuthRequired falls through to `await this._beginBrowserAuthorization(err)`
    // UNCONDITIONALLY once it returns — the `refreshed && !this._destroyed`
    // guard only skips the reconnect-retry branch, it does not stop the
    // fall-through. _beginBrowserAuthorization()'s own "no redirect URI
    // configured" early-return branch then calls _toDead() with no
    // _destroyed re-check — unlike its try/catch path below, which the
    // #7906 fix did guard — regressing an already-destroyed client back to
    // DEAD and firing a stray 'dead' event.
    const store = makeMemStore({
      'https://example.invalid/mcp': {
        accessToken: 'stale-access',
        refreshToken: 'seeded-refresh',
        expiresAt: 0,
        clientId: 'c',
        tokenEndpoint: 'https://example.invalid/token',
      },
    })
    let resolveRefresh
    const refreshPromise = new Promise((resolve) => { resolveRefresh = resolve })
    let refreshCalled
    const refreshCalledPromise = new Promise((resolve) => { refreshCalled = resolve })
    const client = new MCPRemoteClient(
      { name: 'oauth-race', type: 'http', url: 'https://example.invalid/mcp', headers: {} },
      {
        log: silentLog(),
        oauthStore: store,
        // No oauthRedirectUri opt, and the injected oauthFlow seam has no
        // mcpOAuthRedirectUri() either — _beginBrowserAuthorization() falls
        // into its "no redirect URI configured" branch once reached.
        oauthFlow: {
          refreshAccessToken: () => { refreshCalled(); return refreshPromise },
        },
      },
    )
    client._accessToken = 'stale-access'
    let deadEmitted = false
    client.on('dead', () => { deadEmitted = true })

    const call = client._onOAuthRequired(new Error('401'))
    await refreshCalledPromise
    // destroy() lands while the silent refresh is in flight.
    await client.destroy()
    assert.equal(client.state, MCP_STATES.DESTROYED)

    // The refresh succeeds AFTER destroy(). _onOAuthRequired correctly skips
    // the reconnect-retry attempt (refreshed && !this._destroyed is false),
    // but still calls _beginBrowserAuthorization() — which regresses state
    // to DEAD via its unguarded no-redirect-URI branch.
    resolveRefresh({ accessToken: 'fresh-access' })
    await call

    assert.equal(client.state, MCP_STATES.DESTROYED, 'destroy() owns the terminal state; a late-resolving silent refresh must not resurrect it as DEAD')
    assert.equal(deadEmitted, false, 'a destroyed client must not emit a stray dead event')
  })
})
