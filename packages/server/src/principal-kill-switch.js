/**
 * The persistent agent-principal kill switch (docs/security/agent-principals.md 10.2).
 *
 * State: `{ all, labels }`. `all` disables every principal; `labels` disables the
 * principals carrying one of those operator labels. Re-enabling is an explicit operator
 * action (`enable`), never automatic.
 *
 * ORDER (shared with revoke): flip MEMORY first, then persist durably, then report.
 * `disable` makes the switch effective in memory before it touches the disk, so a failed
 * or slow persist can never leave principals live. A failed persist keeps memory
 * disabled and reports `durable: false`. Residual: a restart before a successful persist
 * can revive the principals, so the owner should disable again once the file is writable.
 *
 * THE FILE. `<config dir>/principals-disabled.json` holds `{ version, all, labels,
 * updatedAt, generation, historySince, historyLabels }`. The last three history fields
 * are optional on old files; new files keep an all-label boundary and bounded per-label
 * boundaries, so a label change preserves the other readers' windows. The file is
 * written ONLY by the daemon, through `writeDurableFile` (temp file, fsync, rename, fsync
 * of the directory; mode 0600). Read through `readTrustedSecretFile` (O_NOFOLLOW, fstat of
 * the same fd, exact mode 0600, owner check, size cap).
 *
 * BOOT READS FAIL CLOSED. An ABSENT file means the switch was never thrown: enabled. A file
 * that is unreadable, corrupt, a symlink, not 0600, not ours, oversized or of an unknown
 * shape means DISABLED FOR ALL, with `health()` saying why. Enabling from that state is
 * the operator's explicit `enable --all`, which rewrites a good file.
 *
 * The permissive direction (`enable`) flips memory only after the file is published AND
 * confirmed durable, so an unconfirmed write can never leave the daemon enabled while the
 * file may still say disabled (or the reverse after a restart).
 */
import { mkdirSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { dirname } from 'node:path'
import { readTrustedSecretFile } from './trusted-file-read.js'
import { writeDurableFile } from './durable-write.js'
import { configPath } from './config-dir.js'
import { createLogger } from './logger.js'
import { PRINCIPAL_LABEL_PATTERN } from './principal-label.js'

const log = createLogger('principal-kill-switch')

export const KILL_SWITCH_VERSION = 1
// Includes the bounded per-label observation metadata, even at maximum label length.
export const MAX_KILL_SWITCH_BYTES = 64 * 1024
/** The one bound the writer and the reader share: a state the reader rejects is never written. */
export const MAX_KILL_SWITCH_LABELS = 256

/** `<config dir>/principals-disabled.json`, resolved per call so CHROXY_CONFIG_DIR is honored. */
export function killSwitchPath() {
  return configPath('principals-disabled.json')
}

function parseFlag(content) {
  let doc
  try { doc = JSON.parse(content) } catch { return { reason: 'the kill-switch file is not valid JSON' } }
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== KILL_SWITCH_VERSION ||
      typeof doc.all !== 'boolean' || !Array.isArray(doc.labels) || doc.labels.length > MAX_KILL_SWITCH_LABELS ||
      !doc.labels.every((l) => typeof l === 'string' && PRINCIPAL_LABEL_PATTERN.test(l))) {
    return { reason: 'the kill-switch file has an unrecognised shape' }
  }
  const validGeneration = (g) => typeof g === 'string' && g.length > 0 && g.length <= 64
  if (Object.hasOwn(doc, 'historyFloor') && (doc.historyFloor === null || typeof doc.historyFloor !== 'object' || Array.isArray(doc.historyFloor) ||
      !Number.isSafeInteger(doc.historyFloor.since) || doc.historyFloor.since < 0 || !validGeneration(doc.historyFloor.generation))) {
    return { reason: 'the kill-switch file has unrecognised history metadata' }
  }
  const hasHistory = Object.hasOwn(doc, 'historySince') || Object.hasOwn(doc, 'historyLabels')
  if (hasHistory) {
    if (!Number.isSafeInteger(doc.historySince) || doc.historySince < 0 || !validGeneration(doc.generation) ||
        !Array.isArray(doc.historyLabels) || doc.historyLabels.length > MAX_KILL_SWITCH_LABELS ||
        !doc.historyLabels.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r) &&
          typeof r.label === 'string' && PRINCIPAL_LABEL_PATTERN.test(r.label) &&
          validGeneration(r.generation) && Number.isSafeInteger(r.since) && r.since > 0) ||
        new Set(doc.historyLabels.map((r) => r.label)).size !== doc.historyLabels.length) {
      return { reason: 'the kill-switch file has unrecognised history metadata' }
    }
  }
  return { all: doc.all, labels: [...new Set(doc.labels)], generation: typeof doc.generation === 'string' ? doc.generation : 'legacy',
    historySince: hasHistory ? doc.historySince : (Number.isSafeInteger(doc.updatedAt) && doc.updatedAt > 0 ? doc.updatedAt : null),
    historyLabels: hasHistory ? doc.historyLabels : [], historyFloor: doc.historyFloor ?? { since: 0, generation: 'absent' },
    updatedAt: Number.isSafeInteger(doc.updatedAt) ? doc.updatedAt : 0 }
}

export class PrincipalKillSwitch extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.path]
   * @param {() => number} [opts.now]
   * @param {(path: string, data: string) => { durable: boolean, unconfirmed: string|null }} [opts.writeDurable]
   * @param {Function} [opts.readSecret]
   */
  constructor({ path, now = Date.now, writeDurable = writeDurableFile, readSecret = readTrustedSecretFile } = {}) {
    super()
    this._generation = 'absent'
    this._historySince = 0
    this._historyLabels = new Map()
    this._revision = 0
    this._highestTime = 0
    this._historyFloor = { since: 0, generation: 'absent' }
    this._pathOpt = path ?? null
    this._now = now
    this._writeDurable = writeDurable
    this._readSecret = readSecret
    this._all = false
    this._labels = new Set()
    this._health = { ok: true, status: 'unloaded', reason: null }
    this.load()
  }

  get path() { return this._pathOpt ?? killSwitchPath() }

  /** Boot read. Fail closed; see the header. Replaces the in-memory state. */
  load() {
    let read
    try {
      read = this._readSecret(this.path, { mode: 0o600, checkOwner: true, maxSize: MAX_KILL_SWITCH_BYTES })
    } catch (err) {
      return this._failClosed(`the kill-switch file could not be read (${err?.code || 'error'})`)
    }
    if (read.status === 'absent') {
      this._generation = 'absent'
      this._historySince = 0
      this._historyLabels = new Map()
      this._all = false
      this._labels = new Set()
      this._health = { ok: true, status: 'absent', reason: null }
      this._changed()
      return this.health()
    }
    if (read.status === 'refused') return this._failClosed(`the kill-switch file is not trusted (${read.code})`)
    const parsed = parseFlag(read.content)
    if ('reason' in parsed) return this._failClosed(parsed.reason)
    this._historyFloor = parsed.historyFloor
    this.observeTime(Math.max(parsed.updatedAt, parsed.historySince ?? 0, parsed.historyFloor.since, ...parsed.historyLabels.map((r) => r.since)))
    this._generation = parsed.generation
    this._historySince = parsed.historySince ?? this._now()
    this._historyLabels = new Map(parsed.historyLabels.map((r) => [r.label, r]))
    this._all = parsed.all
    this._labels = new Set(parsed.labels)
    this._health = { ok: true, status: 'ok', reason: null }
    this._changed()
    return this.health()
  }

  _failClosed(reason) {
    this._all = true
    this._labels = new Set()
    this._health = { ok: false, status: 'invalid', reason: `${reason}: every agent principal is disabled until an operator runs \`chroxy agent enable --all\`` }
    this._changed()
    log.error(`Kill-switch file unusable, every principal is disabled: ${reason}`)
    return this.health()
  }

  get generation() { return this._generation }

  get historySince() { return this._historySince }

  get revision() { return this._revision }

  _changed() {
    const signature = JSON.stringify([
      this._all, [...this._labels].sort(), this._generation, this._historySince,
      [...this._historyLabels.values()].sort((a, b) => a.label.localeCompare(b.label)), this._historyFloor, this._health.ok,
    ])
    if (signature === this._stateSignature) return
    this._stateSignature = signature
    this._revision++
    this.emit('change')
  }

  /** The daemon shares its in-memory high-water mark with this writer. */
  observeTime(time = this._now()) {
    if (Number.isSafeInteger(time)) this._highestTime = Math.max(this._highestTime, time)
    this._clock?.observeTime(this._highestTime)
    return this._highestTime
  }

  setClock(clock) {
    this._clock = clock
    clock.observeTime(this._highestTime)
  }

  _nextStamp() {
    const stamp = this._clock ? this._clock.nextStamp() : Math.max(this._now(), this._highestTime + 1)
    this.observeTime(stamp)
    return stamp
  }

  /** Reader identity always includes the label generation, independent of timestamps. */
  historyWindow(label) {
    const local = this._historyLabels.get(label) ?? this._historyFloor
    return {
      generation: this._generation,
      labelGeneration: local.generation,
      since: Math.max(this._historySince, local.since),
    }
  }

  _labelHistory(label, since) {
    const records = new Map(this._historyLabels)
    const floor = { ...this._historyFloor }
    if (!records.has(label) && records.size >= MAX_KILL_SWITCH_LABELS) {
      const oldest = [...records.values()].reduce((a, b) => a.since <= b.since ? a : b)
      records.delete(oldest.label)
      floor.since = Math.max(floor.since, oldest.since)
      floor.generation = String(since)
    }
    records.set(label, { label, generation: String(since), since })
    return { records, floor }
  }

  /** Called only by store upkeep after a trusted refresh and any durable removals. */
  pruneHistoryLabels(storedEntries) {
    if (!this._health.ok) return
    const kept = [...this._historyLabels.values()].filter((r) => this._labels.has(r.label) ||
      storedEntries.some((e) => e == null || typeof e.label !== 'string' ||
        e.label === r.label))
    if (kept.length === this._historyLabels.size) return
    // No stored entry uses these labels, so other labels keep their windows.
    const outcome = this._persist({ ...this.snapshot(), historyLabels: kept })
    if (!outcome.durable) return
    this._historyLabels = new Map(kept.map((r) => [r.label, r]))
    this._changed()
  }

  health() { return { ...this._health } }

  /** Memory only: the per-frame check. */
  isDisabled(label) {
    return this._all || (typeof label === 'string' && this._labels.has(label))
  }

  /** @returns {{ all: boolean, labels: string[] }} */
  snapshot() { return { all: this._all, labels: [...this._labels].sort() } }

  _persist(state) {
    const text = JSON.stringify({ version: KILL_SWITCH_VERSION, all: state.all, labels: state.labels,
      updatedAt: state.updatedAt ?? this._nextStamp(), generation: state.generation ?? this._generation,
      historySince: state.historySince ?? this._historySince,
      historyLabels: state.historyLabels ?? [...this._historyLabels.values()],
      historyFloor: state.historyFloor ?? this._historyFloor,
    }, null, 2) + '\n'
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const r = this._writeDurable(this.path, text)
      if (!r.durable) log.error(`Kill-switch file written but not confirmed durable (${r.unconfirmed})`)
      return { published: true, durable: r.durable, error: r.durable ? null : (r.unconfirmed ?? 'unconfirmed') }
    } catch (err) {
      log.error(`Kill-switch file write failed: ${err?.code || err?.message || 'error'}`)
      return { published: false, durable: false, error: err?.code || 'WRITE_FAILED' }
    }
  }

  /**
   * Disable every principal (`{ all: true }`) or one label. MEMORY FIRST: the switch is
   * effective before the first byte is written, and stays effective if the write fails.
   * @param {{ all?: true, label?: string }} selector
   * @returns {{ ok: true, durable: boolean, persistError: string|null, state: { all: boolean, labels: string[] } } | { ok: false, code: string }}
   */
  disable(selector) {
    if (selector?.all === true) this._all = true
    else if (typeof selector?.label === 'string' && PRINCIPAL_LABEL_PATTERN.test(selector.label)) {
      // Never acknowledge a state the boot reader rejects (it would fail closed to disable-ALL).
      // Re-disabling a listed label remains available at capacity.
      if (!this._labels.has(selector.label) && this._labels.size >= MAX_KILL_SWITCH_LABELS) return { ok: false, code: 'TOO_MANY_LABELS' }
      this._labels.add(selector.label)
    } else return { ok: false, code: 'BAD_REQUEST' }
    const updatedAt = this._nextStamp()
    if (selector.all === true) {
      this._generation = String(updatedAt)
      this._historySince = updatedAt
      this._historyLabels.clear()
    } else {
      const { records, floor } = this._labelHistory(selector.label, updatedAt)
      this._historyLabels = records
      this._historyFloor = floor
    }
    const state = this.snapshot()
    const outcome = this._persist({ ...state, updatedAt })
    this._changed()
    return { ok: true, durable: outcome.durable, persistError: outcome.error, state }
  }

  /**
   * Re-enable every principal or one label: explicit, never automatic. The permissive
   * direction, so the file is published FIRST and memory flips only if the write did not
   * throw: a failed write leaves the daemon disabled, as the file still says.
   * @param {{ all?: true, label?: string }} selector
   * @returns {{ ok: true, durable: boolean, persistError: string|null, state: object } | { ok: false, code: string, state?: object }}
   */
  enable(selector) {
    let all = this._all
    const labels = new Set(this._labels)
    if (selector?.all === true) { all = false; labels.clear() }
    else if (typeof selector?.label === 'string' && PRINCIPAL_LABEL_PATTERN.test(selector.label)) {
      // A label cannot be re-enabled while everything is disabled: that is `enable --all`.
      if (this._all) return { ok: false, code: 'ALL_DISABLED', state: this.snapshot() }
      labels.delete(selector.label)
    } else return { ok: false, code: 'BAD_REQUEST' }
    const updatedAt = this._nextStamp()
    const { records: historyLabels, floor: historyFloor } = selector.all === true
      ? { records: new Map(), floor: this._historyFloor } : this._labelHistory(selector.label, updatedAt)
    const next = { all, labels: [...labels].sort(),
      generation: selector.all === true ? String(updatedAt) : this._generation, updatedAt,
      historySince: selector.all === true ? updatedAt : this._historySince,
      historyLabels: [...historyLabels.values()], historyFloor,
    }
    const outcome = this._persist(next)
    if (!outcome.published) return { ok: false, code: 'PERSIST_FAILED', state: this.snapshot() }
    // Published but not confirmed durable: the file may already read "enabled" and a restart
    // could apply it. Lifting the brake on an unconfirmed write is the unsafe direction, so
    // memory stays disabled and the operator is told to settle the state.
    if (outcome.durable !== true) return { ok: false, code: 'PERSIST_UNCONFIRMED', persistError: outcome.error, state: this.snapshot() }
    this._generation = next.generation
    this._historySince = next.historySince
    this._historyLabels = historyLabels
    this._historyFloor = historyFloor
    this._all = all
    this._labels = labels
    this._health = { ok: true, status: 'ok', reason: null }
    this._changed()
    return { ok: true, durable: outcome.durable, persistError: outcome.error, state: this.snapshot() }
  }
}

export function createPrincipalKillSwitch(opts) { return new PrincipalKillSwitch(opts) }
