import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { executeBash, HARD_KILL_GRACE_MS } from '../../src/built-in-tools/bash-exec.js'
import { recordTimerArms } from '../test-helpers.js'

/**
 * Tests for built-in-tools/bash-exec.js — basic exec, timeout, abort,
 * output cap, exit code reporting. Pulled into its own file because
 * other built-in tools (Glob, Grep) shell out via this helper.
 */

describe('executeBash — default env when the caller passes none (#8111 review)', () => {
  it('never hands bash the daemon\'s own secrets, even when they are ambient in process.env', async () => {
    const keys = ['API_TOKEN', 'CHROXY_HOOK_SECRET', 'CHROXY_PORT']
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    process.env.API_TOKEN = 'ambient-token'
    process.env.CHROXY_HOOK_SECRET = 'ambient-secret'
    process.env.CHROXY_PORT = '12345'
    try {
      const r = await executeBash({
        command: 'printf "%s|%s|%s|%s" "${API_TOKEN-unset}" "${CHROXY_HOOK_SECRET-unset}" "${CHROXY_PORT-unset}" "${PATH:+path-set}"',
      })
      assert.equal(r.stdout, 'unset|unset|unset|path-set')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})

describe('executeBash', () => {
  it('captures stdout from a simple command', async () => {
    const r = await executeBash({ command: 'echo hello world' })
    assert.equal(r.exitCode, 0)
    assert.equal(r.stdout.trim(), 'hello world')
    assert.equal(r.stderr, '')
    assert.equal(r.timedOut, false)
    assert.equal(r.aborted, false)
  })

  it('captures stderr separately from stdout', async () => {
    const r = await executeBash({ command: 'echo out; echo err >&2' })
    assert.match(r.stdout, /out/)
    assert.match(r.stderr, /err/)
  })

  it('reports non-zero exit code', async () => {
    const r = await executeBash({ command: 'exit 42' })
    assert.equal(r.exitCode, 42)
    assert.equal(r.timedOut, false)
  })

  it('honors cwd', async () => {
    const r = await executeBash({ command: 'pwd', cwd: '/tmp' })
    // macOS realpaths /tmp → /private/tmp; both are acceptable. Just
    // assert the result is one of them.
    assert.ok(['/tmp', '/private/tmp'].includes(r.stdout.trim()),
      `expected /tmp or /private/tmp, got: ${r.stdout.trim()}`)
  })

  it('times out and kills a long-running process', async () => {
    const r = await executeBash({ command: 'sleep 5', timeoutMs: 200 })
    assert.equal(r.timedOut, true)
    // The process should be killed before completing. exitCode may be
    // null (signal kill) or non-zero. #7041: assert it did not run to
    // completion (a `sleep 5` that finished would exit 0 with no signal)
    // rather than bounding durationMs, which a loaded runner can stretch.
    assert.ok(r.signal !== null || r.exitCode !== 0, `expected the process to be killed, got exitCode=${r.exitCode} signal=${r.signal}`)
  })

  it('aborts via AbortSignal', async () => {
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 50)
    const r = await executeBash({ command: 'sleep 5', signal: ctrl.signal, timeoutMs: 30_000 })
    assert.equal(r.aborted, true)
    // #7041: killed, not run to completion (no wall-clock bound).
    assert.ok(r.signal !== null || r.exitCode !== 0, `expected the process to be killed, got exitCode=${r.exitCode} signal=${r.signal}`)
  })

  it('caps output bytes and marks truncated', async () => {
    // Generate ~2KB of output; cap at 100B. Should truncate.
    const r = await executeBash({
      command: 'yes A | head -c 2048',
      maxOutputBytes: 100,
      timeoutMs: 5000,
    })
    assert.equal(r.truncated, true)
    assert.ok(r.stdout.length <= 100, `expected output <=100B, got ${r.stdout.length}`)
  })

  it('rejects empty command', async () => {
    await assert.rejects(() => executeBash({ command: '' }), /non-empty string/)
    await assert.rejects(() => executeBash({ command: null }), /non-empty string/)
  })

  it('rejects non-positive timeout', async () => {
    await assert.rejects(() => executeBash({ command: 'echo x', timeoutMs: 0 }), /positive number/)
    await assert.rejects(() => executeBash({ command: 'echo x', timeoutMs: -5 }), /positive number/)
  })

  it('SIGKILL DOES escalate when the child ignores SIGTERM past the grace window (#4067)', { timeout: 60_000 }, async (t) => {
    // Why this is the right shape:
    //
    // At t=200ms the timeoutHandle fires and calls
    // `killChild('SIGTERM')`. Inside killChild, `child.kill('SIGTERM')`
    // sets `child.killed = true` (node sets this on ANY signal send,
    // not just SIGKILL). At t=2200ms the hardKillTimer evaluates its
    // guard:
    //
    //   PRE-FIX:  if (!child.killed && child.exitCode === null) kill('SIGKILL')
    //             → `!child.killed` is FALSE (we just signalled at t=200ms)
    //             → guard SHORT-CIRCUITS, SIGKILL is NEVER sent
    //             → with a TERM-ignoring child, executeBash hangs forever
    //
    //   POST-FIX: if (exitCode === null && signalCode === null) kill('SIGKILL')
    //             → both still null (child is genuinely alive)
    //             → SIGKILL fires, child dies, executeBash returns
    //
    // So this test is specifically arranged so the OLD guard would
    // wedge and the NEW guard escalates cleanly. `trap "" TERM` silently
    // ignores SIGTERM. Command is passed directly to executeBash — which
    // already wraps it in `bash -c` — to avoid a double-bash where the
    // trap might be installed in the wrong process (Copilot review).
    //
    // #9457: the old shape used a 10s runner timeout as both the hang
    // detector and a wall-clock budget, so a slow-but-healthy escalation on a
    // loaded host false-redded. Now the assertion is structural:
    //   - the hard-kill timer (HARD_KILL_GRACE_MS) was armed and FIRED, and
    //   - a SIGKILL was actually delivered (process.kill / child.kill spies) by the time the
    //     timer callback returned, and
    //   - the child died of SIGKILL.
    // A regressed guard is caught the moment the timer has fired without a
    // SIGKILL having been sent (no waiting on a clock); a slow host only
    // delays the timer, which nothing here bounds. The 60s runner timeout is
    // a backstop for a hang the watchdog cannot see, not an assertion.
    const arms = recordTimerArms(t)
    const realKill = process.kill
    const kills = []
    t.mock.method(process, 'kill', (pid, sig) => {
      kills.push({ pid, sig })
      return realKill.call(process, pid, sig)
    })
    // killProcessTree signals descendants through process.kill but the DIRECT
    // child through child.kill(), so spy both or the direct child's SIGKILL
    // is invisible (and so is its pid, for the leak cleanup below).
    const realChildKill = ChildProcess.prototype.kill
    t.mock.method(ChildProcess.prototype, 'kill', function (sig) {
      kills.push({ pid: this.pid, sig })
      return realChildKill.call(this, sig)
    })
    const hardArms = () => arms.filter((a) => a.ms === HARD_KILL_GRACE_MS)

    const run = executeBash({
      command: `trap "" TERM; while true; do sleep 0.5; done`,
      timeoutMs: 200,
    })
    // Bound the wait AFTER the escalation, not before it: a slow host delays
    // the hard-kill timer (unbounded here by design), but once SIGKILL has
    // been sent the child dies at once, so a child still alive this long after
    // is a real failure, not load. Failing here keeps a regressed guard from
    // hanging the runner instead of going red (#7340).
    const POST_KILL_BOUND_MS = 10_000
    let watchdogTimer
    let firedSeenAt = null
    const watchdog = new Promise((_, reject) => {
      const tick = () => {
        const [arm] = hardArms()
        if (arm && arm.fired) {
          if (!kills.some((k) => k.sig === 'SIGKILL')) {
            reject(new Error(
              'the hard-kill timer fired but no SIGKILL was sent to the TERM-ignoring child — '
              + 'the #4067 `!child.killed` guard regressed'))
            return
          }
          if (firedSeenAt === null) firedSeenAt = Date.now()
          else if (Date.now() - firedSeenAt > POST_KILL_BOUND_MS) {
            reject(new Error(`the child was still alive ${POST_KILL_BOUND_MS}ms after SIGKILL escalation was sent`))
            return
          }
        }
        watchdogTimer = setImmediate(tick)
      }
      tick()
    })
    let r
    let settled = false
    try {
      r = await Promise.race([run, watchdog])
      settled = true
    } finally {
      clearImmediate(watchdogTimer)
      if (!settled) {
        // A failed race leaves the TERM-ignoring fixture alive (and holding the
        // runner's stdio open): SIGKILL every pid we signalled. Direct child
        // included, which killProcessTree signals via child.kill().
        for (const k of kills) {
          if (!Number.isInteger(k.pid)) continue
          try { realKill.call(process, k.pid, 'SIGKILL') } catch {}
        }
      }
    }
    assert.equal(r.timedOut, true, 'timeout MUST fire (precondition for this test)')
    const hard = hardArms()
    assert.equal(hard.length, 1, `exactly one ${HARD_KILL_GRACE_MS}ms hard-kill timer must be armed`)
    assert.equal(hard[0].fired, true, 'the hard-kill timer must have fired')
    assert.ok(kills.some((k) => k.sig === 'SIGKILL'), 'SIGKILL must have been sent at the escalation')
    // SIGKILL was the killing signal — proves the child died by escalation.
    assert.equal(r.signal, 'SIGKILL',
      `expected signal=SIGKILL after the grace window, got signal=${r.signal} exitCode=${r.exitCode} — guard regressed?`)
  })
})
