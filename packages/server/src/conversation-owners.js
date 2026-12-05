/**
 * Who else has a Claude conversation open (#9527).
 *
 * Taking over a conversation another app started means resuming it in a
 * Chroxy-owned session. Two processes appending to one transcript corrupt it
 * for both, so the takeover is refused while a live process still holds the
 * conversation.
 *
 * The signal is Claude Code's own registry of live processes: one
 * `<pid>.json` file per running `claude`, under `<claude config dir>/sessions`,
 * naming the conversation it is writing (`sessionId`) and the host that started
 * it (`entrypoint`: `claude-desktop`, `cli`, `sdk-ts`, ...). Neither the process
 * argv nor an open file handle carries the conversation id, so this registry is
 * the only place it can be read.
 *
 * The registry is not a documented interface. This reader is deliberately
 * different from the freshness adapter over the same directory
 * (freshness/session-registry-adapter.js), which grades activity evidence and
 * reads any unknown shape as an error for the whole registry. Here the question
 * is narrower — does a LIVE process hold THIS conversation — and the answer must
 * fail safe:
 *
 *   - a row whose process is gone is ignored (a crashed `claude` leaves its
 *     file behind);
 *   - a row of a live process that cannot be read, or that has a shape this
 *     module does not know, makes the answer `unknown`, never `free`, because
 *     that process could be the one writing this conversation;
 *   - a missing registry directory is `free`: no `claude` has ever run here;
 *   - any other failure to list the directory is `unknown`.
 *
 * Limits, inherent to the registry:
 *   - it is read from THIS daemon's Claude config dir. A `claude` started with
 *     a different `CLAUDE_CONFIG_DIR` registers elsewhere and is not seen; its
 *     conversations are also stored elsewhere, so they are not listed here
 *     either, but an id resumed by hand would not be protected;
 *   - a process that switches conversation (`/clear`, a fork) is seen under the
 *     new id only once `claude` rewrites its row;
 *   - the check is a snapshot: a `claude` that opens the conversation after it
 *     and before the takeover's own process has started is not seen;
 *   - `claude` processes inside containers register in the container's config
 *     dir, not this one.
 *
 * Read-only: the directory is listed and `<digits>.json` files are read. Nothing
 * is written, locked, renamed or deleted, and every other file (the `.key`
 * files beside the rows among them) is never opened.
 */

import fs from 'node:fs'
import path from 'node:path'
import { claudeConfigDir } from './utils/claude-config-dir.js'

const ROW_FILE_RE = /^([0-9]{1,10})\.json$/
const MAX_ROWS = 2000
const MAX_ROW_BYTES = 64 * 1024
const ENTRYPOINT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** The registry directory, resolved the way `claude` resolves it. */
export function claudeSessionRegistryDir(env = process.env) {
  return path.join(claudeConfigDir(env), 'sessions')
}

/** Is process `pid` alive? EPERM means it exists under another user. */
export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** The host an entrypoint names, or `other`. The raw string is never returned. */
function hostOf(entrypoint) {
  return typeof entrypoint === 'string' && ENTRYPOINT_RE.test(entrypoint) ? entrypoint : 'other'
}

/**
 * Snapshot the live holders in the registry.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]                 registry directory (default: claude's)
 * @param {(pid: number) => boolean} [opts.isAlive]
 * @param {number} [opts.maxRows]            refuse more live rows than this
 * @returns {{ ok: true, holders: Map<string, { pid: number, host: string }> } |   (keys lowercased)
 *           { ok: false, reason: string }}
 */
export function readLiveClaudeHolders({ dir = claudeSessionRegistryDir(), isAlive = isPidAlive, maxRows = MAX_ROWS } = {}) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, holders: new Map() }
    return { ok: false, reason: `the Claude session registry could not be listed (${err?.code || 'error'})` }
  }
  const rows = []
  for (const e of entries) {
    const m = ROW_FILE_RE.exec(e.name)
    // Rows a crashed `claude` left behind do not count toward the cap.
    if (m && isAlive(Number(m[1]))) rows.push({ name: e.name, pid: Number(m[1]), isFile: e.isFile() })
  }
  if (rows.length > maxRows) return { ok: false, reason: 'the Claude session registry is too large to read' }

  const holders = new Map()
  for (const row of rows) {
    const unreadable = () => ({ ok: false, reason: `the Claude session registry entry for live process ${row.pid} could not be read` })
    if (!row.isFile) return unreadable()
    let doc
    try {
      const file = path.join(dir, row.name)
      if (fs.statSync(file).size > MAX_ROW_BYTES) return unreadable()
      doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      // The process exited between the listing and the read.
      if (err?.code === 'ENOENT') continue
      return unreadable()
    }
    const sessionId = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.sessionId : undefined
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) return unreadable()
    // Keyed lowercase: a case-insensitive filesystem opens one transcript for
    // every casing of its id. Two live processes on one conversation is already
    // the condition this module exists to report; the first one found is named.
    const key = sessionId.toLowerCase()
    if (!holders.has(key)) holders.set(key, { pid: row.pid, host: hostOf(doc.entrypoint) })
  }
  return { ok: true, holders }
}

/**
 * Does a live process outside this daemon hold `conversationId`?
 *
 * @param {string} conversationId
 * @param {Parameters<typeof readLiveClaudeHolders>[0]} [opts]
 * @returns {{ state: 'free' } | { state: 'held', pid: number, host: string } | { state: 'unknown', reason: string }}
 */
export function findLiveClaudeHolder(conversationId, opts) {
  const snap = readLiveClaudeHolders(opts)
  if (!snap.ok) return { state: 'unknown', reason: snap.reason }
  const holder = typeof conversationId === 'string' ? snap.holders.get(conversationId.toLowerCase()) : undefined
  return holder ? { state: 'held', ...holder } : { state: 'free' }
}

/** Human name for a registry host, for refusal messages and list badges. */
export function describeHolderHost(host) {
  switch (host) {
    case 'claude-desktop': return 'the Claude desktop app'
    case 'cli': return 'a Claude Code terminal session'
    case 'chroxy': return 'another Chroxy session'
    case 'codex': return 'the Codex app or CLI'
    default: return `another Claude Code process (${host})`
  }
}
