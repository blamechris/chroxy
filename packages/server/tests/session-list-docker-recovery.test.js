import assert from 'node:assert/strict'
import { it, mock } from 'node:test'
import { ServerSessionListSchema } from '@chroxy/protocol'

// Avoid the import-time Git lookup. No manager constructor, provider or storage.
const exportKey = Number(process.versions.node.split('.')[0]) >= 26 ? 'exports' : 'namedExports'
mock.module('../src/git.js', { [exportKey]: { GIT: 'unused' } })
const unexpected = () => assert.fail('unexpected provider lookup')
mock.module('../src/providers.js', { [exportKey]: {
  DEFAULT_PROVIDER: 'unused', getProvider: unexpected, getProviderAuthInfo: unexpected, transcriptProviderOf: unexpected,
} })
const { SessionManager } = await import('../src/session-manager.js')

class FakeDocker {
  static capabilities = { containerized: true }
  _stdinForwardingDisabled = true
}

function fixture(worktree) {
  const entry = {
    name: 'Example', session: new FakeDocker(), provider: 'docker-sdk', createdAt: 1,
    cwd: worktree ? '/copy' : '/project', isolation: worktree ? 'worktree' : 'container',
    worktreePath: worktree ? '/copy' : null, worktreeRepoDir: worktree ? '/project' : null,
    _isRestore: false, sandbox: false, sandboxSettings: null, environmentCwd: null,
    environmentId: null, containerId: null, containerUser: null, containerCliPath: null,
  }
  const manager = Object.assign(Object.create(SessionManager.prototype), {
    _sessions: new Map([['example', entry]]),
    _usageBillingClass: () => 'api-key',
    getLastActivityAt: () => 1,
  })
  function row() {
    const sessions = manager.listSessions()
    return ServerSessionListSchema.parse({ type: 'session_list', sessions }).sessions[0]
  }
  return { entry, manager, row }
}

for (const worktree of [false, true]) {
  it(`only advertises plain Docker recovery for known default bindings (worktree=${worktree})`, () => {
    const { entry, row } = fixture(worktree)
    const { plainDockerRecovery, ...ordinary } = row()
    assert.equal(plainDockerRecovery, true)
    assert.equal(ordinary.repoCwd, worktree ? '/project' : null)
    for (const key of ['environmentId', 'environmentCwd', 'containerId', 'containerUser', 'containerCliPath', 'sandbox', 'sandboxSettings']) {
      assert.equal(Object.hasOwn(ordinary, key), false)
    }
    const plain = { ...entry }
    for (const change of [
      { environmentId: 'example-env', environmentCwd: '/mount', containerId: 'example-container' },
      { sandbox: true, sandboxSettings: { enabled: true } },
      { environmentId: 'example-env' }, { environmentCwd: '/mount' },
      { sandbox: true }, { sandboxSettings: { enabled: true } },
      { containerId: 'external' }, { containerUser: 'custom' }, { containerCliPath: '/custom' },
      { sandbox: undefined }, { environmentId: undefined }, { _isRestore: undefined }, { _isRestore: true },
    ]) {
      Object.assign(entry, plain, change)
      assert.deepEqual(row(), ordinary)
    }
    Object.assign(entry, plain)
    entry.session._stdinForwardingDisabled = false
    assert.equal(Object.hasOwn(row(), 'plainDockerRecovery'), false)
  })
}

it('keeps the hint out of saved state and does not infer original defaults from older restore data', () => {
  const { entry, manager, row } = fixture(false)
  const stop = new Error('stop before session creation')
  let options
  Object.assign(manager, {
    _history: { getHistory: () => [], getLastIssuedSeq: () => 0, getSeqReservedThrough: () => 0 },
    _continuationSeeds: new Map(), getSessionCost: () => 0,
    _rememberGitBoundary() {},
    _environmentManager: { getContainerInfo: () => ({ containerId: 'bound' }) },
    createSession(input) { options = input; throw stop },
  })
  const saved = manager._serializeSessionEntry('example', entry)
  assert.equal(Object.hasOwn(saved, 'plainDockerRecovery'), false)
  assert.equal(saved.environmentId, null)
  assert.equal(saved.sandbox, false)
  const legacy = { id: saved.id, provider: saved.provider, cwd: saved.cwd, stdinForwardingDisabled: true }
  for (const record of [saved, legacy, { ...saved, environmentId: 'example-env', containerId: 'bound', sandbox: true }]) {
    assert.throws(() => manager._attemptRestoreOne(record, false), err => err === stop)
    assert.equal(options.stdinForwardingDisabled, true)
    assert.equal(options.isRestore, true)
    assert.equal(options.containerId, record.containerId ?? undefined)
    assert.equal(options.environmentId, record.environmentId ?? undefined)
    assert.deepEqual(options.sandbox, record.sandbox ? { enabled: true } : undefined)
    entry._isRestore = options.isRestore
    assert.equal(row().plainDockerRecovery, undefined)
  }
})
