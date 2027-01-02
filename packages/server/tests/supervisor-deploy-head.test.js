import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DISCOVERY_PROTOCOL } from '../src/discovery-publisher.js'

const head = 'a'.repeat(40)
const target = 'b'.repeat(40)
let failHead, failFloor, failRead, targetProtocol, currentHead, calls
mock.module('../src/git-hardening.js', { namedExports: {
  execFileWithGitConfigSync(_file, args, options) {
    calls.push({ args, options })
    const failure = failRead?.(args)
    if (failure) throw failure
    if (args[0] === 'rev-parse') {
      if (args.includes('--show-toplevel')) return process.cwd()
      if (args.includes('--abbrev-ref')) return 'main'
      if (args.at(-1) === 'HEAD^{commit}') {
        if (failHead) throw new Error('temporary git failure\nlong diagnostic')
        return currentHead
      }
      return target
    }
    if (args[0] === 'tag') return 'known-good-test'
    if (args[0] === 'ls-tree') {
      if (failFloor) throw new Error('read failed')
      return 'packages/server/state-lock-protocol'
    }
    if (args[0] === 'show') return args[1].startsWith(target) ? targetProtocol : '1'
    if (args[0] === 'checkout') return ''
    throw new Error(`Unexpected git call: ${args[0]}`)
  },
} })
const { Supervisor } = await import('../src/supervisor.js')

describe('supervisor deploy HEAD recovery', () => {
  let supervisor, dir, messages
  beforeEach(() => {
    failHead = false
    failFloor = false
    failRead = null
    targetProtocol = '1'
    currentHead = head
    calls = []
    messages = []
    dir = mkdtempSync(join(tmpdir(), 'chroxy-head-'))
    createSupervisor()
  })
  function createSupervisor() {
    supervisor = new Supervisor({ apiToken: 'test-token', knownGoodFile: join(dir, 'known-good-ref') })
    writeFileSync(supervisor._knownGoodFile, target)
    supervisor._log = { info() {}, warn: message => messages.push(message), error: message => messages.push(message) }
    supervisor._fork = () => Object.assign(new EventEmitter(), { send() {}, kill() {} })
    supervisor._preflight = async () => ({ ok: true })
    supervisor._publishDiscovery = () => {}
    supervisor._startStandbyServer = () => {}
    supervisor._stopStandbyServer = () => {}
    supervisor._removeDiscovery = () => {}
    supervisor._exit = code => { supervisor.exitCode = code }
  }
  afterEach(() => {
    clearTimeout(supervisor._restartTimer)
    clearTimeout(supervisor._deployAttempt?.stableTimer)
    rmSync(dir, { recursive: true, force: true })
  })
  function ready() {
    supervisor._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL })
  }
  async function deployAndCrash() {
    await supervisor.restartChild()
    supervisor._child.emit('exit', 0, 'SIGTERM')
    for (let i = 0; i < 3; i++) {
      supervisor.startChild()
      ready()
      supervisor._child.emit('exit', 1, null)
    }
  }

  it('recovers a failed crash-restart capture on that child ready, then rolls back the next deploy', async () => {
    supervisor.startChild()
    ready()
    supervisor._child.emit('exit', 1, null)
    currentHead = 'c'.repeat(40)
    failHead = true
    supervisor.startChild()
    assert.deepEqual(messages.filter(message => message.startsWith("Couldn't read")), [
      "Couldn't read the current version from git (git could not be used here). If this keeps happening, rolling back stays off until Chroxy restarts.",
    ])
    failHead = false
    ready()
    assert.ok(supervisor._rollbackHeads.has(currentHead), 'ready retry must remember the recovered commit')
    await deployAndCrash()
    assert.ok(calls.some(({ args }) => args[0] === 'checkout'), 'recovered capture must allow rollback')
    assert.equal(supervisor._deployAttempt, null)
    assert.equal(supervisor.exitCode, undefined)
  })

  it('refuses rollback when the child ready retry never recovers', async () => {
    supervisor.startChild()
    ready()
    failHead = true
    await deployAndCrash()
    assert.equal(calls.some(({ args }) => args[0] === 'checkout'), false)
    assert.equal(supervisor.exitCode, 1)
    assert.ok(messages.includes(`Can't roll back: git could not confirm that the earlier version is compatible. Chroxy stays on the current version. Check git in ${process.cwd()}, then restart Chroxy or deploy a fixed version.`))
  })

  it('a later fork cannot clear a capture whose child exited before recovery', () => {
    failHead = true
    supervisor.startChild()
    const old = supervisor._child
    old.emit('exit', 1, null)
    failHead = false
    supervisor.startChild()
    ready()
    old.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL })
    assert.equal(supervisor._rollbackToKnownGood(), false)
  })

  it('retries only once on ready, even if the child reports ready twice', () => {
    failHead = true
    supervisor.startChild()
    ready()
    const reads = calls.length
    failHead = false
    ready()
    assert.equal(calls.length, reads, 'ready gets one recovery attempt')
    assert.equal(supervisor._rollbackToKnownGood(), false)
  })

  it('the first child ready can recover the construction capture', () => {
    failHead = true
    createSupervisor()
    failHead = false
    supervisor.startChild()
    ready()
    assert.equal(supervisor._rollbackToKnownGood(), true)
    assert.ok(supervisor._rollbackHeads.has(head))
  })

  it('a later child cannot recover a failed construction capture', () => {
    failHead = true
    createSupervisor()
    failHead = false
    supervisor.startChild()
    supervisor._child.emit('exit', 1, null)
    failHead = false
    supervisor.startChild()
    ready()
    assert.equal(supervisor._rollbackToKnownGood(), false)
  })

  it('the deployed child ready can recover the accepted deploy capture', async () => {
    supervisor.startChild()
    ready()
    failHead = true
    await supervisor.restartChild()
    supervisor._child.emit('exit', 0, 'SIGTERM')
    failHead = false
    supervisor.startChild()
    ready()
    assert.equal(supervisor._rollbackToKnownGood(), true)
  })

  for (const [reason, extra] of [
    ['git exited with 128', { status: 128, stderr: "fatal: bad config value 'example-value'" }],
    ['this folder is not a git repository', { status: 128, stderr: 'fatal: not a git repository: example-value' }],
    ['git does not trust the owner of this folder', { status: 128, stderr: "fatal: detected dubious ownership in repository at 'example-value'" }],
    ['git was not found', { code: 'ENOENT' }],
    ['git took too long', { code: 'ETIMEDOUT' }],
  ]) {
    it(`logs "${reason}" without git's text or command line`, () => {
      for (const wrap of [false, true]) {
        const failure = Object.assign(new Error('Command failed: git -c example.key=example-value rev-parse'), extra)
        failRead = args => args.at(-1) === 'HEAD^{commit}' && (wrap ? new Error('Git config could not be read safely', { cause: failure }) : failure)
        supervisor._rememberDeployHead()
      }
      const expected = `Couldn't read the current version from git (${reason}). If this keeps happening, rolling back stays off until Chroxy restarts.`
      assert.deepEqual(messages, [expected, expected])
    })
  }

  for (const command of ['rev-parse', 'tag']) {
    it(`says git was slow when a ${command} read times out, in the read or in its config check`, () => {
      const slow = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
      for (const failure of [slow, new Error('Git config could not be read safely', { cause: slow })]) {
        failRead = args => args[0] === command && !args.includes('--show-toplevel') && failure
        assert.equal(supervisor._rollbackToKnownGood(), false)
      }
      assert.deepEqual(messages, ['Rollback failed: git took too long', 'Rollback failed: git took too long'])
    })
  }

  it("says changed files block the checkout, without git's text", () => {
    failRead = args => args[0] === 'checkout' && Object.assign(new Error('Command failed: git checkout example-value'), {
      status: 1, stderr: 'error: Your local changes to the following files would be overwritten by checkout:\n\texample-value',
    })
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.deepEqual(messages, ['Rollback failed: changed files in this folder are in the way'])
  })

  it('stops when reading a tag is slow', () => {
    failRead = args => args[0] === 'rev-parse' && args.at(-1) === 'known-good-test^{commit}' &&
      new Error('Git config could not be read safely', { cause: { code: 'ETIMEDOUT' } })
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.deepEqual(messages, ['Rollback failed: git took too long'])
  })

  it('a second accepted deploy keeps the first failed capture for its server to retry', async () => {
    supervisor.startChild()
    ready()
    failHead = true
    await supervisor.restartChild()
    supervisor._draining = false
    await supervisor.restartChild()
    supervisor._child.emit('exit', 0, 'SIGTERM')
    failHead = false
    supervisor.startChild()
    ready()
    assert.equal(supervisor._rollbackHeadUnknown.size, 0)
  })

  it('logs nothing about git when no deploy has recorded a version', () => {
    rmSync(supervisor._knownGoodFile)
    failHead = true
    supervisor.startChild()
    ready()
    assert.deepEqual(messages, [])
  })

  it('limits every git read to five seconds and never cuts off the checkout', () => {
    assert.equal(supervisor._rollbackToKnownGood(), true)
    assert.ok(calls.some(({ args }) => args[0] === 'ls-tree'))
    assert.ok(calls.some(({ args }) => args[0] === 'show'))
    for (const { args, options } of calls) {
      assert.equal(options.timeout, args[0] === 'checkout' ? undefined : 5000, args.join(' '))
    }
  })

  for (const reason of ['cannot-tell', 'target-predates-lock']) {
    it(`explains ${reason} refusal with a recovery action`, () => {
      failFloor = reason === 'cannot-tell'
      targetProtocol = '2'
      assert.equal(supervisor._rollbackToKnownGood(), false)
      const expected = reason === 'cannot-tell'
        ? `Can't roll back: git could not confirm that the earlier version is compatible. Chroxy stays on the current version. Check git in ${process.cwd()}, then restart Chroxy or deploy a fixed version.`
        : "Can't roll back: the earlier version can't safely use this data folder. Deploy a fixed version instead."
      assert.ok(messages.includes(expected))
      assert.equal(calls.some(({ args }) => args[0] === 'checkout'), false)
    })
  }
})
