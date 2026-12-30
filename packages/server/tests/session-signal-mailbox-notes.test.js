import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createGmailSignalSender, GMAIL_SEND_INTERVAL_MS } from '../src/notifications/gmail-session-signal.js'
import { GMAIL_SEND_SCOPE } from '../src/notifications/gmail-signal-keychain.js'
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
  // A fixed start on a Gmail send-window boundary (10 min), so a rejected
  // send's retry deadline never falls within a test's short ticks (#10194).
  // It is after every note's MTIME, so urgent events stay newer than notes and
  // the priority tests cannot pass on age order alone.
  let now = Date.parse('2026-12-29T13:00:00.000Z')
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
    now: () => now,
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
  await f.tick(5_000)
  assert.deepEqual(f.sends.map(signal => signal.noteId).sort(), [NOTE.slice(0, -5), SECOND_NOTE.slice(0, -5)].sort())
  await f.tick()
  assert.equal(f.sends.length, 2)
})

test('needs-chris takes the available Gmail slot before a pending mailbox note', async (t) => {
  const f = fixture(t)
  const order = []
  f.setSender(async (_id, signal) => {
    if (order.length) return { outcome: 'rate-limited', retryAt: f.now() + 600_000 }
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
  assert.deepEqual(f.sends.map(signal => signal.state ?? signal.eventType), ['needs-chris'])
  assert.equal(jobs(f).length, 1)
  await f.tick(5_000)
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
  await f.tick(5_000)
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
  await f.tick(5_000)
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
  // Windows reports the overlap before the receipt folder is created; elsewhere
  // creating that folder is what reveals the case alias, so it must exist.
  const receipts = join(f.directory, 'mailbox-notes')
  if (process.platform === 'win32' && !existsSync(receipts)) return
  assert.deepEqual(readdirSync(receipts), [])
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

function mockFs(t, method, implementation, target = fs) {
  const mock = t.mock.method(target, method, implementation)
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  return mock
}

function jobs(f) {
  return readdirSync(join(f.directory, 'outbox')).map(file => ({
    file, job: JSON.parse(readFileSync(join(f.directory, 'outbox', file))),
  }))
}

function batchNotes(f, count, dir = f.mailbox) {
  return Array.from({ length: count }, (_, index) => {
    // Ages run opposite filename order between pairs; equal ages still sort
    // by name. Neither a filename-only sort nor enumeration order can pass.
    const number = count - 1 - 2 * Math.floor(index / 2) + index % 2
    const file = `sender-${1798611045400 + number}.json`
    const path = f.note(file, dir)
    const time = new Date(MTIME.getTime() + Math.floor(index / 2) * 1000)
    utimesSync(path, time, time)
    return file.slice(0, -5)
  })
}

test('explicit Gmail rejection keeps a note queued until a later drain accepts it', async (t) => {
  const f = fixture(t)
  let posts = 0
  f.setSender(createGmailSignalSender({
    directory: f.directory, ...GMAIL, now: f.now,
    keychain: { read: async () => ({ account: GMAIL.gmailSender, clientId: 'fixture-client',
      clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh' }) },
    fetchImpl: async url => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', scope: GMAIL_SEND_SCOPE })
      }
      assert.ok(url.startsWith('https://gmail.googleapis.com/'))
      posts++
      return posts === 1 ? Response.json({}, { status: 429 }) : Response.json({ id: 'fixture-accepted' })
    },
  }))
  f.start()
  await setImmediate()
  f.note()
  await f.tick()
  assert.equal(posts, 1)
  const [queued] = jobs(f)
  assert.equal(queued.job.payload.noteId, NOTE.slice(0, -5))
  assert.equal(queued.job.claude, false)
  assert.ok(queued.job.gmailRetryAt > f.now())
  await f.tick(5_000)
  assert.equal(posts, 1)
  await f.tick(GMAIL_SEND_INTERVAL_MS)
  assert.equal(posts, 2)
  assert.deepEqual(jobs(f), [])
  await f.tick(GMAIL_SEND_INTERVAL_MS)
  assert.equal(posts, 2)
})

test('25 notes queue ten per scan by mtime then name without loss or duplicates', async (t) => {
  const f = fixture(t)
  f.setSender(async () => ({ outcome: 'credential-unavailable', retryAt: f.now() + 600_000 }))
  f.start()
  await setImmediate()
  const expected = batchNotes(f, 25)
  const list = fs.readdirSync
  mockFs(t, 'readdirSync', (path, ...args) => {
    const files = list(path, ...args)
    return path === f.mailbox ? files.reverse() : files
  })
  for (const count of [10, 20, 25]) {
    await f.tick()
    assert.equal(jobs(f).length, count)
    assert.equal(readdirSync(join(f.directory, 'mailbox-notes')).length, count + 1)
    assert.deepEqual(jobs(f).sort((a, b) => a.job.queuedAt - b.job.queuedAt).map(({ job }) => job.payload.noteId), expected.slice(0, count))
  }
  f.setSender(async (id, signal) => { f.sends.push({ id, ...signal }); return { outcome: 'accepted' } })
  f.start()
  await setImmediate()
  await f.tick(600_000)
  for (let index = 0; index < 25; index++) await f.tick(5_000)
  assert.deepEqual(f.sends.map(signal => signal.noteId), expected)
  assert.equal(new Set(f.sends.map(signal => signal.id)).size, 25)
  assert.deepEqual(jobs(f), [])
})

test('needs-chris precedes a large backlog and a used slot leaves note jobs unchanged', async (t) => {
  const f = fixture(t)
  const attempts = []
  f.setSender(async (_id, signal) => {
    attempts.push(signal.state ?? signal.eventType)
    return { outcome: 'rate-limited', retryAt: f.now() + 600_000 }
  })
  f.start()
  await setImmediate()
  batchNotes(f, 25)
  for (let index = 0; index < 3; index++) await f.tick()
  assert.equal(jobs(f).length, 25)
  const noteState = jobs(f).map(({ file }) => [file, readFileSync(join(f.directory, 'outbox', file), 'utf8')])
  attempts.length = 0
  const writes = []
  const open = fs.openSync
  mockFs(t, 'openSync', (path, flags, ...args) => {
    if (typeof path === 'string' && path.startsWith(join(f.directory, 'outbox')) && (flags & fs.constants.O_WRONLY)) writes.push(path)
    return open(path, flags, ...args)
  })
  f.urgent()
  await setImmediate()
  await setImmediate()
  assert.deepEqual(attempts, ['needs-chris'])
  for (const [file, contents] of noteState) {
    assert.equal(readFileSync(join(f.directory, 'outbox', file), 'utf8'), contents)
    assert.equal(writes.some(path => path.includes(file)), false)
  }
  await f.tick(5_000)
  const writesBefore = writes.length
  await f.tick(5_000)
  assert.equal(writes.length, writesBefore)
})

test('an unchanged rate-limit result does not flush the pending note again', async (t) => {
  const f = fixture(t)
  f.setSender(async () => ({ outcome: 'rate-limited', retryAt: 0 }))
  f.start()
  await setImmediate()
  f.note()
  await f.tick()
  const writes = []
  const open = fs.openSync
  mockFs(t, 'openSync', (path, flags, ...args) => {
    if (typeof path === 'string' && (flags & fs.constants.O_WRONLY)) writes.push(path)
    return open(path, flags, ...args)
  })
  await f.tick(5_000)
  assert.deepEqual(writes, [])
  assert.equal(jobs(f).length, 1)
})

test('a baselined folder disappearing and returning preserves its baseline and bounds recovery', async (t) => {
  const f = fixture(t)
  f.note()
  f.start()
  await setImmediate()
  const away = join(f.root, 'away')
  renameSync(f.mailbox, away)
  await f.tick()
  const added = batchNotes(f, 25, away)
  renameSync(away, f.mailbox)
  for (const count of [10, 20, 25]) {
    await f.tick()
    assert.equal(readdirSync(join(f.directory, 'mailbox-notes')).length, count + 2)
  }
  for (let index = 0; index < 25; index++) await f.tick(5_000)
  assert.deepEqual(f.sends.map(signal => signal.noteId), added)
  assert.equal(new Set(f.sends.map(signal => signal.id)).size, 25)
})

test('a replacement directory at the watched path cannot inherit its baseline', async (t) => {
  const f = fixture(t)
  f.note()
  f.start()
  await setImmediate()
  const receipts = readdirSync(join(f.directory, 'mailbox-notes'))
  const original = join(f.root, 'original')
  renameSync(f.mailbox, original)
  mkdirSync(f.mailbox)
  f.note(SECOND_NOTE)
  await f.tick()
  await f.tick()
  assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), receipts)
  assert.deepEqual(f.sends, [])
  assert.equal(f.warnings.length, 1)
  rmSync(f.mailbox, { recursive: true })
  renameSync(original, f.mailbox)
  f.note(SECOND_NOTE)
  await f.tick()
  assert.equal(f.sends.length, 1)
})

test('an alias changing during enumeration discards all baseline, receipts and jobs', async (t) => {
  const f = fixture(t)
  const alias = join(f.root, 'alias')
  const other = join(f.root, 'other')
  mkdirSync(other)
  f.note()
  f.note(SECOND_NOTE, other)
  symlinkSync(f.mailbox, alias, 'junction')
  const list = fs.readdirSync
  let swap = true
  mockFs(t, 'readdirSync', (path, ...args) => {
    const files = list(path, ...args)
    if (path === alias && swap) {
      swap = false
      rmSync(alias)
      symlinkSync(other, alias, 'junction')
    }
    return files
  })
  f.start({ watchedMailboxDirs: [alias] })
  await setImmediate()
  assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), [])
  assert.deepEqual(jobs(f), [])
  assert.equal(f.warnings.length, 1)
  await f.tick()
  assert.deepEqual(f.sends, [], 'the other identity gets a separate silent baseline')
  assert.equal(readdirSync(join(f.directory, 'mailbox-notes')).length, 2)
})

test('an overlap created during a later scan disables the watcher before progress', async (t) => {
  const f = fixture(t)
  const alias = join(f.root, 'alias')
  symlinkSync(f.mailbox, alias, 'junction')
  f.start({ watchedMailboxDirs: [alias] })
  await setImmediate()
  f.note()
  const receipts = readdirSync(join(f.directory, 'mailbox-notes'))
  const list = fs.readdirSync
  let swap = true
  const listing = mockFs(t, 'readdirSync', (path, ...args) => {
    const files = list(path, ...args)
    if (path === alias && swap) {
      swap = false
      rmSync(alias)
      symlinkSync(join(f.directory, 'outbox'), alias, 'junction')
    }
    return files
  })
  await f.tick()
  assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), receipts)
  assert.deepEqual(jobs(f), [])
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0], /watcher disabled.*overlaps relay state/)
  rmSync(alias)
  symlinkSync(f.mailbox, alias, 'junction')
  const calls = listing.mock.callCount()
  await f.tick()
  assert.equal(listing.mock.calls.slice(calls).some(call => call.arguments[0] === alias), false)
  assert.equal(f.warnings.length, 1)
})

test('a metadata scan failing midway leaves no partial receipts and retries every note', async (t) => {
  const f = fixture(t)
  f.start()
  await setImmediate()
  f.note()
  f.note(SECOND_NOTE)
  const list = fs.readdirSync
  mockFs(t, 'readdirSync', (path, ...args) => {
    const files = list(path, ...args)
    return path === f.mailbox ? files.sort((a, b) => a === NOTE ? -1 : b === NOTE ? 1 : a.localeCompare(b)) : files
  })
  const stat = fs.lstatSync
  let fail = true
  const arriving = 'sender-1798611045390.json'
  mockFs(t, 'lstatSync', (path, ...args) => {
    if (path === join(f.mailbox, NOTE) && fail) f.note(arriving)
    if (path === join(f.mailbox, SECOND_NOTE) && fail) throw Object.assign(new Error('fixture scan failure'), { code: 'EIO' })
    return stat(path, ...args)
  })
  await f.tick()
  assert.equal(readdirSync(join(f.directory, 'mailbox-notes')).length, 1)
  assert.deepEqual(jobs(f), [])
  assert.deepEqual(f.sends, [])
  fail = false
  await f.tick()
  await f.tick(5_000)
  await f.tick(5_000)
  assert.deepEqual(new Set(f.sends.map(signal => signal.noteId)), new Set([NOTE, SECOND_NOTE, arriving].map(file => file.slice(0, -5))))
})

test('readable notes are never opened through sync, stream or promise read APIs', async (t) => {
  const f = fixture(t)
  const paths = new Set([f.note(), join(f.mailbox, SECOND_NOTE)])
  const accesses = []
  for (const [target, method] of [[fs, 'readFileSync'], [fs, 'openSync'], [fs, 'createReadStream'],
    [fs.promises, 'readFile'], [fs.promises, 'open']]) {
    const original = target[method]
    mockFs(t, method, (...args) => {
      if (paths.has(String(args[0]))) accesses.push(method)
      return original.apply(target, args)
    }, target)
  }
  f.start()
  await setImmediate()
  f.note(SECOND_NOTE)
  await f.tick()
  f.start()
  await setImmediate()
  await f.tick()
  assert.equal(f.sends.length, 1)
  assert.deepEqual(accesses, [])
})

test('directory identity uses exact bigint device and inode values', async (t) => {
  const f = fixture(t)
  const resolved = fs.realpathSync.native(f.mailbox)
  const stat = fs.statSync
  let ino = 2n ** 60n
  let samples = 0
  mockFs(t, 'statSync', (path, options) => {
    const value = stat(path, options)
    // Windows may pass another spelling of the folder (short 8.3 name or case).
    let target = null
    try { target = fs.realpathSync.native(path) } catch { /* not the mailbox */ }
    const same = target !== null && (process.platform === 'win32' ? target.toLowerCase() === resolved.toLowerCase() : target === resolved)
    if (!same || !value.isDirectory()) return value
    assert.equal(options.bigint, true)
    samples++
    return Object.assign(Object.create(value), { ino, dev: 2n ** 61n })
  })
  f.start()
  await setImmediate()
  const receipts = readdirSync(join(f.directory, 'mailbox-notes'))
  f.note()
  ino += 1n // These adjacent file IDs round to the same Number.
  await f.tick()
  assert.ok(samples >= 4)
  assert.deepEqual(readdirSync(join(f.directory, 'mailbox-notes')), receipts)
  assert.deepEqual(f.sends, [])
  assert.equal(f.warnings.length, 1)
})
