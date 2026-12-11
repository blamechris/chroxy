import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * #9287: the stream-stall and hard-timeout watchdogs end a turn as failed, but used to
 * keep the child. Its late reply was then accepted as a new `message` + `result`, and the
 * retry the user was told to make was written to that same stuck child, so the stuck
 * turn's output could be attributed to the retry. Both watchdogs now RETIRE the child
 * exactly as the #9267 Stop safety timer does: its output and `close` are ignored, the
 * next send (or a follow-up already queued) starts a fresh child `--resume`d from the same
 * conversation, and that child's output is delivered.
 *
 * Same harness as cli-session-stop-timer-late-reply.test.js: every cell goes through the
 * production `_spawnPersistentProcess()` wiring (real readline callback and `close`
 * listener, with their identity guards) on real `node` children, and the tree kill is an
 * injected seam so nothing but the test's own children is ever signalled.
 */

if (typeof mock.module !== 'function') {
  describe('claude-cli: watchdogs vs a late reply (#9287)', () => {
    it('skipped: mock.module requires --experimental-test-module-mocks', (t) => {
      t.skip('re-run with --experimental-test-module-mocks')
    })
  })
} else {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-cli-watchdog-'))
  after(() => rmSync(root, { recursive: true, force: true }))
  const realResolver = await import('../src/utils/resolve-binary.js')
  mock.module('../src/utils/resolve-binary.js', {
    namedExports: { ...realResolver, resolveBinary: () => process.execPath },
  })
  const { CliSession } = await import('../src/cli-session.js')

  // A child that does nothing and ignores the signals, like a hung claude.
  const HUNG = ['-e', "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});setInterval(()=>{},1e6)"]
  const spawned = []
  const sessions = []

  afterEach((t) => {
    t.mock.timers.reset()
    for (const s of sessions.splice(0)) {
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']) {
        if (s[k]) { clearTimeout(s[k]); s[k] = null }
      }
      s._destroying = true
    }
    for (const c of spawned.splice(0)) { try { c.kill('SIGKILL') } catch {} }
  })

  async function until(cond, label) {
    const deadline = Date.now() + 5000
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  const STALL_MS = 60_000
  const HARD_MS = 10 * 60_000
  const WATCHDOGS = [
    {
      name: 'stream stall',
      code: 'stream_stall',
      reason: 'stream_stall',
      opts: { resultTimeoutMs: HARD_MS, hardTimeoutMs: HARD_MS, streamStallTimeoutMs: STALL_MS },
      ms: STALL_MS,
    },
    {
      name: 'hard timeout',
      code: undefined,
      reason: 'hard_timeout',
      opts: { resultTimeoutMs: HARD_MS, hardTimeoutMs: HARD_MS, streamStallTimeoutMs: 0 },
      ms: HARD_MS,
    },
  ]

  /** A session on a real hung child via the production spawn wiring; `start()` spawns another. */
  async function startedSession(opts) {
    const session = new CliSession({ cwd: root, skillsDir: root, repoSkillsDir: null, ...opts })
    sessions.push(session)
    session.on('error', () => {})
    session._scheduleRespawn = () => { session._respawnsScheduled = (session._respawnsScheduled || 0) + 1 }
    session._treeDeps = { isWindows: false, ps: () => '', startTimeOf: () => null, kill: () => {}, taskkill: () => {} }
    session.start = () => { session._spawnPersistentProcess(HUNG); spawned.push(session._child) }
    session._spawnPersistentProcess(HUNG)
    spawned.push(session._child)
    await until(() => session._processReady, 'the first child to be ready')
    return session
  }

  function watch(session) {
    const w = { messages: [], results: [], errors: [], streams: [] }
    session.on('message', (m) => w.messages.push(m))
    session.on('result', (r) => w.results.push(r))
    session.on('error', (e) => w.errors.push(e))
    for (const ev of ['stream_start', 'stream_delta', 'stream_end']) session.on(ev, (d) => w.streams.push([ev, d]))
    return w
  }

  const reply = (text) => JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: 's-1', duration_ms: 1 }) + '\n'

  /** Busy turn on the hung child, then the production watchdog timer fires on the mock clock. */
  async function sendAndFire(t, session, wd, { followUp = null } = {}) {
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
      if (session[k]) { clearTimeout(session[k]); session[k] = null }
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await session.sendMessage('first') // arms the inactivity timers on the MOCK clock
    assert.equal(session._isBusy, true)
    if (followUp) {
      await session.sendMessage(followUp) // busy: parked in the outgoing queue
      assert.equal(session._outgoingQueue.length, 1)
    }
    t.mock.timers.tick(wd.ms)
  }

  const SKIP_WIN = process.platform === 'win32' ? 'posix-signals: needs real SIGTERM-ignoring children' : false

  for (const wd of WATCHDOGS) {
    describe(`claude-cli: ${wd.name} watchdog vs the child's late output (#9287)`, { skip: SKIP_WIN }, () => {
      it('reports the failed turn once, with its terminatedReason and unchanged error', async (t) => {
        const session = await startedSession(wd.opts)
        const w = watch(session)
        await sendAndFire(t, session, wd)
        assert.equal(w.results.length, 1)
        assert.equal(w.results[0].interrupted, true)
        assert.equal(session._isBusy, false)
        assert.equal(w.errors.length, 1)
        if (wd.code) {
          assert.equal(w.errors[0].code, wd.code)
          assert.match(w.errors[0].message, /Try sending again\.$/)
        } else {
          assert.equal(w.errors[0].code, undefined)
          assert.match(w.errors[0].message, /^Response timed out after /)
        }
      })

      it('retires the child: not current, tree-killed, escalated to SIGKILL after the grace', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        const calls = []
        session._killChildTree = (child, opts = {}) => calls.push({ child, force: !!opts.force })
        await sendAndFire(t, session, wd)
        assert.equal(session._child, null)
        assert.deepEqual(calls, [{ child: old, force: false }])
        t.mock.timers.tick(3000)
        assert.deepEqual(calls, [{ child: old, force: false }, { child: old, force: true }])
      })

      it('drops a line the old child writes afterwards: no message, no result, no stream event', async (t) => {
        const session = await startedSession(wd.opts)
        const rl = session._rl
        const w = watch(session)
        await sendAndFire(t, session, wd)
        const results = w.results.length
        const streams = w.streams.length
        // The readline is closed, but its listener is still the production callback and must refuse on identity.
        rl.emit('line', reply('I was only slow.').trim())
        rl.emit('line', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } } }))
        assert.equal(w.messages.length, 0)
        assert.equal(w.results.length, results, 'no second result')
        assert.equal(w.streams.length, streams, 'no stream event')
      })

      it('the old child\'s later close: no second result, no "exited unexpectedly", no respawn', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        const w = watch(session)
        await sendAndFire(t, session, wd)
        const results = w.results.length
        const errors = w.errors.length
        old.emit('close', 137)
        assert.equal(w.results.length, results)
        assert.equal(w.errors.length, errors, 'no "exited unexpectedly" error')
        assert.equal(session._respawnsScheduled || 0, 0)
        assert.equal(session._child, null, 'nothing was auto-respawned')
      })

      it('the next send starts a fresh child with --resume, and its output is delivered', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        const oldRl = session._rl
        const w = watch(session)
        session._sessionId = 's-1' // known from the first child's system.init
        const argvs = []
        const spawn = session._spawnPersistentProcess.bind(session)
        session._spawnPersistentProcess = (args) => { argvs.push(args); spawn(HUNG) }
        delete session.start // the production start(): builds the argv, then spawns
        await sendAndFire(t, session, wd)
        await session.sendMessage('retry')
        await until(() => session._processReady && session._child && session._child !== old, 'the fresh child')
        spawned.push(session._child)
        assert.equal(argvs.length, 1)
        const i = argvs[0].indexOf('--resume')
        assert.notEqual(i, -1, 'the fresh child resumes the conversation')
        assert.equal(argvs[0][i + 1], 's-1')
        oldRl.emit('line', reply('stuck turn, late').trim())
        assert.equal(w.messages.some((m) => m.content === 'stuck turn, late'), false, 'the retry is not given the stuck turn\'s output')
        const before = w.results.length
        session._rl.emit('line', reply('fresh answer').trim())
        assert.equal(w.results.length, before + 1)
        assert.equal(w.messages.some((m) => m.content === 'fresh answer'), true)
      })

      it('the old child\'s late close after the fresh child is up leaves the fresh child alone', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        const w = watch(session)
        await sendAndFire(t, session, wd)
        await session.sendMessage('retry')
        await until(() => session._processReady && session._child && session._child !== old, 'the fresh child')
        const fresh = session._child
        const results = w.results.length
        old.emit('close', 0)
        assert.equal(w.results.length, results)
        assert.equal(session._child, fresh)
        assert.equal(session._processReady, true)
        assert.equal(session._respawnsScheduled || 0, 0)
      })

      it('a follow-up already queued when the watchdog fires is delivered by the fresh child, once', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        const sent = []
        const realSend = session.sendMessage.bind(session)
        session.sendMessage = (prompt, ...rest) => { sent.push(prompt); return realSend(prompt, ...rest) }
        const w = watch(session)
        await sendAndFire(t, session, wd, { followUp: 'queued' })
        sent.length = 0 // count only what the watchdog's restart dispatches
        await until(() => session._processReady && session._child && session._child !== old, 'the fresh child')
        await until(() => sent.includes('queued') && session._outgoingQueue.length === 0, 'the follow-up dispatch')
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(sent.filter((p) => p === 'queued').length, 1)
        assert.equal(session._isBusy, true)
        spawned.push(session._child)
        session._rl.emit('line', reply('answer to the follow-up').trim())
        assert.equal(w.messages.some((m) => m.content === 'answer to the follow-up'), true)
      })

      it('retires before the result: a listener that sends starts a new child and nothing reaches the old one', async (t) => {
        const session = await startedSession(wd.opts)
        const old = session._child
        let oldWrites = 0
        const realWrite = old.stdin.write.bind(old.stdin)
        old.stdin.write = (...a) => { oldWrites++; return realWrite(...a) }
        session.on('result', () => { oldWrites = 0; session.sendMessage('from-listener') })
        await sendAndFire(t, session, wd)
        assert.notEqual(session._child, old)
        await until(() => session._processReady && session._child !== old, 'the fresh child')
        assert.equal(oldWrites, 0)
      })

      it('with nothing queued no child is spawned: the session stays revivable', async (t) => {
        const session = await startedSession(wd.opts)
        let starts = 0
        const realStart = session.start
        session.start = () => { starts++; return realStart() }
        await sendAndFire(t, session, wd)
        assert.equal(starts, 0)
        assert.equal(session._child, null)
        assert.equal(session._stoppedByUser, true)
      })

      it('expires a pending permission exactly once and forgets the retired child\'s background shells', async (t) => {
        const session = await startedSession(wd.opts)
        const expired = []
        session.on('permission_expired', (e) => expired.push(e))
        session.trackBackgroundShell({ shellId: 'wd1', command: 'tail -f log' })
        for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
          if (session[k]) { clearTimeout(session[k]); session[k] = null }
        }
        t.mock.timers.enable({ apis: ['setTimeout'] })
        await session.sendMessage('first')
        // Registered without the pause side effect so the watchdog timers stay armed.
        session._pendingPermissionIds.add('perm-1')
        t.mock.timers.tick(wd.ms)
        assert.equal(expired.length, 1, 'expired once, whichever path got there first')
        assert.equal(session._pendingPermissionIds.size, 0)
        assert.equal(session.getPendingBackgroundShells().length, 0)
      })
    })
  }

  // #9287 follow-up: the stall timer must not retire a child that is silently running a foreground tool.
  const line = (o) => JSON.stringify(o)
  const toolStart = (id) => line({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Bash', input: {} } } })
  const toolStop = () => line({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  const assistantWithTool = (id) => line({ type: 'assistant', message: { id: 'm-1', role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'make' } }] } })
  const toolResult = (id, isError = false) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: isError ? 'denied' : 'ok', ...(isError ? { is_error: true } : {}) }] } })

  describe('claude-cli: stream-stall timer vs a silent foreground tool (#9287)', { skip: SKIP_WIN }, () => {
    const wd = WATCHDOGS[0]
    const hard = WATCHDOGS[1]

    /** Busy turn whose tool_use block has STARTED streaming (no stop yet), unless `complete`. */
    async function busyWithTool(t, opts, { complete = true } = {}) {
      const session = await startedSession(opts)
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
        if (session[k]) { clearTimeout(session[k]); session[k] = null }
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      await session.sendMessage('run the build')
      session._rl.emit('line', toolStart('tool-1'))
      if (complete) {
        session._rl.emit('line', toolStop())
        assert.equal(session._turnToolIds.size, 1, 'positive control: the tool is executing')
      }
      return session
    }

    it('does not fire (or retire) while a tool runs silently past streamStallTimeoutMs', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      const child = session._child
      const w = watch(session)
      t.mock.timers.tick(STALL_MS * 4)
      assert.equal(session._isBusy, true)
      assert.equal(session._child, child, 'the child is not retired')
      assert.equal(w.results.length, 0)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 0)
    })

    it('re-arms once the tool_result arrives and fires on the silence after it', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      const child = session._child
      const w = watch(session)
      t.mock.timers.tick(STALL_MS * 3)
      session._rl.emit('line', toolResult('tool-1'))
      assert.equal(session._turnToolIds.size, 0)
      t.mock.timers.tick(STALL_MS - 1)
      assert.equal(session._isBusy, true, 'a full window of silence has not passed yet')
      t.mock.timers.tick(1)
      assert.equal(session._isBusy, false)
      assert.equal(session._child, null)
      assert.notEqual(session._child, child)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
    })

    it('the hard timeout still fires during a long tool and retires the child', async (t) => {
      const session = await busyWithTool(t, hard.opts)
      const w = watch(session)
      t.mock.timers.tick(HARD_MS)
      assert.equal(session._isBusy, false)
      assert.equal(session._child, null)
      assert.equal(w.results.length, 1)
      assert.equal(w.results[0].interrupted, true)
    })

    it('silence while the tool_use block is still streaming (no stop yet) IS a stall: fires and retires', async (t) => {
      const session = await busyWithTool(t, wd.opts, { complete: false })
      assert.equal(session._turnToolIds.size, 0, 'the half-streamed call is not executing')
      const w = watch(session)
      t.mock.timers.tick(STALL_MS)
      assert.equal(session._isBusy, false)
      assert.equal(session._child, null, 'retired')
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
    })

    it('a stream without partial events: the full assistant message starts the execution window, once', async (t) => {
      const session = await startedSession(wd.opts)
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
        if (session[k]) { clearTimeout(session[k]); session[k] = null }
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      await session.sendMessage('run the build')
      session._rl.emit('line', assistantWithTool('tool-9'))
      session._rl.emit('line', assistantWithTool('tool-9')) // a repeated partial message: no double add
      assert.equal(session._turnToolIds.size, 1)
      t.mock.timers.tick(STALL_MS * 3)
      assert.equal(session._isBusy, true, 'the tool is executing, not stalled')
      session._rl.emit('line', toolResult('tool-9'))
      session._rl.emit('line', assistantWithTool('tool-9')) // late repeat after the result: not re-added
      assert.equal(session._turnToolIds.size, 0)
      t.mock.timers.tick(STALL_MS)
      assert.equal(session._isBusy, false, 'stall re-armed after the result')
    })

    it('content_block_stop then the full assistant message does not double-add', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      session._rl.emit('line', assistantWithTool('tool-1'))
      assert.equal(session._turnToolIds.size, 1)
      session._rl.emit('line', toolResult('tool-1'))
      assert.equal(session._turnToolIds.size, 0, 'one result drains it')
    })

    it('a real turn end (a result line) empties the set and the next turn arms the stall timer', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      session._rl.emit('line', reply('done').trim()) // the child ends the turn with the tool unresolved
      assert.equal(session._isBusy, false)
      assert.equal(session._turnToolIds.size, 0)
      await session.sendMessage('next turn')
      assert.equal(session._isBusy, true)
      assert.notEqual(session._streamStallTimeout, null, 'the stall timer is armed again')
      const w = watch(session)
      t.mock.timers.tick(STALL_MS)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
    })
    it('an idle-time tool_use (a backgrounded subagent\'s sidechain) leaves nothing behind for the next turn', async (t) => {
      const session = await startedSession(wd.opts)
      assert.equal(session._isBusy, false)
      session._rl.emit('line', assistantWithTool('side-1'))
      assert.equal(session._turnToolIds.size, 0, 'not tracked while idle')
      session._turnToolIds.add('stale') // and whatever else got in is dropped when a turn starts
      // The idle line above re-armed the silence timers on the REAL clock. Clear them before the
      // mock clock is enabled: once it is, the production re-arm's clearTimeout is the mocked one,
      // which cannot cancel a real timer, so they would outlive the test and keep the runner alive.
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
        if (session[k]) { clearTimeout(session[k]); session[k] = null }
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      await session.sendMessage('new turn')
      assert.equal(session._turnToolIds.size, 0)
      assert.notEqual(session._streamStallTimeout, null)
      const w = watch(session)
      t.mock.timers.tick(STALL_MS)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
    })

    it('the full assistant message before content_block_stop: stall is dropped once the block stops', async (t) => {
      const session = await busyWithTool(t, wd.opts, { complete: false }) // block streaming
      assert.notEqual(session._streamStallTimeout, null, 'mid-stream: armed')
      session._rl.emit('line', assistantWithTool('tool-1')) // arrives before the stop
      assert.equal(session._turnToolIds.size, 1)
      assert.notEqual(session._streamStallTimeout, null, 'block still streaming: still armed')
      session._rl.emit('line', toolStop())
      assert.equal(session._streamStallTimeout, null, 'block stopped, tool executing: disarmed')
      t.mock.timers.tick(STALL_MS * 3)
      assert.equal(session._isBusy, true, 'a silent tool is not a stall')
      assert.notEqual(session._child, null)
    })

    it('parallel tool_use: one block\'s stop does not silence the stall timer while another is still streaming', async (t) => {
      const session = await busyWithTool(t, wd.opts) // block A started and stopped: executing
      assert.equal(session._streamStallTimeout, null, 'positive control: A executing disables stall')
      session._rl.emit('line', toolStart('tool-2')) // block B starts streaming
      assert.notEqual(session._streamStallTimeout, null, 'B mid-stream: stall is armed')
      const w = watch(session)
      t.mock.timers.tick(STALL_MS)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
      assert.equal(session._child, null)
    })

    it('parallel tool_use: once B stops too, both are executing and stall is disarmed', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      session._rl.emit('line', toolStart('tool-2'))
      session._rl.emit('line', toolStop())
      assert.equal(session._turnToolIds.size, 2)
      assert.equal(session._streamStallTimeout, null)
      session._rl.emit('line', toolResult('tool-1'))
      assert.equal(session._streamStallTimeout, null, 'B still executing')
      session._rl.emit('line', toolResult('tool-2'))
      assert.notEqual(session._streamStallTimeout, null, 'drained: re-armed')
    })

    it('an error / denied tool_result drains the set and re-arms stall', async (t) => {
      const session = await busyWithTool(t, wd.opts)
      session._rl.emit('line', toolResult('tool-1', true))
      assert.equal(session._turnToolIds.size, 0)
      assert.notEqual(session._streamStallTimeout, null)
      const w = watch(session)
      t.mock.timers.tick(STALL_MS)
      assert.equal(w.errors.filter((e) => e.code === 'stream_stall').length, 1)
    })
  })
}
