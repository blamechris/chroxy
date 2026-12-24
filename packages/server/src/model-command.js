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

// `/model`, then whitespace, then the rest; `/modelx` is not the command.
const MODEL_COMMAND_RE = /^\/model(?:\s+([\s\S]*))?$/

// One model id: starts with a letter or digit (so it can never read as an
// option flag once it reaches `--model`), then the characters Claude model ids
// and roster short ids use, with an optional `[1m]` long-context suffix. No
// whitespace, quotes, shell metacharacters or path separators.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[1m\])?$/
export const MODEL_COMMAND_MAX_ID_LENGTH = 128

/**
 * Parse a prompt as a `/model` command.
 *
 * @param {unknown} text
 * @returns {null | { arg: string | null, wellFormed: boolean }} null when the
 *   prompt is not a `/model` command; `arg` null for a bare `/model` (which
 *   only reports the current model and is left to Claude Code); `wellFormed`
 *   false when the argument is not exactly one acceptable model id.
 */
export function parseModelCommand(text) {
  if (typeof text !== 'string') return null
  const m = MODEL_COMMAND_RE.exec(text.trim())
  if (!m) return null
  const arg = (m[1] ?? '').trim()
  if (arg.length === 0) return { arg: null, wellFormed: true }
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
 * The reply for a `/model` argument that is not one model id.
 * @param {string} arg
 */
export function malformedModelCommandMessage(arg) {
  const shown = arg.length > 40 ? `${arg.slice(0, 40)}...` : arg
  return `"/model ${shown}" was not applied: give exactly one model id (letters, digits, '.', '_', ':' or '-'). Pick one from the model list.`
}
