import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { startSessionSignalRelay } from '../src/notifications/session-signal-relay.js'
import { PushNotificationHandler } from '../src/server-cli/push-notification-handler.js'

const SESSION_ID = 'a'.repeat(32)
const GMAIL = { claudeDelivery: 'gmail', gmailSender: 'relay.fixture@gmail.com', gmailRecipient: 'claude@example.invalid' }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-signal-relay-'))
  const source = new EventEmitter()
  const entry = { name: 'COPY OF PRIVATE PROMPT', cwd: join(root, 'private-root', 'sample-project') }
  mkdirSync(join(entry.cwd, '.git'), { recursive: true })
  writeFileSync(join(entry.cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const entries = new Map([[SESSION_ID, entry]])
  source.getSession = (id) => entries.get(id) ?? null
  const directory = join(root, 'signals')
  const pushes = []
  const warnings = []
  let pushConfigured = true
  let nextPushResult = true
  let now = Date.now()
  const getPushManager = () => ({
    hasConfiguredSinks: () => pushConfigured,
    send(...args) { pushes.push(args); return Promise.resolve(nextPushResult) },
  })
  const logger = { warn(message) { warnings.push(message) }, debug() {}, info() {}, error() {} }
  const start = (config = { enabled: true }, makeGmailSender) => {
    const relay = startSessionSignalRelay({
      config,
      directory,
      sessionManager: source,
      now: () => now,
      getPushManager,
      makeGmailSender,
      logger,
    })
    if (relay) t.after(() => relay.stop())
    return relay
  }
  const event = (event, data = {}, previousDeclaredStatus, liveDeclaration, sessionId = SESSION_ID) =>
    source.emit('session_event', { sessionId, event, data, previousDeclaredStatus, liveDeclaration })
  const declared = (state, details = {}, previous, sessionId) => {
    const declaredStatus = { state, updatedAt: now, ...details }
    event('session_status', { declaredStatus }, previous, true, sessionId)
    return declaredStatus
  }
  const files = (dir) => existsSync(join(directory, dir)) ? readdirSync(join(directory, dir)) : []
  const records = (dir) => files(dir).map(file => JSON.parse(readFileSync(join(directory, dir, file), 'utf8')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    start, entry, entries, source, event, declared, directory, pushes, warnings, files, records, getPushManager, logger,
    now: () => now,
    advance: ms => { now += ms },
    configurePush: value => { pushConfigured = value },
    setPushResult: value => { nextPushResult = value },
  }
}

test('off by default and invalid settings fail closed before creating files or listeners', (t) => {
  const f = fixture(t)
  for (const config of [{}, { enabled: 'true' }, { enabled: true, indyMailboxDir: 'relative' },
    { enabled: true, gmail: {} }, { enabled: true, shareSessionNames: ['a\nb'] }]) {
    assert.equal(f.start(config), null)
  }
  f.declared('done')
  assert.equal(existsSync(f.directory), false)
  assert.equal(f.source.listenerCount('session_event'), 0)
})

test('explicit transitions reach both local destinations only after a metadata-only outbox write', async (t) => {
  const f = fixture(t)
  f.start()
  for (const event of ['result', 'agent_idle', 'stopped', 'error']) f.event(event, { message: 'private' })
  assert.equal(f.files('outbox').length, 0)
  const done = f.declared('done', { summary: 'private transcript', next: 'private command' })
  f.advance(1)
  f.declared('done', { summary: 'same outcome, new wording' }, done)
  const [job] = f.records('outbox')
  assert.deepEqual(job.payload, {
    sessionName: 'Session aaaaaaaa',
    folder: 'sample-project',
    state: 'finished',
    time: new Date(done.updatedAt).toISOString(),
    sessionId: SESSION_ID,
  })
  assert.deepEqual(f.files('codex-indy'), [])
  assert.deepEqual(f.files('claude-mail'), [])
  assert.deepEqual(f.pushes, [])
  await setImmediate()
  assert.deepEqual(f.records('codex-indy'), [job.payload])
  assert.deepEqual(f.records('claude-mail'), [{ subject: '[Chroxy Session Signal]', body: JSON.stringify(job.payload) }])
  assert.deepEqual(f.files('outbox'), [])
  assert.deepEqual(f.records('completed'), [{}])

  const blocked = f.declared('blocked', { blockedOn: 'private file contents' }, done)
  await setImmediate()
  f.advance(1)
  f.declared('running', {}, blocked)
  f.advance(1)
  f.declared('done', {}, { state: 'running' })
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(event => event.state).sort(), ['blocked', 'finished', 'finished'])
})

test('interventions share a dedupe ID and existing permission and question pushes are reused', async (t) => {
  const f = fixture(t)
  f.start()
  f.event('user_question', { toolUseId: 'tool-1', awaitingPermission: true, questions: ['private'] })
  assert.equal(f.files('outbox').length, 0)
  f.source.emit('session_permission_raised', { sessionId: SESSION_ID, requestId: 'request-1', toolUseId: 'tool-1' })
  f.event('user_question', { toolUseId: 'tool-1', questions: ['private'] })
  f.event('user_question', { toolUseId: 'tool-2', questions: ['private'] })
  const childPrompt = { requestId: 'child-1', input: { command: 'private child' } }
  const descendantPrompt = { requestId: 'child-2', parentToolUseId: 'inner-task', input: { command: 'private descendant' } }
  for (const payload of [childPrompt, descendantPrompt, descendantPrompt]) {
    f.event('agent_event', { type: 'permission_request', parentToolUseId: 'task', payload })
  }
  f.declared('blocked', { decision: 'private' })
  assert.equal(f.files('outbox').length, 5)
  assert.deepEqual(f.pushes, [])
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), Array(5).fill('needs-chris'))
  assert.equal(f.pushes.length, 3)
  assert.ok(f.records('codex-indy').every(notice => !JSON.stringify(notice).includes('private')))
  assert.deepEqual(f.pushes[0], [
    'activity_waiting', 'Input needed', 'A Chroxy session needs your input',
    { sessionId: SESSION_ID, sessionName: 'Session aaaaaaaa', state: 'waiting' },
  ])
})

test('a failed destination retries after restart without replaying successful or ambiguous deliveries', async (t) => {
  const f = fixture(t)
  const mailbox = join(f.directory, 'mailbox')
  const config = { enabled: true, indyMailboxDir: mailbox, shareSessionNames: ['Release prep'] }
  f.entry.name = 'Release prep'
  f.setPushResult(false)
  const initial = f.start(config)
  writeFileSync(mailbox, 'temporarily unavailable')
  const declaration = f.declared('blocked', { decision: 'private' })
  await setImmediate()
  assert.equal(f.files('outbox').length, 1)
  assert.equal(f.files('claude-mail').length, 1)
  assert.equal(f.pushes.length, 1)
  assert.equal(f.records('outbox')[0].attempts, 1)
  initial.stop()

  rmSync(mailbox)
  const beforeBackoff = f.start(config)
  await setImmediate()
  assert.equal(existsSync(mailbox), false)
  beforeBackoff.stop()

  f.advance(5_001)
  f.start(config)
  f.event('session_status', { declaredStatus: declaration })
  await setImmediate()
  const [notification] = f.records('mailbox')
  assert.equal(notification.sessionName, 'Release prep')
  assert.equal(f.files('outbox').length, 0)
  assert.equal(f.files('claude-mail').length, 1)
  assert.equal(f.pushes.length, 1)
  f.event('session_status', { declaredStatus: declaration })
  assert.equal(f.files('outbox').length, 0)
})

test('a crash before the worker runs does not lose the queued signal', async (t) => {
  const f = fixture(t)
  const first = f.start()
  f.declared('done')
  assert.equal(f.files('outbox').length, 1)
  first.stop()
  await setImmediate()
  assert.deepEqual(f.files('codex-indy'), [])

  f.start()
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), ['finished'])
  assert.equal(f.files('outbox').length, 0)
})

test('a new restore failure reaches the outbox, and a reannounced one does not', async (t) => {
  const f = fixture(t)
  f.start()
  const restore = { sessionId: SESSION_ID, name: 'private', cwd: '/sample-project', errorMessage: 'private' }
  f.source.emit('session_restore_failed', restore, '1'.repeat(32))
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), ['blocked'])
  f.source.emit('session_restore_failed', restore, '1'.repeat(32))
  assert.equal(f.files('outbox').length, 0, 'the same incident is already delivered')
  f.source.emit('session_restore_failed', restore, '2'.repeat(32))
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), ['blocked', 'blocked'])
  f.source.emit('session_restore_failed', restore, '3'.repeat(32), { replayed: true })
  await setImmediate()
  assert.equal(f.files('codex-indy').length, 2)
})

test('a decision waits durably for configured push while both local deliveries settle', async (t) => {
  const f = fixture(t)
  f.configurePush(false)
  const first = f.start()
  f.declared('blocked', { decision: 'private' })
  await setImmediate()
  assert.equal(f.files('claude-mail').length, 1)
  assert.equal(f.files('codex-indy').length, 1)
  assert.equal(f.files('outbox').length, 1)
  assert.deepEqual(f.pushes, [])
  first.stop()

  f.configurePush(true)
  f.advance(5_001)
  f.start()
  await setImmediate()
  assert.equal(f.pushes.length, 1)
  assert.equal(f.files('outbox').length, 0)
})

test('paired Claude TUI events produce one ordinary question push and one notice per recipient', async (t) => {
  const f = fixture(t)
  new PushNotificationHandler({
    sessionManager: f.source,
    pushManager: f.getPushManager(),
    logger: f.logger,
  }).start()
  f.start()
  f.event('multi_question_intervention', { toolUseId: 'multi' })
  f.event('user_question', { toolUseId: 'multi', questions: ['private'] })
  await setImmediate()
  assert.equal(f.pushes.length, 1)
  assert.equal(f.files('codex-indy').length, 1)
  assert.equal(f.files('claude-mail').length, 1)
})

test('a replaced decision pings again and a carried decision does not hide completion', async (t) => {
  const f = fixture(t)
  f.start()
  const first = f.declared('blocked', { decision: 'first' })
  f.advance(1)
  const replacement = f.declared('blocked', { decision: 'replacement' }, first)
  f.advance(1)
  f.declared('done', { decision: 'replacement' }, replacement)
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state).sort(), ['finished', 'needs-chris', 'needs-chris'])
  assert.equal(f.pushes.length, 2)
})

test('a nonrecoverable provider error reports one blocker per incident outside startup', async (t) => {
  const f = fixture(t)
  f.start()
  const fatal = { recoverable: false, message: 'private ACP error' }
  f.entry._starting = true
  f.event('error', fatal)
  assert.equal(f.files('outbox').length, 0, 'startup is reported by the session failure event')
  f.entry._starting = false
  f.event('error', { recoverable: true, message: 'temporary' })
  f.event('error', fatal)
  f.event('error', fatal)
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), ['blocked'])
  f.event('ready')
  f.event('error', fatal)
  await setImmediate()
  const notices = f.records('codex-indy')
  assert.deepEqual(notices.map(x => x.state), ['blocked', 'blocked'])
  assert.ok(notices.every(notice => !JSON.stringify(notice).includes('private')))
})

test('Gmail is only for Claude and direct agent delivery and push stay active', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({
    enabled: true,
    ...GMAIL,
    claudeOnly: true,
    agentMailboxDirs: [join(f.directory, 'agent-a'), join(f.directory, 'agent-b')],
  }, (options) => {
    assert.equal(options.gmailSender, GMAIL.gmailSender)
    assert.equal(options.gmailRecipient, GMAIL.gmailRecipient)
    return async (id, signal) => {
      assert.ok(f.files('outbox').includes(`${id}.json`))
      for (const mailbox of ['codex-indy', 'agent-a', 'agent-b']) assert.deepEqual(f.files(mailbox), [`${id}.json`])
      deliveries.push({ id, signal })
      return { outcome: 'accepted' }
    }
  })
  const declaration = f.declared('blocked', { decision: 'private command' })
  assert.equal(deliveries.length, 0)
  await setImmediate()
  assert.equal(deliveries.length, 1)
  assert.deepEqual(deliveries[0].signal, {
    sessionName: 'sample-project aaaaaaaa', project: 'sample-project',
    state: 'needs-chris', time: new Date(declaration.updatedAt).toISOString(),
  })
  assert.equal(f.files('claude-mail').length, 0)
  assert.deepEqual(f.records('agent-a'), f.records('codex-indy'))
  assert.deepEqual(f.records('agent-b'), f.records('codex-indy'))
  assert.equal(f.pushes.length, 1)
  assert.equal(f.files('outbox').length, 0)
})

test('Gmail shares only safe project labels and names with deliberate provenance', async (t) => {
  const f = fixture(t)
  const deliveries = []
  const privateTitle = f.entry.name
  f.start({ enabled: true, ...GMAIL, shareSessionNames: [privateTitle] }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  f.entry.nameOrigin = 'prompt'
  f.declared('done')
  await setImmediate()
  assert.equal(deliveries[0].sessionName, 'sample-project aaaaaaaa')
  assert.equal(deliveries[0].project, 'sample-project')
  f.entry.nameOrigin = 'explicit'
  for (const name of ['Release prep', '/private/path', 'Bearer fixture-secret-value', 'a'.repeat(32), 'word '.repeat(25)]) {
    f.entry.name = name
    f.advance(1)
    f.declared('done')
    await setImmediate()
  }
  assert.deepEqual(deliveries.slice(1).map(signal => signal.sessionName), [
    'Release prep', 'sample-project aaaaaaaa', 'sample-project aaaaaaaa', 'sample-project aaaaaaaa', 'sample-project aaaaaaaa',
  ])
  assert.ok(deliveries.every(signal => Object.keys(signal).sort().join(',') === 'project,sessionName,state,time'))
})

test('Gmail identifies the repository when a session starts in a subdirectory', async (t) => {
  const f = fixture(t)
  const repo = f.entry.cwd
  f.entry.cwd = join(repo, 'internal-folder')
  mkdirSync(f.entry.cwd)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  f.declared('done')
  await setImmediate()
  assert.equal(deliveries[0].project, 'sample-project')
  assert.equal(deliveries[0].sessionName, 'sample-project aaaaaaaa')
  assert.equal(f.records('codex-indy')[0].folder, 'internal-folder')
})

test('Gmail uses a neutral project when the working directory is only scratch space', async (t) => {
  const f = fixture(t)
  f.entry.cwd = dirname(f.entry.cwd)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  f.declared('done')
  await setImmediate()
  assert.equal(deliveries[0].project, 'Project')
  assert.equal(deliveries[0].sessionName, 'Project aaaaaaaa')
  assert.equal(f.records('codex-indy')[0].folder, 'private-root')
})

test('a legacy Gmail job falls back without relaying an unverified title or folder', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL })
  f.declared('done')
  before.stop()
  const [queued] = f.records('outbox')
  delete queued.emailLabels
  queued.payload.sessionName = 'Old prompt preview'
  writeFileSync(join(f.directory, 'outbox', f.files('outbox')[0]), JSON.stringify(queued))
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  await setImmediate()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].project, 'Project')
  assert.equal(deliveries[0].sessionName, 'Project aaaaaaaa')
})

test('a previous boot and a replayed status cannot send old blockers', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL })
  const stale = f.declared('blocked')
  f.event('error', { recoverable: false })
  f.source.emit('session_restore_failed', { sessionId: SESSION_ID, cwd: '/sample-project' }, '1'.repeat(32))
  assert.equal(f.files('outbox').length, 3)
  before.stop()
  f.advance(1)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  f.event('session_status', { declaredStatus: { ...stale, updatedAt: stale.updatedAt + 1 } })
  f.event('session_status', { declaredStatus: { ...stale, updatedAt: stale.updatedAt - 1 } }, undefined, true)
  await setImmediate()
  assert.equal(deliveries.length, 0)
  assert.equal(f.files('codex-indy').length, 0)
  assert.equal(f.files('outbox').length, 0)
  f.advance(1)
  f.declared('blocked', {}, { state: 'running' })
  await setImmediate()
  assert.deepEqual(deliveries.map(signal => signal.state), ['blocked'])
})

test('provider restart or recovery invalidates a blocked declaration still in the outbox', async (t) => {
  const f = fixture(t)
  f.start({ enabled: true, ...GMAIL }, () => async () => assert.fail('stale blocked status reached Gmail'))
  f.declared('blocked')
  f.event('error', { recoverable: false })
  f.event('ready')
  await setImmediate()
  f.advance(1)
  const blocked = f.declared('blocked', {}, { state: 'running' })
  f.declared('running', {}, blocked)
  await setImmediate()
  assert.deepEqual(f.files('codex-indy'), [])
  assert.deepEqual(f.files('outbox'), [])
  assert.equal(f.files('completed').length, 3)
})

test('routine provider ready leaves a live blocked declaration eligible for delivery', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.declared('blocked')
  f.event('ready')
  await setImmediate()
  assert.deepEqual(deliveries, ['blocked'])
})

test('a persistent provider restart invalidates a blocker without a terminal error', async (t) => {
  const f = fixture(t)
  f.start({ enabled: true, ...GMAIL }, () => async () => assert.fail('stale blocker reached Gmail'))
  f.declared('blocked')
  f.event('error', { message: 'Provider exited unexpectedly' })
  f.source.emit('session_provider_restarting', { sessionId: SESSION_ID })
  f.event('ready')
  await setImmediate()
  assert.equal(f.files('outbox').length, 0)
  assert.equal(f.files('completed').length, 1)
  assert.equal(f.files('codex-indy').length, 0)
})

test('a recovered provider and a replacement after restore failure invalidate queued blockers', async (t) => {
  const f = fixture(t)
  const restoredId = 'b'.repeat(32)
  const attempts = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    attempts.push(signal.state)
    return { outcome: 'rate-limited', retryAt: Date.now() + 60000 }
  })
  f.event('error', { recoverable: false })
  f.source.emit('session_restore_failed', { sessionId: restoredId, cwd: '/sample-project' }, '1'.repeat(32))
  await setImmediate()
  assert.deepEqual(attempts, ['blocked', 'blocked'])
  assert.equal(f.files('outbox').length, 2)

  f.event('ready')
  // A replacement can still be warming up when session_created arrives.
  f.source.emit('session_restore_failed', { sessionId: restoredId, cwd: '/sample-project' }, '2'.repeat(32))
  f.entries.set(restoredId, { ...f.entry })
  f.source.emit('session_created', { sessionId: restoredId })
  f.declared('done') // Schedule a drain without waiting for the normal interval.
  await setImmediate()
  assert.deepEqual(attempts, ['blocked', 'blocked', 'finished'])
  assert.equal(f.files('outbox').length, 1)
  assert.equal(f.records('outbox')[0].payload.state, 'finished')
  assert.equal(f.files('completed').length, 3)
})

test('a blocker can be invalidated while the Gmail sender is preparing to send', async (t) => {
  const f = fixture(t)
  const { promise, resolve } = Promise.withResolvers()
  const checks = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, _signal, { isCurrent }) => {
    checks.push(isCurrent())
    await promise
    checks.push(isCurrent())
    return { outcome: 'superseded' }
  })
  f.event('error', { recoverable: false })
  await setImmediate()
  assert.deepEqual(checks, [true])
  f.source.emit('session_created', { sessionId: 'b'.repeat(32) })
  f.source.emit('session_destroyed', { sessionId: SESSION_ID })
  resolve()
  await setImmediate()
  assert.deepEqual(checks, [true, false])
  assert.equal(f.files('outbox').length, 0)
})

test('a failed start remains actionable after teardown of its session', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.event('error', { recoverable: false })
  f.source.emit('session_create_failed', { sessionId: SESSION_ID })
  f.source.emit('session_destroyed', { sessionId: SESSION_ID })
  await setImmediate()
  assert.deepEqual(deliveries, ['blocked'])
})

test('an exhausted provider restart remains actionable after automatic teardown', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.event('respawn_exhausted')
  f.source.emit('session_destroyed', { sessionId: SESSION_ID })
  await setImmediate()
  assert.deepEqual(deliveries, ['blocked'])
})

test('a new failed retry supersedes an earlier restore failure still waiting for delivery', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.sessionName)
    return { outcome: 'accepted' }
  })
  const failure = { sessionId: SESSION_ID, cwd: '/sample-project' }
  f.source.emit('session_restore_failed', { ...failure, name: 'First failure' }, '1'.repeat(32), { nameOrigin: 'explicit' })
  f.source.emit('session_restore_failed', { ...failure, name: 'Latest failure' }, '2'.repeat(32), { nameOrigin: 'explicit' })
  await setImmediate()
  assert.deepEqual(deliveries, ['Latest failure'])
})

test('a pre-opt-in outbox entry stays in the local Claude stub', async (t) => {
  const f = fixture(t)
  const before = f.start()
  f.declared('done')
  before.stop()
  f.start({ enabled: true, ...GMAIL, claudeOnly: true }, () => async () => {
    assert.fail('a stub job must not be sent as real email')
  })
  await setImmediate()
  assert.equal(f.files('claude-mail').length, 1)
  assert.equal(f.files('codex-indy').length, 1)
})

test('missing Gmail settings leave local direct delivery active', async (t) => {
  const f = fixture(t)
  f.start({ enabled: true, claudeDelivery: 'gmail', agentMailboxDirs: [join(f.directory, 'agent-a')] },
    () => assert.fail('unconfigured Gmail transport was created'))
  f.declared('done')
  await setImmediate()
  assert.equal(f.files('codex-indy').length, 1)
  assert.equal(f.files('agent-a').length, 1)
  assert.deepEqual(f.files('claude-mail'), [])
  assert.match(f.warnings[0], /requires an explicit sender and recipient/)
})

test('a mailbox under a filesystem alias cannot overlap relay state that has yet to be created', (t) => {
  const f = fixture(t)
  mkdirSync(f.directory)
  const alias = join(f.directory, '..', 'alias')
  symlinkSync(f.directory, alias, 'junction')
  assert.equal(f.start({ enabled: true, agentMailboxDirs: [join(alias, 'completed')] }), null)
  assert.equal(f.source.listenerCount('session_event'), 0)
  assert.equal(existsSync(join(f.directory, 'completed')), false)
})

test('a new mailbox cannot alias reserved state by case on a case-insensitive volume', (t) => {
  const f = fixture(t)
  mkdirSync(join(f.directory, 'CaseProbe'), { recursive: true })
  if (!existsSync(join(f.directory, 'caseprobe'))) return t.skip('this volume is case-sensitive')
  assert.equal(f.start({ enabled: true, agentMailboxDirs: [join(f.directory, 'Completed')] }), null)
  assert.equal(f.source.listenerCount('session_event'), 0)
  assert.deepEqual(f.files('completed'), [])
})

test('a direct mailbox alias that moves during a run cannot redirect a pending notice', async (t) => {
  const f = fixture(t)
  const original = join(f.directory, '..', 'original')
  const replacement = join(f.directory, '..', 'replacement')
  const alias = join(f.directory, '..', 'alias')
  mkdirSync(original)
  mkdirSync(replacement)
  symlinkSync(original, alias, 'junction')
  f.start({ enabled: true, agentMailboxDirs: [join(alias, 'notices')] })
  f.declared('done')
  rmSync(alias)
  symlinkSync(replacement, alias, 'junction')
  await setImmediate()
  assert.equal(existsSync(join(replacement, 'notices')), false)
  assert.equal(f.files('codex-indy').length, 1)
  assert.equal(f.files('outbox').length, 1)
})

test('changing Claude or agent destinations never redirects a pending notice', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL, agentMailboxDirs: [join(f.directory, 'agent-a')] })
  f.declared('done')
  before.stop()
  f.start({ enabled: true, ...GMAIL, gmailRecipient: 'new-claude@example.invalid', agentMailboxDirs: [join(f.directory, 'agent-b')] },
    () => async () => assert.fail('a pending Gmail notice was redirected'))
  await setImmediate()
  assert.equal(f.files('codex-indy').length, 1)
  assert.deepEqual(f.files('agent-a'), [])
  assert.deepEqual(f.files('agent-b'), [])
  assert.deepEqual(f.files('outbox'), [])
})

test('a changed Indy mailbox is used only by new notices', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, indyMailboxDir: join(f.directory, 'old-indy') })
  f.declared('done')
  before.stop()
  f.start({ enabled: true, indyMailboxDir: join(f.directory, 'new-indy') })
  await setImmediate()
  assert.deepEqual(f.files('old-indy'), [])
  assert.deepEqual(f.files('new-indy'), [])
  assert.equal(f.files('claude-mail').length, 1)
  f.advance(1)
  f.declared('done')
  await setImmediate()
  assert.equal(f.files('new-indy').length, 1)
})

test('old unbound deliveries are never sent when new destinations are configured', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL })
  f.declared('done')
  before.stop()
  const [job] = f.records('outbox')
  delete job.gmailRoute
  delete job.indyRoute
  writeFileSync(join(f.directory, 'outbox', f.files('outbox')[0]), JSON.stringify(job))
  f.start({ enabled: true, ...GMAIL }, () => async () => assert.fail('unbound mail must not be sent'))
  await setImmediate()
  assert.deepEqual(f.files('codex-indy'), [])
  assert.deepEqual(f.files('outbox'), [])
})

test('a Gmail cooldown does not delay a direct retry or replay direct delivery', async (t) => {
  const f = fixture(t)
  const agentPath = join(f.directory, 'agent-a')
  const config = { enabled: true, ...GMAIL, agentMailboxDirs: [agentPath] }
  let calls = 0
  const makeSender = () => async () => { calls++; return { outcome: 'rate-limited', retryAt: Date.now() + 600_000 } }
  const first = f.start(config, makeSender)
  writeFileSync(agentPath, 'temporarily blocked')
  f.declared('done')
  await setImmediate()
  first.stop()
  assert.equal(calls, 1)
  assert.equal(f.files('codex-indy').length, 1)
  rmSync(join(f.directory, 'codex-indy', f.files('codex-indy')[0]))
  rmSync(agentPath)
  f.advance(5_001)
  f.start(config, makeSender)
  await setImmediate()
  assert.equal(f.files('agent-a').length, 1)
  assert.deepEqual(f.files('codex-indy'), [], 'the consumed Indy file was not published twice')
  assert.equal(calls, 1, 'Gmail stayed in its cooldown')
})

test('a pending Gmail request allows later notices and local retries to finish', async (t) => {
  const f = fixture(t)
  const agentPath = join(f.directory, 'agent-a')
  let finishGmail
  const pendingGmail = new Promise(resolve => { finishGmail = resolve })
  const gmailEvents = []
  f.start({ enabled: true, ...GMAIL, agentMailboxDirs: [agentPath] }, () => (id) => {
    gmailEvents.push(id)
    return pendingGmail
  })
  t.after(() => finishGmail({ outcome: 'accepted' }))
  writeFileSync(agentPath, 'temporarily blocked')
  f.declared('done')
  await setImmediate()
  assert.equal(gmailEvents.length, 1)
  const first = `${gmailEvents[0]}.json`
  assert.deepEqual(f.files('codex-indy'), [first])

  rmSync(agentPath)
  f.advance(5_001)
  f.declared('blocked', { decision: 'private decision' })
  await setImmediate()
  assert.equal(f.files('codex-indy').length, 2)
  assert.deepEqual(f.files('agent-a'), f.files('codex-indy'))
  assert.equal(f.pushes.length, 1)
  assert.equal(gmailEvents.length, 1)

  finishGmail({ outcome: 'accepted' })
  await setImmediate()
  assert.deepEqual(f.files('completed'), [first], 'mail completion retained the local progress saved during the request')
  assert.equal(f.files('outbox').length, 1)
})

test('Gmail uses the existing single slot for the most urgent eligible session', async (t) => {
  const f = fixture(t)
  const blockedId = 'b'.repeat(32)
  const urgentId = 'c'.repeat(32)
  for (const id of [blockedId, urgentId]) f.entries.set(id, { ...f.entry })
  const deliveries = []
  let slotUsed = false
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    if (slotUsed) return { outcome: 'rate-limited', retryAt: 0 }
    slotUsed = true
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  const done = f.declared('done')
  const blocked = f.declared('blocked', {}, undefined, blockedId)
  f.declared('blocked', { decision: 'A fixture decision' }, undefined, urgentId)
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris'])

  slotUsed = false
  f.declared('blocked', blocked, undefined, blockedId)
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris', 'blocked'])
  slotUsed = false
  f.declared('done', done)
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris', 'blocked', 'finished'])
  assert.equal(f.files('outbox').length, 0)
})

test('the newest queued email for a session wins after restart, including tied event times', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL })
  f.declared('blocked', { decision: 'Prior decision' })
  f.declared('done')
  before.stop()
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  await setImmediate()
  assert.deepEqual(deliveries, ['finished'])
  assert.deepEqual(f.records('codex-indy').map(notice => notice.state).sort(), ['finished', 'needs-chris'])
  assert.equal(f.pushes.length, 1)
  assert.equal(f.files('outbox').length, 0)
})

test('a done declaration with a new decision retains the urgent email', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.declared('done', { decision: 'A pending fixture decision' })
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris'])
  assert.deepEqual(f.records('codex-indy').map(notice => notice.state).sort(), ['finished', 'needs-chris'])
  assert.equal(f.pushes.length, 1)
  assert.equal(f.files('outbox').length, 0)
})

test('an expired blocker still supersedes older queued email at boot', async (t) => {
  const f = fixture(t)
  const before = f.start({ enabled: true, ...GMAIL })
  const first = f.declared('done')
  f.advance(1)
  f.declared('blocked', {}, first)
  before.stop()
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  await setImmediate()
  assert.deepEqual(deliveries, [])
  assert.deepEqual(f.records('codex-indy').map(notice => notice.state), ['finished'])
  assert.equal(f.files('completed').length, 2)
  assert.equal(f.files('outbox').length, 0)
})

test('a newer email supersedes a matching session while the older Gmail attempt prepares', async (t) => {
  const f = fixture(t)
  const preparing = Promise.withResolvers()
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal, { isCurrent }) => {
    if (signal.state === 'finished') await preparing.promise
    if (!isCurrent()) return { outcome: 'superseded' }
    deliveries.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.declared('done')
  await setImmediate()
  f.advance(1)
  const newer = f.declared('blocked', { decision: 'Fixture decision' })
  await setImmediate()
  preparing.resolve()
  await setImmediate()
  assert.deepEqual(deliveries, [])
  f.declared('blocked', newer)
  await setImmediate()
  assert.deepEqual(deliveries, ['needs-chris'])
  assert.equal(f.files('outbox').length, 0)
})

test('an urgent notice queued during routine authentication gets the available send slot', async (t) => {
  const f = fixture(t)
  const urgentId = 'b'.repeat(32)
  f.entries.set(urgentId, { ...f.entry })
  const preparing = Promise.withResolvers()
  const sent = []
  const preparingStates = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal, { isCurrent }) => {
    preparingStates.push(signal.state)
    if (signal.state === 'finished') await preparing.promise
    if (!isCurrent()) return { outcome: 'superseded' }
    if (sent.length) return { outcome: 'rate-limited', retryAt: Date.now() + 600_000 }
    sent.push(signal.state)
    return { outcome: 'accepted' }
  })
  f.declared('done')
  await setImmediate()
  assert.deepEqual(preparingStates, ['finished'])
  f.declared('blocked', { decision: 'A fixture decision' }, undefined, urgentId)
  preparing.resolve()
  await setImmediate()
  await setImmediate()
  assert.deepEqual(sent, ['needs-chris'])
  assert.equal(f.records('outbox')[0].payload.state, 'finished')
})

test('a retry becoming eligible during authentication gets the next window before routine mail', async (t) => {
  const f = fixture(t)
  const urgentId = 'b'.repeat(32)
  f.entries.set(urgentId, { ...f.entry })
  const nextWindow = f.now() + 100
  const preparing = Promise.withResolvers()
  const wentToGmail = []
  const attempts = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal, { isCurrent }) => {
    attempts.push(signal.state)
    if (signal.state === 'finished') await preparing.promise
    if (!isCurrent(f.now())) return { outcome: 'superseded' }
    if (f.now() < nextWindow || wentToGmail.length) return { outcome: 'rate-limited', retryAt: nextWindow + (wentToGmail.length ? 600_000 : 0) }
    wentToGmail.push(signal.state)
    return { outcome: 'accepted' }
  })
  const urgent = f.declared('blocked', { decision: 'A fixture decision' }, undefined, urgentId)
  await setImmediate()
  assert.deepEqual(attempts, ['needs-chris'])
  f.declared('done')
  f.declared('blocked', urgent, undefined, urgentId)
  await setImmediate()
  assert.deepEqual(attempts, ['needs-chris', 'finished'])
  f.advance(100)
  preparing.resolve()
  await setImmediate()
  await setImmediate()
  assert.deepEqual(wentToGmail, ['needs-chris'])
  assert.equal(f.records('outbox')[0].payload.state, 'finished')
})

test('an overdue urgent send failure does not spin an immediate retry loop', async (t) => {
  const f = fixture(t)
  const urgentId = 'b'.repeat(32)
  f.entries.set(urgentId, { ...f.entry })
  const retryAt = f.now() + 100
  const attempts = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    attempts.push(signal.state)
    if (signal.state === 'finished') return { outcome: 'accepted' }
    if (f.now() < retryAt) return { outcome: 'rate-limited', retryAt }
    throw new Error('Simulated send-slot file failure')
  })
  f.declared('blocked', { decision: 'A fixture decision' }, undefined, urgentId)
  await setImmediate()
  f.advance(100)
  f.declared('done')
  for (let pass = 0; pass < 3; pass++) await setImmediate()
  assert.deepEqual(attempts, ['needs-chris', 'needs-chris', 'finished'])
  assert.deepEqual(f.records('outbox').map(job => job.payload.state), ['needs-chris'])
})


test('declared task and takeover names retain the existing Gmail fallback', async (t) => {
  const f = fixture(t)
  const deliveries = []
  f.start({ enabled: true, ...GMAIL }, () => async (_id, signal) => {
    deliveries.push(signal)
    return { outcome: 'accepted' }
  })
  for (const origin of ['declared', 'future', undefined, 'explicit', 'project']) {
    f.entry.nameOrigin = origin
    f.entry.name = 'Release work'
    f.advance(1)
    f.declared('done')
    await setImmediate()
  }
  assert.deepEqual(deliveries.map(signal => signal.sessionName), [
    'sample-project aaaaaaaa', 'sample-project aaaaaaaa', 'sample-project aaaaaaaa', 'Release work', 'Release work',
  ])
})
