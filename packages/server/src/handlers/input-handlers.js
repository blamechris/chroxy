/**
 * Input and user interaction message handlers.
 *
 * Handles: input, interrupt, resume_budget, register_push_token,
 *          user_question_response, notification_prefs_get,
 *          notification_prefs_set (#4541)
 */
import { createHash, randomUUID } from 'node:crypto'
import { admitRead } from './principal-handlers.js'
import { allocateInputAttempt } from '../input-attempt-sequence.js'
import { isServerAssignedMessageId } from '../server-assigned-message-id.js'
import { authorizedFor, stillAuthorized } from '../connection-authority.js'
import { InputContextEnvelopeSchema } from '@chroxy/protocol/schemas'
import { validateAttachments, resolveFileRefAttachments, resolveSession, sendError, sendSessionError, buildSessionTokenMismatchPayload, isSessionViewer, isUserShellSession } from '../handler-utils.js'
import { usesStoredClaudeApiKey } from '../utils/claude-api-key-route.js'
import { evaluateDraft as defaultEvaluateDraft, shouldSkipEvaluator, shouldSkipEvaluatorAsync } from '../prompt-evaluator.js'
import { PushManager } from '../push.js'
import { isBoundClient } from '../environments/authority.js'
import { isPrincipalClient, principalMaySee, principalPolicyOptsFromCtx, refusePrincipalHandler, sendPrincipalRefusal } from '../principal-policy.js'
import { createLogger, sessionLogger } from '../logger.js'
import { answerDigest } from '../question-route-map.js'
import { RESOLVED_BY } from '../permission-resolved-by.js'
import { pushTokenOwner } from '../utils/push-token-owner.js'
import { INPUT_CONTEXT_CAPABILITIES, InputContextError, prepareInputContext } from '../input-context.js'
import { getProvider } from '../providers.js'
import { resolveModelId, toShortModelId } from '../models.js'
import { parseModelCommand, handlesNativeModelCommand, malformedModelCommandMessage, modelSwitchUnsupportedMessage } from '../model-command.js'
import { resolveModelChangeRequest } from './settings-handlers.js'
import { SEED_PENDING_MESSAGE, sendWithContinuationSeed, thrownBeforeDispatch } from '../continuation-seed-send.js'

const log = createLogger('ws')

// #3186 — auto-evaluation hook config.
//
// MAX_EVALUATOR_ITERATIONS caps the clarify loop. After 3 consecutive clarify
// verdicts on a session, the NEXT user message bypasses the evaluator call
// entirely — the cap fires BEFORE the await, so there is no verdict on that
// message; the original draft is force-forwarded sight-unseen and the
// counter resets so a subsequent send can re-enter the evaluator gate.
// Without the cap an evaluator that never settles would silently swallow
// every message. (#3642 tightened this comment — the cap doesn't
// "force-forward regardless of verdict", it bypasses the evaluator entirely
// so there's no verdict to override.)
const MAX_EVALUATOR_ITERATIONS = 3

// Per-session iteration counter. Owned by WsServer at runtime
// (`this._evaluatorIterations`, exposed on `ctx.runtime.evaluatorIterations`)
// because handler ctx is spread fresh on every dispatch — without a
// stable home the counter would reset on every message and the cap
// would never fire in production. Cleaned up by `_sessionDestroyedHandler`
// so destroyed sessions don't leak counter entries (#3637). The lazy
// creation below remains so tests that don't pass the Map through ctx
// still work.
//
// Reset to 0 once the cap fires so a subsequent send starts fresh — see
// test "force-forwards original draft after 3 consecutive clarify verdicts".
function _getEvaluatorIterations(ctx) {
  if (!ctx.runtime.evaluatorIterations) ctx.runtime.evaluatorIterations = new Map()
  return ctx.runtime.evaluatorIterations
}

// #3636 — per-session evaluator-await lock. Without this, two messages
// arriving close together for the same session can both pass the pre-await
// input_conflict / primary checks, both invoke the evaluator concurrently,
// and produce non-deterministic interleaving (two evaluator round-trips,
// two `session.sendMessage` calls in unspecified order, broadcasts mixed).
// We reject the second concurrent draft with the same input_conflict
// category the user already understands — not queue it — so callers retry
// rather than silently waiting on an unbounded queue.
//
// The map lives on `ctx.runtime` (like the iteration counter above), NOT on the
// ctx itself: the ctx is spread per message, so a property set directly on it
// would be a fresh, empty map for every message and the lock would never be seen.
function _getEvaluatorAwaits(ctx) {
  if (!ctx.runtime.pendingEvaluatorAwaits) ctx.runtime.pendingEvaluatorAwaits = new Map()
  return ctx.runtime.pendingEvaluatorAwaits
}

// #3665 — build the history text appended for a recorded user input.
// When attachments are present we annotate the recorded text with a
// `[N file(s) attached]` marker so audit/replay shows what came alongside
// the message. The marker carries its own leading separator, so any
// trailing whitespace on `text` is stripped first — the auto-evaluator
// rewrite path commonly returns strings with a trailing newline, and
// without normalization the recorded text reads `'foo \n[1 file(s) attached]'`
// (double whitespace before the marker). Empty/whitespace-only text drops
// to a marker-only entry.
export function buildHistoryText(text, attCount, contextCount = 0) {
  if (!attCount && !contextCount) return text
  const stripped = typeof text === 'string' ? text.replace(/\s+$/, '') : ''
  const markers = []
  if (attCount) markers.push(`[${attCount} file(s) attached]`)
  if (contextCount) markers.push(`[${contextCount} context item(s) selected]`)
  return stripped ? `${stripped} ${markers.join(' ')}` : markers.join(' ')
}

// #3639 — build the minimal config object passed into shouldSkipEvaluatorAsync.
// The per-session promptEvaluatorSkipPattern (string source) takes precedence;
// the server-wide ctx.services.config.promptEvaluatorSkipPattern (#3187) is the
// fallback so existing global-config deployments keep working unchanged.
// shouldSkipEvaluatorAsync only reads `config.promptEvaluatorSkipPattern` (verified
// in prompt-evaluator.js), so we return a single-key object rather than
// spreading the whole ctx.services.config — this runs on the user_input hot path and
// the spread was unnecessary allocation/copy work.
function _resolveSkipConfig(entry, ctx) {
  const sessionSource = entry?.session?.promptEvaluatorSkipPattern
  const sessionPattern = typeof sessionSource === 'string' && sessionSource.length > 0
    ? sessionSource
    : null
  const globalSource = ctx?.services?.config?.promptEvaluatorSkipPattern
  const globalPattern = typeof globalSource === 'string' && globalSource.length > 0
    ? globalSource
    : null
  return { promptEvaluatorSkipPattern: sessionPattern ?? globalPattern }
}

// Stable user-input message IDs (issue #2902). A client that sends its own
// `clientMessageId` gets it adopted verbatim — that lets the sender dedup its
// optimistic entry against the rehydrated history after a reconnect. Only
// loose format validation: we don't trust client input beyond size/charset,
// but collisions inside one session's ring buffer are the client's problem.
const USER_INPUT_ID_RE = /^[A-Za-z0-9_-]+$/
const MAX_CLIENT_MESSAGE_ID_LEN = 128
export const INPUT_DEDUP_TTL_MS = 10 * 60 * 1000
export const INPUT_DEDUP_TOMBSTONE_TTL_MS = 60 * 60 * 1000
export const INPUT_DEDUP_MAX_PER_SESSION = 4096
// Released refusals are kept only so a reconnecting sender can learn the
// verdict. They never count toward admission capacity and have their own,
// smaller bound; the oldest is dropped first when it is reached.
export const INPUT_RELEASED_MAX_PER_SESSION = 256
const INPUT_HASH_STRING_CHUNK_CODE_UNITS = 64 * 1024
// IDs the clients treat specially in their stores (e.g. the "thinking"
// placeholder shown while waiting for the first stream_delta). Never let a
// client-supplied id collide with these — it would clobber the placeholder
// or cause the indicator to leak.
const RESERVED_USER_INPUT_IDS = new Set(['thinking', 'pending', 'queued'])
let _userInputIdCounter = 0
function generateUserInputId() {
  _userInputIdCounter = (_userInputIdCounter + 1) % Number.MAX_SAFE_INTEGER
  return `uin-${Date.now()}-${_userInputIdCounter}`
}
function resolveUserInputId(candidate) {
  if (typeof candidate !== 'string') return generateUserInputId()
  if (candidate.length === 0 || candidate.length > MAX_CLIENT_MESSAGE_ID_LEN) return generateUserInputId()
  if (!USER_INPUT_ID_RE.test(candidate)) return generateUserInputId()
  if (RESERVED_USER_INPUT_IDS.has(candidate) || isServerAssignedMessageId(candidate)) return generateUserInputId()
  return candidate
}

function isWellFormedClientMessageId(candidate) {
  return typeof candidate === 'string' &&
    candidate.length > 0 &&
    candidate.length <= MAX_CLIENT_MESSAGE_ID_LEN &&
    USER_INPUT_ID_RE.test(candidate) &&
    !RESERVED_USER_INPUT_IDS.has(candidate) &&
    !isServerAssignedMessageId(candidate)
}

function updateCanonicalHash(hash, value) {
  if (Array.isArray(value)) {
    hash.update(`a${value.length}:`)
    value.forEach((item) => updateCanonicalHash(hash, item))
    return
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    hash.update(`o${keys.length}:`)
    keys.forEach((key) => {
      updateCanonicalHash(hash, key)
      updateCanonicalHash(hash, value[key])
    })
    return
  }
  if (typeof value === 'string') {
    // Length-prefix and feed the original string straight into Hash.update.
    // UTF-16LE preserves JavaScript code units, including lone surrogates that
    // UTF-8 would collapse to the same replacement bytes. Bounded slices avoid
    // building a second multi-megabyte representation for image data.
    hash.update(`s${value.length}:`)
    for (let offset = 0; offset < value.length; offset += INPUT_HASH_STRING_CHUNK_CODE_UNITS) {
      hash.update(value.slice(offset, offset + INPUT_HASH_STRING_CHUNK_CODE_UNITS), 'utf16le')
    }
    return
  }
  if (value === null) {
    hash.update('z')
    return
  }
  if (value === undefined) {
    hash.update('u')
    return
  }
  if (typeof value === 'boolean') {
    hash.update(value ? 'b1' : 'b0')
    return
  }
  hash.update(`n${String(value)}:`)
}

function inputPayloadHash(msg) {
  const hash = createHash('sha256')
  updateCanonicalHash(hash, {
    data: msg.data,
    attachments: msg.attachments,
    context: msg.context,
    isVoice: !!msg.isVoice,
  })
  return hash.digest('hex')
}

function getInputDedupRecords(ctx) {
  if (!ctx.runtime.inputDedupRecords) ctx.runtime.inputDedupRecords = new Map()
  return ctx.runtime.inputDedupRecords
}

// Credential stamps come from authentication, never a connection/device id.
// A primary credential intentionally groups the owner's devices; paired devices
// remain separate. The bound session is part of the identity as well as access.
function inputOwnerKey(client) {
  if (isPrincipalClient(client)) return typeof client.principal?.principalId === 'string' && client.principal.principalId.length > 0
    ? `principal:${client.principal.principalId}` : null
  let credential
  if (typeof client.pairingCredential === 'string' && client.pairingCredential.length > 0) {
    credential = `pair:${createHash('sha256').update(client.pairingCredential).digest('hex')}`
  } else if (client.isPrimaryToken === true) {
    credential = 'primary'
  } else {
    return null
  }
  return JSON.stringify([credential, client.boundSessionId ?? null])
}

function mayQueryInputStatus(client, sessionId, ctx) {
  if (!stillAuthorized(authorizedFor(ctx, client))) return false
  if (isPrincipalClient(client)) {
    return principalMaySee(client, sessionId, 'observe', principalPolicyOptsFromCtx(ctx)).ok
  }
  return (client.boundSessionId == null || client.boundSessionId === sessionId) &&
    !!ctx.sessions.sessionManager?.getSession(sessionId)
}

function handleInputStatusQuery(ws, client, msg, ctx) {
  // The normal WS router rate limit applies to this read. Repeat the size bound
  // here because direct dispatch must be bounded too. Misses are all silent.
  if (client.clientCapabilities?.has?.('input_status_query_v1') !== true ||
      !stillAuthorized(authorizedFor(ctx, client)) ||
      typeof msg.sessionId !== 'string' || msg.sessionId.length === 0 || msg.sessionId.length > 128 ||
      !Array.isArray(msg.requests) || msg.requests.length === 0 || msg.requests.length > 64) return
  if (!mayQueryInputStatus(client, msg.sessionId, ctx)) return
  const ownerKey = inputOwnerKey(client)
  if (ownerKey === null) return
  if (isPrincipalClient(client) && !admitRead(ws, client, msg, ctx, [msg.sessionId])) return
  const records = getInputDedupRecords(ctx).get(msg.sessionId)
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now()
  const sent = new Set()
  for (const request of msg.requests) {
    if (!request || !isWellFormedClientMessageId(request.clientMessageId) ||
        (request.attempt !== undefined && (!Number.isSafeInteger(request.attempt) || request.attempt < 1))) continue
    const record = records?.get(request.clientMessageId)
    if (!record || record.ownerKey !== ownerKey || now > record.expiresAt ||
        (request.attempt !== undefined && request.attempt !== record.attempt) ||
        sent.has(request.clientMessageId)) continue
    sent.add(request.clientMessageId)
    if (record.finalAck) sendInputAck(ws, ctx, record, record.finalAck, { replay: true })
    // One-shot recovery can race the admission deadline. Keep the pull until
    // settlement (or post-queue settlement), without retaining dead sockets or
    // credentials. At most 64 concurrent connections may wait on one record;
    // records themselves retain their existing session cap and TTL.
    if (!record.released && (!record.finalAck || record.finalAck.delivery === 'queued' || record.finalAck.delivery === 'evaluation_held')) {
      record.statusQueries ??= new Map()
      for (const [id, pull] of record.statusQueries) {
        const socket = pull.ws.deref()
        if (!socket || (socket.readyState !== undefined && socket.readyState !== 1) || !pull.client.deref()) record.statusQueries.delete(id)
      }
      if (record.statusQueries.has(client.id) || record.statusQueries.size < 64) {
        record.statusQueries.set(client.id, { ws: new WeakRef(ws), client: new WeakRef(client), attempt: request.attempt })
      }
    }
  }
}

function answerPendingInputStatusQueries(ctx, record) {
  const pulls = record.statusQueries
  if (!pulls || !record.finalAck) return
  const awaitingQueue = record.finalAck.delivery === 'queued' || record.finalAck.delivery === 'evaluation_held'
  if (!awaitingQueue) record.statusQueries = null
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now()
  if (now > record.expiresAt ||
      getInputDedupRecords(ctx).get(record.sessionId)?.get(record.clientMessageId) !== record) return
  for (const pull of pulls.values()) {
    const ws = pull.ws.deref()
    const client = pull.client.deref()
    if (!ws || !client || (ws.readyState !== undefined && ws.readyState !== 1) ||
        inputOwnerKey(client) !== record.ownerKey || !mayQueryInputStatus(client, record.sessionId, ctx) ||
        (pull.attempt !== undefined && pull.attempt !== record.finalAck.attempt)) continue
    // The same sender and outbound policy as the live acknowledgement. This is
    // the answer to that socket's pull; the live ack still targets only ws.
    sendInputAck(ws, ctx, record, record.finalAck, { replay: true })
  }
}

// #9695: the session's provider says `attachments: false` in its capabilities.
function providerRefusesAttachments(entry) {
  let ProviderClass = null
  try {
    ProviderClass = entry.provider ? getProvider(entry.provider) : null
  } catch {
    ProviderClass = null
  }
  if (!ProviderClass) ProviderClass = entry.session?.constructor ?? null
  return ProviderClass?.capabilities?.attachments === false
}

function sendInputAck(ws, ctx, record, overrides = {}, { replay = false, deliver = true } = {}) {
  if (!record) return
  const status = overrides.status ?? record.status
  const delivery = overrides.delivery ?? record.delivery
  const provesContextAdmission = delivery === 'dispatch_started' || delivery === 'queued'
  const context = record.contextItemIds?.length && provesContextAdmission &&
    (status === 'accepted' || status === 'queued' || status === 'duplicate')
    ? {
        version: 1,
        acceptedItemIds: [...record.contextItemIds],
        supportedKinds: [...INPUT_CONTEXT_CAPABILITIES.kinds],
        supportedLifetimes: [...INPUT_CONTEXT_CAPABILITIES.lifetimes],
      }
    : undefined
  const ack = {
    type: 'input_ack',
    sessionId: record.sessionId,
    clientMessageId: record.clientMessageId,
    ...(record.attempt ? { attempt: record.attempt } : {}),
    status,
    delivery,
    retrySafe: false,
    acceptedAt: record.acceptedAt,
    retentionExpiresAt: record.expiresAt,
    dedupScope: 'process',
    ...(context ? { context } : {}),
    ...overrides,
  }
  // Store the actual wire verdict before attempting delivery, even to a closed
  // socket. Provisional/duplicate replies must never replace the final verdict.
  const retain = !replay && record.ownerKey != null &&
      getInputDedupRecords(ctx).get(record.sessionId)?.get(record.clientMessageId) === record &&
      overrides.reason !== 'admission_pending' && overrides.reason !== 'delivery_uncertain'
  if (retain) {
    record.finalAck = ack
  }
  if (deliver) ctx.transport.send(ws, ack)
  if (retain) answerPendingInputStatusQueries(ctx, record)
}

function sendInputRejectionAck(ws, ctx, sessionId, msg, reason, message, attempt) {
  if (!isWellFormedClientMessageId(msg.clientMessageId)) return
  const parsedContext = msg.context ? InputContextEnvelopeSchema.safeParse(msg.context) : null
  sendInputAck(ws, ctx, {
    sessionId,
    attempt,
    clientMessageId: msg.clientMessageId,
    contextItemIds: parsedContext?.success ? parsedContext.data.items.map((item) => item.id) : null,
    status: 'rejected',
    delivery: 'not_dispatched',
  }, { reason, message })
}

function reserveInputRequest(ctx, sessionId, msg, client) {
  if (!isWellFormedClientMessageId(msg.clientMessageId)) return { record: null, duplicate: false }
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now()
  const ttlMs = Number.isFinite(ctx.inputDedupTtlMs) ? ctx.inputDedupTtlMs : INPUT_DEDUP_TTL_MS
  const tombstoneTtlMs = Number.isFinite(ctx.inputDedupTombstoneTtlMs)
    ? ctx.inputDedupTombstoneTtlMs
    : INPUT_DEDUP_TOMBSTONE_TTL_MS
  const bySession = getInputDedupRecords(ctx)
  let records = bySession.get(sessionId)
  if (!records) {
    records = new Map()
    bySession.set(sessionId, records)
  }
  let admitted = 0
  for (const [id, record] of records) {
    // A released refusal is recoverable only inside the status window.
    if (now > record.tombstoneExpiresAt || (record.released && now > record.expiresAt)) records.delete(id)
    else if (!record.released) admitted++
  }

  const hash = inputPayloadHash(msg)
  const ownerKey = inputOwnerKey(client)
  const existing = records.get(msg.clientMessageId)
  if (existing && !existing.released) {
    // Another credential's id: refuse without any field of that record.
    if (existing.ownerKey !== ownerKey) return { record: null, foreign: true }
    if (existing.hash !== hash) return { record: existing, mismatch: true }
    if (now > existing.expiresAt) return { record: existing, expired: true }
    return { record: existing, duplicate: true }
  }
  // Only admission reservations count; a released refusal (even one this send
  // replaces) does not hold a slot.
  if (admitted >= INPUT_DEDUP_MAX_PER_SESSION) return { record: null, capacity: true }

  const record = {
    sessionId,
    clientMessageId: msg.clientMessageId,
    ownerKey,
    hash,
    // Retain only bounded identifiers, never image/text payload bytes. The
    // payload hash is sufficient for duplicate/mismatch decisions.
    contextItemIds: msg.context?.items?.map((item) => item.id) ?? null,
    status: 'uncertain',
    delivery: 'unknown',
    expiresAt: now + ttlMs,
    tombstoneExpiresAt: now + ttlMs + tombstoneTtlMs,
  }
  records.set(msg.clientMessageId, record)
  return { record, duplicate: false }
}

function releaseInputRequest(ctx, record) {
  if (!record) return
  // A definite refusal permits another explicit send, but its verdict still
  // belongs to the reconnecting sender until replacement or normal expiry.
  const records = getInputDedupRecords(ctx).get(record.sessionId)
  if (record.finalAck && records?.get(record.clientMessageId) === record) {
    if (!record.released) {
      let released = 0
      let oldest = null
      for (const [id, other] of records) {
        if (!other.released) continue
        released++
        oldest ??= id
      }
      if (released >= INPUT_RELEASED_MAX_PER_SESSION && oldest !== null) records.delete(oldest)
      // Re-insert so released records sit in release order and "oldest" is the
      // least recently released, even when this id replaced an earlier one.
      records.delete(record.clientMessageId)
      records.set(record.clientMessageId, record)
    }
    record.released = true
    return
  }
  if (records?.get(record.clientMessageId) === record) records.delete(record.clientMessageId)
  if (records?.size === 0) getInputDedupRecords(ctx).delete(record.sessionId)
}

// #5281 ①.3 — an input_conflict rejection: the session can't accept this send
// right now (busy with another device's request, or still evaluating a previous
// draft on the same session). Echo the session and the rejected clientMessageId
// (when well-formed) so the dashboard can remove the stranded optimistic user
// message + clear its thinking spinner instead of leaving a ghost send behind a
// calm notice. `message` carries the specific reason so the dashboard can show
// it verbatim (cross-device vs same-session evaluator lock differ).
const INPUT_CONFLICT_CROSS_DEVICE_MESSAGE =
  'Session is already processing input from another device. Wait for it to finish or interrupt first.'
function buildInputConflictError(sessionId, clientMessageId, message = INPUT_CONFLICT_CROSS_DEVICE_MESSAGE) {
  const err = {
    type: 'session_error',
    category: 'input_conflict',
    message,
    sessionId,
  }
  // Reflect only ids the history path would preserve.
  if (isWellFormedClientMessageId(clientMessageId)) {
    err.clientMessageId = clientMessageId
  }
  return err
}

// #10392: the echo goes to the session's viewers, never the sender. A filter
// replaces broadcastToSession's recipient selection, so it restates the viewer test.
function echoUserInput(ctx, sender, sessionId, { text, messageId, attempt }) {
  ctx.transport.broadcastToSession(sessionId,
    { type: 'user_input', sessionId, clientId: sender.id, text, messageId, ...(attempt ? { attempt } : {}), timestamp: Date.now() },
    (c) => c.id !== sender.id && isSessionViewer(c, sessionId))
}

/**
 * #9912: a typed `/model <id>` in a session whose provider runs Claude Code
 * (`nativeModelCommand`; see model-command.js for why). It is a SETTING, not a
 * prompt: it is applied to the session the way the model picker applies one
 * (`resolveModelChangeRequest`, `setModel`, `model_changed`) and NOTHING is sent
 * to the provider, so it can never become a model turn. Every refusal runs
 * before `setModel`, so either the model changed and the ack says accepted, or
 * nothing changed and the ack is a retry-safe rejection.
 *
 * @returns {boolean} true when the input was such a command and has been
 *   answered (applied or refused); false when it is not one (send it as typed).
 */
export function handleTypedModelCommand(ws, client, msg, ctx, { entry, sessionId, text, inputRecord, attachmentCount, contextCount }) {
  const parsed = parseModelCommand(text)
  // A bare `/model` only reports the current model; Claude Code answers it.
  if (!parsed || parsed.arg === null) return false
  let ProviderClass = null
  try {
    ProviderClass = entry.provider ? getProvider(entry.provider) : null
  } catch {
    ProviderClass = null
  }
  // No provider name, or one that does not resolve: the session's own class says.
  if (!ProviderClass) ProviderClass = entry.session?.constructor ?? null
  if (!handlesNativeModelCommand(ProviderClass)) return false

  const shown = parsed.wellFormed ? parsed.arg : '...'
  // #9958: a provider that cannot switch models (claude-tui) refuses every
  // `/model <id>` with the capability message, except the session's own exact
  // model id, which changes nothing and goes through as typed (the provider's
  // own backstop checks it again).
  const noSwitch = ProviderClass.capabilities?.modelSwitch === false
  const refuse = (reason, message) => {
    // The dashboard restores the draft from a retry-safe rejection but does not
    // render the ack's message, so the reason is also a session error.
    sendSessionError(ws, ctx, message)
    if (inputRecord) {
      sendInputAck(ws, ctx, inputRecord, {
        status: 'rejected',
        delivery: 'not_dispatched',
        retrySafe: true,
        reason,
        message: message.length > 1024 ? `${message.slice(0, 1021)}...` : message,
      })
      releaseInputRequest(ctx, inputRecord)
    }
    return true
  }

  // Changing a model is never an agent principal's (the never table's set-model
  // rows). handleInput refuses a principal before this runs; this refusal is
  // its own, so a later principal input path cannot reach setModel through here.
  if (isPrincipalClient(client)) {
    return refuse('model_command_refused', `"/model ${shown}" was not applied: this connection cannot change the session's model.`)
  }
  if (noSwitch) {
    const own = parsed.wellFormed && parsed.arg === entry.session?.model && attachmentCount === 0 && contextCount === 0
    if (own) return false
    return refuse('model_command_refused', `"/model ${shown}" was not applied: ${modelSwitchUnsupportedMessage(entry.provider ?? ProviderClass.modelCommandProviderId)}`)
  }
  if (!parsed.wellFormed) return refuse('model_command_invalid', malformedModelCommandMessage(parsed.arg, parsed))
  // Nothing is sent to the provider, so files or selected context sent with the
  // command would be dropped. Refuse rather than drop them silently.
  if (attachmentCount > 0 || contextCount > 0) {
    return refuse('model_command_with_attachments', `"/model ${shown}" was not applied: send /model on its own, without attachments or selected context.`)
  }
  // Another input holds this continued session's seed claim and its admission is
  // still open: change nothing under it.
  if (ctx.sessions.sessionManager?.continuationSeedClaimPending?.(sessionId) === true) {
    return refuse('continuation_seed_pending', SEED_PENDING_MESSAGE)
  }
  const decision = resolveModelChangeRequest({
    entry,
    model: parsed.arg,
    config: ctx.services?.config,
    clientId: client.id,
    sessionId,
  })
  if (!decision.ok) {
    return refuse('model_command_refused', `"/model ${parsed.arg}" was not applied: ${decision.message} Pick a model from the model list.`)
  }
  // A running turn, one still draining, or prompts already queued behind it
  // would run on a model the person did not have when they queued them.
  const busyMessage = `"/model ${parsed.arg}" was not applied: a turn is running or messages are queued. Send it again when the session is idle, or pick the model from the model list.`
  if (entry.session.hasTurnWorkPending?.() === true) return refuse('model_command_busy', busyMessage)
  const changed = entry.session.setModel(decision.model)
  // setModel also refuses while busy; any other `false` is "already on it".
  if (!changed && entry.session.model !== resolveModelId(decision.model)) return refuse('model_command_busy', busyMessage)

  // The header moves first, as on the picker path: the model has changed, and a
  // throw in any bookkeeping below must not leave every client showing the old one.
  const model = entry.session.model
  if (changed) {
    ;sessionLogger(sessionId).info(`Model change from ${client.id} on session ${sessionId} via /model: ${model}`)
    ctx.transport.broadcastToSession(sessionId, { type: 'model_changed', model: toShortModelId(model) })
  }

  // Applied. What the person typed is what history and every other client show.
  // It is a setting, not a prompt, so it never names the session (a first-message
  // `/model` would otherwise become the session's title and use up its label).
  const messageId = resolveUserInputId(msg.clientMessageId)
  const sm = ctx.sessions.sessionManager
  sm.recordUserInput(sessionId, text, messageId, { autoLabel: false, attempt: inputRecord?.attempt })
  sm.touchActivity(sessionId)
  ctx.transport.updatePrimary(sessionId, client.id)
  echoUserInput(ctx, client, sessionId, { text, messageId, attempt: inputRecord?.attempt })
  const notice = changed
    ? `Model set to ${model} for this session. The next turn uses it.`
    : `This session already uses ${model}. Nothing changed.`
  sm.recordSessionNotice?.(sessionId, notice)
  if (inputRecord) {
    // Accepted, and deliberately not dispatched: no turn runs for it.
    inputRecord.status = 'accepted'
    inputRecord.delivery = 'not_dispatched'
    inputRecord.acceptedAt = typeof ctx.now === 'function' ? ctx.now() : Date.now()
    sendInputAck(ws, ctx, inputRecord, { reason: 'model_command_applied', message: notice })
  }
  return true
}

async function handleInput(ws, client, msg, ctx) {
  // An agent principal never falls into the host path below: its target is
  // resolved from an EXPLICIT sessionId through principalMaySee (no activeSessionId
  // fallback) and the branch always returns (contract §3.1 item 6).
  if (isPrincipalClient(client)) return refusePrincipalHandler(ws, client, msg, ctx, 'steer')
  const text = msg.data
  let attachments = Array.isArray(msg.attachments) ? msg.attachments : undefined
  const targetSessionId = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    // #4935 — visibility fix for the silent post-restart wedge. Before this,
    // a stale `sessionId` (common when the dashboard's persisted activeSessionId
    // references a pre-restart session ID that no longer exists after
    // session-manager regenerates IDs on restoreState) would silently drop
    // the input on the floor — sendSessionError ran but the operator log only
    // showed a debug-level `Message from ...` line below, and that line is
    // never reached on this branch. The dashboard's session_error toast DID
    // fire, but with a generic "Session not found: <id>" string that gave the
    // user nothing actionable. Now:
    //   1. Log at INFO with the attempted ID + client ID so chroxy.log
    //      shows the mismatch and operators can correlate against the
    //      session_list / session-state.json after a restart.
    //   2. Emit a structured `code: 'SESSION_NOT_FOUND'` + `attemptedSessionId`
    //      on the session_error envelope so the dashboard can surface an
    //      actionable hint ("session restarted — pick a session below")
    //      and clear its stale activeSessionId locally. Mirrors the existing
    //      `code: 'resume_unknown'` affordance (#4947).
    //
    // IMPORTANT (Copilot review #4979): `resolveSession()` returns null for
    // two distinct reasons — (a) the session truly does not exist, and
    // (b) the client has a `boundSessionId` and `msg.sessionId` disagrees with
    // it (session-token binding enforcement in handler-utils.js). Case (b) is
    // a SESSION_TOKEN_MISMATCH, not a SESSION_NOT_FOUND, and conflating them
    // would (i) mislabel the operator log line and (ii) cause a dashboard
    // consumer keyed on SESSION_NOT_FOUND to clear local state for what is
    // actually an authorization failure. Check the binding-mismatch case
    // FIRST and emit the canonical SESSION_TOKEN_MISMATCH envelope (#2912 —
    // unified shape across all call sites via buildSessionTokenMismatchPayload).
    if (msg.sessionId && client.boundSessionId && client.boundSessionId !== msg.sessionId) {
      log.info(`input rejected: session-token mismatch sessionId=${msg.sessionId} boundSessionId=${client.boundSessionId} client=${client.id}`)
      ctx.transport.send(ws, {
        type: 'session_error',
        ...buildSessionTokenMismatchPayload({
          sessionManager: ctx.sessions.sessionManager,
          boundSessionId: client.boundSessionId,
        }),
      })
      return
    }
    if (msg.sessionId) {
      log.info(`input dropped: session not found sessionId=${msg.sessionId} client=${client.id} (likely stale ID after daemon restart — see #4935)`)
      ctx.transport.send(ws, {
        type: 'session_error',
        code: 'SESSION_NOT_FOUND',
        message: `Session not found: ${msg.sessionId}`,
        attemptedSessionId: msg.sessionId,
      })
    } else {
      log.info(`input dropped: no active session client=${client.id}`)
      sendSessionError(ws, ctx, 'No active session')
    }
    return
  }

  // Only negotiated clients receive the new acknowledgement/dedup behavior.
  // An explicit context envelope also opts in by construction. This keeps the
  // observable plain-input behavior unchanged for deployed older clients.
  const supportsInputAck = !!msg.context
    || client.clientCapabilities?.has?.('input_context_v1') === true

  // Retransmissions keep the admission identity even when an earlier guard refuses
  // them. Only a new request (including a released retry-safe refusal) allocates.
  const retained = getInputDedupRecords(ctx).get(targetSessionId)?.get(msg.clientMessageId)
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now()
  const retainedRecord = retained && !retained.released && now <= retained.tombstoneExpiresAt &&
    retained.ownerKey === inputOwnerKey(client) ? retained : null
  let attempt = retainedRecord?.attempt
  function getAttempt() {
    if (retainedRecord) return retainedRecord.attempt
    if (attempt === undefined) {
      attempt = allocateInputAttempt(entry.session, ctx.sessions.sessionManager.getHistory?.(targetSessionId) ?? [], () => {
        Promise.resolve(ctx.sessions.sessionManager._flushPersistOrWarn?.(targetSessionId)).then((saved) => {
          if (saved === false) log.warn('Input attempt reservation could not be persisted; input continues with restart identity unconfirmed.')
        }, (err) => log.warn(`Input attempt reservation could not be persisted: ${err?.message || err}`))
      })
    }
    return attempt
  }

  if (attachments?.length) {
    const err = validateAttachments(attachments)
    if (err) {
      sendSessionError(ws, ctx, `Invalid attachment: ${err}`)
      if (supportsInputAck) {
        sendInputRejectionAck(ws, ctx, targetSessionId, msg, 'invalid_attachment', `Invalid attachment: ${err}`, getAttempt())
      }
      return
    }
  }

  // Resolve file_ref attachments to actual file content
  if (attachments?.length) {
    attachments = resolveFileRefAttachments(attachments, entry.cwd)
  }

  let preparedContext
  const attachmentsWithoutContext = attachments
  if (msg.context) {
    const parsedContext = InputContextEnvelopeSchema.safeParse(msg.context)
    if (!parsedContext.success) {
      const record = isWellFormedClientMessageId(msg.clientMessageId)
        ? {
            sessionId: targetSessionId,
            attempt: getAttempt(),
            clientMessageId: msg.clientMessageId,
            contextItemIds: null,
            status: 'rejected',
            delivery: 'not_dispatched',
          }
        : null
      sendInputAck(ws, ctx, record, { reason: 'invalid_context', message: 'The selected context envelope is invalid.' })
      return
    }
    try {
      preparedContext = prepareInputContext(text?.trim() || '', attachments, parsedContext.data)
      attachments = preparedContext.attachments
    } catch (err) {
      if (!(err instanceof InputContextError)) throw err
      if (isWellFormedClientMessageId(msg.clientMessageId)) {
        sendInputAck(ws, ctx, {
          sessionId: targetSessionId,
          attempt: getAttempt(),
          clientMessageId: msg.clientMessageId,
          contextItemIds: null,
          status: 'rejected',
          delivery: 'not_dispatched',
        }, { reason: err.reason, message: err.message })
      }
      return
    }
    const attachmentError = validateAttachments(attachments)
    if (attachmentError) {
      if (isWellFormedClientMessageId(msg.clientMessageId)) {
        sendInputAck(ws, ctx, {
          sessionId: targetSessionId,
          attempt: getAttempt(),
          clientMessageId: msg.clientMessageId,
          contextItemIds: null,
          status: 'rejected',
          delivery: 'not_dispatched',
        }, { reason: 'invalid_context_attachment', message: `Invalid context attachment: ${attachmentError}` })
      }
      return
    }
  }

  if ((!text || !text.trim()) && !attachments?.length && !msg.context?.items?.length) return
  attempt = getAttempt()
  const trimmed = text?.trim() || ''
  const attCount = attachments?.length || 0
  const directAttachmentCount = attachmentsWithoutContext?.length || 0
  const contextCount = preparedContext?.context.items.length || 0
  log.debug(`Message from client=${client.id} sessionId=${targetSessionId} messageId=${msg.clientMessageId || 'none'} textLength=${text?.length || 0} attachmentCount=${attCount}`)

  // #4733 — wire-arrival fingerprint. Logs the byte/codepoint/whitespace
  // shape of the inbound `data` so a corrupted-text reproduction can be
  // localized to the dashboard boundary vs the server's PTY write path
  // by correlating against the `writePtyText (msg=… codePoints=… bytes=…)`
  // line in `claude-tui-session.js`. No content is logged — only counts —
  // so this stays safe to enable when the env flag is set.
  //
  // Concretely, the original #4733 repro showed `writePtyText … codePoints=332`
  // for a message the user intended at ~360 chars with ~24 spaces missing.
  // Without an inbound-side counter we cannot tell whether the 28-codepoint
  // delta was stripped before the WS arrived, in `trim()` (leading/trailing
  // only, max +2 codepoints), in the evaluator rewrite path (#3635), or by
  // the throttle. The four counts here pin which boundary stripped them.
  //
  // Gated behind `CHROXY_LOG_WIRE_FINGERPRINT=1` so it stays off by default
  // — the input handler is the hot path for every typed/pasted user message
  // and an unconditional info-level log line per message is too noisy for
  // production user logs. Flip the env var when actively investigating
  // #4733 (or any future "text stripped between dashboard and PTY" report).
  if (process.env.CHROXY_LOG_WIRE_FINGERPRINT === '1' && typeof text === 'string' && text.length > 0) {
    // Strip a SINGLE trailing newline (CR, LF, or CRLF) before fingerprinting
    // so counts line up with `_writePtyTextThrottled` in claude-tui-session.js,
    // which strips one trailing newline before the bracketed-paste body. Shift+
    // Enter ends multi-line dashboard drafts with a trailing \n; counting it
    // here would inflate `codePoints`/`wsTotal` by 1 (or 2 for \r\n) and skew
    // the dashboard-vs-PTY boundary correlation by the same amount.
    let fp = text
    if (fp.endsWith('\r\n')) fp = fp.slice(0, -2)
    else if (fp.endsWith('\n') || fp.endsWith('\r')) fp = fp.slice(0, -1)
    const bytes = Buffer.byteLength(fp, 'utf8')
    const codePoints = [...fp].length
    // Counts ALL interior whitespace runs as one-per-run AND total chars
    // separately — the run count survives a "double-space collapsed to
    // single" bug (each run keeps at least one char) while the total
    // catches "all interior spaces stripped" (run count → 0, total → 0).
    let whitespaceTotal = 0
    let whitespaceRuns = 0
    let maxWordLen = 0
    let currWordLen = 0
    let inWhitespace = false
    for (const ch of fp) {
      if (/\s/.test(ch)) {
        whitespaceTotal += 1
        if (!inWhitespace) whitespaceRuns += 1
        inWhitespace = true
        if (currWordLen > maxWordLen) maxWordLen = currWordLen
        currWordLen = 0
      } else {
        inWhitespace = false
        currWordLen += 1
      }
    }
    if (currWordLen > maxWordLen) maxWordLen = currWordLen
    log.info(`input wire-fingerprint (client=${client.id} session=${targetSessionId} bytes=${bytes} codePoints=${codePoints} wsTotal=${whitespaceTotal} wsRuns=${whitespaceRuns} maxWordLen=${maxWordLen}) (#4733)`)
  }

  if (ctx.sessions.sessionManager.isBudgetPaused(targetSessionId)) {
    // A budget-paused rejection is still a person typing (#8301): the reservation
    // site below is never reached, so record the intent here.
    ctx.sessions.sessionManager?.recordUserIntent?.(targetSessionId)
    sendSessionError(ws, ctx, 'Session is paused — cost budget exceeded. Use "Resume Budget" to continue.')
    if (supportsInputAck) {
      sendInputRejectionAck(ws, ctx, targetSessionId, msg, 'budget_paused', 'The input was not dispatched because the session budget is paused.', attempt)
    }
    return
  }

  // Input conflict: reject if session is already processing input from a different client
  if (entry.session.isRunning) {
    const primaryClientId = ctx.transport.getPrimary(targetSessionId)
    if (primaryClientId && primaryClientId !== client.id) {
      ctx.transport.send(ws, buildInputConflictError(targetSessionId, msg.clientMessageId))
      if (supportsInputAck) {
        sendInputRejectionAck(ws, ctx, targetSessionId, msg, 'input_conflict', INPUT_CONFLICT_CROSS_DEVICE_MESSAGE, attempt)
      }
      return
    }
  }

  const reservation = supportsInputAck
    ? reserveInputRequest(ctx, targetSessionId, msg, client)
    : { record: null, duplicate: false }
  if (reservation.foreign) {
    sendInputRejectionAck(ws, ctx, targetSessionId, msg, 'payload_mismatch',
      'This clientMessageId is already in use. Generate a new id.', attempt)
    return
  }
  if (reservation.mismatch) {
    sendInputAck(ws, ctx, {
      ...reservation.record,
      status: 'rejected',
      delivery: 'not_dispatched',
    }, {
      reason: 'payload_mismatch',
      message: 'This clientMessageId was already used for a different input payload. Generate a new id.',
    })
    return
  }
  if (reservation.expired) {
    sendInputAck(ws, ctx, {
      ...reservation.record,
      status: 'expired',
      delivery: 'not_dispatched',
    }, {
      reason: 'dedup_expired',
      message: 'The server retention window expired for this input id; delivery is uncertain and it was not submitted again.',
    })
    return
  }
  if (reservation.duplicate) {
    const accepted = reservation.record.delivery === 'dispatch_started' ||
      reservation.record.delivery === 'queued' ||
      reservation.record.delivery === 'evaluation_held' ||
      // #9912: an applied typed `/model` (accepted, and nothing to dispatch).
      (reservation.record.status === 'accepted' && reservation.record.delivery === 'not_dispatched')
    if (accepted) {
      sendInputAck(ws, ctx, { ...reservation.record, status: 'duplicate' })
    } else {
      sendInputAck(ws, ctx, reservation.record, {
        status: 'uncertain',
        delivery: 'unknown',
        reason: 'delivery_uncertain',
        message: 'This input id is still retained, but provider admission has not been confirmed. It was not submitted again.',
      })
    }
    return
  }
  if (reservation.capacity) {
    sendInputAck(ws, ctx, {
      sessionId: targetSessionId,
      attempt,
      clientMessageId: msg.clientMessageId,
      contextItemIds: null,
      status: 'rejected',
      delivery: 'not_dispatched',
    }, {
      reason: 'dedup_capacity',
      message: 'The input deduplication window is full; wait for retained entries to expire before submitting.',
    })
    return
  }
  const inputRecord = reservation.record
  if (inputRecord) inputRecord.attempt = attempt

  // #8301 / #8329: a person just typed into this session. Record the INTENT here,
  // once the input is a NEW one (the empty-input return and the duplicate /
  // payload_mismatch / expired / capacity rejections above have already run), so a
  // client's retransmit of input sent before a Stop cannot undo that Stop. Nothing
  // between receipt and this line awaits, so it still lands before any dispatch or
  // admission wait: input sent BEFORE a Stop cannot be admitted after it and
  // silently undo it. A context-only send counts. A budget-paused rejection
  // records at its own return above.
  ctx.sessions.sessionManager?.recordUserIntent?.(targetSessionId)

  // #3666 — hoist the per-session evaluator-await lock check above the
  // routing logic so trivial-skip-path messages also reject during an
  // in-flight evaluator round-trip. Without this, a fast trivial draft
  // (short ack, configured skip pattern, or evaluator-disabled session)
  // can sneak through to record+send while a slower non-trivial draft
  // is still awaiting the evaluator on the same session — history
  // insertion order then doesn't match arrival order. Same input_conflict
  // category as the existing pre-await check; rejection (not queueing)
  // matches the #3636 design.
  const _pendingAwaits = _getEvaluatorAwaits(ctx)
  if (_pendingAwaits.has(targetSessionId)) {
    ctx.transport.send(ws, buildInputConflictError(
      targetSessionId,
      msg.clientMessageId,
      'Session is already evaluating a previous draft. Wait for it to finish or interrupt first.',
    ))
    if (inputRecord) {
      sendInputAck(ws, ctx, inputRecord, {
        status: 'rejected',
        delivery: 'not_dispatched',
        reason: 'input_conflict',
        message: 'Session is already evaluating a previous draft. The input was not dispatched.',
      })
    }
    releaseInputRequest(ctx, inputRecord)
    return
  }

  // #9912: `/model <id>` in a session that runs Claude Code. Left alone, Claude
  // Code switches the model for that one reply ("Set model to ... for this
  // session only") and the next turn starts on the session's model again, with
  // the header never moving. It is applied to the SESSION here, through the same
  // decision `set_model` takes, and nothing is sent: no evaluator, no
  // checkpoint, no turn. A refusal says why and is retry-safe.
  if (handleTypedModelCommand(ws, client, msg, ctx, {
    entry, sessionId: targetSessionId, text: trimmed, inputRecord,
    attachmentCount: attCount, contextCount,
  })) return

  // #9695: a provider that cannot take attachments refuses the send here, before
  // the checkpoint, the evaluator and any history entry. Selected context that
  // carries an image or file counts: it reaches the provider as an attachment.
  if (attachments?.length && providerRefusesAttachments(entry)) {
    // Clients without input-ack support get only the session_error below; that
    // is the whole refusal for them. Ack-capable clients get both.
    const message = 'This provider does not support attachments.'
    sendSessionError(ws, ctx, message)
    if (inputRecord) {
      sendInputAck(ws, ctx, inputRecord, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'unsupported_attachments', message,
      })
      releaseInputRequest(ctx, inputRecord)
    }
    return
  }

  if (entry.session.resumeSessionId) {
    ctx.services.checkpointManager.createCheckpoint({
      sessionId: targetSessionId,
      resumeSessionId: entry.session.resumeSessionId,
      cwd: entry.cwd,
      entry,
      description: trimmed.slice(0, 100),
      messageCount: ctx.sessions.sessionManager.getHistoryCount(targetSessionId),
      // #6766: capture the fork boundary (last assistant transcript UUID of the
      // turn that just ended) so restoring this pre-turn checkpoint can truncate
      // the conversation to here. Undefined on providers that don't track it.
      boundaryMessageId: entry.session.lastMessageUuid,
      isAuthorized: authorizedFor(ctx, client),
    }).catch((err) => log.warn(`Auto-checkpoint failed: ${err.message}`))
  }
  // Adopt the sender's clientMessageId if present and well-formed; otherwise
  // generate one. Same ID is stored in history and emitted in the live-echo
  // broadcast so any reconnecting client can match rehydrated entries
  // against their optimistic/echo copies (issue #2902).
  const messageId = resolveUserInputId(msg.clientMessageId)

  // #3635 + #3636 merged: record-after-evaluator AND rejection-safe.
  //
  // #3635 — the auto-evaluator (#3186) can rewrite a draft before
  // forwarding. Historically we recorded the ORIGINAL draft to history
  // before awaiting the evaluator, so replayed history showed the
  // user's original text against an assistant response that answered
  // the rewrite (confusing divergence). Decision: record what was
  // actually forwarded on rewrite, original on forward/clarify/skip/
  // fail-open.
  //
  // #3636 — the auto-evaluator hook also added rejection paths
  // (pending-evaluator guard, post-await input_conflict re-check) that
  // return without forwarding. Recording before those checks would
  // produce phantom history entries — appears in replay/reconnect
  // history but was neither forwarded nor broadcast.
  //
  // Resolution: defer recording until a success boundary (clarify path
  // OR forward boundary), recording the text that was actually used.
  // Rejection paths return without calling recordHistoryEntry().
  // touchActivity moves with it so a rejected message doesn't bump the
  // session's activity timestamp.
  let _historyRecorded = false
  function recordHistoryEntry(text) {
    if (_historyRecorded) return
    _historyRecorded = true
    ctx.sessions.sessionManager.recordUserInput(
      targetSessionId,
      buildHistoryText(text, directAttachmentCount, contextCount),
      messageId,
      { attempt },
    )
    ctx.sessions.sessionManager.touchActivity(targetSessionId)
  }

  // #3186 — auto-evaluation hook. Gates message forwarding on a per-session
  // promptEvaluator toggle. Skips evaluation for trivial drafts (acks, short
  // replies) that wouldn't benefit from a round-trip. Verdict routing:
  //   - forward → original message goes through unchanged
  //   - rewrite → broadcast evaluator_rewrite, forward the rewritten text
  //   - clarify → broadcast evaluator_clarify, do NOT forward (wait for
  //               follow-up). Capped at MAX_EVALUATOR_ITERATIONS clarify
  //               cycles — the next message force-forwards.
  // Fail-open: any evaluator error is logged and the original message is
  // forwarded so a key-missing or upstream outage never blocks the user.
  //
  // #3639: per-session promptEvaluatorSkipPattern overrides the server-wide
  // `ctx.services.config.promptEvaluatorSkipPattern` when set, falling back to the
  // global default (#3187) when null. Mirrors how `entry.session.promptEvaluator`
  // (the toggle) is also per-session — the skip pattern shouldn't be the
  // odd one out forced through global config.
  let textToSend = trimmed
  // The skip decision is awaited (a configured pattern is matched off the event
  // loop), so the per-session lock is taken BEFORE that await: otherwise a second
  // input arriving in the gap passes the entry check above and either overtakes
  // this one or reaches the evaluator concurrently. The placeholder is replaced by
  // the evaluator promise below, or released on the skip / cap / error paths.
  let skipLock = null
  let skipDecision = true
  // The default (synchronous) rules decide first: a trivial ack never waits and
  // never takes the lock. Only a draft that a configured pattern must still judge,
  // or that the evaluator will run on, holds it.
  if (entry.session.promptEvaluator === true && trimmed.length > 0 && !shouldSkipEvaluator(trimmed)) {
    skipLock = Promise.resolve()
    _pendingAwaits.set(targetSessionId, skipLock)
    try {
      skipDecision = await shouldSkipEvaluatorAsync(trimmed, _resolveSkipConfig(entry, ctx), undefined, String(client.id))
    } catch (err) {
      log.warn(`Skip-pattern check failed: ${err?.message || err}; evaluating the draft`)
      skipDecision = false
    }
  }
  const releaseSkipLock = () => {
    if (skipLock && _pendingAwaits.get(targetSessionId) === skipLock) _pendingAwaits.delete(targetSessionId)
  }
  // The skip decision was a wait: the connection may have lost its credential
  // meanwhile. Nothing below (skip dispatch, cap force-forward, evaluator) runs
  // for it.
  if (skipLock) {
    let authorized = false
    try {
      authorized = stillAuthorized(authorizedFor(ctx, client))
    } finally {
      // Released on a refusal AND if the check itself throws.
      if (!authorized) {
        releaseSkipLock()
        releaseInputRequest(ctx, inputRecord)
      }
    }
    if (!authorized) return
  }
  if (skipLock && skipDecision) releaseSkipLock()
  if (skipLock && !skipDecision) {
    const counters = _getEvaluatorIterations(ctx)
    const currentIteration = (counters.get(targetSessionId) || 0) + 1

    if (currentIteration > MAX_EVALUATOR_ITERATIONS) {
      // Cap fired — force-forward and reset for the next cycle so the
      // session isn't permanently locked out of evaluator gating.
      log.warn(`Evaluator iteration cap hit for session ${targetSessionId}; force-forwarding draft`)
      counters.delete(targetSessionId)
      releaseSkipLock()
    } else {
      // #3636 — per-session serialization. Reject (don't queue) a second
      // concurrent draft for the same session while an evaluator round-trip
      // is in flight. The check at function entry (#3666) rejects messages
      // arriving while the lock is held, and the lock is held from before the
      // skip decision is awaited, so it is ours here: we replace the
      // placeholder with the evaluator promise.
      const pending = _pendingAwaits

      const evaluator = typeof ctx.evaluateDraft === 'function' ? ctx.evaluateDraft : defaultEvaluateDraft
      let result
      const evalPromise = (async () => {
        try {
          return await evaluator({ draft: trimmed, cwd: entry.cwd, storedApiKey: usesStoredClaudeApiKey(entry) })
        } catch (err) {
          // Fail-open: logged-then-forwarded keeps the user moving when
          // ANTHROPIC_API_KEY is missing or the upstream is down.
          log.warn(`Auto-evaluator failed (${err?.code || 'UNKNOWN'}): ${err?.message || err}; forwarding original draft`)
          return null
        }
      })()
      pending.set(targetSessionId, evalPromise)
      try {
        result = await evalPromise
      } finally {
        // Always release the lock — even on rewrite/clarify/forward paths
        // and on fail-open. Without this, a single failed evaluator call
        // would permanently block all future input on the session.
        if (pending.get(targetSessionId) === evalPromise) {
          pending.delete(targetSessionId)
        }
      }

      // The connection may have ended (credential revoked / expired) while the
      // evaluator was running. Nothing below may dispatch, record or broadcast
      // on its behalf.
      let authorizedAfterEvaluator = false
      try {
        authorizedAfterEvaluator = stillAuthorized(authorizedFor(ctx, client))
      } finally {
        // Released on a refusal AND if the check itself throws.
        if (!authorizedAfterEvaluator) releaseInputRequest(ctx, inputRecord)
      }
      if (!authorizedAfterEvaluator) return

      // #3636 — re-check input_conflict after the await. State may have
      // flipped during the round-trip (e.g. another path started the
      // session). Without this, the rewritten/forward draft would race
      // ahead of the now-busy session and produce out-of-order sends.
      if (entry.session.isRunning) {
        const primaryClientId = ctx.transport.getPrimary(targetSessionId)
        if (primaryClientId && primaryClientId !== client.id) {
          ctx.transport.send(ws, buildInputConflictError(targetSessionId, msg.clientMessageId))
          if (inputRecord) {
            sendInputAck(ws, ctx, inputRecord, {
              status: 'rejected',
              delivery: 'not_dispatched',
              reason: 'input_conflict',
              message: 'Another client took control while the draft was being evaluated. The input was not dispatched.',
            })
          }
          releaseInputRequest(ctx, inputRecord)
          return
        }
      }

      if (result?.verdict === 'rewrite' && typeof result.rewritten === 'string' && result.rewritten.trim()) {
        counters.delete(targetSessionId)
        const evaluatorIterationId = randomUUID()
        ctx.transport.broadcastToSession(targetSessionId, {
          type: 'evaluator_rewrite',
          sessionId: targetSessionId,
          originalDraft: trimmed,
          rewritten: result.rewritten,
          reasoning: result.reasoning || '',
          evaluatorIterationId,
        })
        textToSend = result.rewritten
      } else if (result?.verdict === 'clarify' && typeof result.clarification === 'string' && result.clarification.trim()) {
        // Clarify path: hold the message, surface the question, increment
        // the counter. The user's NEXT input will be evaluated against the
        // same counter — once it reaches MAX_EVALUATOR_ITERATIONS+1 we cap.
        counters.set(targetSessionId, currentIteration)
        const evaluatorIterationId = randomUUID()
        // #3636: record the draft in history NOW (clarify path is a
        // legitimate persisted entry, not a rejection) so the dashboard
        // sees the draft + the clarification on replay.
        // #3635: record the ORIGINAL draft (not a rewrite) — the
        // dashboard renders the clarify card alongside what the user
        // typed, so the user's intent IS reflected by `trimmed`.
        recordHistoryEntry(trimmed)
        // Held input still claims primary before peers receive its echo.
        ctx.transport.updatePrimary(targetSessionId, client.id)
        echoUserInput(ctx, client, targetSessionId, { text: trimmed, messageId, attempt })
        ctx.transport.broadcastToSession(targetSessionId, {
          type: 'evaluator_clarify',
          sessionId: targetSessionId,
          messageId,
          attempt,
          originalDraft: trimmed,
          clarification: result.clarification,
          reasoning: result.reasoning || '',
          evaluatorIterationId,
          evaluatorIteration: currentIteration,
        })
        if (inputRecord) {
          inputRecord.status = 'accepted'
          inputRecord.delivery = 'evaluation_held'
          inputRecord.acceptedAt = typeof ctx.now === 'function' ? ctx.now() : Date.now()
          sendInputAck(ws, ctx, inputRecord)
        }
        return
      } else {
        // forward verdict (or unrecognised result) — drop the iteration
        // counter so a clarify-then-forward sequence resets cleanly.
        counters.delete(targetSessionId)
      }
    }
  }

  // #3636: prepare history for the forward boundary. All earlier
  // rejection paths (input_conflict pre-await, pending-evaluator guard,
  // post-await re-check) returned without recording. The clarify path
  // already recorded above before its own return.
  // #3635: record what was actually forwarded — `textToSend` is the
  // rewritten string on the rewrite verdict, the original `trimmed`
  // draft on every other path (forward, skip-heuristic, fail-open,
  // cap-bypass).
  // #5313 (WP-1.3): sendMessage is fire-and-forget. If a provider's
  // sendMessage returns a rejecting promise, an unhandled rejection escapes
  // to process-level unhandledRejection → process.exit(1), crashing EVERY
  // session in the daemon over a single per-session send fault. Capture the
  // return and, if thenable, attach a .catch that logs and swallows — real
  // delivery failures still surface to the client via the provider's 'error'
  // event. Mirrors the start() guard in session-manager.js createSession.
  // #5936: forward the resolved clientMessageId so that if this send lands
  // mid-turn and the provider queues it (BaseSession `_outgoingQueue`), the
  // `message_queued` mirror carries the id the sender's optimistic copy uses —
  // letting that client reconcile its queued bubble. Providers that send
  // immediately ignore the extra option.
  //
  // #8866: a session continued from the archive as a NEW thread owes the model
  // the archived transcript with its first message. It is claimed here, after
  // every rejection path above, merged into the text through the same
  // `prepareInputContext` envelope a client-selected context takes, and kept OUT
  // of `contextCount` (history shows what the user typed) and of the
  // `sendOptions.context` below (that stays "what the user selected"; an adapter
  // that refuses selected context, like BYOK with attachments, is unaffected).
  // It is consumed when the provider ADMITS the input, and also when admission
  // is UNCERTAIN (re-sending the transcript twice is worse than losing it once);
  // a definite rejection, a throw or a send that settles with no outcome at all
  // (#10114: nothing was written) returns it to pending. While a claim is
  // unresolved a second input is REFUSED, so nothing can become the first
  // delivered input without the transcript. The claim is observed through an
  // admission callback passed whenever a seed is claimed, separately from the
  // client-ack bookkeeping, so a client without input acks is covered too.
  // #10103: the seed goes with the input that is WRITTEN first. A provider that
  // queues this input instead (busy, or still starting) holds it as the user's own
  // text and the claim is returned at once; when the item leaves the queue its
  // flush claims the seed again (BaseSession `_queuedPrompt` / `_dispatchPrompt`,
  // via `sendOptions.continuationSeed`).
  // #10116: all of this is `sendWithContinuationSeed` (continuation-seed-send.js),
  // the one claim-and-attach path every input route uses: this handler, TurnDriver
  // turns and daemon wakes alike.
  const sm = ctx.sessions.sessionManager
  const selectedContext = preparedContext?.context
  const buildDispatchText = (seedItem) => {
    const dispatchContext = seedItem
      ? { version: 1, items: [seedItem, ...(selectedContext?.items || [])] }
      : selectedContext
    return dispatchContext
      ? prepareInputContext(textToSend, attachmentsWithoutContext, dispatchContext).text
      : textToSend
  }
  let sendResult
  let admissionFinal = false
  // #10088: a `queued` acknowledgement is not the final outcome. The send leaves
  // the queue and calls `sendMessage` again with these same options, and that
  // second pass reports its own admission. A client that follows it is sent that as
  // a second acknowledgement: a definite rejection (retry-safe when the provider says
  // so), which marks the bubble it already shows "Not sent" with the text still on
  // screen, or `accepted` / `dispatch_started` when it ran, or `uncertain`. The
  // composer's draft was released at `queued`; recovery is from the transcript. One
  // final outcome per id; another `queued` proves nothing and is ignored.
  let awaitingQueuedOutcome = false
  // A client built before `queued_outcome_v1` discards its recovery snapshot at `queued`, so
  // a rejection after it would only remove the bubble with nothing to offer back. It keeps
  // today's contract: `queued` is final and no acknowledgement follows. The server-side
  // truth (history mark, released id) is the same for every client.
  const queuedOutcomeAcks = client.clientCapabilities?.has?.('queued_outcome_v1') === true
  let forwardedEffectsCommitted = false
  const commitForwardedEffects = () => {
    if (forwardedEffectsCommitted) return
    forwardedEffectsCommitted = true
    recordHistoryEntry(textToSend)
    ctx.transport.updatePrimary(targetSessionId, client.id)
    echoUserInput(ctx, client, targetSessionId, { text: trimmed, messageId, attempt })
  }
  const onInputAdmission = (admission) => {
    if (!inputRecord || !admission || typeof admission !== 'object') return
    if (admissionFinal && !awaitingQueuedOutcome) return
    const status = admission.status
    const delivery = admission.delivery
    const accepted = (status === 'accepted' && delivery === 'dispatch_started') ||
      (status === 'queued' && delivery === 'queued')
    const rejected = status === 'rejected' && delivery === 'not_dispatched'
    const uncertain = status === 'uncertain' && delivery === 'unknown'
    if (!accepted && !rejected && !uncertain) return
    const afterQueued = awaitingQueuedOutcome
    if (awaitingQueuedOutcome) {
      if (accepted && status === 'queued') return
      // A post-queue `uncertain` is the final outcome for a client that follows it; one
      // that does not has `queued` as its last word. Either way the wait ends here, so a
      // `rejected` that follows it is ignored for both (#10095).
      awaitingQueuedOutcome = false
    } else if (status === 'queued') {
      awaitingQueuedOutcome = true
    }

    admissionFinal = true
    inputRecord.status = status
    inputRecord.delivery = delivery
    if (rejected && afterQueued) {
      // Its user message was recorded and shown to every other device when it was queued.
      // It will not run: mark it not sent so a replay agrees and the resend is not a duplicate.
      sm.markUserInputNotSent?.(targetSessionId, messageId, 'refused', attempt)
    }
    if (accepted) {
      inputRecord.acceptedAt = typeof ctx.now === 'function' ? ctx.now() : Date.now()
      sendInputAck(ws, ctx, inputRecord, afterQueued ? { afterQueued: true } : {}, { deliver: !afterQueued || queuedOutcomeAcks })
      if (afterQueued && !queuedOutcomeAcks) return
      commitForwardedEffects()
      return
    }

    if (uncertain) {
      // A lost native acknowledgement is terminal uncertainty, not definite
      // dispatch. Retain the reservation so the same id cannot be retried.
      sendInputAck(ws, ctx, inputRecord, {
        ...(afterQueued ? { afterQueued: true } : {}),
        retrySafe: false,
        reason: typeof admission.reason === 'string' ? admission.reason : 'provider_admission_uncertain',
        message: typeof admission.message === 'string'
          ? admission.message
          : 'Provider admission is uncertain; inspect the original session before explicitly resending.',
      }, { deliver: !afterQueued || queuedOutcomeAcks })
      // #10093: the input may have run, and its answer may still arrive: record it and show it to
      // the other devices, or a replay would show the answer without its question.
      commitForwardedEffects()
      return
    }

    sendInputAck(ws, ctx, inputRecord, {
      ...(afterQueued ? { afterQueued: true } : {}),
      status: 'rejected',
      delivery: 'not_dispatched',
      retrySafe: admission.retrySafe === true,
      reason: typeof admission.reason === 'string' ? admission.reason : 'provider_rejected',
      message: typeof admission.message === 'string'
        ? admission.message
        : 'The provider rejected the input before admission.',
    }, { deliver: !afterQueued || queuedOutcomeAcks })
    releaseInputRequest(ctx, inputRecord)
  }
  let sent
  let recordError = null
  try {
    sent = await sendWithContinuationSeed({
      sessionManager: sm,
      sessionId: targetSessionId,
      session: entry.session,
      text: textToSend,
      buildText: buildDispatchText,
      canDispatch: () => {
        if (sm.getSession?.(targetSessionId)?.session !== entry.session || sm.isBudgetPaused(targetSessionId)) return false
        const primary = ctx.transport.getPrimary(targetSessionId)
        return !entry.session.isRunning || !primary || primary === client.id
      },
      attachments,
      // Older clients have no correlated admission contract. Preserve their
      // established fire-and-forget history, primary, and peer-echo behavior, and
      // record the question before the provider can answer it.
      onSent: () => {
        if (inputRecord) return
        try { commitForwardedEffects() } catch (err) { recordError = err }
      },
      sendOptions: {
        isVoice: !!msg.isVoice,
        clientMessageId: messageId,
        attempt,
        ...(inputRecord ? { onInputAdmission } : {}),
        ...(preparedContext?.context ? { context: preparedContext.context } : {}),
        isAuthorized: authorizedFor(ctx, client),
      },
    })
  } catch (err) {
    if (inputRecord && !admissionFinal && thrownBeforeDispatch(err)) {
      // Building the text to write failed: nothing reached the provider.
      inputRecord.status = 'rejected'
      inputRecord.delivery = 'not_dispatched'
      sendInputAck(ws, ctx, inputRecord, {
        status: 'rejected',
        delivery: 'not_dispatched',
        retrySafe: true,
        reason: 'dispatch_build_failed',
        message: 'The input could not be prepared for sending, so nothing was sent.',
      })
      releaseInputRequest(ctx, inputRecord)
    } else if (inputRecord && !admissionFinal) {
      inputRecord.status = 'uncertain'
      inputRecord.delivery = 'unknown'
      sendInputAck(ws, ctx, inputRecord, {
        reason: 'dispatch_threw',
        message: 'Provider dispatch failed synchronously; acceptance is uncertain and the server will not retry automatically.',
      })
    }
    throw err
  }
  if (sent.refused) {
    const { reason, message } = sent.refused
    // The dashboard restores the draft from a retry-safe rejection but does not
    // render the ack's message, so the refusal is ALSO a session error (the same
    // pairing the budget-paused rejection uses) for the user to read.
    sendSessionError(ws, ctx, message)
    if (inputRecord) {
      sendInputAck(ws, ctx, inputRecord, {
        status: 'rejected',
        delivery: 'not_dispatched',
        retrySafe: true,
        reason,
        message,
      })
      releaseInputRequest(ctx, inputRecord)
    }
    return
  }
  sendResult = sent.result
  if (sendResult && typeof sendResult.catch === 'function') {
    sendResult.catch((err) => {
      const message = err?.message || String(err)
      log.error(`sendMessage rejected for session ${targetSessionId}: ${message}${err?.stack ? '\n' + err.stack : ''}`)
    })
  }

  if (inputRecord && !admissionFinal) {
    inputRecord.status = 'uncertain'
    inputRecord.delivery = 'unknown'
    sendInputAck(ws, ctx, inputRecord, {
      reason: 'admission_pending',
      message: 'The provider has not confirmed admission yet. The server will not retry automatically.',
    })
  }
  if (recordError) throw recordError
}

function handleInterrupt(ws, client, msg, ctx) {
  // Principal branch: explicit sessionId through principalMaySee, never the host path.
  if (isPrincipalClient(client)) return refusePrincipalHandler(ws, client, msg, ctx, 'drive')
  const interruptSessionId = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  if (entry) {
    log.info(`Interrupt from ${client.id} to session ${interruptSessionId}`)
    // #8301: a user Stop ends daemon wakes for this session until they next type.
    ctx.sessions.sessionManager?.recordUserInterrupt?.(interruptSessionId)
    // #8374/#8430: record that the USER stopped this turn, before the abort
    // resolves any open prompt (a failed turn aborts the same controller).
    entry.session.markUserStopInFlight?.()
    // #9241: and for the stop-before-reply marker, which is separate on purpose.
    entry.session.markStopRequested?.()
    entry.session.interrupt()
    return
  }
  // #4935 — same visibility fix as handleInput for the silent post-restart
  // wedge. An interrupt addressed to a stale session ID used to drop on the
  // floor with no log line and no client-side error. Surface both so the
  // dashboard can clear stale state and the operator can grep chroxy.log.
  //
  // IMPORTANT (Copilot review #4979): like handleInput, resolveSession() can
  // return null for binding mismatches as well as truly-missing sessions.
  // Disambiguate before emitting so a binding mismatch surfaces as the
  // canonical SESSION_TOKEN_MISMATCH envelope rather than being mislabelled
  // as a stale-ID drop.
  if (msg.sessionId && client.boundSessionId && client.boundSessionId !== msg.sessionId) {
    log.info(`interrupt rejected: session-token mismatch sessionId=${msg.sessionId} boundSessionId=${client.boundSessionId} client=${client.id}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }
  if (msg.sessionId) {
    log.info(`interrupt dropped: session not found sessionId=${msg.sessionId} client=${client.id} (likely stale ID after daemon restart — see #4935)`)
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'SESSION_NOT_FOUND',
      message: `Session not found: ${msg.sessionId}`,
      attemptedSessionId: msg.sessionId,
    })
  }
}

/**
 * #5943 (epic #5935): cancel ONE queued send-while-busy follow-up by its
 * `clientMessageId`. Authority mirrors `interrupt` — acting on your OWN bound
 * session, not a privilege escalation — so resolveSession's binding check is the
 * only gate (a pairing-bound client may cancel a queued message in its own
 * session but not another's). Whole-queue cancellation stays on `interrupt`.
 *
 * The session removes the matching `_outgoingQueue` entry and emits
 * `message_dequeued { reason: 'cancelled' }`, which mirrors to every client via
 * the EventNormalizer — so there is no extra reply on success here. A cancel for
 * an id the session does not hold (already flushed, or the daemon restarted and
 * lost its queue) cannot say `cancelled`: the follow-up may have been sent. It is
 * answered with the session's `outgoing_queue_snapshot`, to the REQUESTER only
 * (#9883): the frame the client already reconciles a stale "Queued" bubble from,
 * which says truthfully what the daemon holds and how recent entries left. It
 * names only the session this client just resolved, so the binding check above
 * is the whole gate. Binding/stale-id failures surface the same
 * session_error envelopes as handleInterrupt.
 */
function handleCancelQueued(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  if (entry) {
    // Server-assigned ids are accepted on purpose: the user may dismiss a queued daemon wake.
    const cancelled = entry.session.cancelQueuedMessage(msg.clientMessageId)
    log.info(`cancel_queued ${msg.clientMessageId} from ${client.id} → ${cancelled ? 'removed' : 'no-op (not queued)'}`)
    if (!cancelled) {
      // #9883: the id is not queued, so no `message_dequeued` is coming; tell the
      // requester what the queue holds so its "Queued" badge can settle.
      ctx.transport.sendOutgoingQueueSnapshot(ws, msg.sessionId || client.activeSessionId)
    }
    return
  }
  // Disambiguate a binding mismatch from a truly-missing session, exactly as
  // handleInterrupt does (Copilot review #4979).
  if (msg.sessionId && client.boundSessionId && client.boundSessionId !== msg.sessionId) {
    log.info(`cancel_queued rejected: session-token mismatch sessionId=${msg.sessionId} boundSessionId=${client.boundSessionId} client=${client.id}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }
  if (msg.sessionId) {
    log.info(`cancel_queued dropped: session not found sessionId=${msg.sessionId} client=${client.id}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'SESSION_NOT_FOUND',
      message: `Session not found: ${msg.sessionId}`,
      attemptedSessionId: msg.sessionId,
    })
  }
}

/**
 * #5271 (Control Room Phase 2a): cancel a single in-flight activity node
 * (currently a Task subagent) in a session. Authority mirrors `interrupt` —
 * acting on your own session, NOT a privilege escalation — so resolveSession's
 * standard binding check is the only gate: a pairing-bound client may cancel
 * activity in its OWN bound session but not another's. Whole-turn interruption
 * stays on the `interrupt` message.
 *
 * The session does the work via `cancelActivity(activityId)`, which returns a
 * structured `{ ok, reason }` (never throws). On success the terminal
 * `activity_delta` is broadcast through the existing agent_completed → registry
 * path, so the tree updates live with no extra reply here. Only failures are
 * surfaced to the caller, as a `session_error` (the same envelope interrupt
 * uses for binding/stale-id problems).
 */
async function handleCancelActivity(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    // Disambiguate a binding mismatch from a truly-missing session, exactly as
    // handleInterrupt/handleInput do (Copilot review #4979) — a bound client
    // aiming at another session must see SESSION_TOKEN_MISMATCH, not a stale-id
    // drop.
    if (msg.sessionId && client.boundSessionId && client.boundSessionId !== msg.sessionId) {
      log.info(`cancel_activity rejected: session-token mismatch sessionId=${msg.sessionId} boundSessionId=${client.boundSessionId} client=${client.id}`)
      ctx.transport.send(ws, {
        type: 'session_error',
        ...buildSessionTokenMismatchPayload({
          sessionManager: ctx.sessions.sessionManager,
          boundSessionId: client.boundSessionId,
        }),
      })
      return
    }
    const sid = msg.sessionId || client.activeSessionId
    if (!sid) {
      // No id at all to act on — emit the canonical "No active session"
      // envelope (mirrors handleInput) rather than a misleading
      // "Session not found: undefined" with a null attemptedSessionId.
      log.info(`cancel_activity dropped: no active session client=${client.id}`)
      sendSessionError(ws, ctx, 'No active session')
      return
    }
    log.info(`cancel_activity dropped: session not found sessionId=${sid} client=${client.id}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'SESSION_NOT_FOUND',
      message: `Session not found: ${sid}`,
      attemptedSessionId: sid,
    })
    return
  }

  const session = entry.session
  if (typeof session.cancelActivity !== 'function') {
    // Defensive: every BaseSession defines it (defaulting to not-supported),
    // but guard so a provider that somehow lacks it can't crash the handler.
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'CANCEL_ACTIVITY_FAILED',
      message: 'This session does not support cancelling activity',
      reason: 'not-supported',
      activityId: msg.activityId,
      sessionId: msg.sessionId,
      requestId: msg.requestId,
    })
    return
  }

  const result = await session.cancelActivity(msg.activityId)
  if (!result || result.ok !== true) {
    const reason = (result && result.reason) || 'unknown'
    log.info(`cancel_activity ${msg.activityId} not actioned (${reason}) client=${client.id}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'CANCEL_ACTIVITY_FAILED',
      message: `Could not cancel activity: ${reason}`,
      reason,
      activityId: msg.activityId,
      sessionId: msg.sessionId,
      requestId: msg.requestId,
    })
    return
  }
  // Success: the node's terminal activity_delta (via agent_completed → registry)
  // is still the substantive change, but #5277 also sends an explicit positive
  // ack echoing the activityId + requestId so the dashboard can correlate this
  // specific cancel click to its outcome — the delta alone is uncorrelated and
  // may lag or drop.
  log.info(`cancel_activity ${msg.activityId} actioned by ${client.id}`)
  ctx.transport.send(ws, {
    type: 'cancel_activity_ack',
    activityId: msg.activityId,
    sessionId: msg.sessionId,
    requestId: msg.requestId,
  })
}

function handleResumeBudget(ws, client, msg, ctx) {
  const budgetSessionId = msg.sessionId || client.activeSessionId
  if (!budgetSessionId || !resolveSession(ctx, msg, client)) {
    sendSessionError(ws, ctx, 'No valid session for budget resume')
    return
  }
  // #5752: only un-pause + broadcast `budget_resumed` (which injects a "session
  // resumed" chat note) when the session was actually paused. Always ack the
  // requesting client so the resume control is never a dead button — a click on
  // an already-resumed session (a second client in a shared session, or a stale
  // tap) resolves cleanly with wasPaused:false instead of silence.
  const wasPaused = ctx.sessions.sessionManager.isBudgetPaused(budgetSessionId)
  if (wasPaused) {
    ctx.sessions.sessionManager.resumeBudget(budgetSessionId)
    ctx.transport.broadcastToSession(budgetSessionId, { type: 'budget_resumed', sessionId: budgetSessionId })
    log.info(`Budget resumed for session ${budgetSessionId} by ${client.id}`)
  } else {
    log.info(`resume_budget no-op for session ${budgetSessionId} (not paused) by ${client.id}`)
  }
  ctx.transport.send(ws, {
    type: 'budget_resume_ack',
    sessionId: budgetSessionId,
    wasPaused,
    // Echo requestId for correlation. The inbound ResumeBudgetSchema caps it at
    // 128 (#5752), so the ack always satisfies ServerBudgetResumeAckSchema —
    // same single-enforcement-point pattern as cancel_activity_ack (#5277).
    ...(typeof msg.requestId === 'string' ? { requestId: msg.requestId } : {}),
  })
}

function handleRegisterPushToken(ws, client, msg, ctx) {
  if (!ctx.services.pushManager || typeof msg.token !== 'string') return

  // Pass the client's stable ID as the token owner so PushManager can
  // ref-count ownership for multi-connection scenarios (2026-04-11
  // audit blocker 6 + Copilot review on PR #2806): two clients that
  // register the same token must both be released before the token
  // is actually pruned from the registry. Without ref-counting, the
  // first disconnect would strip the token from the second client's
  // active session.
  // A session-scoped connection registers a destination for ITS session's
  // notifications only; the sink delivers nothing else to it.
  // #9530: a registration made with a durable credential (a paired device's
  // session token, the current primary token) is owned by that credential, so it
  // survives the phone's socket dropping and ends when the credential does. Any
  // other registration is owned by this connection, as before.
  const { ownerId, durable } = pushTokenOwner(client, {
    pairingManager: ctx.services.pairingManager,
    tokenManager: ctx.services.tokenManager,
  })
  const opts = {
    ...(isBoundClient(client) ? { sessionId: client.boundSessionId } : {}),
    ...(durable ? { durable: true } : {}),
  }
  const ok = ctx.services.pushManager.registerToken(
    msg.token,
    ownerId,
    Object.keys(opts).length > 0 ? opts : undefined,
  )
  if (!ok) {
    ctx.transport.send(ws, {
      type: 'push_token_error',
      // Keep the wording close to the actual validator: minimum length
      // plus a blacklist of obvious garbage characters. The check is a
      // heuristic, not a true Expo/FCM format enforcement (found by
      // Copilot review on PR #2806).
      message: 'Push token rejected — token must be at least 20 characters and contain no whitespace, quotes, URL/shell/JSON punctuation',
    })
    return
  }

  // Track which tokens this client registered so _handleClientDeparture
  // can release ownership when they disconnect. Without this, an
  // attacker who authenticated, registered their token, and
  // disconnected would leave their token in the registry forever,
  // continuing to receive every future permission prompt.
  // A durable registration is released by its credential, not by departure.
  if (!durable) {
    if (!client._ownedPushTokens) {
      client._ownedPushTokens = new Set()
    }
    client._ownedPushTokens.add(msg.token)
  }

  // #4587: bump lastSeenAt + platform on the matching per-device entry
  // (if one exists) so the per-device list UI reflects last-connect time
  // rather than last-pref-change time. NO-OPs on devices that have never
  // muted anything — touchDevice deliberately won't create empty entries.
  ctx.services.pushManager.touchDevice(msg.token, client.deviceInfo?.platform || null)
}

/**
 * Notification preferences handlers (#4541).
 *
 * Two message types: get the current prefs snapshot, patch + re-emit. The
 * server shallow-merges the patch over existing prefs (so the UI can send
 * one toggle at a time) and persists the result via PushManager.setPrefs,
 * which atomically writes ~/.chroxy/notification-prefs.json.
 *
 * After a successful set the snapshot is broadcast to every connected
 * client so additional dashboards / mobile sessions stay in lockstep —
 * mirrors the BYOK credentials handler pattern (#4052).
 *
 * Auth posture: any authenticated WS client can call these. chroxy isn't
 * multi-tenant — the user controls their own notification routing. The
 * existing WS auth gate is sufficient.
 */
function handleNotificationPrefsGet(ws, client, msg, ctx) {
  if (!ctx.services.pushManager) {
    sendError(ws, msg?.requestId, 'NOT_AVAILABLE', 'notification prefs unavailable (no push manager)', undefined, ctx)
    return
  }
  ctx.transport.send(ws, {
    type: 'notification_prefs',
    requestId: msg?.requestId,
    prefs: ctx.services.pushManager.getPrefs(),
  })
}

function handleNotificationPrefsSet(ws, client, msg, ctx) {
  // Host-wide notification routing is never delegated to an agent principal. This
  // handler carries no other client-authority check (S2 adds the principal one).
  if (isPrincipalClient(client)) {
    sendPrincipalRefusal(ws, client, msg, ctx, 'handler')
    return
  }
  if (!ctx.services.pushManager) {
    sendError(ws, msg?.requestId, 'NOT_AVAILABLE', 'notification prefs unavailable (no push manager)', undefined, ctx)
    return
  }
  const patch = msg?.prefs
  if (!patch || typeof patch !== 'object') {
    sendError(ws, msg?.requestId, 'INVALID_REQUEST', 'prefs object is required', undefined, ctx)
    return
  }
  // #4551 — validate every device-key against the same gate
  // register_push_token enforces (see PushManager.isValidPushTokenFormat
  // for the canonical rules). The Zod schema caps the devices map size
  // as a DoS guard but does not check key format, so without this an
  // authenticated client can stuff arbitrary strings into
  // ~/.chroxy/notification-prefs.json and have them re-served on every
  // notification_prefs_get. Reject the whole patch on the first bad key
  // (no partial-apply) so the on-disk state stays clean.
  if (patch.devices && typeof patch.devices === 'object') {
    // #4610 — `typeof [] === 'object'` so an array-typed `devices`
    // payload would otherwise reach the key-format loop and reject
    // with a misleading "Invalid device token format" error (true,
    // since '0'/'1'/... fail the 20-char gate, but it mis-describes
    // the real shape mismatch). Reject arrays explicitly with a
    // shape-specific message so misbehaving clients get a clear
    // signal that `devices` must be a map keyed by push token.
    if (Array.isArray(patch.devices)) {
      sendError(ws, msg?.requestId, 'INVALID_REQUEST', 'devices must be an object, not an array', undefined, ctx)
      return
    }
    for (const key of Object.keys(patch.devices)) {
      if (!PushManager.isValidPushTokenFormat(key)) {
        sendError(ws, msg?.requestId, 'INVALID_REQUEST', 'Invalid device token format in notification_prefs_set', undefined, ctx)
        return
      }
    }
  }
  let next
  try {
    // #4587: pass the auth-derived platform so new per-device entries get
    // tagged with ios/android/desktop/web without the client having to
    // include it in every patch. A patch-supplied `platform` (future
    // client carrying richer info) still wins inside setPrefs.
    next = ctx.services.pushManager.setPrefs(patch, { platform: client.deviceInfo?.platform || null })
  } catch (err) {
    log.warn(`notification_prefs_set persist failed: ${err?.message}`)
    sendError(ws, msg?.requestId, 'NOTIFICATION_PREFS_WRITE_FAILED', err?.message || 'write failed', undefined, ctx)
    return
  }
  // Reply to the originating client with the requestId so promise-style
  // callers can resolve.
  ctx.transport.send(ws, { type: 'notification_prefs', requestId: msg?.requestId, prefs: next })
  // Broadcast without requestId so other dashboards / clients update too.
  // Without this, a second dashboard would keep showing stale state until
  // the user re-opened Settings.
  if (typeof ctx.transport.broadcast === 'function') {
    ctx.transport.broadcast({ type: 'notification_prefs', prefs: next })
  }
}

/**
 * #8470: the wire code of the error frame that tells the ANSWERING client its
 * `user_question_response` reached nothing. Without it the answer is dropped
 * silently, and both clients have already marked the card answered on send.
 */
const QUESTION_NOT_DELIVERED_CODE = 'QUESTION_NOT_DELIVERED'

/**
 * Tell the answering client (only) that its answer to `msg.toolUseId` was not
 * delivered. Reuses the `error` envelope (a coded frame, `toolUseId` and
 * `sessionId` ride along as the envelope's passthrough fields) rather than a new
 * wire type: the clients already surface an error frame, and key the card off the
 * `toolUseId`. The wording covers every cause without claiming one: the question
 * was already answered, timed out, or replaced by a newer one.
 */
function sendQuestionNotDelivered(ws, msg, sessionId, ctx, message = 'Your answer was not delivered: that question is no longer waiting (it was already answered, timed out, or replaced by a newer question).') {
  sendError(
    ws,
    null,
    QUESTION_NOT_DELIVERED_CODE,
    message,
    // `fatal: false`: the session is fine, one answer was lost (a warning, not an error toast).
    { toolUseId: msg.toolUseId, fatal: false, ...(sessionId ? { sessionId } : {}) },
    ctx,
  )
}

function handleUserQuestionResponse(ws, client, msg, ctx) {
  // #5753 — route by toolUseId when one is supplied. `_registerQuestionRoute`
  // maps every question that has a toolUseId at DISPATCH time (before the
  // client can answer) and the entry is pruned the moment the question is
  // answered (below) or its session is destroyed (ws-server `_questionSessionMap`
  // sweep). So a toolUseId that is supplied but NO LONGER IN THE MAP means the
  // question is already gone — answered, expired-and-cleared, or a double
  // submit. Falling back to `client.activeSessionId` in that case (the old
  // behavior) would mis-deliver the late answer to whatever DIFFERENT question
  // that session is now waiting on — a deny meant for one tool landing on
  // another (Guardian's #5731 finding). Fail CLOSED: drop it.
  //
  // Gate on `.has()`, not value-truthiness: legacy-cli forwarding registers the
  // route with a NULL sessionId (single default session, `getSession(null)`
  // serves the default entry), so a mapped-but-null value is a VALID route, not
  // a drop. And use `typeof === 'string'` (not truthiness) so an empty-string
  // toolUseId — allowed by the wire schema — is treated as supplied (and thus
  // dropped when unmapped), never as "no toolUseId".
  //
  // Only fall back to the active session when NO toolUseId was supplied at all
  // (legacy single-session mode / clients that don't send one), where there is
  // a single question in flight and no cross-question mis-route risk.
  let questionSessionId
  // #8470: false when the route is gone and the owner comes from the map's memory
  // of recently removed routes. Such an answer reaches nothing, but the sender is
  // still told, and only after the SAME entitlement checks as a live route.
  let routeLive = true
  let recentAnswerDigest
  if (typeof msg.toolUseId === 'string') {
    const routes = ctx.permissions.questionSessionMap
    if (routes.has(msg.toolUseId)) {
      questionSessionId = routes.get(msg.toolUseId)
    } else {
      // An id nobody routed (never existed, or older than the memory) is silent:
      // answering it would tell a client which ids exist. And NOT logged either: a
      // log line goes out as a `log_entry` to the sender's own session's viewers
      // (ws-server fans logs out), and a line that appears only for a resolved or
      // unknown id is the oracle by another route. The log is written below, after
      // the entitlement checks, to the OWNING session.
      const recent = routes.recentOwner?.(msg.toolUseId)
      if (!recent) return
      questionSessionId = recent.sessionId
      recentAnswerDigest = recent.answerDigest
      routeLive = false
    }
  } else {
    questionSessionId = client.activeSessionId
  }

  // Enforce session binding before consuming the mapping — if the client
  // is bound to a different session, leave the mapping intact so the
  // correct client can still respond.
  if (client.boundSessionId && client.boundSessionId !== questionSessionId) return

  // #4788 (audit P0.2): for UNBOUND clients, require the questionSessionId
  // to match the client's active or subscribed sessions before routing the
  // answer. Without this, an unbound dashboard tab could submit an answer
  // for any session by replaying a known toolUseId — paired with the log
  // leak in #4787 this enables cross-session answer hijacking. Routes through
  // isSessionViewer (#6030) — the SAME predicate _broadcastToSession uses to
  // pick recipients (ws-broadcaster.js _matchesSession) — so the set of clients
  // permitted to ANSWER a question is provably the same set that could
  // legitimately have RECEIVED it, and the two can never drift. Leaves the
  // mapping intact so the legitimate subscribed client can still respond.
  if (!client.boundSessionId) {
    if (!isSessionViewer(client, questionSessionId)) return
  }

  if (!routeLive) {
    sessionLogger(questionSessionId || undefined).info(
      `user_question_response dropped: stale toolUseId=${msg.toolUseId} (question already resolved or its session is gone)`,
    )
    // #8470: the sender marked its card answered when it sent; say it was not,
    // unless the answer that landed IS this one (a duplicate or a second tab that
    // chose the same thing): then the card is right and retracting it would be
    // the lie.
    if (recentAnswerDigest !== undefined && recentAnswerDigest === answerDigest(msg)) return
    sendQuestionNotDelivered(ws, msg, questionSessionId || undefined, ctx)
    return
  }

  if (msg.toolUseId) ctx.permissions.questionSessionMap.delete(msg.toolUseId)

  const entry = ctx.sessions.sessionManager.getSession(questionSessionId)
  if (entry && typeof entry.session.respondToQuestion === 'function' && typeof msg.answer === 'string') {
    // #9242: a person answering a session's question is taking part in its
    // conversation: a scheduled task stops owning the session, exactly as when they
    // type. Before delivery, so the turn their answer resumes is already theirs.
    ctx.sessions.sessionManager?.recordUserIntent?.(questionSessionId)
    // #4604: log the incoming response shape so a multi-question form
    // wedge is correlatable from chroxy.log alone (toolUseId + map-key
    // count distinguishes the SDK's per-question form from the TUI's
    // single-answer string).
    // #4651: log freeformText presence so the Other-path two-stage write
    // is greppable in chroxy.log without leaking the user's text.
    // Copilot review (#4753): explicit boolean — `&&` of a string yields
    // the string, not a boolean, which downstream conditionals can read
    // but is confusing in a `freeform=${...}` log template.
    const hasFreeform = typeof msg.freeformText === 'string' && msg.freeformText.length > 0
    // #4792: scope this entry to the question's session so the WsServer
    // log fan-out (#4787) routes it to the bound dashboard for that
    // session rather than dropping it for all bound clients. The line
    // carries toolUseId + freeform.length — useful for correlating
    // multi-question form wedges per-session in chroxy.log.
    //
    // Legacy single-session mode (ws-message-handlers.js createCliSessionAdapter)
    // serves `getSession(undefined)` from a synthetic default entry, so
    // `questionSessionId` can legitimately be falsy here. In that mode
    // there's exactly one session and no cross-session fan-out leak risk,
    // so fall back to the unscoped `log` instead of throwing — multi-session
    // deployments always have a real sessionId from the toolUseId map or
    // client.activeSessionId.
    const qlog = sessionLogger(questionSessionId)
    qlog.info(`user_question_response received: toolUseId=${msg.toolUseId || '?'} answer.length=${(msg.answer || '').length} answers.keys=${msg.answers ? Object.keys(msg.answers).length : 0} freeform=${hasFreeform ? msg.freeformText.length : 0}`)
    // #4668: forward msg.toolUseId so claude-tui-session can route the
    // answer to the right pending entry in its Map. #8460: SDK, BYOK and
    // codex forward it to the permission manager, which refuses an answer
    // whose id is not the pending question's. cli-session ignores it.
    // #4651: forward msg.freeformText as a final opts object — claude-tui-
    // session uses it to drive the two-stage Other-path write (digit →
    // text-input prompt → freeform text + Enter). #9531: every other provider
    // answers with the typed text in place of the Other label.
    const opts = hasFreeform ? { freeformText: msg.freeformText } : undefined
    const delivered = entry.session.respondToQuestion(msg.answer, msg.answers, msg.toolUseId, opts)
    // #8362: the one place every provider's answer passes through. cli and tui
    // deliver the answer before the tool's result event arrives, so without this
    // record a restart in that window labels an answered question interrupted.
    // Only an actionable answer counts (the TUI driver drops an empty one without
    // an answers map); anything else stays unanswered and is swept as before.
    // "Accepted" means this handler accepted the answer, NOT that the provider
    // delivered it: apart from the #8460 refusal below, which returns `false`,
    // respondToQuestion reports nothing, and a provider can still silently
    // drop the answer -- the claude-tui form driver with no pending entry or no
    // terminal, its multi-select refuse branch, the CLI with `_waitingForAnswer`
    // false, a permission manager with nothing pending (SDK / BYOK). That is
    // acceptable because such a drop is either a repeat of an answer already
    // delivered, or follows (or, for the multi-select refuse branch, is) a turn
    // teardown that has already recorded a `tool_result` for the question's
    // tool, synthetic or the provider's own error result, so marking it
    // answered hides no real interrupted state.
    const hasAnswers = msg.answers && typeof msg.answers === 'object' && Object.keys(msg.answers).length > 0
    // #8460: the one drop the provider REPORTS -- an answer the permission manager
    // (SDK / BYOK / codex) refused because its toolUseId is not the pending
    // question's -- returns `false`. That answer was for a question that is no
    // longer the one being asked, so it must not mark anything answered.
    if (delivered === false) {
      // #9912: a provider can also refuse an answer while its question is still
      // waiting (claude-cli refuses a `/model <id>` answer, which Claude Code
      // would run as a command). The route is restored so a corrected answer
      // still reaches it; the provider has already said why, in an error message
      // every viewer of the session sees (`model_command_refused`).
      const stillWaiting = typeof msg.toolUseId === 'string' &&
        (entry.session.getPendingQuestions?.() ?? []).some((q) => q?.toolUseId === msg.toolUseId)
      if (stillWaiting) ctx.permissions.questionSessionMap.set(msg.toolUseId, questionSessionId)
      // #8470: and the sender must be told, or its card keeps reading answered.
      sendQuestionNotDelivered(ws, msg, questionSessionId || undefined, ctx, stillWaiting
        ? 'Your answer was not delivered: the session refused it (a /model command cannot be sent as an answer). The question is still waiting for an answer.'
        : undefined)
      // #9912: the notice ends the sender's card ("not delivered", no answer
      // controls), but the question is still waiting. Re-send it to the sender
      // only: a live `user_question` revives a card holding a no-answer token, so
      // the restored route can be answered from that card. No other client
      // marked its card, so none needs it.
      if (stillWaiting) ctx.transport.resendPendingQuestions?.(ws, questionSessionId)
    } else if (msg.answer.length > 0 || hasAnswers) {
      ctx.sessions.sessionManager.recordQuestionAnswered?.(questionSessionId, msg.toolUseId)
      // #8470: remember WHAT landed, so a duplicate of it is not called lost.
      if (typeof msg.toolUseId === 'string') {
        ctx.permissions.questionSessionMap.noteAnswered?.(msg.toolUseId, answerDigest(msg))
        broadcastQuestionAnswered(msg, hasFreeform, hasAnswers, questionSessionId, ctx)
      }
    }
  }
}

/**
 * #9582: tell EVERY client watching the session that this question was answered,
 * so a second device marks its card answered instead of leaving live buttons on a
 * question that is no longer waiting. The answering client marked its own card
 * when it sent, and applies this echo idempotently.
 *
 * Reuses the question variant of `permission_resolved` (keyed by `toolUseId`, no
 * `requestId`), which #8470 introduced for a superseded question: clients already
 * route it by toolUseId, and one that predates this reason ignores it. Carries the
 * answer as the answering client recorded it: the typed text for an "Other"
 * answer, otherwise the flat `answer` summary, plus the multi-question map.
 *
 * `resolvedBy` is the class only (`user`): #9119 never puts a client id or device
 * name on the wire.
 *
 * Only an answer the provider accepted reaches here, so a stale or refused one is
 * never announced. An answer without a `toolUseId` (the legacy single-question
 * path) is not announced either: no client could key a card by it, which is the
 * behaviour before #9582. Sent to the session's viewers (the same set that may answer,
 * `isSessionViewer`); legacy single-session mode has no session id and one
 * audience, so it broadcasts.
 */
function broadcastQuestionAnswered(msg, hasFreeform, hasAnswers, questionSessionId, ctx) {
  const frame = {
    type: 'permission_resolved',
    toolUseId: msg.toolUseId,
    decision: 'answered',
    reason: 'answered',
    resolvedBy: RESOLVED_BY.user,
    answer: hasFreeform ? msg.freeformText : msg.answer,
    ...(hasAnswers ? { answers: msg.answers } : {}),
    ...(questionSessionId ? { sessionId: questionSessionId } : {}),
  }
  if (questionSessionId) {
    ctx.transport?.broadcastToSession?.(questionSessionId, frame)
  } else {
    ctx.transport?.broadcast?.(frame)
  }
}

// #5835 Phase 3: forward raw client keystrokes to the live claude-tui PTY — true
// remote control (the read-only mirror becomes interactive). Authority mirrors
// handleInput, deliberately reusing this file's gate primitives:
//   - resolveSession enforces the pairing-bound session binding (a bound token may
//     only drive its own session); a mismatch surfaces the canonical
//     SESSION_TOKEN_MISMATCH envelope (same disambiguation as handleInput/interrupt).
//   - The primary-ownership gate keeps a SINGLE driver: claimPrimary (NON-force)
//     claims an unclaimed session for this client, no-ops if already primary, and
//     REJECTS (input_conflict) if another client owns it. Unlike a chat send — which
//     force-adopts an idle session — a stray keystroke must NOT silently steal a live
//     TUI from its driver; taking over is the explicit claim_primary hand-off, and an
//     observer rides along on the read-only mirror.
// Only claude-tui sessions expose writeTerminalInput; other providers have no PTY,
// so the keystroke is silently dropped for them.
function handleTerminalInput(ws, client, msg, ctx) {
  // Raw keystrokes into a PTY are never delegated to an agent principal. The
  // user-shell check below applies to user-shell sessions only, so this refusal is
  // unconditional and first (a principal reaches a PTY only through the fenced
  // sendMessage path of the input contract).
  if (isPrincipalClient(client)) {
    sendPrincipalRefusal(ws, client, msg, ctx, 'handler')
    return
  }
  const sid = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    // Disambiguate a binding mismatch from a truly-missing session (same as
    // handleInput/handleInterrupt) so a bound client aiming elsewhere sees the
    // canonical SESSION_TOKEN_MISMATCH rather than a silent drop. A truly-missing
    // session returns silently (no SESSION_NOT_FOUND envelope, unlike handleInput):
    // terminal_input is a high-frequency keystroke stream, so a per-key error toast
    // would be noise — the dashboard already clears stale ids off the chat path.
    if (msg.sessionId && client.boundSessionId && client.boundSessionId !== msg.sessionId) {
      log.info(`terminal_input rejected: session-token mismatch sessionId=${msg.sessionId} boundSessionId=${client.boundSessionId} client=${client.id}`)
      ctx.transport.send(ws, {
        type: 'session_error',
        ...buildSessionTokenMismatchPayload({
          sessionManager: ctx.sessions.sessionManager,
          boundSessionId: client.boundSessionId,
        }),
      })
    }
    return
  }
  if (typeof entry.session.writeTerminalInput !== 'function') return
  // #5985b (epic #5982): keystrokes into a user-shell PTY require the PRIMARY
  // token class (audit C1/C4) — a paired device must NEVER type into a root
  // shell. Silent return (parity with the viewer guard below); the create +
  // terminal_subscribe gates already prevent a non-primary client from becoming
  // a shell viewer, so this is defense-in-depth on the keystroke path.
  if (isUserShellSession(entry) && client.isPrimaryToken !== true) return
  // Must be VIEWING the session to drive its PTY (#5842 review) — parity with
  // terminal_resize/terminal_size (#5840): keystrokes are strictly more powerful
  // than a resize, so they require at least the same viewer precondition. A client
  // that merely knows an (even unclaimed) session id can't silently become its
  // driver without watching it. The normal flow (Output tab open → activeSessionId
  // === sid) passes; this only blocks blind cross-session poking.
  if (!isSessionViewer(client, sid)) return
  if (typeof msg.data !== 'string' || msg.data.length === 0) return
  // Single-driver gate: claim (or confirm) primary; reject an observer's keystroke.
  const res = ctx.transport.claimPrimary(sid, client.id)
  if (res?.rejected) {
    ctx.transport.send(ws, buildInputConflictError(
      sid,
      undefined,
      'Another device is driving this session. Take over from the session menu to type into the terminal.',
    ))
    return
  }
  // #8301: a human submitting a line in the terminal pane is the same intent as a
  // typed chat input (a TUI user who Stops and keeps working in the pane would
  // otherwise have wakes refused forever). Only a submission counts — a bare
  // keystroke stream without a newline is not "I want the agent to work" — and
  // only after the primary/viewer/claim checks above, so a refused observer's
  // keystroke does not. The daemon's own PTY wake never comes through this
  // handler (it calls `writeTerminalInput` directly).
  if (msg.data.includes('\r') || msg.data.includes('\n')) {
    ctx.sessions.sessionManager?.recordUserIntent?.(sid)
  }
  entry.session.writeTerminalInput(msg.data)
}

export const inputHandlers = {
  input: handleInput,
  input_status_query: handleInputStatusQuery,
  interrupt: handleInterrupt,
  cancel_queued: handleCancelQueued,
  terminal_input: handleTerminalInput,
  cancel_activity: handleCancelActivity,
  resume_budget: handleResumeBudget,
  register_push_token: handleRegisterPushToken,
  notification_prefs_get: handleNotificationPrefsGet,
  notification_prefs_set: handleNotificationPrefsSet,
  user_question_response: handleUserQuestionResponse,
}
