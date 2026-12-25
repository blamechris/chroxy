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
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { SPAWN_HOME_REAL, TEST_HOME } from './_setup.mjs'
import { PROVIDER_CONFIG_DIR_VARS } from '../../../scripts/lib/test-spawn-home-sandbox.mjs'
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
    const report = JSON.parse(r.stdout.trim().split('\n').pop())
    assert.deepEqual(report.mcpServers, [], 'the BYOK session loaded an MCP server from the host ~/.claude.json')
    assert.deepEqual(report.trustRequests, [], 'the BYOK session raised a trust prompt for a host-registered MCP server')
    assert.notEqual(report.home, hostHome, 'the probe process ran with the host home as its home')
  })
})
