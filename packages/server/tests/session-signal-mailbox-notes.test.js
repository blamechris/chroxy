import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { validateConfig } from '../src/config.js'
import { startSessionSignalRelay } from '../src/notifications/session-signal-relay.js'
import { validateSessionSignalRelayConfig } from '../src/notifications/session-signals-config.js'

const GMAIL = { claudeDelivery: 'gmail', gmailSender: 'relay.fixture@gmail.com', gmailRecipient: 'claude@example.invalid' }
const NOTE = 'codex-indy-1798611045385.json'
const SECOND_NOTE = 'claude-side-projects-1798611045386.json'
const PRIVATE_MARKER = 'UNIQUE_NOTE_BODY_MUST_NEVER_BE_READ_8fa261'
const MTIME = new Date('2026-12-29T12:34:56.000Z')
const SESSION_ID = 'a'.repeat(32)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-mailbox-notes-'))
  const directory = join(root, 'signals')
  const mailbox = join(root, 'claude-side-projects')
  mkdirSync(mailbox)
  const sessionManager = new EventEmitter()
  sessionManager.getSession = () => ({ cwd: root })
  const sends = []
  const warnings = []
  let now = Date.now()
  let relay
  let sender = async (id, signal) => { sends.push({ id, ...signal }); return { outcome: 'accepted' } }
  t.mock.timers.enable({ apis: ['setInterval'] })
  const start = (extra = {}) => {
    relay?.stop()
    relay = startSessionSignalRelay({
      config: { enabled: true, ...GMAIL, watchedMailboxDirs: [mailbox], ...extra }, directory, sessionManager,
      logger: { warn: message => warnings.push(message) }, now: () => now,
      makeGmailSender: () => sender,
      getPushManager: () => assert.fail('mailbox note attempted push'),
    })
    assert.ok(relay)
    return relay
  }
  const tick = async (ms = 30_000) => {
    now += ms
    t.mock.timers.tick(ms)
    await setImmediate()
    await setImmediate()
  }
  const note = (file = NOTE, dir = mailbox) => {
    const path = join(dir, file)
    writeFileSync(path, PRIVATE_MARKER)
    utimesSync(path, MTIME, MTIME)
    return path
  }
  t.after(() => {
    relay?.stop()
    // Restore fixture permissions before cleanup on POSIX.
    for (const file of readdirSync(mailbox)) {
      const path = join(mailbox, file)
      if (lstatSync(path).isFile()) chmodSync(path, 0o600)
    }
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root, mailbox, directory, sends, warnings, start, tick, note, sessionManager,
    setSender: value => { sender = value },
    urgent: () => sessionManager.emit('session_permission_raised', { sessionId: SESSION_ID, requestId: 'fixture-request' }),
    stop: () => relay.stop(),
  }
}

test('first scan silently baselines; a new unreadable note sends metadata once across scans and restart', async (t) => {
  const f = fixture(t)
  f.note()
  f.start()
  await setImmediate()
  assert.deepEqual(f.sends, [])
  const path = f.note(SECOND_NOTE)
  if (process.platform !== 'win32') {
    chmodSync(path, 0o000)
    assert.throws(() => readFileSync(path), { code: 'EACCES' })
  }
  await f.tick()
  assert.equal(f.sends.length, 1)
  const { id, ...payload } = f.sends[0]
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.deepEqual(payload, {
    eventType: 'mailbox-note', noteId: SECOND_NOTE.slice(0, -5),
    sender: 'claude-side-projects', folder: 'claude-side-projects', time: MTIME.toISOString(),
  })
  assert.equal(JSON.stringify(f.sends).includes(PRIVATE_MARKER), false)
  assert.equal(existsSync(join(f.directory, 'codex-indy')), false)
  assert.deepEqual(readdirSync(join(f.directory, 'claude-mail')), [])
  assert.deepEqual(readdirSync(join(f.directory, 'outbox')), [])
  assert.equal(readdirSync(join(f.directory, 'mailbox-notes')).length, 3)
  if (process.platform !== 'win32') assert.equal(lstatSync(join(f.directory, 'mailbox-notes')).mode & 0o777, 0o700)
  await f.tick()
  f.start()
  await setImmediate()
  await f.tick()
  assert.equal(f.sends.length, 1)
})

test('non-note names, directories and symlinks are silently ignored', async (t) => {
  const f = fixture(t)
  f.start()
  await setImmediate()
  for (const file of ['Solace-offline-smoke-test-2026-12-26.md', 'sender-123.json', '-1798611045385.json',
    `${'a'.repeat(65)}-1798611045385.json`, 'sender_unsafe-1798611045385.json', 'sender-1798611045385.json.extra']) f.note(file)
  mkdirSync(join(f.mailbox, NOTE))
  const target = join(f.root, 'target.json')
  writeFileSync(target, PRIVATE_MARKER)
  symlinkSync(target, join(f.mailbox, SECOND_NOTE))
  await f.tick()
  assert.deepEqual(f.sends, [])
  assert.deepEqual(f.warnings, [])
  f.note('A-1798611045387.json')
  await f.tick()
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].sender, 'A')
})

test('scans are limited to thirty seconds and stop cancels scanning', async (t) => {
  const f = fixture(t)
  f.start()
  await setImmediate()
  f.note()
  await f.tick(29_999)
  assert.deepEqual(f.sends, [])
  await f.tick(1)
  assert.equal(f.sends.length, 1)
  f.stop()
  f.note(SECOND_NOTE)
  await f.tick(60_000)
  assert.equal(f.sends.length, 1)
})

test('separate notes do not coalesce and a rejected send retries after restart', async (t) => {
  const f = fixture(t)
  f.start()
  await setImmediate()
  f.setSender(async () => ({ outcome: 'rejected', retryAt: 0 }))
  // Restart to install the failing sender; the baseline remains durable.
  f.start()
  await setImmediate()
  f.note()
  f.note(SECOND_NOTE)
  await f.tick()
  assert.equal(readdirSync(join(f.directory, 'outbox')).length, 2)
  f.setSender(async (id, signal) => { f.sends.push({ id, ...signal }); return { outcome: 'accepted' } })
  f.start()
  await setImmediate()
  assert.deepEqual(f.sends.map(signal => signal.noteId).sort(), [NOTE.slice(0, -5), SECOND_NOTE.slice(0, -5)].sort())
  await f.tick()
  assert.equal(f.sends.length, 2)
})

test('needs-chris takes the available Gmail slot before a pending mailbox note', async (t) => {
  const f = fixture(t)
  const order = []
  f.setSender(async (_id, signal) => {
    if (order.length) return { outcome: 'rate-limited', retryAt: Date.now() + 600_000 }
    order.push(signal.state ?? signal.eventType)
    return { outcome: 'accepted' }
  })
  f.start()
  await setImmediate()
  f.note()
  f.urgent()
  await f.tick()
  assert.deepEqual(order, ['needs-chris'])
  const jobs = readdirSync(join(f.directory, 'outbox')).map(file => JSON.parse(readFileSync(join(f.directory, 'outbox', file))))
  assert.deepEqual(jobs.map(job => job.payload.eventType), ['mailbox-note'])
})

test('an urgent event during note authentication defers the note without dropping it', async (t) => {
  const f = fixture(t)
  const preparing = Promise.withResolvers()
  t.after(() => preparing.resolve())
  let prepared = false
  f.setSender(async (id, signal, { isCurrent }) => {
    if (signal.eventType === 'mailbox-note' && !prepared) {
      prepared = true
      await preparing.promise
    }
    if (!isCurrent()) return { outcome: 'superseded' }
    f.sends.push({ id, ...signal })
    return { outcome: 'accepted' }
  })
  f.start()
  await setImmediate()
  f.note()
  await f.tick()
  assert.equal(prepared, true)
  f.urgent()
  preparing.resolve()
  for (let pass = 0; pass < 3; pass++) await setImmediate()
  assert.deepEqual(f.sends.map(signal => signal.state ?? signal.eventType), ['needs-chris', 'mailbox-note'])
})

test('folder identities separate equal note names and a retargeted alias gets a fresh baseline', async (t) => {
  const f = fixture(t)
  const other = join(f.root, 'other-mailbox')
  const alias = join(f.root, 'watched-alias')
  mkdirSync(other)
  symlinkSync(f.mailbox, alias, 'junction')
  f.start({ watchedMailboxDirs: [alias, other] })
  await setImmediate()
  f.note()
  f.note(NOTE, other)
  await f.tick()
  assert.equal(f.sends.length, 2)
  assert.notEqual(f.sends[0].id, f.sends[1].id)
  rmSync(alias)
  const replacement = join(f.root, 'replacement')
  mkdirSync(replacement)
  f.note(SECOND_NOTE, replacement)
  symlinkSync(replacement, alias, 'junction')
  await f.tick()
  assert.equal(f.sends.length, 2, 'existing notes in the new identity are baselined')
  f.note(NOTE, replacement)
  await f.tick()
  assert.equal(f.sends.length, 3)
})

test('unsafe folder labels use the withheld fallback', async (t) => {
  const f = fixture(t)
  const mailbox = join(f.root, 'folder@unsafe')
  mkdirSync(mailbox)
  f.start({ watchedMailboxDirs: [mailbox] })
  await setImmediate()
  f.note(NOTE, mailbox)
  await f.tick()
  assert.equal(f.sends[0].folder, 'Folder withheld')
})

test('missing folders warn once per retry period and baseline only after recovery', async (t) => {
  const f = fixture(t)
  const mailbox = join(f.root, 'missing')
  f.start({ watchedMailboxDirs: [mailbox] })
  await setImmediate()
  assert.equal(f.warnings.length, 1)
  await f.tick()
  assert.equal(f.warnings.length, 1)
  await f.tick(270_000)
  assert.equal(f.warnings.length, 2)
  mkdirSync(mailbox)
  f.note(NOTE, mailbox)
  await f.tick()
  assert.deepEqual(f.sends, [])
  f.note(SECOND_NOTE, mailbox)
  await f.tick()
  assert.equal(f.sends.length, 1)
})

test('an unreadable folder retries later and does not establish a partial baseline', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t)
  f.note()
  chmodSync(f.mailbox, 0o000)
  try {
    f.start()
    await setImmediate()
    assert.equal(f.warnings.length, 1)
    assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), [])
  } finally {
    chmodSync(f.mailbox, 0o700)
  }
  await f.tick()
  assert.deepEqual(f.sends, [])
  f.note(SECOND_NOTE)
  await f.tick()
  assert.equal(f.sends.length, 1)
})

test('mailbox watching is ignored without Gmail delivery and a valid route', async (t) => {
  const f = fixture(t)
  for (const config of [{ claudeDelivery: 'stub' }, { gmailRecipient: undefined }]) {
    f.start(config)
    await setImmediate()
    f.note()
    await f.tick()
    assert.equal(existsSync(join(f.directory, 'mailbox-notes')), false)
    assert.deepEqual(f.sends, [])
  }
})

test('watcher state overlap disables only that watcher, leaving relay and safe watches active', async (t) => {
  const f = fixture(t)
  f.start({ watchedMailboxDirs: [join(f.directory, 'outbox'), f.mailbox] })
  await setImmediate()
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0], /watcher disabled.*overlaps relay state/)
  f.note()
  f.urgent()
  await f.tick()
  assert.deepEqual(f.sends.map(signal => signal.state ?? signal.eventType), ['needs-chris', 'mailbox-note'])
  assert.equal(f.warnings.length, 1)
})

test('overlap checks include aliases, parent folders and the watcher receipt directory', async (t) => {
  const f = fixture(t)
  const alias = join(f.root, 'state-alias')
  mkdirSync(f.directory)
  symlinkSync(f.directory, alias, 'junction')
  f.start({ watchedMailboxDirs: [join(alias, 'outbox'), f.root, join(f.directory, 'mailbox-notes')] })
  await setImmediate()
  assert.equal(f.warnings.length, 3)
  assert.ok(f.warnings.every(warning => warning.includes('overlaps relay state')))
  assert.equal(existsSync(join(f.directory, 'mailbox-notes')), false)
})

test('newly created watcher state reveals case aliases before scanning', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'CaseProbe'))
  if (!existsSync(join(f.root, 'caseprobe'))) return t.skip('this volume is case-sensitive')
  f.start({ watchedMailboxDirs: [join(f.directory, 'Mailbox-Notes')] })
  await setImmediate()
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0], /watcher disabled.*overlaps relay state/)
  assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), [])
})

test('watchedMailboxDirs validation accepts at most eight absolute paths and rejects invalid settings', (t) => {
  const f = fixture(t)
  const warnings = config => validateConfig({ notifications: { sessionSignals: config } }).warnings
    .filter(warning => warning.includes('sessionSignals'))
  for (const watchedMailboxDirs of [[], [f.mailbox], Array(8).fill(f.mailbox)]) {
    const config = { enabled: true, ...GMAIL, watchedMailboxDirs }
    assert.equal(validateSessionSignalRelayConfig(config), null)
    assert.deepEqual(warnings(config), [])
  }
  for (const watchedMailboxDirs of [['relative'], Array(9).fill(f.mailbox), f.mailbox, {}, null, [1], [f.mailbox + '\0']]) {
    const config = { enabled: true, ...GMAIL, watchedMailboxDirs }
    assert.match(validateSessionSignalRelayConfig(config), /watchedMailboxDirs/)
    assert.equal(warnings(config).length, 1)
  }
})
