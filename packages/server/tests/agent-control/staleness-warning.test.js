/**
 * End to end against a real (test) WsServer: the staleness warning is written
 * once per process across a reconnect, and chroxy_daemon_info carries `adapter`.
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { WsServer as _WsServer } from '../../src/ws-server.js'
import { createAgentControlMcpServer } from '../../src/agent-control/mcp-server.js'
import { createMockSessionManager } from '../test-helpers.js'

class EncryptedWsServer extends _WsServer {
  constructor(opts = {}) {
    super({ localhostBypass: false, ...opts })
  }
}

const TOKEN = 'fixture-token-only'
const STALE = { serverVersion: '0.0.1', commit: 'c'.repeat(40), source: 'bundle' }

describe('adapter staleness (real server)', () => {
  let server
  let realError

  afterEach(() => {
    if (realError) { console.error = realError; realError = null }
    if (server) { try { server.close() } catch { /* already closed */ } server = null }
  })

  async function start() {
    const { manager } = createMockSessionManager([{ id: 'probe-a', name: 'Probe A', cwd: '/tmp', provider: 'claude-cli' }])
    server = new EncryptedWsServer({ port: 0, apiToken: TOKEN, sessionManager: manager, authRequired: true })
    server.start('127.0.0.1')
    await once(server.httpServer, 'listening')
    return server.httpServer.address().port
  }

  function captureStderr() {
    const lines = []
    realError = console.error
    console.error = (...args) => { lines.push(args.join(' ')) }
    return lines
  }

  it('writes ONE warning per process, not per reconnect, with no token/url/host', async () => {
    const port = await start()
    const lines = captureStderr()
    const { clientManager } = createAgentControlMcpServer({ url: `ws://127.0.0.1:${port}`, token: TOKEN, buildInfo: STALE })
    try {
      const first = await clientManager.get()
      await first.close()
      const second = await clientManager.get()
      assert.ok(first !== second, 'a real reconnect happened')
      const warnings = lines.filter((l) => l.includes('WARNING: this agent-control build'))
      assert.equal(warnings.length, 1, lines.join('\n'))
      assert.match(warnings[0], /is behind the daemon it connected to/)
      for (const forbidden of [TOKEN, String(port), '127.0.0.1', 'ws://']) {
        assert.ok(!warnings[0].includes(forbidden), `warning must not contain ${forbidden}`)
      }
    } finally {
      await clientManager.close()
    }
  })

  it('is silent when the adapter is current (same version as the daemon)', async () => {
    const port = await start()
    const lines = captureStderr()
    const daemonVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
    const { clientManager } = createAgentControlMcpServer({
      url: `ws://127.0.0.1:${port}`,
      token: TOKEN,
      buildInfo: { serverVersion: daemonVersion, commit: null, source: 'bundle' },
    })
    try {
      const client = await clientManager.get()
      assert.equal(client.adapterInfo.staleness, 'current')
      assert.equal(lines.filter((l) => l.includes('WARNING: this agent-control build')).length, 0, lines.join('\n'))
    } finally {
      await clientManager.close()
    }
  })

  it('chroxy_daemon_info carries `adapter`, and a token-bearing build identity is redacted', async () => {
    const port = await start()
    captureStderr()
    const leaky = { serverVersion: '0.0.1', commit: `${TOKEN}`, source: 'bundle' }
    const { mcp, clientManager } = createAgentControlMcpServer({ url: `ws://127.0.0.1:${port}`, token: TOKEN, buildInfo: leaky })
    const sdk = new Client({ name: 'adapter-fixture', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await mcp.connect(serverTransport)
      await sdk.connect(clientTransport)
      const info = await sdk.callTool({ name: 'chroxy_daemon_info', arguments: {} })
      assert.equal(info.isError, undefined)
      const { adapter, serverVersion } = info.structuredContent
      assert.equal(adapter.serverVersion, '0.0.1')
      assert.equal(adapter.source, 'bundle')
      assert.equal(adapter.staleness, 'behind')
      assert.ok(serverVersion, 'existing daemon fields are still present')
      assert.ok(!JSON.stringify(info).includes(TOKEN), 'token must not survive in the result')
      const tools = await sdk.listTools()
      assert.match(tools.tools.find((t) => t.name === 'chroxy_daemon_info').description, /adapter/)
    } finally {
      await sdk.close()
      await mcp.close()
      await clientManager.close()
    }
  })
})
