// Self-contained: the installer copies this file into the user's Codex directory.
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  opendirSync, openSync, readSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'

const NOTICE_FILE = /^[a-f0-9]{64}\.json$/
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,79}$/u
const OPAQUE_LABEL_TOKEN = /(?:^|[ .()])(?:[a-f0-9]{24,}|[a-z0-9_-]{32,})(?=$|[ .()])/i
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const STATES = new Set(['finished', 'blocked', 'needs-chris'])
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_CLOCK_SKEW_MS = 60_000
const MAX_NOTICE_BYTES = 2048
const MAX_SCAN = 4096
const MAX_NOTICES = 8
const SCAN_BUDGET_MS = 250
const SAFE_OPEN = constants.O_NOFOLLOW | constants.O_NONBLOCK

function trusted(stat, uid) {
  return stat.uid === uid && (stat.mode & 0o022) === 0
}

function safeLabel(value) {
  return typeof value === 'string' && LABEL.test(value) && !OPAQUE_LABEL_TOKEN.test(value)
}

function readNotice(path, uid, now) {
  // Avoid opening special files, including FIFOs. Check the opened descriptor
  // too so a replacement between lstat and open cannot redirect the read.
  const before = lstatSync(path)
  if (!before.isFile() || !trusted(before, uid) || before.size > MAX_NOTICE_BYTES) return null
  const fd = openSync(path, constants.O_RDONLY | SAFE_OPEN)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || !trusted(stat, uid) || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size > MAX_NOTICE_BYTES) return null
    const bytes = Buffer.alloc(MAX_NOTICE_BYTES + 1)
    let total = 0
    while (total < bytes.length) {
      const count = readSync(fd, bytes, total, bytes.length - total, total)
      if (count === 0) break
      total += count
    }
    if (total === bytes.length) return null
    const { folder, sessionName, state, time } = JSON.parse(bytes.toString('utf8', 0, total))
    if (!safeLabel(folder) || !safeLabel(sessionName) || !STATES.has(state) ||
        typeof time !== 'string' || !TIMESTAMP.test(time)) return null
    const timestamp = Date.parse(time)
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== time ||
        timestamp < now - MAX_AGE_MS || timestamp > now + MAX_CLOCK_SKEW_MS) return null
    return `${folder} / ${sessionName} | ${state} | ${time}`
  } finally {
    closeSync(fd)
  }
}

function claim(path, claimDirectory) {
  // Exclusive directory creation is the shared claim. A competing reader or
  // replay with the same filename cannot acquire it again. Flush the parent
  // directory before displaying anything so the claim survives a restart.
  mkdirSync(path, { mode: 0o700 })
  flushDirectory(claimDirectory)
}

function flushDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | SAFE_OPEN)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function collectNotices(mailbox) {
  if (!mailbox || !isAbsolute(mailbox) || !process.getuid || !constants.O_NOFOLLOW) return []
  const uid = process.getuid()
  const mailboxStat = lstatSync(mailbox)
  if (!mailboxStat.isDirectory() || !trusted(mailboxStat, uid)) return []

  const claimDirectory = join(mailbox, '.indy-claims')
  try {
    mkdirSync(claimDirectory, { mode: 0o700 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  const claimsStat = lstatSync(claimDirectory)
  if (!claimsStat.isDirectory() || claimsStat.uid !== uid || (claimsStat.mode & 0o077) !== 0) return []

  const notices = []
  const deadline = performance.now() + SCAN_BUDGET_MS
  const now = Date.now()
  const directory = opendirSync(mailbox)
  try {
    for (let scanned = 0; scanned < MAX_SCAN && notices.length < MAX_NOTICES && performance.now() < deadline; scanned++) {
      const entry = directory.readSync()
      if (!entry) break
      if (!entry.isFile() || !NOTICE_FILE.test(entry.name)) continue
      const claimPath = join(claimDirectory, entry.name)
      try {
        if (lstatSync(claimPath, { throwIfNoEntry: false })) continue
        const notice = readNotice(join(mailbox, entry.name), uid, now)
        if (!notice) continue
        claim(claimPath, claimDirectory)
        notices.push(notice)
      } catch {
        // A bad notice or losing a claim race must not hide the next notice.
      }
    }
  } finally {
    directory.closeSync()
  }
  // Also persist the claim directory's own entry in case a different reader
  // created it and exited before flushing the mailbox.
  if (notices.length) flushDirectory(mailbox)
  return notices
}

try {
  const notices = collectNotices(process.argv[2])
  if (notices.length) {
    process.stdout.write(JSON.stringify({ systemMessage: ['Chroxy session notices', ...notices].join('\n') }) + '\n')
  }
} catch {
  // Mailbox problems should leave Codex startup quiet.
}
