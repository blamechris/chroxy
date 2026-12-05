#!/usr/bin/env node
/**
 * assert-test-count.test.mjs — harness for scripts/lib/assert-test-count.mjs
 * (#7447: hoisted from packages/server and shared by server, design-tokens and
 * claude-hooks).
 *
 * No external test framework, matching its siblings. Each case spawns the real
 * script around a `node -e` child that emits a synthetic TAP summary, and
 * asserts on the EXIT CODE — the one observable the guard exists to produce.
 * A guard proven only by its output string would pass with the exit wiring
 * broken, which is the false-safety shape docs/false-safety-guards.md tracks.
 *
 * Run from repo root:
 *   node scripts/__tests__/assert-test-count.test.mjs
 */

import { drainStdioAndExit } from '../flush-and-exit.mjs'
import { execFile, spawn } from 'node:child_process'
import { dirname, resolve, join } from 'node:path'
import { writeFileSync, rmSync, readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { escapeCommandData, escapeMarkdown } from '../lib/gha-annotations.mjs'
import { stripDirective } from '../lib/strip-tap-directive.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const script = resolve(__dirname, '..', 'lib', 'assert-test-count.mjs')

// Every case below must run. Without this, a harness whose cases stop executing
// reports "0 passed, 0 failed" and exits 0 — "all cases passed" and "no case
// executed" are the same observable outcome, the second recurring cause in
// docs/false-safety-guards.md (#7653). Asserted EQUAL, not >=, so removing a
// case is as loud as skipping one: a shell/node harness enumerates its cases
// literally, so the exact count is knowable here in a way it is not for a
// runner that DISCOVERS tests (scripts/lib/assert-test-count.mjs is a lower
// bound for exactly that reason).
const EXPECTED_CASES = 77

let pass = 0
let fail = 0
const failures = []

// Ambient-env insulation: OMIT the key rather than passing undefined. Node
// does drop undefined env values on every supported version, but an explicit
// omission cannot be re-litigated (review thread on #7461) and cannot regress.
const { CHROXY_MIN_TEST_COUNT: _ambient, ...insulatedEnv } = process.env
const run = (args, env = {}) => new Promise((done) => {
  execFile(process.execPath, [script, ...args], {
    env: { ...insulatedEnv, ...env },
  }, (err) => done(err ? err.code ?? 1 : 0))
})

/** Like `run`, but returns the wrapper's own combined output as well as its code. */
const runCapture = (args, env = {}) => new Promise((done) => {
  execFile(process.execPath, [script, ...args], {
    env: { ...insulatedEnv, ...env },
  }, (err, stdout, stderr) => done({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}` }))
})

/** A child that prints the given TAP summary lines and exits 0. */
const tap = (tests, failed) =>
  [process.execPath, '-e', `console.log('# tests ${tests}'); console.log('# fail ${failed}')`]

/** The same, plus a `# cancelled` line — the shape a thrown `before()` produces. */
const tapWith = (tests, failed, cancelled) =>
  [process.execPath, '-e',
    `console.log('# tests ${tests}'); console.log('# fail ${failed}'); console.log('# cancelled ${cancelled}')`]

const tapWithPassed = (tests, passed, skipped) =>
  [process.execPath, '-e',
    `console.log('# tests ${tests}'); console.log('# pass ${passed}'); console.log('# fail 0'); ` +
    `console.log('# cancelled 0'); console.log('# skipped ${skipped}')`]

const test = async (name, fn) => {
  try {
    await fn()
    pass += 1
    console.log(`ok - ${name}`)
  } catch (e) {
    fail += 1
    failures.push(`${name}: ${e.message}`)
    console.log(`not ok - ${name}`)
  }
}
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg}: got ${a}, want ${b}`) }

await test('zero discovered tests fails the floor (#7447: the zero-test green)', async () => {
  eq(await run(['--min', '5', ...tap(0, 0)]), 1, 'exit')
})
await test('an at-floor run passes', async () => {
  eq(await run(['--min', '5', ...tap(5, 0)]), 0, 'exit')
})
await test('four executed cases pass the optional passed floor', async () => {
  eq(await run(['--min', '4', '--min-passed', '4', ...tapWithPassed(4, 4, 0)]), 0, 'exit')
})
await test('four skipped cases fail the passed floor despite clearing the total floor', async () => {
  const { code, out } = await runCapture(['--min', '4', '--min-passed', '4', ...tapWithPassed(4, 0, 4)])
  eq(code, 1, 'exit')
  if (!out.includes('only 0 tests passed')) throw new Error('missing passed-floor verdict')
})
await test('one skipped case fails the passed floor despite three passes', async () => {
  eq(await run(['--min', '4', '--min-passed', '4', ...tapWithPassed(4, 3, 1)]), 1, 'exit')
})
await test('zero reported cases fail the dedicated total and passed floors', async () => {
  eq(await run(['--min', '4', '--min-passed', '4', ...tapWithPassed(0, 0, 0)]), 1, 'exit')
})
await test('missing pass summary fails when a passed floor is requested', async () => {
  eq(await run(['--min', '4', '--min-passed', '4', ...tap(4, 0)]), 1, 'exit')
})
await test('an invalid --min-passed is a usage error', async () => {
  eq(await run(['--min', '4', '--min-passed', 'zero', ...tapWithPassed(4, 4, 0)]), 2, 'exit')
})
await test('real skipped Node tests fail the passed floor', async () => {
  const suite = join(tmpdir(), `assert-test-count-skipped-${process.pid}.mjs`)
  writeFileSync(suite,
    "import { it } from 'node:test'\n" +
    "for (let i = 0; i < 4; i++) it.skip(`case ${i}`, () => {})\n")
  try {
    const { code, out } = await runCapture(['--min', '4', '--min-passed', '4', process.execPath, '--test', suite])
    eq(code, 1, 'exit')
    if (!/^# tests 4$/m.test(out) || !/^# pass 0$/m.test(out)) {
      throw new Error(`unexpected Node skip summary: ${out.slice(-400)}`)
    }
  } finally {
    rmSync(suite, { force: true })
  }
})
await test('real test failures fail even above the floor', async () => {
  eq(await run(['--min', '2', ...tap(10, 2)]), 1, 'exit')
})
await test('CANCELLED tests fail, though `# fail` is 0 and the count clears the floor (#7648)', async () => {
  // The failure mode that looks most like a healthy run. When a `before()` hook
  // throws, `node --test` marks the tests it guarded CANCELLED, counts them in
  // `# tests` as though they ran, and leaves `# fail 0` — so neither the failure
  // check nor the count floor can see them. Measured on node v26.8.1: a throwing
  // `before()` over three tests gives `# tests 4 / # pass 1 / # fail 0 /
  // # cancelled 3`.
  //
  // The floor cannot be the thing that catches this, and that is the sharp part:
  // cancelled tests are INCLUDED in the total, so a hook failure that cancels a
  // whole describe leaves the count unchanged.
  eq(await run(['--min', '2', ...tapWith(4, 0, 3)]), 1, 'exit')
})
await test('CONTROL: the same summary with `# cancelled 0` still passes', async () => {
  // Without this the case above would also pass on a wrapper that had simply
  // started rejecting everything — it pins that the NUMBER is what fires, not
  // the presence of the line. A healthy `node --test` run emits `# cancelled 0`.
  eq(await run(['--min', '2', ...tapWith(4, 0, 0)]), 0, 'exit')
})
await test('CONTROL: a summary with NO cancelled line at all still passes', async () => {
  // The other half, and a different claim: this pins the `cancelled !== null`
  // half of the guard. The case above was originally labelled "without the
  // cancelled line" while emitting `# cancelled 0`, so it could not tell "no
  // line" from "line saying zero" — the two shapes a runner that does not
  // report cancellations and a healthy modern one produce (Copilot, #7684).
  //
  // It matters beyond tidiness: a `null` treated as `> 0` would fail every
  // consumer on an older Node, and a `null` is exactly what the parser returns
  // when the label is absent.
  eq(await run(['--min', '2', ...tap(4, 0)]), 0, 'exit')
})
await test('a REAL throwing before() is caught end to end, not just a synthetic summary', async () => {
  // The synthetic cases above assert on a hand-written TAP summary, which pins
  // the parser but not the premise. This runs `node --test` for real over a
  // suite whose `before()` throws, so if a future Node stops counting cancelled
  // tests this way, this case notices and the two above do not.
  const suite = join(tmpdir(), `assert-test-count-cancel-${process.pid}.mjs`)
  writeFileSync(
    suite,
    "import { describe, it, before } from 'node:test'\n" +
    "describe('d', () => { before(() => { throw new Error('control fired') }); it('a', () => {}); it('b', () => {}) })\n" +
    "describe('e', () => { it('ok', () => {}) })\n",
  )
  try {
    const { code, out } = await runCapture(['--min', '1', process.execPath, '--test', suite])
    eq(code, 1, 'exit')
    // ASSERT THE WRAPPER'S OWN VERDICT, not just the exit code. The first
    // version of this case checked only `code === 1` and SURVIVED reverting the
    // cancelled check — because `node --test` exits 1 on a thrown hook anyway
    // and this wrapper propagates the child's code. It was pinning propagation,
    // not the new guard: a case written to be stronger than the synthetic ones
    // that in fact proved less.
    if (!out.includes('test(s) were CANCELLED')) {
      throw new Error(`wrapper did not report the cancellation; got:\n${out.slice(-400)}`)
    }
    if (out.includes('[assert-test-count] OK')) {
      throw new Error('wrapper printed OK for a run whose tests were cancelled')
    }
    // And the premise the synthetic cases assume: Node really does report this
    // shape. If a future version stops emitting `# cancelled`, this notices.
    if (!/^# cancelled [1-9]/m.test(out)) {
      throw new Error(`node --test did not report a cancelled count; got:\n${out.slice(-400)}`)
    }
  } finally {
    rmSync(suite, { force: true })
  }
})
await test('a missing TAP summary fails (runner died before reporting)', async () => {
  eq(await run(['--min', '2', process.execPath, '-e', "console.log('no summary here')"]), 1, 'exit')
})
await test('an invalid --min is fail-closed: exit 2, never a disabled floor', async () => {
  eq(await run(['--min', 'abc', ...tap(9999, 0)]), 2, 'exit')
})
await test('a VALID env override outranks --min (the targeted-run escape hatch)', async () => {
  eq(await run(['--min', '100', ...tap(5, 0)], { CHROXY_MIN_TEST_COUNT: '3' }), 0, 'exit')
})
await test('a valid env override EQUAL to the server default still outranks --min', async () => {
  // The distinguishing input for validity-tracking (#7461 review, C1): the
  // naive value-comparison (EXPECTED === DEFAULT) reads env=13500 as "no
  // override" and lets --min 1 win, exiting 0 here. Validity tracking keeps
  // the env floor, so 5 < 13500 exits 1.
  eq(await run(['--min', '1', ...tap(5, 0)], { CHROXY_MIN_TEST_COUNT: '13500' }), 1, 'exit')
})
await test('an INVALID env override falls back to --min, not to the server default', async () => {
  // 5 >= 3 passes ONLY if the fallback floor is --min's 3; the server default
  // (13500) would fail it — so exit 0 pins the fallback target.
  eq(await run(['--min', '3', ...tap(5, 0)], { CHROXY_MIN_TEST_COUNT: 'abc' }), 0, 'exit')
})
// --- #7462: the four pre-existing exit paths, each mutation-demonstrated ----

await test('a signal death fails even with a clean summary above the floor', async () => {
  // Kill only after the summary write's flush callback: with piped stdout, a
  // timed kill can lose the summary under load, and the mutant would then die
  // via the missing-summary branch instead of the signal branch (Copilot
  // review on #7476) — red for the wrong reason proves nothing.
  eq(await run(['--min', '5', process.execPath, '-e',
    "process.stdout.write('# tests 9\\n# fail 0\\n',()=>setTimeout(()=>process.kill(process.pid,'SIGKILL'),20))"]), 1, 'exit')
})
await test('a non-zero child exit is preserved even when the summary is clean', async () => {
  // Same flush discipline: process.exit can truncate queued pipe writes.
  eq(await run(['--min', '5', process.execPath, '-e',
    "process.stdout.write('# tests 9\\n# fail 0\\n',()=>process.exit(3))"]), 3, 'exit')
})
await test('a spawn failure is exit 2 (the guard broke), not exit 1 (the code is dirty)', async () => {
  eq(await run(['--min', '5', 'definitely-not-a-real-binary-xyz']), 2, 'exit')
})
await test('a PARTIAL TAP summary (tests line, no fail line) fails', async () => {
  // The existing missing-summary case emits NEITHER line, so the floor branch
  // catches its mutant anyway (#7462) — this one distinguishes the null-check.
  eq(await run(['--min', '5', process.execPath, '-e', "console.log('# tests 5')"]), 1, 'exit')
})

// --- #8795: a signal addressed to the wrapper alone must reach its child ----
//
// The wrapper sits between a supervisor (npm, GNU timeout, a CI runner) and the
// real test command. Before #8795 a SIGTERM/SIGINT/SIGHUP sent to ITS pid killed
// the wrapper and orphaned the child — which kept running, and kept whatever it
// held (a live cluster fixture, a port). Every case below signals the wrapper
// pid ALONE, then asserts on three observables: the wrapper's own exit status,
// the child's death, and a bounded wait for both so a regression reads as a
// failure rather than a hang (docs/false-safety-guards.md, #7340).
const FIXTURE_MARK = 'assert-test-count-8795-fixture'
const WAIT_MS = 8000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const waitUntil = async (pred, ms = WAIT_MS) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (pred()) return true; await sleep(25) }
  return pred()
}

/**
 * Start the wrapper around a long-lived fixture child. `childBody` runs after
 * the child has written its pid file; the fixture also self-exits after 30s so
 * a failing case can never leave an orphan behind for longer than that.
 * Resolves once the child printed READY (so handlers are installed).
 */
const startFixture = async (childBody, env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'assert-test-count-8795-'))
  const pidFile = join(dir, 'child.pid')
  const code =
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    "const fs=require('fs');fs.writeFileSync(process.argv[1],String(process.pid));" +
    `${childBody};setTimeout(()=>process.exit(9),30000);` +
    "process.stdout.write('READY\\n');setInterval(()=>{},1000)"
  const proc = spawn(process.execPath,
    [script, '--min', '1', process.execPath, '-e', code, pidFile, FIXTURE_MARK],
    { env: { ...insulatedEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  proc.stdout.on('data', (c) => { out += c })
  proc.stderr.on('data', (c) => { out += c })
  const exit = new Promise((r) => proc.on('exit', (code, signal) => r({ code, signal })))
  let exited = null
  exit.then((v) => { exited = v })
  const ready = await waitUntil(() => out.includes('READY'))
  const childPid = ready ? Number(readFileSync(pidFile, 'utf8')) : null
  const cleanup = () => {
    if (childPid && alive(childPid)) { try { process.kill(childPid, 'SIGKILL') } catch {} }
    if (exited === null) { try { proc.kill('SIGKILL') } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
  return { proc, exit, pidFile, childPid, ready, cleanup, output: () => out, hasExited: () => exited !== null }
}

const signalCase = (sig, childBody = '', env = {}) => async () => {
  const f = await startFixture(childBody, env)
  try {
    if (!f.ready) throw new Error(`fixture never became ready; got:\n${f.output().slice(-300)}`)
    process.kill(f.proc.pid, sig) // the WRAPPER pid only
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after ${sig}`)
    eq(done.signal, sig, 'wrapper exit signal')
    if (!(await waitUntil(() => !alive(f.childPid)))) throw new Error(`child ${f.childPid} survived ${sig} sent to the wrapper`)
  } finally {
    f.cleanup()
  }
}

await test('SIGTERM to the wrapper pid alone terminates the child and the wrapper reports SIGTERM (#8795)', signalCase('SIGTERM'))
await test('SIGINT to the wrapper pid alone terminates the child and the wrapper reports SIGINT (#8795)', signalCase('SIGINT'))
await test('SIGHUP to the wrapper pid alone terminates the child and the wrapper reports SIGHUP (#8795)', signalCase('SIGHUP'))
await test('a child that handles SIGTERM and exits 0 still leaves the wrapper reporting SIGTERM (#8795)',
  signalCase('SIGTERM', "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),50))"))
await test('the child receives the SAME signal the wrapper got, not a stand-in (#8795)', async () => {
  // Default-action children die of any signal, so the cases above cannot tell
  // SIGINT from SIGUSR2. This child records the name it was handed.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const f = await startFixture(
      // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
      "for(const s of ['SIGTERM','SIGINT','SIGHUP','SIGUSR2'])process.on(s,(n)=>{fs.writeFileSync(process.argv[1]+'.sig',n);process.exit(0)})")
    try {
      if (!f.ready) throw new Error('fixture never became ready')
      process.kill(f.proc.pid, sig)
      const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
      if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after ${sig}`)
      let got = null
      try { got = readFileSync(f.pidFile + '.sig', 'utf8') } catch {}
      eq(got, sig, `signal delivered to the child after ${sig} to the wrapper`)
    } finally {
      f.cleanup()
    }
  }
})
await test('a child that ignores SIGTERM is SIGKILLed after the grace period, not waited on forever (#8795)',
  signalCase('SIGTERM', "process.on('SIGTERM',()=>{})", { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: '300' }))
await test('CONTROL (also passes on base; pins no-hang, not forwarding): a terminal-style SIGINT reaching both wrapper and child is harmless (#8795)', async () => {
  // Ctrl-C signals the whole foreground group, so the child gets its SIGINT
  // directly AND via forwarding. This is a no-hang CONTROL: it passes without
  // forwarding too, so the cases above carry the forwarding claim. Pin that the doubled delivery neither hangs nor
  // changes the verdict.
  const f = await startFixture("process.on('SIGINT',()=>setTimeout(()=>process.exit(0),100))")
  try {
    if (!f.ready) throw new Error('fixture never became ready')
    process.kill(f.childPid, 'SIGINT')
    process.kill(f.proc.pid, 'SIGINT')
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after a doubled SIGINT`)
    eq(done.signal, 'SIGINT', 'wrapper exit signal')
    if (!(await waitUntil(() => !alive(f.childPid)))) throw new Error('child survived')
  } finally {
    f.cleanup()
  }
})
await test('a grandchild that inherited stdout cannot hang an interrupted wrapper (#8795 B1)', async () => {
  // `close` waits for stdout EOF, and a grandchild holding the pipe keeps it
  // open after the direct child is dead. The interrupted finish must not wait.
  const f = await startFixture(
    "process.on('SIGTERM',()=>{});" +
    "require('child_process').spawn(process.execPath,['-e'," +
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    "\"require('fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},15000)\"," +
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    "process.argv[1]+'.gc'],{stdio:'inherit'})",
    { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: '300' })
  let gc = null
  try {
    if (!f.ready) throw new Error('fixture never became ready')
    if (!(await waitUntil(() => { try { gc = Number(readFileSync(f.pidFile + '.gc', 'utf8')); return gc > 0 } catch { return false } }))) {
      throw new Error('grandchild never started')
    }
    process.kill(f.proc.pid, 'SIGTERM')
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after SIGTERM with a stdout-holding grandchild`)
    eq(done.signal, 'SIGTERM', 'wrapper exit signal')
  } finally {
    if (gc && alive(gc)) { try { process.kill(gc, 'SIGKILL') } catch {} }
    f.cleanup()
  }
})
await test('a repeated signal is forwarded at most once (#8795 S1)', async () => {
  const f = await startFixture(
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    "process.on('SIGTERM',()=>fs.appendFileSync(process.argv[1]+'.cnt','x'))",
    { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: '1500' })
  try {
    if (!f.ready) throw new Error('fixture never became ready')
    process.kill(f.proc.pid, 'SIGTERM')
    await sleep(150)
    process.kill(f.proc.pid, 'SIGTERM')
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after SIGTERM`)
    let n = 0
    try { n = readFileSync(f.pidFile + '.cnt', 'utf8').length } catch {}
    eq(n, 1, 'SIGTERMs the child received')
  } finally {
    f.cleanup()
  }
})
// The child prints a clean summary, leaves a grandchild holding the inherited
// stdout pipe, and exits 0 — so the wrapper's `exit` has fired and `close` is
// stuck waiting on EOF (#8795 B1b).
const startExitedChildFixture = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assert-test-count-8795-'))
  const gcFile = join(dir, 'gc.pid')
  const childCode =
    "process.stdout.write('# tests 5\\n# fail 0\\n');" +
    "require('child_process').spawn(process.execPath,['-e'," +
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    "\"require('fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},20000)\"," +
    // lint-ignore-entry-point-guard: fixture child script, argv[1] is the path the test passes, not an entry-point check
    `process.argv[1],'${FIXTURE_MARK}'],{stdio:'inherit'});` +
    "setTimeout(()=>process.exit(0),200)"
  const proc = spawn(process.execPath, [script, '--min', '1', process.execPath, '-e', childCode, gcFile],
    { env: { ...insulatedEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stdout.resume(); proc.stderr.resume()
  let exited = null
  const exit = new Promise((r) => proc.on('exit', (code, signal) => { exited = { code, signal }; r(exited) }))
  let gc = null
  await waitUntil(() => { try { gc = Number(readFileSync(gcFile, 'utf8')); return gc > 0 } catch { return false } })
  await sleep(500) // the direct child (200 ms) is gone by now
  const cleanup = () => {
    if (gc && alive(gc)) { try { process.kill(gc, 'SIGKILL') } catch {} }
    if (exited === null) { try { proc.kill('SIGKILL') } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
  return { proc, exit, cleanup, hasExited: () => exited !== null }
}
await test('SIGTERM after the child already exited, with a grandchild holding stdout, still terminates the wrapper (#8795 B1b)', async () => {
  const f = await startExitedChildFixture()
  try {
    process.kill(f.proc.pid, 'SIGTERM')
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after SIGTERM (child exited, grandchild holds stdout)`)
    eq(done.signal, 'SIGTERM', 'wrapper exit signal')
  } finally {
    f.cleanup()
  }
})
await test('CONTROL: with no signal the same fixture keeps waiting on the grandchild, as before #8795 (#8795 B1b)', async () => {
  const f = await startExitedChildFixture()
  try {
    await sleep(1000)
    if (f.hasExited()) throw new Error('wrapper exited on its own while a grandchild still held stdout; the no-signal path changed')
  } finally {
    f.cleanup()
  }
})
const graceWarning = 'ignoring invalid CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS'
await test('an invalid or out-of-range kill-grace override warns and falls back (#8795 S2)', async () => {
  for (const v of ['abc', '0', '-5', '1.5', '1e12', '600001', '']) {
    const { code, out } = await runCapture(['--min', '1', ...tap(2, 0)], { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: v })
    eq(code, 0, `exit for '${v}'`)
    if (!out.includes(graceWarning)) throw new Error(`no warning for '${v}'; got:\n${out.slice(-300)}`)
  }
})
await test('CONTROL: an unset or in-range kill-grace override is silent (#8795 S2)', async () => {
  for (const env of [{}, { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: '1' }, { CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS: '600000' }]) {
    const { code, out } = await runCapture(['--min', '1', ...tap(2, 0)], env)
    eq(code, 0, 'exit')
    if (out.includes(graceWarning)) throw new Error(`unexpected warning for ${JSON.stringify(env)}`)
  }
})

await test('an interrupted run still prints its one-line note on a readable stderr before the signal is re-raised (#8795)', async () => {
  const f = await startFixture('')
  try {
    if (!f.ready) throw new Error('fixture never became ready')
    process.kill(f.proc.pid, 'SIGTERM')
    const done = await Promise.race([f.exit, sleep(WAIT_MS).then(() => null)])
    if (done === null) throw new Error(`wrapper still running ${WAIT_MS}ms after SIGTERM`)
    eq(done.signal, 'SIGTERM', 'wrapper exit signal')
    // The pipe reader may deliver the final chunk just after `exit`.
    if (!(await waitUntil(() => f.output().includes('interrupted by SIGTERM; child terminated')))) {
      throw new Error(`no interruption note; got:\n${f.output().slice(-300)}`)
    }
  } finally {
    f.cleanup()
  }
})
// --- #7739: a suite that throws at DEFINITION time -------------------------------
// The runner prints `not ok N - <suite>` but registers none of the suite's tests,
// so `# fail` stays 0, `# tests` does not count them and the exit code is 0.
// The fixtures are committed files so the guard cannot be satisfied by zero rows.
const FIXTURES = resolve(__dirname, 'fixtures', 'definition-throw')
const fixture = (name) => join(FIXTURES, `${name}.fixture.mjs`)
/** Run the wrapper over a REAL `node --test` of a fixture; bounded so a hang is a failure. */
const runFixture = (name, extra = ['--min', '1']) => new Promise((done) => {
  execFile(process.execPath, [script, ...extra, process.execPath, '--test', fixture(name)], {
    env: { ...insulatedEnv }, timeout: 60000, killSignal: 'SIGKILL',
  }, (err, stdout, stderr) => done({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}` }))
})
/** Run `node --test` on a fixture with NO wrapper: the runner's own verdict. */
const runBare = (name) => new Promise((done) => {
  execFile(process.execPath, ['--test', fixture(name)], {
    env: { ...insulatedEnv }, timeout: 60000, killSignal: 'SIGKILL',
  }, (err, stdout, stderr) => done({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}` }))
})

await test('PREMISE: node --test itself exits 0 with `# fail 0` on both definition-time throws (#7739)', async () => {
  // If a future Node starts failing these, the guard is redundant and this says so.
  for (const name of ['missing-hook', 'undefined-helper']) {
    const { code, out } = await runBare(name)
    eq(code, 0, `bare node exit for ${name}`)
    if (!/^not ok 2 - /m.test(out)) throw new Error(`${name}: no suite-level not ok in node output`)
    if (!/^# fail 0$/m.test(out)) throw new Error(`${name}: node no longer reports # fail 0`)
  }
})
await test('RED: a describe whose hook is used but not imported fails the run (#7739)', async () => {
  const { code, out } = await runFixture('missing-hook')
  eq(code, 1, 'exit')
  const ok = out.includes('definition-time suite failure') &&
    /not ok 2 - suite whose BODY throws at definition time/.test(out) && !out.includes('[assert-test-count] OK')
  if (!ok) throw new Error(`wrong verdict:\n${out.slice(-500)}`)
})
await test('RED: a describe body calling an undefined helper fails the run too (not just a missing import) (#7739)', async () => {
  const { code, out } = await runFixture('undefined-helper')
  eq(code, 1, 'exit')
  const ok = out.includes('definition-time suite failure') &&
    /not ok 2 - suite whose body calls an undefined helper/.test(out)
  if (!ok) throw new Error(`wrong verdict:\n${out.slice(-500)}`)
})
await test('CONTROL: a normal passing run still exits 0 (#7739)', async () => {
  const { code, out } = await runFixture('passing')
  eq(code, 0, 'exit')
  if (out.includes('definition-time suite failure')) throw new Error('guard fired on a passing run')
})
await test('CONTROL: a normal failing test still exits 1 through the existing fail path, message unchanged (#7739)', async () => {
  const { code, out } = await runFixture('failing-test')
  eq(code, 1, 'exit')
  if (!out.includes('1 test(s) failed (see TAP output above)')) throw new Error('existing failure message changed')
  if (out.includes('definition-time suite failure')) throw new Error('new guard fired on an ordinary failure')
})
await test('CONTROL: a failing { todo: true } test and a skipped test do not trip the guard (#7739)', async () => {
  const { code, out } = await runFixture('todo-and-skip', ['--min', '3'])
  eq(code, 0, 'exit')
  if (!/^\s*not ok 2 - is a known failure # TODO/m.test(out)) throw new Error('fixture no longer emits `not ok # TODO`')
})
await test('CONTROL: "not ok" inside a test name or printed by a test body does not trip the guard (#7739)', async () => {
  const { code, out } = await runFixture('not-ok-in-name', ['--min', '2'])
  eq(code, 0, 'exit')
  if (!/^# not ok 9 - printed by a test body/m.test(out)) throw new Error('fixture no longer prints the lookalike')
})
// Synthetic TAP, to pin the line grammar the real runs above cannot reach.
const tapText = (lines) => [process.execPath, '-e',
  `console.log(${JSON.stringify(lines.join('\n'))}); console.log('# tests 3'); console.log('# fail 0'); console.log('# cancelled 0')`]
await test('a nested (indented) `not ok` result line with no directive fails (#7739)', async () => {
  eq(await run(['--min', '1', ...tapText(['    ok 1 - a', '    not ok 2 - b'])]), 1, 'exit')
})
await test('CONTROL: `not ok` text inside a diagnostic YAML block is not a result line (#7739)', async () => {
  const lines = ['ok 1 - a', '  ---', '  error: |-', '    not ok 7 - quoted in an error', '  ...']
  eq(await run(['--min', '1', ...tapText(lines)]), 0, 'exit')
})
await test('CONTROL: a SKIP directive does not trip the guard, and a name cannot forge one (#7739)', async () => {
  eq(await run(['--min', '1', ...tapText(['not ok 1 - x # SKIP reason'])]), 0, 'skip exit')
  eq(await run(['--min', '1', ...tapText(['not ok 1 - name \\# TODO forged'])]), 1, 'escaped-hash exit')
})
await test('RED: an unterminated YAML block fails instead of hiding a later `not ok` (#7739)', async () => {
  const lines = ['ok 1 - a', '  ---', '  duration_ms: 1', '    not ok 2 - hidden by a block that never closes']
  const { code, out } = await runCapture(['--min', '1', ...tapText(lines)])
  eq(code, 1, 'exit')
  if (!out.includes('unterminated TAP YAML diagnostic block starting at line 2')) throw new Error(`wrong verdict:\n${out.slice(-400)}`)
})
await test('a result line at the block\'s own indent or shallower ends an unclosed block and is still checked (#7739)', async () => {
  const lines = ['ok 1 - a', '  ---', '  duration_ms: 1', 'not ok 2 - b']
  const { code, out } = await runCapture(['--min', '1', ...tapText(lines)])
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  if (!verdict.includes('1 `not ok` result line(s)') || verdict.includes('unterminated')) throw new Error(`wrong verdict:\n${verdict}`)
})
await test('RED: a block with no closing `...` that runs to the end of output fails (#7739)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapText(['ok 1 - a', '  ---', '  duration_ms: 1'])])
  eq(code, 1, 'exit')
  if (!out.includes('unterminated TAP YAML diagnostic block')) throw new Error(`wrong verdict:\n${out.slice(-400)}`)
})
const tapRaw = (text) => [process.execPath, '-e',
  `process.stdout.write(${JSON.stringify(text)} + '# tests 3\\r\\n# fail 0\\r\\n# cancelled 0\\r\\n')`]
await test('a directive-less `not ok` in CRLF TAP fails (#7739)', async () => {
  eq(await run(['--min', '1', ...tapRaw('ok 1 - a\r\nnot ok 2 - b\r\n')]), 1, 'exit')
})
await test('CONTROL: CRLF TAP with a `# TODO` line and a YAML block quoting `not ok` passes (#7739)', async () => {
  const text = 'ok 1 - a\r\nnot ok 2 - b # TODO\r\n  ---\r\n  error: |-\r\n    not ok 7 - quoted\r\n  ...\r\n'
  eq(await run(['--min', '1', ...tapRaw(text)]), 0, 'exit')
})
await test('the failure message names the offending lines and caps them at five (#7739)', async () => {
  const lines = [1, 2, 3, 4, 5, 6, 7].map((i) => `not ok ${i} - suite${i}`)
  const { code, out } = await runCapture(['--min', '1', ...tapText(lines)])
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL')) // the wrapper echoes the child's own TAP above it
  const ok = verdict.includes('7 `not ok` result line(s)') && verdict.includes('not ok 5 - suite5') &&
    !verdict.includes('not ok 6 - suite6') && verdict.includes('and 2 more')
  if (!ok) throw new Error(`unexpected message:\n${out.slice(-500)}`)
})

// --- Naming the failing tests (#8702) ------------------------------------------
// The verdict is untouched; only the description of a failure is new. A stream is
// fed to the wrapper through a child that prints it plus a summary claiming
// `failed` failures.
const tapFail = (body, failed) => [process.execPath, '-e',
  `process.stdout.write(${JSON.stringify(body)} + '# tests 9\\n# fail ${failed}\\n# cancelled 0\\n')`]
const leaf = (indent, n, name, file) =>
  `${indent}not ok ${n} - ${name}\n${indent}  ---\n${indent}  type: 'test'\n${indent}  location: '${file}:5:3'\n` +
  `${indent}  failureType: 'testCodeFailure'\n${indent}  ...\n`
const nestedFixture =
  '    ok 1 - fine\n' + leaf('        ', 1, 'inner bad', '/repo/x/a.test.js') +
  '    not ok 2 - nested\n      ---\n      type: \'suite\'\n      location: \'/repo/x/a.test.js:4:1\'\n      failureType: \'subtestsFailed\'\n      ...\n' +
  'not ok 1 - suite A\n  ---\n  type: \'suite\'\n  location: \'/repo/x/a.test.js:3:1\'\n  failureType: \'subtestsFailed\'\n  ...\n'
const tmpFile = (name) => join(mkdtempSync(join(tmpdir(), 'assert-test-count-8702-')), name)

await test('a failing nested test is named with its suite chain and file; parents are not (#8702)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapFail(nestedFixture, 1)])
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const ok = verdict.includes('- suite A > nested > inner bad (/repo/x/a.test.js)') &&
    !verdict.includes('- suite A (') && !verdict.includes('- nested')
  if (!ok) throw new Error(`unexpected message:\n${verdict}`)
})
await test('a file that failed as a whole is named by the file (#8702)', async () => {
  const { out } = await runCapture(['--min', '1', ...tapFail(leaf('', 1, 'b.test.mjs', '/repo/b.test.mjs'), 1)])
  if (!out.includes('- b.test.mjs (/repo/b.test.mjs)')) throw new Error(out.slice(-400))
})
await test('more failures than the bound list the first 20 and "... and N more" (#8702)', async () => {
  let body = ''
  for (let i = 1; i <= 23; i++) body += leaf('', i, `bad${i}`, '/repo/c.test.js')
  const { code, out } = await runCapture(['--min', '1', ...tapFail(body, 23)], { GITHUB_ACTIONS: 'true' })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const ok = verdict.includes('- bad20 (') && !verdict.includes('- bad21 (') && verdict.includes('- ... and 3 more') &&
    verdict.split('\n').filter((l) => l.startsWith('::error::')).length === 10 &&
    verdict.includes('::error::... and 14 more (see the job summary)')
  if (!ok) throw new Error(`unexpected message:\n${verdict.slice(-600)}`)
})
await test('GITHUB_ACTIONS unset: no ::error:: line, no summary write (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const { code, out } = await runCapture(['--min', '1', ...tapFail(nestedFixture, 1)], { GITHUB_ACTIONS: '' })
  eq(code, 1, 'exit')
  if (out.includes('::error::')) throw new Error('annotation emitted outside Actions')
  let wrote = true
  try { readFileSync(summary) } catch { wrote = false }
  if (wrote) throw new Error('summary written without GITHUB_STEP_SUMMARY')
})
await test('GITHUB_STEP_SUMMARY receives a markdown list of the failing tests (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const { code } = await runCapture(['--min', '1', ...tapFail(nestedFixture, 1)], { GITHUB_STEP_SUMMARY: summary })
  eq(code, 1, 'exit')
  const md = readFileSync(summary, 'utf8')
  if (!md.includes('### Failing tests (1)') || !/^- suite A \\> nested \\> inner bad/m.test(md)) throw new Error(md)
})
await test('an all-pass stream: byte-identical success output, no annotation, no summary (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const { code, out } = await runCapture(['--min', '5', ...tap(5, 0)], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  eq(code, 0, 'exit')
  eq(out, '# tests 5\n# fail 0\n\n[assert-test-count] OK: 5 tests ran (floor 5).\n', 'output')
  let wrote = true
  try { readFileSync(summary) } catch { wrote = false }
  if (wrote) throw new Error('summary written on a green run')
})
await test('INJECTION: a name with a CR + ::add-mask:: and a % yields one escaped ::error:: per test (#8702)', async () => {
  const summary = tmpFile('summary.md')
  // A lone CR survives the stream's line split, so it reaches the annotation path.
  const body = leaf('', 1, 'evil\r::add-mask::x', '/repo/d.test.js') + leaf('', 2, '100% [link](http://x) <b>', '/repo/d.test.js')
  const { code, out } = await runCapture(['--min', '1', ...tapFail(body, 2)], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const lines = verdict.split(/\r?\n/)
  const errs = lines.filter((l) => l.startsWith('::error::'))
  const ok = errs.length === 2 && !verdict.includes('\r') && errs.some((l) => l.includes('evil%0D::add-mask::x')) &&
    errs.some((l) => l.includes('100%25 [link]')) && !lines.some((l) => /^\s*::(?!error::)/.test(l))
  if (!ok) throw new Error(`unexpected output:\n${JSON.stringify(verdict)}`)
  const md = readFileSync(summary, 'utf8')
  if (!md.includes('100% \\[link\\]\\(http\\://x\\) \\<b\\>') || md.includes('\r') || md.includes('<b>')) {
    throw new Error(`markdown not escaped:\n${md}`)
  }
})
await test('escaping: data % \\r \\n are encoded exactly as the runner decodes them (#8702)', async () => {
  const body = leaf('', 1, 'a%b', '/repo/e.test.js')
  const { out } = await runCapture(['--min', '1', ...tapFail(body, 1)], { GITHUB_ACTIONS: 'true' })
  if (!out.includes('::error::Test failed: a%25b (/repo/e.test.js)')) throw new Error(out.slice(-300))
})

await test('escapeCommandData: a newline + ::add-mask:: stays inside ONE line as %0A (#8702)', () => {
  const out = escapeCommandData('a\n::add-mask::x')
  eq(out.split('\n').length, 1, 'line count')
  eq(out, 'a%0A::add-mask::x', 'escaped')
})
await test('escapeCommandData: CR and % are escaped, % first so no double-encoding (#8702)', () => {
  eq(escapeCommandData('a\rb%c'), 'a%0Db%25c', 'escaped')
  eq(escapeCommandData('%0A'), '%250A', 'a literal %0A is not a newline')
})
await test('escapeMarkdown neutralizes [ ] ( < | and a leading - (#8702)', () => {
  eq(escapeMarkdown('[a](b) <i> | x'), '\\[a\\]\\(b\\) \\<i\\> \\| x', 'escaped')
  eq(escapeMarkdown('- item'), '\\- item', 'leading dash')
  eq(escapeMarkdown('$x$'), '\\$x\\$', 'math')
})

await test('TODO and SKIP `not ok` leaves are not named; only the real failure is (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const body = leaf('', 1, 'real bad', '/repo/f.test.js') +
    leaf('', 2, 'later work # TODO', '/repo/f.test.js') + leaf('', 3, 'parked # SKIP', '/repo/f.test.js')
  const { code, out } = await runCapture(['--min', '1', ...tapFail(body, 1)], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const md = readFileSync(summary, 'utf8')
  const ok = verdict.includes('- real bad (/repo/f.test.js)') && !verdict.includes('later work') && !verdict.includes('parked') &&
    verdict.split('\n').filter((l) => l.startsWith('::error::')).length === 1 &&
    md.includes('### Failing tests (1)') && !md.includes('later') && !md.includes('parked')
  if (!ok) throw new Error(`unexpected:\n${verdict}\n${md}`)
})
await test('annotations are capped at 10: 25 failures give 9 names plus the overflow line (#8702)', async () => {
  let body = ''
  for (let i = 1; i <= 25; i++) body += leaf('', i, `bad${i}`, '/repo/g.test.js')
  const { out } = await runCapture(['--min', '1', ...tapFail(body, 25)], { GITHUB_ACTIONS: 'true' })
  const errs = out.slice(out.indexOf('[assert-test-count] FAIL')).split('\n').filter((l) => l.startsWith('::error::'))
  const ok = errs.length === 10 && errs[8].includes('bad9 (') && errs[9] === '::error::... and 16 more (see the job summary)'
  if (!ok) throw new Error(errs.join('\n'))
})
await test('annotations: exactly 10 failures are all named, no overflow line (#8702)', async () => {
  let body = ''
  for (let i = 1; i <= 10; i++) body += leaf('', i, `bad${i}`, '/repo/g.test.js')
  const { out } = await runCapture(['--min', '1', ...tapFail(body, 10)], { GITHUB_ACTIONS: 'true' })
  const errs = out.slice(out.indexOf('[assert-test-count] FAIL')).split('\n').filter((l) => l.startsWith('::error::'))
  if (errs.length !== 10 || !errs[9].includes('bad10 (')) throw new Error(errs.join('\n'))
})
const tapFileText = (name) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
const tapFixture = (name) => [process.execPath, '-e', `process.stdout.write(${JSON.stringify(tapFileText(name))})`]
await test('REAL TAP: a failed before() hook plus a real failure names the hook suite and the leaf, not the cancelled children (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const { code, out } = await runCapture(['--min', '1', ...tapFixture('tap-hook-failed-plus-real-failure.tap')],
    { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const named = verdict.split('\n').filter((l) => l.startsWith('    - '))
  const errs = verdict.split('\n').filter((l) => l.startsWith('::error::'))
  const ok = named.length === 2 && named[0].startsWith('    - hooked (') && named[1].startsWith('    - plain > real bad (') &&
    errs.length === 2 && !/\bt[12]\b/.test(`${named.join('\n')}${errs.join('\n')}${readFileSync(summary, 'utf8')}`)
  if (!ok) throw new Error(`unexpected:\n${verdict}`)
})
await test('REAL TAP: a hook-only failure still takes the unchanged CANCELLED path (#7648, #8702)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapFixture('tap-hook-failed-only.tap')], { GITHUB_ACTIONS: 'true' })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  if (!verdict.startsWith('[assert-test-count] FAIL: 1 test(s) were CANCELLED, not run.') || verdict.includes('Failing tests') || verdict.includes('::error::')) {
    throw new Error(verdict)
  }
})

// Real TAP from `node --test --test-reporter=tap` (stacks trimmed, paths set to /repo):
// the failing test's multi-line `error: |-` body quotes TAP-looking lines.
await test('REAL TAP: an error body quoting `failureType: cancelledByParent` does not hide the failing test (#8702)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapFixture('tap-error-body-a.tap')])
  eq(code, 1, 'exit')
  if (!out.includes('    - multi a (/repo/a.test.mjs)')) throw new Error(out.slice(-400))
})
await test('REAL TAP: an error body quoting `...`, `not ok 9 - fake` and a failureType names the real test once, never the fake (#8702)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapFixture('tap-error-body-b.tap')])
  eq(code, 1, 'exit')
  const named = out.slice(out.indexOf('[assert-test-count] FAIL')).split('\n').filter((l) => l.startsWith('    - '))
  if (named.length !== 1 || !named[0].includes('multi b (/repo/b.test.mjs)') || out.includes('fake (')) throw new Error(out.slice(-500))
})
await test('REAL TAP: an error body quoting `location:` and `type:` does not override the real ones (#8702)', async () => {
  const { code, out } = await runCapture(['--min', '1', ...tapFixture('tap-error-body-c.tap')])
  eq(code, 1, 'exit')
  if (!out.includes('    - multi c (/repo/c.test.mjs)') || out.includes('/evil/x.js (')) throw new Error(out.slice(-400))
})

await test('a 500-character name and an over-long file path are clipped to 200 characters in all three outputs (#8702)', async () => {
  const summary = tmpFile('summary.md')
  const name = 'n'.repeat(500)
  const file = `/repo/${'d'.repeat(250)}/x.js`
  const { code, out } = await runCapture(['--min', '1', ...tapFail(leaf('', 1, name, file), 1)],
    { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  eq(code, 1, 'exit')
  const verdict = out.slice(out.indexOf('[assert-test-count] FAIL'))
  const bullet = verdict.split('\n').find((l) => l.startsWith('    - '))
  const annotation = verdict.split('\n').find((l) => l.startsWith('::error::'))
  const item = readFileSync(summary, 'utf8').split('\n').find((l) => l.startsWith('- '))
  const clippedName = 'n'.repeat(200)
  const clippedFile = file.slice(0, 200)
  const longestRun = (text, ch) => Math.max(0, ...(text.match(new RegExp(`${ch}+`, 'g')) ?? []).map((m) => m.length))
  for (const [label, line] of [['FAIL bullet', bullet], ['annotation', annotation], ['summary item', item]]) {
    if (!line) throw new Error(`${label}: missing`)
    if (!line.includes(clippedName)) throw new Error(`${label}: name not clipped to 200 characters`)
    if (longestRun(line, 'n') !== 200) throw new Error(`${label}: name run is ${longestRun(line, 'n')}, want 200`)
    // The path is clipped to 200 characters including its 6-character '/repo/' prefix, leaving a d-run of 194.
    if (longestRun(line, 'd') !== clippedFile.replace(/^\/repo\//, '').length) throw new Error(`${label}: file path not clipped to 200 characters`)
  }
  // `out` above the FAIL line is the child's own TAP echoed unchanged, which legitimately holds the full name.
  if (verdict.includes('n'.repeat(201)) || readFileSync(summary, 'utf8').includes('n'.repeat(201))) {
    throw new Error('the full name appears in stderr or the summary')
  }
})

// ---- #9553: the directive strip is linear and still means what the old regex meant ----
// The ORACLE is the regex stripDirective replaced, kept here only. It is quadratic on a long
// whitespace run (the leading `\s+` is retried from every start), which is why it left the script.
const oracleStrip = (raw) => raw.replace(/\s+(?<!\\)#\s.*$/, '')

const equivalenceTable = [
  'plain name', '', '   ', '\t', 'a \\# b', 'a \\# b # c', 'a #b', 'a# b', 'a#b', 'a # b # c # d',
  'a\t#\tb', 'a \u00a0# b', 'a\u2003#\u3000b', 'a #', 'a # ', '#', '# x', ' # x', 'a # TODO later',
  'a # SKIP', 'a #TODO', 'a  \t #\t TODO x', 'a # x\ry', 'a # x\u2028y', 'a # x\u2029y', 'a #\rb',
  'a #\r', 'a # x\ny', 'a #\nb', 'a # b\n # c', 'a # b\r', 'a # b # c\rd', 'a # b\r # c', 'x\r # y', 'a \\# b # c\rd # e', 'a ## b', 'a # # b',
]

await test('the directive strip equals the old regex on a fixed table (#9553)', () => {
  for (const raw of equivalenceTable) {
    eq(JSON.stringify(stripDirective(raw)), JSON.stringify(oracleStrip(raw)), `strip of ${JSON.stringify(raw)}`)
  }
})

await test('the directive strip equals the old regex on 600 seeded generated names (#9553)', () => {
  // Deterministic LCG: no run-time randomness, so a failure reproduces from the printed name.
  let seed = 9553
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
  const alphabet = ['a', ' ', '\t', '#', '\\', '\r', '\n']
  for (let n = 0; n < 600; n++) {
    let raw = ''
    const len = next() % 14
    for (let i = 0; i < len; i++) raw += alphabet[next() % alphabet.length]
    eq(JSON.stringify(stripDirective(raw)), JSON.stringify(oracleStrip(raw)), `strip of ${JSON.stringify(raw)}`)
  }
})

await test('a failing point with a million spaces before its directive is named promptly (#9553)', async () => {
  // DISPOSITION (#9553): CONTRACT. Time is the only observable of the regression: the old regex
  // returns the same name, only after minutes (quadratic; 50,000 spaces took ~1.4 s, so 1,000,000
  // take ~9 minutes). The shape is a whitespace run that is NOT followed by `#\s` (here `#x`), so
  // every start position of the run is tried and fails; a run followed by ` # x` matches at once
  // and would not show the regression. The ceiling is 15 s against well under 1 s of linear work
  // (a wide margin for a loaded host) and minutes for the quadratic version (a wide margin the
  // other way).
  const dir = mkdtempSync(join(tmpdir(), 'assert-test-count-9553-'))
  const fixture = join(dir, 'emit.mjs')
  // Written to a file, not `-e`: a 1 MB argv would exceed macOS ARG_MAX.
  writeFileSync(fixture,
    `process.stdout.write('not ok 1 - a' + ' '.repeat(1000000) + '#x # y\\n  ---\\n  type: \\'test\\'\\n` +
    `  location: \\'/repo/lin.test.js:1:1\\'\\n  failureType: \\'testCodeFailure\\'\\n  ...\\n` +
    `# tests 9\\n# fail 1\\n# cancelled 0\\n')\n`)
  try {
    const started = Date.now()
    // Killed at 30 s so a regression to the quadratic strip fails here, legibly, instead of
    // holding the harness for minutes; 15 s is the ceiling, 30 s only bounds the wait.
    const { code, out, killed } = await new Promise((done) => {
      execFile(process.execPath, [script, '--min', '1', process.execPath, fixture],
        { env: insulatedEnv, timeout: 30000, killSignal: 'SIGKILL' },
        (err, stdout, stderr) => done({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}`, killed: !!(err && err.killed) }))
    })
    const elapsed = Date.now() - started
    if (killed) throw new Error(`still running after ${elapsed} ms, ceiling 15000 ms`)
    eq(code, 1, 'exit')
    // The name is stripped at its ` # y` and then clipped to 200 characters: 'a' + 199 spaces + '...'.
    const want = `    - a${' '.repeat(199)}... (/repo/lin.test.js)`
    if (!out.split('\n').includes(want)) throw new Error(`name not stripped:\n${out.slice(-300)}`)
    if (elapsed >= 15000) throw new Error(`took ${elapsed} ms, ceiling 15000 ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('no command at all is a usage error', async () => {
  eq(await run(['--min', '5']), 2, 'exit')
})

console.log(`\n${pass} passed, ${fail} failed`)
let broken = false
if (fail > 0) {
  for (const f of failures) console.error(`  FAIL ${f}`)
  broken = true
}
const ran = pass + fail
if (ran !== EXPECTED_CASES) {
  console.log(`HARNESS BROKEN: ran ${ran} cases, expected ${EXPECTED_CASES} — a case stopped executing`)
  broken = true
}
await drainStdioAndExit(broken ? 1 : 0)
