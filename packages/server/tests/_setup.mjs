/**
 * Server test setup — enforces isolation from the developer's real user state
 * (`~/.chroxy/`, `~/.claude/`). Loaded once per test process via Node's
 * `--import` flag (wired in `package.json` test scripts).
 *
 * See issue #4633 and `feedback_test_state_contamination.md`. The 2026-05-30
 * incident clobbered the user's live `~/.chroxy/session-state.json` with
 * test fixture data because individual tests forgot to pass a temp
 * `stateFilePath`. This file installs a sandbox guard that throws the
 * moment any test attempts to write to the real `~/.chroxy/` or `~/.claude/`
 * trees, so the next forgetter fails LOUDLY at the offending call site
 * instead of silently corrupting the developer's live state 76 days later.
 *
 * The guard monkey-patches every `fs` function that takes a PATH and mutates
 * the filesystem: any call whose resolved path falls under the real
 * `~/.chroxy/` or `~/.claude/` throws `CHROXY_TEST_SANDBOX` with a stack trace
 * pointing at the caller. It is a CATEGORY now, not a list (#7267) — 61 methods
 * across the sync, callback and `promises` surfaces, all expanded from the one
 * table in `scripts/lib/test-fs-sandbox.mjs`, which
 * `packages/claude-hooks/tests/_setup.mjs` installs from too.
 *
 * It was a hand-written list until #7267, and the list was the bug. Measured
 * under this harness before that change, these reached the real tree
 * unimpeded: `unlinkSync` (34 call sites under `src/`, more than `openSync`),
 * `rmSync`, `rmdirSync`, `cpSync`, `copyFileSync`, `symlinkSync`, `linkSync`,
 * `chmodSync`, the whole `promises` half of the same, and — worst — the entire
 * CALLBACK surface including plain `fs.writeFile(path, data, cb)`. `cpSync`
 * does not merely bypass the guard: it creates the destination's parent
 * directories, so a probe aimed at a NON-EXISTENT path under `~/.chroxy` left a
 * real directory in the developer's live config dir. `truncateSync` read as
 * covered, but only incidentally — it opens with `r+` and tripped `openSync`.
 *
 * "Category" is enforced, not asserted: `FS_EXEMPTIONS` in the shared module
 * classifies every remaining `fs` function with a reason, and
 * `tests/setup-sandbox-coverage.test.js` fails if their union stops covering
 * the live `fs` surface. A Node upgrade that adds a path-taking
 * mutator turns the suite red instead of quietly widening the hole.
 *
 * Read-side fs calls are untouched by this guard. Reads are kept away from the
 * developer's real config by the isolated home below instead (#9922).
 *
 * #9922: `process.env.HOME` and `USERPROFILE` ARE overridden for
 * every test process, further down, to a fresh per-process temp dir. This file
 * used to refuse that, on the grounds that tests pass `homedir()` /
 * `process.cwd()` to home-containment helpers; those tests read the live
 * `os.homedir()` at call time, so they see the same isolated home as the code
 * under test, and the `process.cwd()` cases already hold in CI containers whose
 * checkout is outside HOME (#6075). Without the override, every BYOK session a
 * test built read the developer's real `~/.claude.json` and raised an MCP
 * trust prompt for each user-scope server registered there, each waiting out
 * the 5-minute trust timeout and stalling the suite.
 *
 * NOTE (#7052): this block used to add "a bare `new SessionManager()` is still
 * caught — its first `writeFileSync` for the default
 * `~/.chroxy/session-state.json` trips the guard". That is no longer true, and
 * saying so would be a false-safety claim. `defaultStateFile()` is now
 * `configPath('session-state.json')`, which follows the CHROXY_CONFIG_DIR
 * redirect installed below, so the write lands in this process's tmp dir and
 * the guard never fires. The same applies to binary-trust.json, checkpoints and
 * the permission rules. The OUTCOME is still safe — those writes go to a temp
 * directory, not the developer's home — but this guard no longer NAMES the
 * offending test. `scripts/lint-tests-state-file-path.sh` is now the check that
 * catches a missing `stateFilePath`, and it reports the call site.
 *
 * Tests that need to mutate `process.env.HOME` for their own purposes
 * (e.g. `claude-tui-session.test.js`, `byok-credentials.test.js`) are fine
 * — the guard locks onto the *real* home recorded at process startup, not
 * whatever HOME currently is.
 *
 * Opt-out for the rare test that legitimately needs to write to the real
 * home (none expected): set `process.env.CHROXY_TEST_ALLOW_REAL_HOME_WRITES = '1'`
 * scoped to the test, then restore.
 *
 * ── Reach: this guard is IN-PROCESS only (#7269) ──────────────────────────
 *
 * Everything above patches THIS process's `node:fs`. A SPAWNED child process
 * (a real provider binary, or a test stand-in like `process.execPath` resolved
 * in place of `claude`) is outside that monkey-patch and, without the sandbox
 * below, inherits the developer's REAL `HOME` — free to write into their
 * actual `~/.claude`/`~/.gemini`/`~/.codex` the instant it starts. See
 * `scripts/lib/test-spawn-home-sandbox.mjs`, installed further down, which
 * closes that gap at the `child_process` launcher boundary. Since #9922 a
 * child that INHERITS `process.env` gets the isolated HOME (and
 * CHROXY_TEST_REAL_HOME) anyway. A call with an explicit env still goes
 * through the launcher sandbox: it redirects a real or empty HOME, points
 * USERPROFILE at a caller-chosen HOME, and adds CHROXY_TEST_REAL_HOME when it
 * does either. An explicit env whose HOME and USERPROFILE are both the
 * caller's own non-real choice is passed through as is; a child given one
 * that loads this file still guards the account (passwd) home.
 *
 * ── Bare `node --test` bypasses all of this ─────────────────────────────────
 *
 * Every layer here, the isolated home included, exists only when this file is
 * loaded with `--import` (the package scripts, `run-windows-tests.mjs`, and the
 * targeted-run command in AGENTS.md all do). A bare `node --test <file>` gets
 * none of them. `tests/setup-isolated-home.test.js` fails when its own process
 * did not start with this file loaded.
 */

import { createRequire, syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { isMainThread } from 'node:worker_threads'

import { installFsWriteSandbox, tmpDaemonBaseRoots } from '../../../scripts/lib/test-fs-sandbox.mjs'
import {
  accountHomePath,
  installSpawnHomeSandbox,
  PROVIDER_CONFIG_DIR_VARS,
  resolveTestHomes,
} from '../../../scripts/lib/test-spawn-home-sandbox.mjs'
import { installPtyHomeSandbox } from '../../../scripts/lib/test-pty-home-sandbox.mjs'
import { installRealBinaryTripwire } from '../../../scripts/lib/test-real-binary-tripwire.mjs'
import { installForeignSignalGuard } from '../../../scripts/lib/test-foreign-signal-guard.mjs'
import { installMockPtyPidBackstop } from './helpers/mock-pty-pid-backstop.js'
import { assertNoTestForceExit } from '../../../scripts/lib/no-test-force-exit.mjs'
import { installAssertMatchPayloadGuard } from '../../../scripts/lib/assert-match-payload-guard.mjs'

// --- Refuse `--test-force-exit` (#7400) --------------------------------------
// First thing in the body, before any temp dir exists: the flag makes this
// runner report fewer tests than it ran (154-192 of 192 across five runs of
// base-session.test.js) while still exiting 0 with `# fail 0`. `--import` puts
// this file ahead of the test graph in the per-file child processes, so the
// throw lands before a single test in the file executes and the file is
// reported as failed. (Under the default isolation the runner PARENT does not
// load --import at all — measured — so it keeps force-exiting while it
// aggregates; the non-zero exit is the authoritative signal, not the message.)
// See the module for the measurements and for why nothing needs the flag.
assertNoTestForceExit()

// --- Cap assert.match's failure payload (#7401) -------------------------------
// A failing `assert.match(subject, re)` carries the ENTIRE subject as the
// error's `actual` — 124 KB of TAP output for one assertion where the subject
// is file text, and observed wedging the runner. #7401 converted every site
// whose subject was a large checked-in source file, but that conversion is a
// LIST, and a list beside a growing set is the first recurring cause in
// docs/false-safety-guards.md. This caps the payload for any site the list
// misses or that lands later. It never changes whether an assertion passes or
// fails — only how much of the subject rides along on a failure. See the
// module for why this is a runtime cap and not a lint (the static check has a
// demonstrated false-negative class).
//
// Safe to run before the fs sandbox arms: the module reaches `node:assert`
// through its own `createRequire` and never imports `node:fs`, so it cannot
// disarm the guard installed below (#7262).
installAssertMatchPayloadGuard()

// CRITICAL: Patch `node:fs` via the CJS object obtained from `createRequire`,
// NOT via an ESM default import. ESM `import fs from 'node:fs'` returns a
// Module Namespace Exotic Object whose property writes do NOT propagate to
// later `import { writeFileSync } from 'node:fs'` consumers.
// `createRequire('node:fs')` gives us the live CJS `module.exports` — the
// object the default import also resolves to, so patching it covers both.
//
// Named and namespace importers (`import { writeFileSync } from 'fs'`,
// `import * as fs from 'fs'`) are covered for a DIFFERENT and more fragile
// reason: Node builds the `node:fs` synthetic ESM module LAZILY, snapshotting
// its named exports off `module.exports` the first time some ESM module
// imports it. As long as that first link happens AFTER this file's body runs,
// the snapshot is taken from the already-patched object and every binding form
// sees the guard. Node's `--import` flag orders this file ahead of the test's
// own graph, which is what makes that hold.
//
// #7262: NOTHING EVALUATED BEFORE THIS FILE'S BODY MAY ESM-IMPORT `node:fs`.
// In practice that means this file must not import it — but the condition is
// wider than this file, and stating it as "never import fs here" would be too
// narrow: a transitive import through any module this file pulls in, or an
// earlier `--import` hook, disarms the guard identically. This file's ONE local
// import — `scripts/lib/test-fs-sandbox.mjs` — is held to the same rule and
// reaches `fs` through its own `createRequire`; every further import added here
// inherits the obligation, transitively.
//
// ESM imports are evaluated before the module body, so a single
// `import { mkdtempSync } from 'node:fs'` up top links the synthetic module
// against the UNPATCHED exports — and named/namespace consumers (45 modules
// under `src/` at the time of writing) silently bypass the sandbox while it
// still reports success for CJS and default importers. That line lived here
// for months. Take what you need off the `fs` object below instead — the tmp
// config dir is created with `fs.mkdtempSync` for exactly this reason. The same
// applies to `node:fs/promises`: it is a
// separate synthetic module with the same lazy-link behaviour, and importing
// it here disarms the promises half (measured).
//
// The rule extends to `scripts/lib/test-fs-sandbox.mjs`, imported below: it is
// linked as part of THIS file's graph, so an ESM `node:fs` import there would
// disarm the sandbox identically. It reaches `fs` through its own
// `createRequire` for that reason, and the structural check in
// `tests/setup-sandbox-binding-forms.test.js` walks the graph rather than
// trusting either comment.
//
// `tests/setup-sandbox-binding-forms.test.js` pins every binding form
// behaviourally and fails if any of this is undone.
const require = createRequire(import.meta.url)
const fs = require('node:fs')

// --- Capture the real home and arm the guard ---------------------------------
// Order matters: the guard is installed BEFORE the tmp config dir is created,
// so even this bootstrap's own `mkdtempSync` runs through it. `homedir()` is
// read here, at process startup, and the guard locks onto THAT — tests that
// mutate `process.env.HOME` for their own purposes (`claude-tui-session.test.js`,
// `byok-credentials.test.js`) neither widen nor narrow it.
//
// #9922: a process started by a test (a fixture child run with `--import` of
// this file, or a fork() reusing execArgv) does not start with the real home
// as HOME, so it also takes the real home its parent recorded (exported as
// CHROXY_TEST_REAL_HOME further down), and its guards keep protecting it. That
// inherited value is not trusted on its own: it must be absolute, and the guards
// protect the UNION of it, the startup homedir() (unless a parent handed this
// process that HOME as its test home) and the unpatched account (passwd) home.
// A stale or hand-set value therefore only ever adds a protected home. See
// resolveTestHomes() for the rule; `HOME=''` and relative values are ignored
// rather than resolved against the cwd.
//
// The per-process temp home is created here, before the guard, because the
// decision needs it; `mkdtempSync` under the OS temp dir cannot reach a
// protected tree, and the guard below is installed before any test code runs.
//
// Canonical (realpath) on purpose: the real home it replaces has no symlink in
// it on a developer machine, and tests compare `realpathSync(homedir())` with
// `homedir()`-rooted paths. macOS `tmpdir()` sits behind the /var -> /private/var
// link, and the Windows runner's is an 8.3 short path; both would make the two
// spellings differ.
const ownedSpawnHomeTmpDir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'chroxy-test-home-')))
process.on('exit', () => {
  try {
    fs.rmSync(ownedSpawnHomeTmpDir, { recursive: true, force: true })
  } catch {
    // Best-effort, same reasoning as the CHROXY_CONFIG_DIR cleanup below.
  }
})
const ACCOUNT_HOME = accountHomePath(userInfo)
const HOMES = resolveTestHomes({
  inheritedRealHome: process.env.CHROXY_TEST_REAL_HOME,
  startupHome: homedir(),
  accountHome: ACCOUNT_HOME,
  freshHome: ownedSpawnHomeTmpDir,
})
const REAL_HOME = HOMES.realHome
const REAL_HOMES = HOMES.realHomes

export const {
  installed: SANDBOX_INSTALLED,
  skipped: SANDBOX_SKIPPED,
  isProtected: SANDBOX_IS_PROTECTED,
} = installFsWriteSandbox({
  protectedRoots: [
    ...REAL_HOMES.flatMap((home) => [resolve(home, '.chroxy'), resolve(home, '.claude')]),
    // #8352: the live daemon's own tmpdir bases (hook sink, sidecar, attach,
    // env-file). A test that mutates one of these deletes state a RUNNING
    // daemon validates by dev/ino. Pin a per-test base instead — see
    // `scripts/lib/test-fs-sandbox.mjs` for the list and why.
    ...tmpDaemonBaseRoots(tmpdir()),
  ],
  // Bare files that live NEXT TO the protected dirs (`~/.claude.json` from
  // byok-mcp-config) rather than inside them.
  protectedFiles: REAL_HOMES.map((home) => resolve(home, '.claude.json')),
  allowEnv: 'CHROXY_TEST_ALLOW_REAL_HOME_WRITES',
  message: (method, target) =>
    `[chroxy-test-sandbox] BLOCKED ${method} to real user-state path: ${target}\n` +
    `  This test attempted to write to (or move from/to) the developer's actual ~/.chroxy or ~/.claude tree,\n` +
    `  or a live daemon's tmpdir base (chroxy-claude-tui, chroxy-claude-cli, chroxy-codex-attach, chroxy-byok — #8352).\n` +
    `  Pass a temp path explicitly (e.g. stateFilePath: tmpStateFile(), or pin the class's *_BASE getter\n` +
    `  to a mkdtemp dir with Object.defineProperty) or set\n` +
    `  process.env.CHROXY_TEST_ALLOW_REAL_HOME_WRITES = '1' if the write is intentional.\n` +
    `  See packages/server/tests/_setup.mjs and issue #4633.`,
})

// --- Start every test process without CLAUDE_CONFIG_DIR (#8270) ---------------
// A variable exported in the developer's shell would move every claude-data
// lookup away from the fake HOME most tests set up. Each test process is its
// own child (`node --test` runs one per file), so dropping it here gives every
// file a clean start; a test that needs it sets it explicitly and restores it.
//
// #9922: the same goes for every other variable that moves a provider's (or
// chroxy's own provider probe's) config lookup off HOME, and for the XDG base
// dirs a spawned CLI (git, gemini) resolves its config through. A developer's
// exported `CODEX_HOME=~/.codex` would otherwise point straight past the
// isolated home installed below.
for (const key of [
  ...PROVIDER_CONFIG_DIR_VARS,
  'CHROXY_CLAUDE_CONFIG',
  'CHROXY_CLAUDE_HOME',
  'CHROXY_CODEX_HOME',
  'CHROXY_GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]) {
  // A worker thread started with `env: SHARE_ENV` (folder-trust's scan worker)
  // re-runs this file via the inherited `--import` while the main thread's test
  // is mid-flight; its writes land in the SAME process.env and clobber whatever
  // that test set. The main thread already isolated the env, so only it writes.
  if (isMainThread) delete process.env[key]
}
// auth-probes.js asks the macOS keychain whether a Claude Code credential item
// exists unless this says otherwise. Answer "absent", which is what every CI
// host (no keychain) already observes; a test of the probe sets it itself.
process.env.CHROXY_CLAUDE_KEYCHAIN = '0'

// --- Redirect CHROXY_CONFIG_DIR to a per-process tmp dir ----------------------
// Production helpers (models.js, connection-info.js, checkpoint-manager.js)
// already honour `CHROXY_CONFIG_DIR`. Pointing it at a tmp dir up-front means
// every code path that defaults to `~/.chroxy/...` lands in the tmp dir
// instead — no per-test plumbing required, no real-home writes possible.
// Tests that explicitly need to override it (e.g. supervisor.test.js) can
// still set it in their own beforeEach and restore in afterEach — Node's
// env reads are dynamic.
//
// #7271: register the removal handler INSIDE the branch that creates the
// dir, not as a separately-guarded top-level handler — that way there is no
// "did this process own the dir" check left to get out of sync with the
// branch that assigns CHROXY_CONFIG_DIR, and a developer-supplied
// CHROXY_CONFIG_DIR structurally can never reach the rmSync call below (the
// `if` never runs, so `process.on('exit', ...)` never registers).
if (!process.env.CHROXY_CONFIG_DIR) {
  const ownedConfigTmpDir = fs.mkdtempSync(join(tmpdir(), 'chroxy-test-cfg-'))
  process.env.CHROXY_CONFIG_DIR = ownedConfigTmpDir
  process.on('exit', () => {
    try {
      fs.rmSync(ownedConfigTmpDir, { recursive: true, force: true })
    } catch {
      // Best-effort — a cleanup failure must never fail (or even mark) the
      // test run. `node --test` runs one process per file, so a leaked dir
      // here just means the OS temp-dir reaper gets one more entry, same as
      // before this handler existed.
    }
  })
}

// --- Redirect a SPAWNED child's HOME to a per-process tmp dir (#7269) --------
// Sibling gap to the fs sandbox above: that guard is in-process only, and a
// real provider binary (or a test stand-in for one — `process.execPath`
// resolved in place of `claude`) spawned via `child_process` inherits the
// developer's REAL `HOME` by default, free to write into the developer's
// actual `~/.claude`/`~/.gemini`/`~/.codex` the moment it starts. See
// `scripts/lib/test-spawn-home-sandbox.mjs` for the full design note. Since
// #9922 the same dir is also THIS process's home (next block), so a child that
// inherits `process.env` already gets it; the launcher patch remains for a call
// that passes an explicit env (see this file's header).
//
// Same ownership shape as the CHROXY_CONFIG_DIR block above (#7271): the
// removal handler is registered INSIDE the branch that creates the dir, so
// there is no separately-tracked "do we own this" flag to fall out of sync.
// Unlike CHROXY_CONFIG_DIR there is no developer-supplied override to respect
// here — every test process gets its own isolated home — so the dir is always
// created (`ownedSpawnHomeTmpDir`, at the top of this file, with its removal
// handler beside it).

// --- Make the isolated dir THIS process's home (#9922) -----------------------
// `os.homedir()` reads HOME on POSIX and USERPROFILE on Windows at CALL time,
// and every src module that caches a home-rooted path at import time
// (claude-binary.js, codex-session.js, control-room/repo-set.js, ...) is first
// imported by the test file, which `--import` runs after this body. So from
// here on no lookup in this process (`claudeGlobalConfigPath()` ->
// `~/.claude.json` MCP servers, `~/.claude/settings.json`, `~/.codex`,
// `~/.gemini`, `~/.fleet/AGENTS.md`, credential files) can reach the
// developer's real tree, and spawned children inherit the same home.
//
// REAL_HOMES above were captured first, so the fs write sandbox and the spawn
// sandbox still lock onto the developer's real home(s). Tests that set their own
// HOME keep working: they replace this value and restore it.
//
// The home sits under the OS temp dir, which IS `/tmp` on Linux and is inside
// the profile on Windows. A session whose cwd is that temp ROOT ('/tmp',
// tmpdir()) is therefore an ancestor of `~/.claude`, and the permission floor
// prompts for a recursive Grep from it (it would read ~/.claude/sessions). A
// test that expects such a call to be auto-approved gives its session a
// mkdtemp workspace of its own (sdk-session.test.js, "auto-approves all
// ACCEPT_EDITS_TOOLS").
//
// USERPROFILE is set on every platform, not only win32: the spawn sandbox has
// always handed children both (computeOverrideEnv), and a child that inherits
// this env must keep seeing the same pair.
//
// The launcher-sandbox tests put these ambient values back for their own file,
// so they keep exercising the redirect rather than an already-isolated env.
//
// A process started BY a test keeps the home its parent handed it, unless that
// is a real home (resolveTestHomes above): the parent either chose a fake home
// on purpose (node-pty-production-import.test.js) or passed on its own isolated
// one.
export const AMBIENT_HOME_ENV = Object.freeze({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE })
export const TEST_HOME = HOMES.testHome
// Main thread only: a SHARE_ENV worker re-running this file would otherwise reset
// HOME to the home of whichever test is current when it finishes starting up.
if (isMainThread) {
  process.env.HOME = TEST_HOME
  process.env.USERPROFILE = TEST_HOME
}
if (REAL_HOME === undefined) delete process.env.CHROXY_TEST_REAL_HOME
else process.env.CHROXY_TEST_REAL_HOME = REAL_HOME

// The account (passwd) home is the other way to the real tree: claudeHomeDir()
// falls back to `os.userInfo().homedir` for an env that carries no usable HOME
// (#8974), so `claudeGlobalConfigPath({})` would still name the developer's real
// `~/.claude.json`. Report the isolated dir as the account home too; every other
// userInfo field is the real one. `syncBuiltinESMExports()` carries the patched
// export to `import { userInfo } from 'node:os'` bindings, which this file's own
// `node:os` import has already linked. (Re-syncing `node:fs` is harmless: its
// ESM facade does not exist yet, and would only pick up the patched exports.)
const os = require('node:os')
const realUserInfo = os.userInfo
os.userInfo = function userInfo(options) {
  const info = realUserInfo.call(this, options)
  const home = options?.encoding === 'buffer' ? Buffer.from(TEST_HOME) : TEST_HOME
  return { ...info, homedir: home }
}
syncBuiltinESMExports()

export const SPAWN_HOME_REAL = REAL_HOME
// Every home the guards protect (#9922); SPAWN_HOME_REAL is the first.
export const SPAWN_HOME_REALS = Object.freeze([...REAL_HOMES])
// The account (passwd) home as read before the patch above.
export const SPAWN_HOME_ACCOUNT = ACCOUNT_HOME
export const SPAWN_HOME_ISOLATED = ownedSpawnHomeTmpDir

export const {
  installed: SPAWN_HOME_INSTALLED,
  skipped: SPAWN_HOME_SKIPPED,
} = installSpawnHomeSandbox({
  realHome: REAL_HOMES,
  isolatedHome: ownedSpawnHomeTmpDir,
  processHome: TEST_HOME,
  allowEnv: 'CHROXY_TEST_ALLOW_REAL_HOME_WRITES',
})

// --- node-pty spawns get the same home redirect (#7949) -----------------------
// node-pty's native `spawn` bypasses `child_process`, so the sandbox above
// cannot see it. Installed as a `Module._load` hook (lazy: node-pty is only
// touched if a test imports it). See scripts/lib/test-pty-home-sandbox.mjs.
export const PTY_HOME_SANDBOX = installPtyHomeSandbox({
  realHome: REAL_HOMES,
  isolatedHome: ownedSpawnHomeTmpDir,
  processHome: TEST_HOME,
  allowEnv: 'CHROXY_TEST_ALLOW_REAL_HOME_WRITES',
})

// --- Tripwire: no test may resolve/exec a REAL provider binary (#8096) -------
// Sibling guard to the spawn-home sandbox above — same `child_process` launcher
// surface, composed on top of it (each layer wraps whatever `cp[name]`
// currently is and calls through, so install order between the two doesn't
// matter). Where the sandbox above silently REDIRECTS a spawned child's HOME,
// this one REFUSES the call outright when its resolved command is a real,
// host-installed `cloudflared`/`claude`/`codex`/`gemini` — the #8096 defect
// class (a test that was supposed to be hermetic reaches the developer's
// actual installed binary instead of a fixture). See
// scripts/lib/test-real-binary-tripwire.mjs for the exact rule, the narrow
// exemptions (`node`/`git`/`sh`/… are never guarded), and the two call sites
// that legitimately set `CHROXY_TEST_ALLOW_REAL_BINARY=1` themselves.
export const {
  installed: REAL_BINARY_TRIPWIRE_INSTALLED,
  skipped: REAL_BINARY_TRIPWIRE_SKIPPED,
} = installRealBinaryTripwire()

// --- Refuse to signal a process this test run did not spawn (#9288) ----------
// `killProcessTree` enumerates the REAL descendants of `child.pid` with `ps` and
// `process.kill`s each; a mock child with `pid: 12345` made that run against a
// pid the test does not own. The fs sandbox guards writes, nothing guarded
// signals. This patches `process.kill` (the choke point `killProcessTree` and
// its `deps.kill` default both reach) and tracks the pids `child_process`
// launches, so a foreign signal throws CHROXY_TEST_FOREIGN_SIGNAL with the call
// site BEFORE anything is sent. Signal 0 (liveness probe) is allowed for any
// pid. See scripts/lib/test-foreign-signal-guard.mjs for the full rule.
export const {
  installed: FOREIGN_SIGNAL_GUARD_INSTALLED,
  skipped: FOREIGN_SIGNAL_GUARD_SKIPPED,
} = installForeignSignalGuard({ allowEnv: 'CHROXY_TEST_ALLOW_FOREIGN_SIGNALS' })

// --- Mock-PTY pid backstop for every ClaudeTuiSession.destroy() (#9429/#9432) --
// destroy() arms a REAL SIGKILL escalation timer for any positive-integer PTY
// pid, so a mock handle with a live-looking pid (123, 9999, ...) signals an
// unrelated process. The hook is a no-op for tests that stub process.kill, and
// for pids that cannot name a process (undefined, 2 ** 30, >= 2147483600).
// Registered here, not per test file, so an unwired file cannot pass silently.
// Sibling of the #9288 guard above, which stays as the independent defence.
const takePtyPidViolation = installMockPtyPidBackstop()
// Exported so mock-pty-pid-backstop.test.js can prove THIS install is live (#9432).
export const PTY_PID_BACKSTOP_TAKE = takePtyPidViolation
// Failing the test that caused it needs node:test's `afterEach`, but importing
// node:test STARTS its runner, so it may only be imported by the test file's own
// process — never by a child fixture that merely loads this setup via `--import`
// (that corrupted such a child's stdout/exit code: error-handlers.test.js).
// A test file is recognised by the entry script the runner hands it.
// lint-ignore-entry-point-guard: this recognises a test-file process to gate a node:test import, not "was this module run directly?"
const isTestFileProcess = /\.test\.[cm]?js$/.test(process.argv[1] ?? '')
if (isTestFileProcess) {
  const { afterEach } = await import('node:test')
  afterEach((t) => {
    const message = takePtyPidViolation(t.name)
    if (message) throw new Error(message)
  })
}
// Fallback for a violation no afterEach reported (a process that is not a test
// file, or a destroy() outside any test): make the process fail, loudly.
process.on('exit', (code) => {
  const message = takePtyPidViolation('<outside any test>')
  if (!message) return
  console.error(`[chroxy-test-sandbox] ${message}`)
  if (code === 0) process.exitCode = 1
})

// --- Default the credential-store to "no keychain" ----------------------------
// #5154: the credential store encrypts credentials.json with an OS-keychain
// data key when a keychain is available. On a developer's macOS box that means
// tests would shell out to `security` and pollute the REAL login keychain — the
// keychain analogue of the #4633 home-write contamination the fs guard above
// blocks. Set the escape-hatch env so every server test exercises the
// plaintext-0600 fallback (deterministic on every host, zero real-keychain
// access). Critically, this bootstrap sets an ENV flag rather than importing
// credential-store/keychain: it must NOT pull `keychain.js` into the module
// graph, or `keychain-mock.test.js` could no longer `mock.module('child_process')`
// before it imports keychain. credential-store reads this flag lazily at call
// time. The encryption suite injects an in-memory keychain via
// `_setCredentialKeychainForTests(...)`, which takes precedence over this flag.
process.env.CHROXY_CRED_DISABLE_KEYCHAIN = '1'

// --- Default the api-token keychain (keychain.js) to "no keychain" ------------
// Sibling of the credential-store flag above, for the OTHER keychain consumer:
// `keychain.js` stores the daemon api-token under service 'chroxy' / account
// 'api-token' by shelling out to the real `security`/`secret-tool`. That path is
// NOT covered by CHROXY_CRED_DISABLE_KEYCHAIN. Without this flag, any test that
// exercises keychain.js (or boots server-cli, which migrates the token on
// startup) shells out to the REAL OS keychain — polluting it, and on a developer
// box with a broken login keychain popping a modal "a keychain cannot be found
// to store 'api-token'" prompt for EVERY access (the user had to Cancel a dozen+
// on 2026-06-16). keychain.js reads this flag lazily, so the two tests that
// genuinely drive its code path opt back in: keychain.test.js (real round-trip,
// only under CHROXY_TEST_REAL_KEYCHAIN=1) and keychain-mock.test.js (mocked
// child_process — never touches the real keychain). See
// `server_suite_real_keychain_prompts.md`.
process.env.CHROXY_DISABLE_KEYCHAIN = '1'

// --- Disable the background npm version check ---------------------------------
// #7265: `WsServer` fires a non-blocking `checkLatestVersion()` fetch to
// registry.npmjs.org on construction, gated (per its own comment) on
// `NODE_ENV !== 'test'` — a "skipped in test/CI" that never actually skipped,
// because nothing in this repo's harness or CI sets NODE_ENV=test. Every one
// of the ~28 test files that construct a WsServer made a real outbound HTTPS
// request as a side effect. Sibling of the two keychain flags above: an
// explicit, harness-set switch that changes exactly one behaviour, matching
// `session-manager.js`'s fix for the identical pattern (#6952).
process.env.CHROXY_DISABLE_UPDATE_CHECK = '1'

// --- Disable the session-less Claude model refresh ----------------------------
// #8275: a connecting client / daemon boot triggers a prompt-less SDK query()
// against the installed `claude`. No test may spawn the developer's real
// binary, so the harness switches it off; the refresh module's own tests
// inject a query stub, which is exempt.
process.env.CHROXY_DISABLE_MODEL_REFRESH = '1'

// --- Scrub Discord webhook env -------------------------------------------------
// #5413: PushManager always registers a DiscordWebhookSink that activates the
// moment a webhook URL resolves. A developer with the webhook exported in
// their shell would otherwise have every PushManager-touching test posting to
// their REAL Discord channel — the network analogue of the home-write
// contamination above.
//
// Set a syntactically INVALID sentinel instead of deleting (#5427 review S1):
// the resolver short-circuits on any non-empty env value, so the sentinel
// also stops the fallthrough to the developer's real
// ~/.chroxy/credentials.json `discordWebhookUrl` — which would configure a
// LIVE sink in every PushManager test and let `_persistState` swallow the
// #4633 sandbox-guard throw on the real-home state write. `_configuredUrl()`
// rejects the sentinel shape, so the sink reads as unconfigured everywhere.
// Tests that exercise the env path set the var themselves in beforeEach and
// restore it after.
process.env.CHROXY_DISCORD_WEBHOOK_URL = 'invalid://chroxy-test-scrub-not-a-webhook'

// --- Diagnostic ---------------------------------------------------------------
// Quiet by default; set CHROXY_TEST_SANDBOX_DEBUG=1 to see the protected
// paths once per process.
if (process.env.CHROXY_TEST_SANDBOX_DEBUG === '1') {
  const homeRoots = REAL_HOMES.flatMap((home) => [`${home}/.chroxy`, `${home}/.claude`])
  console.error(`[chroxy-test-sandbox] guarded write paths under: ${[...homeRoots, ...tmpDaemonBaseRoots(tmpdir())].join(', ')}`)
}
