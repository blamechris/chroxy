/**
 * #9927 — act on parked failed restores so they stop being announced on every
 * connect: acknowledge them (they stay parked, listed and retryable, but are no
 * longer announced) or discard them (their history is archived first, so the
 * transcript stays readable in the session archive).
 *
 * Handles: failed_restore_action
 *
 * The roster, retry and history read for the same entries live in
 * session-handlers.js (#7625 / #8860).
 */
import { isBoundClient } from '../environments/authority.js'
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
 * itself, and a discard archives the history before it drops the entry.
 *
 * Exactly one of `sessionId` / `all: true` (the protocol schema enforces it; this
 * re-checks because the handler is the enforcement point for a message that
 * bypassed schema validation). The reply is always one
 * `failed_restore_action_result`, so the caller never waits on a reply that never
 * comes.
 */
function handleFailedRestoreAction(ws, client, msg, ctx) {
  const action = ACTIONS.has(msg?.action) ? msg.action : undefined
  const sessionId = typeof msg?.sessionId === 'string' ? msg.sessionId.slice(0, SESSION_ID_MAX_CHARS) : ''
  const reply = (body) => ctx.transport.send(ws, {
    type: 'failed_restore_action_result',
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
  if (!action || (sessionId !== '') === all) {
    reply({
      ok: false,
      count: 0,
      code: 'FAILED_RESTORE_ACTION_INVALID',
      message: 'failed_restore_action requires an action of "acknowledge" or "discard" and exactly one of sessionId or all: true',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const target = all ? { all: true } : { sessionId }
  const result = action === 'acknowledge'
    ? (typeof sm.acknowledgeFailedRestores === 'function' ? sm.acknowledgeFailedRestores(target) : { ok: false, count: 0, code: 'FAILED_RESTORE_NOT_FOUND', message: 'No failed restores' })
    : (typeof sm.discardFailedRestores === 'function' ? sm.discardFailedRestores(target) : { ok: false, count: 0, kept: 0, code: 'FAILED_RESTORE_NOT_FOUND', message: 'No failed restores' })
  log.info(`Failed restore ${action} (${all ? 'all' : 'one'}): ${result.count} changed${result.kept ? `, ${result.kept} kept` : ''}${result.ok ? '' : ` (${result.code})`}`)
  reply(result)
}

export const failedRestoreHandlers = {
  failed_restore_action: handleFailedRestoreAction,
}
