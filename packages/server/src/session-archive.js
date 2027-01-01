import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib'
import { createLogger } from './logger.js'
import { confirmRenameDurable, fsyncForDurability, isWindows, writeFileRestricted } from './platform.js'
import { pageHistory } from './history-page.js'
import { SessionMessageHistory } from './session-message-history.js'
import { SESSION_ARCHIVE_MAX_ENTRIES, savedHasHistory } from './session-archive-limits.js'

const log = createLogger('session-archive')

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

/**
 * Provider-neutral session archive.
 *
 * When a session leaves the live set, the history chroxy itself holds (the
 * `history` array of its persisted entry) used to vanish with it. A Claude
 * session can be resumed from the provider's own transcript, but a Codex /
 * Gemini / BYOK session cannot, so for those the content was gone for good.
 * The archive keeps one compressed record per ended session so it stays
 * READABLE (paged, oldest first, through the same bounded reader the
 * failed-restore view uses). It resumes nothing and creates nothing.
 *
 * Storage under `dir`:
 *   - `<archiveId>.json.gz`  gzip(JSON { version: 1, archivedAt, reason, saved })
 *   - `index.json`           { version: 1, entries: [meta...], tombstones: [...] }
 * For the ROWS the index is a cache of the record files: a missing or corrupt
 * index is rebuilt from the files, a row whose file is gone is dropped, and a
 * file the index does not know (an index write lost to a crash) is adopted
 * unless a tombstone covers it. The TOMBSTONES (what was deleted or aged out)
 * exist only in the index, so a corrupt or lost index rebuilds with none; a
 * deleted snapshot still present in an older session-state backup could then
 * be archived again. That is a known limit.
 *
 * SECURITY: the archive directory holds transcript content, so files are 0600
 * and the directory 0700. An `archiveId` is a random 128-bit token that this
 * class generates; NO path is ever built from a session id or any other
 * client-supplied string. A client-supplied id must match ARCHIVE_ID_RE AND be
 * present in the index before any filesystem access happens.
 *
 * OUTCOMES. `archiveOutcome()` (synchronous) reports `archived | duplicate |
 * skipped | failed`, so a caller that is about to DROP the only copy of a
 * session (a TTL prune, a dismissed failed restore, a stale boot entry) can
 * keep it when the write `failed`. `archive()` is the meta-or-null shorthand.
 *
 * RUNTIME PATH. A user closing a session must not stall the daemon, so
 * `enqueue()` takes the snapshot's JSON synchronously (the same cost the state
 * persist already pays), then compresses (gzip level 1) and writes on a serial
 * queue off the event loop; `whenIdle()` awaits it and `drainSync()` finishes
 * whatever is queued synchronously (called on shutdown). RESIDUAL WINDOW: a
 * hard kill while a just-closed session is still compressing loses that one
 * archive — the session was being closed anyway, and the clean-exit path
 * drains the queue.
 *
 * DISPOSITIONS. The index also keeps bounded tombstones (sessionId +
 * lastActivityAt + historyLength) of every record removed by delete, delete-all
 * or retention, so a state backup that still carries the source entry cannot
 * resurrect a record the operator deleted or that aged out.
 *
 * SIZE. A record's JSON is bounded by MAX_RECORD_BYTES on write AND read (one
 * constant): when a history would not fit, the OLDEST entries are omitted and
 * counted in `omittedOldest`, rather than writing a record the reader refuses.
 *
 * DURABILITY. A removal (delete, delete-all, retention) writes the index WITH
 * the tombstone first and unlinks the record only after that write succeeded;
 * the synchronous boot-path writes are fsync'd (`durable`) so a record is on
 * disk before the state flush that drops its source.
 *
 * DOCUMENTED LIMITS. The boot paths (stale entries, the failed-restore TTL
 * prune) and a discarded failed restore (`SessionManager._discardParked`)
 * archive SYNCHRONOUSLY, because they need the outcome before they may drop the
 * source, so a very large history stalls the event loop once there (a bulk
 * discard is batched for that reason). A read still `JSON.parse`s a whole record
 * synchronously after the (asynchronous) read and inflate.
 */

const ARCHIVE_ID_RE = /^[0-9a-f]{32}$/
const RECORD_SUFFIX = '.json.gz'
const RECORD_FILE_RE = /^([0-9a-f]{32})\.json\.gz$/
const INDEX_FILE = 'index.json'
const FORMAT_VERSION = 1
const DAY_MS = 24 * 60 * 60 * 1000
const MIB = 1024 * 1024
// ONE bound on a record's uncompressed JSON, applied by the writer (which omits
// the oldest entries to fit) and by the reader (gunzip maxOutputLength), so a
// record that was written can always be read.
const MAX_RECORD_BYTES = 128 * MIB
const MAX_TOMBSTONES = 1000
// Level 1: the archive is about not losing text, not about density, and the
// default level costs several times the CPU.
const GZIP_OPTS = Object.freeze({ level: 1 })

export { SESSION_ARCHIVE_MAX_ENTRIES }

// Opening with O_NOFOLLOW means a symlink planted where the index or a record
// should be is refused (ELOOP) rather than followed. Absent on win32. O_NONBLOCK
// keeps a FIFO planted at the path from blocking the open forever (a synchronous
// open blocks the whole event loop); a regular file is unaffected, and the
// opened handle is checked to BE a regular file before anything is read.
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0
const OPEN_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK
const TMP_FILE_RE = /^(?:[0-9a-f]{32}\.json\.gz|index\.json)\.tmp-.+$/

const notRegular = (path) => Object.assign(new Error(`not a regular file: ${path}`), { code: 'ENOTREG' })

function readFileNoFollowSync(path) {
  const fd = openSync(path, OPEN_FLAGS)
  try {
    if (!fstatSync(fd).isFile()) throw notRegular(path)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

async function readFileNoFollow(path) {
  const handle = await open(path, OPEN_FLAGS)
  try {
    if (!(await handle.stat()).isFile()) throw notRegular(path)
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/** A log-safe tag for a read/parse error: never its message, which can quote file content. */
function errTag(err) {
  return err?.code || err?.name || 'error'
}

export const SESSION_ARCHIVE_DEFAULTS = Object.freeze({
  enabled: true,
  maxEntries: 100,
  maxAgeDays: 30,
  maxMegabytes: 256,
})

export const ARCHIVE_NOT_FOUND_CODE = 'ARCHIVED_SESSION_NOT_FOUND'
export const ARCHIVE_MAX_RECORD_BYTES = MAX_RECORD_BYTES

// Bounds on the strings copied into an index row, so a hand-edited or
// abnormal saved entry cannot make the roster (sent in one frame) large.
const MAX_ID_CHARS = 256
const MAX_NAME_CHARS = 256
const MAX_PROVIDER_CHARS = 64
const MAX_CWD_CHARS = 4096
const MAX_MODEL_CHARS = 256
const MAX_REASON_CHARS = 64

function boundedString(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : null
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Does the saved entry still name a provider-side conversation it could resume
 * from (#8866)? A Claude-family entry carries `sdkSessionId` (a claude-tui id
 * that was minted but never written to disk is `conversationPersisted: false`);
 * a Codex app-server entry carries `nativeResume`. This only says a locator was
 * RECORDED: whether the transcript / thread still exists is checked when a
 * restore is attempted.
 */
function savedHasLocator(saved) {
  if (saved?.nativeResume && typeof saved.nativeResume === 'object') return true
  return typeof saved?.sdkSessionId === 'string' && saved.sdkSessionId.length > 0 && saved.conversationPersisted !== false
}

function positiveNumber(value, fallback, name, { integer = false, max = Infinity } = {}) {
  if (value === undefined) return fallback
  const ok = typeof value === 'number' && Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value))
  if (ok && value > max) {
    log.warn(`sessionArchive.${name}: ${value} is above the maximum — clamped to ${max}`)
    return max
  }
  if (ok) return value
  log.warn(`sessionArchive.${name}: expected a positive ${integer ? 'integer' : 'number'}, got ${JSON.stringify(value)} — using the default (${fallback})`)
  return fallback
}

// A session's current resume locator can differ from the conversation
// that produced its last price. Index the other IDs for accounting lookup
// only. Prices and credential labels stay in the saved record.
function accountingHints(ids, locator) {
  const extra = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || !id || id.length > MAX_ID_CHARS) continue
    if (typeof locator !== 'string' || id.toLowerCase() !== locator.toLowerCase()) extra.add(id.toLowerCase())
  }
  return extra.size ? { accountingIds: [...extra] } : {}
}

/**
 * Copy ONLY the typed fields of a roster row from a saved session entry.
 * @returns {object|null} null when the entry has no usable session id
 */
function metaFrom(saved, { archiveId, reason, archivedAt, bytes, omittedOldest = 0 }) {
  const sessionId = boundedString(saved?.id ?? saved?.sessionId, MAX_ID_CHARS)
  if (!sessionId) return null
  return {
    archiveId,
    sessionId,
    name: boundedString(saved.name, MAX_NAME_CHARS),
    provider: boundedString(saved.provider, MAX_PROVIDER_CHARS),
    cwd: boundedString(saved.cwd, MAX_CWD_CHARS),
    model: boundedString(saved.model, MAX_MODEL_CHARS),
    reason: boundedString(reason, MAX_REASON_CHARS) || 'closed',
    archivedAt: finiteOrNull(archivedAt),
    lastActivityAt: finiteOrNull(saved.lastActivityAt),
    createdAt: finiteOrNull(saved.createdAt),
    historyLength: Array.isArray(saved.history) ? saved.history.length : 0,
    omittedOldest: Number.isInteger(omittedOldest) && omittedOldest > 0 ? omittedOldest : 0,
    bytes: finiteOrNull(bytes) ?? 0,
    // Internal restore hints (#8866); SessionManager folds them into the wire
    // `restore` field and strips them, so the roster never carries these keys.
    locator: savedHasLocator(saved),
    // #9747: which connection this conversation ran on, for a resume that only
    // knows the conversation id. Internal, like `locator`.
    conversationId: boundedString(saved.sdkSessionId, MAX_ID_CHARS),
    ...accountingHints([saved.lastReportedCostSessionId, ...Object.keys(saved.billingByConversation || {})], saved.sdkSessionId),
    connectionId: saved.agentConnection?.provenance?.source === 'configured' ? boundedString(saved.agentConnection.id, MAX_ID_CHARS) : null,
  }
}

/** Re-validate an index row read back from disk (it is not trusted either). */
function metaFromIndexRow(row) {
  if (!row || typeof row !== 'object' || typeof row.archiveId !== 'string' || !ARCHIVE_ID_RE.test(row.archiveId)) return null
  const historyLength = Number.isInteger(row.historyLength) && row.historyLength >= 0 ? row.historyLength : 0
  const meta = metaFrom(
    {
      id: row.sessionId,
      name: row.name,
      provider: row.provider,
      cwd: row.cwd,
      model: row.model,
      lastActivityAt: row.lastActivityAt,
      createdAt: row.createdAt,
      history: [],
    },
    { archiveId: row.archiveId, reason: row.reason, archivedAt: row.archivedAt, bytes: row.bytes, omittedOldest: row.omittedOldest },
  )
  if (!meta) return null
  meta.historyLength = historyLength
  // A row written before #8866 has no hints: `null` = unknown, decided when a
  // restore is attempted, rather than a false "no locator".
  meta.locator = typeof row.locator === 'boolean' ? row.locator : null
  meta.conversationId = boundedString(row.conversationId, MAX_ID_CHARS)
  if (Array.isArray(row.accountingIds)) Object.assign(meta, accountingHints(row.accountingIds, meta.conversationId))
  meta.connectionId = boundedString(row.connectionId, MAX_ID_CHARS)
  return meta
}

/** Re-validate a tombstone read back from disk. */
function tombstoneFromIndexRow(row) {
  if (!row || typeof row !== 'object') return null
  const sessionId = boundedString(row.sessionId, MAX_ID_CHARS)
  if (!sessionId) return null
  if (!Number.isInteger(row.historyLength) || row.historyLength < 0) return null
  return {
    sessionId,
    lastActivityAt: finiteOrNull(row.lastActivityAt),
    historyLength: row.historyLength,
    at: finiteOrNull(row.at) ?? 0,
  }
}

/** Source history length of an indexed row (kept entries plus omitted-for-size ones). */
function rowSourceLength(row) {
  return row.historyLength + (row.omittedOldest || 0)
}

/**
 * Does `existing` already account for the candidate snapshot? Same session and
 * an equal-or-NEWER state: a later `lastActivityAt`, or the same one with at
 * least as much history. That covers a source that outlives its (deleted or
 * evicted) record in a state backup at an OLDER point of the same session —
 * the backup is superseded, not new. When either timestamp is unknown only an
 * exact (timestamp, length) match counts.
 * @param {{sessionId: string, lastActivityAt: number|null, length: number}} existing
 * @param {{sessionId: string, lastActivityAt: number|null, length: number}} candidate
 */
function snapshotCovers(existing, candidate) {
  if (existing.sessionId !== candidate.sessionId) return false
  const a = existing.lastActivityAt
  const b = candidate.lastActivityAt
  if (typeof a === 'number' && typeof b === 'number') {
    if (a !== b) return a > b
    return existing.length >= candidate.length
  }
  return a === b && existing.length === candidate.length
}

const tombstoneAsSnapshot = (t) => ({ sessionId: t.sessionId, lastActivityAt: t.lastActivityAt, length: t.historyLength })

/**
 * Serialise one record's JSON, omitting the OLDEST history entries until it
 * fits `maxBytes`. Each entry is stringified once; the record is assembled from
 * those pieces rather than stringified a second time.
 * @returns {{ json: string, omittedOldest: number, kept: number } | null} null
 *   when not even the newest entry fits
 */
function buildRecordJson(saved, { archivedAt, reason }, maxBytes) {
  const { history, ...rest } = saved
  const parts = history.map((entry) => JSON.stringify(entry) ?? 'null')
  const sizes = parts.map((part) => Buffer.byteLength(part))
  const restJson = JSON.stringify(rest)
  const sep = restJson === '{}' ? '' : ','
  const historyOpen = `${sep}"history":[`
  const prefix = (omitted) => `{"version":${FORMAT_VERSION},"archivedAt":${JSON.stringify(archivedAt)},"reason":${JSON.stringify(reason)},"omittedOldest":${omitted},"saved":`
  const fixed = Buffer.byteLength(restJson) - 1 + Buffer.byteLength(historyOpen) + 3
  let keptBytes = sizes.reduce((sum, n) => sum + n, 0)
  // The EXACT size for each candidate start (the digit width of `omittedOldest`
  // included), so an entry is never discarded on an over-estimate.
  const totalFor = (from) => Buffer.byteLength(prefix(from)) + fixed + keptBytes + Math.max(0, parts.length - from - 1)
  let start = 0
  while (start < parts.length && totalFor(start) > maxBytes) {
    keptBytes -= sizes[start]
    start++
  }
  if (start >= parts.length) return null
  const kept = parts.slice(start)
  const savedJson = `${restJson.slice(0, -1)}${historyOpen}${kept.join(',')}]}`
  return { json: `${prefix(start)}${savedJson}}`, omittedOldest: start, kept: kept.length }
}

export class SessionArchive {
  /**
   * @param {object} options
   * @param {string} options.dir - archive directory (created lazily on first write)
   * @param {boolean} [options.enabled=true] - off switch: stops NEW writes only;
   *   retention still runs so old data keeps ageing out
   * @param {number} [options.maxEntries=100] - clamped to SESSION_ARCHIVE_MAX_ENTRIES
   * @param {number} [options.maxAgeDays=30]
   * @param {number} [options.maxMegabytes=256]
   * @param {() => number} [options.now] - clock seam for tests
   * @param {{ truncateEntry: (entry: object) => object }} [options.historyHelper] -
   *   the history truncator the pager uses; defaults to a private one
   * @param {number} [options.maxRecordBytes] - test seam for MAX_RECORD_BYTES
   *   (NOT a config key)
   * @param {typeof writeFileRestricted} [options.writeFile] - test seam for the
   *   atomic file write (NOT a config key)
   */
  constructor({ dir, enabled, maxEntries, maxAgeDays, maxMegabytes, now = () => Date.now(), historyHelper, maxRecordBytes, writeFile = writeFileRestricted } = {}) {
    this._dirValid = typeof dir === 'string' && dir.length > 0
    if (!this._dirValid) log.warn('SessionArchive: no archive directory given — archiving is disabled')
    this._dir = this._dirValid ? dir : null
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      log.warn(`sessionArchive.enabled: expected a boolean, got ${JSON.stringify(enabled)} — using the default (${SESSION_ARCHIVE_DEFAULTS.enabled})`)
    }
    this._enabled = this._dirValid && (typeof enabled === 'boolean' ? enabled : SESSION_ARCHIVE_DEFAULTS.enabled)
    this._maxEntries = positiveNumber(maxEntries, SESSION_ARCHIVE_DEFAULTS.maxEntries, 'maxEntries', { integer: true, max: SESSION_ARCHIVE_MAX_ENTRIES })
    this._maxAgeDays = positiveNumber(maxAgeDays, SESSION_ARCHIVE_DEFAULTS.maxAgeDays, 'maxAgeDays')
    this._maxMegabytes = positiveNumber(maxMegabytes, SESSION_ARCHIVE_DEFAULTS.maxMegabytes, 'maxMegabytes')
    this._maxRecordBytes = typeof maxRecordBytes === 'number' && Number.isFinite(maxRecordBytes) && maxRecordBytes > 0 ? maxRecordBytes : MAX_RECORD_BYTES
    this._now = typeof now === 'function' ? now : () => Date.now()
    this._historyHelper = historyHelper || new SessionMessageHistory({})
    this._writeFile = typeof writeFile === 'function' ? writeFile : writeFileRestricted
    this._tmpSuffix = `.tmp-${process.pid}`
    /** @type {object[]|null} null until a load SUCCEEDS (a failed load is retried) */
    this._index = null
    /** @type {object[]} bounded FIFO of removed records' fingerprints */
    this._tombstones = []
    /** one decoded record, so paging does not gunzip on every page */
    this._cache = null
    /** snapshots taken by enqueue() that are not in the index yet */
    this._pending = []
    this._pumping = null
    this._unconfirmedWrites = new Set()
    this._confirmedWrites = new Set()
  }

  /** @returns {{ enabled: boolean, maxEntries: number, maxAgeDays: number, maxMegabytes: number }} */
  retentionPolicy() {
    return {
      enabled: this._enabled,
      maxEntries: this._maxEntries,
      maxAgeDays: this._maxAgeDays,
      maxMegabytes: this._maxMegabytes,
    }
  }

  /**
   * Replace the retention policy at runtime and re-run retention so lowered
   * limits take effect now. The caller validates (config.js
   * validateSessionArchivePolicy); `enabled` is still ANDed with the directory.
   * @param {{ enabled: boolean, maxEntries: number, maxAgeDays: number, maxMegabytes: number }} policy
   * @returns {ReturnType<SessionArchive['retentionPolicy']>} the applied policy
   */
  setRetentionPolicy({ enabled, maxEntries, maxAgeDays, maxMegabytes }) {
    this._enabled = this._dirValid && enabled === true
    this._maxEntries = maxEntries
    this._maxAgeDays = maxAgeDays
    this._maxMegabytes = maxMegabytes
    this.prune()
    return this.retentionPolicy()
  }

  /**
   * Archive one ended session SYNCHRONOUSLY and say what happened. NEVER
   * throws: archiving must not be able to break a teardown.
   *
   *   archived   a record was written (`meta` is its roster row)
   *   duplicate  this snapshot (or a newer one of the same session) is already
   *              archived, was archived and since removed (tombstone), or is
   *              queued — nothing to do
   *   skipped    nothing to keep: archiving is off, the history is empty, or
   *              the record alone is larger than the user's own byte cap (it is
   *              not written and NOTHING is evicted to make room)
   *   failed     the write (or the serialisation, or loading the archive)
   *              threw — the caller must NOT drop the only copy of the session
   *              if it has a choice
   *
   * The write is fsync'd: this is the path the boot-time callers use, and they
   * drop the source right after.
   *
   * @param {object} saved - a serialized session entry (SessionManager._serializeSessionEntry)
   * @param {string} [reason='closed']
   * @param {{ preserveExisting?: boolean }} options - parked moves may never evict another record
   * @returns {{ status: 'archived'|'duplicate'|'skipped'|'failed'|'archive_full'|'archive_busy'|'archive_copy_mismatch'|'archive_record_too_large', meta?: object }}
   */
  archiveOutcome(saved, reason = 'closed', { preserveExisting = false } = {}) {
    let job
    try {
      if (preserveExisting && this._pending.length > 0) return { status: 'archive_busy' }
      const prepared = this._prepare(saved, reason, { preserveExisting })
      if (!prepared.job) return prepared
      job = prepared.job
      const gz = gzipSync(job.json, GZIP_OPTS)
      job.done = true
      if (preserveExisting && !this._fitsWithoutEviction(job, gz)) return { status: 'archive_full' }
      const meta = this._commit(job, gz, { durable: true, preserveExisting })
      if (preserveExisting && meta) {
        if (this._unconfirmedWrites.has(meta.archiveId)) return { status: 'failed' }
        if (!this.hasRetainedSnapshot(saved, meta.archiveId)) return { status: 'archive_copy_mismatch' }
      }
      return meta ? { status: 'archived', meta } : { status: 'skipped' }
    } catch (err) {
      log.warn(`Failed to archive session: ${err?.message || err}`)
      return { status: 'failed' }
    } finally {
      // The source stays parked after an unconfirmed move. Remove only this
      // attempt's file and row so a retry can use the slot; never tombstone the
      // still-parked snapshot or evict an unrelated record. If unlink fails,
      // keep the row so its bytes still count against capacity.
      if (preserveExisting && job && this._unconfirmedWrites.has(job.archiveId) && this._unlinkRecord(job.archiveId)) {
        this._index = this._index.filter(row => row.archiveId !== job.archiveId)
        this._invalidate(job.archiveId)
        this._writeIndex({ durable: true, requireConfirmed: true })
      }
    }
  }

  /**
   * Compare the history JSON read from disk with the source history JSON.
   * Parked callers MUST name their own freshly written, strictly confirmed id;
   * no timestamp, length, dedupe row or paging cache is preservation proof.
   * Omitting the id is for inspecting existing archives, never a parked move.
   */
  hasRetainedSnapshot(saved, archiveId) {
    try {
      this._ensureLoaded({ preserveExisting: true })
      const hash = entries => createHash('sha256').update(JSON.stringify(entries)).digest('hex')
      if (!Array.isArray(saved?.history)) return false
      const sourceHash = hash(saved.history)
      return this._index.some(row => {
        if (archiveId && row.archiveId !== archiveId) return false
        if (row.sessionId !== (saved.id ?? saved.sessionId) || row.omittedOldest > 0
          || this._unconfirmedWrites.has(row.archiveId) || this._now() - row.archivedAt > this._maxAgeDays * DAY_MS) return false
        if (archiveId && !this._confirmedWrites.has(archiveId)) return false
        const raw = gunzipSync(readFileNoFollowSync(this._recordPath(row.archiveId)), { maxOutputLength: this._maxRecordBytes })
        const record = JSON.parse(raw.toString('utf8'))
        if (record.omittedOldest > 0 || !Array.isArray(record.saved?.history)
          || (record.saved.id ?? record.saved.sessionId) !== row.sessionId
          || hash(record.saved.history) !== sourceHash) return false
        return this._confirmedWrites.has(row.archiveId) || this._confirmRecordDurability(row.archiveId)
      })
    } catch (err) {
      log.warn(`Could not confirm retained archive: ${errTag(err)}`)
      return false
    }
  }

  /**
   * Archive one ended session (synchronous).
   * @param {object} saved
   * @param {string} [reason='closed']
   * @returns {object|null} the roster row, or null when nothing was archived
   */
  archive(saved, reason = 'closed') {
    const outcome = this.archiveOutcome(saved, reason)
    return outcome.status === 'archived' ? outcome.meta : null
  }

  /**
   * Queue one ended session for archiving off the event loop. The snapshot's
   * JSON is taken NOW (so the live session can be torn down immediately); the
   * compression and the write happen on a serial queue. NEVER throws.
   * @returns {{ status: 'queued'|'duplicate'|'skipped'|'failed' }}
   */
  enqueue(saved, reason = 'closed') {
    try {
      const prepared = this._prepare(saved, reason)
      if (!prepared.job) return prepared
      this._pending.push(prepared.job)
      this._schedule()
      return { status: 'queued' }
    } catch (err) {
      log.warn(`Failed to queue session for the archive: ${err?.message || err}`)
      return { status: 'failed' }
    }
  }

  /** Resolves when every queued snapshot has been written (or has failed). */
  async whenIdle() {
    while (this._pumping) await this._pumping
  }

  /**
   * Finish every queued snapshot synchronously. Called on shutdown so a clean
   * exit does not lose a session that was closed moments ago. NEVER throws.
   */
  drainSync() {
    for (const job of [...this._pending]) {
      if (job.done) continue
      try {
        const gz = gzipSync(job.json, GZIP_OPTS)
        job.done = true
        this._commit(job, gz, { durable: true })
      } catch (err) {
        job.done = true
        log.warn(`Failed to archive a queued session at shutdown: ${err?.message || err}`)
      }
    }
    this._pending = this._pending.filter((job) => !job.done)
  }

  /**
   * Load the archive and apply retention now, even with archiving turned off.
   * Called at daemon boot and on a timer so records age out without waiting
   * for a new session to end. NEVER throws.
   */
  prune() {
    try {
      this._ensureLoaded()
      this._sweep()
    } catch (err) {
      log.warn(`Failed to prune the session archive: ${err?.message || err}`)
    }
  }

  /** @returns {object[]} roster rows, newest first */
  list() {
    try {
      this._ensureLoaded()
      this._sweep()
    } catch (err) {
      log.warn(`Failed to load session archive: ${err?.message || err}`)
      return []
    }
    return [...this._index]
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || (a.archiveId < b.archiveId ? -1 : 1))
      .map((row) => ({ ...row }))
  }

  /**
   * The newest record of a provider conversation, one still being written included.
   * @param {string} conversationId
   * @param {{accounting?: boolean, matchesProvider?: (provider: string) => boolean}} [options]
   * @returns {object|null}
   */
  findConversation(conversationId, { accounting = false, matchesProvider } = {}) {
    if (typeof conversationId !== 'string' || !conversationId) return null
    const id = conversationId.toLowerCase()
    return [...this._pending.map((job) => job.meta), ...this.list()]
      .filter((row) => (!matchesProvider || matchesProvider(row.provider)) &&
        (row.conversationId?.toLowerCase() === id || (accounting && row.accountingIds?.includes(id))))
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))[0] ?? null
  }

  /**
   * One bounded page of an archived session's history, oldest first. The
   * record is read and inflated off the event loop.
   * @param {string} archiveId
   * @param {{ offset?: number, limit?: number }} [opts]
   * @returns {Promise<{ok: true, total: number, offset: number, entries: object[]} | {ok: false, code: string, message: string}>}
   */
  async getHistoryPage(archiveId, { offset, limit } = {}) {
    const notFound = {
      ok: false,
      code: ARCHIVE_NOT_FOUND_CODE,
      message: 'No archived session with that id',
    }
    try {
      this._ensureLoaded()
      this._sweep() // an expired record is never served
      if (!this._knows(archiveId)) return notFound
      const record = await this._readRecord(archiveId)
      // Re-checked AFTER the await on every path, a cache hit included: the
      // record may have been deleted or aged out while this read was in flight.
      if (!record || !this._knows(archiveId)) return notFound
      return { ok: true, ...pageHistory(record.saved?.history, { offset, limit }, this._historyHelper) }
    } catch (err) {
      log.warn(`Failed to read archived session: ${err?.message || err}`)
      return notFound
    }
  }

  /**
   * The saved session entry of one record, for a restore (#8866). The returned
   * object belongs to the caller (the one-record cache is dropped), because a
   * restore seeds history onto it and must not leave the cached copy mutated.
   * @param {string} archiveId
   * @returns {Promise<{ok: true, saved: object, meta: object} | {ok: false, code: string, message: string}>}
   */
  async getSaved(archiveId) {
    const notFound = { ok: false, code: ARCHIVE_NOT_FOUND_CODE, message: 'No archived session with that id' }
    try {
      this._ensureLoaded()
      this._sweep()
      if (!this._knows(archiveId)) return notFound
      const record = await this._readRecord(archiveId)
      if (!record || !this._knows(archiveId) || !record.saved || typeof record.saved !== 'object') return notFound
      this._invalidate(archiveId)
      const row = this._index.find((r) => r.archiveId === archiveId)
      return { ok: true, saved: record.saved, meta: { ...row } }
    } catch (err) {
      log.warn(`Failed to read archived session for restore: ${err?.message || err}`)
      return notFound
    }
  }

  /**
   * Remove a record WITHOUT a tombstone: the session it held is live again
   * (#8866), so a later close must be free to archive it afresh. A tombstone
   * would make that archive (and a dismissed failed restore of the same
   * snapshot) dedupe to `duplicate` and drop the only copy.
   *
   * The file goes first: if the index write then fails the row is orphaned and
   * dropped at the next load (its file is gone); the other order would leave a
   * file the next load re-adopts.
   * @param {string} archiveId
   * @returns {'released'|'not_found'|'failed'}
   */
  release(archiveId) {
    try {
      this._ensureLoaded()
      this._sweep()
      if (!this._knows(archiveId)) return 'not_found'
      if (!this._unlinkRecord(archiveId)) return 'failed'
      this._invalidate(archiveId)
      this._index = this._index.filter((row) => row.archiveId !== archiveId)
      this._writeIndex({ durable: true })
      return 'released'
    } catch (err) {
      log.warn(`Failed to release archived session: ${err?.message || err}`)
      return 'failed'
    }
  }

  /**
   * @param {string} archiveId
   * @returns {'deleted'|'not_found'|'failed'} `failed` means the record could
   *   not be removed durably (its tombstone could not be written, or its file
   *   could not be unlinked): it is still listed
   */
  delete(archiveId) {
    try {
      this._ensureLoaded()
      this._sweep()
      if (!this._knows(archiveId)) return 'not_found'
      const row = this._index.find((r) => r.archiveId === archiveId)
      const { removed } = this._removeRows([row])
      return removed.length > 0 ? 'deleted' : 'failed'
    } catch (err) {
      log.warn(`Failed to delete archived session: ${err?.message || err}`)
      return 'failed'
    }
  }

  /**
   * Delete every record, AND cancel every snapshot still queued (a session
   * closed just before the request must not reappear after it).
   * @returns {{ deleted: number, failed: number }} `failed` counts records that
   *   are still on disk
   */
  deleteAll() {
    let deleted = 0
    let failed = 0
    try {
      this._ensureLoaded()
      this._sweep()
      const cancelled = this._cancelPending()
      const rows = [...this._index]
      const { removed, failed: stuck } = this._removeRows(rows)
      // Rows were written with the cancelled snapshots' tombstones; with no rows
      // the tombstones still need to reach disk.
      if (cancelled > 0 && rows.length === 0) this._writeIndex({ durable: true, create: true })
      deleted = cancelled + removed.length
      failed = stuck.length
    } catch (err) {
      log.warn(`Failed to delete archived sessions: ${err?.message || err}`)
      failed++
    }
    return { deleted, failed }
  }

  // -- internals ------------------------------------------------------------

  /**
   * Everything an archive attempt does BEFORE compression, synchronously:
   * load, retention, the skip rules, the dedupe, and the size-bounded JSON.
   * @returns {{ status: string } | { job: object }}
   */
  _prepare(saved, reason, { preserveExisting = false } = {}) {
    this._ensureLoaded({ preserveExisting })
    if (!preserveExisting) this._sweep() // the off switch stops new writes; it must not stop old data ageing out
    if (!this._enabled) return { status: 'skipped' }
    if (!savedHasHistory(saved)) return { status: 'skipped' }
    const archivedAt = this._now()
    const probe = metaFrom(saved, { archiveId: '0'.repeat(32), reason, archivedAt, bytes: 0 })
    if (!probe) return { status: 'skipped' }
    // The same snapshot — or an older one of the same session — again: a crash
    // between archive and the state flush, a stale entry seen on two boots, a
    // backup that still carries a source whose archive was since deleted
    // (tombstone), or one still being compressed.
    const candidate = { sessionId: probe.sessionId, lastActivityAt: probe.lastActivityAt, length: probe.historyLength }
    let built
    if (preserveExisting) {
      built = buildRecordJson(saved, { archivedAt, reason: probe.reason }, this._maxRecordBytes)
      if (!built || built.omittedOldest > 0) return { status: 'archive_record_too_large' }
    }
    if (!preserveExisting && this._isKnownSnapshot(candidate)) return { status: 'duplicate' }

    built ??= buildRecordJson(saved, { archivedAt, reason: probe.reason }, this._maxRecordBytes)
    if (!built) throw new Error(`no history entry fits the ${this._maxRecordBytes}-byte record bound`)
    if (built.omittedOldest > 0) {
      log.warn(`Archiving session ${probe.sessionId}: the ${built.omittedOldest} oldest history entries exceed the record size bound and were omitted`)
    }
    const archiveId = randomBytes(16).toString('hex')
    return {
      job: {
        archiveId,
        json: built.json,
        candidate,
        done: false,
        meta: { ...probe, archiveId, historyLength: built.kept, omittedOldest: built.omittedOldest },
      },
    }
  }

  _isKnownSnapshot(candidate) {
    return this._index.some((row) => snapshotCovers({ sessionId: row.sessionId, lastActivityAt: row.lastActivityAt, length: rowSourceLength(row) }, candidate))
      || this._tombstones.some((t) => snapshotCovers(tombstoneAsSnapshot(t), candidate))
      || this._pending.some((job) => snapshotCovers(job.candidate, candidate))
  }

  _confirmRecordDurability(archiveId) {
    fsyncForDurability(this._recordPath(archiveId), { strict: true })
    const verdict = confirmRenameDurable(this._recordPath(archiveId), {
      durable: true, fsync: (target, options) => fsyncForDurability(target, { ...options, strict: true }),
    })
    if (verdict.durabilityUnconfirmed || !this._writeIndex({ durable: true, requireConfirmed: true })) return false
    this._confirmedWrites.add(archiveId)
    return true
  }

  // A parked move cannot make space by removing ANY existing live archive record.
  // Parked moves refuse a pending queue before preparation. A separate later
  // archive operation follows ordinary retention after the source was moved.
  _fitsWithoutEviction(job, gz) {
    const now = this._now()
    const live = this._index.filter(row => now - row.archivedAt <= this._maxAgeDays * DAY_MS)
    return now - job.meta.archivedAt <= this._maxAgeDays * DAY_MS
      && live.length + 1 <= this._maxEntries
      && live.reduce((bytes, row) => bytes + (row.bytes || 0), gz.length) <= this._maxMegabytes * MIB
  }

  /**
   * Write a prepared job's compressed record and index it. THROWS on a failed
   * write (after removing the temp file the failed write may have left).
   * @returns {object|null} the roster row; null (nothing written, NOTHING
   *   evicted) when the record alone exceeds the user's byte cap
   */
  _commit(job, gz, { durable = false, preserveExisting = false } = {}) {
    if (gz.length > this._maxMegabytes * MIB) {
      log.warn(`Not archiving session ${job.meta.sessionId}: its ${gz.length}-byte record alone exceeds the sessionArchive.maxMegabytes cap (${this._maxMegabytes})`)
      return null
    }
    mkdirSync(this._dir, { recursive: true, mode: 0o700 })
    // mkdir's mode only applies to a directory it creates, and is masked by the
    // umask; make the guarantee explicit for one that already existed.
    if (!isWindows) {
      try { chmodSync(this._dir, 0o700) } catch { /* best effort */ }
    }
    const path = this._recordPath(job.archiveId)
    try {
      // Mark before writing: a throw may occur after the rename, leaving a
      // readable file whose durability was never confirmed.
      if (preserveExisting) this._unconfirmedWrites.add(job.archiveId)
      const verdict = this._writeFile(path, gz, { tmpSuffix: this._tmpSuffix, durable, strict: preserveExisting })
      if (durable && !verdict?.durabilityUnconfirmed) {
        this._unconfirmedWrites.delete(job.archiveId)
        if (preserveExisting) this._confirmedWrites.add(job.archiveId)
      }
    } catch (err) {
      this._unlinkTemp(path)
      throw err
    }
    const meta = { ...job.meta, bytes: gz.length }
    this._index.push(meta)
    if (!preserveExisting) this._enforceRetention(job.archiveId)
    const indexConfirmed = this._writeIndex({ durable, requireConfirmed: preserveExisting })
    if (preserveExisting && !indexConfirmed) this._unconfirmedWrites.add(job.archiveId)
    return { ...meta }
  }

  _schedule() {
    if (this._pumping) return
    this._pumping = (async () => {
      try {
        for (;;) {
          const job = this._pending.find((j) => !j.done)
          if (!job) break
          await this._runJob(job)
        }
      } finally {
        this._pumping = null
      }
    })()
  }

  async _runJob(job) {
    try {
      const gz = await gzipAsync(job.json, GZIP_OPTS)
      if (job.done) return // drainSync() finished it, or deleteAll() cancelled it, while we compressed
      job.done = true
      this._commit(job, gz)
    } catch (err) {
      job.done = true
      log.warn(`Failed to archive a closed session: ${err?.message || err}`)
    } finally {
      this._pending = this._pending.filter((j) => j !== job)
    }
  }

  /** Cancel every queued snapshot and tombstone it. @returns {number} how many */
  _cancelPending() {
    let cancelled = 0
    for (const job of this._pending) {
      if (job.done) continue
      job.done = true
      this._addTombstone(job.candidate.sessionId, job.candidate.lastActivityAt, job.candidate.length)
      cancelled++
    }
    this._pending = []
    return cancelled
  }

  /** Apply retention now (it persists the index itself when it drops anything). */
  _sweep() {
    this._enforceRetention()
  }

  _addTombstone(sessionId, lastActivityAt, length) {
    const tombstone = { sessionId, lastActivityAt, historyLength: length, at: this._now() }
    this._tombstones.push(tombstone)
    if (this._tombstones.length > MAX_TOMBSTONES) this._tombstones.splice(0, this._tombstones.length - MAX_TOMBSTONES)
    return tombstone
  }

  /**
   * Remove rows DURABLY: the index (without the rows, with their tombstones) is
   * written FIRST and the record files are unlinked only after that succeeded,
   * so a crash or a failed write can never leave a deleted record without its
   * tombstone. A row whose file could not be unlinked is put back (and its
   * tombstone dropped) so it stays visible and is retried.
   * @param {object[]} rows
   * @returns {{ removed: object[], failed: object[] }}
   */
  _removeRows(rows) {
    if (rows.length === 0) return { removed: [], failed: [] }
    const ids = new Set(rows.map((row) => row.archiveId))
    const prevIndex = this._index
    const prevTombstones = this._tombstones
    this._index = prevIndex.filter((row) => !ids.has(row.archiveId))
    this._tombstones = [...prevTombstones]
    const added = new Map()
    for (const row of rows) added.set(row.archiveId, this._addTombstone(row.sessionId, row.lastActivityAt, rowSourceLength(row)))
    if (!this._writeIndex({ durable: true })) {
      this._index = prevIndex
      this._tombstones = prevTombstones
      return { removed: [], failed: rows }
    }
    const removed = []
    const failed = []
    for (const row of rows) {
      if (this._unlinkRecord(row.archiveId)) {
        removed.push(row)
        this._invalidate(row.archiveId)
      } else {
        failed.push(row)
      }
    }
    if (failed.length > 0) {
      const stuck = new Set(failed.map((row) => added.get(row.archiveId)))
      this._index = [...this._index, ...failed]
      this._tombstones = this._tombstones.filter((t) => !stuck.has(t))
      this._writeIndex({ durable: true })
    }
    return { removed, failed }
  }

  /** A client-supplied id is only ever used after BOTH checks. */
  _knows(archiveId) {
    return typeof archiveId === 'string'
      && ARCHIVE_ID_RE.test(archiveId)
      && this._index.some((row) => row.archiveId === archiveId)
  }

  _recordPath(archiveId) {
    // Only ever called with an id this class generated or one that passed _knows.
    return join(this._dir, `${archiveId}${RECORD_SUFFIX}`)
  }

  _invalidate(archiveId) {
    this._unconfirmedWrites.delete(archiveId)
    this._confirmedWrites.delete(archiveId)
    if (this._cache?.archiveId === archiveId) this._cache = null
  }

  _unlinkTemp(path) {
    try { unlinkSync(`${path}${this._tmpSuffix}`) } catch { /* nothing left to remove */ }
  }

  /** @returns {boolean} true when the file is gone afterwards */
  _unlinkRecord(archiveId) {
    try {
      unlinkSync(this._recordPath(archiveId))
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      log.warn(`Failed to remove archive record ${archiveId}: ${err?.message || err}`)
      return false
    }
  }

  async _readRecord(archiveId) {
    if (this._cache?.archiveId === archiveId) return this._cache.record
    let record
    try {
      const raw = await gunzipAsync(await readFileNoFollow(this._recordPath(archiveId)), { maxOutputLength: this._maxRecordBytes })
      record = JSON.parse(raw.toString('utf8'))
    } catch (err) {
      log.warn(`Unreadable archive record ${archiveId}: ${errTag(err)}`)
      return null
    }
    if (!record || typeof record !== 'object') return null
    // The record may have been deleted or aged out while it was being read.
    if (!this._knows(archiveId)) return null
    this._cache = { archiveId, record }
    return record
  }

  /**
   * Persist the index and tombstones. The record files are the authority for
   * rows (a lost index is rebuilt), but TOMBSTONES exist nowhere else, so
   * callers that depend on one check the result.
   * @returns {boolean} false when the write failed (its temp file is removed)
   */
  _writeIndex({ durable = false, create = false, requireConfirmed = false } = {}) {
    if (!existsSync(this._dir)) {
      if (!create) return true
      try { mkdirSync(this._dir, { recursive: true, mode: 0o700 }) } catch (err) {
        log.warn(`Failed to create the session archive directory: ${err?.message || err}`)
        return false
      }
    }
    const path = join(this._dir, INDEX_FILE)
    try {
      const verdict = this._writeFile(path, JSON.stringify({ version: FORMAT_VERSION, entries: this._index, tombstones: this._tombstones }), { tmpSuffix: this._tmpSuffix, durable, strict: requireConfirmed })
      return !requireConfirmed || !verdict?.durabilityUnconfirmed
    } catch (err) {
      this._unlinkTemp(path)
      log.warn(`Failed to write the session archive index: ${err?.message || err}`)
      return false
    }
  }

  /**
   * Read the index, reconcile it with the record files, then apply retention.
   * Only a MISSING directory (or index) means "empty": any other read error
   * THROWS, leaving the archive unloaded so the next call retries, instead of
   * caching an empty index that the next write would persist over real data.
   */
  _ensureLoaded({ preserveExisting = false } = {}) {
    if (this._index) return
    if (!this._dirValid) {
      this._index = []
      return
    }
    let names
    try {
      names = readdirSync(this._dir)
    } catch (err) {
      // ENOTDIR: a path component is a file, so there is no archive here either.
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        this._index = []
        this._tombstones = []
        return
      }
      throw err
    }
    const onDisk = new Set()
    for (const name of names) {
      const m = RECORD_FILE_RE.exec(name)
      if (m) {
        onDisk.add(m[1])
      } else if (TMP_FILE_RE.test(name)) {
        // A temp left by a write that died mid-way. Load precedes this process's
        // own writes, so it cannot be ours in flight; it can hold transcript bytes.
        try { unlinkSync(join(this._dir, name)) } catch { /* best effort */ }
      }
    }

    let indexed = []
    let tombstones = []
    let dirty = false
    let indexExisted = true
    try {
      const parsed = JSON.parse(readFileNoFollowSync(join(this._dir, INDEX_FILE)).toString('utf8'))
      if (!parsed || !Array.isArray(parsed.entries)) throw new Error('malformed index')
      const seen = new Set()
      for (const row of parsed.entries) {
        const meta = metaFromIndexRow(row)
        if (!meta || seen.has(meta.archiveId)) { dirty = true; continue }
        seen.add(meta.archiveId)
        indexed.push(meta)
      }
      if (Array.isArray(parsed.tombstones)) {
        const valid = parsed.tombstones.map(tombstoneFromIndexRow).filter(Boolean)
        if (valid.length !== parsed.tombstones.length) dirty = true
        tombstones = valid.slice(-MAX_TOMBSTONES)
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        indexExisted = false
      } else if (err?.name === 'SyntaxError' || err?.code === 'ELOOP' || err?.code === 'ENOTREG' || err?.message === 'malformed index') {
        // Corrupt (or a planted symlink): rebuild from the record files. Log the
        // class of error only — a parse message can quote the file's content.
        log.warn(`Session archive index unreadable (${errTag(err)}) — rebuilding from the record files`)
      } else {
        throw err // EACCES, EIO, ...: not "empty" — do not overwrite what we cannot read
      }
      indexed = []
      tombstones = []
      dirty = true
    }

    // Drop rows whose file is gone.
    const reconciled = indexed.filter((meta) => onDisk.has(meta.archiveId))
    if (reconciled.length !== indexed.length) dirty = true
    // Adopt record files the index does not know — unless a tombstone says the
    // record was deleted (its unlink never ran: a crash between the two).
    const known = new Set(reconciled.map((meta) => meta.archiveId))
    for (const archiveId of onDisk) {
      if (known.has(archiveId)) continue
      const adopted = this._deriveMeta(archiveId)
      if (!adopted) continue
      const candidate = { sessionId: adopted.sessionId, lastActivityAt: adopted.lastActivityAt, length: rowSourceLength(adopted) }
      if (tombstones.some((t) => snapshotCovers(tombstoneAsSnapshot(t), candidate))) {
        if (!preserveExisting) this._unlinkRecord(archiveId)
        continue
      }
      reconciled.push(adopted)
      dirty = true
    }
    this._index = reconciled
    this._tombstones = tombstones
    if (!preserveExisting) this._enforceRetention()
    // An empty directory with no index is simply empty: do not create a file.
    if (dirty && (indexExisted || this._index.length > 0)) this._writeIndex()
  }

  /** Derive a roster row from a record file the index does not know. */
  _deriveMeta(archiveId) {
    try {
      const compressed = readFileNoFollowSync(this._recordPath(archiveId))
      const raw = gunzipSync(compressed, { maxOutputLength: this._maxRecordBytes })
      const record = JSON.parse(raw.toString('utf8'))
      if (!record || typeof record !== 'object' || !record.saved || typeof record.saved !== 'object') return null
      return metaFrom(record.saved, {
        archiveId,
        reason: record.reason,
        archivedAt: record.archivedAt,
        bytes: compressed.length,
        omittedOldest: record.omittedOldest,
      })
    } catch (err) {
      log.warn(`Skipping unreadable archive record ${archiveId}: ${errTag(err)}`)
      return null
    }
  }

  /**
   * Age, then count, then total bytes — oldest first each time — through
   * `_removeRows`, so each dropped row's tombstone is on disk before its file is
   * unlinked. Only as many rows as needed are dropped, and `protectId` (the
   * record being committed) is never evicted to satisfy the COUNT or BYTE cap
   * (a record that is itself past maxAge ages out at the next sweep as usual). A pass whose index write
   * failed drops nothing and is retried by the next one.
   * @param {string} [protectId]
   * @returns {number} how many rows were dropped
   */
  _enforceRetention(protectId) {
    if (!this._index || this._index.length === 0) return 0
    const now = this._now()
    const maxAgeMs = this._maxAgeDays * DAY_MS
    const maxBytes = this._maxMegabytes * MIB
    const oldestFirst = [...this._index].sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0) || (a.archiveId < b.archiveId ? -1 : 1))
    const drop = new Set()
    for (const row of oldestFirst) {
      if (typeof row.archivedAt === 'number' && now - row.archivedAt > maxAgeMs) drop.add(row.archiveId)
    }
    const kept = oldestFirst.filter((row) => !drop.has(row.archiveId))
    const evictable = () => kept.find((row) => row.archiveId !== protectId)
    while (kept.length > this._maxEntries) {
      const victim = evictable()
      if (!victim) break
      drop.add(victim.archiveId)
      kept.splice(kept.indexOf(victim), 1)
    }
    let total = kept.reduce((sum, row) => sum + (row.bytes || 0), 0)
    while (total > maxBytes) {
      const victim = evictable()
      if (!victim) break
      drop.add(victim.archiveId)
      kept.splice(kept.indexOf(victim), 1)
      total -= victim.bytes || 0
    }
    if (drop.size === 0) return 0
    return this._removeRows(oldestFirst.filter((row) => drop.has(row.archiveId))).removed.length
  }
}
