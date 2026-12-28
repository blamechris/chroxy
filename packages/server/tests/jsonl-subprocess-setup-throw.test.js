/**
 * #10116: JsonlSubprocessSession (codex-exec, gemini) hands the prompt to the child in argv
 * at `spawn()`. The wiring after it (readline, the stream guard, the listeners) used to run
 * unguarded before `await launchOutcome`, so a throw there rejected the call before the
 * child's `spawn` event reported admission. The input handler reads a send that settles
 * with no outcome as one that wrote nothing and returns the continuation seed, while the
 * child already has the transcript: the next input would send it again.
 *
 * The throw is injected by replacing the stream guard, the one wiring step that lives in its
 * own module. Then, with the real input handler, SessionManager and a real jsonl provider
 * running a node shim: a continued session's first input carries the transcript exactly
 * once, with and without that throw.
 */
import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

let throwInGuard = 0
// Throw later instead: when the child's runtime `error` listener is attached, the last
// wiring step, so its `close` handler is already wired when the child is abandoned.
let throwAtErrorWiring = 0
const realGuard = await import('../src/child-stream-guard.js')
mock.module('../src/child-stream-guard.js', {
  namedExports: {
    ...realGuard,
    guardChildStreams: (...args) => {
      if (throwInGuard > 0) {
        throwInGuard--
        throw new Error('stream guard wiring failed')
      }
      const out = realGuard.guardChildStreams(...args)
      if (throwAtErrorWiring > 0) {
        throwAtErrorWiring--
        const child = args[0]
        const on = child.on
        child.on = function (event, fn) {
          if (event === 'error') {
            child.on = on
            throw new Error('error listener wiring failed')
          }
          return on.call(this, event, fn)
        }
      }
      return out
    },
  },
})
const { JsonlSubprocessSession } = await import('../src/jsonl-subprocess-session.js')
const { SessionManager } = await import('../src/session-manager.js')
const { handleSessionMessage } = await import('../src/ws-message-handlers.js')
const { buildContinuationSeed } = await import('../src/archive-continuation.js')
const { nsCtx } = await import('./test-helpers.js')

const tmp = mkdtempSync(join(tmpdir(), 'jsonl-setup-throw-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
afterEach(() => { throwInGuard = 0; throwAtErrorWiring = 0 })

const shimPath = join(tmp, 'shim.mjs')
writeFileSync(shimPath, [
  '#!/usr/bin/env node',
  `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'done' }) + '\n')})`,
  'process.exit(0)',
].join('\n'))
chmodSync(shimPath, 0o755)

// A child that stays up for a while, so a later turn is still running when an abandoned
// child's close arrives.
const slowShimPath = join(tmp, 'slow-shim.mjs')
writeFileSync(slowShimPath, [
  '#!/usr/bin/env node',
  `setTimeout(() => { process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'done' }) + '\n')}); process.exit(0) }, 400)`,
].join('\n'))
chmodSync(slowShimPath, 0o755)

const MARK = 'the archived question about flags'
const waitFor = async (pred, what) => {
  for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(pred(), what)
}

/** A jsonl provider running the node shim; `handed` records every prompt handed to a child. */
function makeProvider({ binary = process.execPath } = {}) {
  const handed = []
  class ShimProvider extends JsonlSubprocessSession {
    static get binaryCandidates() { return [binary] }
    static get resolvedBinary() { return binary }
    static get apiKeyEnv() { return 'TEST_API_KEY' }
    static get providerName() { return 'shim' }
    static get displayLabel() { return 'Shim' }
    static get messageIdPrefix() { return 'shim' }
    _buildArgs(text) { handed.push(text); return [text === 'slow' ? slowShimPath : shimPath, text] }
    _buildChildEnv() { return process.env }
    _processJsonlLine(event, ctx) {
      if (event.type === 'done') {
        ctx.didEmitResult = true
        this.emit('result', { cost: null, duration: null, usage: null, sessionId: null })
      }
    }
  }
  const session = new ShimProvider({ cwd: tmp })
  session._processReady = true
  const errors = []
  session.on('error', (e) => errors.push(e))
  return { session, handed, errors }
}

/** Await the call from inside a promise continuation, recording admission and settle order. */
async function order(session, opts = {}) {
  const seen = []
  await Promise.resolve()
  const call = session.sendMessage('hi', undefined, { ...opts, onInputAdmission: (a) => seen.push(a.status) })
  let error = null
  call.then(() => seen.push('settled'), (err) => { error = err; seen.push('rejected') })
  await call.catch(() => {})
  await new Promise((r) => setImmediate(r))
  return { seen, error }
}

describe('jsonl-subprocess: a throw in the wiring after spawn (#10116)', () => {
  it('a launched child: admission is reported before the call rejects, and the session is left idle', async () => {
    const { session, errors } = makeProvider()
    throwInGuard = 1
    const { seen, error } = await order(session)
    assert.deepEqual(seen, ['accepted', 'rejected'], 'accepted first, then the call rejects')
    assert.match(error?.message ?? '', /stream guard wiring failed/)
    assert.equal(session._isBusy, false, 'not stuck busy')
    assert.equal(session._process, null)
    assert.equal(session._skillsPrepended, false, 'the next send still injects the skills (#3225)')
    assert.ok(errors.some((e) => /could not be started/.test(e.message)), 'surfaced as a session error')
    // The session takes the next turn normally.
    const next = await order(session)
    assert.deepEqual(next.seen, ['accepted', 'settled'])
    await waitFor(() => !session._isBusy, 'the next turn ended')
  })

  it('an abandoned child (its close handler already wired) does not touch a later turn or emit for itself', async () => {
    const { session } = makeProvider()
    let results = 0
    session.on('result', () => { results++ })
    throwAtErrorWiring = 1
    const { seen, error } = await order(session)
    assert.deepEqual(seen, ['accepted', 'rejected'])
    assert.match(error?.message ?? '', /error listener wiring failed/)
    assert.equal(session._isBusy, false)
    assert.equal(session._skillsPrepended, false, 'the next send still injects the skills (#3225)')
    // A later turn starts at once and is still running when the abandoned child closes.
    await session.sendMessage('slow', undefined, {})
    const live = session._process
    assert.ok(live, 'premise: the later turn has a child')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(session._isBusy, true, 'the abandoned child\'s close did not clear the later turn\'s busy state')
    assert.equal(session._process, live, 'nor its process')
    assert.equal(results, 0, 'the abandoned child emitted no result of its own')
    await waitFor(() => !session._isBusy, 'the later turn ended')
    assert.equal(results, 1, 'only the later turn\'s result')
  })

  it('a binary that cannot launch: rejected before the call rejects', async () => {
    const { session } = makeProvider({ binary: '/nonexistent/no/such/binary' })
    throwInGuard = 1
    const { seen } = await order(session)
    assert.deepEqual(seen, ['rejected', 'rejected'], 'the launch outcome (rejected), then the call rejects')
    assert.equal(session._isBusy, false)
  })
})

describe('continuation seed with the real input handler and a real jsonl provider (#10116)', () => {
  function setup() {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
    const p = makeProvider()
    mgr._sessions.set('s1', { session: p.session, name: 'S', cwd: tmp })
    const seed = buildContinuationSeed([
      { type: 'message', messageType: 'user_input', content: MARK },
      { type: 'message', messageType: 'response', content: 'the archived answer' },
    ])
    mgr._continuationSeeds.set('s1', { seed: { ...seed, name: 'Old work', archivedAt: 99 }, claimed: false, claimedAt: 0, token: null })
    const settles = []
    const realSettle = mgr.settleContinuationSeed.bind(mgr)
    mgr.settleContinuationSeed = (id, token, consumed) => { settles.push(consumed); return realSettle(id, token, consumed) }
    const sent = []
    const ctx = nsCtx({
      sessionManager: mgr,
      send: mock.fn((_ws, m) => sent.push(m)),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
      updatePrimary: mock.fn(),
      getPrimary: mock.fn(),
      checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      pendingPermissions: new Map(),
      clients: new Map(),
    })
    const client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
    const input = async (data, id) => {
      await handleSessionMessage({}, client, { type: 'input', data, clientMessageId: id }, ctx)
      await waitFor(() => !p.session._isBusy, `the turn for ${id} ended`)
    }
    return { mgr, ...p, settles, input, teardown: () => { p.session.destroy(); mgr.destroyAll() } }
  }

  it('the first input carries the transcript in argv and consumes it once; the next input is plain', async () => {
    const t = setup()
    try {
      await t.input('first', 'u1')
      assert.equal(t.handed.length, 1)
      assert.ok(t.handed[0].includes(MARK) && t.handed[0].endsWith('User request:\nfirst'))
      assert.equal(t.mgr._continuationSeeds.has('s1'), false, 'consumed')
      assert.deepEqual(t.settles, [true])
      await t.input('second', 'u2')
      assert.equal(t.handed[1], 'second')
    } finally {
      t.teardown()
    }
  })

  it('a throw in the wiring after the child got the transcript: consumed, never returned, so it is not sent again', async () => {
    const t = setup()
    try {
      throwInGuard = 1
      await t.input('first', 'u1')
      // The wiring throw leaves the session idle at once; the launch outcome follows.
      await waitFor(() => t.settles.length > 0, 'the claim was settled')
      assert.ok(t.handed[0].includes(MARK), 'premise: the child was handed the transcript')
      assert.equal(t.mgr._continuationSeeds.has('s1'), false, 'consumed')
      assert.deepEqual(t.settles, [true], 'settled once, as consumed; never returned')
      await t.input('second', 'u2')
      assert.equal(t.handed[1], 'second', 'the next input does not carry the transcript again')
      assert.equal(t.handed.filter((a) => a.includes(MARK)).length, 1)
    } finally {
      t.teardown()
    }
  })
})

describe('jsonl-subprocess: an old child never clears a newer turn\'s state (#10119)', () => {
  // Mutation M10: the `this._process === proc || this._process === null` guard in the
  // close and error handlers. A newer turn is modelled by a different process object
  // installed (and busy) while the old child is still wired.
  const newerTurn = (session) => {
    const newer = { pid: undefined, isNewerTurn: true }
    session._process = newer
    session._isBusy = true
    session._busyClearedOwed = true
    return newer
  }

  it('the old child\'s close leaves the newer turn\'s process and busy state alone', async () => {
    const { session } = makeProvider()
    await session.sendMessage('slow', undefined, {})
    const old = session._process
    assert.ok(old, 'premise: a child is running')
    const newer = newerTurn(session)
    try {
      await new Promise((resolve) => old.once('close', resolve))
      await new Promise((r) => setImmediate(r))
      assert.equal(session._process, newer, 'the newer turn\'s process is kept')
      assert.equal(session._isBusy, true, 'still busy')
      assert.equal(session._busyClearedOwed, true, 'its owed refresh is kept')
    } finally {
      session._process = null
      session._isBusy = false
      session.destroy()
    }
  })

  it('the old child\'s runtime error leaves the newer turn\'s process and busy state alone', async () => {
    const { session } = makeProvider()
    await session.sendMessage('slow', undefined, {})
    const old = session._process
    assert.ok(old, 'premise: a child is running')
    const newer = newerTurn(session)
    try {
      old.emit('error', new Error('late stream failure'))
      await new Promise((r) => setImmediate(r))
      assert.equal(session._process, newer)
      assert.equal(session._isBusy, true)
      assert.equal(session._busyClearedOwed, true)
    } finally {
      old.kill()
      session._process = null
      session._isBusy = false
      session.destroy()
    }
  })

  it('control: the current turn\'s own close does clear its state', async () => {
    const { session } = makeProvider()
    await session.sendMessage('slow', undefined, {})
    await waitFor(() => !session._isBusy, 'the turn ended')
    assert.equal(session._process, null)
  })
})

describe('jsonl-subprocess: an abandoned child is killed with escalation (#10119)', () => {
  it('a child that ignores SIGTERM is SIGKILLed after the grace window', async () => {
    const { session } = makeProvider()
    const proc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')"], { stdio: ['ignore', 'pipe', 'pipe'] })
    await new Promise((resolve) => proc.stdout.once('data', resolve))
    const exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve(signal)))
    try {
      session._abandonLaunchedChild(proc, new Error('wiring failed'), null)
      const signal = await Promise.race([exited, new Promise((r) => setTimeout(() => r('still running'), 4000))])
      if (process.platform === 'win32') {
        // taskkill /T /F ends the tree on the first pass; Node reports no signal name.
        assert.notEqual(signal, 'still running', 'the child is dead after the first pass')
      } else {
        assert.equal(signal, 'SIGKILL', 'escalated past the ignored SIGTERM')
      }
    } finally {
      try { proc.kill('SIGKILL') } catch { /* gone */ }
    }
  })

  it('a worker that ignores SIGTERM survives its parent\'s exit, and is SIGKILLed by the forced pass (#10119)', async () => {
    const { session } = makeProvider()
    // The parent honours SIGTERM (exits at once); its grandchild ignores it.
    const parentSrc = `
      const { spawn } = require('node:child_process')
      const w = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
      process.on('SIGTERM', () => process.exit(0))
      setTimeout(() => console.log('gpid ' + w.pid), 300)
      setInterval(() => {}, 1000)
    `
    const proc = spawn(process.execPath, ['-e', parentSrc], { stdio: ['ignore', 'pipe', 'pipe'] })
    let gpid = null
    await new Promise((resolve) => proc.stdout.on('data', (d) => {
      const m = /gpid (\d+)/.exec(String(d))
      if (m) { gpid = Number(m[1]); resolve() }
    }))
    const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
    const parentExited = new Promise((resolve) => proc.once('exit', resolve))
    try {
      assert.equal(alive(gpid), true, 'premise: the worker is running')
      session._abandonLaunchedChild(proc, new Error('wiring failed'), null)
      await parentExited
      // POSIX only: on Windows taskkill /T /F ends the whole tree on the first pass, so the
      // worker never outlives its parent; the assertion below is then the whole check.
      if (process.platform !== 'win32') assert.equal(alive(gpid), true, 'premise: the worker ignored SIGTERM and outlived its parent')
      await waitFor(() => !alive(gpid), 'the forced pass to kill the worker')
    } finally {
      try { process.kill(gpid, 'SIGKILL') } catch { /* gone */ }
      try { proc.kill('SIGKILL') } catch { /* gone */ }
    }
  })

  it('a child with no valid pid is never signalled', () => {
    const { session } = makeProvider()
    for (const pid of [undefined, 0, -1, NaN]) {
      const calls = []
      const standIn = { pid, kill: (sig) => calls.push(sig), once: () => {}, on: () => {}, stdout: null, stderr: null }
      session._abandonLaunchedChild(standIn, new Error('launch failed'), null)
      assert.deepEqual(calls, [], `pid ${pid}: no signal`)
    }
  })
})
