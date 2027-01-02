/** Offline, bounded read of the existing agent-audit records, oldest to newest. */
import { constants } from 'node:fs'
import { open, stat as statPath } from 'node:fs/promises'
import { stripVTControlCharacters } from 'node:util'
import { auditLogPaths } from './logger.js'

export const PRINCIPAL_LOG_DEFAULT_LIMIT = 50
export const PRINCIPAL_LOG_MAX_LIMIT = 1000
const READ_BYTES = 64 * 1024
const MAX_LINE_BYTES = 128 * 1024
const SNAPSHOT_ATTEMPTS = 3
const STRING_FIELDS = ['ts', 'principalId', 'label', 'action', 'requestType', 'sessionId', 'requestId', 'leaseId', 'result', 'reason', 'sha256']
const NUMBER_FIELDS = ['gen', 'count', 'length']

/** One printable line or field, including C1 and Unicode formatting controls. */
export function printableAuditField(value) {
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
}

/** null is a damaged line, undefined an unrelated valid audit record. */
function parseLine(line) {
  let message
  let timestamp
  try {
    if (line.startsWith('{')) {
      const outer = JSON.parse(line)
      if (outer.level !== 'audit' || outer.component !== 'agent-audit') return undefined
      message = outer.msg
      timestamp = outer.ts
    } else {
      const match = /^(\S+) \[AUDIT\] \[([^\]]+)\] ([\s\S]*)$/.exec(line)
      if (!match) return null
      if (match[2] !== 'agent-audit') return undefined
      timestamp = match[1]
      message = match[3]
    }
    const match = /^(attempt|outcome) (\{[\s\S]*\})$/.exec(message)
    if (!match) return null
    const fields = JSON.parse(match[2])
    const overflow = match[1] === 'outcome' && fields.action === 'refusal_overflow'
      && fields.result === undefined && Number.isSafeInteger(fields.count) && fields.count >= 0
    if (typeof fields.action !== 'string' || (typeof fields.result !== 'string' && !overflow)) return null
    const record = { kind: match[1] }
    for (const key of STRING_FIELDS) {
      const value = fields[key] ?? (key === 'ts' ? timestamp : undefined)
      if (typeof value === 'string') record[key] = printableAuditField(value).slice(0, 256)
    }
    for (const key of NUMBER_FIELDS) {
      if (Number.isSafeInteger(fields[key]) && fields[key] >= 0) record[key] = fields[key]
    }
    if (typeof fields.collapsed === 'boolean') record.collapsed = fields.collapsed
    const allAgents = fields.principalId === undefined && fields.label === undefined
      && ['disable', 'enable', 'refusal_overflow'].includes(fields.action)
    if (allAgents) record.label = '(all agents)'
    // Select using original values, independently of clipping and terminal projection.
    return { record, label: fields.label, principalId: fields.principalId, allAgents }
  } catch { return null }
}

async function closeSnapshot(files) {
  await Promise.allSettled(files.filter((entry) => entry.file).map((entry) => entry.file.close()))
}

/** Pin a coherent rotation set before scanning. Renames during capture retry, bounded. */
async function captureSnapshot(paths) {
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    const files = []
    let retained = false
    try {
      for (const path of paths) {
        const entry = { path, file: null, stat: null }
        files.push(entry)
        try { entry.file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0)) } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
        entry.stat = await entry.file.stat({ bigint: true })
        if (!entry.stat.isFile()) throw new Error('Audit log is not a regular file')
      }
      const current = await Promise.all(files.map(async ({ path }) => {
        try { return await statPath(path, { bigint: true }) } catch (error) {
          if (error.code === 'ENOENT') return null
          throw error
        }
      }))
      const stable = files.every(({ stat }, i) => stat === null ? current[i] === null
        : current[i] !== null && stat.dev === current[i].dev && stat.ino === current[i].ino)
      if (stable) {
        retained = true
        return files.filter((entry) => entry.file)
      }
    } finally { if (!retained) await closeSnapshot(files) }
  }
  throw new Error('Audit log changed during capture; retry the command')
}

/** A bounded line buffer over an open file; appends do not extend the snapshot. */
async function* boundedLines({ file, stat }) {
  const size = Number(stat.size)
  if (!Number.isSafeInteger(size)) throw new Error('Audit log size cannot be read')
  const buffer = Buffer.alloc(READ_BYTES)
  let parts = []
  let length = 0
  let oversized = false
  for (let position = 0; position < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(READ_BYTES, size - position), position)
    if (bytesRead === 0) break
    position += bytesRead
    let start = 0
    while (start < bytesRead) {
      const newline = buffer.indexOf(10, start)
      const end = newline >= 0 && newline < bytesRead ? newline : bytesRead
      if (!oversized) {
        length += end - start
        if (length > MAX_LINE_BYTES) { oversized = true; parts = [] }
        else parts.push(Buffer.from(buffer.subarray(start, end)))
      }
      if (end === bytesRead) break
      yield oversized ? null : Buffer.concat(parts, length).toString('utf8').replace(/\r$/, '')
      parts = []
      length = 0
      oversized = false
      start = end + 1
    }
  }
  if (oversized || length > 0) yield oversized ? null : Buffer.concat(parts, length).toString('utf8').replace(/\r$/, '')
}

/** Bounded ring: at most `limit` projected records plus one bounded input line. */
export async function readPrincipalAuditLog({ label, limit = PRINCIPAL_LOG_DEFAULT_LIMIT, logDir } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PRINCIPAL_LOG_MAX_LIMIT) throw new RangeError('Invalid agent log limit')
  const ring = new Array(limit)
  let total = 0
  let skippedLines = 0
  let matchedPrincipalId = false
  const snapshot = await captureSnapshot(auditLogPaths(logDir))
  try {
    for (const file of snapshot) {
      for await (const line of boundedLines(file)) {
        if (line === '') continue
        const parsed = line === null ? null : parseLine(line)
        if (parsed === null) { skippedLines++; continue }
        if (parsed === undefined || (label !== undefined && parsed.label !== label && parsed.principalId !== label && !parsed.allAgents)) continue
        if (label !== undefined && parsed.principalId === label) matchedPrincipalId = true
        ring[total % limit] = parsed.record
        total++
      }
    }
  } finally { await closeSnapshot(snapshot) }
  const count = Math.min(total, limit)
  const start = total > limit ? total % limit : 0
  return { records: Array.from({ length: count }, (_, i) => ring[(start + i) % limit]), skippedLines, matchedPrincipalId, hasLogFiles: snapshot.length > 0 }
}
