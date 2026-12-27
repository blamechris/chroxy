/**
 * Codex threads started outside Chroxy (#9527): list them by project, and tell
 * whether another process still has one open.
 *
 * Listing reads Codex's own store, read-only:
 *   - `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` — the first line of each
 *     rollout is a `session_meta` record naming the thread id, its working
 *     directory, when it started, and what created it;
 *   - `$CODEX_HOME/session_index.jsonl` — the thread's display name.
 * Rollouts are taken newest-first by their file name (the thread's start date),
 * so an old thread resumed recently can fall outside the cap.
 * Nothing under `$CODEX_HOME` is written, locked, renamed or deleted. Threads a
 * Codex agent spawned for itself (`thread_source: "subagent"`) are not listed:
 * they belong to their parent thread.
 *
 * Holding: Codex keeps `$CODEX_HOME/thread-writer-locks/<threadId>.lock` open
 * while a process has the thread loaded, and its app-server refuses a second
 * writer (`thread/resume` → JSON-RPC -32600 "already has an active writer",
 * observed with codex-cli 0.163.0). That refusal is the authoritative guard.
 * This module only asks `lsof` who has the lock file open, so the user gets an
 * early refusal that names the holder; it never opens or locks the file itself.
 */

import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { codexHomeDir } from './codex-model-catalog.js'
import { readContainedBytes } from './utils/regular-file.js'
import { runWithConcurrency } from './utils/concurrency.js'
import { assertSafeArgvValue } from './utils/argv-safety.js'
import { dropInjectedSection, removeInjectedBlocks, unwrapPastedContent } from './jsonl-reader.js'

const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROLLOUT_RE = /^rollout-.*\.jsonl$/
const DATE_SEG_RE = /^[0-9]{2,4}$/
// The session_meta line carries the thread's base instructions, so it can be
// large: read a small head first and a larger one only when the line is longer.
const META_HEAD_BYTES = [64 * 1024, 512 * 1024]
const INDEX_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_THREADS = 300
const CONCURRENCY = 10
const ORIGINATOR_RE = /^[A-Za-z0-9 ._-]{1,64}$/
const LSOF_TIMEOUT_MS = 3000
// A thread with no display name (every `codex exec` thread) is previewed by its
// first message from the user. Codex puts instructions and context before it,
// so up to PREVIEW_HEAD_BYTES of the rollout is read, once per file: the
// preview never changes, so it is cached by path.
const PREVIEW_HEAD_BYTES = 1024 * 1024
const PREVIEW_MAX_CHARS = 200
const PREVIEW_CACHE_MAX = 2000
const previewCache = new Map()

async function listDir(dir) {
  try { return await readdir(dir, { withFileTypes: true }) } catch { return [] }
}

/** Newest-first rollout paths under `sessionsDir`, at most `max`. */
async function newestRollouts(sessionsDir, max) {
  const out = []
  const dirsDesc = async (dir) => (await listDir(dir))
    .filter(e => e.isDirectory() && DATE_SEG_RE.test(e.name))
    .map(e => e.name).sort().reverse()
  for (const y of await dirsDesc(sessionsDir)) {
    for (const m of await dirsDesc(join(sessionsDir, y))) {
      for (const d of await dirsDesc(join(sessionsDir, y, m))) {
        const dayDir = join(sessionsDir, y, m, d)
        const files = (await listDir(dayDir)).filter(e => e.isFile() && ROLLOUT_RE.test(e.name)).map(e => e.name).sort().reverse()
        for (const f of files) {
          out.push(join(dayDir, f))
          if (out.length >= max) return out
        }
      }
    }
  }
  return out
}

/** `{ id -> name }` from session_index.jsonl; later lines win. */
async function readThreadNames(codexHome) {
  const names = new Map()
  const buf = await readContainedBytes(join(codexHome, 'session_index.jsonl'), codexHome, INDEX_MAX_BYTES, { head: true })
  if (!buf) return names
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue
    try {
      const e = JSON.parse(line)
      if (typeof e?.id === 'string' && typeof e.thread_name === 'string' && e.thread_name.trim()) names.set(e.id, e.thread_name.trim().slice(0, 200))
    } catch { /* a torn last line, or a format change: skip */ }
  }
  return names
}

/** Text of a user message record that the user typed, or null. */
function userTextOf(rec) {
  const p = rec?.type === 'response_item' ? rec.payload : null
  if (!p || p.type !== 'message' || p.role !== 'user' || !Array.isArray(p.content)) return null
  for (const c of p.content) {
    if (c?.type !== 'input_text' || typeof c.text !== 'string') continue
    // #9546: injected `<system-reminder>`-style blocks are removed first, so a
    // reminder in front of the typed text does not hide it. #9923: a
    // `<pasted_content>` wrapper is unwrapped, through the same helper the
    // Claude previews use.
    // Codex injects AGENTS.md and environment context as user-role messages;
    // an injected heading section is dropped (its AGENTS.md block whole).
    // Preserve leading indentation until Markdown context has been scanned.
    const stripped = dropInjectedSection(removeInjectedBlocks(c.text)).trim()
    if (!stripped || (stripped.startsWith('<') && !stripped.startsWith('<pasted_content'))) continue
    const text = unwrapPastedContent(stripped)
    if (!text) continue
    return text.replace(/\s+/g, ' ').slice(0, PREVIEW_MAX_CHARS)
  }
  return null
}

/** The first message the user typed in a rollout, or null. */
async function readFirstUserText(file, sessionsDir) {
  if (previewCache.has(file)) return previewCache.get(file)
  const head = await readContainedBytes(file, sessionsDir, PREVIEW_HEAD_BYTES, { head: true })
  if (!head) return null
  let text = null
  let start = 0
  for (let nl = head.indexOf(0x0a); nl >= 0; start = nl + 1, nl = head.indexOf(0x0a, start)) {
    try { text = userTextOf(JSON.parse(head.subarray(start, nl).toString('utf8'))) } catch { /* skip */ }
    if (text) break
  }
  // Only a found preview is final: a rollout still being written may not have it yet.
  if (text) {
    if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value)
    previewCache.set(file, text)
  }
  return text
}

/** The first line of a rollout, parsed, or null. */
async function readSessionMeta(file, sessionsDir) {
  let head = null
  let nl = -1
  for (const bytes of META_HEAD_BYTES) {
    head = await readContainedBytes(file, sessionsDir, bytes, { head: true })
    if (!head) return null
    nl = head.indexOf(0x0a)
    if (nl >= 0 || head.length < bytes) break
  }
  if (nl <= 0) return null
  try {
    const rec = JSON.parse(head.subarray(0, nl).toString('utf8'))
    return rec?.type === 'session_meta' && rec.payload && typeof rec.payload === 'object' ? rec.payload : null
  } catch {
    return null
  }
}

/**
 * List outside Codex threads, newest first, shaped like Claude conversation
 * summaries with `provider: 'codex'`.
 *
 * @param {{ codexHome?: string, maxThreads?: number }} [opts]
 */
export async function scanCodexThreads({ codexHome = codexHomeDir(), maxThreads = DEFAULT_MAX_THREADS } = {}) {
  if (typeof codexHome !== 'string' || !isAbsolute(codexHome)) return []
  const sessionsDir = join(codexHome, 'sessions')
  const files = await newestRollouts(sessionsDir, maxThreads)
  if (files.length === 0) return []
  const names = await readThreadNames(codexHome)
  const rows = await runWithConcurrency(files.map((file) => async () => {
    const meta = await readSessionMeta(file, sessionsDir)
    if (!meta) return null
    const id = meta.id
    if (typeof id !== 'string' || !THREAD_ID_RE.test(id)) return null
    if (meta.thread_source === 'subagent') return null
    if (typeof meta.cwd !== 'string' || !isAbsolute(meta.cwd)) return null
    let st
    try { st = await stat(file) } catch { return null }
    return {
      conversationId: id.toLowerCase(),
      provider: 'codex',
      project: null,
      projectName: basename(meta.cwd) || meta.cwd,
      cwd: meta.cwd,
      modifiedAt: st.mtime.toISOString(),
      modifiedAtMs: st.mtimeMs,
      sizeBytes: st.size,
      preview: names.get(id) ?? await readFirstUserText(file, sessionsDir),
      ...(typeof meta.originator === 'string' && ORIGINATOR_RE.test(meta.originator) ? { originator: meta.originator } : {}),
    }
  }), CONCURRENCY)
  const seen = new Set()
  return rows
    .filter(r => r && !seen.has(r.conversationId) && seen.add(r.conversationId))
    .sort((a, b) => b.modifiedAtMs - a.modifiedAtMs)
}

/**
 * Run lsof on one lock file (`{ file }`) or every file in one directory
 * (`{ dir }`). Both are absolute paths under CODEX_HOME; a file goes after a
 * `--` terminator, and a directory, which `+d` takes as its own argument, is
 * checked not to read as an option.
 */
function defaultRunLsof({ file, dir }) {
  return new Promise((resolve) => {
    if (dir !== undefined) {
      try { assertSafeArgvValue(dir, 'lock directory') } catch {
        resolve({ code: null, stdout: '', stderr: '', spawnError: 'EINVAL' })
        return
      }
    }
    const argv = dir !== undefined ? ['-nP', '-F', 'pcn', '+d', dir] : ['-nP', '-F', 'pcn', '--', file]
    execFile('lsof', argv, { timeout: LSOF_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), spawnError: err && typeof err.code === 'string' ? err.code : null })
    })
  })
}

/** Parse `lsof -F pcn` output into `[{ pid, command, name }]`. */
function parseLsof(stdout) {
  const out = []
  let pid = null
  let command = null
  for (const line of stdout.split('\n')) {
    const tag = line[0]
    const val = line.slice(1)
    if (tag === 'p') { pid = Number(val); command = null }
    else if (tag === 'c') command = val
    else if (tag === 'n' && pid) out.push({ pid, command, name: val })
  }
  return out
}

function locksDir(codexHome) { return join(codexHome, 'thread-writer-locks') }

/**
 * Who holds a Codex thread's writer lock.
 * `unknown` means the early check could not run; the app-server's own refusal
 * still stands behind it.
 *
 * @returns {Promise<{ state: 'free' } | { state: 'held', pid: number, host: 'codex' } | { state: 'unknown', reason: string }>}
 */
export async function findCodexThreadHolder(threadId, { codexHome = codexHomeDir(), runLsof = defaultRunLsof } = {}) {
  if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) return { state: 'unknown', reason: 'invalid thread id' }
  const lock = join(locksDir(codexHome), `${threadId}.lock`)
  try { await stat(lock) } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'free' }
    return { state: 'unknown', reason: `the Codex writer lock could not be checked (${err?.code || 'error'})` }
  }
  const r = await runLsof({ file: lock })
  if (r.spawnError) return { state: 'unknown', reason: `lsof is unavailable (${r.spawnError})` }
  const holders = parseLsof(r.stdout)
  if (holders.length > 0) return { state: 'held', pid: holders[0].pid, host: 'codex' }
  // lsof exits 1 with no output when nobody has the file open; exit 1 with an
  // error message is a failed look, not an answer.
  if (r.code === 0 || (r.code === 1 && !(r.stderr || '').trim())) return { state: 'free' }
  return { state: 'unknown', reason: 'lsof did not answer' }
}

/**
 * Every thread whose writer lock is currently open, for list badges.
 * @returns {Promise<{ ok: true, held: Set<string> } | { ok: false }>}
 */
export async function readHeldCodexThreads({ codexHome = codexHomeDir(), runLsof = defaultRunLsof } = {}) {
  const dir = locksDir(codexHome)
  try { await stat(dir) } catch (err) { return err?.code === 'ENOENT' ? { ok: true, held: new Set() } : { ok: false } }
  const r = await runLsof({ dir })
  if (r.spawnError || (r.code !== 0 && r.code !== 1) || (r.code === 1 && !r.stdout && (r.stderr || '').trim())) return { ok: false }
  const held = new Set()
  for (const { name } of parseLsof(r.stdout)) {
    const file = basename(name)
    if (!file.endsWith('.lock')) continue
    const id = file.slice(0, -'.lock'.length)
    if (THREAD_ID_RE.test(id)) held.add(id.toLowerCase())
  }
  return { ok: true, held }
}

export { THREAD_ID_RE as CODEX_THREAD_ID_RE }
