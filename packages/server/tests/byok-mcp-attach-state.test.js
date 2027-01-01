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
    _mcpFleet: fleet, _processReady: true, _onMcpClientState: () => {},
    _decideMcpSpawnTrust: async () => ({ allowed: true }),
  })
  const lists = []
  const errors = []
  session.on('mcp_servers', ({ servers }) => lists.push(servers))
  const serializeState = mock.fn()
  const ctx = nsCtx({
    sessionManager: { getSession: () => ({ session }), serializeState },
    send: (_, frame) => errors.push(frame),
  })
  const client = { id: 'client', isPrimaryToken: true, activeSessionId: 'session-a' }
  const request = (type, msg) => settingsHandlers[type]({ readyState: 1 }, client, msg, ctx)
  const add = (name, scope = 'user') => request('add_mcp_server', {
    requestId: scope + '/' + name, name, scope, config: { command: 'stub-' + scope },
  })
  const disable = (server) => request('set_mcp_server_enabled', { requestId: 'toggle', server, enabled: false })
  return { session, fleet, lists, errors, serializeState, add, disable }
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
  const { fleet, lists, errors, add } = fixture()
  fleet._makeClient = ({ name }) => ({ name, state: 'dead', async start() {} })
  await add('target')
  assert.deepEqual(errors, [])
  assert.deepEqual(lists.at(-1).map(s => [s.name, s.status]), [['target', 'failed']])
})

it('#10307 a failed predecessor removal is not retried as attachment cleanup', async () => {
  const { session, fleet, lists, errors, add } = fixture()
  await add('target')
  const original = fleet.clients[0]
  fleet.removeServer = mock.fn(async () => { throw new Error('removal failed') })
  await add('target', 'project')
  assert.equal(fleet.removeServer.mock.callCount(), 1)
  assert.equal(fleet.clients[0], original)
  assert.deepEqual(lists.at(-1).map(s => s.scope), ['user'])
  assert.deepEqual(session.mcpServers.map(s => s.command), ['stub-user'])
  assert.equal(saved.get('project/target'), 'stub-project')
  assert.match(errors[0].message, /saved.*could not be attached/i)
})

for (const rejected of [false, true]) {
  it(`#10307 shutdown timeout with a ${rejected ? 'rejected' : 'listed'} deferred replacement`, async () => {
    const { session, fleet, lists, errors, add } = fixture()
    const timeout = Object.assign(new Error('target shutdown timed out'), { code: 'MCP_SHUTDOWN_TIMEOUT' })
    fleet._removalFailures.set('target', timeout)
    if (rejected) fleet.addServer = async () => { throw new Error('attachment failed') }
    await add('target')
    assert.equal(saved.get('user/target'), 'stub-user')
    assert.deepEqual(fleet.clients, [])
    assert.deepEqual(session.mcpServers.map(s => s.name), rejected ? [] : ['target'])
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
