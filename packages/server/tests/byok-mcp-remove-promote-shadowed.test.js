/**
 * #8561 — a server name defined in BOTH the user and the project ("local")
 * scope is held by the live session as its highest-precedence definition (the
 * project one). Removing that in-effect definition must PROMOTE the one it was
 * shadowing (reload from disk, restart in the fleet under its own config, list
 * with its own scope); removing the SHADOWED definition must leave the
 * in-effect one listed and running, untouched.
 *
 * The fleet's clients are inert stubs (no process is spawned); the fleet is
 * driven for real so its stop/start bookkeeping and status snapshot are what
 * the assertions read.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeByokSession } from '../src/byok-session.js'
import { MCPFleet } from '../src/byok-mcp-fleet.js'

const QUIET = { info() {}, warn() {}, error() {}, debug() {} }

describe('#8561 removeMcpServer promotes / preserves across scopes', () => {
  let tmpHome
  let projectCwd
  let configPath

  beforeEach(() => {
    tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-mcp-promote-')))
    projectCwd = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-mcp-promote-cwd-')))
    configPath = join(tmpHome, '.claude.json')
  })

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true })
    rmSync(projectCwd, { recursive: true, force: true })
  })

  const entry = (command, extra = {}) => ({ command, args: [`${command}-arg`], env: { WHO: command }, ...extra })

  const writeConfig = ({ user = {}, local = {}, mcpJson = null } = {}) => {
    writeFileSync(configPath, JSON.stringify({
      mcpServers: user,
      projects: { [projectCwd]: { mcpServers: local } },
    }))
    if (mcpJson) writeFileSync(join(projectCwd, '.mcp.json'), JSON.stringify({ mcpServers: mcpJson }))
  }

  /**
   * A session with a real MCPFleet whose clients are stubs recording their
   * lifecycle. `startState` is the state a newly started stub client lands in.
   */
  function sessionWithStubFleet({ startState = 'ready' } = {}) {
    const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const made = []
    const stub = (cfg) => {
      const client = {
        name: cfg.name,
        cfg,
        state: 'ready',
        tools: [],
        prompts: [],
        resources: [],
        started: false,
        destroyed: false,
        async start() { this.started = true; this.state = startState },
        async destroy() { this.destroyed = true },
      }
      made.push(client)
      return client
    }
    const fleet = new MCPFleet(session._mcpServerConfigs, {
      log: QUIET,
      trustStorePath: join(tmpHome, 'mcp-trust.json'),
      startCapMs: 50,
    })
    fleet._makeClient = stub
    fleet._clients = session._mcpServerConfigs.map(stub)
    session._mcpFleet = fleet
    made.length = 0 // only clients created AFTER setup count
    const initial = fleet._clients.slice()
    return { session, fleet, made, initial }
  }

  const lastEmitted = (emitted) => emitted[emitted.length - 1].servers

  it('removing the in-effect project definition promotes the user one: payload, config and fleet', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made, initial } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))
    assert.equal(session._mcpServerConfigs[0].command, 'local-cmd')

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true, res.error)
    assert.equal(res.found, true)
    // Payload (what the dashboard renders): one entry, scope 'user'.
    const rows = lastEmitted(emitted).filter((s) => s.name === 'both')
    assert.equal(rows.length, 1, 'still listed exactly once')
    assert.equal(rows[0].scope, 'user')
    assert.equal(rows[0].status, 'connected')
    // Session config + metadata carry the user definition with its own config.
    const cfg = session._mcpServerConfigs.find((c) => c.name === 'both')
    assert.equal(cfg.command, 'user-cmd')
    assert.deepEqual(cfg.args, ['user-cmd-arg'])
    assert.deepEqual(cfg.env, { WHO: 'user-cmd' })
    assert.equal(cfg.source, 'user')
    assert.equal(session.mcpServers.find((m) => m.name === 'both').command, 'user-cmd')
    // Fleet: the project client was stopped, and ONE new client started on the user config.
    assert.equal(initial[0].destroyed, true, 'the project definition stopped running')
    assert.equal(made.length, 1)
    assert.equal(made[0].cfg.command, 'user-cmd')
    assert.deepEqual(made[0].cfg.args, ['user-cmd-arg'])
    assert.equal(made[0].started, true, 'the surviving definition was started')
    assert.deepEqual(fleet.getServerStatuses().map((s) => s.name), ['both'])
    // Disk: the user definition is untouched, the project one is gone.
    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))
    assert.equal(onDisk.mcpServers.both.command, 'user-cmd')
    assert.equal(onDisk.projects[projectCwd].mcpServers.both, undefined)
  })

  it('removing the in-effect project definition promotes a repo .mcp.json one (no removable scope claimed)', async () => {
    writeConfig({ local: { both: entry('local-cmd') }, mcpJson: { both: entry('repo-cmd') } })
    const { session, made } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.found, true)
    assert.equal(made.length, 1)
    assert.equal(made[0].cfg.command, 'repo-cmd')
    const row = lastEmitted(emitted).find((s) => s.name === 'both')
    assert.equal('scope' in row, false)
  })

  it('MIRROR: removing the SHADOWED user definition leaves the in-effect project one listed and running', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made, initial } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('both', 'user')

    assert.equal(res.ok, true, res.error)
    assert.equal(res.found, true)
    const rows = lastEmitted(emitted).filter((s) => s.name === 'both')
    assert.equal(rows.length, 1, 'the in-effect server is still listed')
    assert.equal(rows[0].scope, 'project')
    assert.equal(session._mcpServerConfigs.find((c) => c.name === 'both').command, 'local-cmd')
    assert.equal(initial[0].destroyed, false, 'the running server was not stopped')
    assert.equal(made.length, 0, 'nothing was restarted')
    assert.equal(fleet.getServerStatuses().find((s) => s.name === 'both').status, 'connected')
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).mcpServers.both, undefined, 'the user definition is gone from disk')
  })

  it('a name defined in ONE scope only is removed outright, as before', async () => {
    writeConfig({ user: { solo: entry('solo-cmd'), other: entry('other-cmd') } })
    const { session, fleet, made, initial } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('solo', 'user')

    assert.deepEqual(res, { ok: true, found: true })
    assert.deepEqual(lastEmitted(emitted).map((s) => s.name), ['other'])
    assert.deepEqual(session._mcpServerConfigs.map((c) => c.name), ['other'])
    assert.equal(initial.find((c) => c.name === 'solo').destroyed, true)
    assert.equal(made.length, 0)
    assert.deepEqual(fleet.getServerStatuses().map((s) => s.name), ['other'])
  })

  it('a promoted server that fails to start is listed as failed; the removal still succeeds', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session } = sessionWithStubFleet({ startState: 'dead' })
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true, res.error)
    assert.equal(res.found, true)
    const row = lastEmitted(emitted).find((s) => s.name === 'both')
    assert.ok(row, 'still listed')
    assert.equal(row.status, 'failed')
    assert.equal(row.scope, 'user')
  })

  it('a throwing fleet add does not turn the durable removal into a failure', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet } = sessionWithStubFleet()
    fleet.addServer = async () => { throw new Error('boom') }

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true)
    assert.equal(res.found, true)
    assert.equal(session._mcpServerConfigs.find((c) => c.name === 'both').command, 'user-cmd')
  })

  it('without a fleet (not started) the promoted config is what start() will use', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.found, true)
    assert.equal(session._mcpFleet, null, 'no fleet is spawned ahead of start()')
    const row = lastEmitted(emitted).find((s) => s.name === 'both')
    assert.equal(row.scope, 'user')
    assert.equal(session._mcpServerConfigs[0].command, 'user-cmd')
  })
})
