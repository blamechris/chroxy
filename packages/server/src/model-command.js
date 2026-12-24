/**
 * `/model <id>` typed into a Claude Code session's chat (#9912).
 *
 * Claude Code treats a `/model <id>` prompt as a local command: it switches the
 * model of THAT process only and answers "Set model to ... for this session
 * only". Chroxy starts every turn with `--model <the session's model>` (the SDK
 * provider passes `options.model` to each query; the CLI provider respawns its
 * process with the new model on `setModel`), so the switch was reported while
 * the next turn ran on the old model and the header never moved.
 *
 * The input handler therefore applies a typed `/model <id>` to the session the
 * way the model picker does (same validation, `setModel`, `model_changed`) and
 * sends NOTHING to the provider: neither provider needs Claude Code to hear the
 * command for the next turn to use the new model, and a prompt that is not
 * exactly the bare command (a skills prefix on the first message, selected
 * context, a continuation transcript, attachments) would be a billed model turn
 * about the text "/model ...". The person is told through `model_changed` (the
 * header and session chip) and a system notice in the session's history.
 *
 * The providers refuse any `/model <id>` that still reaches them naming a model
 * other than the session's (`BaseSession._refuseMismatchedModelCommand`).
 *
 * Only a provider with `static nativeModelCommand = true` is handled: one that
 * runs Claude Code, where the prompt would otherwise be a local switch.
 */

// Only the FIRST line can be the command: `/model`, then whitespace, then the
// rest of that line; `/modelx` is not the command. Lines are split first so the
// whitespace can never cross a line break into the rest of a prompt.
const MODEL_COMMAND_RE = /^\/model(?:\s+(.*))?$/
const LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/

// One model id: starts with a letter or digit (so it can never read as an
// option flag once it reaches `--model`), then the characters Claude model ids
// and roster short ids use, with an optional `[1m]` long-context suffix. No
// whitespace, quotes, shell metacharacters or path separators.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[1m\])?$/
export const MODEL_COMMAND_MAX_ID_LENGTH = 128

/**
 * Parse a prompt as a `/model` command. The one classification both the input
 * handler and the provider backstop use:
 *
 * - `/model <id>` alone (one line): the command.
 * - `/model <anything else>` alone: the command, malformed.
 * - a bare `/model` line, alone or followed by more lines: the bare command
 *   (`arg` null), left to Claude Code as a bare `/model` always was.
 * - a first line `/model <something>` with more lines after it: malformed and
 *   flagged `extraLines`. Claude Code would still read that first line as a
 *   switch of its own model for one reply, so it is never let through.
 *
 * @param {unknown} text
 * @returns {null | { arg: string | null, wellFormed: boolean, extraLines?: true }}
 *   null when the prompt is not a `/model` command; `arg` null for a bare
 *   `/model` (which only reports the current model and is left to Claude Code);
 *   `wellFormed` false when the argument is not exactly one acceptable model id
 *   or more lines follow it (`extraLines`).
 */
export function parseModelCommand(text) {
  if (typeof text !== 'string') return null
  const [firstLine, ...rest] = text.trim().split(LINE_BREAK_RE)
  const m = MODEL_COMMAND_RE.exec(firstLine.trim())
  if (!m) return null
  const arg = (m[1] ?? '').trim()
  if (arg.length === 0) return { arg: null, wellFormed: true }
  if (rest.length > 0) return { arg, wellFormed: false, extraLines: true }
  const wellFormed = arg.length <= MODEL_COMMAND_MAX_ID_LENGTH && MODEL_ID_RE.test(arg)
  return { arg, wellFormed }
}

/** True when the provider class runs Claude Code, which handles `/model` itself. */
export function handlesNativeModelCommand(ProviderClass) {
  return !!ProviderClass && ProviderClass.nativeModelCommand === true
}

/**
 * The provider-side backstop: a `/model <id>` prompt about to reach Claude Code
 * while the session runs a DIFFERENT model would switch only that process, so
 * the reply would claim a model the next turn does not use. Returns the
 * refusal message for that case, null when the prompt may go through (not a
 * `/model <id>` prompt, or it names the session's own model).
 *
 * @param {unknown} prompt
 * @param {string|null} sessionModel - the session's stored (resolved) model
 * @param {(id: string) => string} resolveModelId - short id / alias to full id
 * @returns {string|null}
 */
export function modelCommandMismatch(prompt, sessionModel, resolveModelId) {
  const parsed = parseModelCommand(prompt)
  if (!parsed || parsed.arg === null) return null
  if (parsed.wellFormed && sessionModel && resolveModelId(parsed.arg) === sessionModel) return null
  return MODEL_COMMAND_USE_PICKER
}

// Reached only by a `/model` the input handler did not apply (another route), so
// it never tells the person to type the command they may just have typed.
export const MODEL_COMMAND_USE_PICKER =
  'The /model command was not sent to Claude Code: it would switch the model for one reply only, not for this session. Change the model from the model list.'

/**
 * The reply for a `/model` argument that is not one model id, or that has more
 * lines after it (`extraLines`, from `parseModelCommand`).
 * @param {string} arg
 * @param {{ extraLines?: boolean }} [parsed]
 */
export function malformedModelCommandMessage(arg, { extraLines = false } = {}) {
  const shown = arg.length > 40 ? `${arg.slice(0, 40)}...` : arg
  if (extraLines) {
    return `"/model ${shown}" was not applied: send /model and the model id on its own, as the whole message, with nothing on the lines after it.`
  }
  return `"/model ${shown}" was not applied: give exactly one model id (letters, digits, '.', '_', ':' or '-'). Pick one from the model list.`
}
