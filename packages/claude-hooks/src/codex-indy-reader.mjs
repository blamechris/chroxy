// Self-contained: the installer copies this file into the user's Codex directory.
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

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

function requireDenyOnlyAcl(paths) {
  if (process.platform !== 'darwin' || !paths.length) return
  // Darwin can grant access independently of POSIX mode bits. Print the ACL
  // for each entry itself (-d), escaping filenames so they cannot produce
  // fake ACL lines (-b). A deny-only ACL cannot grant any additional access.
  const lines = execFileSync('/bin/ls', ['-dlebn', ...paths], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 250, maxBuffer: 256 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (/^[ \t]*\d+:[^\r\n]*[ \t]allow[ \t]/m.test(lines)) {
    throw new Error('Indy requires directories and files protected from other local writers (macOS ACL grants access)')
  }
}

/**
 * Walk original and symlink target paths from trusted parents. Root-owned
 * sticky ancestors such as /private/tmp cannot let another user replace a
 * root-owned or current-user-owned child. The caller still owns the leaf.
 */
export function trustedIndyPath(path, { file = false, allowMissing = false, allowLeafLink = false } = {}) {
  const uid = process.getuid()
  const inspected = new Set()
  function inspect(candidate, leaf, links) {
    const parent = dirname(candidate)
    const effective = parent === candidate ? candidate : join(inspect(parent, false, links), basename(candidate))
    const stat = lstatSync(effective, { throwIfNoEntry: false })
    if (!stat && allowMissing) return effective
    const unsafe = () => new Error('Indy requires directories and files protected from other local writers')
    if (!stat || (stat.uid !== uid && stat.uid !== 0)) throw unsafe()
    inspected.add(effective)
    if (stat.isSymbolicLink()) {
      if ((leaf && !allowLeafLink) || links >= 40) throw unsafe()
      const target = inspect(resolve(dirname(effective), readlinkSync(effective)), leaf, links + 1)
      // Confirm the OS resolves the same target even for links whose text
      // uses traversal components.
      if (realpathSync.native(effective) !== realpathSync.native(target)) throw unsafe()
      return target
    }
    if (leaf) {
      if (!trusted(stat, uid) || (file ? !stat.isFile() : !stat.isDirectory())) throw unsafe()
    } else {
      const rootSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0
      if (!stat.isDirectory() || ((stat.mode & 0o022) !== 0 && !rootSticky)) throw unsafe()
    }
    return effective
  }
  const effective = inspect(resolve(path), true, 0)
  requireDenyOnlyAcl([...inspected])
  return effective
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
    requireDenyOnlyAcl([path])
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

function readCursor(path, uid) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || !trusted(stat, uid) || stat.size !== 69) return ''
    requireDenyOnlyAcl([path])
    const fd = openSync(path, constants.O_RDONLY | SAFE_OPEN)
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || !trusted(opened, uid) || opened.dev !== stat.dev || opened.ino !== stat.ino) return ''
      const bytes = Buffer.alloc(70)
      const count = readSync(fd, bytes, 0, bytes.length, 0)
      const key = bytes.toString('utf8', 0, count)
      return NOTICE_FILE.test(key) ? key : ''
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

function saveCursor(path, key) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, key, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally {
    try { unlinkSync(temp) } catch { /* Already renamed, or creation failed. */ }
  }
}

function collectNotices(mailbox) {
  if (!mailbox || !isAbsolute(mailbox) || !process.getuid || !constants.O_NOFOLLOW) return []
  const uid = process.getuid()
  mailbox = trustedIndyPath(mailbox)

  const claimDirectory = join(mailbox, '.indy-claims')
  try {
    mkdirSync(claimDirectory, { mode: 0o700 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  const claimsStat = lstatSync(claimDirectory)
  if (!claimsStat.isDirectory() || claimsStat.uid !== uid || (claimsStat.mode & 0o077) !== 0) return []
  requireDenyOnlyAcl([claimDirectory])

  const notices = []
  const deadline = performance.now() + SCAN_BUDGET_MS
  const now = Date.now()
  // Listing names is cheap compared to reading notice files. A persistent
  // cursor lets later startups work through large retained mailboxes in order.
  const keys = readdirSync(mailbox).filter((name) => NOTICE_FILE.test(name)).sort()
  const cursorPath = join(claimDirectory, '.scan-cursor')
  const cursor = readCursor(cursorPath, uid)
  const first = keys.findIndex((key) => key > cursor)
  const start = first < 0 ? 0 : first
  let last
  for (let scanned = 0; scanned < Math.min(MAX_SCAN, keys.length) &&
      notices.length < MAX_NOTICES && (scanned === 0 || performance.now() < deadline); scanned++) {
    const key = keys[(start + scanned) % keys.length]
    last = key
    const claimPath = join(claimDirectory, key)
    try {
      if (lstatSync(claimPath, { throwIfNoEntry: false })) continue
      const notice = readNotice(join(mailbox, key), uid, now)
      if (!notice) continue
      claim(claimPath, claimDirectory)
      notices.push(notice)
    } catch {
      // A bad notice or losing a claim race must not hide the next notice.
    }
  }
  if (last && last !== cursor) {
    try { saveCursor(cursorPath, last) } catch { /* Try again on a later startup. */ }
  }
  // Also persist the claim directory's own entry in case a different reader
  // created it and exited before flushing the mailbox.
  if (notices.length) flushDirectory(mailbox)
  return notices
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const notices = collectNotices(process.argv[2])
    if (notices.length) {
      process.stdout.write(JSON.stringify({ systemMessage: ['Chroxy session notices', ...notices].join('\n') }) + '\n')
    }
  } catch {
    // Mailbox problems should leave Codex startup quiet.
  }
}
