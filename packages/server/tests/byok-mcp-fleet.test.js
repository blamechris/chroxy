import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, rmSync as rmSyncFs } from 'node:fs'
import { tmpdir } from 'node:os'
import { recordTimerArms } from './test-helpers.js'
import { MCPFleet, FLEET_KILL_GRACE_MS, DEFAULT_FLEET_START_CAP_MS, parseMcpToolName, mcpStateToStatus } from '../src/byok-mcp-fleet.js'
import { MCP_STATES, MCPRemoteClient } from '../src/byok-mcp-client.js'
import { PermissionManager } from '../src/permission-manager.js'
import { withTrustStoreLock } from '../src/byok-mcp-trust.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STUB = join(__dirname, 'fixtures', 'mcp-stub.mjs')

function silentLog() {
  return { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }
}

function cfg(name, env = {}) {
  return { name, command: process.execPath, args: [STUB], env }
}

async function waitForReady(client, timeoutMs = 4000) {
  if (client.state === MCP_STATES.READY) return
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${client.name}`)), timeoutMs)
    client.on('state', ({ next }) => {
      if (next === MCP_STATES.READY) { clearTimeout(t); resolve() }
    })
  })
}

describe('MCPFleet', () => {
  // Per-test trust-store dir (the trust-gate and enable/disable tests write a
  // trust store); removed in teardown so nothing lingers in the temp dir (#9443).
  let trustDir
  // Every fleet a test builds is registered here and destroyed in afterEach, which
  // node:test runs even when the test body threw. A fleet that spawns children and
  // is only destroyed by the last line of the body leaks them on a failed assertion
  // (the `broken` restart loop plus the stub children keep `node --test` alive until
  // an external timeout kills it) (#9447). destroy() is idempotent per client.
  let fleets
  function makeFleet(...args) {
    const fleet = new MCPFleet(...args)
    fleets.push(fleet)
    return fleet
  }
  beforeEach(() => {
    trustDir = mkdtempSync(join(tmpdir(), 'chroxy-mcp-trust-test-'))
    fleets = []
  })
  afterEach(async () => {
    try {
      await Promise.all(fleets.map((f) => f.destroy()))
    } finally {
      rmSyncFs(trustDir, { recursive: true, force: true })
    }
  })

  describe('beginShutdown() attachment eligibility (#10252)', () => {
    for (const path of ['addServer', 'setEnabled']) {
      for (const destroyPermissions of [false, true]) {
        it(`drops ${path} MCP trust after shutdown during DNS resolution (permissions destroyed: ${destroyPermissions}) (#10252)`, async (t) => {
          // Keep the independent endpoint preflight off real DNS.
          t.mock.method(MCPRemoteClient.prototype, '_refuseMetadataTarget', async () => null)
          const lookupStarted = Promise.withResolvers()
          const lookup = Promise.withResolvers()
          const permissions = new PermissionManager({
            log: silentLog(),
            mcpTrustLookup: () => {
              lookupStarted.resolve()
              return lookup.promise
            },
          })
          t.after(() => permissions.destroy())
          const emit = t.mock.method(permissions, 'emit')
          const remote = { name: 'remote', url: 'https://mcp.example.com/mcp' }
          const fleet = makeFleet(path === 'setEnabled' ? [remote] : [], {
            log: silentLog(), permissionManager: permissions,
            trustStorePath: join(trustDir, 'remote.json'),
            disabledServers: path === 'setEnabled' ? ['remote'] : [],
          })
          const changing = path === 'addServer'
            ? fleet.addServer(remote)
            : fleet.setEnabled('remote', true)
          let result = 'unsettled'
          changing.then((value) => { result = value })
          await lookupStarted.promise
          fleet.beginShutdown()
          if (destroyPermissions) permissions.destroy()
          await fleet.destroy()
          lookup.resolve([{ address: '93.184.216.34', family: 4 }])
          await new Promise((resolve) => setImmediate(resolve))
          assert.deepEqual({
            pending: permissions._pendingPermissions.size,
            timers: permissions._permissionTimers.size,
            prompts: emit.mock.calls.filter(({ arguments: args }) => args[0] === 'permission_request').length,
            settled: result !== 'unsettled',
          }, { pending: 0, timers: 0, prompts: 0, settled: true })
          assert.deepEqual(result, path === 'addServer'
            ? { added: false, status: null }
            : { found: true, changed: false, status: null })
          await changing
        })
      }
    }

    for (const path of ['start', 'add', 'parked add', 'enable']) {
      it(`refuses ${path} after shutdown begins`, async (t) => {
        const permissions = new PermissionManager({ log: silentLog() })
        t.after(() => permissions.destroy())
        const fleet = makeFleet([cfg('alpha')], {
          log: silentLog(),
          permissionManager: permissions,
          trustStorePath: join(trustDir, 'closed.json'),
          disabledServers: path === 'enable' ? ['alpha'] : [],
        })
        const makeClient = t.mock.method(fleet, '_makeClient')
        const starts = fleet.clients.map((client) => t.mock.method(client, 'start'))
        const before = fleet.clients.slice()
        fleet.beginShutdown()
        fleet.beginShutdown()
        if (path === 'start') await fleet.start()
        else if (path === 'enable') {
          assert.equal((await fleet.setEnabled('alpha', true)).changed, false)
          assert.deepEqual(fleet.disabledServers, ['alpha'])
        } else {
          assert.equal((await fleet.addServer(cfg('beta'), { parked: path === 'parked add' })).added, false)
          assert.deepEqual(fleet.getServerStatuses().map((row) => row.name), ['alpha'])
        }
        assert.equal(makeClient.mock.callCount(), 0, 'no client is constructed')
        assert.ok(starts.every((start) => start.mock.callCount() === 0), 'no client is started')
        assert.deepEqual(fleet.clients, before)
        assert.equal(permissions._pendingPermissions.size, 0)
        assert.equal(permissions._permissionTimers.size, 0)
      })
    }

    it('rechecks an add waiting for predecessor shutdown', async (t) => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      const predecessor = fleet.clients[0]
      const destroy = predecessor.destroy.bind(predecessor)
      const { promise, resolve } = Promise.withResolvers()
      t.mock.method(predecessor, 'destroy', async () => { await promise; await destroy() })
      const makeClient = t.mock.method(fleet, '_makeClient')
      const removal = fleet.removeServer('alpha')
      const adding = fleet.addServer(cfg('alpha'))
      fleet.beginShutdown()
      resolve()
      await removal
      assert.deepEqual(await adding, { added: false, status: null })
      assert.equal(makeClient.mock.callCount(), 0)
      assert.equal(fleet.clients.length, 0)
      assert.deepEqual(fleet.getServerStatuses(), [])
    })

    it('does not prompt when a queued trust gate acquires its lock after shutdown', async (t) => {
      const permissions = new PermissionManager({ log: silentLog() })
      t.after(() => permissions.destroy())
      const trustStorePath = join(trustDir, 'queued.json')
      const { promise, resolve } = Promise.withResolvers()
      const holding = withTrustStoreLock(trustStorePath, () => promise)
      const fleet = makeFleet([cfg('alpha')], {
        log: silentLog(), permissionManager: permissions, trustStorePath,
      })
      const request = t.mock.method(permissions, 'requestMcpTrust')
      const starting = fleet.start()
      fleet.beginShutdown()
      permissions.destroy()
      resolve()
      await holding
      await starting
      assert.equal(request.mock.callCount(), 0)
      assert.equal(permissions._pendingPermissions.size, 0)
      assert.equal(permissions._permissionTimers.size, 0)
    })
  })

  it('aggregates tools from multiple ready servers with mcp__<server>__<tool> namespace', async () => {
    const tools = [{ name: 'echo', description: 'e', inputSchema: { type: 'object' } }]
    const fleet = makeFleet([
      cfg('alpha', { MCP_STUB_TOOLS: JSON.stringify(tools) }),
      cfg('beta', { MCP_STUB_TOOLS: JSON.stringify(tools) }),
    ], { log: silentLog() })
    await fleet.start()
    const names = fleet.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['mcp__alpha__echo', 'mcp__beta__echo'])
  })

  it('excludes tools from dead servers', async () => {
    // alpha is healthy, broken always exits — broken should die after 3 attempts
    // and contribute zero tools. Use a large startCapMs override (#4456) so
    // fleet.start() waits the full restart budget — keeps this test asserting
    // the "DEAD by start()" invariant without depending on the new wall-clock
    // cap (which would return early and leave broken in RESTARTING).
    const fleet = makeFleet([
      cfg('alpha'),
      { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'], env: {} },
    ], { log: silentLog(), startCapMs: 60_000 })
    await fleet.start()
    assert.equal(fleet.clients[0].state, MCP_STATES.READY)
    assert.equal(fleet.clients[1].state, MCP_STATES.DEAD)
    const names = fleet.tools.map((t) => t.name)
    assert.deepEqual(names, ['mcp__alpha__echo'])
  })

  describe('start() wall-clock cap (#4456)', () => {
    it('exposes DEFAULT_FLEET_START_CAP_MS as a module export', () => {
      assert.equal(typeof DEFAULT_FLEET_START_CAP_MS, 'number')
      assert.ok(DEFAULT_FLEET_START_CAP_MS > 0)
    })

    it('returns at the startCapMs cap even when one server is permanently broken', async (t) => {
      // One healthy + one perpetually-failing server. Without the cap,
      // start() would wait the full ~7s restart budget on the broken one.
      // With a 300ms cap, we expect start() to return promptly — the broken
      // server is still in STARTING/RESTARTING (not DEAD).
      const fleet = makeFleet([
        cfg('alpha'),
        { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'], env: {} },
      ], { log: silentLog(), startCapMs: 300 })
      // #7041: assert the cap that start() ARMED, not how long it took. What
      // proves the cap (and not the broken server's restart budget) ended the
      // wait is that start() returned while `broken` was still not DEAD, below.
      const arms = recordTimerArms(t)
      await fleet.start()
      const cap = arms.filter((a) => a.ms === 300)
      assert.equal(cap.length, 1, 'start() must arm exactly one 300ms cap timer')
      // #9447: the cap TIMER having fired is what released start() (broken can only
      // settle after its ~7s restart budget). Whether alpha's child spawned and
      // handshook inside 300ms depends on host load, so it is not asserted here.
      assert.equal(cap[0].fired, true, 'the cap must have fired: it, not the handshakes, released start()')
      // broken should NOT be DEAD yet — the restart loop is still running
      // in the background. State will be STARTING or RESTARTING.
      assert.notEqual(fleet.clients[1].state, MCP_STATES.DEAD, 'cap fired before broken server exhausted its restart budget')
      // alpha keeps starting in the background after the cap; wait for it on its
      // own bounded clock instead of the cap's.
      await waitForReady(fleet.clients[0], 20_000)
      assert.equal(fleet.clients[0].state, MCP_STATES.READY)
    })

    it('returns immediately on the happy path (no cap-induced latency)', async (t) => {
      // All servers healthy — start() should resolve as soon as every
      // handshake completes, not because the cap fired.
      const fleet = makeFleet([cfg('alpha'), cfg('beta')], { log: silentLog() })
      const arms = recordTimerArms(t)
      await fleet.start()
      // #7041: "no cap-induced latency" means the cap timer was armed and never
      // fired — start() was released by the handshakes. Both clients READY at the
      // moment start() returned is the other half: a cap that fired early would
      // have released start() before the handshakes finished.
      const cap = arms.filter((a) => a.ms === DEFAULT_FLEET_START_CAP_MS)
      assert.equal(cap.length, 1, 'start() arms one default-cap timer')
      assert.equal(cap[0].fired, false, 'the cap must not have fired on the happy path')
      assert.equal(fleet.clients[0].state, MCP_STATES.READY)
      assert.equal(fleet.clients[1].state, MCP_STATES.READY)
    })

    it('uses DEFAULT_FLEET_START_CAP_MS when no override is supplied', async (t) => {
      // The cap default itself bounds the wait: with a permanently broken
      // server, start() must arm the default cap and return before that server
      // has used up its restart budget.
      const fleet = makeFleet([
        cfg('alpha'),
        { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'], env: {} },
      ], { log: silentLog() })
      const arms = recordTimerArms(t)
      await fleet.start()
      const cap = arms.filter((a) => a.ms === DEFAULT_FLEET_START_CAP_MS)
      assert.equal(cap.length, 1, 'start() must arm the default cap')
      assert.equal(cap[0].fired, true, 'the default cap must have fired')
      assert.notEqual(fleet.clients[1].state, MCP_STATES.DEAD, 'the cap, not the restart budget, released start()')
    })

    it('bogus startCapMs (NaN, 0, negative) falls back to the default', async () => {
      // Defensive guard — non-positive setTimeout values would otherwise
      // coerce to 0 and break the cap entirely.
      for (const bogus of [NaN, 0, -1, '500', null, undefined]) {
        const fleet = makeFleet([cfg('alpha')], { log: silentLog(), startCapMs: bogus })
        assert.equal(fleet._startCapMs, DEFAULT_FLEET_START_CAP_MS, `startCapMs=${String(bogus)} should fall back`)
      }
    })
  })

  it('destroy() ends hung children and arms its own FLEET_KILL_GRACE_MS + safety ceiling', async (t) => {
    const fleet = makeFleet([
      cfg('hung1', { MCP_STUB_HANG: '1' }),
      cfg('hung2', { MCP_STUB_HANG: '1' }),
    ], { log: silentLog() })
    await fleet.start()
    await Promise.all(fleet.clients.map((c) => waitForReady(c)))
    // #7041: not an elapsed-time bound. Assert (a) destroy() armed its fleet-level
    // ceiling, and (b) every hung child is actually gone when destroy() returns —
    // if the per-client SIGKILL escalation were broken, the ceiling would release
    // destroy() with the children still alive, which is what (b) catches.
    const children = fleet.clients.map((c) => c._child)
    assert.equal(children.length, 2)
    const arms = recordTimerArms(t)
    await fleet.destroy()
    assert.equal(
      arms.filter((a) => a.ms === FLEET_KILL_GRACE_MS + 500).length,
      1,
      'destroy() must arm the FLEET_KILL_GRACE_MS + 500 ceiling once',
    )
    for (const child of children) {
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'hung child must have exited by the time destroy() returns')
    }
  })

  describe('trust gate (#4457)', () => {
    it('consults trust store first — trusted tuple spawns without prompting', async () => {
      const tmpStorePath = join(trustDir, 'trust.json')
      const { recordTrust } = await import('../src/byok-mcp-trust.js')
      const server = { name: 'stub', command: process.execPath, args: [STUB], env: {} }
      recordTrust(server, tmpStorePath)
      let promptedCount = 0
      const fakePermissionManager = {
        requestMcpTrust: async () => { promptedCount += 1; return false },
      }
      const fleet = makeFleet([server], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      await fleet.start()
      assert.equal(fleet.clients[0].state, MCP_STATES.READY)
      assert.equal(promptedCount, 0, 'pre-trusted tuple must NOT prompt')
      try { (await import('node:fs')).rmSync(tmpStorePath) } catch {}
    })

    it('prompts on untrusted tuple; deny → DEAD, no persistence', async () => {
      const tmpStorePath = join(trustDir, 'deny.json')
      const fs = await import('node:fs')
      const fakePermissionManager = { requestMcpTrust: async () => false }
      const fleet = makeFleet([cfg('untrusted')], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      await fleet.start()
      assert.equal(fleet.clients[0].state, MCP_STATES.DEAD)
      assert.equal(fs.existsSync(tmpStorePath), false, 'deny must not persist trust')
    })

    it('prompts on untrusted tuple; allow → spawns + persists for next session', async () => {
      const tmpStorePath = join(trustDir, 'allow.json')
      const fs = await import('node:fs')
      const fakePermissionManager = { requestMcpTrust: async () => true }
      const fleet = makeFleet([cfg('newserver')], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      await fleet.start()
      assert.equal(fleet.clients[0].state, MCP_STATES.READY)
      assert.equal(fs.existsSync(tmpStorePath), true, 'allow must persist trust to disk')
      const raw = JSON.parse(fs.readFileSync(tmpStorePath, 'utf8'))
      assert.equal(raw.trustedTuples.length, 1)
      assert.equal(raw.trustedTuples[0].name, 'newserver')
      try { fs.rmSync(tmpStorePath) } catch {}
    })

    // #7939: the fleet's trust gate is the SPAWN-TIME backstop (the primary
    // gate for a discovered config; the belt-and-braces re-check for a
    // live-added one). It must forward the discovery-time `cfg.source` into
    // the `requestMcpTrust` payload so the prompt can name which config scope
    // this server came from — the whole point being to distinguish "my own
    // config" from "a repository I just cloned" (a `.mcp.json` server).
    it('forwards cfg.source into the requestMcpTrust payload', async () => {
      const tmpStorePath = join(trustDir, 'source.json')
      let captured = null
      const fakePermissionManager = {
        requestMcpTrust: async (req) => { captured = req; return true },
      }
      const server = { ...cfg('withsource'), source: 'project-mcp-json' }
      const fleet = makeFleet([server], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      // fleet.start() spawns a real child process (see cfg()); makeFleet's
      // afterEach destroys it even when an assertion below fails.
      try {
        await fleet.start()
        assert.ok(captured, 'requestMcpTrust must have been called')
        assert.equal(captured.source, 'project-mcp-json')
      } finally {
        try { (await import('node:fs')).rmSync(tmpStorePath) } catch {}
      }
    })

    // Mutation control for the test above: a cfg built WITHOUT going through
    // discovery (e.g. a bare test fixture, or a pre-#7939 caller) has no
    // `.source` at all — the gate must forward `undefined` rather than
    // inventing a value, so the client can tell "no source" from "some source".
    it('omits source from the requestMcpTrust payload when cfg carries none', async () => {
      const tmpStorePath = join(trustDir, 'nosource.json')
      let captured = null
      const fakePermissionManager = {
        requestMcpTrust: async (req) => { captured = req; return true },
      }
      const fleet = makeFleet([cfg('nosource')], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      try {
        await fleet.start()
        assert.ok(captured, 'requestMcpTrust must have been called')
        assert.equal(captured.source, undefined)
      } finally {
        try { (await import('node:fs')).rmSync(tmpStorePath) } catch {}
      }
    })

    it('no permissionManager → no trust gate, spawn behaves as in #4077', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      assert.equal(fleet.clients[0].state, MCP_STATES.READY)
    })

    it('serialises concurrent trust prompts across fleet clients (#4460)', async () => {
      // Two untrusted servers in the same fleet start in parallel via
      // Promise.all (MCPFleet.start). Without the per-path lock, both
      // gates' loadTrustStore calls observe an empty store and both
      // call recordTrust — the second write reads stale state and
      // clobbers the first. With the lock, prompts surface one at a
      // time and both allow decisions persist to disk.
      const tmpStorePath = join(trustDir, 'serial.json')
      const fs = await import('node:fs')
      let activePrompts = 0
      let maxConcurrentPrompts = 0
      let totalPrompts = 0
      const fakePermissionManager = {
        requestMcpTrust: async () => {
          activePrompts += 1
          totalPrompts += 1
          if (activePrompts > maxConcurrentPrompts) maxConcurrentPrompts = activePrompts
          // Force a yield so a non-serialised implementation would let
          // the other gate's request enter concurrently.
          await new Promise((r) => setTimeout(r, 10))
          activePrompts -= 1
          return true
        },
      }
      const fleet = makeFleet(
        [cfg('one'), cfg('two')],
        { log: silentLog(), permissionManager: fakePermissionManager, trustStorePath: tmpStorePath },
      )
      try {
        await fleet.start()
        assert.equal(totalPrompts, 2, 'both untrusted servers must prompt')
        assert.equal(maxConcurrentPrompts, 1, 'prompts must surface one at a time')
        assert.equal(fleet.clients[0].state, MCP_STATES.READY)
        assert.equal(fleet.clients[1].state, MCP_STATES.READY)
        const raw = JSON.parse(fs.readFileSync(tmpStorePath, 'utf8'))
        assert.equal(raw.trustedTuples.length, 2, 'both allow decisions must persist (no lost-write)')
      } finally {
        try { fs.rmSync(tmpStorePath) } catch {}
      }
    })
  })

  describe('callTool routing (#4079)', () => {
    it('parseMcpToolName strips the mcp__<server>__ prefix verbatim', () => {
      assert.deepEqual(parseMcpToolName('mcp__alpha__echo'), { serverName: 'alpha', toolName: 'echo' })
      assert.deepEqual(parseMcpToolName('mcp__alpha__nested__tool'), { serverName: 'alpha', toolName: 'nested__tool' })
      assert.equal(parseMcpToolName('Read'), null)
      assert.equal(parseMcpToolName('mcp__alpha'), null)
      assert.equal(parseMcpToolName(''), null)
      assert.equal(parseMcpToolName(null), null)
    })

    it('routes mcp__<server>__<tool> to the matching client', async () => {
      const fleet = makeFleet([cfg('alpha'), cfg('beta')], { log: silentLog() })
      await fleet.start()
      const result = await fleet.callTool('mcp__alpha__echo', { greeting: 'hello' })
      assert.equal(result.content[0].text, JSON.stringify({ greeting: 'hello' }))
    })

    it('throws on unknown server name', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      await assert.rejects(fleet.callTool('mcp__ghost__echo', {}), /server not found/)
    })

    it('throws on malformed tool name', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      await assert.rejects(fleet.callTool('Read', {}), /malformed/)
    })

    it('throws when target server is not READY', async () => {
      const fleet = makeFleet([
        { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'], env: {} },
      ], { log: silentLog() })
      await fleet.start()
      await assert.rejects(fleet.callTool('mcp__broken__anything', {}), /not ready/)
    })
  })

  describe('anthropicTools (#4078)', () => {
    it('renames inputSchema → input_schema and strips internal markers', async () => {
      const tools = [{ name: 'echo', description: 'e', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }]
      const fleet = makeFleet([cfg('alpha', { MCP_STUB_TOOLS: JSON.stringify(tools) })], { log: silentLog() })
      await fleet.start()
      const anth = fleet.anthropicTools
      assert.equal(anth.length, 1)
      assert.equal(anth[0].name, 'mcp__alpha__echo')
      assert.equal(anth[0].description, 'e')
      assert.deepEqual(anth[0].input_schema, { type: 'object', properties: { msg: { type: 'string' } } })
      assert.equal(anth[0].inputSchema, undefined, 'inputSchema renamed away')
      assert.equal(anth[0]._mcpServer, undefined, 'internal marker stripped')
      assert.equal(anth[0]._mcpOriginalName, undefined, 'internal marker stripped')
    })

    it('falls back to { type: object } when MCP server omits inputSchema', async () => {
      const tools = [{ name: 'no_schema', description: 'd' }]
      const fleet = makeFleet([cfg('alpha', { MCP_STUB_TOOLS: JSON.stringify(tools) })], { log: silentLog() })
      await fleet.start()
      assert.deepEqual(fleet.anthropicTools[0].input_schema, { type: 'object' })
    })

    it('excludes anthropicTools from dead servers', async () => {
      // Same DEAD-by-start invariant as the earlier "excludes tools from dead
      // servers" test — bypass the #4456 wall-clock cap with a large override
      // so the broken server has time to walk through its full restart budget.
      const fleet = makeFleet([
        cfg('alpha'),
        { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'], env: {} },
      ], { log: silentLog(), startCapMs: 60_000 })
      await fleet.start()
      const names = fleet.anthropicTools.map((t) => t.name)
      assert.deepEqual(names, ['mcp__alpha__echo'])
    })
  })

  describe('enable/disable (#6824)', () => {
    it('disable parks the client — its tools disappear and status becomes disabled', async () => {
      const fleet = makeFleet([cfg('alpha'), cfg('beta')], { log: silentLog() })
      await fleet.start()
      assert.deepEqual(fleet.tools.map((t) => t.name).sort(), ['mcp__alpha__echo', 'mcp__beta__echo'])

      const res = await fleet.setEnabled('beta', false)
      assert.deepEqual(res, { found: true, changed: true, status: 'disabled' })
      // beta's tools are gone; alpha remains.
      assert.deepEqual(fleet.tools.map((t) => t.name), ['mcp__alpha__echo'])
      // beta has no live client anymore.
      assert.equal(fleet.clients.find((c) => c.name === 'beta'), undefined)
      // status snapshot reports beta parked.
      const statuses = fleet.getServerStatuses()
      const beta = statuses.find((s) => s.name === 'beta')
      assert.deepEqual(beta, { name: 'beta', status: 'disabled', enabled: false, canToggle: true })
      assert.deepEqual(fleet.disabledServers, ['beta'])
    })

    it('re-enable rebuilds + restarts the client — its tools reappear', async () => {
      const fleet = makeFleet([cfg('alpha'), cfg('beta')], { log: silentLog() })
      await fleet.start()
      await fleet.setEnabled('beta', false)
      assert.deepEqual(fleet.tools.map((t) => t.name), ['mcp__alpha__echo'])

      const res = await fleet.setEnabled('beta', true)
      assert.equal(res.found, true)
      assert.equal(res.changed, true)
      assert.equal(res.status, 'connected')
      assert.deepEqual(fleet.tools.map((t) => t.name).sort(), ['mcp__alpha__echo', 'mcp__beta__echo'])
      assert.deepEqual(fleet.disabledServers, [])
    })

    it('re-enabling an already-trusted server does NOT re-prompt for trust', async () => {
      const tmpStorePath = join(trustDir, 'toggle.json')
      const fs = await import('node:fs')
      let prompts = 0
      const fakePermissionManager = { requestMcpTrust: async () => { prompts += 1; return true } }
      const fleet = makeFleet([cfg('alpha')], {
        log: silentLog(),
        permissionManager: fakePermissionManager,
        trustStorePath: tmpStorePath,
      })
      await fleet.start()
      assert.equal(prompts, 1, 'first spawn prompts once (untrusted → allowed + recorded)')

      await fleet.setEnabled('alpha', false)
      await fleet.setEnabled('alpha', true)
      // The re-enable rebuilds the client, but the tuple is now in the trust
      // store, so the gate short-circuits without a new prompt.
      assert.equal(prompts, 1, 'already-trusted server reconnects silently on re-enable')
      assert.equal(fleet.clients.find((c) => c.name === 'alpha')?.state, MCP_STATES.READY)
      try { fs.rmSync(tmpStorePath) } catch {}
    })

    it('disabledServers seed: a parked server never spawns a client at start', async () => {
      const fleet = makeFleet(
        [cfg('alpha'), cfg('beta')],
        { log: silentLog(), disabledServers: ['beta'] },
      )
      await fleet.start()
      // Only alpha has a live client / tools.
      assert.deepEqual(fleet.clients.map((c) => c.name), ['alpha'])
      assert.deepEqual(fleet.tools.map((t) => t.name), ['mcp__alpha__echo'])
      const statuses = fleet.getServerStatuses()
      assert.deepEqual(statuses.find((s) => s.name === 'beta'), { name: 'beta', status: 'disabled', enabled: false, canToggle: true })
      assert.deepEqual(fleet.disabledServers, ['beta'])
    })

    it('disabledServers seed filters out names that are not configured', async () => {
      const fleet = makeFleet(
        [cfg('alpha')],
        { log: silentLog(), disabledServers: ['ghost', 'alpha'] },
      )
      // 'ghost' isn't configured → dropped; 'alpha' is parked.
      assert.deepEqual(fleet.disabledServers, ['alpha'])
      await fleet.start()
      assert.deepEqual(fleet.tools.map((t) => t.name), [])
    })

    it('setEnabled on an unknown server returns found:false', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      const res = await fleet.setEnabled('nope', false)
      assert.deepEqual(res, { found: false, changed: false, status: null })
    })

    it('setEnabled is idempotent — toggling to the current state is a no-op', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      // Already enabled → enabling again is a no-op.
      const a = await fleet.setEnabled('alpha', true)
      assert.equal(a.changed, false)
      await fleet.setEnabled('alpha', false)
      // Already disabled → disabling again is a no-op.
      const b = await fleet.setEnabled('alpha', false)
      assert.equal(b.changed, false)
      assert.equal(b.status, 'disabled')
    })

    it('ignores a churn toggle while the same server\'s park/unpark is in flight', async () => {
      const fleet = makeFleet([cfg('alpha')], { log: silentLog() })
      await fleet.start()
      // Fire a disable (enters the latch, awaits the client's destroy grace)
      // and, before awaiting it, a flip-back enable for the SAME server. The
      // second call must be ignored (changed:false) rather than interleaving a
      // start into the in-flight destroy.
      const p1 = fleet.setEnabled('alpha', false)
      const p2 = fleet.setEnabled('alpha', true)
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(r1.changed, true, 'first toggle proceeds')
      assert.equal(r1.status, 'disabled')
      assert.equal(r2.found, true)
      assert.equal(r2.changed, false, 'in-flight churn is ignored')
      // The first (in-flight) op is authoritative: server ends parked.
      assert.deepEqual(fleet.disabledServers, ['alpha'])
      assert.deepEqual(fleet.tools, [])
      // The latch releases after settle — a later toggle works normally.
      const r3 = await fleet.setEnabled('alpha', true)
      assert.equal(r3.changed, true, 'latch released after the in-flight op settled')
      assert.equal(r3.status, 'connected')
    })
  })

  describe('OAuth surfacing (#6822)', () => {
    // Build a fleet with a remote config, then swap in a fake client so we can
    // exercise getServerStatuses / submitAuthCode without a live OAuth server
    // (the client-level flow is covered in byok-mcp-remote-client.test.js).
    function fleetWithFakeClient(fake) {
      const fleet = new MCPFleet([{ name: 'remote', url: 'https://ex.example/mcp' }], { log: silentLog() })
      fleet._clients = [fake]
      return fleet
    }

    it('getServerStatuses reports oauth-required + authUrl for a client awaiting authorization', () => {
      const fleet = fleetWithFakeClient({
        name: 'remote', state: MCP_STATES.DEAD, needsAuthorization: true, authorizationUrl: 'https://as.example/authorize?x=1',
      })
      const [s] = fleet.getServerStatuses()
      assert.equal(s.status, 'oauth-required')
      assert.equal(s.authUrl, 'https://as.example/authorize?x=1')
      assert.equal(s.enabled, true)
      assert.equal(s.canToggle, true)
    })

    it('submitAuthCode delegates to the client and reports the reconnected status', async () => {
      let received = null
      const fleet = fleetWithFakeClient({
        name: 'remote', state: MCP_STATES.READY, needsAuthorization: false,
        completeAuthorization: async (code) => { received = code; return { ok: true } },
      })
      const res = await fleet.submitAuthCode('remote', 'the-code')
      assert.deepEqual(res, { found: true, ok: true, status: 'connected' })
      assert.equal(received, 'the-code')
    })

    it('submitAuthCode returns found:false for an unknown server', async () => {
      const fleet = fleetWithFakeClient({ name: 'remote', state: MCP_STATES.READY })
      assert.deepEqual(await fleet.submitAuthCode('ghost', 'x'), { found: false })
    })

    it('submitAuthCode surfaces a redemption failure as ok:false with a value-free reason', async () => {
      const fleet = fleetWithFakeClient({
        name: 'remote', state: MCP_STATES.DEAD, needsAuthorization: true,
        completeAuthorization: async () => { throw new Error('token endpoint returned HTTP 400') },
      })
      const res = await fleet.submitAuthCode('remote', 'x')
      assert.equal(res.found, true)
      assert.equal(res.ok, false)
      assert.match(res.error, /HTTP 400/)
    })

    it('submitAuthCode rejects a stdio client that has no completeAuthorization method', async () => {
      const fleet = fleetWithFakeClient({ name: 'remote', state: MCP_STATES.READY })
      const res = await fleet.submitAuthCode('remote', 'x')
      assert.equal(res.found, true)
      assert.equal(res.ok, false)
      assert.match(res.error, /does not use OAuth/)
    })
  })

  describe('mcpStateToStatus DESTROYED mapping (#7930)', () => {
    // #7930: a destroyed-but-not-parked client is reachable in practice — e.g.
    // a Task subagent holds a raw reference to the parent's shared fleet
    // (#5019, byok-session.js's `_ownsMcpFleet: false` path) and can still
    // call getServerStatuses()/mcpStateToStatus() after the OWNING session's
    // destroy() has torn every client down to MCP_STATES.DESTROYED. Before
    // this fix, DESTROYED had no explicit case in the switch and fell
    // through to the IDLE/STARTING/RESTARTING default, so a gone client
    // reported 'connecting' forever.
    it('maps MCP_STATES.DESTROYED to a non-connecting status', () => {
      assert.notEqual(mcpStateToStatus(MCP_STATES.DESTROYED), 'connecting')
      assert.equal(mcpStateToStatus(MCP_STATES.DESTROYED), 'failed')
    })

    it('getServerStatuses reports the DESTROYED mapping for an enabled-but-destroyed client', () => {
      // Not parked via setEnabled — `_disabled` is empty — so getServerStatuses()
      // must fall through to mcpStateToStatus(client.state) for this entry,
      // exactly the path the shared-fleet-after-teardown scenario exercises.
      const fleet = new MCPFleet([{ name: 'gone', command: process.execPath, args: [STUB] }], { log: silentLog() })
      fleet._clients = [{ name: 'gone', state: MCP_STATES.DESTROYED, needsAuthorization: false }]
      const [s] = fleet.getServerStatuses()
      assert.equal(s.status, 'failed')
      assert.equal(s.enabled, true, 'a destroyed-but-not-toggled-off server must not silently look parked')
    })

    it('every current MCP_STATES member maps to a member of the known wire-status vocabulary', () => {
      // The expectation set below is NOT derived from mcpStateToStatus's own
      // switch (that would be circular — catalogue #7424, a parity test
      // whose expectation is derived from its own subject can never go red).
      // It is independently audited from every literal status string this
      // producer (byok-mcp-fleet.js) actually emits on the wire: 'connected'
      // and 'failed' (mcpStateToStatus), 'connecting' (mcpStateToStatus's
      // explicit IDLE/STARTING/RESTARTING cases — its default now throws),
      // 'disabled' (getServerStatuses' parked-server branch,
      // line ~189) and 'oauth-required' (getServerStatuses' OAuth branch,
      // line ~196). The protocol schema itself (packages/protocol/src/
      // schemas/server/session.ts, ServerMcpServersSchema.servers[].status)
      // does not constrain this with a z.enum — it is a bare z.string() — so
      // there is no schema-level roster to import; this hand-audited list is
      // the closest available "protocol's allowed status set."
      const knownWireStatuses = ['connected', 'connecting', 'failed', 'disabled', 'oauth-required']
      for (const state of Object.values(MCP_STATES)) {
        const status = mcpStateToStatus(state)
        assert.ok(
          knownWireStatuses.includes(status),
          `MCP_STATES value ${JSON.stringify(state)} mapped to unrecognized status ${JSON.stringify(status)}`,
        )
      }
    })

    it('throws on an unrecognized state instead of silently returning connecting', () => {
      assert.throws(() => mcpStateToStatus('some-future-state'), /unhandled/i)
    })
  })
})
