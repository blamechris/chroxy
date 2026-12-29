import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'
import { deflateRawSync, constants as zlibConstants } from 'node:zlib'
import WebSocket from 'ws'
import {
  WsServer as _WsServer,
  PRE_AUTH_MAX_FRAME_BYTES,
  PRE_AUTH_MAX_FRAMES_PER_WINDOW,
  PRE_AUTH_MAX_BUFFERED_CHUNKS,
  PRE_AUTH_CLOSE_GRACE_MS,
  WS_CLOSE_CREDENTIAL_INVALID,
} from '../src/ws-server.js'
import { PairingManager } from '../src/pairing.js'
import { createMockSession, waitFor } from './test-helpers.js'
import { setLogListener, addLogListener, removeLogListener } from '../src/logger.js'

const wsVersion = createRequire(import.meta.url)('ws/package.json').version

/**
 * A connection that has not authenticated may send only small, infrequent
 * frames: an over-size frame, or more frames than the allowance, closes it
 * before the frame is parsed. Authenticated connections keep the general
 * limits. The server listens on an OS-assigned port on loopback only.
 */

class WsServer extends _WsServer {
  constructor(opts = {}) {
    super({ noEncrypt: true, apiToken: 'test-token', cliSession: createMockSession(), port: 0, ...opts })
  }
  start(...args) {
    super.start(...args)
    setLogListener(null)
  }
}

async function startServer(opts) {
  const server = new WsServer(opts)
  server.start('127.0.0.1')
  await new Promise((resolve, reject) => {
    server.httpServer.once('listening', resolve)
    server.httpServer.once('error', reject)
  })
  return { server, port: server.httpServer.address().port }
}

// Modelled the way the tunnel delivers a remote peer (permessage-deflate stays on).
const viaTunnel = { headers: { 'cf-connecting-ip': '203.0.113.7' } }

function open(port, opts) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, opts)
  // Observe the close from the moment of connecting, so one that happens early is not missed.
  ws.closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)))
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

/** Resolves with the close code, or 'open' if the socket is still open after waitMs. */
function closeCode(ws, waitMs = 1500) {
  let timer
  const still = new Promise((resolve) => {
    timer = setTimeout(() => resolve(ws.readyState === WebSocket.OPEN ? 'open' : 'closed'), waitMs)
  })
  return Promise.race([ws.closed, still]).finally(() => clearTimeout(timer))
}

/** A JSON text frame of exactly `bytes` bytes. */
function frameOfSize(bytes) {
  const base = JSON.stringify({ type: 'noop', pad: '' })
  return JSON.stringify({ type: 'noop', pad: 'a'.repeat(bytes - base.length) })
}

function authOk(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no auth_ok within 3000ms')), 3000)
    ws.on('message', (d) => {
      if (JSON.parse(d.toString()).type === 'auth_ok') { clearTimeout(timer); resolve() }
    })
  })
}

function limits(ws) {
  return {
    payload: ws._receiver._maxPayload,
    fragments: ws._receiver._maxFragments,
    bufferedChunks: ws._receiver._maxBufferedChunks,
    inflate: ws._extensions['permessage-deflate']?._maxPayload,
  }
}

function cappedLimits() {
  return { payload: PRE_AUTH_MAX_FRAME_BYTES, fragments: PRE_AUTH_MAX_FRAMES_PER_WINDOW, bufferedChunks: PRE_AUTH_MAX_BUFFERED_CHUNKS, inflate: PRE_AUTH_MAX_FRAME_BYTES }
}

function generalLimits(server) {
  return { payload: server.wss.options.maxPayload, fragments: server.wss.options.maxFragments, bufferedChunks: server.wss.options.maxBufferedChunks, inflate: server.wss.options.maxPayload }
}

function observeLimitWrites(ws) {
  const writes = []
  for (const [target, key] of [[ws._receiver, '_maxPayload'], [ws._receiver, '_maxFragments'], [ws._receiver, '_maxBufferedChunks'], [ws._extensions['permessage-deflate'], '_maxPayload']]) {
    let value = target[key]
    Object.defineProperty(target, key, {
      configurable: true,
      get: () => value,
      set(next) { writes.push({ key, value: next }); value = next },
    })
  }
  return writes
}

/** A masked client frame (zero mask key, so the payload is written as is). */
function maskedFrame(opcode, payload, { rsv1 = false } = {}) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | (rsv1 ? 0x40 : 0) | opcode
  return Buffer.concat([header, Buffer.alloc(4), payload])
}

/** A permessage-deflate text frame that a context-keeping inflater accepts repeatedly. */
function compressedFrame(text) {
  const deflated = deflateRawSync(Buffer.from(text), { finishFlush: zlibConstants.Z_SYNC_FLUSH })
  return maskedFrame(0x1, deflated.subarray(0, deflated.length - 4), { rsv1: true })
}

async function within(promise, ms, fallback) {
  let timer
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

describe('frames before authentication are bounded', () => {
  let server
  let pairingManager
  const sockets = []
  const rawSockets = []
  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate()
    for (const socket of rawSockets.splice(0)) socket.destroy()
    if (server) { server.close(); server = null }
    if (pairingManager) { pairingManager.destroy(); pairingManager = null }
  })
  async function connect(port, opts) {
    const ws = await open(port, opts)
    sockets.push(ws)
    return ws
  }
  // A raw TCP client that completes the upgrade and then only writes what the
  // test gives it; it reads and discards everything the server sends.
  async function rawUpgrade(port, { deflate = true } = {}) {
    const socket = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true })
    rawSockets.push(socket)
    socket.on('error', () => {})
    const upgraded = new Promise((resolve, reject) => {
      let response = ''
      socket.on('data', function onData(data) {
        response += data.toString()
        if (!response.includes('\r\n\r\n')) return
        socket.removeListener('data', onData)
        socket.on('data', () => {})
        resolve(response.startsWith('HTTP/1.1 101 '))
      })
      socket.once('error', reject)
    })
    const extra = deflate
      ? 'Sec-WebSocket-Extensions: permessage-deflate\r\nCF-Connecting-IP: 203.0.113.7\r\n'
      : ''
    socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`)
    assert.equal(await within(upgraded, 1500, false), true, 'upgrade completed')
    return socket
  }

  it('closes an over-size frame, including one that inflates from a small compressed frame', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port, viaTunnel)
    assert.match(ws.extensions, /permessage-deflate/, 'the compressed path is the one under test')
    ws.send(JSON.stringify({ type: 'noop', pad: 'a'.repeat(2 * 1024 * 1024) }))
    assert.equal(await closeCode(ws), 1009)
  })

  it('caps the receiver before login and lifts the cap after login', async () => {
    let port
    ;({ server, port } = await startServer())
    const serverSide = () => [...server.wss.clients][0]
    const ws = await connect(port, viaTunnel)
    assert.equal(serverSide()._receiver._maxPayload, PRE_AUTH_MAX_FRAME_BYTES, 'receiver cap before login (also guards the ws internals this relies on)')
    assert.deepEqual(limits(serverSide()), cappedLimits(), 'all ws limit fields have the expected direct shape')
    const ok = authOk(ws)
    ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
    await ok
    assert.equal(serverSide()._receiver._maxPayload, server.wss.options.maxPayload, 'general limit restored after login')
    assert.deepEqual(limits(serverSide()), generalLimits(server))
  })

  for (const general of [512, 2048, 0]) {
    it(`caps buffered chunks before login and restores the previous ${general} after login`, async () => {
      let port
      ;({ server, port } = await startServer())
      server.wss.options.maxBufferedChunks = general
      const ws = await connect(port, viaTunnel)
      const peer = [...server.wss.clients][0]
      assert.equal(peer._receiver._maxBufferedChunks, general > 0 ? Math.min(PRE_AUTH_MAX_BUFFERED_CHUNKS, general) : PRE_AUTH_MAX_BUFFERED_CHUNKS)
      const ok = authOk(ws)
      ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
      await ok
      assert.equal(peer._receiver._maxBufferedChunks, general)
    })
  }

  // A ws client that leaves the server's closing handshake unanswered.
  async function connectWithoutCloseReply(port) {
    const ws = await connect(port, viaTunnel)
    ws._receiver.removeAllListeners('conclude')
    return ws
  }

  for (const [name, message] of [
    ['failed auth', { type: 'auth', token: 'wrong-token' }],
    ['invalid auth', { type: 'auth' }],
    ['rate-limited auth', { type: 'auth', token: 'test-token' }],
    ['failed pairing', { type: 'pair', pairingId: 'missing-pairing' }],
    ['invalid pairing', { type: 'pair' }],
    ['invalid pair request', { type: 'pair_request' }],
  ]) {
    it(`ends the unanswered close after ${name} within the grace period`, async () => {
      let port
      ;({ server, port } = await startServer())
      if (name === 'rate-limited auth') {
        server._authFailures.set('203.0.113.7', { count: 5, firstFailure: Date.now(), blockedUntil: Date.now() + 10_000 })
      }
      const ws = await connectWithoutCloseReply(port)
      const peer = [...server.wss.clients][0]
      const closed = new Promise(resolve => peer.once('close', () => resolve(true)))
      ws.send(JSON.stringify(message))
      await waitFor(() => peer.readyState === WebSocket.CLOSING, { label: 'close started' })
      assert.equal(await within(closed, PRE_AUTH_CLOSE_GRACE_MS + 1200, false), true, 'server socket closed within the grace period')
      assert.equal(server.clients.has(peer), false)
    })
  }

  it('ends the unanswered close after the auth timeout within the grace period', async () => {
    let port
    ;({ server, port } = await startServer())
    server._authTimeoutMs = 200
    const ws = await connectWithoutCloseReply(port)
    const failed = new Promise(resolve => ws.on('message', d => { if (JSON.parse(d.toString()).type === 'auth_fail') resolve(true) }))
    const peer = [...server.wss.clients][0]
    const closed = new Promise(resolve => peer.once('close', () => resolve(true)))
    await waitFor(() => peer.readyState === WebSocket.CLOSING, { label: 'auth timeout close started' })
    assert.equal(await within(failed, 1000, false), true, 'the timeout is reported to the client')
    assert.equal(await within(closed, PRE_AUTH_CLOSE_GRACE_MS + 1200, false), true, 'server socket closed within the grace period')
  })

  it('completes a close the client answers without waiting for the grace period', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port, viaTunnel)
    const started = performance.now()
    ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }))
    assert.equal(await closeCode(ws, 1500), 1005)
    assert.ok(performance.now() - started < PRE_AUTH_CLOSE_GRACE_MS, 'clean handshake finished before the grace period')
  })

  for (const event of ['message', 'ping', 'pong']) {
    it(`drops the socket on a ${event} while a pre-login close is in progress`, async () => {
      let port
      ;({ server, port } = await startServer())
      await connectWithoutCloseReply(port)
      const peer = [...server.wss.clients][0]
      let handled = 0
      const handleMessage = server._handleMessage
      server._handleMessage = function (...args) { handled++; return handleMessage.apply(this, args) }
      peer.close(1008, 'closing')
      let terminated = 0
      const terminate = peer.terminate.bind(peer)
      peer.terminate = () => { terminated++; terminate() }
      peer.emit(event, Buffer.from(JSON.stringify({ type: 'auth', token: 'test-token' })))
      assert.equal(terminated, 1, 'the frame drops the socket at once')
      assert.equal(handled, 0, 'the frame is not handled')
    })
  }

  it('refuses input already read once a frame drops a closing pre-login socket', async () => {
    let port
    ;({ server, port } = await startServer())
    await connect(port, viaTunnel)
    const peer = [...server.wss.clients][0]
    peer.close(1008, 'closing')
    assert.deepEqual(limits(peer), cappedLimits(), 'a close alone leaves the caps as they were')
    peer._receiver._buffers.push(Buffer.from([0x81]))
    peer._receiver._bufferedBytes = 1
    peer.emit('ping', Buffer.alloc(0))
    assert.equal(peer._receiver._maxPayload, 1)
    assert.equal(peer._extensions['permessage-deflate']._maxPayload, 1)
    assert.equal(peer._receiver._buffers.length, 0, 'unparsed input discarded')
    assert.equal(peer._receiver._bufferedBytes, 0)
    assert.equal(peer._receiver._opcode, 0x08, 'receiver discards further writes as after a close frame')
  })

  // A message that inflates to about 60 KB from about 100 compressed bytes.
  const inflatingFrame = compressedFrame(JSON.stringify({ type: 'noop', pad: 'a'.repeat(60_000) }))

  for (const reason of ['failed auth', 'auth timeout', 'frame allowance']) {
    it(`handles at most one compressed message streamed into the close after ${reason}`, async () => {
      let port
      ;({ server, port } = await startServer())
      if (reason === 'auth timeout') server._authTimeoutMs = 200
      const socket = await rawUpgrade(port)
      const peer = [...server.wss.clients][0]
      let messages = 0
      let inflations = 0
      peer.on('message', () => { messages++ })
      const extension = peer._extensions['permessage-deflate']
      assert.ok(extension, 'deflate negotiated')
      const decompress = extension.decompress
      extension.decompress = function (...args) { inflations++; return decompress.apply(this, args) }
      let gone = false
      const closed = new Promise(resolve => peer.once('close', () => { gone = true; resolve(true) }))
      if (reason === 'failed auth') socket.write(maskedFrame(0x1, Buffer.from(JSON.stringify({ type: 'auth', token: 'wrong-token' }))))
      if (reason === 'frame allowance') {
        for (let i = 0; i <= PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) socket.write(maskedFrame(0x1, Buffer.from('{}')))
      }
      await waitFor(() => peer.readyState === WebSocket.CLOSING, { label: 'close started' })
      const before = { messages, inflations }
      const started = performance.now()
      let written = 0
      while (!gone && !socket.destroyed && performance.now() - started < 3000) {
        written++
        if (!socket.write(inflatingFrame)) await new Promise(resolve => setTimeout(resolve, 1))
        else if (written % 64 === 0) await new Promise(resolve => setImmediate(resolve))
      }
      assert.equal(await within(closed, PRE_AUTH_CLOSE_GRACE_MS + 1200, false), true, 'server socket closed within the grace period')
      assert.ok(performance.now() - started <= PRE_AUTH_CLOSE_GRACE_MS + 1200, 'bounded while frames keep arriving')
      assert.ok(messages - before.messages <= 1, `at most one further message delivered (${messages - before.messages} of ${written} written)`)
      assert.ok(inflations - before.inflations <= 2, `at most two further inflations started (${inflations - before.inflations} of ${written} written)`)
      assert.equal(server.clients.has(peer), false)
    })
  }

  for (const [name, bulk] of [
    ['empty compressed messages', () => Buffer.concat(Array.from({ length: 20_000 }, () => compressedFrame('')))],
    ['empty and one-byte frames and empty pings', () => Buffer.concat(Array.from({ length: 20_000 }, (_, i) =>
      i % 3 === 0 ? maskedFrame(0x1, Buffer.alloc(0)) : i % 3 === 1 ? maskedFrame(0x1, Buffer.from('1')) : maskedFrame(0x9, Buffer.alloc(0))))],
  ]) {
    it(`handles at most a few of thousands of ${name} read behind a failed auth`, async () => {
      let port
      ;({ server, port } = await startServer())
      const socket = await rawUpgrade(port)
      const peer = [...server.wss.clients][0]
      let events = 0
      let inflations = 0
      let closeStartedAt = 0
      const count = () => { if (peer.readyState !== WebSocket.OPEN) events++ }
      peer.on('message', count)
      peer.on('ping', count)
      peer.on('pong', count)
      const extension = peer._extensions['permessage-deflate']
      const decompress = extension.decompress
      extension.decompress = function (...args) {
        if (peer.readyState !== WebSocket.OPEN) inflations++
        return decompress.apply(this, args)
      }
      const startClose = peer.close
      peer.close = function (...args) { closeStartedAt ||= performance.now(); return startClose.apply(this, args) }
      const closed = new Promise(resolve => peer.once('close', () => resolve(performance.now())))
      socket.write(Buffer.concat([maskedFrame(0x1, Buffer.from(JSON.stringify({ type: 'auth', token: 'wrong-token' }))), bulk()]))
      const closedAt = await within(closed, PRE_AUTH_CLOSE_GRACE_MS + 1200, false)
      assert.notEqual(closedAt, false, 'server socket closed')
      assert.ok(closeStartedAt > 0, 'the failed auth started a close')
      assert.ok(closedAt - closeStartedAt < PRE_AUTH_CLOSE_GRACE_MS, `dropped before the grace period ran out (${Math.round(closedAt - closeStartedAt)} ms)`)
      assert.ok(events <= 2, `at most the auth and one more frame handled once the close began (${events})`)
      assert.ok(inflations <= 2, `at most two inflations started after the close began (${inflations})`)
      assert.equal(server.clients.has(peer), false)
    })
  }

  it('leaves the close of a connection that logged in and was then ended as it was', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port)
    const received = []
    ws.on('message', d => { received.push(JSON.parse(d.toString()).type) })
    const ok = authOk(ws)
    ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
    await ok
    const peer = [...server.wss.clients][0]
    // A send backlog the client is not reading yet, below the eviction threshold.
    ws._socket.pause()
    const filler = JSON.stringify({ type: 'filler', pad: 'a'.repeat(64 * 1024) })
    for (let i = 0; i < 2000 && peer.bufferedAmount < 256 * 1024; i++) peer.send(filler)
    assert.ok(peer.bufferedAmount >= 256 * 1024, `backlog built (${peer.bufferedAmount} bytes)`)
    let terminated = 0
    const terminate = peer.terminate.bind(peer)
    peer.terminate = () => { terminated++; terminate() }
    server._endCredentialConnection(peer, server.clients.get(peer), 'revoked')
    assert.equal(peer.readyState, WebSocket.CLOSING)
    ws.send(JSON.stringify({ type: 'ping' }))
    await new Promise(resolve => setTimeout(resolve, PRE_AUTH_CLOSE_GRACE_MS + 500))
    assert.equal(terminated, 0, 'not dropped by a frame or a grace period')
    assert.equal(peer.readyState, WebSocket.CLOSING, 'still closing, waiting for the client')
    ws._socket.resume()
    assert.equal(await closeCode(ws, 5000), WS_CLOSE_CREDENTIAL_INVALID)
    assert.ok(received.includes('credential_invalidated'), 'the notice queued behind the backlog arrives')
  })

  it('draws the size line exactly at the limit', async () => {
    let port
    ;({ server, port } = await startServer())
    const atLimit = await connect(port)
    atLimit.send(frameOfSize(PRE_AUTH_MAX_FRAME_BYTES))
    assert.equal(await closeCode(atLimit, 400), 'open')
    const over = await connect(port)
    over.send(frameOfSize(PRE_AUTH_MAX_FRAME_BYTES + 1))
    assert.equal(await closeCode(over), 1009)
  })

  it('draws the frame-count line exactly at the allowance', async () => {
    let port
    ;({ server, port } = await startServer())
    const atLimit = await connect(port)
    for (let i = 0; i < PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) atLimit.send(JSON.stringify({ type: 'noop', i }))
    assert.equal(await closeCode(atLimit, 400), 'open')
    const over = await connect(port)
    for (let i = 0; i < PRE_AUTH_MAX_FRAMES_PER_WINDOW + 1; i++) over.send(JSON.stringify({ type: 'noop', i }))
    assert.equal(await closeCode(over), 1008)
  })

  it('counts protocol ping frames against the same allowance', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port)
    for (let i = 0; i < PRE_AUTH_MAX_FRAMES_PER_WINDOW + 5; i++) ws.ping()
    assert.equal(await closeCode(ws), 1008)
  })

  it('closes a connection that sends more frames than the allowance', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port)
    for (let i = 0; i < 60; i++) ws.send(JSON.stringify({ type: 'noop', i }))
    assert.equal(await closeCode(ws), 1008)
  })

  it('still accepts a normal login, including a large history-cursor map', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port, viaTunnel)
    const ok = authOk(ws)
    const historyCursors = {}
    for (let i = 0; i < 64; i++) historyCursors[`session-${String(i).padStart(30, '0')}`] = i
    ws.send(JSON.stringify({ type: 'auth', token: 'test-token', deviceInfo: { deviceName: 'phone', platform: 'ios' }, historyCursors }))
    await ok
    assert.equal(await closeCode(ws, 300), 'open')
  })

  it('keeps a connection that sends only an occasional heartbeat before login', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port)
    for (let i = 0; i < 5; i++) {
      ws.send(JSON.stringify({ type: 'ping' }))
      await new Promise((r) => setTimeout(r, 120))
    }
    assert.equal(await closeCode(ws, 200), 'open')
  })

  it('does not apply the pre-login limits after login', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port)
    const ok = authOk(ws)
    ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
    await ok
    for (let i = 0; i < 60; i++) ws.send(JSON.stringify({ type: 'ping' }))
    ws.send(JSON.stringify({ type: 'ping', pad: 'a'.repeat(300 * 1024) }))
    assert.equal(await closeCode(ws, 500), 'open')
    // The general payload limit is back after login: a large frame is still accepted.
    ws.send(JSON.stringify({ type: 'ping', pad: 'a'.repeat(1024 * 1024) }))
    assert.equal(await closeCode(ws, 500), 'open')
  })

  it('bounds inflation before login at the receiver cap', async () => {
    let port
    ;({ server, port } = await startServer())
    const ws = await connect(port, viaTunnel)
    const peer = [...server.wss.clients][0]
    const extension = peer._extensions['permessage-deflate']
    assert.ok(extension, 'deflate negotiated')
    let inflateLimit
    let inflatedBytes = 0
    const decompress = extension._decompress
    extension._decompress = function (...args) {
      inflateLimit = this._maxPayload
      const result = decompress.apply(this, args)
      this._inflate.on('data', chunk => { inflatedBytes += chunk.length })
      return result
    }
    ws.send(frameOfSize(2 * 1024 * 1024), { compress: true })
    assert.equal(await closeCode(ws), 1009)
    assert.equal(inflateLimit, PRE_AUTH_MAX_FRAME_BYTES, 'inflater uses the pre-login limit')
    assert.ok(inflatedBytes > 0, 'inflation was observed')
    assert.ok(inflatedBytes <= PRE_AUTH_MAX_FRAME_BYTES + 16 * 1024, `inflation stopped at a chunk boundary (${inflatedBytes} bytes)`)
  })

  it('terminates a pre-login receiver close within the grace period', async () => {
    let port
    ;({ server, port } = await startServer())
    const socket = await rawUpgrade(port, { deflate: false })
    const ended = new Promise(resolve => socket.once('end', () => resolve(true)))
    const peer = [...server.wss.clients][0]
    const closed = new Promise(resolve => peer.once('close', () => resolve(true)))
    let receiverError
    peer.once('error', err => { receiverError = err })
    const header = Buffer.alloc(14)
    header[0] = 0x81
    header[1] = 0xff
    header.writeBigUInt64BE(BigInt(PRE_AUTH_MAX_FRAME_BYTES + 1), 2)
    const started = performance.now()
    socket.write(header)
    // Drain the server close without replying or ending the TCP connection.
    assert.deepEqual(await within(Promise.all([ended, closed]), 2200, false), [true, true], 'server socket closed within 1s plus 1200ms margin')
    assert.equal(receiverError?.code, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
    assert.ok(performance.now() - started <= 2200, 'bounded closing handshake')
  })

  for (const compress of [false, true]) {
    it(`allows ${PRE_AUTH_MAX_FRAMES_PER_WINDOW} fragments and closes the next fragment (compress=${compress})`, async () => {
      let port
      ;({ server, port } = await startServer())
      const atLimit = await connect(port, viaTunnel)
      for (let i = 0; i < PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) {
        atLimit.send(' ', { fin: i === PRE_AUTH_MAX_FRAMES_PER_WINDOW - 1, compress })
      }
      assert.equal(await closeCode(atLimit, 200), 'open')
      const over = await connect(port, viaTunnel)
      for (let i = 0; i <= PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) {
        over.send('', { fin: false, compress })
      }
      assert.equal(await closeCode(over), 1008, 'fragment allowance applies before completion, including empty fragments')
    })
  }

  for (const pairing of [false, true]) {
    it(`restores configured limits exactly once after ${pairing ? 'pairing' : 'login'}`, async () => {
      let port
      pairingManager = new PairingManager()
      ;({ server, port } = await startServer({ maxPayload: 3 * 1024 * 1024, pairingManager }))
      const ws = await connect(port, viaTunnel)
      const peer = [...server.wss.clients][0]
      const writes = observeLimitWrites(peer)
      let messages = 0
      peer.on('message', () => { messages++ })
      const ok = authOk(ws)
      ws.send(JSON.stringify(pairing ? { type: 'pair', pairingId: pairingManager.currentPairingId } : { type: 'auth', token: 'test-token' }))
      await ok
      assert.deepEqual(limits(peer), generalLimits(server))
      assert.equal(writes.length, 4, 'each limit restored once')
      ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
      ws.send(JSON.stringify({ type: 'ping' }))
      await waitFor(() => messages === 3, { label: 'login and subsequent messages received' })
      assert.equal(await closeCode(ws, 200), 'open')
      assert.equal(writes.length, 4, 'subsequent messages leave limits alone')
    })
  }

  for (const [name, message] of [
    ['failed auth', { type: 'auth', token: 'wrong-token' }],
    ['failed pairing', { type: 'pair', pairingId: 'missing-pairing' }],
    ['pending pair_request', { type: 'pair_request', requestId: 'request-1', deviceName: 'phone' }],
    ['pre-login key exchange', { type: 'key_exchange', publicKey: 'unused', salt: 'unused' }],
  ]) {
    it(`keeps all caps during ${name}`, async () => {
      let port
      pairingManager = new PairingManager()
      ;({ server, port } = await startServer({ pairingManager }))
      const ws = await connect(port, viaTunnel)
      const peer = [...server.wss.clients][0]
      const client = server.clients.get(peer)
      const writes = observeLimitWrites(peer)
      const handled = new Promise(resolve => peer.once('message', resolve))
      ws.send(JSON.stringify(message))
      assert.notEqual(await within(handled, 1500, false), false, 'message handled')
      assert.equal(client.authenticated, false)
      assert.deepEqual(limits(peer), cappedLimits())
      assert.equal(writes.length, 0, 'no restore before authentication')
      if (message.type === 'pair_request') assert.equal(server._pairRequesters.get(message.requestId), peer)
    })
  }

  it('never caps a connection when authentication is disabled', async () => {
    let port
    ;({ server, port } = await startServer({ authRequired: false, maxPayload: 2 * 1024 * 1024 }))
    const observed = []
    server.wss.prependListener('connection', ws => observed.push(observeLimitWrites(ws)))
    const ws = await connect(port, viaTunnel)
    const peer = [...server.wss.clients][0]
    assert.deepEqual(limits(peer), generalLimits(server))
    ws.send(frameOfSize(1024 * 1024), { compress: true })
    for (let i = 0; i <= PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) ws.ping()
    assert.equal(await closeCode(ws, 250), 'open')
    assert.equal(observed[0].length, 0, 'no temporary caps or restoration')
  })

  it('accepts consecutive login and large compressed messages with general fragment limits', async () => {
    let port
    ;({ server, port } = await startServer({ maxPayload: 3 * 1024 * 1024 }))
    const ws = await connect(port, viaTunnel)
    const peer = [...server.wss.clients][0]
    let messages = 0
    peer.on('message', () => { messages++ })
    const ok = authOk(ws)
    ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
    ws.send(frameOfSize(1024 * 1024), { compress: true })
    ws.send(frameOfSize(2 * 1024 * 1024), { compress: true })
    for (let i = 0; i <= PRE_AUTH_MAX_FRAMES_PER_WINDOW; i++) {
      ws.send(' ', { fin: i === PRE_AUTH_MAX_FRAMES_PER_WINDOW, compress: false })
    }
    await ok
    await waitFor(() => messages === 4, { timeoutMs: 2000, label: 'all post-login messages received' })
    assert.deepEqual(limits(peer), generalLimits(server))
    assert.equal(await closeCode(ws, 200), 'open')
  })

  for (const missing of ['receiver', 'payload', 'fragments', 'buffered chunks', 'unread input', 'inflate']) {
    it(`warns once with the ws version when ${missing} limits are unavailable and keeps message checks`, async () => {
      let port
      ;({ server, port } = await startServer())
      const warnings = []
      const listener = entry => { if (entry.level === 'warn') warnings.push(entry.message) }
      addLogListener(listener)
      // Temporarily present a changed shape during connection setup, retaining
      // working ws internals for delivery and teardown of the test connections.
      const restore = new WeakMap()
      server.wss.prependListener('connection', ws => {
        const target = missing === 'receiver' ? ws : missing === 'inflate' ? ws._extensions['permessage-deflate'] : ws._receiver
        const key = missing === 'receiver' ? '_receiver' : missing === 'fragments' ? '_maxFragments' : missing === 'buffered chunks' ? '_maxBufferedChunks' : missing === 'unread input' ? '_buffers' : '_maxPayload'
        const value = target[key]
        delete target[key]
        restore.set(ws, () => { target[key] = value })
      })
      server.wss.on('connection', ws => restore.get(ws)())
      try {
        for (let i = 0; i < 2; i++) {
          const ws = await connect(port, viaTunnel)
          const peer = [...server.wss.clients].find(candidate => candidate.readyState === WebSocket.OPEN)
          assert.equal(server.clients.get(peer).authenticated, false)
          // Exercise the message-level fallback even if another internal limit
          // could reject the payload first.
          peer.emit('message', Buffer.from(frameOfSize(PRE_AUTH_MAX_FRAME_BYTES + 1)))
          assert.equal(await closeCode(ws), 1009)
        }
        const visible = warnings.filter(message => message.includes(`ws ${wsVersion}`))
        assert.equal(visible.length, 1, 'one visible compatibility warning per server')
        assert.ok(/pre.login|pre.auth/.test(visible[0]), 'warning identifies the affected limits')
      } finally {
        removeLogListener(listener)
      }
    })
  }
})
