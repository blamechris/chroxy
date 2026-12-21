import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { startSessionSignalRelay } from '../src/notifications/session-signal-relay.js'

const SESSION_ID = 'a'.repeat(32)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-signal-relay-'))
  const source = new EventEmitter()
  const entry = { name: 'COPY OF PRIVATE PROMPT', cwd: join(root, 'private-root', 'sample-project') }
  source.getSession = (id) => id === SESSION_ID ? entry : null
  const directory = join(root, 'signals')
  const pushes = []
  const warnings = []
  let pushConfigured = true
  let nextPushResult = true
  let now = Date.now()
  const start = (config = { enabled: true }) => {
    const relay = startSessionSignalRelay({
      config,
      directory,
      sessionManager: source,
      now: () => now,
      getPushManager: () => ({
        hasConfiguredSinks: () => pushConfigured,
        send(...args) { pushes.push(args); return Promise.resolve(nextPushResult) },
      }),
      logger: { warn(message) { warnings.push(message) } },
    })
    if (relay) t.after(() => relay.stop())
    return relay
  }
  const event = (event, data = {}, previousDeclaredStatus) =>
    source.emit('session_event', { sessionId: SESSION_ID, event, data, previousDeclaredStatus })
  const declared = (state, details = {}, previous) => {
    const declaredStatus = { state, updatedAt: now, ...details }
    event('session_status', { declaredStatus }, previous)
    return declaredStatus
  }
  const files = (dir) => existsSync(join(directory, dir)) ? readdirSync(join(directory, dir)) : []
  const records = (dir) => files(dir).map(file => JSON.parse(readFileSync(join(directory, dir, file), 'utf8')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    start, entry, source, event, declared, directory, pushes, warnings, files, records,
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
  f.event('multi_question_intervention', { toolUseId: 'tool-3', reason: 'private' })
  f.declared('blocked', { decision: 'private' })
  assert.equal(f.files('outbox').length, 4)
  assert.deepEqual(f.pushes, [])
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), Array(4).fill('needs-chris'))
  assert.equal(f.pushes.length, 2)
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
  const restore = { sessionId: SESSION_ID, name: 'private', cwd: '/sample-project', errorMessage: 'private' }
  f.source.emit('session_restore_failed', restore)
  assert.equal(f.files('outbox').length, 1)
  first.stop()
  await setImmediate()
  assert.deepEqual(f.files('codex-indy'), [])

  f.start()
  f.source.emit('session_restore_failed', restore)
  await setImmediate()
  assert.deepEqual(f.records('codex-indy').map(x => x.state), ['blocked'])
  assert.equal(f.files('outbox').length, 0)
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
