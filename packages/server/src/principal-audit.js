/**
 * The agent-principal audit trail (docs/security/agent-principals.md section 10.1).
 *
 * Every line is `[AUDIT] [agent-audit] <kind> {json}` written through
 * `auditOrRefuse` (logger.js), the one audit writer that reports whether the line
 * really reached the audit log. Two classes of line:
 *
 *   - `attempt`: written BEFORE a principal effect. If it cannot be written the effect
 *     does not happen (`withPrincipalEffect`, principal-effect.js). FAIL CLOSED.
 *   - `outcome`: the first accepted sign-in before authentication, counted reconnects,
 *     per-principal/session read counters, and one per transition (`delivered | queued | expired | dropped:<reason> |
 *     rejected:<reason> | killed | revoked | enabled`). Written after the fact, so it is
 *     best effort except for sign-in admission: it cannot un-do a transition.
 *     It reports whether it landed.
 *
 * What a line carries: `ts, principalId, label, action, sessionId, requestId, leaseId,
 * gen, result, reason`, and for any input text ONLY `sha256` and `length`. The text
 * itself is never logged: fields are an allowlist, and `text` is turned into a digest
 * and dropped. The transcript is the content record (contract D7).
 *
 * Repeated identical rejections within a minute collapse into one counter line, written when the window ends (a bounded, unref'd timer),
 * on graceful shutdown, or on the next flush if a write failed.
 */
import { createHash } from 'node:crypto'
import { auditOrRefuse as defaultAuditOrRefuse, createLogger } from './logger.js'

export const AUDIT_COMPONENT = 'agent-audit'
const log = createLogger(AUDIT_COMPONENT)

/** The effect kinds the contract names (section 10.1): each gets an attempt line first. */
export const PRINCIPAL_EFFECT_KINDS = Object.freeze([
  'enqueue', 'send', 'interrupt', 'create', 'destroy', 'permission_answer', 'lease_change',
])

/** The outcome results the contract names. `dropped:` and `rejected:` carry a reason. */
export const PRINCIPAL_OUTCOME_RESULTS = Object.freeze(['accepted', 'delivered', 'queued', 'expired', 'killed', 'revoked', 'enabled'])

export const REJECT_COLLAPSE_WINDOW_MS = 60_000
const MAX_COLLAPSE_KEYS = 256
const MAX_FLUSH_FAILURES = 5
const MAX_READ_COUNTERS = 4096

/** @param {string} text @returns {{ sha256: string, length: number }} */
export function inputDigest(text) {
  const s = typeof text === 'string' ? text : ''
  return { sha256: createHash('sha256').update(s, 'utf8').digest('hex'), length: s.length }
}

function clip(value, max = 128) {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

/**
 * Build the audit fields from a descriptor. An ALLOWLIST: an unknown key (a `content`, a
 * `body`, a token) is never copied. `text` becomes `{ sha256, length }`.
 */
function buildFields(kind, ts, principal, descriptor, extra) {
  const d = descriptor ?? {}
  const fields = {
    ts,
    principalId: clip(principal?.principalId ?? d.principalId),
    label: clip(principal?.label ?? d.label, 64),
    action: clip(d.action, 64),
    requestType: clip(d.requestType, 64),
    sessionId: d.sessionId === null ? null : clip(d.sessionId),
    requestId: clip(d.requestId ?? d.clientMessageId),
    leaseId: clip(d.leaseId),
    gen: Number.isSafeInteger(d.gen) ? d.gen : undefined,
    ...extra,
  }
  if (typeof d.text === 'string') {
    const { sha256, length } = inputDigest(d.text)
    fields.sha256 = sha256
    fields.length = length
  }
  for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k]
  return { kind, fields }
}

/**
 * @param {object} [opts]
 * @param {(component: string, msg: string) => { ok: boolean }} [opts.auditOrRefuse]  the writer; injectable
 * @param {() => number} [opts.now]
 * @param {number} [opts.collapseMs]
 */
export function createPrincipalAuditor({ auditOrRefuse = defaultAuditOrRefuse, now = Date.now, collapseMs = REJECT_COLLAPSE_WINDOW_MS } = {}) {
  /** @type {Map<string, { firstAt: number, suppressed: number, principal: object, descriptor: object, reason: string }>} */
  const rejections = new Map()
  const reads = new Map()
  const signIns = new Map()
  let readTimer = null
  let overflow = 0
  let overflowTimer = null
  let closed = false

  function flushOverflow() {
    if (overflowTimer) clearTimeout(overflowTimer)
    overflowTimer = null
    if (overflow > 0) write('outcome', { ts: new Date(now()).toISOString(), action: 'refusal_overflow', count: overflow })
    overflow = 0
  }

  function armReads() {
    if (closed || readTimer || reads.size === 0) return
    readTimer = setTimeout(() => { readTimer = null; flushReads() }, REJECT_COLLAPSE_WINDOW_MS)
    readTimer.unref?.()
  }

  function flushReads() {
    let lost = 0
    for (const [key, entry] of reads) {
      const { kind, fields } = buildFields('outcome', new Date(now()).toISOString(), entry.principal,
        { action: 'read', sessionId: entry.sessionId }, { result: 'read', count: entry.count })
      if (write(kind, fields).ok) reads.delete(key)
      else if (++entry.failures >= MAX_FLUSH_FAILURES) {
        lost += entry.count
        reads.delete(key)
      }
    }
    if (lost > 0) log.warn(`Read audit counters dropped: ${lost}`)
    if (reads.size === 0 && readTimer) { clearTimeout(readTimer); readTimer = null }
    armReads()
    return { pending: reads.size }
  }

  function write(kind, fields) {
    let verdict
    try {
      verdict = auditOrRefuse(AUDIT_COMPONENT, `${kind} ${JSON.stringify(fields)}`)
    } catch {
      return { ok: false, reason: 'audit_unavailable' }
    }
    // Only the boolean `true` counts as written.
    return verdict?.ok === true ? { ok: true } : { ok: false, reason: 'audit_unavailable' }
  }

  function drop(key, entry) {
    if (entry.timer) clearTimeout(entry.timer)
    if (rejections.get(key) === entry) rejections.delete(key)
  }

  /**
   * Write the entry's collapsed count (if any) and retire it. A FAILED counter write keeps
   * the entry, unless `force` (eviction) or the retry budget is spent, so the count is not
   * lost to one bad write. Returns true when the entry was retired.
   */
  function flushCollapsed(key, entry, force = false) {
    if (entry.suppressed > 0) {
      const { kind, fields } = buildFields('outcome', new Date(now()).toISOString(), entry.principal, entry.descriptor, {
        result: `rejected:${entry.reason}`, reason: entry.reason, count: entry.suppressed, collapsed: true,
      })
      if (write(kind, fields).ok !== true && !force && ++entry.failures < MAX_FLUSH_FAILURES) {
        arm(key, entry)
        return false
      }
    }
    drop(key, entry)
    return true
  }

  /** A bounded, unref'd timer: silence after a burst still records the count. */
  function arm(key, entry) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => { entry.timer = null; if (rejections.get(key) === entry) flushCollapsed(key, entry) }, collapseMs)
    entry.timer.unref?.()
  }

  function flushSignIn(key, entry) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    if (entry.count > 0) {
      const { kind, fields } = buildFields('outcome', new Date(now()).toISOString(), entry.principal,
        { action: 'sign_in' }, { result: 'accepted', count: entry.count, collapsed: true })
      if (!write(kind, fields).ok) {
        if (!closed) armSignIn(key, entry)
        return false
      }
    }
    signIns.delete(key)
    return true
  }

  function armSignIn(key, entry) {
    entry.timer = setTimeout(() => flushSignIn(key, entry), collapseMs)
    entry.timer.unref?.()
  }

  function readBatch(client, sessionIds) {
    if (closed) return false
    const ids = [...new Set(sessionIds.length ? sessionIds : [null])]
    const keyFor = (id) => `${client.principal.principalId}\u0000${id}`
    // Reserve the complete batch before changing any count.
    if (reads.size + ids.filter((id) => !reads.has(keyFor(id))).length > MAX_READ_COUNTERS) return false
    for (const sessionId of ids) {
      const key = keyFor(sessionId)
      let entry = reads.get(key)
      if (!entry) {
        entry = { principal: { principalId: client.principal.principalId, label: client.principal.label }, sessionId, count: 0, failures: 0 }
        reads.set(key, entry)
      }
      entry.count = Math.min(Number.MAX_SAFE_INTEGER, entry.count + 1)
    }
    armReads()
    return true
  }

  return {
    /**
     * The pre-effect line. `{ ok: false }` means it was NOT written: do not act.
     * @param {{ principalId?: string, label?: string }} principal
     * @param {{ action: string, sessionId?: string, requestId?: string, leaseId?: string, gen?: number, text?: string }} descriptor
     */
    attempt(principal, descriptor) {
      const { kind, fields } = buildFields('attempt', new Date(now()).toISOString(), principal, descriptor, { result: 'attempt' })
      return write(kind, fields)
    },

    /**
     * An outcome line, best effort. `result` is one of PRINCIPAL_OUTCOME_RESULTS or
     * `dropped:<reason>` / `rejected:<reason>`; `reason` is free text (a short code).
     * @returns {{ ok: boolean }} whether it landed
     */
    outcome(principal, descriptor, result, reason) {
      const { kind, fields } = buildFields('outcome', new Date(now()).toISOString(), principal, descriptor, {
        result: clip(result, 96), reason: clip(reason, 96),
      })
      return write(kind, fields)
    },

    /**
     * A refusal line. Identical refusals (same principal, action, reason) inside the
     * collapse window are counted, not logged; the count is written as one line when the
     * window ends (a window-end timer, or `flushRejections` at shutdown). Best effort.
     */
    rejected(principal, descriptor, reason) {
      const r = clip(String(reason ?? 'rejected'), 64)
      const key = `${principal?.principalId ?? descriptor?.principalId ?? ''}\u0000${descriptor?.action ?? ''}\u0000${descriptor?.requestType ?? ''}\u0000${r}`
      const t = now()
      const existing = rejections.get(key)
      if (existing && t - existing.firstAt < collapseMs) {
        existing.suppressed++
        return { ok: true, collapsed: true }
      }
      if (existing) flushCollapsed(key, existing, true)
      if (rejections.size >= MAX_COLLAPSE_KEYS) {
        overflow = Math.min(Number.MAX_SAFE_INTEGER, overflow + 1)
        if (!overflowTimer) {
          overflowTimer = setTimeout(flushOverflow, collapseMs)
          overflowTimer.unref?.()
        }
        return { ok: true, collapsed: true }
      }
      const entry = { firstAt: t, suppressed: 0, failures: 0, timer: null, principal, descriptor, reason: r }
      rejections.set(key, entry)
      arm(key, entry)
      const { kind, fields } = buildFields('outcome', new Date(t).toISOString(), principal, descriptor, { result: `rejected:${r}`, reason: r })
      return write(kind, fields)
    },

    /**
     * Write every pending collapsed-count line now (graceful shutdown, tests). A failed write
     * keeps its entry for the next flush.
     * @returns {{ pending: number }} entries still holding an unwritten count
     */
    flushRejections() {
      flushOverflow()
      for (const [key, entry] of [...rejections]) flushCollapsed(key, entry)
      return { pending: [...rejections.values()].filter((e) => e.suppressed > 0).length }
    },

    /** The first sign-in is written before auth; reconnects reserve a bounded count. */
    signIn(principal) {
      if (closed) return { ok: false, reason: 'audit_unavailable' }
      const key = principal.principalId
      const existing = signIns.get(key)
      if (existing && now() - existing.firstAt < collapseMs) {
        existing.count = Math.min(Number.MAX_SAFE_INTEGER, existing.count + 1)
        return { ok: true, collapsed: true }
      }
      if (existing && !flushSignIn(key, existing)) return { ok: false, reason: 'audit_unavailable' }
      if (signIns.size >= MAX_COLLAPSE_KEYS) return { ok: false, reason: 'audit_unavailable' }
      const { kind, fields } = buildFields('outcome', new Date(now()).toISOString(), principal,
        { action: 'sign_in' }, { result: 'accepted' })
      const result = write(kind, fields)
      if (!result.ok) return result
      const entry = { principal: { principalId: principal.principalId, label: principal.label }, firstAt: now(), count: 0, timer: null }
      signIns.set(key, entry)
      armSignIn(key, entry)
      return result
    },

    /** Reserve all session counters or none, shared across a principal's connections. */
    readBatch,
    read(client, sessionId) { return readBatch(client, [sessionId]) },

    flushReads,

    /** A final flush at daemon shutdown; no retry timer survives this writer. */
    close() {
      closed = true
      for (const [key, entry] of signIns) flushSignIn(key, entry)
      signIns.clear()
      flushReads()
      if (readTimer) clearTimeout(readTimer)
      readTimer = null
      reads.clear()
      flushOverflow()
      for (const [key, entry] of [...rejections]) flushCollapsed(key, entry, true)
    },
  }
}

/** The process-wide auditor over the real audit log. */
export const principalAuditor = createPrincipalAuditor()
