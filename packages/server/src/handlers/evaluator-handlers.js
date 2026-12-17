/**
 * Prompt evaluator WS handler (#3068, Step 1 of the ladder).
 *
 * Handles: evaluate_draft
 *
 * The handler is intentionally thin — all evaluation logic lives in
 * prompt-evaluator.js. Here we only:
 *   - validate the inbound message shape
 *   - resolve the active session (for cwd context — optional, evaluation
 *     works without it)
 *   - call evaluateDraft and shape the response
 *   - propagate the requestId so the dashboard can correlate
 */
import { createLogger } from '../logger.js'
import { resolveSession, buildSessionTokenMismatchPayload } from '../handler-utils.js'
import { isBoundClient } from '../environments/authority.js'
import { evaluateDraft as defaultEvaluateDraft } from '../prompt-evaluator.js'
import { usesStoredClaudeApiKey } from '../utils/claude-api-key-route.js'

const log = createLogger('ws')

// Cap the draft we'll forward to the evaluator. A 50KB draft is already
// pathological for a "what should I send" check; protect both the model bill
// and our own message-size budget.
const MAX_DRAFT_BYTES = 50 * 1024

async function handleEvaluateDraft(ws, client, msg, ctx) {
  const requestId = typeof msg?.requestId === 'string' ? msg.requestId : null
  const draft = typeof msg?.draft === 'string' ? msg.draft : ''

  if (!draft.trim()) {
    ctx.transport.send(ws, {
      type: 'evaluate_draft_result',
      requestId,
      error: { code: 'INVALID_DRAFT', message: 'evaluate_draft requires a non-empty draft string' },
    })
    return
  }

  if (Buffer.byteLength(draft, 'utf8') > MAX_DRAFT_BYTES) {
    ctx.transport.send(ws, {
      type: 'evaluate_draft_result',
      requestId,
      error: {
        code: 'DRAFT_TOO_LARGE',
        message: `Draft exceeds ${Math.round(MAX_DRAFT_BYTES / 1024)}KB limit for evaluation`,
      },
    })
    return
  }

  // Optional: include the active session's cwd so the evaluator can ground
  // ambiguity in the project context. Evaluation works without it; if there's
  // no session bound, we just skip the cwd field.
  const entry = resolveSession(ctx, msg, client)
  // A session-scoped connection whose session does not resolve (a different one
  // named, or none) gets no standalone evaluation run on its behalf.
  if (isBoundClient(client) && !entry) {
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions?.sessionManager,
        boundSessionId: client?.boundSessionId,
      }),
    })
    return
  }
  const cwd = entry?.session?.cwd || null

  // Tests can inject `ctx.evaluateDraft` to stub the network call without
  // patching modules; production code never sets it and falls through to the
  // real evaluator.
  const evaluator = typeof ctx?.evaluateDraft === 'function' ? ctx.evaluateDraft : defaultEvaluateDraft

  let result
  try {
    result = await evaluator({ draft, cwd, storedApiKey: usesStoredClaudeApiKey(entry) })
  } catch (err) {
    log.warn(`evaluate_draft failed (${err.code || 'UNKNOWN'}): ${err.message}`)
    // #3100: forward numeric upstream status when present so the dashboard
    // can pick a recovery hint (auth vs rate-limit vs 5xx). Only attach
    // the field when it's a real number — clients shouldn't see status
    // for non-API errors (NO_API_KEY, BAD_RESPONSE) or network failures.
    const errEnvelope = { code: err.code || 'EVALUATOR_ERROR', message: err.message }
    if (typeof err.status === 'number') {
      errEnvelope.status = err.status
    }
    ctx.transport.send(ws, {
      type: 'evaluate_draft_result',
      requestId,
      error: errEnvelope,
    })
    return
  }

  ctx.transport.send(ws, {
    type: 'evaluate_draft_result',
    requestId,
    verdict: result.verdict,
    rewritten: result.rewritten,
    clarification: result.clarification,
    reasoning: result.reasoning,
  })
}

export const evaluatorHandlers = {
  evaluate_draft: handleEvaluateDraft,
}
