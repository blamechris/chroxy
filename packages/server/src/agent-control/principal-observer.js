/**
 * agent-control principal mode: the read side of an agent principal (#9121, S6 of
 * #9112; docs/security/agent-principals.md sections 4.1 and 7).
 *
 * A thin layer over an `AgentControlClient` constructed with `principal: true` (which
 * owns the handshake, encryption, identity pin, deep redaction of every inbound frame
 * and the outbound type allowlist). Every read goes to a daemon-side `principal_*`
 * request; the daemon is the authority for scope (`principalMaySee`), redaction,
 * bounds, cursors and gaps. Nothing here widens or re-derives any of it:
 *
 *   roster       principal_sessions_snapshot      (S5)
 *   events       principal_events_read            (S3, paged, limit <= 200)
 *   permissions  principal_pending_permissions    (S4, read only, no decision authority)
 *   wait         principal_subscribe as a DOORBELL, then principal_events_read from
 *                the caller's cursor as the source of truth for what is returned
 *
 * The cursor handed to the MCP caller is an opaque, versioned encoding of the
 * daemon's own `{ sessionId, journalId, seq }`; it carries no authority (the daemon
 * re-checks scope on every read) and a stale or forged one is answered by the
 * daemon with a gap, never honoured blindly.
 *
 * Memory is bounded: live events are never buffered here. A wait holds one doorbell
 * listener and one subscription, both released on every exit path, and only one wait
 * runs at a time per connection (a second is refused `WAIT_IN_PROGRESS`).
 */
import { randomUUID } from 'node:crypto'
import { redactPublicText } from './client.js'

/** Upper bound for `chroxy_wait_events`' `timeoutMs` (the issue's 60 s). */
export const MAX_WAIT_EVENTS_MS = 60_000
/** The daemon's per-read page cap (contract section 7.2). */
export const MAX_PAGE_LIMIT = 200
export const DEFAULT_PAGE_LIMIT = 50
/** The daemon's `principal_subscribe` / snapshot `sessionIds` cap. */
export const MAX_SESSION_IDS = 32
export const MAX_CURSOR_CHARS = 1024
/**
 * A wait's whole call is bounded by `timeoutMs + WAIT_READ_GRACE_MS`: the grace covers
 * the reads that build the reply after a ring (or at the deadline). No single request
 * inside a wait gets more than what is left of that ceiling, nor more than
 * REQUEST_CEILING_MS.
 */
export const WAIT_READ_GRACE_MS = 5_000
export const REQUEST_CEILING_MS = 15_000
/** Non-terminal gaps kept per wait; terminal ones are kept one per watched session. */
export const MAX_CAPTURED_GAPS = 32

const CURSOR_PREFIX = 'pjc1_'
const REFUSAL_TYPES = ['session_error']

/** A caller-side argument problem the MCP layer reports as INVALID_ARGUMENTS. */
export class ObserverArgumentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ObserverArgumentError'
    this.code = 'INVALID_ARGUMENTS'
  }
}

/**
 * Encode the daemon's journal cursor as an opaque string.
 * @param {{ sessionId: string, journalId: string, seq: number }} cursor
 * @returns {string}
 */
export function encodeCursor(cursor) {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify([cursor.sessionId, cursor.journalId, cursor.seq]), 'utf8').toString('base64url')
}

/**
 * Decode an opaque cursor back to the daemon's shape, validated against the wire
 * schema's bounds (`PrincipalJournalCursorSchema`). Returns null for anything else.
 * @param {unknown} value
 * @returns {{ sessionId: string, journalId: string, seq: number } | null}
 */
export function decodeCursor(value) {
  if (typeof value !== 'string' || value.length > MAX_CURSOR_CHARS || !value.startsWith(CURSOR_PREFIX)) return null
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(value.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null
  const [sessionId, journalId, seq] = parsed
  if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128) return null
  if (typeof journalId !== 'string' || journalId.length < 1 || journalId.length > 64) return null
  if (!Number.isSafeInteger(seq) || seq < 0) return null
  return { sessionId, journalId, seq }
}

function boundLimit(limit) {
  if (limit === undefined) return DEFAULT_PAGE_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ObserverArgumentError(`limit must be an integer from 1 to ${MAX_PAGE_LIMIT}`)
  }
  return limit
}

function pickGap(gap) {
  if (!gap || typeof gap !== 'object') return null
  const out = { reason: typeof gap.reason === 'string' ? gap.reason.slice(0, 32) : 'unknown' }
  if (Number.isSafeInteger(gap.fromSeq)) out.fromSeq = gap.fromSeq
  if (Number.isSafeInteger(gap.toSeq)) out.toSeq = gap.toSeq
  if (gap.ended === true) out.ended = true
  return out
}

export class PrincipalObserver {
  /**
   * @param {import('./client.js').AgentControlClient} client - must be `principal: true`
   * @param {{ now?: () => number }} [opts] - clock seam for deterministic tests
   */
  constructor(client, { now = Date.now } = {}) {
    if (!client || client.principal !== true) {
      throw new Error('PrincipalObserver requires an AgentControlClient constructed with principal: true')
    }
    this._client = client
    this._now = now
    this._waiting = false
    this._fairOffset = 0
  }

  /** The client's bounded daemon metadata (shared `chroxy_daemon_info` tool). */
  get daemonInfo() {
    return this._client.daemonInfo
  }

  get adapterInfo() {
    return this._client.adapterInfo
  }

  /**
   * @param {string} type
   * @param {object} fields
   * @param {string} replyType
   * @param {{ timeoutMs?: number, requestId?: string }} [extra] - a wait passes the
   *   remaining share of its own ceiling, so no single request can outlive it
   */
  _request(type, fields, replyType, extra = {}) {
    return this._client.request(type, fields, { replyType, refusalTypes: REFUSAL_TYPES, ...extra })
  }

  /** Granted sessions with observed and declared status, blockers and model (S5). */
  async sessionsSnapshot(sessionIds, extra) {
    const reply = await this._request('principal_sessions_snapshot', sessionIds ? { sessionIds } : {}, 'principal_sessions_snapshot_result', extra)
    return { generatedAt: reply.generatedAt ?? null, sessions: Array.isArray(reply.sessions) ? reply.sessions : [], truncated: reply.truncated === true }
  }

  /** Pending permission requests of the granted sessions (S4). Grants no decision authority. */
  async pendingPermissions(sessionIds) {
    const reply = await this._request('principal_pending_permissions', sessionIds ? { sessionIds } : {}, 'principal_pending_permissions_result')
    return { generatedAt: reply.generatedAt ?? null, permissions: Array.isArray(reply.permissions) ? reply.permissions : [], truncated: reply.truncated === true }
  }

  /**
   * One page of a session's journal after `cursor` (S3).
   * @param {string} sessionId
   * @param {{ cursor?: string, limit?: number }} [opts]
   */
  async readEvents(sessionId, opts = {}) {
    const limit = boundLimit(opts.limit)
    let daemonCursor
    if (opts.cursor !== undefined) {
      daemonCursor = decodeCursor(opts.cursor)
      if (!daemonCursor) throw new ObserverArgumentError('cursor is not a cursor this tool issued')
      if (daemonCursor.sessionId !== sessionId) throw new ObserverArgumentError('cursor belongs to a different session')
    }
    return this._readPage(sessionId, daemonCursor, limit)
  }

  async _readPage(sessionId, daemonCursor, limit, extra) {
    const page = await this._request('principal_events_read', { sessionId, limit, ...(daemonCursor ? { cursor: daemonCursor } : {}) }, 'principal_events_page', extra)
    const events = (Array.isArray(page.events) ? page.events : []).map((e) => ({
      sessionId,
      journalId: page.journalId,
      seq: e.seq,
      ts: e.ts,
      eventType: e.eventType,
      data: e.data,
      ...(e.truncated === true ? { truncated: true } : {}),
    }))
    const offered = page.cursor && typeof page.cursor === 'object'
      ? { sessionId, journalId: page.cursor.journalId, seq: page.cursor.seq }
      : null
    // Only a cursor inside the wire schema's bounds is kept and handed back; anything
    // else falls back to the cursor this read started from, so a malformed daemon
    // value is never re-sent (and never silently rewinds to the start of the window).
    const nextCursor = (offered && decodeCursor(encodeCursor(offered))) || daemonCursor || null
    const gap = pickGap(page.gap)
    return {
      sessionId,
      journalId: page.journalId ?? null,
      events,
      headSeq: Number.isSafeInteger(page.headSeq) ? page.headSeq : null,
      cursor: nextCursor ? encodeCursor(nextCursor) : null,
      more: page.more === true,
      ...(gap ? { gap } : {}),
      _daemonCursor: nextCursor,
    }
  }

  /**
   * Block until any of `sessionIds` has journal events past its cursor, a gap, or
   * the timeout. Returns `{ events, cursors, gaps, more, timedOut, sessionIds }`, where
   * `cursors` is an array in the same shape the `cursors` argument takes.
   * `timedOut: true` with no events means nothing new arrived, never "the work is
   * done". Permission requests are journaled, so a pending prompt wakes a waiter.
   * The whole call is bounded by `timeoutMs + WAIT_READ_GRACE_MS`.
   *
   * @param {{ sessionIds?: string[], cursors?: string[], timeoutMs?: number, limit?: number }} [opts]
   */
  async waitEvents(opts = {}, { signal, startedAt } = {}) {
    const timeoutMs = opts.timeoutMs ?? 30_000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_EVENTS_MS) {
      throw new ObserverArgumentError(`timeoutMs must be an integer from 0 to ${MAX_WAIT_EVENTS_MS}`)
    }
    const limit = boundLimit(opts.limit)
    if (this._waiting) {
      throw Object.assign(new Error('another chroxy_wait_events call is already waiting on this connection; wait for it to return'), { code: 'WAIT_IN_PROGRESS' })
    }
    this._waiting = true
    // The MCP budget can expire while cleanup itself is awaiting its fence.
    // Close synchronously on abort so the outer budget cannot leave a live
    // subscription behind while this coroutine finishes unwinding.
    const onAbort = () => { void this._client.close() }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    try {
      return await this._wait(opts, timeoutMs, limit, signal, startedAt)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this._waiting = false
    }
  }

  async _wait(opts, timeoutMs, limit, signal, startedAt) {
    const now = this._now
    const deadline = (startedAt ?? now()) + timeoutMs
    // One aggregate ceiling for the whole call: the wait itself, plus a bounded grace
    // for the reads that build the reply. Every request in this call gets only what is
    // left of it, so a slow daemon cannot stretch a 60 s wait into minutes.
    const ceiling = deadline + WAIT_READ_GRACE_MS
    const budget = () => {
      const left = ceiling - now()
      if (left <= 0) throw Object.assign(new Error(`chroxy_wait_events ran past its ${timeoutMs + WAIT_READ_GRACE_MS} ms ceiling`), { code: 'TIMEOUT' })
      return { timeoutMs: Math.min(left, REQUEST_CEILING_MS), signal }
    }

    if (opts.sessionIds && new Set(opts.sessionIds).size !== opts.sessionIds.length) throw new ObserverArgumentError('sessionIds must not repeat')
    const given = new Map()
    for (const raw of opts.cursors ?? []) {
      const c = decodeCursor(raw)
      if (!c) throw new ObserverArgumentError('a cursor is not a cursor this tool issued')
      if (opts.sessionIds && !opts.sessionIds.includes(c.sessionId)) throw new ObserverArgumentError('a cursor names a session that is not in sessionIds')
      if (given.has(c.sessionId)) throw new ObserverArgumentError('at most one cursor per session')
      given.set(c.sessionId, c)
    }
    // The unfiltered roster reveals only visible sessions. Compare only ids the
    // caller supplied; unavailable never distinguishes missing from ungranted.
    const roster = await this.sessionsSnapshot(undefined, budget())
    const visible = new Set(roster.sessions.map(s => s.sessionId).filter(id => typeof id === 'string'))
    const requested = opts.sessionIds || [...given.keys()]
    // The roster itself is capped at 100. Probe caller-supplied ids beyond that
    // window individually, without allowing one unavailable id to refuse the rest.
    if (roster.truncated) for (const sid of requested) {
      if (visible.has(sid)) continue
      try {
        const checked = await this.sessionsSnapshot([sid], budget())
        if (checked.sessions.some(s => s.sessionId === sid)) visible.add(sid)
      } catch (err) { if (err.code !== 'scope_denied') throw err }
    }
    const unavailable = requested.filter(id => !visible.has(id))
    const candidates = opts.sessionIds
      ? opts.sessionIds.filter(id => visible.has(id))
      : [...new Set([...given.keys()].filter(id => visible.has(id)).concat([...visible]))]
    const sessionIds = candidates.slice(0, MAX_SESSION_IDS)
    const extras = {
      // These ids are the caller's own text, which may be its token by mistake.
      ...(unavailable.length ? { unavailable: unavailable.map(id => redactPublicText(id, this._client._token)) } : {}),
      ...(!opts.sessionIds && (roster.truncated || candidates.length > MAX_SESSION_IDS) ? { sessionsTruncated: true } : {}),
    }
    const cursors = new Map(sessionIds.map(id => [id, given.get(id)]))
    if (sessionIds.length === 0) {
      return { sessionIds, events: [], cursors: [], gaps: [], more: false, timedOut: false, ...extras }
    }

    // Gaps the daemon reports for THIS call's subscription (frames, and the subscribe
    // reply), recorded for the subscription's whole life by a persistent listener, not
    // by the one-shot bell: a bell that already fired for an event cannot see a
    // terminal gap that lands in the same burst, or while the subscribe ack or a read
    // is pending, and that gap must not be lost. Bounded: at most one terminal
    // (`ended: true`) gap per watched session (<= MAX_SESSION_IDS) plus at most
    // MAX_CAPTURED_GAPS others; `gapsTruncated` says when others were dropped.
    //
    // A session whose subscription the daemon ENDED (removed, scope, overflow,
    // backpressure) is not read again in this call: re-reading a removed or no
    // longer granted session is refused, and the terminal gap already says why.
    const endedGaps = new Map()
    const otherGaps = []
    let gapsTruncated = false
    const capture = (sessionId, rawGap) => {
      const gap = pickGap(rawGap)
      if (!gap) return
      if (gap.ended) {
        if (!endedGaps.has(sessionId)) endedGaps.set(sessionId, { sessionId, ...gap })
      } else if (otherGaps.length < MAX_CAPTURED_GAPS) {
        otherGaps.push({ sessionId, ...gap })
      } else {
        gapsTruncated = true
      }
    }
    const hasCaptured = () => endedGaps.size > 0 || otherGaps.length > 0

    // Sessions whose events the last read left out because the limit ran out.
    const withheld = new Set()
    const readAll = async (targets = sessionIds) => {
      withheld.clear()
      const events = []
      const pageGaps = []
      let more = false
      const active = targets.filter(sid => !endedGaps.has(sid))
      const offset = this._fairOffset++ % (active.length || 1)
      for (const [index, sid] of active.entries()) {
        if (endedGaps.has(sid)) continue
        // Reserve a share for EVERY session, including permission requests behind
        // a busy first session. Even limit < session count reads each once; pages
        // that do not fit are left at the old cursor and explicitly report more.
        const share = Math.floor(limit / active.length) + ((index - offset + active.length) % active.length < limit % active.length ? 1 : 0)
        let page
        try {
          page = await this._readPage(sid, cursors.get(sid), Math.max(1, share), budget())
        } catch (err) {
          // The daemon ended this session's subscription while the read was in
          // flight (removed, or no longer granted), so the read was refused for that
          // same reason. The captured terminal gap reports it; any other failure,
          // including a refusal for a session that did NOT end, is thrown.
          if (endedGaps.has(sid) && err?.code === 'scope_denied') continue
          throw err
        }
        if (share > 0 || page.events.length === 0) {
          if (page._daemonCursor) cursors.set(sid, page._daemonCursor)
          events.push(...page.events)
        } else {
          withheld.add(sid)
          more = true
        }
        if (page.more) more = true
        if (page.gap) pageGaps.push({ sessionId: sid, ...page.gap })
      }
      // An ARRAY of opaque cursors, in sessionIds order: exactly the shape the
      // `cursors` argument takes, so a caller passes it straight back.
      const out = sessionIds.map((sid) => cursors.get(sid)).filter(Boolean).map(encodeCursor)
      // Collected AFTER the reads: everything the capture listener recorded up to the
      // last await is included, and no frame can be delivered between here and the
      // caller's synchronous return (frames arrive as later event-loop tasks).
      // The same condition can arrive twice (a subscribe-time or frame gap, then the
      // page read reporting it again); report each distinct gap once.
      const seen = new Set()
      const gaps = [...pageGaps, ...otherGaps, ...endedGaps.values()].filter((g) => {
        const key = `${g.sessionId}\u0000${g.reason}\u0000${g.fromSeq ?? ''}\u0000${g.toSeq ?? ''}\u0000${g.ended === true}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      return { sessionIds, events, cursors: out, gaps, more, ...(gapsTruncated ? { gapsTruncated } : {}), ...extras }
    }
    const isNews = (r) => r.events.length > 0 || r.gaps.length > 0

    // Bootstrap missing cursors, or perform an explicit zero-time read. Subsequent
    // waits use the subscribe ack's heads instead of N speculative empty reads.
    let result
    if (timeoutMs === 0 || [...cursors.values()].some(c => !c)) {
      result = await readAll()
      if (isNews(result) || now() >= deadline) return { ...result, timedOut: !isNews(result) }
    } else {
      result = { sessionIds, events: [], cursors: [...cursors.values()].map(encodeCursor), gaps: [], more: false, ...extras }
    }

    const idSet = new Set(sessionIds)
    const subscribeId = randomUUID()
    // Correlated: the daemon stamps every principal_event and principal_gap of a
    // subscription with that subscribe's requestId, so a late frame from an earlier
    // subscription on this connection can never ring this call's bell or be captured.
    const ours = (msg) => msg?.requestId === subscribeId && idSet.has(msg?.sessionId)
    const rings = (msg) => (msg?.type === 'principal_event' || msg?.type === 'principal_gap') && ours(msg)
    const dirty = new Set()
    const onFrame = (msg) => {
      if (!rings(msg)) return
      dirty.add(msg.sessionId)
      if (msg.type === 'principal_gap') capture(msg.sessionId, msg)
    }
    const readDirty = async () => {
      for (;;) {
        const targets = sessionIds.filter(sid => dirty.has(sid))
        for (const sid of targets) dirty.delete(sid)
        const read = await readAll(targets)
        for (const sid of withheld) dirty.add(sid)
        // The sessions that got the whole limit may all have been empty.
        if (isNews(read) || withheld.size === 0 || now() >= deadline) return read
      }
    }
    const arm = () => {
      const b = this._client.waitForMessage(rings, Math.max(0, deadline - now()), { signal })
      // A teardown rejects the bell at once, possibly while this call is still
      // awaiting the subscribe or a read. Mark the rejection handled here; the
      // `await bell.promise` below still sees it, and the read's own rejection
      // carries the same teardown error out.
      b.promise.catch(() => {})
      return b
    }
    let bell = null
    let attempted = false
    try {
      // Capture listener and bell both attach BEFORE subscribing, so a replayed or
      // live frame that lands while the subscribe is in flight is neither missed nor
      // dropped. Both are removed in `finally` on every exit path.
      this._client.on('message', onFrame)
      bell = arm()
      const daemonCursors = [...cursors.values()].filter(Boolean)
      // Set before the send: a subscribe whose ack is lost (timeout) or refused may
      // still have been registered, so the unsubscribe below runs for it too.
      // Unsubscribing something that was never subscribed is a no-op.
      attempted = true
      const reply = await this._request('principal_subscribe', { sessionIds, ...(daemonCursors.length ? { cursors: daemonCursors } : {}) }, 'principal_subscribed', {
        requestId: subscribeId, ...budget(),
      })
      // A subscribe-time gap (an evicted or unknown cursor) is news by itself, as is
      // any gap frame captured while the ack was in flight.
      for (const s of Array.isArray(reply.sessions) ? reply.sessions : []) {
        if (!s || !idSet.has(s.sessionId)) continue
        if (s.gap) capture(s.sessionId, s.gap)
        const cursor = cursors.get(s.sessionId)
        if (s.gap || !cursor || s.journalId !== cursor.journalId || s.headSeq !== cursor.seq) dirty.add(s.sessionId)
      }
      if (dirty.size || hasCaptured()) {
        result = await readDirty()
        if (isNews(result)) return { ...result, timedOut: false }
      }
      for (;;) {
        const msg = await bell.promise
        if (msg === null) {
          // Defensive: a gap captured but not yet reported is still news.
          if (hasCaptured()) {
            result = await readDirty()
            return { ...result, timedOut: false }
          }
          return { ...result, timedOut: true }
        }
        // Re-arm BEFORE re-reading: an event that arrives during the read rings the
        // new bell, and the read itself covers everything before it. Gap frames are
        // recorded by `onFrame`, not here, so they cannot be lost between bells.
        bell = arm()
        result = await readDirty()
        if (isNews(result)) return { ...result, timedOut: false }
        if (now() >= deadline) return { ...result, timedOut: true }
      }
    } finally {
      this._client.removeListener('message', onFrame)
      bell?.cancel()
      if (attempted && this._client.state === 'ready') {
        // principal_unsubscribe has no reply frame. If the connection is going away
        // the daemon drops the subscription with the socket.
        await this._client.unsubscribePrincipal(sessionIds, Math.max(0, ceiling - now()))
      }
    }
  }
}

/** Strip the internal field before a page goes out as a tool result. */
export function publicPage(page) {
  const { _daemonCursor: _omit, ...rest } = page
  return rest
}
