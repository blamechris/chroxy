/**
 * Mailbox live-interrupt routes (agent-comm-system delivery layer).
 *
 * The `agent-comm-system` MCP fires a best-effort webhook on every send
 * (AGENT_COMM_EMIT_WEBHOOK -> POST { to, from, id, subject, unread_count }).
 * Point that at this daemon's `/api/mailbox` and chroxy will:
 *   1. notify (rides the existing PushManager pipeline), and
 *   2. wake the recipient NOW when it is a live, idle claude-tui session —
 *      by injecting a "process your mailbox" prompt into its PTY. When the
 *      recipient is mid-turn, not a TUI session, or unknown, chroxy notifies
 *      only and the portable idle Stop hook delivers at the next turn boundary.
 *
 * Routing needs an agent-id -> session map, populated via `/api/mailbox/register`.
 *
 * Both routes accept ONLY the daemon-level ingest secret (never the primary
 * token — see docs/security/bearer-token-authority.md §6), reusing the exact
 * auth used by POST /api/events, behind a pre-auth per-IP rate limit.
 */
import { createLogger } from './logger.js'
import { safeTokenCompare } from './token-compare.js'
import { resolveIngestSecret } from './event-ingest.js'
import { sendOversizeResponse } from './http-oversize.js'
import { settlePush } from './push.js'
import { RateLimiter, getRateLimitKey } from './rate-limiter.js'
import { wakeSession } from './session-wake.js'
import { createSeedWakeRetry } from './seed-wake-retry.js'

const log = createLogger('mailbox-route')

// Mailbox payloads are tiny ({ to, from, id, subject, unread_count }).
export const MAX_MAILBOX_BODY_BYTES = 8192
// Cap on log-visible / routing-key fields so a secret-holder can neither bloat
// the routing map nor inject control chars into logs + notifications.
const MAX_FIELD_LENGTH = 200
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// Pre-auth per-IP rate limit (mirrors event-ingest.js): bound online
// brute-force of the secret AND invalid-token warn-log spam, BEFORE the
// constant-time secret check.
const MAILBOX_WINDOW_MS = 60_000
const MAILBOX_IP_MAX = 240
const MAILBOX_IP_BURST = 30

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(payload)
}

/** 401, fail closed: no body detail about WHY auth failed. */
function sendUnauthorized(res) {
  res.writeHead(401)
  res.end()
}

/**
 * Normalize a log-visible / routing-key field: trim, reject empty, reject
 * control characters (log/notification injection), and cap the length (keeps
 * the routing map bounded). Returns the cleaned value, or null when invalid.
 */
function cleanField(raw) {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v.length > MAX_FIELD_LENGTH || CONTROL_CHARS.test(v)) return null
  return v
}

/**
 * Pre-auth per-IP rate limit, lazily created on the server object (mirrors
 * event-ingest.js). Returns true when the request may proceed; otherwise
 * responds 429 + Retry-After and returns false.
 */
function checkIpRateLimit(server, req, res, routeName) {
  if (!server._mailboxIpRateLimiter) {
    server._mailboxIpRateLimiter = new RateLimiter({
      windowMs: MAILBOX_WINDOW_MS,
      maxMessages: MAILBOX_IP_MAX,
      burst: MAILBOX_IP_BURST,
      name: 'mailbox-ip',
    })
  }
  const clientIp = getRateLimitKey(req.socket?.remoteAddress || '', req)
  const { allowed, retryAfterMs } = server._mailboxIpRateLimiter.check(clientIp)
  if (!allowed) {
    log.warn(`Rate limited ${routeName} from ${clientIp}`)
    sendJson(res, 429, { error: 'rate limited', retryAfterMs })
    return false
  }
  return true
}

/**
 * Bearer auth against the daemon ingest secret (constant-time; same token
 * class as POST /api/events). Returns true when authorized; otherwise responds
 * 401 and returns false.
 */
function checkIngestAuth(server, req, res) {
  const secret = resolveIngestSecret(server)
  const authHeader = req.headers['authorization'] || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  // safeTokenCompare on every request (even when the secret failed to load, via
  // the null check) — no early-exit timing oracle, no raw token logged.
  if (!secret || !safeTokenCompare(token, secret)) {
    log.warn('Rejected mailbox request: invalid or missing ingest auth')
    sendUnauthorized(res)
    return false
  }
  return true
}

/**
 * Capped utf8 body read + defensive JSON parse. Invokes `onParsed(obj)` with a
 * plain object, or responds (413/400) and does not call back. Mirrors the
 * event-ingest.js streaming pattern (counts BYTES, reassembles multi-byte).
 */
function readCappedJson(req, res, maxBytes, onParsed) {
  req.setEncoding('utf8')
  let body = ''
  let bytes = 0
  let oversized = false
  req.on('data', (chunk) => {
    if (oversized) return
    bytes += Buffer.byteLength(chunk, 'utf8')
    if (bytes > maxBytes) {
      oversized = true
      sendOversizeResponse(req, res, { error: 'body too large' })
      return
    }
    body += chunk
  })
  req.on('end', () => {
    if (oversized) return
    let parsed
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      sendJson(res, 400, { error: 'invalid JSON' })
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { error: 'invalid body' })
      return
    }
    onParsed(parsed)
  })
  req.on('error', () => {
    if (!oversized) sendJson(res, 400, { error: 'read error' })
  })
}

/**
 * POST /api/mailbox/register — map a mailbox id (AGENT_COMM_ID) to a live
 * sessionId so POST /api/mailbox can wake the right session.
 * Body: { agentCommId, sessionId }
 */
export function handleMailboxRegister(server, req, res) {
  if (!checkIpRateLimit(server, req, res, 'POST /api/mailbox/register')) return
  if (!checkIngestAuth(server, req, res)) return
  readCappedJson(req, res, MAX_MAILBOX_BODY_BYTES, (body) => {
    const agentCommId = cleanField(body.agentCommId)
    const sessionId = cleanField(body.sessionId)
    if (!agentCommId || !sessionId) {
      sendJson(res, 400, { error: 'agentCommId and sessionId are required' })
      return
    }
    const ok = server.sessionManager?.registerAgentCommId?.(sessionId, agentCommId) === true
    if (!ok) {
      sendJson(res, 404, { error: 'unknown session' })
      return
    }
    log.info(`Registered mailbox id "${agentCommId}" -> session ${sessionId}`)
    sendJson(res, 200, { ok: true })
  })
}

/**
 * POST /api/mailbox — "new mail" ping from agent-comm-system's emit hook.
 * Body: { to, from, id, subject?, unread_count }
 * Notifies and, when `to` is a live idle claude-tui session, injects a wakeup.
 */
export function handleMailboxPing(server, req, res) {
  if (!checkIpRateLimit(server, req, res, 'POST /api/mailbox')) return
  if (!checkIngestAuth(server, req, res)) return
  readCappedJson(req, res, MAX_MAILBOX_BODY_BYTES, (body) => {
    const to = cleanField(body.to)
    if (!to) {
      sendJson(res, 400, { error: 'to is required' })
      return
    }
    const from = cleanField(body.from) || 'unknown'
    // Non-negative integer only — a negative / fractional count would render
    // odd notification text and wakeup prompts.
    const unreadCount =
      typeof body.unread_count === 'number' &&
      Number.isInteger(body.unread_count) &&
      body.unread_count >= 0
        ? body.unread_count
        : null

    // Notify (fire-and-forget; settlePush logs a failed delivery/rejection
    // instead of leaving the async send's rejection unhandled).
    const notified = Boolean(server.pushManager)
    if (notified) {
      const countText = unreadCount != null ? `${unreadCount} unread` : 'new message'
      settlePush(
        server.pushManager.send('mailbox', 'New mail', `${to}: ${countText} from ${from}`, {
          to,
          from,
          id: cleanField(body.id),
          unread_count: unreadCount,
          external: true,
        }),
        'mailbox',
        log,
      )
    }

    const reason = nudge(server, to, unreadCount)
    // Record the delivery for the Control Room "Mailbox" tab (observability;
    // recordMailboxEvent never throws into the delivery path).
    server.sessionManager?.recordMailboxEvent?.({ to, from, unreadCount, outcome: reason })
    sendJson(res, 200, { ok: true, notified, injected: reason === 'injected', reason })
  })
}

/**
 * Inject a wakeup prompt into the recipient's live session when it is safe —
 * a claude-tui session at a quiet prompt.
 *
 * Routing (mailbox id → session) is this module's job; the "may I type into
 * it" gate is NOT, and lives in `session-wake.js` so the CI-completion watcher
 * (#7424) enforces the same rules rather than a copy of them. The rules
 * themselves — claude-tui only via the positive discriminator (#5984 /
 * swarm-audit C2), idle only, scrubbed single line — are documented there.
 *
 * @returns {import('./session-wake.js').WakeOutcome}
 */
function injectWakeup(server, to, unreadCount, onAdmission) {
  const session = server.sessionManager?.resolveSessionByAgentCommId?.(to) ?? null
  if (!session) return 'no-session'
  // #9184: refuse into a session a TurnDriver occupies — same interleaving hazard
  // as a CI wake (#8327), and the session is idle BETWEEN the driver's turns, so
  // the `isRunning` gate in wakeSession does not catch it.
  // #9301, decided: the refused nudge is DEFERRED, not dropped. The mail stays
  // unread in the mailbox, and the daemon owes this agent ONE nudge (`oweNudge`,
  // at most one per mailbox id): delivered through this same function when the
  // last TurnDriver releases the session, unless the agent ran receive_next in
  // the meantime (the mail was read), a newer ping already nudged it, or the
  // session was destroyed. If the session is driven again at release time the
  // nudge stays owed for the next release. The outcome is recorded in the
  // Control Room event ring.
  // Not routed through daemonTurnRefusal: its other refusals (budget, user Stop,
  // wake cap) are deliberately not applied to mailbox wakes (#8326).
  if (server.sessionManager.isAgentCommIdTurnDriven(to)) return 'orchestrated'
  const countText = unreadCount != null ? `${unreadCount} unread mailbox message(s)` : 'unread mailbox messages'
  // #8326: deliberately NOT counted or capped by the CI wake cap. A mailbox wake
  // is one-shot ("you have unread mail"), not a self-re-arming loop like
  // wake -> push -> CI -> wake, and it never reaches daemonTurnRefusal.
  // #10116: while a continued session's archived transcript is still owed, the nudge
  // goes through the TUI's sendMessage with the transcript instead of the PTY.
  const seedSource = { sessionManager: server.sessionManager, sessionId: server.sessionManager.agentCommIdSessionId?.(to) ?? null }
  return wakeSession(session, `You have ${countText} — run receive_next to process them.`, { seedSource, onAdmission })
}

/**
 * Nudge `to` once and keep the owed-nudge bookkeeping. Shared by a ping, a release and
 * a retry, so all three settle a nudge the same way.
 *
 * - `orchestrated`: owed until the driver releases the session (#9301).
 * - `seed-pending` (#10116): the continued session's archived transcript could not be
 *   claimed now; owed, with the bounded retry (seed-wake-retry.js).
 * - `injected` / `queued`, or the session is gone: nothing is owed any more.
 * - `pending` (#10116): sent, its admission still open (claude-tui reports it after its
 *   send starts). Its admission decides: accepted clears the owed nudge, a later
 *   rejection owes it again with the retry. Until then a retry does not send it again.
 * - `busy` / `rejected` / `pty-dead` / `not-tui` / ...: nothing was typed; an earlier
 *   owed nudge is still owed.
 * @returns {import('./session-wake.js').WakeOutcome}
 */
function nudge(server, to, unreadCount) {
  const sm = server.sessionManager
  let returned = false
  const onAdmission = ({ outcome }) => {
    if (outcome === 'injected' || outcome === 'queued') clearOwedNudge(sm, to)
    // A refusal reported while the send is still on the stack is the returned reason,
    // handled below; one reported later is a send that started and then wrote nothing.
    else if (outcome === 'rejected' && returned) oweNudge(server, to, unreadCount, { retry: true })
  }
  const reason = injectWakeup(server, to, unreadCount, onAdmission)
  returned = true
  if (reason === 'orchestrated') oweNudge(server, to, unreadCount)
  else if (reason === 'seed-pending') oweNudge(server, to, unreadCount, { retry: true })
  else if (reason === 'injected' || reason === 'queued' || reason === 'no-session') clearOwedNudge(sm, to)
  else if (reason === 'pending') {
    const o = owed.get(sm)?.get(to)
    if (o) o.inFlight = true
  }
  return reason
}

/**
 * #9301 — nudges owed to agents whose mailbox wake was refused as `orchestrated`
 * (#10116: or `seed-pending`, or rejected after it was sent, which carry a `retry`).
 * Per SessionManager: mailboxId -> { sessionId, unreadCount, retry?, inFlight? }. Bounded to one entry
 * per mailbox id (a newer refusal replaces it) and cleared on delivery, on read,
 * on a later successful nudge and on session destroy.
 */
const owed = new WeakMap()
const subscribed = new WeakSet()
// The agent-comm MCP tool, as a TOKEN match on the tool id: `receive_next` or any
// `mcp__<server>__receive_next` (the server name is operator-chosen, so it is not
// pinned). Not a substring match: `receive_next_batch`-style names do not count.
// Read-state is a PROXY (chroxy cannot query the mailbox): one receive_next may not
// drain every message, so a later message can go un-nudged only if no later ping
// arrives; and for claude-tui the transcript `tool_start` can lag past release, which
// yields a spurious extra nudge, never a lost one.
const RECEIVE_NEXT = /(^|__)receive_next$/

function owedFor(sm) {
  let m = owed.get(sm)
  if (!m) { m = new Map(); owed.set(sm, m) }
  return m
}

/** Test-only: the owed-nudge map for a manager (leak assertions). */
export function _owedNudgesForTest(sm) {
  return owed.get(sm) ?? new Map()
}

function clearOwedNudge(sm, to) {
  const m = sm ? owed.get(sm) : null
  m?.get(to)?.retry?.cancel()
  m?.delete(to)
}

function oweNudge(server, to, unreadCount, { retry = false } = {}) {
  const sm = server.sessionManager
  const sessionId = sm?.agentCommIdSessionId?.(to)
  if (!sessionId || typeof sm.on !== 'function') return
  const m = owedFor(sm)
  const prior = m.get(to)
  if (prior?.retry && prior.sessionId === sessionId) {
    // Already owed with its retry running: keep the backoff and take the newer count. A
    // refusal of that retry's own send (`retry`) also ends that attempt. A later ping
    // refused `orchestrated` keeps the retry too: it hands itself to the release path
    // when an attempt finds the session driven (`retryOwedNudge`).
    prior.unreadCount = unreadCount
    if (retry) prior.inFlight = false
  } else {
    prior?.retry?.cancel()
    const o = { sessionId, unreadCount, retry: null, inFlight: false }
    m.set(to, o)
    if (retry) {
      o.retry = createSeedWakeRetry({
        label: `mailbox nudge for ${to}`,
        attempt: () => retryOwedNudge(server, to, o),
        onGiveUp: () => {
          if (m.get(to) === o) m.delete(to)
          log.warn(`owed mailbox nudge for ${to} gave up: its continued session could not take it in time`)
          sm.recordMailboxEvent?.({ to, from: 'daemon', unreadCount: o.unreadCount, outcome: 'deferred:gave-up' })
        },
      })
      o.retry.start()
    }
  }
  if (subscribed.has(sm)) return
  subscribed.add(sm)
  // One set of listeners per manager, attached the first time a nudge is owed.
  sm.on('turn_driven_released', ({ sessionId: sid } = {}) => deliverOwedNudges(server, sid))
  // #10116: a nudge owed for a seed reason is retried at once when the seed claim settles.
  sm.on('continuation_seed_settled', ({ sessionId: sid } = {}) => deliverOwedNudges(server, sid))
  sm.on('session_destroyed', ({ sessionId: sid } = {}) => dropOwedForSession(sm, sid))
  // The agent read its mail itself while driven: nothing left to nudge about.
  sm.on('session_event', (ev) => {
    if (ev?.event !== 'tool_start') return
    const tool = ev.data?.tool ?? ev.data?.toolName
    if (typeof tool === 'string' && RECEIVE_NEXT.test(tool)) dropOwedForSession(sm, ev.sessionId)
  })
}

function dropOwedForSession(sm, sessionId) {
  const m = owed.get(sm)
  if (!m) return
  for (const [to, o] of m) {
    if (o.sessionId !== sessionId) continue
    o.retry?.cancel()
    m.delete(to)
  }
}

const RETRY_WAITS = new Set(['busy', 'pending', 'rejected'])

/**
 * #10116: one retry of a nudge owed with a retry. The usual checks (same agent, same
 * session), then `nudge`. A driven session hands it to the release path (owed without a
 * retry, delivered when the driver releases) and ends the retry. A send that was refused
 * (`busy`, `seed-pending`, `rejected`) or is still open (`pending`) stays owed until it is
 * delivered or the retry gives up; a session that cannot be woken at all ends it.
 * `seed-pending` is a `signal`: the seed claim settling retries it at once.
 * @returns {'done'|'signal'|'wait'}
 */
function retryOwedNudge(server, to, o) {
  const sm = server.sessionManager
  const m = owed.get(sm)
  if (m?.get(to) !== o) return 'done'
  if (o.inFlight) return 'wait'
  if (sm.agentCommIdSessionId(to) !== o.sessionId) { clearOwedNudge(sm, to); return 'done' }
  if (sm.isAgentCommIdTurnDriven(to)) {
    clearOwedNudge(sm, to) // cancels this retry
    oweNudge(server, to, o.unreadCount)
    return 'done'
  }
  const reason = nudge(server, to, o.unreadCount)
  sm.recordMailboxEvent?.({ to, from: 'daemon', unreadCount: o.unreadCount, outcome: `deferred:${reason}` })
  if (m.get(to) !== o) return 'done' // cleared, or replaced by a newer owed nudge
  if (reason === 'seed-pending') return 'signal'
  if (RETRY_WAITS.has(reason)) return 'wait'
  clearOwedNudge(sm, to)
  return 'done'
}

function deliverOwedNudges(server, sessionId) {
  const sm = server.sessionManager
  const m = owed.get(sm)
  if (!m) return
  for (const [to, o] of [...m]) {
    if (o.sessionId !== sessionId) continue
    // #10116: a nudge owed with a retry is attempted now through that retry.
    if (o.retry) { o.retry.poke(); continue }
    // Same agent, same session: a mailbox id re-registered to another session
    // is not this agent's mail any more.
    if (sm.agentCommIdSessionId(to) !== sessionId) { m.delete(to); continue }
    if (sm.isAgentCommIdTurnDriven(to)) continue // re-driven: stay owed
    m.delete(to) // before delivery: exactly once
    try {
      const reason = nudge(server, to, o.unreadCount)
      // `busy` (e.g. a TUI still settling one tick after release): nothing was typed,
      // so it stays owed. There is no idle signal to retry on; it is re-delivered by
      // the next ping (which re-evaluates) or the next release. (#10116: `nudge` owes
      // `seed-pending` and a rejected send itself, with the retry.)
      if (reason === 'busy' && !m.has(to)) m.set(to, o)
      sm.recordMailboxEvent?.({ to, from: 'daemon', unreadCount: o.unreadCount, outcome: `deferred:${reason}` })
    } catch (err) {
      log.warn(`deferred mailbox nudge for ${to} failed: ${err?.message || err}`)
    }
  }
}
