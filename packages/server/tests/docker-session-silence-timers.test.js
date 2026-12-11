import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'

/**
 * #9653: output from a Docker-backed claude-cli child must reset the silence timers
 * exactly as the host provider's does. Since #9645 the hard timeout and the stall
 * watchdog RETIRE the child, so a healthy, steadily-streaming Docker turn must not be
 * ended just because it has been running longer than the window.
 *
 * Drives the real DockerSession `_spawnPersistentProcess` wiring (the readline `line`
 * handler in docker-session.js) over a fake `docker exec` child, with a mocked clock.
 */

const STALL_MS = 1000
const HARD_MS = 3000
const WARN_MS = 900 // soft inactivity warning window
const STEP_MS = 800 // < every window, so only the resets keep the turn alive
const LINE = JSON.stringify({ type: 'unknown_keepalive' })

function fakeExec() {
  const c = new EventEmitter()
  c.stdin = new PassThrough()
  c.stdout = new PassThrough()
  c.stderr = new PassThrough()
  c.pid = undefined
  c.kill = () => {}
  return c
}

const open = []
afterEach((t) => {
  t.mock.timers.reset()
  for (const s of open.splice(0)) {
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']) {
      if (s[k]) { clearTimeout(s[k]); s[k] = null }
    }
    s._destroying = true
    s._cleanupReadlines()
  }
})

function dockerSession(opts) {
  const s = new DockerSession({ cwd: '/tmp', resultTimeoutMs: WARN_MS, ...opts })
  open.push(s)
  s._containerId = 'abcdef0123456789'
  const errors = []
  const warnings = []
  s.on('error', (e) => errors.push(e))
  s.on('inactivity_warning', (w) => warnings.push(w))
  s._scheduleRespawn = () => {}
  s._treeDeps = { isWindows: false, ps: () => '', startTimeOf: () => null, kill: () => {}, taskkill: () => {} }
  s._spawnDocker = () => fakeExec()
  s._spawnPersistentProcess([])
  return { s, errors, warnings }
}

describe('DockerSession: stdout lines re-arm the silence timers (#9653)', () => {
  it('a turn streaming past BOTH windows is not ended; once the output stops the stall watchdog fires', async (t) => {
    const { s, errors, warnings } = dockerSession({ hardTimeoutMs: HARD_MS, streamStallTimeoutMs: STALL_MS })
    const child = s._child
    const results = []
    s.on('result', (r) => results.push(r))
// The mock clock is on BEFORE the send, so the timers sendMessage arms are the ones
    // under test: output must push them back, nothing else does.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await s.sendMessage('long turn')
    let elapsed = 0
    while (elapsed <= HARD_MS * 2) {
      t.mock.timers.tick(STEP_MS)
      elapsed += STEP_MS
      assert.deepEqual(errors.map((e) => e.code || e.message), [], `a watchdog fired at t=${elapsed}ms while output was still arriving`)
      s._rl.emit('line', LINE)
    }
    assert.ok(elapsed > HARD_MS && elapsed > STALL_MS, 'streamed past both windows')
    assert.deepEqual(errors.map((e) => e.code || e.message), [], 'no stall / hard-timeout error while output keeps arriving')
    assert.equal(warnings.length, 0, 'no inactivity warning while output keeps arriving')
    assert.equal(results.length, 0, 'the turn was not ended')
    assert.equal(s._child, child, 'the child was not retired')
    assert.equal(s._isBusy, true)

    // Output stops: the watchdog is live, not disabled.
    t.mock.timers.tick(STALL_MS)
    assert.equal(warnings.length, 1, 'the soft warning fired after the silence')
    assert.equal(errors.length, 1, 'stall fired after the silence')
    assert.equal(errors[0].code, 'stream_stall')
    assert.equal(s._child, null, 'the stalled child was retired')
  })

  it('with the stall watchdog off, streaming past the hard timeout is not ended; silence then hits it', async (t) => {
    const { s, errors, warnings } = dockerSession({ hardTimeoutMs: HARD_MS, streamStallTimeoutMs: 0 })
    const child = s._child
// The mock clock is on BEFORE the send, so the timers sendMessage arms are the ones
    // under test: output must push them back, nothing else does.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await s.sendMessage('long turn')
    let elapsed = 0
    while (elapsed <= HARD_MS * 2) {
      t.mock.timers.tick(STEP_MS)
      elapsed += STEP_MS
      assert.deepEqual(errors.map((e) => e.code || e.message), [], `a watchdog fired at t=${elapsed}ms while output was still arriving`)
      s._rl.emit('line', LINE)
    }
    assert.deepEqual(errors.map((e) => e.code || e.message), [], 'no hard-timeout error while output keeps arriving')
    assert.equal(warnings.length, 0, 'no inactivity warning while output keeps arriving')
    assert.equal(s._child, child, 'the child was not retired')

    t.mock.timers.tick(HARD_MS)
    assert.equal(warnings.length, 1, 'the soft warning fired after the silence')
    assert.equal(errors.length, 1, 'the hard timeout fired after the silence')
    assert.ok(/timed out/i.test(errors[0].message), 'hard-timeout message')
    assert.equal(s._child, null, 'the child was retired')
  })
})
