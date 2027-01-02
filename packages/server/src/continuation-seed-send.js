/**
 * #8866 / #10103 / #10114 / #10116: the ONE way an input is handed to a session that
 * may owe the model an archived transcript (a session continued from the archive as a
 * new thread). The first input that is WRITTEN must carry that transcript, wherever the
 * input came from: a person's input (`handlers/input-handlers.js`), a TurnDriver turn
 * (scheduler, orchestration, build), or a daemon wake on the turn-input route
 * (`session-wake.js`: the CI watcher, the background-stop follow-up).
 *
 * `sendWithContinuationSeed` claims the seed (durably, through
 * `SessionManager.claimContinuationSeed`) if one is still owed, builds the text to write,
 * and calls the session's `sendMessage` with `sendOptions.continuationSeed`, so a provider
 * that queues the input instead holds it as plain text and claims the seed again at its
 * flush (BaseSession `_queuedPrompt` / `_dispatchPrompt`). The claim is settled by the
 * provider's admission report:
 *   - `accepted`, `uncertain` (and a `queued` that kept the claim): consumed. Sending the
 *     transcript twice is worse than losing it once.
 *   - a definite rejection, a synchronous throw, or a send that settles with no outcome
 *     at all (nothing was written, #10114): returned to pending, so the next input
 *     carries it.
 * Input waiting behind a turn or a preparation queues without claiming the seed. A
 * queued input encountering another claim waits until it is settled. A direct input
 * whose seed is claimed elsewhere is refused (`continuation_seed_pending`). A claim that
 * cannot be recorded durably refuses the input too (`continuation_seed_unpersisted`).
 * Both refusals are retry-safe and nothing is sent. A daemon wake has nobody to resend it,
 * so it asks for `plainIfUnclaimable` instead: it is sent without the transcript, as it was
 * before #10116, and the seed stays where it was (with the other input's claim, or owed to
 * the next input). A wake is then never held back or lost over the seed.
 *
 * A session with no seed owed (every session that was not continued, and a continued one
 * once its seed is consumed) costs one map lookup: the text and options pass through.
 */
import { prepareInputContext } from './input-context.js'
import { stillAuthorized } from './connection-authority.js'

const cancelledAdmission = () => ({
  status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
  reason: 'input_cancelled', message: 'The input was cancelled before it was sent.',
})

// #8866: the refusal while another input's continuation-seed claim is open. A typed
// `/model` (#9912) is refused with the same words for the same state.
export const SEED_PENDING_MESSAGE = 'The first message of this continued session is still being delivered. Wait for it to be accepted, then send again.'
const SEED_UNPERSISTED_MESSAGE = 'Could not safely record the start of this continued session (the state file was not written), so nothing was sent. Check disk space and try again.'

/**
 * The retry-safe rejection for a seed that could not be claimed.
 * @param {'busy'|'unpersisted'} refusal
 * @returns {{ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: string, message: string }}
 */
function seedRefusalAdmission(refusal) {
  return refusal === 'busy'
    ? { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'continuation_seed_pending', message: SEED_PENDING_MESSAGE }
    : { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'continuation_seed_unpersisted', message: SEED_UNPERSISTED_MESSAGE }
}

/**
 * The text builder for an input with no selected context of its own: the seed is merged
 * through the same `prepareInputContext` envelope a person's first input uses.
 * @param {string} text
 * @returns {(seedItem: object|null) => string}
 */
function withSeedContext(text) {
  return (seedItem) => (seedItem ? prepareInputContext(text, [], { version: 1, items: [seedItem] }).text : text)
}

// Marks an error thrown while the text to write was being built, before `sendMessage` was
// called: nothing was dispatched.
const NOT_DISPATCHED = Symbol('continuationSeedNotDispatched')
function notDispatched(err) {
  try { if (err && typeof err === 'object') err[NOT_DISPATCHED] = true } catch { /* frozen: unmarked */ }
  return err
}

/**
 * Did `sendWithContinuationSeed` throw before it called `sendMessage` (building the text
 * failed)? Nothing was dispatched, so the caller can report a definite rejection.
 * @param {unknown} err
 * @returns {boolean}
 */
export function thrownBeforeDispatch(err) {
  return !!(err && typeof err === 'object' && err[NOT_DISPATCHED] === true)
}

/**
 * Hand `text` to `session.sendMessage`, with the continuation seed if one is owed.
 *
 * @param {object} args
 * @param {object|null|undefined} args.sessionManager - owns the seed; absent = plain send.
 * @param {string} args.sessionId
 * @param {object} args.session - the provider session.
 * @param {string} args.text - the input as the sender gave it (what a queued item holds).
 * @param {(seedItem: object|null) => any} [args.buildText] - the text to write, with the
 *   seed item merged in (`null`: without it). Defaults to `withSeedContext(text)`.
 * @param {any} [args.attachments]
 * @param {object} [args.sendOptions] - passed through; its `onInputAdmission` still runs,
 *   after the seed has observed the admission.
 * @param {boolean} [args.plainIfUnclaimable] - a seed that cannot be claimed (now, or at
 *   a queued item's flush) sends the text without it instead of refusing the input.
 * @param {() => boolean} [args.canDispatch] - rechecks caller admission after preparation.
 * @returns {Promise<{ refused: object } | { result: any }> | { refused: object } | { result: any }} `refused`: nothing was sent, and the
 *   value is the retry-safe rejection (never with `plainIfUnclaimable`). Otherwise
 *   `result` is what `sendMessage` returned.
 *   A synchronous throw from `sendMessage` propagates, with the claim returned first; a
 *   throw while building the text propagates marked `thrownBeforeDispatch`.
 */
// Preserve synchronous adapters while observing every asynchronous answer immediately.
const then = (value, next) => value && typeof value.then === 'function' ? value.then(next) : next(value)
const observe = (value) => {
  if (value && typeof value.then === 'function') value.then(() => {}, () => {})
  return value
}

export function sendWithContinuationSeed({
  sessionManager: sm, sessionId, session, text, buildText = withSeedContext(text),
  attachments = [], sendOptions = {}, plainIfUnclaimable = false, canDispatch = null,
  stopGeneration = session._inputStopGen,
}) {
  let plainPrompt
  try { plainPrompt = buildText(null) } catch (err) { throw notDispatched(err) }
  const notStopped = () => !session._destroying && session.destroyed !== true
    && session._inputStopGen === stopGeneration && !sm?._destroying
    && (typeof sm?.getSession !== 'function' || sm.getSession(sessionId)?.session === session)
    && stillAuthorized(sendOptions.isAuthorized)
  const allowed = () => notStopped()
    && (typeof sendOptions.admitAtFlush !== 'function' || sendOptions.admitAtFlush() === true)
    && (typeof canDispatch !== 'function' || canDispatch() === true) && notStopped()
  if (!notStopped()) return { refused: cancelledAdmission() }
  if (!sm?.claimContinuationSeed || sm.hasContinuationSeed?.(sessionId) === false) {
    return { result: observe(session.sendMessage(plainPrompt, attachments, sendOptions)) }
  }

  let heldClaim = null
  let settlement
  const settle = (consumed) => {
    if (!heldClaim) return settlement
    const { token } = heldClaim
    heldClaim = null
    try {
      settlement = sm.settleContinuationSeed?.(sessionId, token, consumed)
      if (settlement && typeof settlement.then === 'function') settlement = settlement.catch(() => false)
    } catch { settlement = false }
    return settlement
  }
  const attach = (queued = true) => then(settlement, () => {
    if (!notStopped()) return { admission: cancelledAdmission() }
    return then(sm.claimContinuationSeed(sessionId), (claim) => {
      if (claim && !claim.busy && !claim.unpersisted) heldClaim = claim
      if (!notStopped()) return then(settle(false), () => ({ admission: cancelledAdmission() }))
      if (claim?.busy && queued && !plainIfUnclaimable && sm.waitForContinuationSeed) {
        return then(sm.waitForContinuationSeed(sessionId, { signal: session._inputStopController?.signal }), () => attach(queued))
      }
      if (claim?.busy || claim?.unpersisted) {
        return plainIfUnclaimable ? { prompt: plainPrompt } : { admission: seedRefusalAdmission(claim.busy ? 'busy' : 'unpersisted') }
      }
      try {
        return {
          prompt: buildText(claim?.item ?? null),
          isCurrent: () => !claim || (heldClaim === claim && (!sm.isContinuationSeedClaimCurrent || sm.isContinuationSeedClaimCurrent(sessionId, claim.token, session))),
          release: () => heldClaim === claim ? settle(false) : settlement,
        }
      } catch (err) {
        return then(settle(false), () => { throw notDispatched(err) })
      }
    })
  })
  const callerAdmission = sendOptions.onInputAdmission
  const options = {
    ...sendOptions,
    onInputAdmission: (admission) => {
      if (admission?.status === 'rejected' && admission.delivery === 'not_dispatched') settle(false)
      else if ((admission?.status === 'accepted' && admission.delivery === 'dispatch_started')
        || (admission?.status === 'queued' && admission.delivery === 'queued')
        || (admission?.status === 'uncertain' && admission.delivery === 'unknown')) settle(true)
      callerAdmission?.(admission)
    },
    continuationSeed: { plainPrompt, release: () => settle(false), attach },
  }
  // Let the provider queue first. No seed claim or reservation belongs to waiting input.
  if (session._canPrepareInputDispatch?.() === false) {
    if (session._processReady && session._outgoingQueue?.length && !session._hasTurnInFlight?.() && !session.hasDequeueInFlight) {
      const queued = session.enqueueOutgoingMessage({ prompt: plainPrompt, attachments, sendOptions: options })
      options.onInputAdmission(queued ? { status: 'queued', delivery: 'queued' } : {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'queue_full', message: 'The provider input queue is full.',
      })
      session._resumeInputDrain?.()
      return { result: undefined }
    }
    return { result: observe(session.sendMessage(plainPrompt, attachments, options)) }
  }
  const releaseReservation = session._reserveInputDispatch?.()
  const finishPreparation = () => {
    releaseReservation?.()
    session._resumeInputDrain?.()
  }
  const failPreparation = (err) => then(settle(false), () => { throw err })
  let prepared
  try {
    prepared = then(attach(false), (dispatch) => {
      if (dispatch.admission) return { refused: dispatch.admission }
      if (!allowed() || dispatch.isCurrent?.() === false) {
        return then(settle(false), () => ({ refused: cancelledAdmission() }))
      }
      releaseReservation?.()
      const firstClaim = heldClaim
      let result
      try { result = session.sendMessage(dispatch.prompt, attachments, heldClaim ? options : sendOptions) }
      catch (err) { return failPreparation(err) }
      // A refusal can start an awaited release synchronously inside sendMessage.
      // Observe its returned promise before waiting for that release, even with no claim.
      observe(result)
      if (firstClaim && heldClaim === firstClaim) {
        const settleFirst = () => heldClaim === firstClaim ? settle(false) : settlement
        if (result && typeof result.then === 'function') observe(result.then(settleFirst, settleFirst))
        else settleFirst()
      }
      return then(settlement, () => ({ result }))
    })
  } catch (err) {
    finishPreparation()
    throw err
  }
  if (prepared && typeof prepared.then === 'function') return prepared.finally(finishPreparation)
  finishPreparation()
  return prepared
}
