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

// #8866: the refusal while another input's continuation-seed claim is open. A typed
// `/model` (#9912) is refused with the same words for the same state.
export const SEED_PENDING_MESSAGE = 'The first message of this continued session is still being delivered. Wait for it to be accepted, then send again.'
export const SEED_UNPERSISTED_MESSAGE = 'Could not safely record the start of this continued session (the state file was not written), so nothing was sent. Check disk space and try again.'

/**
 * The retry-safe rejection for a seed that could not be claimed.
 * @param {'busy'|'unpersisted'} refusal
 * @returns {{ status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: string, message: string }}
 */
export function seedRefusalAdmission(refusal) {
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
export function withSeedContext(text) {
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
 * Does this session still owe the model its archived transcript (claimed or not)? A
 * claude-tui wake, which otherwise types one scrubbed line into the PTY, then goes
 * through `sendWithContinuationSeed` instead (#10116).
 * @param {{ sessionManager?: object, sessionId?: string } | null | undefined} source
 * @returns {boolean}
 */
export function continuationSeedOwed(source) {
  if (!source?.sessionManager || typeof source.sessionId !== 'string') return false
  return source.sessionManager.continuationSeedOwed?.(source.sessionId) === true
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
 * @returns {{ refused: object } | { result: any }} `refused`: nothing was sent, and the
 *   value is the retry-safe rejection (never with `plainIfUnclaimable`). Otherwise
 *   `result` is what `sendMessage` returned.
 *   A synchronous throw from `sendMessage` propagates, with the claim returned first; a
 *   throw while building the text propagates marked `thrownBeforeDispatch`.
 */
export function sendWithContinuationSeed({
  sessionManager,
  sessionId,
  session,
  text,
  buildText = withSeedContext(text),
  attachments = [],
  sendOptions = {},
  plainIfUnclaimable = false,
}) {
  const sm = sessionManager
  // The claim this input holds right now (at most one), settled exactly once.
  let heldClaim = null
  const settle = (consumed) => {
    if (!heldClaim) return
    const { token } = heldClaim
    heldClaim = null
    sm?.settleContinuationSeed?.(sessionId, token, consumed)
  }
  // Claim the seed (if one is still owed) and build the text to write: for this call,
  // and again at a queued item's flush.
  const claimText = () => {
    const claim = sm?.claimContinuationSeed?.(sessionId) ?? null
    if (claim?.busy || claim?.unpersisted) return { refusal: claim.busy ? 'busy' : 'unpersisted' }
    if (claim) heldClaim = claim
    try {
      return { text: buildText(claim?.item ?? null) }
    } catch (err) {
      settle(false)
      throw notDispatched(err)
    }
  }

  let first = claimText()
  if (first.refusal) {
    if (!plainIfUnclaimable) return { refused: seedRefusalAdmission(first.refusal) }
    first = { text: buildText(null) } // no claim held: a plain send, options untouched
  }
  const firstClaim = heldClaim
  let options = sendOptions
  if (firstClaim) {
    let plainPrompt
    try {
      plainPrompt = buildText(null)
    } catch (err) {
      settle(false)
      throw notDispatched(err)
    }
    const observe = (admission) => {
      if (!heldClaim || !admission || typeof admission !== 'object') return
      if (admission.status === 'rejected' && admission.delivery === 'not_dispatched') settle(false)
      // `queued` with a claim still held: a provider that queued the text with the seed in
      // it outside the shared queue (which would have returned the claim). It goes with
      // that text, so it counts as consumed, as before #10103.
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
        attach: () => {
          const next = claimText()
          if (next.refusal) {
            return plainIfUnclaimable ? { prompt: plainPrompt } : { admission: seedRefusalAdmission(next.refusal) }
          }
          const claimed = heldClaim
          // Returns only the claim this attach took, if its send ends with no outcome.
          return { prompt: next.text, release: () => { if (claimed && heldClaim === claimed) settle(false) } }
        },
      },
    }
  }

  let result
  try {
    result = session.sendMessage(first.text, attachments, options)
  } catch (err) {
    settle(false)
    throw err
  }
  // #8866 / #10114: a claimed seed whose provider reported no admission while its call
  // ran. Every in-tree provider reports one before its send settles on every branch that
  // writes the prompt, and an outcome it cannot know is reported as `uncertain` (consumed
  // above). So a send that settles with no outcome wrote nothing: the claim is returned
  // and the next input carries the transcript, the rule a queued item's flush follows
  // (#10103). A rejected call included; a synchronous return settles it now.
  // #10103: only the claim this call took; one a queued item's flush takes later is
  // settled by that send's own admission.
  if (firstClaim && heldClaim === firstClaim) {
    if (result && typeof result.then === 'function') {
      const settleFirst = () => { if (heldClaim === firstClaim) settle(false) }
      result.then(settleFirst, settleFirst)
    } else {
      settle(false)
    }
  }
  return { result }
}
