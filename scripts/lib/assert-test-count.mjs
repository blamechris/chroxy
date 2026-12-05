#!/usr/bin/env node
/**
 * Truncation guard for the `node --test` suites (#5480, corrected in #7400;
 * hoisted from packages/server/scripts and shared in #7447 — server,
 * design-tokens and claude-hooks all front their test commands with it).
 *
 * A test run that dies, aborts, or silently drops whole files still prints a
 * clean-looking TAP summary and exits 0. "Ran and passed" and "never ran" are
 * the same observable outcome — the defect class `docs/false-safety-guards.md`
 * exists for — so this wrapper adds the one thing the runner's own exit code
 * cannot give you: a floor on how much of the suite reported back.
 *
 * ── What this docblock used to say, and why it was wrong ───────────────────
 *
 * It said "the server test command runs the Node test runner with
 * `--test-force-exit`". It has not since #6042/#6100, and CI never did. The
 * stale claim mattered: #7400 was filed only after someone re-derived, from
 * this comment, that the flag was in use and therefore safe to type locally.
 * It is not safe — measured on `base-session.test.js` (192 tests), the flag
 * reported 154-192 of them across five runs, every run `# fail 0`, exit 0. The
 * tests all RAN; their results were dropped on the way from the child process
 * to the runner. Both `tests/_setup.mjs` files now REFUSE the flag outright
 * (`scripts/lib/no-test-force-exit.mjs`), so no run this wrapper sees can be
 * truncated that way any more.
 *
 * ── What it still catches ──────────────────────────────────────────────────
 *
 *   1. It runs the underlying test command (passed as argv), streaming all
 *      output through unchanged so coverage + TAP land on the terminal/CI log.
 *   2. From the aggregate TAP summary it reads `# tests N`, `# fail M` and
 *      `# cancelled C`; `--min-passed N` also reads `# pass P`.
 *   3. It exits non-zero if:
 *        - the summary is missing (the runner died before reporting), OR
 *        - the run was killed by a signal, OR
 *        - `M > 0` (real test failures — mirrors the runner's own exit), OR
 *        - `C > 0` (a `before()` hook threw, so tests were CANCELLED rather than
 *          run — counted in `N` and leaving `M` at zero, so neither other check
 *          can see them), OR
 *        - the output holds a real `not ok` result line with no TODO/SKIP
 *          directive although `M` and `C` are both zero (#7739: a `describe`
 *          body threw at DEFINITION time — the runner prints `not ok <suite>`,
 *          registers none of its tests, and exits 0; a skipped suite/test is
 *          out of scope — its body is never evaluated), OR
 *        - the output ends inside a `---` YAML block that never closed, so the
 *          check above could not read the lines after it, OR
 *        - `N < EXPECTED_MIN_TESTS` (enough of the suite went missing to fall
 *          below the documented floor — a glob that stopped matching, a file
 *          that failed to load, a bad merge that deleted a directory), OR
 *        - with `--min-passed`, fewer than that many cases actually passed
 *          (skipped tests count in `# tests` but not `# pass`).
 *
 * The floor (--min for the non-server consumers, EXPECTED_MIN_TESTS below for
 * the server) is a *lower bound*, not the exact count. The floor sits
 * below the live count with headroom so it does not break every time a test is
 * added, but high enough that a meaningful loss trips it. When the suite grows
 * well past the floor, bump the floor (the script prints the live count + a
 * nudge when headroom gets large). When tests are deliberately removed below
 * the floor, lower it in the same PR.
 */
import { spawn } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import fs from 'node:fs'
import { escapeCommandData, escapeMarkdown } from './gha-annotations.mjs'
import { stripDirective } from './strip-tap-directive.mjs'

// --- The documented floor -----------------------------------------------------
// Set below the observed full-suite count with deliberate headroom for honest
// growth AND shrinkage, while still catching a loss of more than a few hundred
// tests. Measured 2026-08-27: 14049 on the CI Linux runner (`# tests` from the
// Server Tests job on main @ 1028ee8e3) and 14059 locally on macOS — the two
// platforms differ by ten tests, so one floor covers both. Override
// per-invocation with CHROXY_MIN_TEST_COUNT for targeted runs of a subset
// (e.g. a single large file in local repro).
const DEFAULT_MIN_TESTS = 13500
// Validate the override: an invalid value (typo, empty, non-numeric) must NOT
// silently disable the floor. `Number('abc')` is NaN and `total < NaN` is always
// false, which would quietly turn the guard off — so fall back to the default and
// warn loudly instead.
let EXPECTED_MIN_TESTS = DEFAULT_MIN_TESTS
let envOverrideValid = false
if (process.env.CHROXY_MIN_TEST_COUNT !== undefined) {
  const parsed = Number(process.env.CHROXY_MIN_TEST_COUNT)
  if (Number.isInteger(parsed) && parsed > 0) {
    EXPECTED_MIN_TESTS = parsed
    envOverrideValid = true
  } else {
    console.error(
      `[assert-test-count] ignoring invalid CHROXY_MIN_TEST_COUNT='${process.env.CHROXY_MIN_TEST_COUNT}' ` +
      `(must be a positive integer); using default floor ${DEFAULT_MIN_TESTS}.`,
    )
  }
}

// How far above the floor the live count must climb before we suggest bumping
// the floor. Purely advisory — never fails the run. Calibrated to the server
// default; for small --min floors it effectively never fires, which is fine —
// a 6-test package does not need drift nudges (#7461 review, N1).
const HEADROOM_NUDGE = 600

// #7447: consumers other than the server pass their own (much smaller) floor
// as `--min N`. Precedence: a valid CHROXY_MIN_TEST_COUNT env override (the
// documented targeted-run escape hatch) > --min (the package's floor) > the
// server default above. An INVALID --min is fail-closed (exit 2, never a
// silently-disabled floor) — unlike the env var, it is committed configuration,
// not a one-off override, so a typo must break the build loudly.
let argIdx = 2
let minPassed = null
while (process.argv[argIdx] === '--min' || process.argv[argIdx] === '--min-passed') {
  const option = process.argv[argIdx]
  const parsed = Number(process.argv[argIdx + 1])
  if (!Number.isInteger(parsed) || parsed <= 0) {
    console.error(`[assert-test-count] invalid ${option} '${process.argv[argIdx + 1]}' (must be a positive integer).`)
    process.exit(2)
  }
  if (option === '--min') {
    // Only a VALID env override outranks --min (validity tracked explicitly —
    // comparing values would let --min beat a valid override that happens to
    // equal the default). An invalid override already warned, and must fall
    // back to the package's floor, not to 13500.
    if (!envOverrideValid) EXPECTED_MIN_TESTS = parsed
  } else {
    minPassed = parsed
  }
  argIdx += 2
}

// --- Definition-time suite failures (#7739) -----------------------------------
const MAX_SUITE_FAILURES_SHOWN = 5

/**
 * Real TAP result lines reporting `not ok` that carry no TODO/SKIP directive.
 *
 * Only genuine result lines count: `^\s*not ok <number>`. That excludes a test
 * NAME containing the text (it follows `ok N - `), output a test printed itself
 * (the runner prefixes it `# `), and the contents of a diagnostic YAML block
 * (`---` ... `...`, e.g. a multi-line `error: |-` that quotes a TAP line). The
 * TODO/SKIP directive is the runner's own marker for an outcome it does not
 * count as a failure; a `#` inside a name is escaped by the runner (`\#`), so a
 * name cannot forge the directive.
 *
 * Out of scope: a skipped suite or test (`{ skip: true }`, `describe.skip`). Its
 * body is never evaluated, so a throw there unregisters nothing.
 *
 * A `---` block that is never closed makes the rest of the output unreadable,
 * so it is reported (`unterminatedAt`) and the wrapper fails on it.
 */
function findUnreportedNotOk(tapText) {
  const found = []
  let inYaml = false
  let yamlIndent = 0
  let yamlStart = 0
  const lines = tapText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (inYaml) {
      const m = /^(\s*)\.\.\.\s*$/.exec(line)
      if (m && m[1].length === yamlIndent) { inYaml = false; continue }
      // The runner indents a diagnostic block UNDER its result line, so a result
      // line at the block's own indent or shallower cannot belong to it: the
      // block was never closed. End it and examine the line normally.
      const r = /^(\s*)(?:not )?ok \d+/.exec(line)
      if (!(r && r[1].length <= yamlIndent)) continue
      inYaml = false
    }
    const open = /^(\s*)---\s*$/.exec(line)
    if (open) {
      inYaml = true
      yamlIndent = open[1].length
      yamlStart = i + 1
      continue
    }
    if (!/^\s*not ok \d+/.test(line)) continue
    if (/(?<!\\)#\s*(TODO|SKIP)\b/i.test(line)) continue
    found.push(line)
  }
  // Fail safe: output that ends INSIDE a block means every later line was
  // skipped unread, so "no `not ok` found" would be the not-checking outcome.
  return { found, unterminatedAt: inYaml ? yamlStart : null }
}

// --- Naming the failing tests (#8702) -----------------------------------------
// A failure used to print only a count, and in a CI log of 180k lines nothing in
// the API-visible tail named the test. These helpers only DESCRIBE a failure the
// verdict above has already reached: they never feed back into it, and the call
// site swallows their errors, so no input can change an exit code.
const MAX_FAILING_SHOWN = 20
// GitHub shows at most 10 error annotations per step and silently drops the rest
// (limit as I recall it from GitHub's workflow-commands documentation; not
// re-verified against the docs when written). The overflow line takes the 10th slot.
const MAX_ANNOTATIONS = 10
const MAX_NAME_LENGTH = 200

/**
 * The innermost failing test points in a TAP stream, each with the chain of
 * enclosing names and the file where the TAP carries one.
 *
 * `node --test` nests subtests by indentation: a failing leaf test sits under
 * `not ok` suites whose only message is "N subtest(s) failed" (failureType
 * `subtestsFailed`). Naming those parents would name every ancestor and none of
 * the culprits, so a point is reported only if no failing point sits beneath it.
 * With several files the runner emits one flat point per file; a file that
 * failed as a whole (it threw while loading) has no children and is named by
 * its file. A `not ok` carrying a TODO/SKIP directive is not a failure.
 */
function findFailingTests(tapText) {
  const points = []
  const stack = [] // open points, by indent
  let inYaml = false
  let yamlIndent = 0
  let current = null
  for (const line of tapText.split(/\r?\n/)) {
    if (inYaml) {
      const m = /^(\s*)\.\.\.\s*$/.exec(line)
      if (m && m[1].length === yamlIndent) { inYaml = false; continue }
      // Node writes a block's own keys at exactly the `---` indent; the body of a
      // multi-line `error: |-` sits deeper and must not be read as a key.
      const kv = /^(\s*)(location|type|failureType):\s*(.*)$/.exec(line)
      if (kv && current && kv[1].length === yamlIndent) current[kv[2]] = kv[3].replace(/^'(.*)'$/, '$1')
      continue
    }
    const open = /^(\s*)---\s*$/.exec(line)
    if (open) { inYaml = true; yamlIndent = open[1].length; continue }
    const r = /^(\s*)(not )?ok \d+(?: - ([^\n]*))?$/.exec(line) // [^\n]: a lone CR in a name must not hide the point
    if (!r) continue
    const indent = r[1].length
    const raw = r[3] ?? ''
    const directive = /(?<!\\)#\s*(TODO|SKIP)\b/i.test(raw)
    const name = stripDirective(raw).replace(/\\#/g, '#')
    // A point's children are printed BEFORE it, at deeper indent: the stack holds
    // the not-yet-closed deeper points, which are exactly this point's children.
    const children = []
    while (stack.length && stack[stack.length - 1].indent > indent) children.push(stack.pop())
    current = { indent, name, notOk: !!r[2] && !directive, failed: false, children, parent: null }
    for (const c of children) c.parent = current
    stack.push(current)
    points.push(current)
  }
  // `cancelledByParent` children of a failed `before()` hook are not failures of
  // their own: the hook's suite is the culprit and becomes the innermost point.
  for (const p of points) p.failed = p.notOk && p.failureType !== 'cancelledByParent'
  const hasFailingDescendant = (p) => p.children.some((c) => c.failed || hasFailingDescendant(c))
  const out = []
  for (const p of points) {
    if (!p.failed || hasFailingDescendant(p)) continue
    const names = []
    for (let q = p; q; q = q.parent) names.unshift(q.name)
    let file = null
    for (let q = p; q && !file; q = q.parent) if (q.location) file = q.location.replace(/^file:\/\//, '').replace(/:\d+(:\d+)?$/, '')
    out.push({ names, file })
  }
  return out
}

/**
 * One display line per failing test, bounded. `flatten` turns control characters
 * into spaces (log lines, markdown); the annotation path keeps them and relies on
 * `escapeCommandData`, so each layer is independently correct.
 */
const describeFailing = (f, flatten = true) => {
  const clip = (t) => {
    const flat = flatten ? String(t).replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : String(t)
    return flat.length > MAX_NAME_LENGTH ? `${flat.slice(0, MAX_NAME_LENGTH)}...` : flat
  }
  let where = f.file ? clip(f.file) : null
  if (where && where.startsWith(process.cwd() + '/')) where = where.slice(process.cwd().length + 1)
  const chain = f.names.map(clip).join(' > ')
  return where ? `${chain} (${where})` : chain
}

/** Human lines for the FAIL message; bulleted so no line can start with `::`. */
function failingTestsBlock(failing) {
  if (failing.length === 0) return ''
  const shown = failing.slice(0, MAX_FAILING_SHOWN)
  const more = failing.length - shown.length
  return '\n  Failing tests:\n' + shown.map((f) => `    - ${describeFailing(f)}`).join('\n') +
    (more > 0 ? `\n    - ... and ${more} more` : '')
}

/** Annotations + job summary. Best effort: must never alter the verdict. */
function reportFailingTests(failing) {
  if (failing.length === 0) return
  const shown = failing.slice(0, MAX_FAILING_SHOWN)
  const more = failing.length - shown.length
  if (process.env.GITHUB_ACTIONS === 'true') {
    const named = failing.length <= MAX_ANNOTATIONS ? failing : failing.slice(0, MAX_ANNOTATIONS - 1)
    for (const f of named) {
      console.error(`::error::${escapeCommandData(`Test failed: ${describeFailing(f, false)}`)}`)
    }
    if (failing.length > named.length) {
      console.error(`::error::${escapeCommandData(`... and ${failing.length - named.length} more (see the job summary)`)}`)
    }
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (summaryPath) {
    const md = `### Failing tests (${failing.length})\n\n` +
      shown.map((f) => `- ${escapeMarkdown(describeFailing(f))}`).join('\n') +
      (more > 0 ? `\n- ... and ${more} more` : '') + '\n\n'
    fs.appendFileSync(summaryPath, md)
  }
}

const cmd = process.argv[argIdx]
const args = process.argv.slice(argIdx + 1)

if (!cmd) {
  console.error('[assert-test-count] usage: assert-test-count.mjs [--min N] [--min-passed N] <cmd> [...args]')
  process.exit(2)
}

// Capture stdout while still echoing it. The TAP summary the Node test runner
// emits goes to stdout; stderr is passed straight through (logs/warnings).
let captured = ''
const child = spawn(cmd, args, {
  stdio: ['inherit', 'pipe', 'inherit'],
  // `c8`/`node` resolve from PATH. On Windows, npm installs `c8` as a `c8.cmd`
  // shim and CreateProcess can't execute a .cmd without a shell, so spawn via
  // the shell there; on POSIX keep shell:false so argv quoting stays intact.
  shell: process.platform === 'win32',
})

child.stdout.on('data', (chunk) => {
  captured += chunk
  process.stdout.write(chunk)
})

// --- Signal forwarding (#8795) ------------------------------------------------
// A signal addressed to THIS pid alone (GNU `timeout`, a supervisor, `kill`)
// used to kill the wrapper and orphan the test command, leaving it — and
// whatever fixture it held — running. Now SIGTERM/SIGINT/SIGHUP are forwarded
// to the child this wrapper spawned (never to any other pid: `child.kill`
// signals only `child.pid`, and is a no-op once the child has exited), and when
// the child is gone the wrapper re-raises the same signal on itself so its exit
// status reads as "terminated by <signal>" to its own parent.
//
//   - Terminal Ctrl-C signals the whole foreground group, so the child may
//     receive SIGINT both directly and from here. That is harmless for a test
//     runner (a repeat SIGINT/SIGTERM is not an escalation); each signal name is
//     forwarded at most once so a signal storm is not amplified.
//   - A child that ignores the signal is SIGKILLed after a grace period, so the
//     wrapper can never wait forever on a child that will not die.
//   - Windows: signals are not deliverable the POSIX way (`kill` there is an
//     unconditional TerminateProcess, and with `shell: true` it would hit only
//     the cmd.exe shim, not the real command). No handlers are installed, so
//     win32 behaviour is unchanged.
//   - SIGKILL to the wrapper is uncatchable: no cleanup can be promised for it.
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP']
const KILL_GRACE_DEFAULT_MS = 10000
// Upper bound: Node clamps timers above 2^31-1 ms to 1 ms, which would turn a
// huge override into an instant SIGKILL. 10 minutes is far past any sane grace.
const KILL_GRACE_MAX_MS = 600000
// Margin between the SIGKILL escalation and the unconditional finish.
const FINISH_MARGIN_MS = 3000
// How long the interrupted finish waits for its stderr note before re-raising anyway.
// Defensive, for a stderr descriptor left in blocking mode (a TTY under flow
// control, or a blocking pipe). On the hosts tested (macOS, a Linux container)
// the shared descriptor was non-blocking, so the old synchronous write got a
// caught EAGAIN rather than blocking. No test reproduces the block.
const STDERR_NOTE_BOUND_MS = 250
// After the child exits, how long stdout may keep draining before we finish.
const STDOUT_DRAIN_MS = 500
let KILL_GRACE_MS = KILL_GRACE_DEFAULT_MS
if (process.env.CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS !== undefined) {
  const parsed = Number(process.env.CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS)
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= KILL_GRACE_MAX_MS) {
    KILL_GRACE_MS = parsed
  } else {
    console.error(
      `[assert-test-count] ignoring invalid CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS='${process.env.CHROXY_ASSERT_TEST_COUNT_KILL_GRACE_MS}' ` +
      `(must be an integer from 1 to ${KILL_GRACE_MAX_MS}); using default ${KILL_GRACE_DEFAULT_MS}.`,
    )
  }
}
let forwardedSignal = null
let deadlineArmed = false
const alreadyForwarded = new Set()
const forwarders = new Map()

const removeForwarders = () => {
  for (const [sig, fn] of forwarders) process.removeListener(sig, fn)
  forwarders.clear()
}

// The interrupted finish must NEVER depend on stdout EOF or on a stream
// callback: a grandchild that inherited our stdout pipe keeps it open after
// the direct child is dead, and a blocked stderr never calls back. So it is
// driven by the child's `exit`, by `close`, and by a REF'd deadline timer armed
// when the signal arrives; whichever comes first wins, once.
let finished = false
const finishInterrupted = () => {
  if (finished) return
  finished = true
  removeForwarders()
  try { child.stdout.destroy() } catch {}
  // The diagnostic is best-effort and must never gate the re-raise: a SYNC write
  // blocks the main thread when our stderr is a full pipe nobody reads, and the
  // wrapper would then hang after a signal where the bare child exits at once.
  // `fs.write` runs on the libuv threadpool, so the main thread stays free. The
  // re-raise happens in its callback OR after a short REF'd bound, whichever
  // comes first, once. The bound is what makes a callback that never fires
  // harmless; the callback only spares a prompt write the extra wait.
  let reraised = false
  const reraise = () => {
    if (reraised) return
    reraised = true
    setTimeout(() => process.exit(128 + (osConstants.signals[forwardedSignal] ?? 1)), 1000)
    process.kill(process.pid, forwardedSignal)
  }
  setTimeout(reraise, STDERR_NOTE_BOUND_MS)
  try {
    fs.write(2, `\n[assert-test-count] interrupted by ${forwardedSignal}; child terminated.\n`, reraise)
  } catch { reraise() }
}

if (process.platform !== 'win32') {
  for (const sig of FORWARDED_SIGNALS) {
    const fn = () => {
      // INVARIANT: once ANY handled signal arrives, the wrapper terminates in
      // bounded time whatever the state of the child or its stdio. So the
      // bookkeeping and the deadline come FIRST, before every early return; a
      // return placed above them would swallow the signal (a child that already
      // exited while a grandchild holds our stdout pipe open leaves `close`,
      // the only other finisher, waiting on EOF forever).
      if (forwardedSignal === null) forwardedSignal = sig
      if (!deadlineArmed) {
        deadlineArmed = true
        // Deliberately REF'd: it must keep the loop alive and fire even if the
        // child's pipes never close. It is a backstop for a child that never
        // emits `exit` (e.g. an unkillable one); no test can reach it, because
        // the SIGKILL escalation always produces an `exit` first.
        setTimeout(finishInterrupted, KILL_GRACE_MS + FINISH_MARGIN_MS)
      }
      if (alreadyForwarded.has(sig)) return // everything below ran for this name
      alreadyForwarded.add(sig)
      if (child.exitCode !== null || child.signalCode !== null) {
        // Child already gone (its `exit` ran before we knew about the signal):
        // nothing to forward, just let stdout drain briefly and finish.
        setTimeout(finishInterrupted, STDOUT_DRAIN_MS)
        return
      }
      child.kill(sig)
      const killer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, KILL_GRACE_MS)
      killer.unref()
    }
    forwarders.set(sig, fn)
    process.on(sig, fn)
  }
}

child.on('exit', () => {
  if (forwardedSignal !== null) setTimeout(finishInterrupted, STDOUT_DRAIN_MS)
})

child.on('error', (err) => {
  console.error(`[assert-test-count] failed to spawn '${cmd}': ${err.message}`)
  process.exit(2)
})

child.on('close', (code, signal) => {
  const fail = () => process.exit(1)

  // A forwarded termination signal outranks every verdict below: the run was
  // interrupted, so neither the summary nor the floor describes a finished run.
  // Re-raise on ourselves (handlers removed, so the default action applies) so
  // the exit status is the conventional "killed by <signal>"; the explicit exit
  // is only a fallback if the signal is somehow ignored.
  if (forwardedSignal !== null) return finishInterrupted()

  // Parse the aggregate TAP summary. The Node test runner prints one summary
  // block at the very end; we take the LAST occurrence of each line so a
  // subtest's own `# fail 0` cannot shadow the aggregate.
  const lastNumber = (label) => {
    const re = new RegExp(`^# ${label} (\\d+)`, 'gm')
    let m
    let val = null
    while ((m = re.exec(captured)) !== null) val = Number(m[1])
    return val
  }

  const total = lastNumber('tests')
  const failed = lastNumber('fail')
  const cancelled = lastNumber('cancelled')
  const passed = minPassed === null ? null : lastNumber('pass')

  if (signal) {
    console.error(`\n[assert-test-count] FAIL: test process was killed by signal ${signal}.`)
    return fail()
  }

  if (total === null || failed === null) {
    console.error(
      '\n[assert-test-count] FAIL: no TAP summary (`# tests` / `# fail`) found in output. ' +
      'The runner likely died before reporting — treat as a truncated/aborted run.',
    )
    return fail()
  }

  if (failed > 0) {
    let failing = []
    let block = ''
    try { failing = findFailingTests(captured); block = failingTestsBlock(failing) } catch {}
    console.error(`\n[assert-test-count] FAIL: ${failed} test(s) failed (see TAP output above).${block}`)
    try { reportFailingTests(failing) } catch {}
    return fail()
  }

  // CANCELLED tests are the failure mode that looks most like a healthy run,
  // and both floors above are blind to it (#7648). When a `before()` hook
  // throws, `node --test` marks the tests it guarded `cancelled`, COUNTS them in
  // `# tests` as though they ran, and leaves `# fail 0`. Measured on node
  // v26.8.1: a throwing `before()` over three tests gives
  // `# tests 4 / # pass 1 / # fail 0 / # cancelled 3`.
  //
  // So `failed > 0` does not fire, and the count floor cannot fire either —
  // that is the sharp part. Cancelled tests are INCLUDED in `# tests`, so a
  // hook failure that cancels a whole describe leaves the total unchanged. The
  // floor exists to catch "part of the suite did not report" (#5480), and this
  // is a way for part of the suite not to report while the count says otherwise.
  //
  // The build did still go red, because the child's exit code is propagated at
  // the end. But this wrapper printed `OK: N tests ran` on the way there, and a
  // wrapper whose stated purpose is that "ran and passed" and "never ran" are
  // different outcomes must not call the third one OK.
  if (cancelled !== null && cancelled > 0) {
    console.error(
      `\n[assert-test-count] FAIL: ${cancelled} test(s) were CANCELLED, not run.\n` +
      '  A `before()`/`beforeEach()` hook threw, so the tests it guarded never executed.\n' +
      '  They are still counted in `# tests` and leave `# fail 0`, which is why neither\n' +
      '  the failure check nor the count floor above can see this. Fix the hook — the\n' +
      '  tests underneath it have reported nothing about the code they cover.',
    )
    return fail()
  }

  // A SUITE that threw while its body was being DEFINED (#7739). The runner
  // prints `not ok N - <suite>` for it, but registers none of the tests inside,
  // so `# tests` never counts them, `# fail` stays 0 and the exit code is 0 —
  // every other signal on this page is green. This inverts the repo's usual
  // advice ("trust the exit code, not the output"): here the `not ok` line is
  // the only truth. Reaching this point means `# fail 0` and `# cancelled 0`, so
  // ANY real result line reporting `not ok` without a TODO/SKIP directive is
  // exactly that case (a genuinely failing test would have made `# fail` > 0).
  const { found: suiteFailures, unterminatedAt } = findUnreportedNotOk(captured)
  if (unterminatedAt !== null) {
    console.error(
      `\n[assert-test-count] FAIL: unterminated TAP YAML diagnostic block starting at line ${unterminatedAt}; ` +
      'cannot verify the lines after it.\n' +
      '  A `---` block with no closing `...` hides every later result line from the\n' +
      '  definition-time `not ok` check (#7739), so the run cannot be called clean.',
    )
    return fail()
  }
  if (suiteFailures.length > 0) {
    const shown = suiteFailures.slice(0, MAX_SUITE_FAILURES_SHOWN)
    const more = suiteFailures.length - shown.length
    console.error(
      `\n[assert-test-count] FAIL: ${suiteFailures.length} \`not ok\` result line(s) while the summary says \`# fail 0\`.\n` +
      shown.map((l) => `    ${l.trim()}`).join('\n') + (more > 0 ? `\n    ... and ${more} more` : '') + '\n' +
      '  This is a definition-time suite failure: a `describe` body threw while it was being\n' +
      '  evaluated (a hook that was never imported, an undefined helper, a bad destructure).\n' +
      '  The runner reports it as `not ok` but exits 0 and never registers the tests inside,\n' +
      '  so they ran nothing and are counted nowhere. Fix the throw named above.',
    )
    return fail()
  }

  if (total < EXPECTED_MIN_TESTS) {
    console.error(
      `\n[assert-test-count] FAIL: only ${total} tests ran, below the floor of ${EXPECTED_MIN_TESTS}.\n` +
      '  Part of the suite did not report (#5480). Something stopped whole files from\n' +
      '  running or reporting: a glob that no longer matches, a file that threw while\n' +
      '  loading, a deleted directory. Look for a file the TAP output never mentions —\n' +
      '  the count is the only symptom, because the run still exited 0. If you\n' +
      '  intentionally removed tests below the floor, lower it: the --min N in your\n' +
      '  package.json test script, or (server) EXPECTED_MIN_TESTS in this script.',
    )
    return fail()
  }

  if (minPassed !== null && (passed === null || passed < minPassed)) {
    console.error(
      `\n[assert-test-count] FAIL: only ${passed ?? 'unknown'} tests passed, below the floor of ${minPassed}. ` +
      'Skipped cases are not executed cases; a missing `# pass` summary is also a failure.',
    )
    return fail()
  }

  // Green. Nudge to raise the floor if it has drifted well below the live count.
  if (total - EXPECTED_MIN_TESTS > HEADROOM_NUDGE) {
    console.error(
      `\n[assert-test-count] OK: ${total} tests ran (floor ${EXPECTED_MIN_TESTS}). ` +
      `Consider raising the floor (--min in the caller's package.json, or the server's ` +
      `EXPECTED_MIN_TESTS here) — the suite is now ${total - EXPECTED_MIN_TESTS} above it.`,
    )
  } else {
    console.error(`\n[assert-test-count] OK: ${total} tests ran (floor ${EXPECTED_MIN_TESTS}).`)
  }

  // Preserve the underlying exit code for any non-test failure (e.g. c8 error)
  // that still printed a clean summary.
  process.exit(code ?? 0)
})
