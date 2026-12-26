import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { WsServer as _WsServer, preAuthSource, resolvePendingConnectionsPerSource } from '../src/ws-server.js'
import { validateConfig, DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE } from '../src/config.js'
import { createMockSession } from './test-helpers.js'
import { setLogListener, addLogListener, removeLogListener } from '../src/logger.js'

/**
 * Connections that have not authenticated are limited per source as well as
 * globally: one source cannot hold every pre-auth slot, and remote peers cannot
 * use up the slots local connections (loopback, no proxy header) need.
 * Remote peers are modelled the way the tunnel delivers them: a loopback socket
 * carrying the client address in CF-Connecting-IP.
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

const viaTunnel = (ip) => ({ headers: { 'cf-connecting-ip': ip } })

/** Open a connection; resolves 'open', or the HTTP status of a refused upgrade. */
function connect(port, opts) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, opts)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ws, outcome: 'timeout' }), 3000)
    ws.once('open', () => { clearTimeout(timer); resolve({ ws, outcome: 'open' }) })
    ws.once('unexpected-response', (_req, res) => { clearTimeout(timer); resolve({ ws, outcome: res.statusCode }) })
    ws.once('error', () => { clearTimeout(timer); resolve({ ws, outcome: 'error' }) })
  })
}

/** Resolves on auth_ok; rejects after a bounded wait. */
function authOk(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no auth_ok within 3000ms')), 3000)
    ws.on('message', (d) => {
      if (JSON.parse(d.toString()).type === 'auth_ok') { clearTimeout(timer); resolve() }
    })
  })
}

describe('pre-auth connections are limited per source', () => {
  let server
  const sockets = []
  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate()
    if (server) { server.close(); server = null }
  })
  async function open(port, opts) {
    const r = await connect(port, opts)
    sockets.push(r.ws)
    return r.outcome
  }

  it('a source at its share is refused while another source is admitted', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 20, maxPendingConnectionsPerSource: 2 }))
    assert.equal(await open(port, viaTunnel('203.0.113.7')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.7')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.7')), 503)
    assert.equal(await open(port, viaTunnel('198.51.100.9')), 'open')
  })

  it('the global cap still applies across sources', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 3, maxPendingConnectionsPerSource: 2 }))
    assert.equal(await open(port, viaTunnel('203.0.113.1')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.1')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.2')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.3')), 503)
  })

  it('a direct loopback peer is admitted while remote peers fill the global cap', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 2, maxPendingConnectionsPerSource: 2 }))
    assert.equal(await open(port, viaTunnel('203.0.113.1')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.2')), 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.3')), 503)
    assert.equal(await open(port), 'open')
  })

  it('direct loopback peers share one source', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 20, maxPendingConnectionsPerSource: 2 }))
    assert.equal(await open(port), 'open')
    assert.equal(await open(port), 'open')
    assert.equal(await open(port), 503)
  })

  it('an authenticated connection frees its source\'s slot', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 20, maxPendingConnectionsPerSource: 1 }))
    const first = await connect(port, viaTunnel('203.0.113.7'))
    sockets.push(first.ws)
    assert.equal(first.outcome, 'open')
    assert.equal(await open(port, viaTunnel('203.0.113.7')), 503, 'the source is at its share before it authenticates')
    first.ws.send(JSON.stringify({ type: 'auth', token: 'test-token' }))
    await authOk(first.ws)
    assert.equal(await open(port, viaTunnel('203.0.113.7')), 'open')
  })

  it('a forwarded source value cannot name the local bucket', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 20, maxPendingConnectionsPerSource: 1 }))
    // The one local slot is taken.
    assert.equal(await open(port), 'open')
    assert.equal(await open(port), 503)
    // Tunnelled requests whose forwarded address is spelled like a local key
    // are their own peer sources: they neither share nor use the local slot.
    for (const value of ['local', 'direct-loopback']) {
      assert.equal(await open(port, viaTunnel(value)), 'open', value)
    }
  })

  it('a forwarded source value that looks local still counts toward the global cap', async () => {
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 1, maxPendingConnectionsPerSource: 5 }))
    assert.equal(await open(port, viaTunnel('203.0.113.1')), 'open')
    for (const value of ['local', 'direct-loopback']) {
      assert.equal(await open(port, viaTunnel(value)), 503, value)
    }
    assert.equal(await open(port), 'open', 'a local connection is still admitted')
  })

  it('refused upgrades are logged at most once per interval', async () => {
    const lines = []
    let port
    ;({ server, port } = await startServer({ maxPendingConnections: 20, maxPendingConnectionsPerSource: 1 }))
    const listener = (entry) => { if (/rejecting upgrade/.test(entry?.message ?? '')) lines.push(entry.message) }
    addLogListener(listener)
    try {
      assert.equal(await open(port, viaTunnel('203.0.113.7')), 'open')
      for (let i = 0; i < 4; i++) assert.equal(await open(port, viaTunnel('203.0.113.7')), 503)
    } finally {
      removeLogListener(listener)
    }
    assert.equal(lines.length, 1, lines.join('\n'))
  })
})

describe('preAuthSource', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers })
  it('loopback peers with no proxy header are local and share one key', () => {
    assert.deepEqual(preAuthSource(req('127.0.0.1')), { local: true, key: 'local' })
    assert.deepEqual(preAuthSource(req('::1')), { local: true, key: 'local' })
  })
  it('a tunnelled request is a peer keyed by the address Cloudflare reports', () => {
    assert.deepEqual(preAuthSource(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7', 'cf-ray': 'x' })), { local: false, key: 'peer:203.0.113.7' })
  })
  it('a forwarded value spelled like the local key stays a peer', () => {
    for (const value of ['local', 'direct-loopback']) {
      assert.deepEqual(preAuthSource(req('127.0.0.1', { 'cf-connecting-ip': value })), { local: false, key: `peer:${value}` })
    }
  })
  it('a direct remote peer is keyed by its socket address, not a forwarded header', () => {
    assert.deepEqual(preAuthSource(req('192.168.1.20', { 'x-forwarded-for': '203.0.113.7' })), { local: false, key: 'peer:192.168.1.20' })
  })
})

describe('maxPendingConnectionsPerSource config', () => {
  const warnsFor = (value) => validateConfig({ maxPendingConnectionsPerSource: value }).warnings
    .some((w) => w.startsWith("Invalid value for 'maxPendingConnectionsPerSource'"))

  it('defaults to a share below the global cap', () => {
    assert.ok(DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE >= 1 && DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE < 20)
  })
  it('accepts whole numbers from 1 to 1000', () => {
    for (const value of [1, 5, 1000]) assert.deepEqual(validateConfig({ maxPendingConnectionsPerSource: value }).warnings, [], String(value))
  })
  it('warns for 0, negatives, values above 1000, Infinity and fractions', () => {
    for (const value of [0, -1, 1001, Infinity, 2.5]) assert.ok(warnsFor(value), String(value))
  })
  it('the server applies only a whole number from 1 to 1000, else the default', () => {
    for (const value of [1, 7, 1000]) assert.equal(resolvePendingConnectionsPerSource(value), value)
    for (const value of [undefined, null, 0, -1, 1001, Infinity, -Infinity, NaN, 2.5, '3']) {
      assert.equal(resolvePendingConnectionsPerSource(value), DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE, String(value))
    }
  })
  it('a WsServer given an out-of-range share admits the default number per source', async () => {
    for (const value of [0, -1, 1001, Infinity, 2.5]) {
      const server = new WsServer({ maxPendingConnectionsPerSource: value })
      try {
        assert.equal(server._maxPendingConnectionsPerSource, DEFAULT_MAX_PENDING_CONNECTIONS_PER_SOURCE, String(value))
      } finally {
        server.close()
      }
    }
  })
})
