/**
 * Every server test process runs against an isolated home (#9922).
 *
 * During a full server run, BYOK session tests read the developer's real
 * `~/.claude.json`, found a user-scope MCP server registered there, and raised
 * a trust prompt for it in every session, each waiting out the 5-minute trust
 * timeout. `tests/_setup.mjs` now points HOME (and USERPROFILE) at a fresh
 * per-process temp dir before any test module loads. This file fails if that
 * stops being true: if the setup was not loaded, if `os.homedir()` or any of
 * the real config/credential resolvers can reach outside the isolated dir, or
 * if a host-registered MCP server reaches a BYOK session again.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  SANDBOX_IS_PROTECTED,
  SPAWN_HOME_ACCOUNT,
  SPAWN_HOME_REAL,
  SPAWN_HOME_REALS,
  TEST_HOME,
} from './_setup.mjs'
import {
  PROVIDER_CONFIG_DIR_VARS,
  resolveTestHomes,
  usableHomePath,
} from '../../../scripts/lib/test-spawn-home-sandbox.mjs'
import {
  claudeConfigDir,
  claudeGlobalConfigPath,
  claudeHomeDir,
  claudeProjectsDir,
} from '../src/utils/claude-config-dir.js'
import { defaultClaudeConfigPath } from '../src/byok-mcp-config.js'
import { codexHomeDir } from '../src/codex-model-catalog.js'
import { CodexSession } from '../src/codex-session.js'
import { GeminiSession } from '../src/gemini-session.js'
import { defaultConfigDir } from '../src/config-dir.js'
import { ClaudeByokSession } from '../src/byok-session.js'

const testsDir = dirname(fileURLToPath(import.meta.url))
// --import takes a URL: a bare `C:\...` path reads as a `c:` scheme on Windows.
const SETUP_URL = pathToFileURL(join(testsDir, '_setup.mjs')).href
const PROBE = join(testsDir, 'fixtures', 'byok-host-mcp-probe.mjs')
const HOME_PROBE = join(testsDir, 'fixtures', 'setup-home-probe.mjs')

// A probe reports on one stdout line behind a sentinel prefix; anything else
// on stdout (a stray log line) is ignored rather than parsed.
function probeReport(stdout, prefix) {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(prefix))
  assert.ok(line, `no ${prefix.trim()} line in the probe's stdout:\n${stdout}`)
  return JSON.parse(line.slice(prefix.length))
}

function isWithin(root, p) {
  const rel = relative(root, p)
  return rel === '' || (rel.split(/[\\/]/)[0] !== '..' && !isAbsolute(rel))
}

// Compare canonical spellings: macOS tmpdir() sits behind /var -> /private/var
// and the Windows runner's tmpdir is an 8.3 short path.
function canonical(p) {
  return realpathSync.native(p)
}

describe('server test processes run against an isolated home (#9922)', () => {
  it('this process was started with tests/_setup.mjs loaded by --import', () => {
    // Importing _setup.mjs above would install the isolation by itself, so a
    // bare `node --test` of this file must not pass on that alone.
    const argv = process.execArgv.join(' ')
    assert.ok(
      /--import[= ]\S*_setup\.mjs/.test(argv),
      'tests/_setup.mjs was not loaded with --import, so this process (and any test file run the ' +
      'same way) reads the developer\'s real ~/.claude.json, ~/.codex and ~/.gemini. Run server tests ' +
      'with `npm test` or `node --import ./tests/_setup.mjs --experimental-test-module-mocks --test <file>`.',
    )
  })

  it('os.homedir() is the per-process temp home, not the real one', () => {
    assert.equal(homedir(), TEST_HOME)
    assert.notEqual(canonical(homedir()), canonical(SPAWN_HOME_REAL))
    assert.ok(
      isWithin(canonical(tmpdir()), canonical(homedir())),
      `os.homedir() must resolve under the OS temp dir, got ${homedir()}`,
    )
    assert.equal(process.env.HOME, TEST_HOME)
    assert.equal(process.env.USERPROFILE, TEST_HOME)
  })

  it('no provider config-dir override from the developer shell survives', () => {
    const leaked = [
      ...PROVIDER_CONFIG_DIR_VARS,
      'CHROXY_CLAUDE_CONFIG',
      'CHROXY_CLAUDE_HOME',
      'CHROXY_CODEX_HOME',
      'CHROXY_GEMINI_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ].filter((key) => process.env[key] !== undefined)
    assert.deepEqual(leaked, [])
    assert.equal(process.env.CHROXY_CLAUDE_KEYCHAIN, '0')
  })

  it('every config and credential resolver lands under the isolated home', () => {
    const home = canonical(TEST_HOME)
    const resolved = {
      claudeHomeDir: claudeHomeDir(),
      // an env with no usable HOME falls back to the account (passwd) home
      'claudeHomeDir({})': claudeHomeDir({}),
      'claudeGlobalConfigPath({})': claudeGlobalConfigPath({}),
      'os.userInfo().homedir': userInfo().homedir,
      claudeConfigDir: claudeConfigDir(),
      claudeProjectsDir: claudeProjectsDir(),
      claudeGlobalConfigPath: claudeGlobalConfigPath(),
      'byok defaultClaudeConfigPath': defaultClaudeConfigPath(),
      codexHomeDir: codexHomeDir(),
      'CodexSession.dataDir': CodexSession.dataDir,
      'GeminiSession.dataDir': GeminiSession.dataDir,
      defaultConfigDir: defaultConfigDir(),
    }
    const outside = Object.entries(resolved)
      .filter(([, p]) => !isWithin(home, p))
      .map(([name, p]) => `${name} -> ${p}`)
    assert.deepEqual(outside, [], `resolvers outside ${home}`)
  })

  it('a BYOK session built without mcpConfigPath reads its MCP config from the isolated home', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'chroxy-9922-cwd-'))
    try {
      const session = new ClaudeByokSession({ cwd })
      assert.ok(isWithin(canonical(TEST_HOME), session._mcpConfigPath), session._mcpConfigPath)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('a spawned child inherits the isolated home', () => {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, TEST_HOME)
  })
})

describe('a user-scope MCP server in the host ~/.claude.json never reaches a BYOK test session (#9922)', () => {
  let hostHome
  let cwd

  before(() => {
    // A stand-in for the developer's real home, with exactly the registration
    // that stalled the suite: a user-scope stdio MCP server in ~/.claude.json.
    hostHome = canonical(mkdtempSync(join(tmpdir(), 'chroxy-9922-host-home-')))
    cwd = canonical(mkdtempSync(join(tmpdir(), 'chroxy-9922-cwd-')))
    writeFileSync(join(hostHome, '.claude.json'), JSON.stringify({
      mcpServers: {
        'host-registered': { type: 'stdio', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      },
    }))
  })

  after(() => {
    rmSync(hostHome, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })

  it('loads no host server and raises no trust prompt', () => {
    const env = { ...process.env, HOME: hostHome, USERPROFILE: hostHome }
    // Start the probe as a fresh top-level test process would: no config dir
    // and no recorded real home from this process, so the synthetic home IS its
    // real home.
    delete env.CHROXY_CONFIG_DIR
    delete env.CHROXY_TEST_REAL_HOME
    delete env.NODE_TEST_CONTEXT
    const r = spawnSync(process.execPath, ['--import', SETUP_URL, PROBE, cwd], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(r.status, 0, `probe exited ${r.status} (signal ${r.signal}): ${r.stderr}`)
    const report = probeReport(r.stdout, 'BYOK_HOST_MCP_PROBE_REPORT ')
    assert.deepEqual(report.mcpServers, [], 'the BYOK session loaded an MCP server from the host ~/.claude.json')
    assert.deepEqual(report.trustRequests, [], 'the BYOK session raised a trust prompt for a host-registered MCP server')
    assert.notEqual(report.home, hostHome, 'the probe process ran with the host home as its home')
  })
})

describe('the real homes the guards protect are not taken on trust (#9922)', () => {
  // resolveTestHomes() is the whole decision _setup.mjs makes; the child-process
  // cases further down prove _setup.mjs wires it to the guards. P() gives each
  // literal this platform's absolute spelling (a drive letter on win32), which
  // is what the resolver normalises to.
  const P = (p) => resolve(p)
  const fresh = P('/tmp/chroxy-test-home-fresh')
  const account = P('/home/dev')

  it('a top-level process (no inherited value) gets a fresh home and protects its startup and account homes', () => {
    const r = resolveTestHomes({ startupHome: P('/home/dev'), accountHome: account, freshHome: fresh })
    assert.equal(r.testHome, fresh)
    assert.equal(r.adopted, false)
    assert.equal(r.realHome, P('/home/dev'))
    assert.deepEqual(r.realHomes, [P('/home/dev')])
  })

  it('a test-started child keeps the HOME its parent handed it and protects the inherited and account homes', () => {
    const r = resolveTestHomes({
      inheritedRealHome: P('/home/dev'), startupHome: P('/tmp/chroxy-test-home-parent'), accountHome: account, freshHome: fresh,
    })
    assert.equal(r.testHome, P('/tmp/chroxy-test-home-parent'))
    assert.equal(r.adopted, true)
    assert.equal(r.realHome, P('/home/dev'))
    assert.deepEqual(r.realHomes, [P('/home/dev')])
  })

  it('a handed HOME equal to the inherited real home is never adopted: a fresh temp home instead', () => {
    const r = resolveTestHomes({ inheritedRealHome: P('/srv/real'), startupHome: `${P('/srv/real')}/`, accountHome: account, freshHome: fresh })
    assert.equal(r.testHome, fresh)
    assert.equal(r.adopted, false)
    assert.deepEqual(r.realHomes, [P('/srv/real'), account])
  })

  it('a handed HOME equal to the account home is never adopted, whatever the inherited value says', () => {
    const r = resolveTestHomes({ inheritedRealHome: P('/stale/old-home'), startupHome: account, accountHome: account, freshHome: fresh })
    assert.equal(r.testHome, fresh)
    assert.equal(r.adopted, false)
    assert.deepEqual(r.realHomes, [P('/stale/old-home'), account], 'a stale value adds a protected home; it never displaces the real one')
  })

  it('a relative inherited value is ignored: the startup home is the real home', () => {
    const r = resolveTestHomes({ inheritedRealHome: 'relative/home', startupHome: P('/home/other'), accountHome: account, freshHome: fresh })
    assert.equal(r.testHome, fresh)
    assert.equal(r.adopted, false)
    assert.deepEqual(r.realHomes, [P('/home/other'), account])
  })

  it('an empty inherited value is ignored', () => {
    const r = resolveTestHomes({ inheritedRealHome: '', startupHome: P('/home/other'), accountHome: account, freshHome: fresh })
    assert.equal(r.testHome, fresh)
    assert.deepEqual(r.realHomes, [P('/home/other'), account])
  })

  it("HOME='' is not a home: never adopted, never resolved against the cwd, and the account home is protected", () => {
    for (const inheritedRealHome of [undefined, P('/home/dev')]) {
      const r = resolveTestHomes({ inheritedRealHome, startupHome: '', accountHome: account, freshHome: fresh })
      assert.equal(r.testHome, fresh)
      assert.equal(r.adopted, false)
      assert.ok(r.realHomes.every((h) => isAbsolute(h)), r.realHomes.join(', '))
      assert.ok(r.realHomes.includes(account))
    }
    assert.equal(usableHomePath(''), undefined)
    assert.equal(usableHomePath('relative'), undefined)
    assert.equal(usableHomePath(undefined), undefined)
  })

  it('this process protects every recorded real home, the account home included', () => {
    assert.ok(SPAWN_HOME_REALS.length > 0)
    assert.equal(SPAWN_HOME_REALS[0], SPAWN_HOME_REAL)
    if (SPAWN_HOME_ACCOUNT !== undefined) assert.ok(SPAWN_HOME_REALS.includes(SPAWN_HOME_ACCOUNT))
    for (const home of SPAWN_HOME_REALS) {
      assert.equal(SANDBOX_IS_PROTECTED(join(home, '.claude', 'probe')), true, `${home}/.claude is not guarded`)
      assert.equal(SANDBOX_IS_PROTECTED(join(home, '.claude.json')), true, `${home}/.claude.json is not guarded`)
    }
    assert.equal(SANDBOX_IS_PROTECTED(join(TEST_HOME, '.claude', 'probe')), false, 'the isolated test home must stay writable')
  })
})

describe('_setup.mjs in a child applies those rules to its guards (#9922)', () => {
  let synthetic
  let other

  before(() => {
    synthetic = canonical(mkdtempSync(join(tmpdir(), 'chroxy-9922-synthetic-home-')))
    other = canonical(mkdtempSync(join(tmpdir(), 'chroxy-9922-other-home-')))
  })

  after(() => {
    rmSync(synthetic, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  })

  function runHomeProbe(envPatch, { command = process.execPath, prefixArgs = [] } = {}) {
    const env = { ...process.env, ...envPatch }
    for (const [key, value] of Object.entries(envPatch)) if (value === undefined) delete env[key]
    delete env.CHROXY_CONFIG_DIR
    delete env.NODE_TEST_CONTEXT
    const candidates = [synthetic, other, ...(SPAWN_HOME_ACCOUNT ? [SPAWN_HOME_ACCOUNT] : [])]
    const r = spawnSync(command, [...prefixArgs, '--import', SETUP_URL, HOME_PROBE, ...candidates], {
      env, encoding: 'utf8', timeout: 60_000,
    })
    assert.equal(r.status, 0, `probe exited ${r.status} (signal ${r.signal}): ${r.stderr}`)
    return probeReport(r.stdout, 'SETUP_HOME_PROBE_REPORT ')
  }

  it('a handed HOME equal to the inherited real home gets a fresh temp home, and that home stays guarded', () => {
    const report = runHomeProbe({ CHROXY_TEST_REAL_HOME: synthetic, HOME: synthetic, USERPROFILE: synthetic })
    assert.notEqual(report.testHome, synthetic)
    assert.ok(isWithin(canonical(tmpdir()), report.testHome), report.testHome)
    assert.equal(report.guarded[synthetic], true)
    assert.equal(report.envRealHome, synthetic)
  })

  it('a relative inherited value is ignored: the startup HOME is treated as real and guarded', () => {
    const report = runHomeProbe({ CHROXY_TEST_REAL_HOME: 'relative/home', HOME: synthetic, USERPROFILE: synthetic })
    assert.notEqual(report.testHome, synthetic)
    assert.equal(report.realHome, synthetic)
    assert.equal(report.guarded[synthetic], true)
    assert.equal(report.envRealHome, synthetic, 'the relative value must not be passed on to grandchildren')
  })

  it('a stale inherited value only adds a protected home: the account home stays guarded', () => {
    const report = runHomeProbe({ CHROXY_TEST_REAL_HOME: other, HOME: synthetic, USERPROFILE: synthetic })
    assert.equal(report.guarded[other], true)
    if (SPAWN_HOME_ACCOUNT) assert.equal(report.guarded[SPAWN_HOME_ACCOUNT], true, 'the account home lost its guard')
  })

  it('a legitimately handed home (the parent chose it) is kept as the test home and is writable', () => {
    const report = runHomeProbe({ CHROXY_TEST_REAL_HOME: SPAWN_HOME_REAL, HOME: synthetic, USERPROFILE: synthetic })
    assert.equal(report.testHome, synthetic)
    assert.equal(report.guarded[synthetic], false)
    if (SPAWN_HOME_ACCOUNT) assert.equal(report.guarded[SPAWN_HOME_ACCOUNT], true)
  })

  it("HOME='' guards the account home and never a cwd-relative tree", { skip: process.platform === 'win32' && 'os.homedir() reads USERPROFILE on win32' }, () => {
    // `env HOME= node ...`: this process's spawn sandbox redirects an EMPTY HOME
    // it is handed, so the empty value is set by `env` inside the child.
    const report = runHomeProbe({ CHROXY_TEST_REAL_HOME: undefined }, {
      command: '/usr/bin/env', prefixArgs: ['HOME=', process.execPath],
    })
    assert.ok(report.realHomes.every((h) => isAbsolute(h)), report.realHomes.join(', '))
    assert.ok(isWithin(canonical(tmpdir()), report.testHome), report.testHome)
    if (SPAWN_HOME_ACCOUNT) {
      assert.ok(report.realHomes.includes(SPAWN_HOME_ACCOUNT), report.realHomes.join(', '))
      assert.equal(report.guarded[SPAWN_HOME_ACCOUNT], true)
    }
  })
})
