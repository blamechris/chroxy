/**
 * #7589 — the create/destroy race on a container environment, driven through
 * the REAL create handler (`create_session`) and the REAL cascade
 * (`destroyEnvironmentWithSessions`), not a hand-written read→tag sequence.
 *
 * Two things are pinned here:
 *
 *   1. The FORCED cascade window. `destroy({ force })` skips the #7562
 *      live-sessions check, and it used to take its `_destroying` marker only
 *      AFTER `await _acquireLock`. Another operation holding that lock across a
 *      docker call is a real macrotask gap, and a `create_session` that ran in it
 *      passed `getContainerInfo`, attached a session, and was then
 *      `docker rm -f`ed from under with no clean teardown and no
 *      `session_destroyed`. The marker is now taken before the first `await`.
 *
 *   2. The LOAD-BEARING INVARIANT behind the unforced fix (#7575): the create
 *      path runs `getContainerInfo` → `createSession` → `addSession` with no
 *      `await` between them. The #7575 test reproduced that sequence by hand
 *      inside a mocked backend, so nothing noticed if the handler stopped being
 *      synchronous. These cells call the handler itself.
 */
import { describe, it, before, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { EventEmitter } from 'events'
import { SessionManager } from '../src/session-manager.js'
import { EnvironmentManager } from '../src/environment-manager.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import {
  destroyEnvironmentWithSessions,
  ENVIRONMENT_HAS_LIVE_SESSIONS,
} from '../src/environments/destroy-with-sessions.js'
import { createSpy, makeSessionIndexCtx, nsCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { makeTempDir } from './helpers/entry-point-call-site.js'

const sessionCwd = makeTempDir('chroxy-session-cwd-')
after(() => rmSync(sessionCwd, { recursive: true, force: true }))

before(async () => {
  const { registerProvider } = await import('../src/providers.js')
  class AtomicityProvider extends EventEmitter {
    constructor(opts) {
      super()
      this.cwd = opts.cwd
      this.model = opts.model || null
      this.permissionMode = opts.permissionMode || 'approve'
      this.isRunning = false
      this.resumeSessionId = null
    }
    static get capabilities() { return {} }
    start() {}
    destroy() {}
    sendMessage() {}
    interrupt() {}
    setModel() {}
    setPermissionMode() {}
  }
  declareUnknownCustomization(AtomicityProvider)
  registerProvider('test-env-atomicity', AtomicityProvider)
  // The create handler forces `provider: 'docker-sdk'` whenever an environmentId
  // is given. Stand the real Docker SDK session down for this file (each test
  // file is its own process, so the registry change does not leak) so the REAL
  // handler can run end to end without a daemon or a container.
  registerProvider('docker-sdk', AtomicityProvider)
})

/** A promise whose resolve is handed out — the test's hand on a backend call. */
function gate() {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}
const macrotask = () => new Promise((resolve) => setImmediate(resolve))

describe('#7589 create/destroy atomicity through the real handler and cascade', () => {
  let tmpDir, envManager, mgr, removed, restartGate, restartEntered, destroyGate, destroyFailure, imageGate, imageFailure

  beforeEach(() => {
    removed = []
    restartGate = null
    restartEntered = null
    destroyGate = null
    destroyFailure = null
    imageGate = null
    imageFailure = null
    tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-env-atomicity-'))
    const backend = {
      async createEnvironment() {
        return { containerId: 'atom-ctr', containerCliPath: '/usr/local/lib/cli.js' }
      },
      // Holds the per-environment lock across a real macrotask gap when the test
      // installs a gate: `restart` is a lock-holding operation that does not
      // change `env.status`, so the environment stays `running` throughout.
      async restartEnvironment() {
        if (restartEntered) restartEntered.open()
        if (restartGate) await restartGate.promise
      },
      async destroyEnvironment(containerId) {
        if (destroyGate) await destroyGate.promise
        if (destroyFailure) { const err = destroyFailure; destroyFailure = null; throw err } // one-shot
        removed.push(containerId)
      },
      async removeImage() {
        if (imageGate) await imageGate.promise
        if (imageFailure) { const err = imageFailure; imageFailure = null; throw err } // one-shot
      },
    }
    envManager = new EnvironmentManager({ statePath: join(tmpDir, 'environments.json'), backend })
    mgr = new SessionManager({
      skipPreflight: true,
      maxSessions: 10,
      defaultCwd: sessionCwd,
      stateFilePath: join(tmpDir, 'session-state.json'),
      environmentManager: envManager,
    })
  })

  afterEach(() => {
    try { mgr.destroyAll() } catch { /* already torn down */ }
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const makeEnv = (name = 'atom') => envManager.create({ name, cwd: sessionCwd })

  /** The wire-level create: the real handler, real SessionManager, real EnvironmentManager. */
  function makeHandlerCtx() {
    const sent = []
    const ctx = nsCtx({
      send: createSpy((_ws, msg) => sent.push(msg)),
      broadcast: createSpy(() => {}),
      broadcastToSession: createSpy(),
      broadcastSessionList: createSpy(),
      sendSessionInfo: createSpy(),
      replayHistory: createSpy(),
      reseedActiveAgents: createSpy(),
      syncTerminalMirror: createSpy(),
      ...makeSessionIndexCtx(),
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      pendingPermissions: new Map(),
      environmentManager: envManager,
      sessionManager: mgr,
      _sent: sent,
    })
    return ctx
  }
  const makeClient = () => ({
    id: 'client-1', authenticated: true, activeSessionId: null,
    subscribedSessionIds: new Set(), boundSessionId: null, isPrimaryToken: true,
  })
  function createViaHandler(ctx, envId) {
    return sessionHandlers.create_session({}, makeClient(), { type: 'create_session', environmentId: envId }, ctx)
  }
  const sessionsInEnv = (envId) => mgr.listSessions().filter((s) => mgr.getSession(s.sessionId)?.environmentId === envId)

  // Registered provider name for direct `createSession` calls that must NOT go
  // through the handler's `getContainerInfo` (a replayed create).
  const createDirect = (env) => mgr.createSession({
    cwd: sessionCwd, provider: 'test-env-atomicity', environmentId: env.id, containerId: env.containerId,
  })

  async function parkRestart(env) {
    restartGate = gate()
    restartEntered = gate()
    const restart = envManager.restart(env.id)
    await restartEntered.promise // the lock is now held across a gated docker call
    return { restart } // wrapped: returning the bare promise from an async fn would await it
  }

  // ---- item 2: the forced-cascade window ---------------------------------

  it('a create_session during a forced destroy\'s lock wait is REFUSED, not stranded', async () => {
    const env = await makeEnv()
    const { restart } = await parkRestart(env)

    // The cascade drains an empty env, then `destroy()` queues behind `restart`.
    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    })
    await macrotask() // a real macrotask gap — what a WebSocket message arrives in

    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id)

    restartGate.open()
    await restart
    await cascade

    const refusal = ctx._sent.find((m) => m.type === 'session_error')
    assert.ok(refusal, 'the create must be refused with a session_error')
    assert.ok(/destroying/.test(refusal.message), `refusal should say the environment is being destroyed: ${refusal.message}`)
    assert.equal(mgr.listSessions().length, 0, 'no session may be left behind on the removed container')
    assert.equal(envManager.get(env.id), null)
    assert.deepEqual(removed, [env.containerId])
  })

  it('a session attached by a path that skips getContainerInfo is torn down CLEANLY, not stranded', async () => {
    // Some creates do not re-read the container at attach time (a user-shell
    // create held for host approval replays info captured at request time). The
    // marker cannot stop those, so the cascade must tear them down itself.
    const env = await makeEnv()
    const { restart } = await parkRestart(env)
    const order = []
    mgr.on('session_destroyed', ({ sessionId }) => order.push(`session:${sessionId}`))
    envManager.on('environment_destroyed', ({ id }) => order.push(`env:${id}`))

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    })
    await macrotask()
    const straggler = createDirect(env)
    assert.deepEqual(envManager.get(env.id).sessions, [straggler])

    restartGate.open()
    await restart
    const result = await cascade

    assert.deepEqual(order, [`session:${straggler}`, `env:${env.id}`], 'the straggler dies BEFORE the container goes')
    assert.deepEqual(result.destroyedSessions, [straggler])
    assert.equal(mgr.getSession(straggler), null)
    assert.deepEqual(removed, [env.containerId])
  })

  // ---- #9509: a straggler that attaches DURING the backend teardown --------

  /** Count (and optionally fail) every `destroySession` the cascade issues. */
  function spyDestroySession(failFor = null) {
    const calls = []
    const real = mgr.destroySession.bind(mgr)
    mgr.destroySession = (id, ...rest) => {
      calls.push(id)
      if (id === failFor) throw new Error('session teardown failed')
      return real(id, ...rest)
    }
    return calls
  }

  it('#9509: a session that attaches DURING the backend teardown is torn down cleanly, not stranded', async () => {
    // A deferred create replays container info captured at request time and tags
    // the environment via `SessionManager.createSession` -> `addSession`
    // (session-manager.js, the `_environmentManager?.addSession` call) without
    // `getContainerInfo`. The lock-time `onLiveSessions` already ran, so only a
    // second call after the backend teardown can see it.
    const env = await makeEnv()
    destroyGate = gate()
    const order = []
    mgr.on('session_destroyed', ({ sessionId }) => order.push(`session:${sessionId}`))
    envManager.on('environment_destroyed', ({ id }) => order.push(`env:${id}`))
    const calls = spyDestroySession()

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    })
    await macrotask() // destroy() holds the lock and is parked inside the backend teardown
    const straggler = createDirect(env)
    assert.deepEqual(envManager.get(env.id).sessions, [straggler], 'the deferred create attached mid-teardown')

    destroyGate.open()
    const result = await cascade

    assert.equal(mgr.getSession(straggler), null, 'the session must not survive the environment')
    assert.equal(mgr.listSessions().length, 0)
    assert.deepEqual(order, [`session:${straggler}`, `env:${env.id}`])
    assert.equal(envManager.get(env.id), null)
    assert.deepEqual(result.destroyedSessions, [straggler])
    assert.deepEqual(calls, [straggler], 'destroyed exactly once')
    assert.equal(envManager._destroying.size, 0)
  })

  it('#9509: a failed backend teardown does NOT tear down a session that attached during it', async () => {
    const env = await makeEnv()
    destroyGate = gate()
    destroyFailure = new Error('docker rm failed')
    const calls = spyDestroySession()

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    }).then(() => null, (e) => e)
    await macrotask()
    const survivor = createDirect(env)
    destroyGate.open()
    const err = await cascade

    assert.match(err.message, /docker rm failed/)
    assert.ok(envManager.get(env.id), 'the environment survives a failed teardown')
    assert.ok(mgr.getSession(survivor), 'and so does the session on it')
    assert.deepEqual(calls, [], 'no teardown was issued for it')
    assert.equal(envManager._destroying.size, 0)
  })

  const withSnapshot = async () => {
    const env = await makeEnv()
    env.snapshots = [{ image: 'snap-img' }] // the manager hands back its live record
    assert.ok(envManager.get(env.id).snapshots.length === 1, 'fixture: the snapshot is on the record')
    return env
  }

  it('#9509: a session that attaches DURING the snapshot removal is still torn down before the record goes', async () => {
    const env = await withSnapshot()
    imageGate = gate()
    const order = []
    mgr.on('session_destroyed', ({ sessionId }) => order.push(`session:${sessionId}`))
    envManager.on('environment_destroyed', ({ id }) => order.push(`env:${id}`))

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    })
    await macrotask() // the container is removed; destroy() is parked in removeImage
    assert.deepEqual(removed, [env.containerId])
    const straggler = createDirect(env)
    imageGate.open()
    await cascade

    assert.equal(mgr.getSession(straggler), null)
    assert.deepEqual(order, [`session:${straggler}`, `env:${env.id}`])
    assert.equal(envManager.get(env.id), null)
    assert.equal(envManager._destroying.size, 0)
  })

  it('#9509: a snapshot removal that throws skips the backstop; environment and session survive, mark released', async () => {
    const env = await withSnapshot()
    destroyGate = gate() // the session attaches in the container teardown, BEFORE the snapshot loop
    imageFailure = new Error('rmi failed')
    const calls = spyDestroySession()

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    }).then(() => null, (e) => e)
    await macrotask()
    const survivor = createDirect(env)
    destroyGate.open()
    const err = await cascade

    assert.match(err.message, /rmi failed/)
    assert.ok(envManager.get(env.id), 'the environment survives')
    assert.ok(mgr.getSession(survivor), 'and so does the session on it')
    assert.deepEqual(calls, [])
    assert.equal(envManager._destroying.size, 0)
  })

  it('#9509: a session the cascade already attempted is not destroyed a second time', async () => {
    const env = await makeEnv()
    const stuck = createDirect(env)
    const calls = spyDestroySession(stuck) // its teardown throws and leaves it attached
    destroyGate = gate()

    const cascade = destroyEnvironmentWithSessions({
      environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true,
    })
    await macrotask()
    assert.ok(envManager.get(env.id).sessions.includes(stuck), 'still attached while the teardown is parked')
    destroyGate.open()
    await cascade

    assert.deepEqual(calls, [stuck], 'attempted once by the cascade, never retried by either backstop call')
  })

  it('#9509: the UNFORCED path does not hand attached sessions to onLiveSessions', async () => {
    // Without `force` there is no consent to destroy sessions; the refusal is the
    // whole policy. The residual window is recorded in destroy()'s comment.
    const env = await makeEnv()
    destroyGate = gate()
    const seen = []
    const destroying = envManager.destroy(env.id, { onLiveSessions: (ids) => seen.push(ids) })
    await macrotask()
    createDirect(env)
    destroyGate.open()
    await destroying
    assert.deepEqual(seen, [])
  })

  it('the UNFORCED path is unchanged — a create during its lock wait attaches, and the destroy REFUSES', async () => {
    const env = await makeEnv()
    const { restart } = await parkRestart(env)
    const destroying = envManager.destroy(env.id).then(() => null, (e) => e)
    await macrotask()

    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id)
    assert.equal(ctx._sent.find((m) => m.type === 'session_error'), undefined, 'an unforced destroy takes no early hold')

    restartGate.open()
    await restart
    const err = await destroying
    assert.equal(err?.code, ENVIRONMENT_HAS_LIVE_SESSIONS)
    assert.equal(sessionsInEnv(env.id).length, 1, 'the session survives a refused destroy')
    assert.ok(envManager.get(env.id), 'the environment survives')
    assert.deepEqual(removed, [])
  })

  // ---- the marker is released on every path that does not tear down -------

  it('release path: a forced destroy whose backend teardown throws leaves the environment usable', async () => {
    const env = await makeEnv()
    destroyFailure = new Error('docker rm failed')
    await assert.rejects(
      () => destroyEnvironmentWithSessions({ environmentManager: envManager, sessionManager: mgr, environmentId: env.id, force: true }),
      /docker rm failed/,
    )
    assert.equal(envManager._destroying.has(env.id), false)
    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id)
    assert.equal(ctx._sent.find((m) => m.type === 'session_error'), undefined, 'a create after a failed forced destroy must succeed')
    assert.equal(sessionsInEnv(env.id).length, 1)
  })

  it('release path: a forced destroy refused by authority leaves the environment usable', async () => {
    const env = await makeEnv()
    let authorized = true
    const isAuthorized = () => authorized
    const { restart } = await parkRestart(env)
    // Authority is revoked while the destroy waits for the lock: the mark was
    // already taken, and it must be released when `assertAuthorized` throws.
    const destroying = envManager.destroy(env.id, { force: true, isAuthorized }).then(() => null, (e) => e)
    await macrotask()
    assert.equal(envManager._destroying.has(env.id), true, 'the hold is taken before the lock wait')
    authorized = false
    restartGate.open()
    await restart
    const err = await destroying
    assert.ok(err, 'the destroy must be refused')
    assert.equal(envManager._destroying.has(env.id), false, 'the hold is released on an authority failure')
    assert.ok(envManager.get(env.id), 'the environment survives')
    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id)
    assert.equal(sessionsInEnv(env.id).length, 1)
  })

  it('release path: a forced destroy of an unknown environment leaves no hold behind', async () => {
    await assert.rejects(
      () => envManager.destroy('env-nope', { force: true }),
      /not found/i,
    )
    assert.equal(envManager._destroying.has('env-nope'), false)
    assert.equal(envManager._destroying.size, 0)
  })

  it('release path: a forced destroy that succeeds leaves no hold behind', async () => {
    const env = await makeEnv()
    await envManager.destroy(env.id, { force: true })
    assert.equal(envManager._destroying.size, 0)
  })

  it('holds are COUNTED: one destroy releasing does not clear another\'s mark', async () => {
    const env = await makeEnv()
    destroyGate = gate()
    destroyFailure = new Error('first teardown failed') // one-shot: only A's teardown fails
    // A (unforced) is parked mid-teardown holding the lock; B (forced) queues
    // behind it with its pre-lock hold.
    const a = envManager.destroy(env.id).then(() => null, (e) => e)
    await macrotask()
    const b = envManager.destroy(env.id, { force: true }).then(() => null, (e) => e)
    await macrotask()
    assert.equal(envManager._destroying.get(env.id), 2, 'both destroys hold the marker')

    // A's teardown is parked on the FIRST gate (the backend captured it). Swap in
    // a second gate before releasing the first, so B's own teardown — which reads
    // the variable when it is reached, after A has released — parks on it.
    const firstGate = destroyGate
    destroyGate = gate()
    const secondGate = destroyGate
    firstGate.open()
    const aErr = await a
    assert.match(aErr.message, /first teardown failed/)
    await macrotask() // B has resumed and is parked in ITS teardown
    // A has released. With a flag instead of a count, A's release would have
    // cleared the mark here, with B mid-teardown.
    assert.equal(envManager._destroying.has(env.id), true, 'B still holds the marker after A released')
    assert.equal(envManager._destroying.get(env.id), 1)
    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id)
    const refusal = ctx._sent.find((m) => m.type === 'session_error')
    assert.ok(refusal && /destroying/.test(refusal.message), 'a create while B is mid-teardown is refused')
    assert.equal(mgr.listSessions().length, 0)

    secondGate.open()
    await b // B's own teardown succeeds
    assert.equal(envManager._destroying.size, 0, 'the mark clears when the last holder lets go')
    assert.equal(envManager.get(env.id), null)
  })

  // ---- item 1: the load-bearing atomicity, through the real handler -------

  it('PIN: the real create handler tags the environment SYNCHRONOUSLY — no await between getContainerInfo and addSession', async () => {
    const env = await makeEnv()
    const ctx = makeHandlerCtx()
    createViaHandler(ctx, env.id) // NOT awaited, and no tick is allowed to pass
    assert.equal(sessionsInEnv(env.id).length, 1, 'the session exists the instant the handler returns')
    assert.equal(envManager.get(env.id).sessions.length, 1, 'and the environment is already tagged')
  })

  it('PIN: a create racing an unforced destroy never leaves a session on a destroyed environment', async () => {
    // The invariant, as an outcome rather than a call order: after both settle,
    // every session still alive must belong to an environment that still exists.
    // Clean code resolves each ordering safely — create first: it tags, so the
    // destroy's #7562 check refuses; destroy first: its marker refuses the
    // create. Only a yield between the read and the tag lets a create whose
    // read passed attach DURING a teardown that already saw an empty env.
    //
    // Which pin catches which yield: THIS cell goes red only for a MACROTASK
    // yield (setImmediate, a timer, I/O) — the destroy is parked at its gate
    // across macrotasks, so only a create body that resumes in a later macrotask
    // lands inside the teardown. A MICROTASK yield (`await null`) resumes before
    // the destroy's own lock/check microtasks finish, so it does not go red here;
    // the synchronous PIN above (session exists the instant the handler returns)
    // is the one that catches it.
    const env = await makeEnv()
    destroyGate = gate()
    const ctx = makeHandlerCtx()

    createViaHandler(ctx, env.id) // read + tag (or, with an await inserted, read only)
    const destroying = envManager.destroy(env.id).then(() => null, (e) => e)
    await macrotask() // lets a delayed create body resume; destroy is parked at teardown
    await macrotask()
    createViaHandler(ctx, env.id) // a second create, fully inside the teardown window
    destroyGate.open()
    const err = await destroying
    await macrotask()
    await macrotask()

    for (const s of mgr.listSessions()) {
      const entry = mgr.getSession(s.sessionId)
      if (entry?.environmentId) {
        assert.ok(envManager.get(entry.environmentId),
          `session ${s.sessionId} is stranded on destroyed environment ${entry.environmentId}`)
      }
    }
    // Whichever side won, it must be consistent: a refused destroy keeps the env.
    if (err) assert.equal(err.code, ENVIRONMENT_HAS_LIVE_SESSIONS)
  })
})
