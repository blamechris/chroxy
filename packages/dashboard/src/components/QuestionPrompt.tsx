/**
 * QuestionPrompt — renders a question with clickable option buttons (#1193).
 *
 * Used for AskUserQuestion prompts from Claude. Shows question text
 * with option buttons; disables and highlights after selection.
 * When no options are provided, shows a free-text input (#1245).
 * The "Other" sentinel option (#3746) swaps the button row for a
 * free-text input so the user can always supply a custom answer.
 *
 * After an answer is recorded (#4312), the option block collapses to a
 * one-line "✓ <chosen>" summary with a chevron to re-expand the full
 * disabled-button list for inspection. Claude's prose preamble is
 * rendered by the parent and remains visible at all times.
 *
 * #4604 Chunk B — multi-question forms: when `questions` is supplied
 * with more than one entry AND `allowMultiQuestion` is true (#4735),
 * the component renders an inline form with one selection control per
 * question (radio for single-select, checkboxes for multiSelect) and a
 * single Submit button at the bottom that fires `onSelect(answersMap)`.
 * The N=1 case falls back to the legacy single-question UI so
 * single-question pins keep passing.
 *
 * #4666 / #4735 — when `allowMultiQuestion` is false (TUI sessions whose
 * permission-hook denies multi-question), the component renders a
 * non-interactive deferred notice instead so the user can't submit
 * answers that misroute through `_pendingUserAnswer`. SDK-mode sessions
 * (#4731 native delivery) pass `allowMultiQuestion={true}` to lift the
 * suppression.
 */
import { useId, useState, useRef, useEffect } from 'react'
// #4901: `OtherFreeformAnswer` moved to @chroxy/store-core/freeform-answer
// so the dashboard store, the mobile store, and the mobile screen all
// converge on a single declaration paired with the shared
// `isFreeformAnswer` guard. Re-exported below for the existing dashboard
// call sites that import it from this file.
import {
  OTHER_OPTION_VALUE,
  // #8336 / #8470 — what a question that ended with no answer says (the daemon
  // cut it off, a newer question replaced it, or this client's answer was not
  // delivered). One wording, shared with the app.
  questionEndedNotice,
  // #5800 — the multi-question form state machine now lives in store-core.
  buildAnswersMap,
  computeCanSubmit,
  // #8222 — why Submit is disabled, counted by the same rule as computeCanSubmit.
  deriveSubmitReason,
  isSingleMultiSelectForm,
  setSingleSelect,
  toggleMultiSelect,
  type ChatMessageQuestion,
  type OtherFreeformAnswer,
  type MultiQuestionAnswersMap as SharedMultiQuestionAnswersMap,
} from '@chroxy/store-core'
import { isImeComposing } from '../utils/ime'
import { DisabledReason, describedBy } from './DisabledReason'

/**
 * #4735 — per-question answer payload emitted by the multi-question form.
 * Values are either a string (single-select chosen value, free-form
 * "Other" text) or a string[] (multi-select chosen values). The wire
 * schema (`UserQuestionResponseSchema`) and server consumers
 * (`PermissionManager.respondToQuestion`, `ClaudeTuiSession`) accept
 * both shapes; pre-#4735 builds used to JSON-stringify the array into a
 * single string for back-compat, but the native form is preferred.
 *
 * #5800 — the canonical declaration now lives in `@chroxy/store-core`
 * (alongside the shared form state machine); re-exported here under the
 * same name so existing dashboard importers keep working unchanged.
 */
export type MultiQuestionAnswersMap = SharedMultiQuestionAnswersMap

/**
 * #4651 — payload shape emitted when the user picks "Other" on a single-
 * question AskUserQuestion and types freeform text. The store reads this
 * shape to send a two-stage `user_question_response` (server writes the
 * Other digit to claude TUI, waits for the text-input prompt swap, then
 * writes the freeform text + Enter).
 *
 * #4901: the interface itself lives in `@chroxy/store-core/freeform-answer`
 * (single source of truth, paired with the `isFreeformAnswer` guard); re-
 * exported here so existing dashboard importers (and any downstream
 * components that pull the type from this file) keep working unchanged.
 * Mirrors the mobile `MessageBubble.tsx` re-export pattern landed in #4875.
 */
export type { OtherFreeformAnswer }

export interface QuestionPromptProps {
  question: string
  options: { label: string; value: string }[]
  answered?: string
  /**
   * #4685 — when true, an `AskUserQuestion` permission_request for the
   * owning session is still unresolved (the user has NOT clicked Allow
   * yet). Gate ALL question content (text, options, multi-question form,
   * deferred notice, free-text input) behind this flag and render nothing
   * until permission is granted (#8264: the permission card itself is the
   * pending-state surface). Without this gate the dashboard surfaces the
   * full question payload before the user has consented to see it —
   * defeating the purpose of the permission prompt. The flag flips back
   * to false once `resolvedPermissions[requestId]` is set OR the matching
   * permission prompt is `answered`, at which point the normal content
   * renders. Default false so legacy callers (and tests) keep their
   * pre-#4685 behaviour unless they explicitly opt in.
   */
  pendingPermission?: boolean
  /**
   * #9072 — the server said a permission prompt for this call is on its way, and
   * it has not arrived yet (store-core `deriveAwaitingPermissionQuestionIds`, which
   * releases the card after a bound if none ever does). Renders a disabled
   * "Waiting for permission…" placeholder with NO question content and no
   * controls, so the card is visible but cannot be answered early.
   */
  awaitingPermission?: boolean
  /**
   * #4604 Chunk B — full per-question payload for multi-question forms.
   * Always populated by store-core handleUserQuestion (questions[0]
   * mirrors the top-level `question` + `options`). When length > 1 the
   * component renders the multi-question form instead of the legacy
   * single-question UI.
   */
  questions?: ChatMessageQuestion[]
  /**
   * #4735 / #4731 — opt-in flag for SDK-mode sessions to render the
   * interactive `MultiQuestionForm` instead of the #4666 deferred notice.
   * TUI / CLI sessions (`provider === 'claude-tui'` / `claude-cli`) leave
   * this false because the permission-hook (#4648) denies multi-question
   * tool_uses there — see `packages/server/hooks/permission-hook.sh`.
   * SDK / BYOK / Codex sessions pass `true` because the in-process
   * `canUseTool` permission flow (`packages/server/src/sdk-session.js:30`)
   * accepts per-question `answers` maps natively (#4731). Defaults to
   * false so existing callers (and tests) keep their #4666 deferred-
   * notice behaviour unless they explicitly opt in.
   */
  allowMultiQuestion?: boolean
  /**
   * #5776 — opt-in to render a SINGLE-question multiSelect as a checkbox
   * form (reusing MultiQuestionForm) instead of single-select buttons.
   * A multi-select AskUserQuestion from the TUI is almost always one
   * question, so without this it renders as radio buttons and the user
   * can't pick several. True for providers that can consume a structured
   * multi-answer: SDK/BYOK/Codex/Gemini natively, and claude-tui via the
   * multi-select reinject path (CHROXY_TUI_MULTISELECT_REINJECT). Defaults
   * off so the legacy single-select rendering is unchanged.
   */
  allowSingleMultiSelect?: boolean
  /**
   * Fires with one of three shapes:
   * - `string` — legacy single-question / free-text-only path (back-compat).
   * - `MultiQuestionAnswersMap` (`Record<string, string | string[]>`) —
   *   multi-question form (#4604 Chunk B / #4735), keyed by
   *   `question.question` with multi-select values as native `string[]`
   *   arrays of chosen labels (#4621 / #4735).
   * - `OtherFreeformAnswer` — single-question "Other" with freeform text
   *   (#4651), carrying both the Other option's label (for digit lookup
   *   on the server) and the typed text.
   */
  onSelect: (answer: string | MultiQuestionAnswersMap | OtherFreeformAnswer) => void
}

export function QuestionPrompt({ question, options, answered, questions, allowMultiQuestion, allowSingleMultiSelect, pendingPermission, awaitingPermission, onSelect }: QuestionPromptProps) {
  // #4685 — gate ALL interactive question content (text, options, multi-question
  // form, deferred notice, free-text input) behind the `pendingPermission`
  // flag: nothing of the question can be answered until the user has clicked
  // Allow on the AskUserQuestion permission prompt. The permission card itself
  // shows the question and its options as read-only text so the user knows what
  // they are consenting to (#8264); this component adds no question content of
  // its own while pending.
  //
  // #8264 — the gate renders NOTHING (it used to render a grey "Pending
  // permission to view question…" stub). The permission card is the single
  // surface for the pending state: it now says "Claude wants to ask you a
  // question" and shows the question as readable text, so a second element
  // beside it only repeated that the card exists (and, beside the old raw-JSON
  // card, read as a second unreadable thing). Returning null keeps the #4685
  // guarantee — this component still emits no question content — without
  // doubling up the pending state.
  if (pendingPermission) return null

  // #9072 — visible, disabled, content-free until the permission it is waiting
  // for arrives (then the gate above takes over) or the bound passes.
  if (awaitingPermission && answered == null) {
    return (
      <div className="question-prompt question-prompt--awaiting" data-testid="question-prompt-awaiting-permission" role="status" aria-disabled="true">
        Waiting for permission…
      </div>
    )
  }

  const isMultiQuestion = Array.isArray(questions) && questions.length > 1

  // #4666 / #4735 / #4731 — TUI / CLI sessions: permission-hook denies any
  // AskUserQuestion with `questions[]` length > 1 because the TUI keystroke
  // driver can't reliably answer combined forms. The dashboard still
  // receives the tool_use event (broadcast is independent of the deny),
  // so we render a non-interactive notice to prevent misrouted answers
  // via `_pendingUserAnswer`. SDK-mode sessions (#4731) flip
  // `allowMultiQuestion` on and render the live `MultiQuestionForm` so
  // per-question answers reach the SDK's canUseTool callback natively
  // (`PermissionManager.respondToQuestion`,
  // `packages/server/src/permission-manager.js`).
  if (isMultiQuestion && answered == null) {
    if (allowMultiQuestion) {
      return <MultiQuestionForm questions={questions} onSelect={onSelect} />
    }
    return <MultiQuestionDeferredNotice count={questions.length} />
  }

  // #5776 — a SINGLE-question multiSelect renders as a checkbox form (reusing
  // MultiQuestionForm, which handles a length-1 array and emits an answersMap
  // keyed by question text with the chosen labels as a string[]). Without this
  // it would fall through to SingleQuestionPrompt's radio buttons and the user
  // could only pick one. Gated by allowSingleMultiSelect so claude-cli (no
  // structured-answer channel) keeps the single-select fallback.
  const isSingleMultiSelect = isSingleMultiSelectForm(questions)
  if (isSingleMultiSelect && answered == null && allowSingleMultiSelect) {
    return <MultiQuestionForm questions={questions} onSelect={onSelect} />
  }

  return (
    <SingleQuestionPrompt
      question={question}
      options={options}
      answered={answered}
      onSelect={onSelect}
    />
  )
}

/**
 * #4666 — non-interactive placeholder shown when the TUI emitted a
 * multi-question AskUserQuestion. The permission-hook will deny the
 * combined form and force Claude to re-emit one question at a time;
 * those single-question retries render with the normal interactive UI.
 */
function MultiQuestionDeferredNotice({ count }: { count: number }) {
  return (
    <div
      className="question-prompt question-prompt--deferred"
      data-testid="multi-question-deferred-notice"
      role="status"
    >
      <div className="question-text">
        Claude tried to ask {count} questions at once. Waiting for it to retry one at a time…
      </div>
    </div>
  )
}

/**
 * #4604 Chunk B — N-question form. Each question gets its own selection
 * control (radio for single-select, checkboxes for multiSelect); the
 * single Submit button at the bottom fires `onSelect(answersMap)` with
 * one entry per question. Multi-select values are emitted as native
 * `string[]` (#4621) — the wire schema accepts `string | string[]`
 * directly, so no JSON encoding is required and the server's TUI driver
 * receives the chosen labels without a round-trip through JSON.parse.
 *
 * #4735 — multi-select values are emitted as native `string[]` arrays
 * via the widened wire shape (`Record<string, string | string[]>`).
 * Pre-#4735 builds JSON-stringified the array into a single string for
 * back-compat; the server still accepts both shapes
 * (`ClaudeTuiSession.resolveQuestionDigits` parses JSON or comma-joined
 * strings, `PermissionManager.respondToQuestion` passes the value
 * through unchanged so the SDK receives the array on its canUseTool
 * callback).
 *
 * #4666 / #4735 — gated behind `allowMultiQuestion` in `QuestionPrompt`
 * so TUI sessions fall back to the deferred notice (the TUI keystroke
 * driver can't reliably answer combined multi-question forms). SDK /
 * BYOK / Codex sessions render this form directly because the SDK's
 * canUseTool delivery accepts per-question answers natively (#4731).
 */
export interface MultiQuestionFormProps {
  questions: ChatMessageQuestion[]
  onSelect: (answersMap: MultiQuestionAnswersMap) => void
}

export function MultiQuestionForm({ questions, onSelect }: MultiQuestionFormProps) {
  // State per question: single-select holds the chosen value string,
  // multi-select holds an array of chosen value strings. Indexed by
  // question position so duplicate question texts don't collide.
  const [singleSelectByIdx, setSingleSelectByIdx] = useState<Record<number, string>>({})
  const [multiSelectByIdx, setMultiSelectByIdx] = useState<Record<number, string[]>>({})
  const submittedRef = useRef(false)
  // #4624 — stable id prefix for aria-labelledby. Each question text gets
  // `${labelIdPrefix}-${idx}` so duplicate question texts don't collide
  // and screen readers can announce the group label.
  const labelIdPrefix = useId()

  // #5800 — selection state + answersMap-builder + canSubmit derivation
  // now live in `@chroxy/store-core` (shared with the app's
  // MultiQuestionForm). Markup, testIDs, and the emitted answersMap shape
  // are unchanged; only the logic moved.
  const handleRadioChange = (idx: number, value: string) => {
    setSingleSelectByIdx((prev) => setSingleSelect(prev, idx, value))
  }

  const handleCheckboxToggle = (idx: number, value: string) => {
    setMultiSelectByIdx((prev) => toggleMultiSelect(prev, idx, value))
  }

  const handleSubmit = () => {
    if (submittedRef.current) return
    submittedRef.current = true
    onSelect(buildAnswersMap(questions, { singleSelectByIdx, multiSelectByIdx }))
  }

  const formState = { singleSelectByIdx, multiSelectByIdx }
  const canSubmit = computeCanSubmit(questions, formState)
  // #8222: "N of M answered", only while Submit is disabled.
  const submitReason = deriveSubmitReason(questions, formState)
  const submitReasonId = `${labelIdPrefix}-submit-reason`

  return (
    <div className="question-prompt question-prompt--multi" data-testid="question-prompt-multi">
      {questions.map((q, idx) => {
        const isMultiSelect = q.multiSelect === true
        const labelId = `${labelIdPrefix}-q-${idx}`
        return (
        <div key={`q-${idx}`} className="question-prompt-multi-row" data-testid={`question-multi-row-${idx}`}>
          <div className="question-text" id={labelId}>{q.question}</div>
          <div
            className={`question-options${isMultiSelect ? ' question-options--multi' : ''}`}
            role={isMultiSelect ? 'group' : 'radiogroup'}
            aria-labelledby={labelId}
            {...(isMultiSelect ? {} : { 'aria-required': true })}
          >
            {q.options.map((opt) => {
              const inputId = `q-${idx}-${opt.value}`
              const inputName = `q-${idx}`
              const isMulti = q.multiSelect === true
              const isChecked = isMulti
                ? (multiSelectByIdx[idx] || []).includes(opt.value)
                : singleSelectByIdx[idx] === opt.value
              return (
                <label
                  key={opt.value}
                  htmlFor={inputId}
                  className={`question-option question-option--${isMulti ? 'checkbox' : 'radio'}${isChecked ? ' chosen' : ''}`}
                  data-testid={`question-multi-option-${idx}-${opt.value}`}
                >
                  <input
                    id={inputId}
                    type={isMulti ? 'checkbox' : 'radio'}
                    name={inputName}
                    checked={isChecked}
                    onChange={() => isMulti ? handleCheckboxToggle(idx, opt.value) : handleRadioChange(idx, opt.value)}
                  />
                  <span>{opt.label}</span>
                </label>
              )
            })}
          </div>
        </div>
        )
      })}
      <div className="question-multi-submit-row">
        <button
          type="button"
          className="question-multi-submit"
          data-testid="question-multi-submit"
          disabled={!canSubmit}
          aria-disabled={!canSubmit}
          aria-describedby={describedBy(submitReasonId, submitReason)}
          onClick={handleSubmit}
        >
          Submit
        </button>
        <DisabledReason id={submitReasonId} reason={submitReason} testId="question-multi-submit-reason" />
      </div>
    </div>
  )
}

interface SingleQuestionPromptProps {
  question: string
  options: { label: string; value: string }[]
  answered?: string
  onSelect: (value: string | OtherFreeformAnswer) => void
}

function SingleQuestionPrompt({ question, options, answered, onSelect }: SingleQuestionPromptProps) {
  const [text, setText] = useState('')
  const [otherActive, setOtherActive] = useState(false)
  // #4651 — when the user clicks the Other option button, stash the option's
  // label so handleSubmit can emit it back to the server. The server uses
  // the label to resolve Other → 1-indexed digit (claude TUI hotkey) and
  // then writes the digit BEFORE the freeform text so the TUI's text-
  // input prompt is open when the text lands. Default 'Other' covers the
  // synthesized-sentinel case (#3746) where options[*].value ===
  // OTHER_OPTION_VALUE but no real option carries that label.
  const [otherLabel, setOtherLabel] = useState<string>('Other')
  // #4312: post-answer the option block collapses to a one-line summary;
  // user can re-expand to inspect the full disabled-button list. Default
  // collapsed once `answered` is set, including the remote-answered case
  // (markPromptAnsweredByRequestId) since render keys off `answered`.
  const [optionsExpanded, setOptionsExpanded] = useState(false)
  const submittedRef = useRef(false)

  // Reset "Other" UI mode when the prompt becomes answered (#3746 review).
  // Without this, otherActive would stay true after an answer arrives from
  // another client, and the component's render flags (`showOptions` vs
  // `showFreeText`) would depend on lingering local UI state instead of
  // server-authoritative `answered`. Belt-and-suspenders alongside the
  // `answered != null` gate in showOptions.
  useEffect(() => {
    if (answered != null && otherActive) {
      setOtherActive(false)
      setText('')
    }
  }, [answered, otherActive])

  const handleSubmit = () => {
    if (submittedRef.current) return
    const trimmed = text.trim()
    if (!trimmed) return
    submittedRef.current = true
    // #4651 — when the user reached this form by clicking the "Other"
    // option (otherActive), emit the structured payload so the server
    // can drive the two-stage TUI write (Other digit → text-input prompt
    // → freeform text + Enter). When otherActive is false the user is
    // in the zero-options free-text-only path (#1245) — keep emitting
    // a plain string so the server's existing free-text handler
    // continues to work unchanged.
    if (otherActive) {
      onSelect({ otherLabel, freeformText: trimmed })
    } else {
      onSelect(trimmed)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // #8064 — don't submit on the Enter that commits an IME composition
    // (Japanese/Chinese/Korean, …). `isComposing` is the standard signal;
    // `keyCode === 229` is the Safari fallback (its "still composing"
    // sentinel keyCode).
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      handleSubmit()
    }
  }

  const handleOptionClick = (value: string) => {
    if (value === OTHER_OPTION_VALUE) {
      // #4651 — capture the label of the option the user actually clicked
      // so the freeform payload carries the right label for the server's
      // digit lookup. Synthetic sentinel options use the label 'Other';
      // model-supplied custom labels (rare) preserve their text.
      const clicked = options.find((o) => o.value === value)
      setOtherLabel(clicked?.label || 'Other')
      setOtherActive(true)
      return
    }
    onSelect(value)
  }

  const answeredMatchesOption =
    answered != null && options.some((o) => o.value === answered)
  const isFreeTextAnswered = answered != null && !answeredMatchesOption
  const showFreeText =
    !answered && (options.length === 0 || otherActive)
  // Show option buttons whenever there are options to render — but hide them
  // when the answer is free-text (avoid the mixed disabled-buttons-plus-answer
  // state) and while the user is in "Other" mode without an answer yet. Once
  // an answer arrives, ignore lingering otherActive so the chosen option still
  // renders (e.g. when another client answers while local Other mode is open).
  const showOptions =
    options.length > 0 && !isFreeTextAnswered &&
    (answered != null || !otherActive)

  // #8336 / #8470: a question that ended with no answer (cut off by a daemon
  // restart, replaced by a newer question, or this client's answer never reached
  // it). It is NOT answered, so it gets no "✓" and none of the answered-summary
  // chrome (the options it would list were never chosen): just the question and an
  // honest notice. Placed after every hook above, so the hook order is unchanged.
  const ended = questionEndedNotice(answered)
  if (ended) {
    return (
      <div className={`question-prompt question-prompt--${ended.kind}`} data-testid="question-prompt">
        <div className="question-text">{question}</div>
        <div className="question-interrupted" data-testid={`question-${ended.kind}`} role="status">
          <span className="question-interrupted-marker" aria-hidden="true">⚠</span>
          <span className="question-interrupted-label">{ended.label}</span>
        </div>
      </div>
    )
  }

  // #4312: once answered, default to a collapsed one-line summary. The
  // disabled-button list still renders behind a chevron toggle for users
  // who want to re-inspect the original options.
  const isAnsweredWithOption = answered != null && answeredMatchesOption
  const chosenLabel = isAnsweredWithOption
    ? (options.find((o) => o.value === answered)?.label ?? answered)
    : undefined
  const showCollapsedSummary = isAnsweredWithOption && !optionsExpanded
  const showExpandedOptions = showOptions && (answered == null || optionsExpanded)

  return (
    <div className="question-prompt" data-testid="question-prompt">
      <div className="question-text">{question}</div>
      {showCollapsedSummary && (
        <button
          type="button"
          className="question-answered-summary"
          data-testid="question-answered-summary"
          aria-expanded={false}
          onClick={() => setOptionsExpanded(true)}
        >
          <span className="question-answered-marker" aria-hidden="true">✓</span>
          <span className="question-answered-label">{chosenLabel}</span>
          <span className="question-answered-chevron" aria-hidden="true">▸</span>
        </button>
      )}
      {showExpandedOptions && (
        <>
          {isAnsweredWithOption && (
            <button
              type="button"
              className="question-answered-summary question-answered-summary--expanded"
              data-testid="question-answered-summary"
              aria-expanded={true}
              onClick={() => setOptionsExpanded(false)}
            >
              <span className="question-answered-marker" aria-hidden="true">✓</span>
              <span className="question-answered-label">{chosenLabel}</span>
              <span className="question-answered-chevron" aria-hidden="true">▾</span>
            </button>
          )}
          <div className="question-options">
            {options.map((opt) => (
              <button
                key={opt.value}
                className={`question-option${answered === opt.value ? ' chosen' : ''}`}
                disabled={answered != null}
                onClick={() => handleOptionClick(opt.value)}
                type="button"
              >
                {opt.label}
              </button>
            ))}
          </div>
        </>
      )}
      {showFreeText && (
        <div className="question-freetext">
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type your response…"
            aria-label="Your response"
            className="question-freetext-input"
            autoFocus={otherActive}
          />
          <button type="button" onClick={handleSubmit} disabled={!text.trim()} className="question-freetext-send">
            Send
          </button>
          {otherActive && (
            <button
              type="button"
              onClick={() => {
                setOtherActive(false)
                setText('')
              }}
              className="question-freetext-cancel"
            >
              Cancel
            </button>
          )}
        </div>
      )}
      {isFreeTextAnswered && (
        <div className="question-answered" data-testid="question-answered-summary">
          <span className="question-answered-marker" aria-hidden="true">✓</span>
          <span className="question-answered-label">{answered}</span>
        </div>
      )}
    </div>
  )
}
