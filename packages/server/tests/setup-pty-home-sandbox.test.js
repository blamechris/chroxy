/**
 * node-pty HOME sandbox for the server test suite (#7949).
 *
 * `setup-spawn-home-sandbox.test.js` proves a `child_process` child cannot
 * inherit the developer's real home. node-pty's `spawn` is a separate native
 * path, so this proves the same for a REAL pty child, loaded exactly the way
 * `claude-tui-session.js` / `user-shell-session.js` load it
 * (`await import('node-pty')`), plus the other import shapes.
 *
 * Not run on Windows: `WINDOWS_EXEMPT` (node-pty / ConPTY). The install-time
 * hook itself stays active there for every other test.
 *
 * Skipped, with the exact load error as the reason, only where node-pty's native
 * addon cannot load (e.g. Docker `npm ci --ignore-scripts`); see the probe below.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PTY_HOME_SANDBOX, SPAWN_HOME_REAL, SPAWN_HOME_ISOLATED } from './_setup.mjs'
import { PTY_HOME_MARKER, PTY_LAUNCHERS, NODE_PTY_ENTRY } from '../../../scripts/lib/test-pty-home-sandbox.mjs'
import { useAmbientHome } from './helpers/ambient-home.js'

// #9922: _setup.mjs now makes the isolated dir this process's home too. Put the
// ambient HOME/USERPROFILE back so the inherit-process.env cases below still
// prove the node-pty redirect rather than an already-isolated env.
useAmbientHome()

const require = createRequire(import.meta.url)

// Hard bounds (the file once hung a required Windows job to its 20 min kill).
// PTY_CHILD_MS bounds one child; TEST_MS bounds a whole test and must exceed it.
const PTY_CHILD_MS = 10000
const TEST_MS = 20000

// Run `node -e script` under `pty`, resolve with its output once it exits. A
// child that never exits REJECTS after PTY_CHILD_MS, and is always killed
// through the pty's own kill() in `finally`.
class PtyChildTimeout extends Error {}

async function ptyOutput(pty, script, spawnOpts) {
  let term = null
  let timer = null
  const started = Date.now()
  try {
    return await new Promise((resolve, reject) => {
      let out = ''
      term = pty.spawn(process.execPath, ['-e', script], { cols: 200, rows: 24, ...spawnOpts })
      timer = setTimeout(
        () => reject(new PtyChildTimeout(
          `pty child pid ${term.pid} did not exit within ${PTY_CHILD_MS}ms (elapsed ${Date.now() - started}ms) ` +
          `while awaiting its onExit after \`node -e\`; output so far: ${JSON.stringify(out.slice(0, 200))}`,
        )),
        PTY_CHILD_MS,
      )
      term.onData((d) => { out += d })
      term.onExit(() => resolve(out))
    })
  } finally {
    clearTimeout(timer)
    if (term) { try { term.kill() } catch { /* already exited */ } }
  }
}

// Skip ONLY when node-pty's native addon genuinely cannot load, decided by an
// OUT-OF-PROCESS probe: a child `node -e "require('node-pty')"` (that require
// loads `pty.node` via utils.loadNativeModule and spawns nothing). Out of
// process on purpose: loading node-pty in THIS process would make every
// import-shape test below a second load, so none would prove the hook fires on
// an ESM-first load; the parent's first load of node-pty is left to the tests.
//
// The child prints {code, message} for any load error and exits 3. Only a
// native-load error counts, matched against the FIRST LINE of the message
// (later lines carry "Require stack:" paths that mention node-pty):
//   - code ERR_DLOPEN_FAILED
//   - node-pty's own plain Error (NO .code): "Failed to load native module: pty.node, checked: <dirs>: <cause>"
//   - MODULE_NOT_FOUND whose first line is exactly "Cannot find module '<path naming node-pty|pty.node>'"
// Anything else (an unrelated error, a probe timeout, a failed probe spawn)
// throws and crashes the file RED. Every error from a spawn made through the
// sandbox fails its test; there is no catch-and-skip around one.
const PROBE_SCRIPT =
  "try{require('node-pty')}catch(e){console.log(JSON.stringify({code:e&&e.code,message:String(e&&e.message)}));process.exit(3)}"
const probe = spawnSync(process.execPath, ['-e', PROBE_SCRIPT], {
  cwd: dirname(fileURLToPath(import.meta.url)),
  encoding: 'utf8',
  timeout: 30000,
})
let nativeSkip = false
let ptyNs = null
let ptyDefault = null
let ptyNamedSpawn = null
if (probe.error || probe.status === null) {
  throw new Error(`node-pty load probe did not complete: ${probe.error ? probe.error.message : `signal ${probe.signal}`}`)
}
if (probe.status !== 0) {
  let info
  try {
    info = JSON.parse(probe.stdout.trim().split('\n').pop())
  } catch {
    throw new Error(`node-pty load probe failed unclassifiably (exit ${probe.status}): ${probe.stderr.slice(0, 300)}`)
  }
  const firstLine = String(info.message).split('\n')[0]
  const nativeLoadFailure =
    info.code === 'ERR_DLOPEN_FAILED' ||
    (info.code === undefined && /^Failed to load native module: pty\.node, checked: .+: .+$/.test(firstLine)) ||
    (info.code === 'MODULE_NOT_FOUND' && /^Cannot find module '[^']*(node-pty|pty\.node)[^']*'$/.test(firstLine))
  if (!nativeLoadFailure) {
    throw new Error(`node-pty failed to load for a reason that is not "native addon unavailable": ${JSON.stringify(info).slice(0, 300)}`)
  }
  nativeSkip = `node-pty native addon cannot load (${info.code ?? 'no code'}): ${firstLine}`
}
if (!nativeSkip) {
  ptyNs = await import('node-pty')
  ptyDefault = ptyNs.default
  ptyNamedSpawn = ptyNs.spawn
}
const opts = nativeSkip ? { skip: nativeSkip, timeout: TEST_MS } : { timeout: TEST_MS }

const REPORT = "console.log('HOME=' + process.env.HOME + '|UP=' + process.env.USERPROFILE + '|HD=' + require('os').homedir())"

async function runPty(pty, spawnOpts) {
  const out = await ptyOutput(pty, REPORT, spawnOpts)
  const m = /HOME=(.*?)\|UP=(.*?)\|HD=(.*)/.exec(out)
  if (!m) throw new Error(`no report in pty output: ${JSON.stringify(out.slice(0, 200))}`)
  return { home: m[1].trim(), userProfile: m[2].trim(), homedir: m[3].trim() }
}

describe('node-pty sandbox: a real pty child does not see the real home (#7949)', () => {
  it('is armed (the _load hook patched node-pty when it was first loaded)', opts, () => {
    for (const name of PTY_LAUNCHERS) {
      assert.ok(ptyNs[name][PTY_HOME_MARKER], `node-pty ${name} was not patched`)
    }
    assert.ok(PTY_HOME_SANDBOX.patched().includes('spawn'))
  })

  it('dynamic import() shape (what src/ uses): explicit real-home env is redirected', opts, async () => {
    const r = await runPty(ptyNs, { env: { ...process.env, HOME: SPAWN_HOME_REAL, USERPROFILE: SPAWN_HOME_REAL } })
    assert.notEqual(r.homedir, SPAWN_HOME_REAL, 'pty child saw the developer\'s REAL home')
    assert.equal(r.home, SPAWN_HOME_ISOLATED)
    assert.equal(r.userProfile, SPAWN_HOME_ISOLATED)
  })

  it('no env option at all (inherits process.env) is redirected', opts, async () => {
    const r = await runPty(ptyNs, {})
    assert.equal(r.home, SPAWN_HOME_ISOLATED)
    assert.equal(r.userProfile, SPAWN_HOME_ISOLATED)
    assert.notEqual(r.homedir, SPAWN_HOME_REAL)
  })

  it('import() default export shape is redirected', opts, async () => {
    const r = await runPty(ptyDefault, { env: { ...process.env } })
    assert.equal(r.home, SPAWN_HOME_ISOLATED)
  })

  it('import() named export shape is redirected', opts, async () => {
    const r = await runPty({ spawn: ptyNamedSpawn }, { env: { ...process.env } })
    assert.equal(r.home, SPAWN_HOME_ISOLATED)
  })

  it('node-pty\'s real entry still matches the pattern the hook relies on', { timeout: TEST_MS }, () => {
    let entry
    try {
      entry = require.resolve('node-pty')
    } catch (err) {
      assert.fail(`node-pty is a server dependency but does not resolve: ${err.message}`)
    }
    assert.ok(NODE_PTY_ENTRY.test(entry), `node-pty entry ${entry} does not match NODE_PTY_ENTRY; the sandbox would patch nothing`)
  })

  it('createRequire shape is redirected', opts, async () => {
    const r = await runPty(require('node-pty'), { env: { ...process.env } })
    assert.equal(r.home, SPAWN_HOME_ISOLATED)
  })

  it('an env the caller already isolated is respected, not clobbered', opts, async () => {
    const mine = SPAWN_HOME_ISOLATED + '-mine'
    const r = await runPty(ptyNs, { env: { ...process.env, HOME: mine, USERPROFILE: mine } })
    assert.equal(r.home, mine)
  })

  it('sanity: the real home is not the isolated one', () => {
    assert.equal(SPAWN_HOME_REAL, homedir())
    assert.notEqual(SPAWN_HOME_ISOLATED, SPAWN_HOME_REAL)
  })
})
