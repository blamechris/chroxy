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
 * While a claim is unsettled, another input is REFUSED (`continuation_seed_pending`), so
 * nothing can become the first delivered input without the transcript. A claim that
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

const dispatchTails = new WeakMap()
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
export function sendWithContinuationSeed(args) {
  const { sessionManager, sessionId, session, text, buildText = withSeedContext(text), attachments = [], sendOptions = {} } = args
  if (!dispatchTails.has(session) && (!sessionManager?.claimContinuationSeed || sessionManager.hasContinuationSeed?.(sessionId) === false)) {
    let prompt
    try { prompt = buildText(null) } catch (err) { throw notDispatched(err) }
    return { result: session.sendMessage(prompt, attachments, sendOptions) }
  }
  return sendWithClaim(args)
}

async function sendWithClaim({
  sessionManager,
  sessionId,
  session,
  text,
  buildText = withSeedContext(text),
  attachments = [],
  sendOptions = {},
  plainIfUnclaimable = false,
  canDispatch = null,
}) {
  const sm = sessionManager
  const stopGen = session._queueStopGen
  // A later wake may send plain, but must still wait behind this preparation.
  const predecessor = dispatchTails.get(session)
  let unlock
  const tail = new Promise((resolve) => { unlock = resolve })
  dispatchTails.set(session, tail)
  let releaseReservation = null
  let heldClaim = null
  let settlement = Promise.resolve()
  let dispatched = false
  const settle = (consumed) => {
    if (!heldClaim) return settlement
    const { token } = heldClaim
    heldClaim = null
    // Admission callbacks cannot await, so retain and observe their acknowledgement.
    settlement = Promise.resolve(sm?.settleContinuationSeed?.(sessionId, token, consumed)).catch(() => false)
    return settlement
  }
  const claimCurrent = () => !heldClaim || !sm?.isContinuationSeedClaimCurrent ||
    sm.isContinuationSeedClaimCurrent(sessionId, heldClaim.token, session)
  const dispatchAllowed = () => {
    if (session._destroying || session.destroyed === true || session._queueStopGen !== stopGen) return false
    if (sm?._destroying || (typeof sm?.getSession === 'function' && sm.getSession(sessionId)?.session !== session)) return false
    if (!stillAuthorized(sendOptions.isAuthorized)) return false
    if (typeof sendOptions.admitAtFlush === 'function' && sendOptions.admitAtFlush() !== true) return false
    if (typeof canDispatch === 'function' && canDispatch() !== true) return false
    return !session._destroying && session.destroyed !== true && session._queueStopGen === stopGen && claimCurrent()
  }
  const claimText = async () => {
    await settlement
    const claim = await sm?.claimContinuationSeed?.(sessionId) ?? null
    if (claim?.busy || claim?.unpersisted) return { refusal: claim.busy ? 'busy' : 'unpersisted' }
    if (claim) heldClaim = claim
    try {
      return { text: buildText(claim?.item ?? null) }
    } catch (err) {
      await settle(false)
      throw notDispatched(err)
    }
  }
  try {
    if (predecessor) await predecessor
    releaseReservation = session._reserveInputDispatch?.() ?? null
    if (!dispatchAllowed()) return { refused: cancelledAdmission() }
    let first = await claimText()
    if (first.refusal) {
      if (!plainIfUnclaimable) return { refused: seedRefusalAdmission(first.refusal) }
      first = { text: buildText(null) }
    }
    const firstClaim = heldClaim
    let options = sendOptions
    if (firstClaim) {
      let plainPrompt
      try { plainPrompt = buildText(null) } catch (err) {
        await settle(false)
        throw notDispatched(err)
      }
      const observe = (admission) => {
        if (!heldClaim || !admission || typeof admission !== 'object') return
        if (admission.status === 'rejected' && admission.delivery === 'not_dispatched') settle(false)
        else if (
          (admission.status === 'accepted' && admission.delivery === 'dispatch_started') ||
          (admission.status === 'queued' && admission.delivery === 'queued') ||
          (admission.status === 'uncertain' && admission.delivery === 'unknown')
        ) settle(true)
      }
      const callerAdmission = sendOptions.onInputAdmission
      options = {
        ...sendOptions,
        onInputAdmission: (admission) => {
          observe(admission)
          if (typeof callerAdmission === 'function') callerAdmission(admission)
        },
        continuationSeed: {
          plainPrompt,
          release: () => settle(false),
          attach: async () => {
            const next = await claimText()
            if (next.refusal) {
              return plainIfUnclaimable ? { prompt: plainPrompt } : { admission: seedRefusalAdmission(next.refusal) }
            }
            const claimed = heldClaim
            return {
              prompt: next.text,
              isCurrent: () => !claimed || (heldClaim === claimed && (!sm?.isContinuationSeedClaimCurrent || sm.isContinuationSeedClaimCurrent(sessionId, claimed.token, session))),
              release: () => claimed && heldClaim === claimed ? settle(false) : settlement,
            }
          },
        },
      }
    }
    // Stop, teardown, authority and claim ownership can change at either await.
    if (!dispatchAllowed()) {
      await settle(false)
      return { refused: cancelledAdmission() }
    }
    releaseReservation?.()
    releaseReservation = null
    let result
    try {
      dispatched = true
      result = session.sendMessage(first.text, attachments, options)
    } catch (err) {
      await settle(false)
      throw err
    }
    unlock()
    if (dispatchTails.get(session) === tail) dispatchTails.delete(session)
    if (firstClaim && heldClaim === firstClaim) {
      const settleFirst = () => heldClaim === firstClaim ? settle(false) : settlement
      if (result && typeof result.then === 'function') result.then(settleFirst, settleFirst)
      else await settleFirst()
    }
    await settlement
    return { result }
  } catch (err) {
    if (!dispatched) {
      await settle(false)
      throw notDispatched(err)
    }
    throw err
  } finally {
    releaseReservation?.()
    unlock()
    if (dispatchTails.get(session) === tail) dispatchTails.delete(session)
    if (!dispatched && !session._hasTurnInFlight?.() && !session.hasDequeueInFlight) session._continueDrainAfterRefusal?.()
  }
}
