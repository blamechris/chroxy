import { createInterface } from 'node:readline/promises'
import { daemonRequest } from './pages-cmd.js'
import { sanitizeNoticeText } from '../worktree-gc.js'

const size = kib => kib == null ? 'unknown' : `${kib} KiB`
const quoted = value => JSON.stringify(value).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

async function confirm(question) {
  const reader = createInterface({ input: process.stdin, output: process.stdout })
  try { return /^(?:y|yes)$/i.test((await reader.question(question)).trim()) } catch { return false } finally { reader.close() }
}

export async function runWorktreeReclaim(id, options = {}, deps = {}) {
  const write = deps.write || console.log
  const ask = body => daemonRequest('POST', '/api/worktrees/reclaim', deps, { body, timeoutMs: body.action === 'list' ? 60_000 : 300_000 })
  const fail = message => { write(sanitizeNoticeText(message, 1000)); return { ok: false, message } }
  if (id !== undefined) write('Checking this folder can take a while.')
  const listed = await ask(id === undefined ? { action: 'list' } : { action: 'inspect', id })
  if (!listed.ok) return fail(listed.status === 403 ? 'Not authorized. Owner token required.'
    : listed.status === 409 ? listed.message : 'Chroxy server could not answer. Nothing removed.')
  const { receipt } = listed.json || {}
  const rows = id === undefined ? listed.json?.rows : [listed.json?.row]
  if (!Array.isArray(rows) || rows.some(row => !row) || (id !== undefined && typeof receipt !== 'string')) return fail('Chroxy server could not answer. Nothing removed.')
  const chosen = rows
  if (id === undefined && options.json) { write(JSON.stringify(listed.json, null, 2)); return { ok: true } }
  if (listed.json.message) { write(listed.json.message); return { ok: true } }
  if (!chosen.length) write('No session worktree folders.')
  for (const row of chosen) {
    write(`${row.id}  ${size(row.sizeKib)}  modified ${row.modifiedAt || 'unknown'}`)
    if (row.path) write(`Folder: ${quoted(row.path)}`)
    write(sanitizeNoticeText(row.check || row.blocker || 'Available for removal.', 1000))
    if (row.check && row.blocker) write(sanitizeNoticeText(row.blocker, 1000))
    for (const entry of row.ignored || []) write(`Ignored: ${quoted(entry.name)}  ${size(entry.sizeKib)}`)
    if (row.lastReferenceCommitTotal) {
      write(`Commits losing their last reference: ${row.lastReferenceCommitTotal} total; first ${row.lastReferenceCommits.length} shown.`)
      for (const commit of row.lastReferenceCommits) write(`Last reference lost: ${commit}`)
    }
  }
  if (id === undefined) return { ok: true }
  if (chosen[0].blocker) return { ok: false, message: chosen[0].blocker }
  if (options.json || !(deps.interactive ?? (process.stdin.isTTY && process.stdout.isTTY))) return fail('Interactive confirmation required. Nothing removed.')
  if (!await (deps.confirm || confirm)(`Remove ${id}${chosen[0].ignored.length ? ' and its ignored entries' : ''}${chosen[0].lastReferenceCommitTotal ? `, discarding the private Git history and last references to ${chosen[0].lastReferenceCommitTotal} commits (${chosen[0].lastReferenceCommits.join(', ')}${chosen[0].lastReferenceCommitTotal > chosen[0].lastReferenceCommits.length ? ', remaining commits not shown' : ''})` : ''}? [y/N] `)) {
    write('Folder kept.')
    return { ok: true, removed: false }
  }
  write('Removing this folder can take a while.')
  const result = await ask({ action: 'remove', id, receipt, confirmed: true, confirmIgnored: chosen[0].ignored.length > 0, confirmHistory: chosen[0].lastReferenceCommitTotal > 0 })
  if (!result.ok) return fail(result.status === 403 ? 'Not authorized. Owner token required.'
    : result.status === 409 ? result.message : 'Chroxy server could not answer. Folder state is unknown. List it again.')
  write(result.json.message)
  return result.json
}
