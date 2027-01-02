/**
 * #9927 — act on parked failed restores so they stop being announced on every
 * connect: acknowledge them (they stay parked, listed and retryable, but are no
 * longer announced) or discard them (dropped only once the session archive holds
 * their history, so the transcript stays readable there).
 *
 * Handles: failed_restore_action, failed_restore_new_thread
 *
 * The roster, retry and history read for the same entries live in
 * session-handlers.js (#7625 / #8860).
 */
import { isDeepStrictEqual } from 'node:util'
import { authorizedFor } from '../connection-authority.js'
import { allowsAutoAtAdmission } from '../handler-utils.js'
import { isBoundClient } from '../environments/authority.js'
import { canReceiveStartupRestoreReport } from '../ws-history.js'
import { createLogger } from '../logger.js'

const log = createLogger('ws')

const ACTIONS = new Set(['acknowledge', 'discard'])
const SESSION_ID_MAX_CHARS = 256

/**
 * AUTHORITY: the UNBOUND bar, the same as `retry_failed_restore` and
 * `delete_archived_session`. A pairing-bound client is refused FIRST, before the
 * action or sessionId is validated or looked up, so the reply is not an existence
 * oracle for sessions it is not scoped to. `isBoundClient` is also true for an
 * agent principal (which the dispatch allowlist refuses before this handler).
 * The bar is unbound rather than strict primary because the caller chooses
 * nothing the daemon spawns or reads: it names parked entries the daemon wrote
 * itself, and a discard drops an entry only once the archive holds its history.
 *
 * Exactly one of `sessionId` / `targets` (acknowledge only) / `all: true` (the protocol schema enforces it; this
 * re-checks because the handler is the enforcement point for a message that
 * bypassed schema validation). The reply is always one
 * `failed_restore_action_result`, so the caller never waits on a reply that never
 * comes.
 */
async function handleFailedRestoreAction(ws, client, msg, ctx) {
  const action = ACTIONS.has(msg?.action) ? msg.action : undefined
  const rawSessionId = typeof msg?.sessionId === 'string' ? msg.sessionId : ''
  // An over-long id is rejected below, never truncated into a different id; it
  // is not echoed either.
  const sessionIdTooLong = rawSessionId.length > SESSION_ID_MAX_CHARS
  const sessionId = sessionIdTooLong ? '' : rawSessionId
  const reply = (body) => ctx.transport.send(ws, {
    type: 'failed_restore_action_result',
    ...(typeof msg?.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 200 ? { requestId: msg.requestId } : {}),
    ...(action ? { action } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...body,
  })
  if (isBoundClient(client)) {
    reply({
      ok: false,
      count: 0,
      refused: true,
      code: 'FAILED_RESTORE_ACTION_FORBIDDEN_BOUND_CLIENT',
      message: 'Pairing-issued session tokens cannot acknowledge or discard a failed restore — this requires a host-level (unbound) client, such as the primary token.',
    })
    return
  }
  const all = msg?.all === true
  const targets = msg?.targets
  const hasTargets = targets !== undefined
  const invalidTargets = hasTargets && (action !== 'acknowledge' || !Array.isArray(targets) || targets.length < 1 || targets.length > 200 || targets.some(target => !target || [target.sessionId, target.failureId].some(id => typeof id !== 'string' || !id || id.length > SESSION_ID_MAX_CHARS)))
  if (!action || sessionIdTooLong || msg?.ids !== undefined || invalidTargets || Number(sessionId !== '') + Number(hasTargets) + Number(all) !== 1) {
    reply({
      ok: false,
      count: 0,
      code: 'FAILED_RESTORE_ACTION_INVALID',
      message: `failed_restore_action requires an action of "acknowledge" or "discard" and exactly one of sessionId (at most ${SESSION_ID_MAX_CHARS} characters) or targets (acknowledge only, at most 200) or all: true`,
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const previousReport = sm.getStartupRestoreReport?.()
  const previousRestores = sm.getFailedRestores?.() ?? []
  const target = all ? { all: true } : hasTargets ? { targets } : { sessionId }
  const result = action === 'acknowledge'
    ? (typeof sm.acknowledgeFailedRestores === 'function' ? await sm.acknowledgeFailedRestores(target) : { ok: false, count: 0, code: 'FAILED_RESTORE_NOT_FOUND', message: 'No failed restores' })
    : (typeof sm.discardFailedRestores === 'function' ? await sm.discardFailedRestores(target) : { ok: false, count: 0, kept: 0, code: 'FAILED_RESTORE_NOT_FOUND', message: 'No failed restores' })
  log.info(`Failed restore ${action} (${all ? 'all' : 'one'}): ${result.count} changed${result.kept ? `, ${result.kept} kept` : ''}${result.remaining ? `, ${result.remaining} remaining` : ''}${result.ok ? '' : ` (${result.code})`}`)
  reply(result)
  const restores = sm.getFailedRestores?.() ?? []
  // A refused discard can change a row's archive reason without removing it.
  if (result.ok || result.count > 0 || !isDeepStrictEqual(previousRestores, restores)) {
    // An explicit zero report clears a sibling's previous startup notice.
    const report = sm.getStartupRestoreReport?.() ?? (previousReport && {
      ...previousReport, failedRestore: 0, unavailableDirectory: 0,
    })
    for (const [socket, peer] of ctx.transport.clients ?? []) {
      if (!peer.authenticated || socket.readyState !== 1 || isBoundClient(peer)) continue
      ctx.transport.send(socket, { type: 'failed_restores_list', generatedAt: new Date().toISOString(), restores })
      if (report && canReceiveStartupRestoreReport(peer)) {
        ctx.transport.send(socket, { type: 'session_list', sessions: sm.listSessions(), startupRestoreReport: report })
      }
    }
  }
}

async function handleFailedRestoreNewThread(ws, client, msg, ctx) {
  const validId = id => typeof id === 'string' && id.length > 0 && id.length <= SESSION_ID_MAX_CHARS
  const sourceSessionId = validId(msg?.sessionId) ? msg.sessionId : ''
  const reply = body => ctx.transport.send(ws, {
    type: 'failed_restore_new_thread_result',
    ...(typeof msg?.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 200 ? { requestId: msg.requestId } : {}),
    sourceSessionId,
    ...body,
  })
  // Refuse before validation or lookup, exactly like failed_restore_action.
  if (isBoundClient(client)) {
    reply({ ok: false, refused: true, code: 'FAILED_RESTORE_NEW_THREAD_FORBIDDEN_BOUND_CLIENT',
      message: 'Pairing-issued session tokens cannot start a new thread from a failed restore. Use a host-level (unbound) client.' })
    return
  }
  if (!sourceSessionId || !validId(msg?.failureId) ||
      (msg.includeTranscript !== undefined && typeof msg.includeTranscript !== 'boolean') ||
      (msg.requestId !== undefined && (typeof msg.requestId !== 'string' || !msg.requestId || msg.requestId.length > 200))) {
    reply({ ok: false, code: 'FAILED_RESTORE_NEW_THREAD_INVALID',
      message: 'failed_restore_new_thread requires sessionId and failureId (1–256 characters), optional boolean includeTranscript, and optional requestId (1–200 characters).' })
    return
  }
  const result = await ctx.sessions.sessionManager.startNewThreadFromFailedRestore({
    sessionId: sourceSessionId, failureId: msg.failureId, includeTranscript: msg.includeTranscript ?? false,
  }, { isAuthorized: authorizedFor(ctx, client), allowAuto: allowsAutoAtAdmission(client, ctx.services?.config) })
  if (result.ok) ctx.transport.broadcastSessionList()
  reply(result)
}

export const failedRestoreHandlers = {
  failed_restore_new_thread: handleFailedRestoreNewThread,
  failed_restore_action: handleFailedRestoreAction,
}
