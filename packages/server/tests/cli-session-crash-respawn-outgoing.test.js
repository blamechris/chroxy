import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * #10094: a child crashes while a send waits in `_outgoingQueue` behind the running turn.
 * `_processReady` is already false when the interrupted result is emitted, so the queue is
 * not flushed there. The backoff respawn's warmup must dispatch it first, in the original
 * order, without needing another send. #10103: input that arrives while the child is down
 * joins the same queue behind it, so it can only follow.
 *
 * Production `_spawnPersistentProcess()` wiring on real `node` children; the crash is a real
 * SIGKILL so the real `close` listener runs.
 */

if (typeof mock.module !== 'function') {
  describe('claude-cli: crash respawn drains the outgoing queue (#10094)', () => {
    it('skipped: mock.module requires --experimental-test-module-mocks', (t) => {
      t.skip('re-run with --experimental-test-module-mocks')
    })
  })
} else {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-cli-crash-respawn-'))
  after(() => rmSync(root, { recursive: true, force: true }))
  const realResolver = await import('../src/utils/resolve-binary.js')
  mock.module('../src/utils/resolve-binary.js', {
    namedExports: { ...realResolver, resolveBinary: () => process.execPath },
  })
  const { CliSession } = await import('../src/cli-session.js')

  const IDLE = ['-e', 'setInterval(()=>{},1e6)']
  const spawned = []
  const sessions = []

  afterEach((t) => {
    t.mock.timers.reset()
    for (const s of sessions.splice(0)) {
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer', '_respawnTimer']) {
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

  /** A busy session with `queued` prompts waiting in the outgoing queue, then its child crashes. */
  async function crashedWithQueue(t, queued = ['second']) {
    const session = new CliSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    sessions.push(session)
    session.on('error', () => {})
    session.start = () => { session._spawnPersistentProcess(IDLE); spawned.push(session._child) }
    session.start()
    await until(() => session._processReady, 'the first child to be ready')
    await session.sendMessage('first')
    for (const q of queued) await session.sendMessage(q)
    assert.equal(session._outgoingQueue.length, queued.length)
    const sent = []
    const orig = session.sendMessage.bind(session)
    session.sendMessage = (...args) => { sent.push(args[0]); return orig(...args) }
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
      if (session[k]) { clearTimeout(session[k]); session[k] = null }
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const dead = session._child
    dead.kill('SIGKILL')
    await until(() => session._respawnScheduled, 'the backoff respawn to be scheduled')
    return { session, sent }
  }

  describe('claude-cli: crash respawn drains the outgoing queue (#10094)', { skip: process.platform === 'win32' ? 'posix-signals' : false }, () => {
    it('(a) dispatches a send queued behind the crashed turn on warmup, with no further input', async (t) => {
      const { session, sent } = await crashedWithQueue(t)
      assert.equal(session._outgoingQueue.length, 1, 'still queued while the child is down')
      t.mock.timers.tick(1000)
      await until(() => session._processReady, 'the respawned child to be ready')
      await until(() => sent.length === 1, 'the queued send to be dispatched')
      assert.deepEqual(sent, ['second'])
      assert.equal(session._outgoingQueue.length, 0)
    })

    it('(b) an input that arrives during the respawn runs after the older queued send', async (t) => {
      const { session, sent } = await crashedWithQueue(t, ['second', 'third'])
      await session.sendMessage('newer')
      assert.deepEqual(session._outgoingQueue.map((i) => i.prompt), ['second', 'third', 'newer'], 'the newer input queues behind the older sends')
      sent.length = 0 // the spy saw the newer input's own sendMessage call
      t.mock.timers.tick(1000)
      await until(() => session._processReady, 'the respawned child to be ready')
      await until(() => sent.length >= 1, 'the first queued send to be dispatched')
      assert.equal(sent[0], 'second', 'the older send goes first')
      assert.equal(sent.includes('newer'), false, 'one turn at a time: the newer input follows a result')
      assert.deepEqual(session._outgoingQueue.map((i) => i.prompt), ['third', 'newer'], 'the rest follows result by result, in arrival order')
    })

    it('(c) a refused respawn drains nothing and keeps the send queued', async (t) => {
      const { session, sent } = await crashedWithQueue(t)
      session.start = () => { session._spawnRefusal = { code: 'refused' } }
      t.mock.timers.tick(1000)
      assert.deepEqual(sent, [])
      assert.equal(session._outgoingQueue.length, 1)
    })

    it('(c) a start() that throws keeps the send queued', async (t) => {
      const { session, sent } = await crashedWithQueue(t)
      session.start = () => { throw new Error('boom') }
      assert.throws(() => t.mock.timers.tick(1000), /boom/)
      assert.deepEqual(sent, [])
      assert.equal(session._outgoingQueue.length, 1)
    })

    it('(c) an exhausted respawn budget emits no drain', async (t) => {
      const { session, sent } = await crashedWithQueue(t)
      session._respawnTimer = null
      session._respawnScheduled = false
      session._respawnCount = 5
      session._scheduleRespawn()
      assert.equal(session._respawnScheduled, false)
      assert.deepEqual(sent, [])
    })

    it('(c) a crash with an empty outgoing queue sends nothing on warmup', async (t) => {
      const { session, sent } = await crashedWithQueue(t, [])
      t.mock.timers.tick(1000)
      await until(() => session._processReady, 'the respawned child to be ready')
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(sent, [])
    })

    it('(c2) a refused respawn, then revival by new input: the queued send goes before the new input (real start())', async (t) => {
      const session = new CliSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
      sessions.push(session)
      session.on('error', () => {})
      session._launchPersistent = () => { session._spawnPersistentProcess(IDLE); if (session._child) spawned.push(session._child) }
      let refuse = false
      session._gatedSpawnBinary = () => {
        if (refuse) { const e = new Error('refused'); e.code = 'X'; throw e }
        return process.execPath
      }
      session.start()
      await until(() => session._processReady, 'the first child to be ready')
      await session.sendMessage('A')
      await session.sendMessage('B')
      const sent = []
      const orig = session.sendMessage.bind(session)
      session.sendMessage = (...args) => { sent.push(args[0]); return orig(...args) }
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout']) {
        if (session[k]) { clearTimeout(session[k]); session[k] = null }
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      refuse = true
      spawned[0].kill('SIGKILL')
      await until(() => session._respawnScheduled, 'the backoff respawn to be scheduled')
      t.mock.timers.tick(1000)
      assert.ok(session._spawnRefusal, 'the gate refused the respawn')
      assert.deepEqual(sent, [])
      refuse = false
      await session.sendMessage('C')
      sent.length = 0
      await until(() => session._processReady, 'the revived child to be ready')
      await until(() => sent.length >= 1, 'the queued send to be dispatched')
      assert.deepEqual(sent, ['B'], 'B first; C waits for the result')
      assert.deepEqual(session._outgoingQueue.map((i) => i.prompt), ['C'])
    })

    it('(c3) a Stop during the respawn delay clears the queue: nothing is sent', async (t) => {
      const { session, sent } = await crashedWithQueue(t)
      session.interrupt()
      assert.equal(session._outgoingQueue.length, 0, 'interrupt() cleared the outgoing queue')
      t.mock.timers.tick(1000)
      await until(() => session._processReady, 'the respawned child to be ready')
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(sent, [])
    })

    it('(d) the retirement path restarts for a held send only when the outgoing queue is non-empty', async () => {
      for (const held of [true, false]) {
        const session = new CliSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
        sessions.push(session)
        session.on('error', () => {})
        session._retireUnresponsiveChild = () => { session._child = null; session._processReady = false; session._stoppedByUser = true }
        let restarts = 0
        session._restartAfterStop = () => { restarts++ }
        session._child = { fake: true }
        session._isBusy = true
        if (held) session._outgoingQueue.push({ prompt: 'held', attachments: undefined, sendOptions: {} })
        session._endTurnRetiringChild(session._child, 0, 'user_stop', 'ignored the Stop signal')
        assert.equal(restarts, held ? 1 : 0, `held=${held}`)
      }
    })
  })
}
