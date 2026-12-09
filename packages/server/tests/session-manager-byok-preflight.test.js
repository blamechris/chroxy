import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ClaudeByokSession } from '../src/byok-session.js'
import { setStoredCredential } from '../src/credential-store.js'
import { testCredential } from '../src/credential-test.js'
import { SessionManager } from '../src/session-manager.js'
import { disableRepoAutoGc, GIT, RM_RETRY } from './test-helpers.js'

const storedKey = 'sk-ant-test-fixture-stored'
const envKey = 'sk-ant-test-fixture-env'

function makeFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-byok-preflight-')))
  const configDir = join(root, 'config')
  const repo = join(root, 'repo')
  const worktreeBase = join(configDir, 'worktrees')
  const savedEnv = process.env
  const savedHome = savedEnv.HOME
  const savedUserProfile = savedEnv.USERPROFILE
  // os.homedir() reads the native environment even after process.env is replaced.
  savedEnv.HOME = root
  savedEnv.USERPROFILE = root
  // Keep the JavaScript environment and spawned Git commands free of host credentials.
  process.env = {
    PATH: savedEnv.PATH,
    ...(savedEnv.SystemRoot ? { SystemRoot: savedEnv.SystemRoot } : {}),
    HOME: root,
    USERPROFILE: root,
    CHROXY_CONFIG_DIR: configDir,
    CHROXY_CRED_DISABLE_KEYCHAIN: '1',
    CHROXY_DISABLE_KEYCHAIN: '1',
    CHROXY_HOOKS_TMP_PREFIXES: join(root, 'unused'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'no-global-git-config'),
  }
  let manager
  t.after(() => {
    try {
      manager?.destroyAll()
    } finally {
      process.env = savedEnv
      if (savedHome === undefined) delete savedEnv.HOME
      else savedEnv.HOME = savedHome
      if (savedUserProfile === undefined) delete savedEnv.USERPROFILE
      else savedEnv.USERPROFILE = savedUserProfile
      rmSync(root, RM_RETRY)
    }
  })
  assert.ok(realpathSync(homedir()) === root, 'native home must match the test fixture')
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'))

  mkdirSync(repo)
  const git = (...args) => execFileSync(GIT, ['-C', repo, ...args], { stdio: 'pipe' })
  git('init', '-q', '--template=')
  disableRepoAutoGc(repo)
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Fixture')

  manager = new SessionManager({ stateFilePath: join(root, 'session-state.json') })
  return { manager, configDir, repo, worktreeBase }
}

for (const { label, stored, env, worktree } of [
  { label: 'stored key opens a regular session', stored: true, worktree: false },
  { label: 'stored key opens an isolated worktree session', stored: true, worktree: true },
  { label: 'environment key opens a session by itself', env: true, worktree: false },
  { label: 'environment key takes precedence over the stored key', stored: true, env: true, worktree: true },
]) {
  test('Claude BYOK preflight: ' + label, async (t) => {
    const { manager, repo, worktreeBase } = makeFixture(t)
    if (stored) setStoredCredential('ANTHROPIC_API_KEY', storedKey)
    if (env) process.env.ANTHROPIC_API_KEY = envKey
    const expectedKey = env ? envKey : storedKey
    const fetchImpl = t.mock.fn(async () => ({ ok: true }))
    const buildClient = t.mock.method(ClaudeByokSession.prototype, '_buildClient', () => ({}))

    const probe = await testCredential('ANTHROPIC_API_KEY', { fetchImpl })
    assert.equal(probe.ok, true)
    assert.equal(fetchImpl.mock.callCount(), 1)
    assert.equal(fetchImpl.mock.calls[0].arguments[1].headers['x-api-key'], expectedKey)

    const sessionId = manager.createSession({ provider: 'claude-byok', cwd: repo, worktree })
    assert.deepEqual(await manager.awaitSessionStart(sessionId, 2000), { ok: true })
    assert.equal(buildClient.mock.callCount(), 1)
    assert.equal(buildClient.mock.calls[0].arguments[0], expectedKey)
    const expectedCwd = worktree ? join(worktreeBase, sessionId) : repo
    assert.equal(manager.getSession(sessionId).cwd, expectedCwd)
    assert.ok(existsSync(expectedCwd))
  })
}

for (const store of ['missing', 'unreadable']) {
  test('Claude BYOK preflight: rejects ' + store + ' credentials before creating a worktree', (t) => {
    const { manager, configDir, repo, worktreeBase } = makeFixture(t)
    if (store === 'unreadable') {
      mkdirSync(configDir, { recursive: true })
      writeFileSync(join(configDir, 'credentials.json'), 'invalid JSON', { mode: 0o600 })
    }
    const buildClient = t.mock.method(ClaudeByokSession.prototype, '_buildClient', () => ({}))

    assert.throws(() => manager.createSession({ provider: 'claude-byok', cwd: repo, worktree: true }), {
      code: 'PROVIDER_CREDENTIAL_MISSING',
      envVars: ['ANTHROPIC_API_KEY'],
    })
    assert.equal(manager.listSessions().length, 0)
    assert.equal(buildClient.mock.callCount(), 0)
    assert.equal(existsSync(worktreeBase), false)
  })
}
