import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, execFileSync } from 'node:child_process'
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
    //   - the hard-kill timer (HARD_KILL_GRACE_MS) was armed and FIRED,
    //   - a SIGKILL was sent to the SPAWNED CHILD'S pid, and only after the
    //     timer fired, and
    //   - the child died of SIGKILL.
    // A regressed guard is caught the moment the timer has fired without that
    // SIGKILL; a timer that is never armed, or cleared before it fires, is
    // caught by a deadline measured from the first SIGTERM (HARD_KILL_GRACE_MS
    // plus slack). A slow host only delays the timer, which is why the post-kill
    // bound starts at the SIGKILL, not at the SIGTERM. Every failure path reaps
    // the TERM-ignoring fixture (finally + t.after), because an orphan keeps the
    // runner's stdio open and turns a red test into a hang. The 60s runner
    // timeout is the last-resort backstop; t.after still reaps if it fires.
    const arms = recordTimerArms(t)
    // The escalation timer is the first HARD_KILL_GRACE_MS timer armed AFTER the
    // first SIGTERM (killChild signals, then arms). Slicing from there keeps any
    // other 2000 ms timer armed earlier (or added to executeBash later) out of it.
    let armsAtFirstTerm = Infinity
    const hardArms = () => arms.slice(armsAtFirstTerm).filter((a) => a.ms === HARD_KILL_GRACE_MS).slice(0, 1)
    const realKill = process.kill
    const kills = []
    // `afterFire`: had the hard-kill timer already fired when this signal went out?
    const record = (pid, sig) => {
      if (sig === 'SIGTERM' && armsAtFirstTerm === Infinity) armsAtFirstTerm = arms.length
      kills.push({ pid, sig, afterFire: hardArms().some((a) => a.fired) })
    }
    t.mock.method(process, 'kill', (pid, sig) => {
      record(pid, sig)
      return realKill.call(process, pid, sig)
    })
    // killProcessTree signals descendants through process.kill but the DIRECT
    // child through child.kill(), so spy both or the direct child is invisible.
    const realChildKill = ChildProcess.prototype.kill
    const directKills = []
    t.mock.method(ChildProcess.prototype, 'kill', function (sig) {
      record(this.pid, sig)
      directKills.push({ pid: this.pid, sig })
      return realChildKill.call(this, sig)
    })
    // The spawned child's pid: the target of the first SIGTERM sent through child.kill().
    const childPid = () => (directKills.find((k) => k.sig === 'SIGTERM') || {}).pid

    // Reap the fixture: only the direct child (identified by its command line, so a
    // recycled pid is never touched) and descendants still parented to it. Never a
    // group kill or a negative pid.
    //
    // The process-table read is bounded (timeout + maxBuffer) because this runs
    // synchronously in teardown. If `ps` fails or times out we do NOT throw (that
    // would turn a green test red from t.after): on a path where the child is not
    // known to be dead we fall back to SIGKILLing the direct child pid alone, and
    // only if `process.kill(pid, 0)` says it is still alive; once executeBash has
    // resolved the child has exited and its pid may be recycled, so we do nothing.
    // That trades missing a surviving descendant for never touching a stranger.
    let childExited = false
    const reap = () => {
      const pid = childPid()
      if (!Number.isInteger(pid) || pid <= 0) return
      let table
      try {
        table = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], {
          encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024,
        })
      } catch {
        if (childExited) return
        try {
          realKill.call(process, pid, 0)
          realKill.call(process, pid, 'SIGKILL')
        } catch {}
        return
      }
      const rows = table.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }))
      const self = rows.find((r) => r.pid === pid)
      if (!self || !self.command.includes('trap "" TERM')) return
      const order = [pid]
      for (let i = 0; i < order.length; i++) {
        for (const r of rows) if (r.ppid === order[i] && !order.includes(r.pid)) order.push(r.pid)
      }
      for (const victim of order.reverse()) {
        try { realKill.call(process, victim, 'SIGKILL') } catch {}
      }
    }
    t.after(reap)

    const run = executeBash({
      command: `trap "" TERM; while true; do sleep 0.5; done`,
      timeoutMs: 200,
    })
    const POST_KILL_BOUND_MS = 10_000
    const NEVER_ARMED_SLACK_MS = 10_000
    let watchdogTimer
    let termSeenAt = null
    let firedSeenAt = null
    const watchdog = new Promise((_, reject) => {
      const fail = (msg) => { reject(new Error(msg)) }
      const tick = () => {
        const [arm] = hardArms()
        const bad = kills.find((k) => k.sig === 'SIGKILL' && !k.afterFire)
        if (bad) {
          fail(`SIGKILL (pid ${bad.pid}) was sent before the hard-kill timer fired`)
          return
        }
        if (termSeenAt === null && kills.some((k) => k.sig === 'SIGTERM')) termSeenAt = Date.now()
        else if (termSeenAt !== null && !arm) {
          // killChild arms the timer synchronously right after signalling, so a
          // SIGTERM seen on an earlier tick with no arm means it never will be.
          fail('hard-kill timer was never armed or was cleared before firing: no escalation timer exists after SIGTERM')
          return
        }
        if (arm && arm.fired) {
          const direct = childPid()
          if (!kills.some((k) => k.sig === 'SIGKILL' && k.pid === direct)) {
            fail('the hard-kill timer fired but no SIGKILL was sent to the spawned child '
              + `(pid ${direct}) — the #4067 \`!child.killed\` guard regressed, or the SIGKILL targets another pid`)
            return
          }
          if (firedSeenAt === null) firedSeenAt = Date.now()
          else if (Date.now() - firedSeenAt > POST_KILL_BOUND_MS) {
            fail(`executeBash had not resolved ${POST_KILL_BOUND_MS}ms after SIGKILL escalation was sent`)
            return
          }
        } else if (termSeenAt !== null && Date.now() - termSeenAt > HARD_KILL_GRACE_MS + NEVER_ARMED_SLACK_MS) {
          fail('hard-kill timer was never armed or was cleared before firing: '
            + `no fired ${HARD_KILL_GRACE_MS}ms timer ${HARD_KILL_GRACE_MS + NEVER_ARMED_SLACK_MS}ms after SIGTERM`)
          return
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
      childExited = true
    } finally {
      clearImmediate(watchdogTimer)
      if (!settled) reap()
    }
    assert.equal(r.timedOut, true, 'timeout MUST fire (precondition for this test)')
    const hard = hardArms()
    assert.equal(hard.length, 1, `a ${HARD_KILL_GRACE_MS}ms hard-kill timer must be armed after the SIGTERM`)
    assert.equal(hard[0].fired, true, 'the hard-kill timer must have fired')
    const direct = childPid()
    assert.ok(kills.some((k) => k.sig === 'SIGKILL' && k.pid === direct && k.afterFire),
      `SIGKILL must have been sent to the spawned child (pid ${direct}) after the timer fired`)
    // SIGKILL was the killing signal — proves the child died by escalation.
    assert.equal(r.signal, 'SIGKILL',
      `expected signal=SIGKILL after the grace window, got signal=${r.signal} exitCode=${r.exitCode} — guard regressed?`)
  })
})
