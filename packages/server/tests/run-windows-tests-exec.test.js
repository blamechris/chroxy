/**
 * END-TO-END tests for scripts/run-windows-tests.mjs (#7270).
 *
 * Its sibling `run-windows-tests-plan.test.js` covers the DERIVATION via
 * `--print-plan`, which exits before a single test is spawned. This file covers
 * everything after that: the spawn, the TAP parsing, the file-identity check,
 * the cancellation check and the exit policy.
 *
 * That block had no test at all, and it is the block that decides whether a
 * green Windows job MEANS anything. It broke twice in review for want of one:
 * a bare absolute path used as an ESM specifier (Windows-only), and a
 * temporal-dead-zone read of `executedOriginal` that reached CI because every
 * local run had been `--print-plan`, which returns before the loop.
 *
 * The seam is `--tests-root`: the runner roots its spawn at that directory's
 * parent, so a fixture tree exercises the same code the Windows job runs. These
 * tests are platform-independent and therefore run in `Server Tests`, which is
 * a REQUIRED check — the guards move inside the merge gate.
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, openSync, closeSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { killProcessTree } from '../src/platform.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RUNNER = resolve(__dirname, '..', 'scripts', 'run-windows-tests.mjs')
const LIB = resolve(__dirname, '..', 'scripts', 'lib', 'windows-test-set.mjs')

const tmpRoots = []
after(() => {
  for (const d of tmpRoots) {
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

const PASSING = "import { test } from 'node:test'\ntest('ok', () => {})\n"
const FAILING = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('nope', () => { assert.equal(1, 2) })\n"

/** A fixture package: <root>/tests/*.test.js + a manifest module. */
function fixture({ files, exempt = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-win-exec-'))
  tmpRoots.push(root)
  for (const [name, body] of Object.entries(files)) {
    const abs = join(root, 'tests', name)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, body)
  }
  const manifestPath = join(root, 'manifest.mjs')
  writeFileSync(manifestPath, [
    `export { EXEMPT_REASONS } from ${JSON.stringify(pathToFileURL(LIB).href)}`,
    `export const WINDOWS_EXEMPT = ${JSON.stringify(exempt, null, 2)}`,
    'export const MUST_RUN_ON_WINDOWS = []',
    'export const MIN_MUST_RUN_ON_WINDOWS = 0',
  ].join('\n') + '\n')
  return { root, testsRoot: join(root, 'tests'), manifestPath }
}

// node marks its test children with NODE_TEST_CONTEXT, and a nested `--test`
// sees it and prints "run() is being called recursively … skipping running
// files" — producing no TAP summary at all. The runner is right to treat that
// as a truncated run; it just must not be how we invoke it from a test. In CI
// the runner is not a descendant of the test runner, so this is a test-harness
// concern only.
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST_')) delete env[k]
  return env
})()

function runRunner(f, extra = []) {
  return spawnSync(process.execPath, [
    RUNNER, '--tests-root', f.testsRoot, '--manifest', f.manifestPath, '--min-files', '1', ...extra,
  ], { encoding: 'utf8', env: CLEAN_ENV })
}

describe('run-windows-tests: the execution path (#7270)', () => {
  test('a passing fixture exits 0 and reports the derived set', () => {
    const f = fixture({ files: { 'a.test.js': PASSING, 'b.test.js': PASSING } })
    const r = runRunner(f)
    assert.equal(r.status, 0, `expected clean exit, got ${r.status}\n${r.stderr}`)
    assert.match(r.stdout + r.stderr, /2 file\(s\) in the derived Windows set/)
  })

  test('a failing test makes the runner exit 1 and names the suite', () => {
    const f = fixture({ files: { 'a.test.js': PASSING, 'b.test.js': FAILING } })
    const r = runRunner(f)
    assert.equal(r.status, 1)
    // "cannot tell you which" must not read the same as "there were none".
    assert.match(r.stderr, /Top-level suites that did not pass/)

    // POSITIVE CONTROL: the same tree with the failure replaced -> clean.
    const good = fixture({ files: { 'a.test.js': PASSING, 'b.test.js': PASSING } })
    assert.equal(runRunner(good).status, 0, 'control failed')
  })

  test('a file that fails to LOAD is a failure, not a silent skip', () => {
    const f = fixture({ files: { 'a.test.js': PASSING, 'b.test.js': "import 'node:does-not-exist'\n" } })
    assert.equal(runRunner(f).status, 1)
  })

  test('the runner refuses a set below its collapse floor', () => {
    const f = fixture({ files: { 'a.test.js': PASSING } })
    // Its own default floor is 500; the fixture has 1.
    const r = spawnSync(process.execPath, [RUNNER, '--tests-root', f.testsRoot, '--manifest', f.manifestPath], { encoding: 'utf8', env: CLEAN_ENV })
    assert.equal(r.status, 2)
    // POSITIVE CONTROL: same tree, floor it clears.
    assert.equal(runRunner(f).status, 0, 'control failed')
  })

  test('multi-batch execution runs every file exactly once', () => {
    const files = {}
    for (let i = 0; i < 8; i++) files[`f${i}.test.js`] = PASSING
    const f = fixture({ files })
    // A tiny argv budget forces several batches through the real spawn path.
    const r = runRunner(f, ['--max-argv-bytes', '260'])
    assert.equal(r.status, 0, `expected clean exit, got ${r.status}\n${r.stderr}`)
    assert.match(r.stdout + r.stderr, /8 file\(s\) in the derived Windows set/)
    assert.doesNotMatch(r.stderr, /does not match the derived set/)
  })

  test('every spawned batch has a generous finite test timeout', () => {
    const body = `import { test } from 'node:test'
import assert from 'node:assert/strict'
test('batch timeout', () => {
  assert.ok(process.execArgv.includes('--test-timeout=300000'), 'missing five-minute test timeout')
})
`
    const files = {}
    for (let i = 0; i < 8; i++) files[`timeout-batch-member-${i}.test.js`] = body
    const f = fixture({ files })
    const r = runRunner(f, ['--max-argv-bytes', '220'])
    assert.equal(r.status, 0, `expected timeout on every batch\n${r.stdout}\n${r.stderr}`)
    assert.match(r.stdout, /8 tests, 0 failed, 0 cancelled/)
    const batches = r.stdout.match(/(\d+) batch\(es\)/)
    assert.ok(batches && Number(batches[1]) > 1, 'timeout must be checked across multiple batches')
  })

  test('stdout activity resets the idle watchdog for a healthy long batch', () => {
    const f = fixture({ files: { 'active.test.js': `import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
test('active', async () => {
  for (let i = 0; i < 8; i++) {
    console.log('still active')
    await setTimeout(750)
  }
})
` } })
    // The idle ceiling (3s) is well below the batch's 6s of heartbeats, and
    // generous enough for Node's startup on a busy Windows runner.
    const r = runRunner(f, ['--batch-idle-ms', '3000'])
    assert.equal(r.status, 0, `active batch must survive beyond its idle ceiling\n${r.stdout}\n${r.stderr}`)
  })

  test('the idle watchdog ends a batch with a hung test and an open handle', { timeout: 60_000 }, async (t) => {
    const f = fixture({ files: { 'hung.test.js': `import { test } from 'node:test'
test('hung with open handle', async () => {
  setInterval(() => {}, 1000)
  console.log('hung fixture started')
  await new Promise(() => {})
})
` } })
    const child = spawn(process.execPath, [
      RUNNER, '--tests-root', f.testsRoot, '--manifest', f.manifestPath,
      '--min-files', '1', '--batch-idle-ms', '3000',
    ], { env: CLEAN_ENV, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    let deadline
    t.after(async () => {
      clearTimeout(deadline)
      // Own a process group so even a broken runner is cleaned up without ps.
      if (child.exitCode === null && !child.signalCode) {
        if (process.platform === 'win32') {
          killProcessTree(child, { force: true })
        } else {
          try { process.kill(-child.pid, 'SIGKILL') } catch {}
        }
      }
      await closed
    })
    const started = Date.now()
    const result = await Promise.race([
      closed,
      new Promise((_, reject) => {
        // Startup, the 3s idle ceiling, taskkill's own 5s budget and, if the
        // kill misses, the 30s close grace, with room for a busy Windows runner.
        deadline = setTimeout(() => reject(new Error('runner did not exit within 45 seconds')), 45_000)
      }),
    ])
    assert.equal(result.code, 1, output)
    assert.equal(result.signal, null, output)
    assert.ok(Date.now() - started < 45_000, 'watchdog did not bound the run')
    assert.match(output, /FAIL: batch 1\/1 idle watchdog: no stdout for \d+ms/)
    assert.match(output, /last TAP line: .*hung fixture started/)
  })

  test('a batch that never closes after the watchdog kill still ends the run', { timeout: 60_000 }, async (t) => {
    // --simulate-failed-kill skips the tree kill, so the batch keeps its stdout
    // open and 'close' never fires: only the post-kill escape can end the run.
    // Cleanup releases the orphaned fixture by creating a sentinel file (the
    // test sandbox refuses signals to processes this test did not spawn, #9288).
    // Its 120s self-exit is only a backstop, far past the 20s deadline, so a
    // normal close can never stand in for the escape.
    // The sentinel lives in the fixture root, so the suite's root cleanup
    // releases the fixture too.
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'chroxy-win-exec-release-'))
    tmpRoots.push(fixtureRoot)
    const releasePath = join(fixtureRoot, 'release')
    const f = fixture({ files: { 'stuck.test.js': `import { test } from 'node:test'
import { existsSync } from 'node:fs'
test('stuck with open handle', async () => {
  setTimeout(() => process.exit(0), 120_000)
  const released = () => existsSync(${JSON.stringify(releasePath)}) || !existsSync(${JSON.stringify(fixtureRoot)})
  setInterval(() => { if (released()) process.exit(0) }, 200)
  console.log('stuck fixture started')
  await new Promise(() => {})
})
` } })
    const stderrPath = join(dirname(f.manifestPath), 'runner-stderr.log')
    const stderrFd = openSync(stderrPath, 'w')
    const child = spawn(process.execPath, [
      RUNNER, '--tests-root', f.testsRoot, '--manifest', f.manifestPath, '--min-files', '1',
      '--batch-idle-ms', '3000', '--kill-grace-ms', '1000', '--simulate-failed-kill',
    ], { env: CLEAN_ENV, stdio: ['ignore', 'pipe', stderrFd] })
    closeSync(stderrFd)
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    const output = () => stdout + readFileSync(stderrPath, 'utf8')
    // The orphaned batch inherits the runner's stderr. Sending it to a file,
    // not a pipe, keeps the orphan from holding this test file's event loop
    // open; 'exit', not 'close', for the same reason.
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    let deadline
    t.after(() => {
      clearTimeout(deadline)
      if (child.exitCode === null && !child.signalCode) killProcessTree(child, { force: true })
      writeFileSync(releasePath, '')
    })
    const result = await Promise.race([
      exited,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('runner did not exit within 20 seconds')), 20_000)
      }),
    ])
    assert.equal(result.code, 1, output())
    assert.match(output(), /idle watchdog: no stdout/)
    assert.match(output(), /did not close 1000ms after the watchdog kill/)
  })

  test('a failure inside a LATER batch is not lost', () => {
    // The accumulators run across batches; a batch that fails after a green one
    // must still turn the whole run red.
    const files = { 'a.test.js': PASSING, 'b.test.js': PASSING, 'c.test.js': FAILING }
    const f = fixture({ files })
    assert.equal(runRunner(f, ['--max-argv-bytes', '220']).status, 1)
  })
})
