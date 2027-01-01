/**
 * #9663: config operations can wait for consent longer than the dashboard's
 * 15-second reply window. Pin the existing permission payload/lifecycle that
 * lets the dashboard distinguish that wait from an unresponsive daemon.
 * Only the process handshake is stubbed; config writes, trust, fleet mutation,
 * permission events and handler acknowledgements use production paths.
 */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeByokSession } from '../src/byok-session.js'
import { MCPFleet } from '../src/byok-mcp-fleet.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { nsCtx } from './test-helpers.js'

const QUIET = { info() {}, warn() {}, error() {}, debug() {} }

for (const op of ['add', 'remove']) {
  for (const decision of ['allow', 'deny']) {
    it(`#9663 ${op}: ${decision} after 25 seconds reports the operation result`, { timeout: 5000 }, async (t) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-mcp-wait-')))
      const configPath = join(dir, 'claude.json')
      const previousTrustPath = process.env.CHROXY_MCP_TRUST_PATH
      process.env.CHROXY_MCP_TRUST_PATH = join(dir, 'trust.json')
      const definition = (tag) => ({ command: 'node', args: [`${tag}.js`] })
      writeFileSync(configPath, JSON.stringify(op === 'remove' ? {
        mcpServers: { epsilon: definition('user') },
        projects: { [dir]: { mcpServers: { epsilon: definition('project') } } },
      } : { mcpServers: {} }))
      const session = new ClaudeByokSession({ cwd: dir, mcpConfigPath: configPath })
      t.after(async () => {
        t.mock.timers.reset()
        await session.destroy()
        if (previousTrustPath === undefined) delete process.env.CHROXY_MCP_TRUST_PATH
        else process.env.CHROXY_MCP_TRUST_PATH = previousTrustPath
        rmSync(dir, { recursive: true, force: true })
      })
      const fleet = new MCPFleet(session._mcpServerConfigs, {
        log: QUIET, permissionManager: session._permissions,
        trustStorePath: process.env.CHROXY_MCP_TRUST_PATH,
      })
      const makeClient = fleet._makeClient.bind(fleet)
      fleet._makeClient = (cfg) => {
        const client = makeClient(cfg)
        client._spawnAndHandshake = () => client._setState('ready')
        return client
      }
      session._mcpFleet = fleet
      session._processReady = true
      fleet.on('state', session._onMcpClientState)
      const broadcasts = []
      const resolutions = []
      const sent = []
      session.on('mcp_servers', (payload) => broadcasts.push(payload))
      session.on('permission_resolved', (payload) => resolutions.push(payload))
      const ctx = nsCtx({
        sessionManager: {
          getSession: (id) => id === 's1' ? { session } : null,
          serializeState() {},
        },
        send: (_ws, payload) => sent.push(payload),
        broadcast() {}, broadcastToSession() {},
      })
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const asked = once(session, 'permission_request')
      const requestId = `${op}-epsilon`
      let completed = false
      const operation = settingsHandlers[`${op}_mcp_server`](
        { readyState: 1 }, { id: 'c1', activeSessionId: 's1', isPrimaryToken: true },
        { type: `${op}_mcp_server`, name: 'epsilon', scope: op === 'add' ? 'user' : 'project',
          config: definition('user'), requestId }, ctx,
      ).then(() => { completed = true })
      const [prompt] = await asked
      assert.equal(prompt.tool, 'mcp_spawn')
      assert.equal(prompt.input.mcpServer.name, 'epsilon')
      assert.ok(prompt.remainingMs > 25_000, 'the prompt outlives the client reply window')
      t.mock.timers.tick(25_000)
      assert.equal(completed, false, 'the operation still waits for this trust decision')
      assert.equal(sent.length, 0, 'no failure is sent while waiting for consent')
      if (op === 'add') {
        assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).mcpServers, {}, 'no write before consent')
      }
      session.respondToPermission(prompt.requestId, decision)
      await operation
      assert.equal(resolutions.length, 1)
      assert.equal(resolutions[0].requestId, prompt.requestId)
      assert.equal(resolutions[0].decision, decision)
      if (op === 'add' && decision === 'deny') {
        assert.equal(sent[0].code, 'MCP_SERVER_ADD_TRUST_DENIED')
        assert.equal(sent[0].requestId, requestId)
        assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).mcpServers, {})
      } else {
        const row = broadcasts.at(-1).servers.find((server) => server.name === 'epsilon')
        assert.equal(row.scope, 'user')
        assert.equal(row.status, decision === 'allow' ? 'connected' : 'failed')
        if (op === 'remove') {
          assert.equal(sent[0].type, 'mcp_servers')
          assert.equal(sent[0].requestId, requestId)
          assert.equal(sent[0].servers[0].scope, 'user')
        } else {
          assert.deepEqual(sent, [{ type: 'mcp_servers', sessionId: 's1', requestId, servers: [row] }])
        }
      }
    })
  }
}
