/**
 * The agent-principal credential store (docs/security/agent-principals.md §3).
 *
 * A principal is a scoped, revocable, labelled credential for a supervisor agent. The
 * daemon keeps ONLY a SHA-256 hash of each token plus the grant's metadata, in a 0600
 * file in the config dir, read through `readTrustedSecretFile` (O_NOFOLLOW open, fstat
 * of the same fd, exact-mode and owner check). The CLI never edits this file: the
 * daemon process is the only writer, so daemon and CLI cannot race.
 *
 * FAIL CLOSED. A store that is not exactly 0600, not owned by the daemon's uid, a
 * symlink, not a regular file, oversized or corrupt invalidates EVERY principal, and
 * `health()` says why in words an operator can act on (`chroxy doctor` surfaces it). A
 * single malformed entry is dropped (it grants nothing) without taking the rest down;
 * unrevoked entries sharing a label with overlapping lifetimes are all refused.
 *
 * Watch creation accepts validated hash-only entries through `grant`, after the server
 * has recorded the attempt and published the token file. All other tiers are refused.
 * `buildPrincipalEntry` is the shared pure validator; `_testOnlyInsertEntry` remains
 * available only on stores explicitly constructed for tests.
 *
 * TRUST BOUNDARY. Anyone who can write files as the daemon's uid can hand-write a valid
 * 0600 store and so create a principal. That is the same boundary as reading
 * `connection.json` for the primary token (contract section 2, the same-user limit); it is
 * not a mint path in this code, and nothing here defends against it.
 *
 * REVOKE ORDER (§3, §10.2): flip in memory first (fail closed: the credential is dead
 * the instant the call starts), then persist with the durable write, then report. A
 * failed persist leaves memory revoked and reports `durable: false`; a refresh from disk
 * never un-revokes an id the process has revoked.
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { readTrustedSecretFile } from './trusted-file-read.js'
import { safeTokenCompare } from './token-compare.js'
import { writeDurableFile } from './durable-write.js'
import { configPath } from './config-dir.js'
import { createLogger } from './logger.js'
import { PRINCIPAL_TIER_ORDER } from './principal-policy.js'
import { PRINCIPAL_LABEL_PATTERN } from './principal-label.js'
import { removePrincipalTokenFile, cleanupPrincipalTokenTemps } from './principal-token-file.js'

const log = createLogger('principal-store')

/** `<config dir>/principals.json`, resolved per call so CHROXY_CONFIG_DIR is honored. */
export function principalStorePath() {
  return configPath('principals.json')
}

export const PRINCIPAL_STORE_VERSION = 1
export { PRINCIPAL_LABEL_PATTERN }
export const DEFAULT_PRINCIPAL_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_PRINCIPAL_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const PRINCIPAL_RETENTION_MS = 24 * 60 * 60 * 1000
/** A store is a few KB; a bigger file is not ours. */
export const MAX_PRINCIPAL_STORE_BYTES = 256 * 1024
const STORE_FULL_MESSAGE = 'The agent sign-in store is full. Wait for old sign-ins to be cleaned up, or name fewer sessions or folders.'
const MAX_PRINCIPALS = 256
const MAX_CONSTRAINT_ENTRIES = 64
const MAX_CONSTRAINT_LENGTH = 1024
const MAX_PRESENTED_TOKEN_LENGTH = 512
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/
const PRINCIPAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** @param {string} token @returns {string} */
export function hashPrincipalToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function serializeStore(principals) {
  return JSON.stringify({ version: PRINCIPAL_STORE_VERSION, principals }, null, 2) + '\n'
}

function stringList(value) {
  if (!Array.isArray(value) || value.length > MAX_CONSTRAINT_ENTRIES) return null
  const out = []
  for (const v of value) {
    if (typeof v !== 'string' || v.length === 0 || v.length > MAX_CONSTRAINT_LENGTH) return null
    out.push(v)
  }
  return out
}

/**
 * Validate constraints. A grant must name at least one session id or cwd root; any
 * other shape grants nothing. Returns the cleaned object or null.
 */
function cleanConstraints(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {}
  for (const key of ['sessionIds', 'cwdRoots', 'providers', 'models']) {
    if (value[key] === undefined) continue
    const list = stringList(value[key])
    if (list === null) return null
    out[key] = list
  }
  const named = (out.sessionIds?.length ?? 0) + (out.cwdRoots?.length ?? 0)
  return named > 0 ? out : null
}

/**
 * Validate one stored entry. Pure. Returns `{ entry }` or `{ reason }`.
 * Expiry is absolute and bounded: an entry that lives longer than the maximum TTL is
 * refused, never clamped.
 * @param {unknown} raw
 * @returns {{ entry: object } | { reason: string }}
 */
export function parsePrincipalEntry(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'not an object' }
  const { principalId, tokenHash, label, tier, scope, constraints, createdAt, expiresAt, revokedAt } = raw
  if (typeof principalId !== 'string' || !PRINCIPAL_ID_PATTERN.test(principalId)) return { reason: 'bad principalId' }
  if (typeof tokenHash !== 'string' || !TOKEN_HASH_PATTERN.test(tokenHash)) return { reason: 'bad tokenHash' }
  if (typeof label !== 'string' || !PRINCIPAL_LABEL_PATTERN.test(label)) return { reason: 'bad label' }
  // An unknown or malformed scope grants nothing: the entry is invalid.
  if (typeof scope !== 'string' || !PRINCIPAL_TIER_ORDER.includes(scope)) return { reason: 'bad scope' }
  if (tier !== scope) return { reason: 'tier does not match scope' }
  const cleaned = cleanConstraints(constraints)
  if (cleaned === null) return { reason: 'bad constraints' }
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return { reason: 'bad createdAt' }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) return { reason: 'bad expiresAt' }
  if (expiresAt - createdAt > MAX_PRINCIPAL_TTL_MS) return { reason: 'expiresAt beyond the maximum TTL' }
  if (revokedAt !== null && revokedAt !== undefined && (!Number.isSafeInteger(revokedAt) || revokedAt <= 0)) {
    return { reason: 'bad revokedAt' }
  }
  return {
    entry: {
      principalId, tokenHash, label, tier, scope, constraints: cleaned, createdAt, expiresAt,
      revokedAt: revokedAt ?? null,
    },
  }
}

/**
 * Validate a grant request and build the entry a later `grant` will store. Pure: it
 * hashes a token it is GIVEN and never generates one. Refusals are returned, never
 * clamped: a TTL above the maximum is `TTL_TOO_LONG`.
 *
 * @param {{ label?: unknown, scope?: unknown, constraints?: unknown, ttlMs?: unknown }} req
 * @param {{ tokenHash: string, principalId: string, now: number }} ctx
 * @returns {{ ok: true, entry: object } | { ok: false, code: string, message: string }}
 */
export function buildPrincipalEntry(req, { tokenHash, principalId, now }) {
  const fail = (code, message) => ({ ok: false, code, message })
  if (typeof req?.label !== 'string' || !PRINCIPAL_LABEL_PATTERN.test(req.label)) {
    return fail('BAD_LABEL', 'label must match ^[a-z0-9_-]{1,32}$')
  }
  if (typeof req.scope !== 'string' || !PRINCIPAL_TIER_ORDER.includes(req.scope)) {
    return fail('BAD_SCOPE', `scope must be one of ${PRINCIPAL_TIER_ORDER.join(', ')}`)
  }
  const ttlMs = req.ttlMs === undefined ? DEFAULT_PRINCIPAL_TTL_MS : req.ttlMs
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) return fail('BAD_TTL', 'ttl must be a positive duration')
  if (ttlMs > MAX_PRINCIPAL_TTL_MS) return fail('TTL_TOO_LONG', 'ttl above 7 days is refused, not clamped')
  const constraints = cleanConstraints(req.constraints)
  if (constraints === null) return fail('BAD_CONSTRAINTS', 'a grant must name at least one session id or cwd root')
  const parsed = parsePrincipalEntry({
    principalId, tokenHash, label: req.label, tier: req.scope, scope: req.scope, constraints,
    createdAt: now, expiresAt: now + ttlMs, revokedAt: null,
  })
  if ('reason' in parsed) return fail('BAD_ENTRY', parsed.reason)
  return { ok: true, entry: parsed.entry }
}

function describeRefusal(code, mode) {
  const found = typeof mode === 'number' ? ` (mode is 0${mode.toString(8)})` : ''
  switch (code) {
    case 'EMODE': return `the principal store is not mode 0600${found}: re-mode it to 0600 under the daemon's uid`
    case 'EOWNER': return "the principal store is not owned by the daemon's uid: re-own it to the daemon's uid and mode 0600"
    case 'ELOOP': return 'the principal store is a symlink: replace it with a regular 0600 file owned by the daemon'
    case 'ENOTFILE': return 'the principal store is not a regular file'
    case 'ETOOBIG': return 'the principal store is larger than its size cap'
    default: return `the principal store could not be read safely (${code})`
  }
}

/**
 * @typedef {object} PrincipalSummary
 * @property {string} principalId
 * @property {string} label
 * @property {string} tier
 * @property {string} scope
 * @property {object} constraints
 * @property {number} expiresAt
 */

export class PrincipalStore extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.path]  defaults to `<config dir>/principals.json`, resolved per call
   * @param {() => number} [opts.now]
   * @param {(path: string, data: string) => { durable: boolean, unconfirmed: string|null }} [opts.writeDurable]
   * @param {boolean} [opts.allowTestInsert]  tests only; production never sets it
   * @param {(a: string, b: string) => boolean} [opts.compare]  the hash comparison; defaults to
   *   `safeTokenCompare`. Injectable only so a test can prove it runs once per stored entry.
   * @param {Function} [opts.readSecret]  defaults to `readTrustedSecretFile`; injectable so a test can make the read throw
   * @param {{ killSwitch: { isDisabled: (label: string) => boolean }, auditAvailable: () => boolean } | null} [opts.brakes]
   *   the kill switch and the audit-availability gate (S11, contract section 10). `state()` is the ONE
   *   choke point every credential check goes through (auth, the per-frame re-check, the keepalive
   *   sweep, the effect wrapper), so a brake here binds them all. Production builds one through
   *   `createGuardedPrincipalStore` (principal-brakes.js); a store built without it is for tests of
   *   the store alone and has no brake.
   */
  constructor({ path, now = Date.now, writeDurable = writeDurableFile, allowTestInsert = false, compare = safeTokenCompare, readSecret = readTrustedSecretFile, brakes = null } = {}) {
    super()
    this._brakes = brakes
    this._pathOpt = path ?? null
    this._now = now
    this._writeDurable = writeDurable
    this._compare = compare
    this._readSecret = readSecret
    this._allowTestInsert = allowTestInsert === true
    this._upkeepTimer = null
    this._historyCache = null
    this._highestTime = 0
    this._dirtyRevocations = false
    this._brakes?.killSwitch?.setClock?.(this)
    /** @type {Map<string, object>} */
    this._entries = new Map()
    this._invalidRaw = []
    /** id -> revocation time and absolute expiry; a refresh never un-revokes one */
    this._revokedInMemory = new Map()
    this._health = { ok: false, status: 'unloaded', code: 'UNLOADED', reason: 'the principal store has not been read yet' }
  }

  get path() { return this._pathOpt ?? principalStorePath() }

  /** The kill switch and audit gate (S11), or null for a store built without brakes. */
  get brakes() { return this._brakes }

  /**
   * Attach the brakes to a store built without them (the daemon: `createPrincipalStore()`
   * takes no options, so production can never pass `allowTestInsert`). One shot: a second
   * attach, or one onto a store that already has brakes, throws rather than swapping them.
   */
  attachBrakes(brakes) {
    if (this._brakes) throw new Error('principal brakes are already attached')
    if (typeof brakes?.killSwitch?.isDisabled !== 'function' || typeof brakes?.auditAvailable !== 'function') {
      throw new Error('principal brakes need a killSwitch and an auditAvailable gate')
    }
    this._brakes = brakes
    brakes.killSwitch.setClock?.(this)
    this._historyCache = null
  }

  now() { return this._now() }

  /** Observation stamps, unlike future expiry deadlines, seed the daemon's clock fence. */
  observeTime(time = this._now()) {
    if (Number.isSafeInteger(time)) this._highestTime = Math.max(this._highestTime, time)
    return this._highestTime
  }

  nextStamp() {
    this._highestTime = Math.max(this._now(), this._highestTime + 1)
    return this._highestTime
  }

  /** Doctor-readable state: `{ ok, status: 'ok'|'absent'|'invalid', code, reason }`. */
  health() { return { ...this._health } }

  /**
   * Re-read the store from disk. Fail closed: any refusal or corruption empties the
   * live set. Cheap (a few KB); called at every `auth`, not per frame.
   * @returns {{ ok: boolean, status: string, code: string|null, reason: string|null }}
   */
  refresh() {
    let read
    try {
      read = this._readSecret(this.path, { mode: 0o600, checkOwner: true, maxSize: MAX_PRINCIPAL_STORE_BYTES })
    } catch (err) {
      // The read itself can throw after the checks passed (EIO from readFileSync(fd)). A
      // store that cannot be read is not a store that is still trusted: nothing stays live.
      // `_revokedInMemory` is untouched, so a revoke made in this process survives.
      return this._setHealth({ ok: false, status: 'invalid', code: err?.code || 'EREAD', reason: `the principal store could not be read (${err?.code || 'error'}): every principal is refused until it can be` }, [], [])
    }
    if (read.status === 'absent') return this._setHealth({ ok: true, status: 'absent', code: null, reason: null }, [], [])
    if (read.status === 'refused') {
      return this._setHealth({ ok: false, status: 'invalid', code: read.code, reason: describeRefusal(read.code, read.mode) }, [], [])
    }
    let doc
    try {
      doc = JSON.parse(read.content)
    } catch {
      return this._setHealth({ ok: false, status: 'invalid', code: 'ECORRUPT', reason: 'the principal store is not valid JSON: restore it or delete it (deleting revokes every principal)' }, [], [])
    }
    if (doc == null || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== PRINCIPAL_STORE_VERSION ||
        !Array.isArray(doc.principals) || doc.principals.length > MAX_PRINCIPALS) {
      return this._setHealth({ ok: false, status: 'invalid', code: 'ECORRUPT', reason: 'the principal store has an unrecognised shape: restore it or delete it (deleting revokes every principal)' }, [], [])
    }
    // An identity named by two records is ambiguous, whatever else is wrong with either:
    // a malformed copy (an unknown scope, say) may be the revoked one. Checked on the RAW
    // records BEFORE any is discarded as malformed.
    const seenIds = new Set()
    for (const raw of doc.principals) {
      const id = raw !== null && typeof raw === 'object' ? raw.principalId : undefined
      if (typeof id !== 'string' || !PRINCIPAL_ID_PATTERN.test(id)) continue
      if (seenIds.has(id)) {
        return this._setHealth({ ok: false, status: 'invalid', code: 'ECORRUPT', reason: 'the principal store holds two records with one principalId: restore it or delete it (deleting revokes every principal)' }, [], [])
      }
      seenIds.add(id)
    }
    const entries = []
    const invalid = []
    const ids = new Set()
    for (const raw of doc.principals) {
      const parsed = parsePrincipalEntry(raw)
      if ('reason' in parsed) {
        invalid.push(raw)
        continue
      }
      // A principalId names exactly one grant. Two records with one id (a live one and a
      // revoked copy, in either order) cannot be told apart safely: the whole store is
      // corrupt and every principal is refused.
      if (ids.has(parsed.entry.principalId)) {
        return this._setHealth({ ok: false, status: 'invalid', code: 'ECORRUPT', reason: 'the principal store holds two records with one principalId: restore it or delete it (deleting revokes every principal)' }, [], [])
      }
      ids.add(parsed.entry.principalId)
      entries.push(parsed.entry)
    }
    // Keep every record addressable; ambiguity is derived from overlapping lifetimes.
    return this._setHealth({ ok: true, status: 'ok', code: null, reason: null }, entries, invalid)
  }

  _setHealth(health, entries, invalidRaw) {
    entries = entries.filter(e => !this._revokedInMemory.get(e.principalId)?.creationFailed)
    if (JSON.stringify([...this._entries.values()]) !== JSON.stringify(entries)) this._historyCache = null
    for (const e of entries) this.observeTime(Math.max(e.createdAt, e.revokedAt ?? 0))
    this._health = health
    this._entries = new Map(entries.map((e) => [e.principalId, e]))
    this._invalidRaw = invalidRaw
    if (invalidRaw.length > 0) log.warn(`${invalidRaw.length} principal store entr${invalidRaw.length === 1 ? 'y was' : 'ies were'} ignored (invalid or duplicate label)`)
    if (!health.ok) log.error(`Principal store invalid, every principal is refused: ${health.reason}`)
    if (!this._revoking) this.emit('change')
    return this.health()
  }

  _revokedAt(entry) {
    return this._revokedInMemory.get(entry.principalId)?.at ?? entry.revokedAt
  }

  /** Unrevoked grants with overlapping [createdAt, expiresAt) periods share no identity. */
  _labelOverlaps(entry) {
    return [...this._entries.values()].filter((other) => other.principalId !== entry.principalId &&
      other.label === entry.label && this._revokedAt(other) === null &&
      entry.createdAt < other.expiresAt && other.createdAt < entry.expiresAt)
  }

  /** Disabled, unexpired grants still reserve their operator label. */
  _reservesLabel(entry) {
    return this._revokedAt(entry) === null && this._now() < entry.expiresAt
  }

  /**
   * The daemon is the sole writer. Refresh and publish synchronously, with no await
   * between them, as in revoke. The read includes entries published before this call.
   * Revoked records remain until expiry as well as the retention deadline.
   */
  prune() {
    this.observeTime()
    this.refresh()
    const now = this._now()
    for (const [id, revoke] of this._revokedInMemory) {
      if (!this._entries.has(id) && now >= revoke.expiresAt + PRINCIPAL_RETENTION_MS) this._revokedInMemory.delete(id)
    }
    if (!this._health.ok) return { removed: 0, durable: false }
    const victims = [...this._entries.values()].filter((e) => {
      const revokedAt = this._revokedAt(e)
      // Retain evidence of an overlap while its other unrevoked grant could be live.
      if (revokedAt === null && this._labelOverlaps(e).some((other) => now < other.expiresAt)) return false
      const deadline = revokedAt === null
        ? e.expiresAt + PRINCIPAL_RETENTION_MS
        : Math.max(e.expiresAt, revokedAt + PRINCIPAL_RETENTION_MS)
      return now >= deadline
    })
    if (victims.length === 0) {
      if (this._dirtyRevocations && !this._persist().durable) return { removed: 0, durable: false }
      this._pruneHistoryLabels()
      return { removed: 0, durable: true }
    }
    for (const e of victims) this._entries.delete(e.principalId)
    const outcome = this._persist()
    if (!outcome.durable) {
      for (const e of victims) this._entries.set(e.principalId, e)
      return { removed: 0, durable: false }
    }
    for (const e of victims) {
      removePrincipalTokenFile(dirname(this.path), e)
      this._revokedInMemory.delete(e.principalId)
    }
    this._historyCache = null
    this.emit('change')
    this._pruneHistoryLabels()
    return { removed: victims.length, durable: true }
  }

  _pruneHistoryLabels() {
    this._brakes?.killSwitch?.pruneHistoryLabels?.([...this._entries.values(), ...this._invalidRaw])
  }

  /** One daemon-owned upkeep timer; no CLI writes and no per-client timers. */
  startUpkeep() {
    if (this._upkeepTimer !== null) return
    cleanupPrincipalTokenTemps(dirname(this.path))
    this.prune()
    this._upkeepTimer = setInterval(() => this.prune(), 60_000)
    this._upkeepTimer.unref?.()
  }

  close() {
    if (this._upkeepTimer !== null) clearInterval(this._upkeepTimer)
    this._upkeepTimer = null
  }

  /**
   * @returns {'live'|'revoked'|'expired'|'disabled'|'audit_unavailable'|'invalid'} why a principal is or is not usable now.
   * `disabled`: the kill switch covers it. `audit_unavailable`: activity logging is not
   * available. Principal access requires a file-backed audit log (contract section 10.1),
   * so while there is none no principal authenticates or stays connected.
   */
  state(principalId) {
    if (!this._health.ok) return 'invalid'
    const e = this._entries.get(principalId)
    if (!e) return 'invalid'
    if (this._revokedAt(e) !== null) return 'revoked'
    if (this._labelOverlaps(e).length > 0) return 'invalid'
    if (!(this._now() < e.expiresAt)) return 'expired'
    const brakes = this._brakes
    if (brakes) {
      let disabled = true
      let audit = false
      try { disabled = brakes.killSwitch.isDisabled(e.label) !== false } catch { /* fail closed */ }
      try { audit = brakes.auditAvailable() === true } catch { /* fail closed */ }
      if (disabled) return 'disabled'
      if (!audit) return 'audit_unavailable'
    }
    return 'live'
  }

  /** In-memory liveness: the per-frame re-check. */
  isLive(principalId) { return this.state(principalId) === 'live' }

  _summary(e) {
    return {
      principalId: e.principalId, label: e.label, tier: e.tier, scope: e.scope,
      constraints: JSON.parse(JSON.stringify(e.constraints)), expiresAt: e.expiresAt,
    }
  }

  /**
   * Resolve a presented token to a live principal, or null.
   *
   * The presented token's hash is compared with EVERY stored hash through
   * `safeTokenCompare`, with no early exit, so timing does not reveal which entry (or
   * whether any) matched. The token is never logged.
   * @param {unknown} token
   * @param {{ reload?: boolean }} [opts]
   * @returns {PrincipalSummary|null}
   */
  validate(token, { reload = true } = {}) {
    const credential = this.inspectCredential(token, { reload })
    return credential?.state === 'live' ? credential.principal : null
  }

  /** Credential metadata for authentication audit; never returns a token or its hash. */
  inspectCredential(token, { reload = true } = {}) {
    if (reload) this.refresh()
    const presented = typeof token === 'string' && token.length > 0 && token.length <= MAX_PRESENTED_TOKEN_LENGTH
      ? hashPrincipalToken(token)
      : hashPrincipalToken('')
    let matched = null
    for (const e of this._entries.values()) {
      if (this._compare(presented, e.tokenHash) && matched === null) matched = e
    }
    if (matched === null || typeof token !== 'string' || token.length === 0 || token.length > MAX_PRESENTED_TOKEN_LENGTH) return null
    return { principal: this._summary(matched), state: this.state(matched.principalId) }
  }

  /**
   * Every grant, with its state and never its hash. Reads the store first.
   * @returns {{ health: object, principals: object[] }}
   */
  list() {
    this.refresh()
    const principals = [...this._entries.values()].map((e) => ({
      principalId: e.principalId, label: e.label, tier: e.tier, scope: e.scope, constraints: e.constraints,
      createdAt: e.createdAt, expiresAt: e.expiresAt, revokedAt: this._revokedAt(e),
      state: this.state(e.principalId),
    }))
    return { health: this.health(), principals }
  }

  /**
   * Is any principal on record (live or not)? The journal records only while this is true,
   * so a daemon with no principals writes no journal at all. No reload.
   */
  hasEntries() { return this._entries.size > 0 }

  /** The principals that are currently live (no reload). */
  liveSummaries() {
    return [...this._entries.keys()].filter((id) => this.isLive(id)).map((id) => this._summary(this._entries.get(id)))
  }

  /** The live grant identities used to bound journal retention (no reload). */
  historyReaders() {
    const liveIds = new Set([...this._entries.keys()].filter((id) => this.isLive(id)))
    if (liveIds.size === 0) return []
    const killSwitch = this._brakes?.killSwitch
    const revision = killSwitch?.revision ?? killSwitch?.generation
    if (!this._historyCache || this._historyCache.killSwitch !== killSwitch || this._historyCache.revision !== revision) {
      const readers = [...this._entries.values()].map((entry) => {
        const window = killSwitch?.historyWindow?.(entry.label)
        const identity = [entry, window?.generation ?? killSwitch?.generation ?? null]
        if (window?.labelGeneration) identity.push(window.labelGeneration)
        const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
        return { principalId: entry.principalId, key, since: Math.max(entry.createdAt, window?.since ?? killSwitch?.historySince ?? 0) }
      })
      this._historyCache = { killSwitch, revision, readers }
    }
    // Liveness is always checked, even without a change event: expiry and audit gates
    // can change just through time. Only the immutable identity hashes are cached.
    return this._historyCache.readers.filter((r) => liveIds.has(r.principalId)).map(({ principalId, key, since }) => ({
      principal: this._summary(this._entries.get(principalId)), key, since,
    }))
  }

  /** Validate before token publication, then repeat at the store commit point. */
  validateGrant(raw) {
    const fail = (code, message) => ({ ok: false, code, message })
    // Independent of the CLI and handler gates. Other tiers remain unmintable.
    if (raw?.scope !== 'observe' || raw?.tier !== 'observe') return fail('BAD_SCOPE', 'Only Watch (observe) sign-ins can be created.')
    const parsed = parsePrincipalEntry(raw)
    if ('reason' in parsed || parsed.entry.revokedAt !== null) return fail('BAD_ENTRY', 'The sign-in entry is invalid.')
    const entry = parsed.entry
    this.refresh()
    if (!this._health.ok || this._invalidRaw.length > 0) return fail('STORE_INVALID', 'The agent sign-in store is damaged. Restore it before creating a sign-in.')
    // Reserve the longest revocation timestamp for every record using the disk format.
    const reserved = [...this._entries.values(), entry].map(e => ({ ...e, revokedAt: Number.MAX_SAFE_INTEGER }))
    if (this._entries.size >= MAX_PRINCIPALS || Buffer.byteLength(serializeStore(reserved), 'utf8') > MAX_PRINCIPAL_STORE_BYTES) {
      return fail('STORE_FULL', STORE_FULL_MESSAGE)
    }
    if (this._entries.has(entry.principalId)) return fail('ID_IN_USE', 'That sign-in identity already exists.')
    if ([...this._entries.values()].some((e) => e.label === entry.label && this._revokedAt(e) === null &&
      (this._reservesLabel(e) || (entry.createdAt < e.expiresAt && e.createdAt < entry.expiresAt)))) {
      return fail('LABEL_IN_USE', 'A live or overlapping sign-in already has this label.')
    }
    if (entry.expiresAt <= this.now()) return fail('BAD_ENTRY', 'The sign-in lifetime is invalid.')
    if (this._brakes?.killSwitch.isDisabled(entry.label)) return fail('AGENTS_DISABLED', 'Agents are turned off for this label or for the whole server.')
    if (this._brakes && this._brakes.auditAvailable() !== true) return fail('AUDIT_UNAVAILABLE', 'Agent activity cannot be recorded.')
    return { ok: true, entry }
  }

  /** Commit a Watch hash-only entry, or roll back when durability is unconfirmed. */
  grant(raw) {
    const validated = this.validateGrant(raw)
    if (!validated.ok) return validated
    const { entry } = validated
    this._entries.set(entry.principalId, entry)
    this._historyCache = null
    const outcome = this._persist()
    if (!outcome.durable) {
      // A rename may have happened even when its durability is unconfirmed. Retain a
      // memory tombstone as well as removing the disk entry as far as possible.
      this._revokedInMemory.set(entry.principalId, { at: this.nextStamp(), expiresAt: entry.expiresAt, creationFailed: true })
      this._entries.delete(entry.principalId)
      this._dirtyRevocations = true
      this._persist()
      return { ok: false, code: 'STORE_WRITE_FAILED', message: 'The sign-in could not be confirmed on disk.' }
    }
    this.observeTime(entry.createdAt)
    this.emit('change')
    return { ok: true, principal: this._summary(entry) }
  }

  /** Does a file's token belong to an unrevoked, unexpired record, including a disabled one? */
  reservesToken(token) {
    const hash = hashPrincipalToken(token)
    return [...this._entries.values()].some((e) => this._compare(hash, e.tokenHash) && this._reservesLabel(e))
  }

  /**
   * Revoke one grant by `principalId` or by the label of a live grant.
   * Memory first, then the durable write, then the verdict.
   * @param {{ principalId?: string, label?: string }} selector
   * @returns {{ found: false } | { found: true, principalId: string, label: string, alreadyRevoked: boolean, durable: boolean, persistError: string|null }}
   */
  revoke(selector) {
    this._revoking = true
    try { this.refresh() } finally { this._revoking = false }
    let target = null
    if (typeof selector?.principalId === 'string') target = this._entries.get(selector.principalId) ?? null
    else if (typeof selector?.label === 'string') {
      for (const e of this._entries.values()) {
        if (e.label === selector.label && this._reservesLabel(e)) { target = e; break }
      }
      target ??= [...this._entries.values()].find((e) => e.label === selector.label && this._revokedAt(e) === null) ?? null
    }
    if (target === null) return { found: false }
    const alreadyRevoked = this._revokedAt(target) !== null
    if (!alreadyRevoked) this._revokedInMemory.set(target.principalId, { at: this.nextStamp(), expiresAt: target.expiresAt })
    this._historyCache = null
    this._dirtyRevocations = true
    // Persist even when already revoked in memory: an earlier persist may have failed.
    const outcome = this._persist()
    const tokenFileRemoval = removePrincipalTokenFile(dirname(this.path), target)
    const tokenFileRemoved = tokenFileRemoval !== 'failed'
    this.emit('change')
    return { found: true, principalId: target.principalId, label: target.label, alreadyRevoked, durable: outcome.durable, persistError: outcome.error, tokenFileRemoved, tokenFileRemoval }
  }

  _persist() {
    const principals = [
      ...[...this._entries.values()].map((e) => ({ ...e, revokedAt: this._revokedAt(e) })),
      ...this._invalidRaw,
    ]
    const text = serializeStore(principals)
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const r = this._writeDurable(this.path, text)
      if (r.durable) this._dirtyRevocations = false
      if (!r.durable) log.error(`Principal store written but not confirmed durable (${r.unconfirmed})`)
      return { durable: r.durable, error: r.durable ? null : (r.unconfirmed ?? 'unconfirmed') }
    } catch (err) {
      log.error(`Principal store write failed: ${err?.code || err?.message || 'error'}`)
      return { durable: false, error: err?.code || 'WRITE_FAILED' }
    }
  }

  /**
   * TEST ONLY. Insert an already-built entry and persist it. Refuses unless the store
   * was constructed with `allowTestInsert: true`, which no production path does.
   * @param {object} entry  the result of `buildPrincipalEntry(...).entry`
   */
  _testOnlyInsertEntry(entry) {
    if (!this._allowTestInsert) throw new Error('principal insert is test-only')
    const parsed = parsePrincipalEntry(entry)
    if ('reason' in parsed) throw new Error(`invalid principal entry: ${parsed.reason}`)
    this.refresh()
    if (this._entries.has(parsed.entry.principalId)) throw new Error('duplicate principalId')
    if (this._reservesLabel(parsed.entry)) {
      for (const e of this._entries.values()) {
        if (e.label === parsed.entry.label && this._reservesLabel(e)) throw new Error('duplicate live label')
      }
    }
    const stamp = this.nextStamp()
    parsed.entry.createdAt = Math.max(stamp, parsed.entry.createdAt)
    if (parsed.entry.createdAt >= parsed.entry.expiresAt) throw new Error('principal entry has no remaining lifetime')
    this._entries.set(parsed.entry.principalId, parsed.entry)
    this._health = { ok: true, status: 'ok', code: null, reason: null }
    this._historyCache = null
    const outcome = this._persist()
    this.emit('change')
    if (outcome.error) throw new Error(`principal store write failed (${outcome.error})`)
    return parsed.entry
  }
}

/** @param {ConstructorParameters<typeof PrincipalStore>[0]} [opts] */
export function createPrincipalStore(opts) {
  const store = new PrincipalStore(opts)
  store.refresh()
  return store
}
