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
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeByokSession } from '../src/byok-session.js'
import { MCPFleet } from '../src/byok-mcp-fleet.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { nsCtx } from './test-helpers.js'

const MCP_STUB = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mcp-stub.mjs')
const QUIET = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * Deadline wait, not a tick count: poll every 10 ms until `predicate()` holds,
 * returning as soon as it does, or fail after `timeoutMs` naming what never
 * happened. No timer outlives the call (each sleep is awaited to completion).
 */
async function waitFor(predicate, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs} ms waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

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
  function sessionWithStubFleet({ startState = 'ready', disabled = [], removeTimeoutMs } = {}) {
    const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath, disabledMcpServers: disabled })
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
      disabledServers: disabled,
      removeTimeoutMs,
    })
    fleet._makeClient = stub
    fleet._clients = session._mcpServerConfigs.filter((c) => !disabled.includes(c.name)).map(stub)
    session._mcpFleet = fleet
    made.length = 0 // only clients created AFTER setup count
    const initial = fleet._clients.slice()
    return { session, fleet, made, initial }
  }

  const lastEmitted = (emitted) => emitted[emitted.length - 1].servers

  for (const replacement of ['re-add', 'promotion']) {
    for (const observation of ['visible row', 'automatic recovery']) {
      it(`#10252 timeout ${replacement} preserves ${observation}`, { timeout: 5000 }, async (t) => {
        writeConfig({
          user: { both: entry('user-cmd') },
          local: replacement === 'promotion' ? { both: entry('local-cmd') } : {},
        })
        const { session, fleet, initial, made } = sessionWithStubFleet({ removeTimeoutMs: 30 })
        session._decideMcpSpawnTrust = async () => ({ allowed: true })
        session._processReady = true
        t.after(() => clearTimeout(session._mcpServersEmitTimer))
        fleet.on('state', session._onMcpClientState)
        const emitted = []
        session.on('mcp_servers', (payload) => emitted.push(payload))
        const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
        const { promise: teardown, resolve: release } = Promise.withResolvers()
        let stopped = false
        initial[0].destroy = async () => { markStopping(); await teardown; stopped = true }
        const makeClient = fleet._makeClient
        fleet._makeClient = (cfg) => {
          assert.equal(stopped, true, 'a replacement cannot be built before its predecessor stops')
          return makeClient(cfg)
        }
        const removal = session.removeMcpServer('both', replacement === 'promotion' ? 'project' : 'user')
        await stopping
        const adding = replacement === 're-add'
          ? session.addMcpServer('both', entry('replacement'), 'user')
          : null
        // Keep the loop alive while awaiting the fleet's deliberately unref'd deadline.
        const keepAlive = setTimeout(() => {}, 1000)
        try {
          const result = await (adding || removal)
          await removal
          assert.equal(result.code, 'MCP_SHUTDOWN_TIMEOUT')
          assert.equal(made.length, 0, 'timeout does not allow overlapping clients')
          assert.equal(session._mcpServerConfigs[0].command,
            replacement === 'promotion' ? 'user-cmd' : 'replacement')
          if (observation === 'visible row') {
            const row = session.getMcpServersSnapshot().servers.find((s) => s.name === 'both')
            assert.ok(row, 'the persisted winner must remain visible during shutdown')
            assert.match(row.status, /^blocked: previous client is still shutting down$/)
            assert.equal(row.enabled, true)
            assert.deepEqual(lastEmitted(emitted), [row], 'the blocked row is broadcast')
          }
        } finally {
          clearTimeout(keepAlive)
          release()
          await Promise.all([removal, adding])
          // Flush shutdown continuations; leave the recovery broadcast armed
          // until it is observed below (the test's after hook clears its timer).
          await new Promise((resolve) => setImmediate(resolve))
        }
        if (observation === 'automatic recovery') {
          await waitFor(() => made.length === 1, 'the winner to attach after shutdown', 300)
          assert.equal(made[0].started, true)
          assert.equal(made[0].cfg, session._mcpServerConfigs[0], 'only the current winner attaches')
          assert.equal(fleet.getServerStatuses()[0].status, 'connected')
          await waitFor(() => lastEmitted(emitted)[0]?.status === 'connected', 'the recovery broadcast', 300)
          assert.equal('error' in lastEmitted(emitted)[0], false)
        }
      })
    }
  }

  it('#10252 a stuck shutdown fails replacements within a deadline without starting another client', { timeout: 5000 }, async (t) => {
    writeConfig({ user: { both: entry('old-cmd') } })
    const { session, fleet, initial, made } = sessionWithStubFleet({ removeTimeoutMs: 30 })
    const timers = []
    const cleared = []
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    t.mock.method(globalThis, 'setTimeout', (...args) => {
      const timer = realSetTimeout(...args)
      if (args[1] === 30) timers.push(timer)
      return timer
    })
    t.mock.method(globalThis, 'clearTimeout', (timer) => {
      cleared.push(timer)
      return realClearTimeout(timer)
    })
    session._decideMcpSpawnTrust = async () => ({ allowed: true })
    const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopping(); await teardown }
    const removal = session.removeMcpServer('both', 'user')
    await stopping
    assert.equal(timers.length, 1)
    assert.equal(timers[0].hasRef(), false, 'shutdown deadline must not keep the process alive')
    const adding = session.addMcpServer('both', entry('replacement'), 'user')
    let deadline
    try {
      const result = await Promise.race([
        adding,
        new Promise((resolve) => { deadline = setTimeout(() => resolve({ timedOut: true }), 150) }),
      ])
      assert.equal(result.timedOut, undefined, 'replacement must report failure instead of waiting forever')
      assert.equal(result.ok, false)
      assert.equal(result.code, 'MCP_SHUTDOWN_TIMEOUT')
      assert.match(result.error, /both.*shutdown.*timed out/i)
      assert.equal((await removal).ok, false, 'the original removal also reports the unconfirmed shutdown')
      assert.equal(fleet._removing.size, 0, 'the pending wait entry is cleared after the deadline')
      assert.ok(cleared.includes(timers[0]), 'the deadline timer is cleaned up on timeout')
      const retry = await session.addMcpServer('both', entry('project-replacement'), 'project')
      assert.equal(retry.ok, false, 'later same-name adds fail closed until the old client actually stops')
      assert.equal(retry.code, 'MCP_SHUTDOWN_TIMEOUT')
      await assert.rejects(fleet.addServer(session._mcpServerConfigs[0]), { code: 'MCP_SHUTDOWN_TIMEOUT' })
      assert.equal(made.length, 0, 'no replacement client is constructed after an unconfirmed shutdown')
    } finally {
      clearTimeout(deadline)
      release()
      await Promise.all([removal, adding])
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fleet._removalFailures.size, 0, 'the block clears once the actual shutdown completes')
    assert.equal(fleet.getServerStatuses()[0].status, 'connected')
    assert.equal(made.length, 1, 'the replacement starts automatically after confirmed shutdown')
    assert.equal(made[0].cfg.command, 'project-replacement', 'the latest winning definition attaches')
  })

  for (const replacement of ['re-add', 'promotion']) {
    for (const action of ['remove', 'disable', 'enable', 'replace', 'destroy']) {
      it(`#10252 ${action} controls a blocked ${replacement}`, { timeout: 5000 }, async () => {
        writeConfig({
          user: { both: entry('user-cmd') },
          local: replacement === 'promotion' ? { both: entry('local-cmd') } : {},
        })
        const { session, fleet, initial, made } = sessionWithStubFleet({ removeTimeoutMs: 30 })
        session._decideMcpSpawnTrust = async () => ({ allowed: true })
        const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
        const { promise: teardown, resolve: release } = Promise.withResolvers()
        initial[0].destroy = async () => { markStopping(); await teardown }
        const removal = session.removeMcpServer('both', replacement === 'promotion' ? 'project' : 'user')
        await stopping
        const adding = replacement === 're-add'
          ? session.addMcpServer('both', entry('replacement'), 'user') : null
        const keepAlive = setTimeout(() => {}, 1000)
        try {
          assert.equal((await (adding || removal)).code, 'MCP_SHUTDOWN_TIMEOUT')
          await removal
          if (action === 'remove') {
            await session.removeMcpServer('both', 'user')
            assert.deepEqual(fleet.getServerStatuses(), [], 'remove drops the pending row')
            assert.deepEqual(session._mcpServerConfigs, [])
            assert.equal(readFileSync(configPath, 'utf8').includes('"both"'), false)
          } else if (action === 'disable' || action === 'enable') {
            assert.deepEqual(await session.setMcpServerEnabled('both', false),
              { found: true, changed: true, status: 'disabled' })
            assert.equal(fleet.getServerStatuses()[0].enabled, false)
            assert.deepEqual(session.getDisabledMcpServers(), ['both'])
            if (action === 'enable') {
              const enabled = await session.setMcpServerEnabled('both', true)
              assert.equal(enabled.changed, true)
              assert.match(enabled.status, /^blocked: previous client is still shutting down$/)
              assert.equal((await session.setMcpServerEnabled('both', true)).changed, false)
              assert.deepEqual(session.getDisabledMcpServers(), [])
            }
          } else if (action === 'replace') {
            assert.equal((await session.addMcpServer('both', entry('latest'), 'project')).code,
              'MCP_SHUTDOWN_TIMEOUT')
            assert.equal(fleet.getServerStatuses()[0].scope, 'project')
          } else {
            await session.destroy()
          }
          assert.equal(made.length, 0, 'controls cannot start a client while shutdown is blocked')
        } finally {
          clearTimeout(keepAlive)
          release()
          await Promise.all([removal, adding])
        }
        await waitFor(() => fleet._removalFailures.size === 0, 'the old shutdown to settle', 300)
        if (['remove', 'disable', 'destroy'].includes(action)) {
          assert.equal(made.length, 0, 'removed, parked or destroyed fleets cannot attach')
          if (action === 'disable') {
            assert.equal(fleet.getServerStatuses()[0].status, 'disabled')
            await session.setMcpServerEnabled('both', true)
            assert.equal(made.length, 1, 'a parked winner can be enabled after shutdown')
            assert.equal(fleet.getServerStatuses()[0].status, 'connected')
          }
        } else {
          assert.equal(made.length, 1, 'exactly one current winner attaches')
          assert.equal(made[0].cfg, session._mcpServerConfigs[0])
          assert.equal(fleet.getServerStatuses()[0].status, 'connected')
          if (action === 'replace') assert.equal(made[0].cfg.command, 'latest')
        }
      })
    }
  }

  it('#10252 timed-out replacement cannot attach during child-session teardown', { timeout: 5000 }, async (t) => {
    writeConfig({
      user: { both: { command: process.execPath, args: [MCP_STUB] } },
      local: { both: entry('local-cmd') },
    })
    const parent = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const fleet = new MCPFleet(parent._mcpServerConfigs, {
      log: QUIET,
      permissionManager: parent._permissions,
      trustStorePath: join(tmpHome, 'mcp-trust.json'),
      removeTimeoutMs: 30,
    })
    parent._mcpFleet = fleet
    // Keep the real factory and destructors; delay only their completion.
    const predecessor = fleet.clients[0]
    const destroyPredecessor = predecessor.destroy.bind(predecessor)
    const { promise: oldStopped, resolve: releaseOld } = Promise.withResolvers()
    t.mock.method(predecessor, 'destroy', async () => {
      await oldStopped
      await destroyPredecessor()
    })
    const child = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const childFleet = new MCPFleet([], { log: QUIET })
    child._mcpFleet = childFleet
    parent._subagentSessions.set('child', child)
    const destroyChildFleet = childFleet.destroy.bind(childFleet)
    const { promise: childStopping, resolve: markChildStopping } = Promise.withResolvers()
    const { promise: childStopped, resolve: releaseChild } = Promise.withResolvers()
    t.mock.method(childFleet, 'destroy', async () => {
      markChildStopping()
      await childStopped
      await destroyChildFleet()
    })
    const timers = []
    const realSetTimeout = globalThis.setTimeout
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      const timer = realSetTimeout(fn, ms, ...args)
      if (ms === 300_000) timers.push(timer)
      return timer
    })
    const keepAlive = setTimeout(() => {}, 1000)
    let destroying
    try {
      assert.equal((await parent.removeMcpServer('both', 'project')).code, 'MCP_SHUTDOWN_TIMEOUT')
      assert.equal(fleet.clients.length, 0, 'the timed-out predecessor is detached')
      assert.equal(fleet.getServerStatuses()[0].scope, 'user', 'the replacement is retained')
      destroying = parent.destroy()
      await childStopping
      assert.equal(parent._destroying, true)
      assert.equal(fleet._destroyed, false, 'the parent is still awaiting its real child destructor')
      assert.equal(parent._permissions.listenerCount('permission_request'), 0, 'permissions were torn down')
      releaseOld()
      await waitFor(() => fleet._removalFailures.size === 0, 'the predecessor shutdown to settle', 300)
      // Observe the real trust gate's asynchronous lock continuation too.
      await new Promise((resolve) => setImmediate(resolve))
      const attachedDuringTeardown = fleet.clients.length
      releaseChild()
      await destroying
      assert.deepEqual({
        attachedDuringTeardown,
        pending: parent._permissions._pendingPermissions.size,
        permissionTimers: parent._permissions._permissionTimers.size,
        trustTimersCreated: timers.length,
        referencedTrustTimers: timers.filter((timer) => timer.hasRef()).length,
      }, {
        attachedDuringTeardown: 0,
        pending: 0,
        permissionTimers: 0,
        trustTimersCreated: 0,
        referencedTrustTimers: 0,
      }, 'teardown must not attach a replacement or leave an invisible trust prompt and timer')
    } finally {
      clearTimeout(keepAlive)
      releaseOld()
      releaseChild()
      await destroying
      await parent.destroy()
      // Clean the reproduced leak even on the unfixed implementation.
      parent._permissions.destroy()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

  it('#10252 a borrowed fleet stays open when its child session is destroyed', async () => {
    writeConfig()
    const parent = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const fleet = new MCPFleet([], { log: QUIET })
    parent._mcpFleet = fleet
    const child = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    child._mcpFleet = fleet
    child._ownsMcpFleet = false
    try {
      await child.destroy()
      assert.equal(fleet._destroyed, false)
      assert.deepEqual(await fleet.addServer({ name: 'later', ...entry('later-cmd') }, { parked: true }),
        { added: true, status: 'disabled' }, 'the parent can still attach to its fleet')
    } finally {
      await parent.destroy()
    }
  })

  it('#10252 completed shutdown clears its timer without deleting a newer pending entry', async (t) => {
    writeConfig({ user: { both: entry('old-cmd') } })
    const { fleet, initial } = sessionWithStubFleet({ removeTimeoutMs: 1000 })
    const cleared = []
    const realClearTimeout = globalThis.clearTimeout
    t.mock.method(globalThis, 'clearTimeout', (timer) => {
      cleared.push(timer)
      return realClearTimeout(timer)
    })
    const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopping(); await teardown }
    const removal = fleet.removeServer('both')
    await stopping
    const newer = Promise.resolve()
    fleet._removing.set('both', newer)
    release()
    assert.equal((await removal).removed, true)
    assert.equal(fleet._removing.get('both'), newer, 'cleanup only owns its original pending entry')
    assert.ok(cleared.some((timer) => timer?.hasRef?.() === false), 'successful shutdown clears its unref deadline')
    fleet._removing.delete('both')
    assert.equal(fleet._removalFailures.size, 0)
  })

  it('#10252 disabling a re-add while shutdown is pending parks the replacement', { timeout: 5000 }, async () => {
    writeConfig({ user: { both: entry('old-cmd') } })
    const { session, fleet, initial, made } = sessionWithStubFleet()
    session._decideMcpSpawnTrust = async () => ({ allowed: true })
    const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopping(); await teardown }
    const removal = session.removeMcpServer('both', 'user')
    await stopping
    const adding = session.addMcpServer('both', entry('replacement'), 'user')
    let disabled
    try {
      await new Promise((resolve) => setImmediate(resolve))
      disabled = await session.setMcpServerEnabled('both', false)
    } finally { release() }
    const [added] = await Promise.all([adding, removal])
    assert.deepEqual(disabled, { found: true, changed: true, status: 'disabled' })
    assert.equal(added.status, 'disabled', 'attachment must honor the latest disable intent')
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
    assert.equal(made.length, 0, 'a parked replacement must never construct a client')
    assert.equal(fleet.clients.length, 0)
    assert.equal(fleet.getServerStatuses()[0].enabled, false)
  })

  for (const replacement of ['add', 're-add', 'promotion']) {
    it(`#10252 ${replacement} waits for an already-detached client's shutdown`, { timeout: 5000 }, async () => {
      writeConfig({
        user: { both: entry('user-cmd'), other: entry('other-cmd') },
        local: replacement === 'add' ? { both: entry('local-cmd') } : {},
        mcpJson: replacement === 'promotion' ? { both: entry('repo-cmd') } : null,
      })
      const { session, fleet, initial, made } = sessionWithStubFleet()
      session._decideMcpSpawnTrust = async () => ({ allowed: true })
      const old = initial.find((c) => c.name === 'both')
      const events = []
      const makeClient = fleet._makeClient
      fleet._makeClient = (cfg) => {
        const client = makeClient(cfg)
        client.start = async function () {
          events.push('start')
          this.started = true
          this.state = 'ready'
        }
        return client
      }
      const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
      const { promise: teardown, resolve: release } = Promise.withResolvers()
      old.destroy = async function () {
        markStopping()
        await teardown
        this.destroyed = true
        events.push('stopped')
      }
      const first = replacement === 'promotion'
        ? session.addMcpServer('both', entry('new-project'), 'project')
        : session.removeMcpServer('both', replacement === 'add' ? 'project' : 'user')
      await stopping
      const second = replacement === 'promotion'
        ? session.removeMcpServer('both', 'project')
        : session.addMcpServer('both', entry('replacement'), replacement === 'add' ? 'project' : 'user')
      try {
        // The second mutation has reached teardown, but the old client has
        // explicitly NOT completed it. No sleeps or process timing involved.
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(old.destroyed, false)
        assert.equal(made.length, 0, 'no replacement client is constructed while its predecessor is stopping')
        assert.deepEqual(events, [], 'no replacement starts during shutdown')
        assert.equal((await session.removeMcpServer('other', 'user')).ok, true,
          'an unrelated server need not wait for this shutdown')
      } finally {
        release()
        await Promise.all([first, second])
      }
      assert.deepEqual(events, ['stopped', 'start'])
      assert.equal(made.length, 1, 'only the current winner starts')
      assert.equal(fleet.clients.length, 1)
      assert.deepEqual(fleet.clients[0].cfg, session._mcpServerConfigs[0])
      assert.equal(fleet.clients[0].cfg.command, replacement === 'promotion' ? 'repo-cmd' : 'replacement')
    })
  }

  it('#9660 overlapping removes delete every definition without reviving a stale survivor', { timeout: 5000 }, async () => {
    writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made, initial } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial.find((c) => c.name === 'both').destroy = async function () {
      markStopped()
      await teardown
      this.destroyed = true
    }

    const projectRemoval = session.removeMcpServer('both', 'project')
    await stopped
    const userRemoval = session.removeMcpServer('both', 'user')
    // An unrelated name must not wait behind this name's teardown.
    let otherFinished = false
    const otherRemoval = session.removeMcpServer('other', 'user').then((r) => { otherFinished = true; return r })
    // Let the second call reach its first await before releasing the first.
    await new Promise((resolve) => setImmediate(resolve))
    const unrelatedWasNotBlocked = otherFinished
    release()
    const results = await Promise.all([projectRemoval, userRemoval, otherRemoval])

    assert.equal(unrelatedWasNotBlocked, true, 'an unrelated name is not serialized behind the teardown')
    assert.ok(results.every((r) => r.ok && r.found))
    assert.deepEqual(fleet.getServerStatuses(), [], 'no stale client or config in the fleet')
    assert.equal(fleet.clients.length, 0)
    assert.deepEqual(lastEmitted(emitted), [], 'no row remains in the published list')
    assert.deepEqual(session._mcpServerConfigs, [])
    assert.equal(made.length, 0, 'a deleted survivor must never be attached')
    const disk = JSON.parse(readFileSync(configPath, 'utf8'))
    assert.deepEqual(disk.mcpServers, {})
    assert.deepEqual(disk.projects[projectCwd].mcpServers, {})
  })

  it('#9660 an add during teardown replaces the provisional survivor and a later remove promotes correctly', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const first = session.removeMcpServer('both', 'project')
    await stopped
    session._decideMcpSpawnTrust = async () => ({ allowed: true })
    const adding = session.addMcpServer('both', entry('new-project'), 'project')
    try {
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(made.length, 0, 'the add waits for the detached predecessor')
    } finally { release() }
    const [added] = await Promise.all([adding, first])
    assert.equal(added.ok, true)
    assert.equal(session._mcpServerConfigs.length, 1, 'one winning definition per name')
    assert.equal(session._mcpServerConfigs[0].command, 'new-project')
    assert.equal(fleet.clients.length, 1)
    assert.equal(fleet.clients[0].cfg.command, 'new-project')
    const replacement = made[0]
    await session.removeMcpServer('both', 'project')
    assert.equal(replacement.destroyed, true, 'the removed project definition cannot keep running')
    assert.equal(fleet.clients[0].cfg.command, 'user-cmd')
    assert.equal((await session.removeMcpServer('both', 'user')).found, true)
    assert.deepEqual(fleet.getServerStatuses(), [])
  })

  it('#10214 a superseded promotion reports neutral wording when removal durability is unconfirmed', {
    timeout: 5000,
    skip: process.platform === 'win32',
  }, async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    let directoryFsyncs = 0
    session._mcpConfigFsync = (_fd, { isDir }) => {
      if (isDir) {
        directoryFsyncs++
        throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' })
      }
    }
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const removal = session.removeMcpServer('both', 'project')
    await stopped
    session._mcpConfigFsync = undefined
    session._decideMcpSpawnTrust = async () => ({ allowed: true })
    const adding = session.addMcpServer('both', entry('new-project'), 'project')
    try {
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(made.length, 0, 'the add waits for the detached predecessor')
    } finally { release() }
    const [added, result] = await Promise.all([adding, removal])
    assert.equal(added.ok, true)
    assert.equal(added.status, 'connected')

    assert.equal(directoryFsyncs, 1, 'the removal attempted directory fsync and it failed')
    assert.equal(result.ok, true)
    assert.equal(result.found, true)
    assert.equal(made.length, 1, 'only the replacement was started')
    assert.equal(fleet.clients[0].cfg.command, 'new-project')
    assert.deepEqual(fleet.getServerStatuses().map((s) => [s.name, s.status]), [['both', 'connected']])
    assert.ok(result.warning.startsWith('The definition was removed,'), result.warning)
    assert.ok(!result.warning.includes('no longer running'), 'the replacement is still running')
    assert.ok(!result.warning.includes('now in effect'), 'the provisional survivor was not promoted')
    assert.ok(result.warning.includes('STORAGE_ERROR'), 'the storage failure is reported')
    assert.ok(result.warning.includes('power loss could restore the removed definition'), 'the durability caveat remains')
  })

  it('#9660 disabling during promotion parks the survivor before it can start', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const removal = session.removeMcpServer('both', 'project')
    await stopped
    let disabled
    try { disabled = await session.setMcpServerEnabled('both', false) } finally { release() }
    await removal
    assert.equal(disabled.found, true)
    assert.equal(made.length, 0, 'no enabled client was constructed')
    assert.equal(fleet.getServerStatuses()[0].status, 'disabled')
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
  })

  it('#9660 toggling another server preserves disable intent while promotion awaits teardown', { timeout: 5000 }, async () => {
    writeConfig({
      user: { both: entry('user-cmd'), other: entry('other-cmd') },
      local: { both: entry('local-cmd') },
    })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial.find((c) => c.name === 'both').destroy = async () => { markStopped(); await teardown }
    const removal = session.removeMcpServer('both', 'project')
    await stopped
    try {
      assert.equal(fleet.getServerStatuses().some((s) => s.name === 'both'), false, 'the survivor is detached')
      assert.equal((await session.setMcpServerEnabled('both', false)).found, true)
      assert.deepEqual(session.getDisabledMcpServers(), ['both'])
      assert.deepEqual(await session.setMcpServerEnabled('other', true), {
        found: true, changed: false, status: 'connected',
      })
    } finally { release() }
    await removal
    assert.equal(made.length, 0, 'the promoted survivor never gets an enabled client')
    assert.equal(fleet.getServerStatuses().find((s) => s.name === 'both').status, 'disabled')
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
  })

  it('#9660 attached-server toggles still sync the fleet disabled set exactly', async () => {
    writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') } })
    const { session, fleet } = sessionWithStubFleet()
    // Stale intent for an attached server (and a removed name) is not retained.
    session._disabledMcpServers = new Set(['both', 'removed'])
    await session.setMcpServerEnabled('other', false)
    assert.deepEqual(fleet.disabledServers, ['other'])
    assert.deepEqual(session.getDisabledMcpServers(), fleet.disabledServers)
    await session.setMcpServerEnabled('both', false)
    assert.deepEqual(fleet.disabledServers, ['both', 'other'])
    assert.deepEqual(session.getDisabledMcpServers(), fleet.disabledServers)
    await session.setMcpServerEnabled('other', true)
    assert.deepEqual(fleet.disabledServers, ['both'])
    assert.deepEqual(session.getDisabledMcpServers(), fleet.disabledServers)
    await session.setMcpServerEnabled('both', true)
    assert.deepEqual(fleet.disabledServers, [])
    assert.deepEqual(session.getDisabledMcpServers(), fleet.disabledServers)
  })

  it('#9662 overlapping removal warns only about completed removal when the survivor was deleted', {
    timeout: 5000,
    skip: process.platform === 'win32',
  }, async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    session._mcpConfigFsync = (_fd, { isDir }) => {
      if (isDir) throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' })
    }
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const first = session.removeMcpServer('both', 'project')
    await stopped
    const second = session.removeMcpServer('both', 'user')
    try {
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(session._mcpServerConfigs, [], 'the write does not wait behind shutdown')
    } finally { release() }
    const [result, removed] = await Promise.all([first, second])
    assert.equal(removed.ok, true)
    assert.equal(result.ok, true)
    assert.equal(result.found, true)
    assert.deepEqual(fleet.getServerStatuses(), [])
    assert.deepEqual(session._mcpServerConfigs, [])
    assert.equal(made.length, 0)
    assert.ok(result.warning.startsWith('The server was removed and is no longer running,'), result.warning)
    assert.ok(!result.warning.includes('now in effect'), 'no deleted survivor is claimed to be active')
    assert.ok(result.warning.includes('power loss could restore it'), 'the durability caveat remains')
  })

  for (const firstRemoved of ['project', 'user']) {
    it(`#10214 adding over a running definition stays consistent when ${firstRemoved} is removed first`, async () => {
      writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') } })
      const { session, initial, fleet, made } = sessionWithStubFleet()
      const emitted = []
      session.on('mcp_servers', (d) => emitted.push(d))
      session._decideMcpSpawnTrust = async () => ({ allowed: true })

      const added = await session.addMcpServer('both', entry('new-project'), 'project')
      assert.equal(added.ok, true)
      const assertWinner = (command, source, scope) => {
        const configs = session._mcpServerConfigs.filter((c) => c.name === 'both')
        assert.equal(configs.length, 1, 'one in-effect session definition')
        assert.equal(configs[0].command, command)
        assert.equal(configs[0].source, source)
        assert.deepEqual(session.mcpServers.map((s) => s.name), ['both', 'other'])
        const clients = fleet.clients.filter((c) => c.name === 'both')
        assert.equal(clients.length, 1, 'one in-effect fleet client')
        assert.deepEqual(clients[0].cfg, configs[0], 'the fleet runs the exact session definition')
        assert.equal(clients[0].started, true)
        assert.deepEqual(lastEmitted(emitted).map((s) => [s.name, s.scope, s.status]), [
          ['both', scope, 'connected'], ['other', 'user', 'connected'],
        ])
      }
      assertWinner('new-project', 'local', 'project')
      assert.equal(added.status, 'connected')
      assert.equal(initial[0].destroyed, true, 'add stops the old client before returning')
      const disk = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.equal(disk.mcpServers.both.command, 'user-cmd', 'the shadow is retained for promotion')
      assert.equal(disk.projects[projectCwd].mcpServers.both.command, 'new-project')
      const projectClient = made[0]

      assert.equal((await session.removeMcpServer('both', firstRemoved)).found, true)
      if (firstRemoved === 'project') {
        assertWinner('user-cmd', 'user', 'user')
        assert.equal(projectClient.destroyed, true, 'removal stops the higher-precedence client')
      } else {
        assertWinner('new-project', 'local', 'project')
        assert.equal(fleet.clients.find((c) => c.name === 'both'), projectClient, 'removing the shadow leaves the winner untouched')
        assert.equal(projectClient.destroyed, false)
      }

      const secondRemoved = firstRemoved === 'project' ? 'user' : 'project'
      assert.equal((await session.removeMcpServer('both', secondRemoved)).found, true)
      assert.deepEqual(session._mcpServerConfigs.map((c) => c.name), ['other'])
      assert.deepEqual(session.mcpServers.map((s) => s.name), ['other'])
      assert.deepEqual(fleet.getServerStatuses().map((s) => s.name), ['other'])
      assert.deepEqual(lastEmitted(emitted).map((s) => s.name), ['other'])
      assert.ok(made.every((c) => c.destroyed), 'no client outlives its last definition')
      assert.equal(initial[1].destroyed, false, 'unrelated clients are untouched')
      const finalDisk = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.equal(finalDisk.mcpServers.both, undefined)
      assert.equal(finalDisk.projects[projectCwd].mcpServers.both, undefined)
    })
  }

  it('#10214 a project add replaces a running .mcp.json definition and removal restores it', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, mcpJson: { both: entry('repo-cmd') } })
    const { session, fleet, initial } = sessionWithStubFleet()
    session._decideMcpSpawnTrust = async () => ({ allowed: true })

    assert.equal((await session.addMcpServer('both', entry('new-project'), 'project')).status, 'connected')
    assert.equal(initial[0].destroyed, true)
    assert.equal(session._mcpServerConfigs.length, 1)
    assert.equal(fleet.clients[0].cfg.command, 'new-project')
    assert.equal((await session.removeMcpServer('both', 'project')).found, true)
    assert.equal(session._mcpServerConfigs.length, 1)
    assert.deepEqual(fleet.clients[0].cfg, session._mcpServerConfigs[0])
    assert.equal(fleet.clients[0].cfg.command, 'repo-cmd')
  })

  it('#10214 a project add before start replaces the config without constructing a fleet', async () => {
    writeConfig({ user: { both: entry('user-cmd') } })
    const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    session._decideMcpSpawnTrust = async () => ({ allowed: true })

    assert.equal((await session.addMcpServer('both', entry('new-project'), 'project')).status, 'configured')
    assert.equal(session._mcpFleet, null)
    assert.equal(session._mcpServerConfigs.length, 1)
    assert.equal(session._mcpServerConfigs[0].command, 'new-project')
    assert.equal((await session.removeMcpServer('both', 'project')).found, true)
    assert.equal(session._mcpServerConfigs.length, 1)
    assert.equal(session._mcpServerConfigs[0].command, 'user-cmd')
  })

  it('#10214 replacing a disabled name keeps its new definition parked', async () => {
    writeConfig({ user: { both: entry('user-cmd') } })
    const { session, fleet, made } = sessionWithStubFleet({ disabled: ['both'] })
    session._decideMcpSpawnTrust = async () => ({ allowed: true })

    assert.equal((await session.addMcpServer('both', entry('new-project'), 'project')).status, 'disabled')
    assert.equal(session._mcpServerConfigs.length, 1)
    assert.equal(session._mcpServerConfigs[0].command, 'new-project')
    assert.equal(made.length, 0, 'replacement does not start a disabled server')
    assert.deepEqual(fleet.getServerStatuses().map((s) => [s.scope, s.status]), [['project', 'disabled']])
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
    assert.equal((await session.setMcpServerEnabled('both', true)).changed, true)
    assert.deepEqual(fleet.clients[0].cfg, session._mcpServerConfigs[0])
    assert.equal(fleet.clients[0].started, true)
  })

  for (const action of ['remove', 'destroy']) {
    it(`#10214 ${action} during replacement teardown prevents a stale add`, { timeout: 5000 }, async () => {
      writeConfig({ user: { both: entry('user-cmd') } })
      const { session, fleet, initial, made } = sessionWithStubFleet()
      session._decideMcpSpawnTrust = async () => ({ allowed: true })
      const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
      const { promise: teardown, resolve: release } = Promise.withResolvers()
      initial[0].destroy = async () => { markStopped(); await teardown }
      const adding = session.addMcpServer('both', entry('new-project'), 'project')
      await stopped
      const removals = []
      try {
        assert.equal(fleet.clients.length, 0, 'replacement waits for the old client to stop')
        assert.equal(made.length, 0)
        if (action === 'remove') {
          removals.push(session.removeMcpServer('both', 'user'))
          removals.push(session.removeMcpServer('both', 'project'))
          assert.deepEqual(session._mcpServerConfigs, [], 'both removals persist during shutdown')
        } else {
          await session.destroy()
        }
      } finally { release() }
      assert.equal((await adding).ok, true, 'the add was persisted before teardown')
      assert.ok((await Promise.all(removals)).every((r) => r.found))
      assert.equal(made.length, 0, 'a superseded add cannot start a client')
      assert.deepEqual(fleet.getServerStatuses(), [])
      if (action === 'remove') assert.deepEqual(session._mcpServerConfigs, [])
    })
  }

  it('#9660 promotion honours a disable marked in the fleet before its teardown finishes', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const disabling = session.setMcpServerEnabled('both', false)
    await stopped
    assert.deepEqual(session.getDisabledMcpServers(), [], 'session sync still awaits teardown')
    try {
      await session.removeMcpServer('both', 'project')
    } finally { release() }
    await disabling
    assert.equal(made.length, 0)
    assert.equal(fleet.getServerStatuses()[0].status, 'disabled')
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
  })

  it('#9660 destroying a session during teardown cannot delay another remove until after destruction', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, initial, fleet, made } = sessionWithStubFleet()
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const first = session.removeMcpServer('both', 'project')
    await stopped
    const second = session.removeMcpServer('both', 'user')
    await new Promise((resolve) => setImmediate(resolve))
    await session.destroy()
    const atDestroy = readFileSync(configPath, 'utf8')
    release()
    await Promise.all([first, second])
    assert.equal(readFileSync(configPath, 'utf8'), atDestroy, 'no queued write after destroy')
    assert.deepEqual(session._mcpServerConfigs, [])
    assert.deepEqual(fleet.getServerStatuses(), [])
    assert.equal(made.length, 0)
  })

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

  // #8561 — the handler's stamped acknowledgement, driven against the REAL
  // session and its real cached snapshot. These are the outcomes the old
  // "name absent from the broadcast" ack could not express: the row survives.
  describe('request-stamped acknowledgement', () => {
    const drive = async (session, scope) => {
      const sent = []
      const ctx = nsCtx({
        sessionManager: {
          getSession: (id) => (id === 'sess-1' ? { session } : null),
          serializeState: () => {},
        },
        send: () => {},
        broadcast: () => {},
        broadcastToSession: () => {},
      })
      ctx.transport.send = (ws, msg) => { sent.push(msg) }
      const client = { id: 'c1', activeSessionId: 'sess-1', isPrimaryToken: true }
      await settingsHandlers.remove_mcp_server(
        { readyState: 1 }, client,
        { type: 'remove_mcp_server', name: 'both', scope, requestId: 'rm-real-1' }, ctx,
      )
      return sent
    }

    it('removing the in-effect project definition: the stamped list STILL has the name, now with scope user', async () => {
      writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
      const { session } = sessionWithStubFleet()

      const sent = await drive(session, 'project')

      assert.equal(sent.length, 1, 'one message, and it is not an error')
      assert.equal(sent[0].type, 'mcp_servers')
      assert.equal(sent[0].requestId, 'rm-real-1')
      assert.equal(sent[0].sessionId, 'sess-1')
      const rows = sent[0].servers.filter((s) => s.name === 'both')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].scope, 'user')
      assert.equal('requestId' in session.getMcpServersSnapshot(), false, 'the cached snapshot is never stamped')
    })

    it('MIRROR: removing the shadowed user definition: stamped list unchanged, still project', async () => {
      writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
      const { session } = sessionWithStubFleet()
      const before = []
      session.on('mcp_servers', (d) => before.push(d))

      const sent = await drive(session, 'user')

      assert.equal(sent.length, 1)
      assert.equal(sent[0].requestId, 'rm-real-1')
      const rows = sent[0].servers.filter((s) => s.name === 'both')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].scope, 'project')
      assert.deepEqual(sent[0].servers, before[before.length - 1].servers, 'the list equals the one the session just emitted')
    })

    it('#9662 reports a directory fsync durability warning to the operator and requesting client', {
      skip: process.platform === 'win32',
    }, async () => {
      const marker = 'fixture-value-must-stay-in-config'
      const privatePath = join(tmpHome, 'private-directory')
      const detail = `EIO: fsync failed, ${privatePath}`
      writeConfig({ user: { both: entry('user-cmd', { env: { FIXTURE: marker } }) } })
      const session = new ClaudeByokSession({
        cwd: projectCwd,
        mcpConfigPath: configPath,
        _mcpConfigFsync: (_fd, { isDir }) => {
          if (isDir) throw Object.assign(new Error(detail), { code: 'EIO' })
        },
      })
      const logs = []
      const listener = (e) => logs.push(e)
      addLogListener(listener)
      let sent
      try {
        sent = await drive(session, 'user')
      } finally {
        removeLogListener(listener)
      }
      assert.equal(sent.length, 1)
      assert.equal(sent[0].type, 'mcp_servers', 'a successful remove stays successful')
      assert.equal(sent[0].requestId, 'rm-real-1')
      assert.deepEqual(sent[0].servers, [])
      assert.ok(/power loss could restore/.test(sent[0].warning), 'the client receives the durability caveat')
      assert.ok(!JSON.stringify(sent).includes(privatePath), 'the path never reaches the client frame')
      assert.ok(sent[0].warning.includes('STORAGE_ERROR'), 'a fixed generic storage code is safe to send')
      assert.ok(logs.some((e) => e.message.includes(detail)), 'the full error remains in the operator log')
      const warns = logs.filter((e) => e.level === 'warn' && e.message.includes(sent[0].warning))
      assert.equal(warns.length, 1, 'the operator receives the same warning exactly once')
      assert.equal(warns[0].sessionId, 'sess-1')
      assert.ok(!JSON.stringify({ sent, logs }).includes(marker), 'no config value leaks')
      assert.equal('warning' in session.getMcpServersSnapshot(), false, 'warning is a requester notice, not cached state')
    })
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

  const attachmentWarning = 'The remaining MCP definition could not be started and will be tried in the next session.'

  const parkedWarning = 'The remaining MCP definition could not be listed in this session. It stays turned off.'

  for (const held of [true, false]) {
    it(`#10237 a turned-off name left on disk stays off after another server is toggled (held=${held})`, async (t) => {
      writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') }, local: { both: entry('local-cmd') } })
      const { session, fleet } = sessionWithStubFleet({ disabled: ['both'] })
      if (held) {
        t.mock.method(fleet, 'addServer', async () => { throw new Error('fixture attach failure') })
      } else {
        await fleet.removeServer('both')
        session._mcpServerConfigs = session._mcpServerConfigs.filter((c) => c.name !== 'both')
      }
      assert.equal((await session.removeMcpServer('both', 'project')).ok, true)
      await session.setMcpServerEnabled('other', false)
      assert.deepEqual(session.getDisabledMcpServers(), ['both', 'other'])
      await session.setMcpServerEnabled('other', true)
      assert.deepEqual(session.getDisabledMcpServers(), ['both'])
    })
  }

  it('#10237 a disable that only the fleet knows is kept when the attach fails', async (t) => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet } = sessionWithStubFleet()
    t.mock.method(fleet, 'addServer', async (cfg) => {
      fleet._disabled.add(cfg.name)
      throw new Error('fixture attach failure')
    })
    const res = await session.removeMcpServer('both', 'project')
    assert.equal(res.warning, parkedWarning)
    assert.deepEqual(session.getDisabledMcpServers(), ['both'])
  })

  for (const later of ['add', 'remove']) {
    it(`#10237 no retry is promised when a newer ${later} lands during the rollback teardown`, { timeout: 5000 }, async (t) => {
      writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
      const { session, fleet, made } = sessionWithStubFleet()
      session._decideMcpSpawnTrust = async () => ({ allowed: true })
      const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
      const { promise: gate, resolve: release } = Promise.withResolvers()
      const add = fleet.addServer.bind(fleet)
      t.mock.method(fleet, 'addServer', async (cfg, opts) => {
        const result = await add(cfg, opts)
        if (cfg.command !== 'user-cmd') return result
        made.at(-1).destroy = async () => { markStopping(); await gate }
        throw new Error('fixture attach failure')
      })
      const removing = session.removeMcpServer('both', 'project')
      await stopping
      const next = later === 'add'
        ? session.addMcpServer('both', entry('new-project'), 'project')
        : session.removeMcpServer('both', 'user')
      await new Promise((resolve) => setImmediate(resolve))
      release()
      const [res, second] = await Promise.all([removing, next])
      assert.deepEqual(res, { ok: true, found: true })
      assert.equal(second.ok, true)
      assert.deepEqual(session._mcpServerConfigs.map((c) => c.command), later === 'add' ? ['new-project'] : [])
      assert.deepEqual(fleet.getServerStatuses().map((s) => s.name), later === 'add' ? ['both'] : [])
      assert.equal(session._diskOnlyMcpNames.size, 0)
    })
  }

  it('#10237 a failed promotion that will not shut down is not reported as a clean removal', { timeout: 5000 }, async (t) => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made } = sessionWithStubFleet()
    fleet._removeTimeoutMs = 20
    const keepAlive = setTimeout(() => {}, 4000)
    t.after(() => clearTimeout(keepAlive))
    const { promise: gate, resolve: release } = Promise.withResolvers()
    const add = fleet.addServer.bind(fleet)
    t.mock.method(fleet, 'addServer', async (...args) => {
      await add(...args)
      made.at(-1).destroy = () => gate
      throw new Error('fixture attach failure')
    })
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))
    try {
      const res = await session.removeMcpServer('both', 'project')
      assert.equal(res.ok, false)
      assert.equal(res.found, true)
      assert.equal(res.code, 'MCP_SHUTDOWN_TIMEOUT')
      assert.match(res.error, /shutdown could not be confirmed/)
      assert.deepEqual(session._mcpServerConfigs, [])
      assert.deepEqual(lastEmitted(emitted), fleet.getServerStatuses())
    } finally { release() }
  })

  for (const stored of [false, true]) {
    for (const disabled of [false, true]) {
      for (const durabilityUnconfirmed of [false, true]) {
        it(`#10237 throwing attach (${stored ? 'after' : 'before'} storing, disabled=${disabled}, durability=${durabilityUnconfirmed}) rolls back coherently`, {
          skip: durabilityUnconfirmed && process.platform === 'win32',
        }, async (t) => {
          writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') }, local: { both: entry('local-cmd') } })
          const { session, fleet, made, initial } = sessionWithStubFleet({ disabled: disabled ? ['both'] : [] })
          const emitted = []
          session.on('mcp_servers', (d) => emitted.push(d))
          const detail = `fixture attach failure: ${join(tmpHome, 'private-directory')}`
          const logs = []
          const listener = (e) => logs.push(e)
          addLogListener(listener)
          t.after(() => removeLogListener(listener))
          if (durabilityUnconfirmed) {
            session._mcpConfigFsync = (_fd, { isDir }) => { if (isDir) throw new Error(detail) }
          }
          const add = fleet.addServer.bind(fleet)
          t.mock.method(fleet, 'addServer', async (...args) => {
            if (stored) await add(...args)
            throw new Error(detail)
          })

          const res = await session.removeMcpServer('both', 'project')

          assert.equal(res.ok, true)
          assert.equal(res.found, true)
          assert.deepEqual(session._mcpServerConfigs.map((c) => c.name), ['other'])
          assert.deepEqual(session.mcpServers.map((c) => c.name), ['other'], 'metadata drops the failed promotion')
          assert.deepEqual(fleet.getServerStatuses().map((s) => s.name), ['other'])
          assert.deepEqual(fleet.clients, initial.filter((c) => c.name === 'other'))
          assert.ok(made.every((c) => c.destroyed), 'any partially attached client is torn down')
          assert.deepEqual(session.getDisabledMcpServers(), disabled ? ['both'] : [], 'disk survivor retains disabled intent')
          assert.deepEqual(fleet.disabledServers, [], 'no parked ghost remains in the fleet')
          assert.deepEqual(lastEmitted(emitted), fleet.getServerStatuses())
          assert.ok(res.warning.endsWith(disabled ? parkedWarning : attachmentWarning), res.warning)
          assert.equal(res.warning.includes('STORAGE_ERROR'), durabilityUnconfirmed)
          assert.ok(!JSON.stringify({ res, emitted }).includes(detail), 'raw error stays off the wire')
          assert.ok(logs.some((e) => e.message.includes(detail)), 'operator log keeps the detail')
          const disk = JSON.parse(readFileSync(configPath, 'utf8'))
          assert.equal(disk.projects[projectCwd].mcpServers.both, undefined)
          assert.equal(disk.mcpServers.both.command, 'user-cmd')
        })
      }
    }
  }

  for (const stored of [false, true]) {
    it(`#10237 a newer add wins while the failed promotion is pending (${stored ? 'after' : 'before'} storing)`, { timeout: 5000 }, async (t) => {
      writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
      const { session, fleet } = sessionWithStubFleet()
      const emitted = []
      session.on('mcp_servers', (d) => emitted.push(d))
      session._decideMcpSpawnTrust = async () => ({ allowed: true })
      const { promise: attaching, resolve: markAttaching } = Promise.withResolvers()
      const { promise: gate, resolve: release } = Promise.withResolvers()
      const add = fleet.addServer.bind(fleet)
      t.mock.method(fleet, 'addServer', async (cfg, opts) => {
        if (cfg.command !== 'user-cmd') return add(cfg, opts)
        if (stored) await add(cfg, opts)
        markAttaching()
        await gate
        throw new Error('fixture attach failure')
      })
      const removing = session.removeMcpServer('both', 'project')
      await attaching
      let added
      try {
        added = await session.addMcpServer('both', entry('new-project'), 'project')
      } finally { release() }
      const res = await removing

      assert.equal(added.ok, true)
      assert.equal(res.ok, true)
      assert.equal(res.warning, undefined, 'the newer add is running, so nothing is left to retry')
      assert.deepEqual(session._mcpServerConfigs.map((c) => c.command), ['new-project'])
      assert.deepEqual(session.mcpServers.map((c) => c.name), ['both'])
      assert.deepEqual(fleet.getServerStatuses().map((s) => [s.name, s.status, s.scope]), [['both', 'connected', 'project']])
      assert.equal(fleet.clients[0].cfg, session._mcpServerConfigs[0])
      assert.deepEqual(session.getDisabledMcpServers(), [])
      assert.deepEqual(lastEmitted(emitted), fleet.getServerStatuses())
    })
  }

  for (const stored of [false, true]) {
    for (const disabled of [false, true]) {
      it(`#10237 throwing fleet creation (${stored ? 'after' : 'before'} storing, disabled=${disabled}) rolls back the survivor`, async (t) => {
        writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
        const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath, disabledMcpServers: disabled ? ['both'] : [] })
        session._processReady = true
        const emitted = []
        session.on('mcp_servers', (d) => emitted.push(d))
        t.mock.method(session, '_ensureMcpFleet', async () => {
          if (stored) {
            // Constructor shares the config array, as the real ensure path does.
            session._mcpFleet = new MCPFleet(session._mcpServerConfigs, { log: QUIET, disabledServers: session.getDisabledMcpServers() })
          }
          throw new Error('fixture fleet creation failure')
        })

        const res = await session.removeMcpServer('both', 'project')

        assert.deepEqual(res, { ok: true, found: true, warning: disabled ? parkedWarning : attachmentWarning })
        assert.deepEqual(session._mcpServerConfigs, [])
        assert.deepEqual(session.mcpServers, [])
        assert.deepEqual(session._mcpFleet?.getServerStatuses() || [], [])
        assert.deepEqual(session._mcpFleet?.clients || [], [])
        assert.deepEqual(session.getDisabledMcpServers(), disabled ? ['both'] : [])
        assert.deepEqual(lastEmitted(emitted), [])
      })
    }
  }

  for (const withFleet of [false, true]) {
    for (const disabled of [false, true]) {
      it(`#10237 removing a name never held gains nothing (fleet=${withFleet}, disabled=${disabled})`, async (t) => {
        writeConfig({ user: { other: entry('other-cmd') } })
        const { session, fleet, made } = withFleet
          ? sessionWithStubFleet()
          : { session: new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath }) }
        session._processReady = true
        if (disabled) session._disabledMcpServers.add('both')
        // Disk gains the name after this session took its config snapshot.
        writeConfig({ user: { both: entry('user-cmd'), other: entry('other-cmd') }, local: { both: entry('local-cmd') } })
        if (process.platform !== 'win32') {
          session._mcpConfigFsync = (_fd, { isDir }) => { if (isDir) throw new Error('fixture fsync failure') }
        }
        const before = session._mcpServerConfigs.slice()
        const rows = session._buildMcpServersPayload()
        const emitted = []
        session.on('mcp_servers', (d) => emitted.push(d))
        const trust = t.mock.method(session._permissions, 'requestMcpTrust', async () => false)
        const ensure = t.mock.method(session, '_ensureMcpFleet', async () => { throw new Error('unexpected fleet creation') })
        const attach = fleet && t.mock.method(fleet, 'addServer', async () => { throw new Error('unexpected attachment') })

        const res = await session.removeMcpServer('both', 'project')

        assert.deepEqual(session._mcpServerConfigs, before)
        assert.deepEqual(session.mcpServers.map((c) => c.name), ['other'])
        assert.deepEqual(lastEmitted(emitted), rows)
        assert.equal(session._mcpFleet, fleet || null)
        assert.equal(made?.length || 0, 0)
        assert.equal(trust.mock.callCount(), 0)
        assert.equal(ensure.mock.callCount(), 0)
        assert.equal(attach?.mock.callCount() || 0, 0)
        assert.deepEqual(session.getDisabledMcpServers(), disabled ? ['both'] : [])
        assert.equal(res.ok, true)
        assert.equal(res.found, true)
        if (process.platform !== 'win32') {
          assert.ok(res.warning.startsWith('The definition was removed,'), res.warning)
          assert.ok(res.warning.includes('STORAGE_ERROR'), res.warning)
        }
        const disk = JSON.parse(readFileSync(configPath, 'utf8'))
        assert.equal(disk.projects[projectCwd].mcpServers.both, undefined)
        assert.equal(disk.mcpServers.both.command, 'user-cmd')
      })
    }
  }

  it('#10237 an unheld name still joins its detached client shutdown without promoting', { timeout: 5000 }, async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, initial, made } = sessionWithStubFleet()
    const { promise: stopping, resolve: markStopping } = Promise.withResolvers()
    const { promise: gate, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopping(); await gate }
    session._mcpServerConfigs = []
    session._refreshMcpServerMetadata()
    const detached = fleet.removeServer('both')
    await stopping
    let finished = false
    const removing = session.removeMcpServer('both', 'project').then((r) => { finished = true; return r })
    try {
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(finished, false, 'the remove must join the already-detached shutdown')
    } finally { release() }
    const [res] = await Promise.all([removing, detached])
    assert.deepEqual(res, { ok: true, found: true })
    assert.deepEqual(session._mcpServerConfigs, [])
    assert.deepEqual(fleet.getServerStatuses(), [])
    assert.equal(fleet.clients.length, 0)
    assert.equal(made.length, 0)
  })

  it('#10237 a shutdown timeout thrown by attach defers the survivor instead of dropping it', async (t) => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made } = sessionWithStubFleet()
    const remove = fleet.removeServer.bind(fleet)
    t.mock.method(fleet, 'removeServer', async (name) => {
      const result = await remove(name)
      // Simulate another teardown timing out between removal and attachment.
      fleet._removalFailures.set(name, Object.assign(new Error('fixture timeout'), { code: 'MCP_SHUTDOWN_TIMEOUT' }))
      return result
    })
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))

    const res = await session.removeMcpServer('both', 'project')

    assert.deepEqual(res, { ok: true, found: true })
    assert.deepEqual(session._mcpServerConfigs.map((c) => c.command), ['user-cmd'])
    assert.deepEqual(session.mcpServers.map((c) => c.name), ['both'])
    assert.deepEqual(fleet.getServerStatuses().map((s) => [s.name, s.status]), [['both', 'blocked: previous client is still shutting down']])
    assert.deepEqual(lastEmitted(emitted), fleet.getServerStatuses())
    assert.deepEqual(session.getDisabledMcpServers(), [])
    assert.equal(fleet.clients.length, 0)
    assert.equal(made.length, 0)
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

  it('a session torn down while the old definition stops does not start the promoted one (B)', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made } = sessionWithStubFleet()
    const realRemove = fleet.removeServer.bind(fleet)
    fleet.removeServer = async (name) => {
      const r = await realRemove(name)
      session._destroying = true // destroy() lands between the two awaits
      return r
    }

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true)
    assert.equal(made.length, 0, 'no client was built for the survivor')
  })

  it('#9660 destroy during teardown leaves a still-configured survivor detached', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, initial, made } = sessionWithStubFleet()
    session._processReady = true
    const { promise: stopped, resolve: markStopped } = Promise.withResolvers()
    const { promise: teardown, resolve: release } = Promise.withResolvers()
    initial[0].destroy = async () => { markStopped(); await teardown }
    const removal = session.removeMcpServer('both', 'project')
    await stopped
    try {
      await session.destroy()
      assert.equal(session._mcpServerConfigs[0].command, 'user-cmd', 'survivor is still configured at destroy')
    } finally { release() }
    await removal
    assert.equal(session._mcpFleet, null, 'destroyed session cannot acquire a new fleet')
    assert.equal(fleet.clients.length, 0)
    assert.equal(made.length, 0)
  })

  it('_ensureMcpFleet\'s own teardown guard builds no fleet when the session is destroying (no-fleet branch)', async () => {
    // Pins the EXISTING guard inside _ensureMcpFleet (it returns null while
    // _destroying). It cannot fail from the `!this._destroying` check added to
    // removeMcpServer; the fleet-branch test above is the one that covers that.
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    session._processReady = true
    session._destroying = true

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.found, true)
    assert.equal(session._mcpFleet, null)
  })

  it('a name the user disabled stays parked when a different definition is promoted (D)', async () => {
    writeConfig({ user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } })
    const { session, fleet, made } = sessionWithStubFleet({ disabled: ['both'] })
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))
    assert.equal(made.length, 0)

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.found, true)
    assert.equal(made.length, 0, 'the survivor was NOT started behind the user\'s back')
    const row = lastEmitted(emitted).find((s) => s.name === 'both')
    assert.equal(row.status, 'disabled')
    assert.equal(row.enabled, false)
    assert.equal(row.scope, 'user')
    assert.deepEqual(session.getDisabledMcpServers(), ['both'], 'still persisted as disabled')
    // Enabling works as usual and starts the SURVIVING definition.
    await session.setMcpServerEnabled('both', true)
    assert.equal(made.length, 1)
    assert.equal(made[0].cfg.command, 'user-cmd')
    assert.equal(fleet.getServerStatuses().find((s) => s.name === 'both').status, 'connected')
  })

  it('a promotion keeps the row at its position in the list (E)', async () => {
    writeConfig({
      user: { aaa: entry('a-cmd'), both: entry('user-cmd'), zzz: entry('z-cmd') },
      local: { both: entry('local-cmd') },
    })
    const { session } = sessionWithStubFleet()
    const emitted = []
    session.on('mcp_servers', (d) => emitted.push(d))
    const before = session._buildMcpServersPayload().map((s) => s.name)
    assert.equal(before.length, 3)
    const pos = before.indexOf('both')

    await session.removeMcpServer('both', 'project')

    const after = lastEmitted(emitted).map((s) => s.name)
    assert.deepEqual(after, before, 'same order, same position for the promoted row')
    assert.equal(after.indexOf('both'), pos)
    assert.deepEqual(session._mcpServerConfigs.map((c) => c.name), before)
    assert.deepEqual(session.mcpServers.map((m) => m.name), before)
  })

  // Windows has no directory fsync (the config writer skips it there), so the
  // injected failure below never runs and no caveat is produced: POSIX only,
  // like the #7070 directory-fsync cases in byok-session.test.js.
  it('the durability caveat says what is true for each outcome (C)', { skip: process.platform === 'win32' }, async () => {
    const failDir = (_t, { isDir }) => { if (isDir) throw new Error('eio') }
    const run = async (cfg, scope) => {
      writeConfig(cfg)
      const { session } = sessionWithStubFleet()
      session._mcpConfigFsync = failDir
      return session.removeMcpServer('both', scope)
    }
    const both = { user: { both: entry('user-cmd') }, local: { both: entry('local-cmd') } }
    const promoted = await run(both, 'project')
    assert.ok(/shadowed is now in effect/.test(promoted.warning), promoted.warning)
    assert.ok(!/no longer running/.test(promoted.warning), promoted.warning)
    const shadowed = await run(both, 'user')
    assert.ok(/server in effect was not changed/.test(shadowed.warning), shadowed.warning)
    assert.ok(!/no longer running/.test(shadowed.warning), shadowed.warning)
    const gone = await run({ user: { both: entry('user-cmd') } }, 'user')
    assert.ok(/removed and is no longer running/.test(gone.warning), gone.warning)
  })
})

// #8561 review: promotion must go through the SAME trust gate as any spawn. These
// use the fleet's REAL _makeClient (no stubbed client factory) and the real mcp
// stub fixture as the child, with a fake trust requester standing in for the user.
describe('#8561 promotion goes through the spawn-trust gate', () => {
  let tmpHome
  let projectCwd
  let configPath
  let originalTrustPath
  let originalApiKey
  let session

  beforeEach(() => {
    tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-mcp-promote-trust-')))
    projectCwd = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-mcp-promote-trust-cwd-')))
    configPath = join(tmpHome, '.claude.json')
    originalTrustPath = process.env.CHROXY_MCP_TRUST_PATH
    originalApiKey = process.env.ANTHROPIC_API_KEY
    process.env.CHROXY_MCP_TRUST_PATH = join(tmpHome, 'mcp-trust.json')
    // Assembled at run time: a non-secret placeholder, never a literal key.
    process.env.ANTHROPIC_API_KEY = ['sk', 'ant', 'fixture', 'not', 'real'].join('-')
    session = null
  })

  afterEach(async () => {
    if (session) await session.destroy()
    if (originalTrustPath) process.env.CHROXY_MCP_TRUST_PATH = originalTrustPath
    else delete process.env.CHROXY_MCP_TRUST_PATH
    if (originalApiKey) process.env.ANTHROPIC_API_KEY = originalApiKey
    else delete process.env.ANTHROPIC_API_KEY
    rmSync(tmpHome, { recursive: true, force: true })
    rmSync(projectCwd, { recursive: true, force: true })
  })

  const stubEntry = (tag) => ({ command: process.execPath, args: [MCP_STUB, tag], env: {} })
  const writeBoth = () => writeFileSync(configPath, JSON.stringify({
    mcpServers: { both: stubEntry('user') },
    projects: { [projectCwd]: { mcpServers: { both: stubEntry('local') } } },
  }))

  /** Requester: the local definition is trusted at start; the survivor is decided by `decide`. */
  function wireTrust(s, decide) {
    const asked = []
    s._permissions.requestMcpTrust = async (req) => {
      asked.push(req)
      return req.args[1] === 'local' ? true : decide(req)
    }
    return asked
  }

  it('an untrusted survivor is not spawned until trust is granted', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const asked = wireTrust(session, () => gate)
    await session.start()
    assert.equal(asked.length, 1)

    const removal = session.removeMcpServer('both', 'project')
    await waitFor(() => asked.length >= 2, 'the survivor to raise its own trust prompt')
    assert.equal(asked.length, 2, 'the survivor raised its own trust prompt')
    assert.equal(asked[1].source, 'user', 'the prompt names the surviving definition\'s scope')
    assert.equal(asked[1].args[1], 'user')
    const pending = session._mcpFleet.clients.find((c) => c.name === 'both')
    assert.notEqual(pending.state, 'ready', 'not spawned while the prompt is pending')

    release(true)
    const res = await removal
    assert.equal(res.ok, true)
    assert.equal(session._mcpFleet.getServerStatuses().find((s) => s.name === 'both').status, 'connected')
  })

  it('a denied survivor is never spawned and lists as failed; the removal still succeeds', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const asked = wireTrust(session, () => false)
    await session.start()

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true)
    assert.equal(res.found, true)
    assert.equal(asked.length, 2)
    const row = session._mcpFleet.getServerStatuses().find((s) => s.name === 'both')
    assert.equal(row.status, 'failed')
    assert.equal(row.scope, 'user')
    const client = session._mcpFleet.clients.find((c) => c.name === 'both')
    assert.equal(client.state, 'dead')
  })

  it('#9660 a remove cancels the promoted client promptly while its trust prompt is pending', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const { promise: gate, resolve: release } = Promise.withResolvers()
    const asked = wireTrust(session, () => gate)
    await session.start()
    const first = session.removeMcpServer('both', 'project')
    await waitFor(() => asked.length === 2, 'the survivor trust prompt')
    const fleet = session._mcpFleet
    const pending = fleet.clients[0]
    let timer
    let completed
    const second = session.removeMcpServer('both', 'user')
    try {
      completed = await Promise.race([
        second.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 250) }),
      ])
    } finally {
      clearTimeout(timer)
      release(true)
      await Promise.all([first, second])
    }
    assert.equal(completed, true, 'remove completes without waiting for user consent')
    assert.equal(pending._destroyed, true)
    assert.equal(pending._child, null, 'consent granted after removal never spawns the survivor')
    assert.deepEqual(fleet.getServerStatuses(), [])
    assert.deepEqual(session._mcpServerConfigs, [])
  })

  it('a parked (user-disabled) survivor still goes through the trust gate when it is enabled later', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath, disabledMcpServers: ['both'] })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const asked = wireTrust(session, () => gate)
    await session.start()
    assert.equal(asked.length, 0, 'a disabled name raises no prompt at start')

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.ok, true)
    assert.equal(res.found, true)
    assert.equal(asked.length, 0, 'promotion into the parked state raised no trust prompt')
    assert.equal(session._mcpFleet.clients.some((c) => c.name === 'both'), false, 'no client was built by the removal')
    const parked = session._mcpFleet.getServerStatuses().find((s) => s.name === 'both')
    assert.equal(parked.status, 'disabled')
    assert.equal(parked.scope, 'user')

    const enabling = session.setMcpServerEnabled('both', true)
    await waitFor(() => asked.length >= 1, 'the enable to raise a trust prompt for the surviving definition')
    assert.equal(asked.length, 1)
    assert.equal(asked[0].source, 'user', 'the prompt names the surviving definition\'s scope')
    assert.equal(asked[0].command, process.execPath)
    assert.equal(asked[0].args[1], 'user', 'the prompt carries the user definition\'s args, not the removed project one')
    const pending = session._mcpFleet.clients.find((c) => c.name === 'both')
    assert.notEqual(pending.state, 'ready', 'not ready while the prompt is pending')
    assert.notEqual(session._mcpFleet.getServerStatuses().find((s) => s.name === 'both').status, 'connected')

    release(true)
    const enabled = await enabling
    assert.equal(enabled.found, true)
    assert.equal(session._mcpFleet.getServerStatuses().find((s) => s.name === 'both').status, 'connected')
  })

  it('a parked survivor denied at enable is listed failed and no child runs', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath, disabledMcpServers: ['both'] })
    const asked = wireTrust(session, () => false)
    await session.start()
    await session.removeMcpServer('both', 'project')

    await session.setMcpServerEnabled('both', true)

    assert.equal(asked.length, 1)
    assert.equal(asked[0].args[1], 'user')
    assert.equal(session._mcpFleet.getServerStatuses().find((s) => s.name === 'both').status, 'failed')
    assert.equal(session._mcpFleet.clients.find((c) => c.name === 'both').state, 'dead')
  })

  it('with no fleet yet but a ready process, the survivor goes into the fleet _ensureMcpFleet builds', async () => {
    writeBoth()
    session = new ClaudeByokSession({ cwd: projectCwd, mcpConfigPath: configPath })
    const asked = wireTrust(session, () => true)
    session._processReady = true
    assert.equal(session._mcpFleet, null)

    const res = await session.removeMcpServer('both', 'project')

    assert.equal(res.found, true)
    assert.ok(session._mcpFleet, 'a fleet was built on the ensure path')
    assert.equal(asked.length, 1, 'only the survivor was ever spawned, and it was asked about')
    assert.equal(asked[0].args[1], 'user')
    const row = session._mcpFleet.getServerStatuses().find((s) => s.name === 'both')
    assert.equal(row.status, 'connected')
    assert.equal(row.scope, 'user')
  })
})
