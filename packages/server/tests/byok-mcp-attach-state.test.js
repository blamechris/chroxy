import assert from 'node:assert/strict'
import { it, mock } from 'node:test'

// Exercise the real settings handlers and fleet bookkeeping. All definitions
// live in this map, and every client is inert.
const config = await import('../src/byok-mcp-config.js')
const saved = new Map()
const plan = ({ scope, config: entry }) => ({ ok: true, scope, entry })
mock.module('../src/byok-mcp-config.js', {
  namedExports: {
    ...config,
    planAddMcpServerToConfig: plan,
    addMcpServerToConfig(input) {
      saved.set(input.scope + '/' + input.name, input.config.command)
      return plan(input)
    },
    removeMcpServerFromConfig({ scope, name }) {
      return { ok: true, found: saved.delete(scope + '/' + name) }
    },
    // The removal fixture removes its only saved definition before re-adding.
    discoverMcpServerSpecs: () => ({ servers: [] }),
  },
})
const { ClaudeByokSession } = await import('../src/byok-session.js')
const { MCPFleet } = await import('../src/byok-mcp-fleet.js')
const { settingsHandlers } = await import('../src/handlers/settings-handlers.js')
const { nsCtx } = await import('./test-helpers.js')

function fixture() {
  saved.clear()
  const fleet = new MCPFleet([])
  fleet._makeClient = ({ name }) => ({ name, state: 'ready', async start() {}, async destroy() {} })
  const session = Object.assign(Object.create(ClaudeByokSession.prototype), {
    _mcpServerConfigs: [], _diskOnlyMcpNames: new Set(), _disabledMcpServers: new Set(),
    _mcpFleet: fleet, _processReady: true, _mcpServersEmitTimer: null, _onMcpClientState: () => {},
    _decideMcpSpawnTrust: async () => ({ allowed: true }),
  })
  const lists = []
  const errors = []
  const frames = []
  session.on('mcp_servers', payload => {
    // Mirror BaseSession's snapshot listener on this constructor-free fixture.
    session._lastMcpServers = payload
    lists.push(payload.servers)
    frames.push({ type: 'mcp_servers', ...payload })
  })
  const serializeState = mock.fn()
  const ctx = nsCtx({
    sessionManager: { getSession: () => ({ session }), serializeState },
    send: (_, frame) => {
      frames.push(frame)
      if (frame.type !== 'mcp_servers') errors.push(frame)
    },
  })
  const client = { id: 'client', isPrimaryToken: true, activeSessionId: 'session-a' }
  const request = (type, msg) => settingsHandlers[type]({ readyState: 1 }, client, msg, ctx)
  const add = (name, scope = 'user') => request('add_mcp_server', {
    requestId: scope + '/' + name, name, scope, config: { command: 'stub-' + scope },
  })
  const disable = (server) => request('set_mcp_server_enabled', { requestId: 'toggle', server, enabled: false })
  const remove = name => request('remove_mcp_server', { requestId: 'remove', name, scope: 'user' })
  return { session, fleet, lists, errors, frames, serializeState, add, disable, remove }
}

for (const partial of [false, true]) {
  it(`#10307 saved add fails ${partial ? 'after' : 'before'} fleet insertion`, async () => {
    const { session, fleet, lists, errors, add } = fixture()
    if (partial) {
      await add('other')
      await add('target')
    }
    const attach = fleet.addServer.bind(fleet)
    fleet.addServer = async (...args) => {
      if (partial) await attach(...args)
      throw new Error('attachment failed')
    }
    await add('target', 'project')

    const remaining = partial ? ['other'] : []
    assert.deepEqual(session.mcpServers.map(s => s.name), remaining)
    assert.deepEqual(fleet.clients.map(s => s.name), remaining)
    assert.deepEqual(lists.at(-1), fleet.getServerStatuses())
    assert.deepEqual(lists.at(-1).map(s => s.name), remaining)
    assert.deepEqual([...saved.keys()], partial
      ? ['user/other', 'user/target', 'project/target'] : ['project/target'])
    assert.equal(errors.length, 1)
    assert.equal(errors[0].requestId, 'project/target')
    assert.equal(errors[0].code, 'MCP_SERVER_ADD_NOT_APPLIED')
    assert.match(errors[0].message, /saved.*could not be attached/i)
  })
}

it('#10307 a first fleet that rejects during startup publishes an empty list', async (t) => {
  const { session, lists, errors, add } = fixture()
  session._mcpFleet = null
  const destroyed = mock.fn()
  t.mock.method(MCPFleet.prototype, '_makeClient', ({ name }) => ({ name, destroy: destroyed }))
  t.mock.method(MCPFleet.prototype, 'start', async () => { throw new Error('startup failed') })
  await add('first')
  assert.equal(destroyed.mock.callCount(), 1)
  assert.deepEqual(lists, [[]])
  assert.deepEqual(session.mcpServers, [])
  assert.equal(saved.get('user/first'), 'stub-user')
  assert.match(errors[0].message, /saved.*could not be attached/i)
})

it('#10307 a parked replacement stays off after attachment fails and a sibling is toggled', async () => {
  const { session, fleet, lists, add, disable } = fixture()
  await add('target')
  await add('other')
  await disable('target')
  const attach = fleet.addServer.bind(fleet)
  fleet.addServer = async (...args) => {
    await attach(...args)
    throw new Error('attachment failed')
  }
  await add('target', 'project')
  await disable('other')
  assert.deepEqual(session.getDisabledMcpServers(), ['other', 'target'])
  assert.deepEqual(lists.at(-1).map(s => [s.name, s.status]), [['other', 'disabled']])
})

it('#10307 a successfully attached but failed client stays visible', async () => {
  const { fleet, lists, errors, frames, add } = fixture()
  fleet._makeClient = ({ name }) => ({ name, state: 'dead', async start() {} })
  await add('target')
  assert.deepEqual(errors, [])
  assert.deepEqual(lists.at(-1).map(s => [s.name, s.status]), [['target', 'failed']])
  assert.deepEqual(frames.filter(f => f.requestId).map(f => f.requestId), ['user/target'])
})

it('#10307 a failed predecessor removal is not retried as attachment cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, fleet, lists, errors, add } = fixture()
  await add('target')
  const original = fleet.clients[0]
  fleet.removeServer = mock.fn(async () => { throw new Error('removal failed') })
  await add('target', 'project')
  assert.equal(fleet.removeServer.mock.callCount(), 1)
  assert.equal(fleet.clients[0], original)
  assert.equal(errors[0].requestId, 'project/target')
  assert.equal(lists.length, 1, 'the original row must not acknowledge the failed replacement')
  t.mock.timers.tick(25)
  assert.equal(lists.length, 2)
  assert.deepEqual(lists.at(-1).map(s => s.scope), ['user'])
  assert.deepEqual(session.mcpServers.map(s => s.command), ['stub-user'])
  assert.equal(saved.get('project/target'), 'stub-project')
  assert.match(errors[0].message, /saved.*could not be attached/i)
})

for (const rejected of [false, true]) {
  it(`#10307 shutdown timeout with a ${rejected ? 'rejected' : 'listed'} deferred replacement`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { session, fleet, lists, errors, add } = fixture()
    const timeout = Object.assign(new Error('target shutdown timed out'), { code: 'MCP_SHUTDOWN_TIMEOUT' })
    fleet._removalFailures.set('target', timeout)
    if (rejected) fleet.addServer = async () => { throw new Error('attachment failed') }
    await add('target')
    assert.equal(saved.get('user/target'), 'stub-user')
    assert.deepEqual(fleet.clients, [])
    assert.deepEqual(session.mcpServers.map(s => s.name), rejected ? [] : ['target'])
    if (!rejected) assert.equal(lists.length, 0, 'report the failure before the blocked row')
    t.mock.timers.tick(25)
    assert.deepEqual(lists.at(-1), fleet.getServerStatuses())
    if (!rejected) assert.match(lists.at(-1)[0].status, /blocked/)
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /saved.*could not be attached/i)
    assert.match(errors[0].message, rejected ? /shutdown could not be confirmed/i : /shutdown timed out/i)
  })
}

it('#10307 a late attachment failure leaves a newer definition alone', { timeout: 5000 }, async () => {
  const { session, fleet, lists, errors, add } = fixture()
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const attach = fleet.addServer.bind(fleet)
  fleet.addServer = async (...args) => {
    await attach(...args)
    entered.resolve()
    return pending.promise
  }
  const first = add('target')
  await entered.promise
  fleet.addServer = attach
  await add('target', 'project')
  pending.reject(new Error('old attachment failed'))
  await first
  assert.equal(errors.length, 0)
  assert.equal(session.mcpServers[0].command, 'stub-project')
  assert.equal(fleet.clients.length, 1)
  assert.deepEqual(lists.at(-1).map(s => s.scope), ['project'])
})

it('#10379 superseded cleanup cannot publish a second failure for a disk-only name', async () => {
  const { session, fleet, frames, add } = fixture()
  await add('other')
  frames.length = 0
  fleet._makeClient = () => { throw new Error('attachment failed') }
  const remove = fleet.removeServer.bind(fleet)
  fleet.removeServer = async name => {
    const result = await remove(name)
    if (result.removed) {
      // The first failed insertion is detached. Finish a second failed add
      // before the first cleanup returns: the same name is again disk-only.
      fleet.removeServer = remove
      await add(name, 'project')
    }
    return result
  }

  await add('target')
  assert.ok(session._diskOnlyMcpNames.has('target'), 'the name alone still matches the older cleanup')
  assert.deepEqual(frames.map(f => [f.requestId, f.code ?? f.type]), [
    [undefined, 'mcp_servers'],
    ['project/target', 'MCP_SERVER_ADD_NOT_APPLIED'],
    ['user/target', 'mcp_servers'],
  ])
  assert.deepEqual(frames[2].servers.map(s => s.name), ['other'])
  assert.deepEqual([...saved.keys()], ['user/other', 'user/target', 'project/target'])
})

// Keep a detached client's shutdown pending. Both the session's removeServer
// and the fleet's own addServer can be waiting on this same promise.
function holdShutdown(fleet) {
  const gate = Promise.withResolvers()
  fleet.clients[0].destroy = () => gate.promise
  const stopping = fleet.removeServer('target')
  return () => { gate.resolve(); return stopping }
}

for (const overlap of [true, false]) {
  it(`#10307 same-name handler adds ${overlap ? 'overlap during' : 'straddle'} shutdown`, async () => {
    const { session, fleet, lists, errors, frames, add } = fixture()
    await fleet.addServer({ name: 'target' })
    const release = holdShutdown(fleet)
    const first = add('target')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(saved.get('user/target'), 'stub-user')
    assert.deepEqual(fleet.clients, [])
    const second = overlap && add('target', 'project')
    if (overlap) {
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(session.mcpServers[0].command, 'stub-project')
    }
    await release()
    await first
    await (second || add('target', 'project'))
    assert.deepEqual(errors, [])
    assert.deepEqual(lists.map(rows => rows[0].scope), overlap ? ['project'] : ['user', 'project'])
    // Both writes succeeded, even if one was superseded before the first
    // broadcast. Each requester gets just its own receipt.
    assert.deepEqual(frames.filter(f => f.requestId).map(f => f.requestId).sort(), ['project/target', 'user/target'])
    assert.deepEqual(fleet.getServerStatuses().map(s => s.scope), ['project'])
    assert.equal(fleet.clients.length, 1)
    assert.equal(session.mcpServers[0].command, 'stub-project')
  })
}

it('#10307 a pending fleet attachment wins the slot before a newer add can attach', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, fleet, lists, errors, add } = fixture()
  await add('target')
  const older = session._mcpServerConfigs[0]
  const release = holdShutdown(fleet)
  // Exercise the lower-level wait inside addServer, distinct from the
  // session's guarded wait for removeServer in the two-handler case.
  const attaching = fleet.addServer(older)
  const newer = add('target', 'project')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saved.get('project/target'), 'stub-project')
  await release()
  assert.equal((await attaching).added, true)
  await newer
  assert.deepEqual(fleet.getServerStatuses().map(s => s.scope), ['user'])
  assert.equal(fleet.clients.length, 1)
  assert.deepEqual(errors.map(e => [e.requestId, e.code]), [['project/target', 'MCP_SERVER_ADD_NOT_APPLIED']])
  assert.match(errors[0].message, /saved.*could not be attached/i)
  assert.equal(session.mcpServers[0].command, 'stub-user')
  assert.equal(lists.length, 1, 'a same-name broadcast before the error would acknowledge the refused add')
  t.mock.timers.tick(25)
  assert.deepEqual(lists.map(rows => rows[0].scope), ['user', 'user'])
})

for (const delayed of [false, true]) {
  it(`#10379 a restored definition cannot revive its superseded add (${delayed ? 'delayed' : 'immediate'} start)`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { session, fleet, lists, errors, frames, add, disable } = fixture()
    const start = Promise.withResolvers()
    const attach = fleet.addServer.bind(fleet)
    let predecessor, release
    // Force a second teardown just as the first handler reaches addServer.
    // Ordinary overlapping adds above wait in removeServer instead.
    fleet.addServer = (cfg, opts) => {
      fleet.addServer = attach
      predecessor = attach({ name: 'target' })
      release = holdShutdown(fleet)
      if (delayed) {
        const make = fleet._makeClient
        fleet._makeClient = cfg => ({ ...make(cfg), start: () => start.promise })
      }
      return attach(cfg, opts)
    }
    const first = add('target')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await predecessor).added, true)
    const original = session._mcpServerConfigs[0]
    const second = add('target', 'project')
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(original && session._mcpServerConfigs[0] !== original)
    assert.equal(fleet.clients.length, 0)

    await release()
    await second
    assert.deepEqual(errors.map(e => [e.requestId, e.code]), [['project/target', 'MCP_SERVER_ADD_NOT_APPLIED']])
    assert.ok(session._mcpServerConfigs[0] === original)
    assert.equal(lists.length, 0, 'do not broadcast the superseded row to legacy clients before refusal')
    t.mock.timers.tick(25)
    assert.deepEqual(lists.map(rows => rows.map(s => s.scope)), [['user']])
    start.resolve()
    await first
    assert.equal(lists.length, 1, 'late completion must not publish a second row')
    assert.deepEqual(frames.filter(f => f.type === 'mcp_servers' && f.requestId).map(f => f.requestId), ['user/target'])
    assert.equal(fleet.clients.length, 1)
    assert.deepEqual([...saved.keys()], ['user/target', 'project/target'])
    await disable('target')
    assert.equal(lists.at(-1)[0].status, 'disabled', 'later updates still reach the dashboard')
  })
}

for (const reAdd of [false, true]) {
  it(`#10379 a shutdown timeout reports the failed ${reAdd ? 're-add' : 'replacement'} before the blocked row`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { session, fleet, lists, errors, add, remove } = fixture()
    fleet.on('state', () => session._scheduleMcpServersEmit())
    await add('target')
    const shutdown = Promise.withResolvers()
    fleet.clients[0].destroy = () => shutdown.promise
    const pending = reAdd ? [remove('target'), add('target')] : []
    pending.push(add('target', 'project'))
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(fleet._removeTimeoutMs)
    await Promise.all(pending)
    assert.deepEqual(errors.filter(e => e.requestId === 'project/target').map(e => e.code), ['MCP_SERVER_ADD_NOT_APPLIED'])
    assert.equal(lists.length, 1, 'only the initial add has published')
    t.mock.timers.tick(25)
    assert.equal(lists.length, 2)
    assert.match(lists.at(-1)[0].status, /blocked/)
    assert.equal(fleet.clients.length, 0)
    shutdown.resolve()
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(25)
    assert.deepEqual(lists.at(-1).map(s => [s.scope, s.status]), [['project', 'connected']])
    assert.equal(fleet.clients.length, 1)
  })
}

it('#10379 a sibling can publish the blocked row but acknowledges only its own add', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, fleet, frames, add, remove } = fixture()
  await add('target')
  const shutdown = Promise.withResolvers()
  fleet.clients[0].destroy = () => shutdown.promise
  const removing = remove('target')
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const make = fleet._makeClient
  fleet._makeClient = cfg => cfg.name === 'other'
    ? { ...make(cfg), start() { started.resolve(); return finish.promise } }
    : make(cfg)
  const sibling = add('other')
  await started.promise
  t.mock.timers.tick(fleet._removeTimeoutMs)
  await removing
  frames.length = 0
  const reAdd = add('target')
  finish.resolve()
  await Promise.all([reAdd, sibling])
  shutdown.resolve()

  const blocked = frames.findIndex(frame => frame.servers?.some(s => s.name === 'target' && s.status.startsWith('blocked')))
  const refusal = frames.findIndex(frame => frame.requestId === 'user/target' && frame.code === 'MCP_SERVER_ADD_NOT_APPLIED')
  assert.ok(blocked >= 0 && blocked < refusal, 'the sibling publishes before the refusal')
  assert.deepEqual(frames[blocked].servers.map(s => s.name), ['other', 'target'])
  const snapshot = session.getMcpServersSnapshot()
  assert.equal(snapshot.requestId, undefined)
  assert.deepEqual(snapshot.servers, frames[blocked].servers)
  assert.deepEqual(frames.filter(f => f.type === 'mcp_servers' && f.requestId),
    [{ ...snapshot, sessionId: 'session-a', requestId: 'user/other' }])
})

it('#10252 a timed-out re-add is visible on return and recovers when shutdown finishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, fleet, lists } = fixture()
  const cfg = { name: 'target', command: 'original', source: 'user' }
  saved.set('user/target', cfg.command)
  session._mcpServerConfigs = [cfg]
  await fleet.addServer(cfg)
  fleet.on('state', () => session._scheduleMcpServersEmit())
  const shutdown = Promise.withResolvers()
  const stopping = Promise.withResolvers()
  fleet.clients[0].destroy = () => { stopping.resolve(); return shutdown.promise }
  const removing = session.removeMcpServer('target')
  await stopping.promise
  const adding = session.addMcpServer('target', { command: 'replacement' })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(fleet._removeTimeoutMs)
  const [result] = await Promise.all([adding, removing])
  assert.equal(result.code, 'MCP_SHUTDOWN_TIMEOUT')
  assert.equal(fleet.clients.length, 0)
  const row = session.getMcpServersSnapshot()?.servers[0]
  assert.equal(row?.status, 'blocked: previous client is still shutting down')
  assert.equal(row.enabled, true)
  assert.deepEqual(lists.at(-1), [row])
  shutdown.resolve()
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(25)
  assert.equal(fleet.clients.length, 1)
  assert.equal(fleet._definitionForName('target').command, 'replacement')
  assert.deepEqual(lists.at(-1).map(s => [s.name, s.status]), [['target', 'connected']])
})

it('#10379 adding a different name does not supersede a pending add', async () => {
  const { fleet, lists, errors, add } = fixture()
  await fleet.addServer({ name: 'target' })
  const release = holdShutdown(fleet)
  const pending = add('target')
  await add('other')
  await release()
  await pending
  assert.deepEqual(errors, [])
  assert.deepEqual(lists.map(rows => rows.map(s => s.name)), [['other'], ['target', 'other']])
})

it('#10307 a late older completion cannot undo a newer attachment', { timeout: 5000 }, async () => {
  const { session, fleet, lists, errors, add } = fixture()
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const makeClient = fleet._makeClient
  fleet._makeClient = (cfg) => {
    const client = makeClient(cfg)
    if (cfg.command === 'stub-user') client.start = () => { started.resolve(); return release.promise }
    return client
  }
  const first = add('target')
  await started.promise
  await add('target', 'project')
  const winner = fleet.clients[0]
  release.resolve()
  await first
  assert.deepEqual(errors, [])
  assert.equal(fleet.clients[0], winner)
  assert.equal(fleet.clients.length, 1)
  assert.deepEqual(lists.map(rows => rows[0].scope), ['project'])
  assert.equal(session.mcpServers[0].command, 'stub-project')
})

for (const duringStart of [false, true]) {
  it(`#10307 shutdown ${duringStart ? 'during' : 'before'} attachment never confirms a declined add`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { session, fleet, lists, errors, add } = fixture()
    if (duringStart) {
      fleet._makeClient = ({ name }) => ({ name, state: 'ready', start: async () => fleet.beginShutdown() })
    } else {
      fleet.beginShutdown()
    }
    await add('target')
    assert.equal(saved.get('user/target'), 'stub-user')
    assert.deepEqual(errors.map(e => e.code), ['MCP_SERVER_ADD_NOT_APPLIED'])
    if (!duringStart) {
      assert.deepEqual(session.mcpServers, [])
      assert.deepEqual(fleet.clients, [])
    }
    t.mock.timers.tick(25)
    assert.deepEqual(lists.flat(), [], 'no connected row while shutdown is still in progress')
    session._destroying = true
    session._mcpFleet = null
    t.mock.timers.tick(25)
    assert.deepEqual(lists.flat(), [])
  })
}

for (const transition of ['closed', 'replaced']) {
  it(`#10307 a toggle cannot confirm a ${transition} session's old fleet`, async () => {
    const { session, fleet, lists, errors, serializeState, add, disable } = fixture()
    await add('target')
    const pending = Promise.withResolvers()
    fleet.clients[0].destroy = () => pending.promise
    const toggling = disable('target')
    assert.deepEqual(fleet.disabledServers, ['target'])
    const replacement = mock.fn(() => [])
    session._destroying = transition === 'closed'
    session._mcpFleet = session._destroying ? null : { getServerStatuses: replacement, disabledServers: [] }
    pending.resolve()
    await toggling
    assert.equal(replacement.mock.callCount(), 0)
    assert.equal(serializeState.mock.callCount(), 0)
    assert.deepEqual(session.getDisabledMcpServers(), [])
    assert.equal(lists.length, 1, 'only the original add published a list')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].requestId, 'toggle')
    assert.equal(errors[0].code, 'MCP_SERVER_NOT_APPLIED')
    assert.match(errors[0].message, /session (closed|changed)/i)
  })
}
