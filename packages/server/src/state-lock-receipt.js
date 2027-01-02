import * as fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readBoundedJson, writeFileAtomic } from './utils/small-file.js'
import { probePidLiveness, PID_ALIVE, PID_DEAD } from './utils/pid-liveness.js'

const RECEIPT_NAME = /^state-lock-waiting\.([1-9][0-9]*)\.json$/
const COMMIT = /^[a-f0-9]{40}$/i
const KINDS = new Set(['contended', 'unsupported', 'error'])
const isIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

function receiptNames(dir, files) {
  try { return files.readdirSync(dir).filter(name => RECEIPT_NAME.test(name)) } catch { return [] }
}

// A receipt describes a waiter, never the owner of the data folder. Refs #10318.
export function readStateLockWaiting(dir, { files = fs, now = Date.now(), probe = probePidLiveness } = {}) {
  for (const name of receiptNames(dir, files).sort()) {
    const pid = Number(RECEIPT_NAME.exec(name)[1])
    if (!Number.isSafeInteger(pid) || probe(pid) !== PID_ALIVE) continue
    const read = readBoundedJson(join(dir, name), { fs: files })
    if (read.state !== 'ok') continue
    const r = read.value
    if (r.pid !== pid || !(r.commit === null || (typeof r.commit === 'string' && COMMIT.test(r.commit)))
      || !KINDS.has(r.kind) || !isIso(r.startedAt) || !isIso(r.updatedAt)
      || typeof r.instance !== 'string' || !r.instance) continue
    const start = Date.parse(r.startedAt), update = Date.parse(r.updatedAt)
    if (start > update || update > now || now - update >= 90000) continue
    return { pid, kind: r.kind, since: r.startedAt }
  }
  return null
}

// Start this when waiting begins; remove it when acquisition finishes.
// Server startup will call this only when lock acquisition is wired in B2c.
export function createStateLockReceipt({
  dir, kind, pid = process.pid, commit = process.env.DAEMON_COMMIT,
  now = Date.now, files = fs, probe = probePidLiveness, log = console,
  lifecycle = process, setTimer = setTimeout, clearTimer = clearTimeout,
  setRefresh = setInterval, clearRefresh = clearInterval,
}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !KINDS.has(kind)) throw new TypeError('Invalid waiting receipt')
  for (const name of receiptNames(dir, files)) {
    const oldPid = Number(RECEIPT_NAME.exec(name)[1])
    if (probe(oldPid) === PID_DEAD) {
      try { files.unlinkSync(join(dir, name)) } catch { /* already gone or not removable */ }
    }
  }
  const file = join(dir, `state-lock-waiting.${pid}.json`)
  const startedAt = new Date(now()).toISOString()
  const instance = randomUUID()
  const savedCommit = typeof commit === 'string' && COMMIT.test(commit) ? commit : null
  let first, refresh, removed = false, warned = false
  const write = () => {
    try {
      writeFileAtomic(file, JSON.stringify({ pid, commit: savedCommit, kind, startedAt, updatedAt: new Date(now()).toISOString(), instance }), { fs: files })
    } catch {
      if (!warned) { warned = true; log.warn('Could not write the data-folder waiting receipt; continuing to wait.') }
    }
  }
  const begin = () => {
    write()
    refresh = setRefresh(write, 30000)
    refresh?.unref?.()
  }
  const remove = () => {
    if (removed) return
    removed = true
    clearTimer(first)
    clearRefresh(refresh)
    lifecycle.removeListener('exit', remove)
    try { files.unlinkSync(file) } catch { /* absent or not removable */ }
  }
  lifecycle.on('exit', remove)
  if (kind === 'contended') {
    first = setTimer(begin, 5000)
    first?.unref?.()
  } else begin()
  return {
    update(nextKind) {
      if (!KINDS.has(nextKind)) throw new TypeError('Invalid waiting receipt kind')
      if (removed || nextKind === kind) return
      kind = nextKind
      clearTimer(first)
      clearRefresh(refresh)
      begin()
    },
    remove,
  }
}
