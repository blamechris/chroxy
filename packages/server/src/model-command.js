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

const LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/
// The first token of a line and the rest of it, split on any whitespace.
const LEAD_TOKEN_RE = /^(\S+)\s+(\S[\s\S]*)$/

/**
 * What Claude Code's own slash-command parser makes of a prompt: it trims the
 * whole text, turns NBSP into a space, splits on the single space character only
 * (not tabs, not line breaks), takes the first part without its `/` as the
 * command, and joins and trims the rest as the arguments. So `"/model \nopus"`
 * is the command `model` with the argument `opus`, while `"/model\n\nExplain"`
 * is the (unknown) command `model\n\nExplain`.
 * @param {string} text
 * @returns {null | { command: string, args: string }} null when not a slash command
 */
export function claudeCodeSlashView(text) {
  const t = text.trim().replace(/\u00a0/g, ' ')
  if (!t.startsWith('/')) return null
  const [first, ...rest] = t.split(' ')
  return { command: first.slice(1), args: rest.join(' ').trim() }
}

/** The first non-empty line of a multi-line argument, for the refusal message. */
function firstLineOf(args) {
  return args.split(LINE_BREAK_RE).map((line) => line.trim()).find((line) => line.length > 0) ?? ''
}

// One model id: starts with a letter or digit (so it can never read as an
// option flag once it reaches `--model`), then the characters Claude model ids
// and roster short ids use, with an optional `[1m]` long-context suffix. No
// whitespace, quotes, shell metacharacters or path separators.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[1m\])?$/
export const MODEL_COMMAND_MAX_ID_LENGTH = 128

/**
 * Parse a prompt as a `/model` command. The one classification both the input
 * handler and the provider backstop use. It mirrors what Claude Code will do with
 * the same text (`claudeCodeSlashView`): whatever Claude Code would run as
 * `/model` with an argument (a switch of its own model for one reply) is never
 * classified as bare or as not a command, so it is never let through.
 *
 * - Claude Code's command `model` with arguments, or (conservatively, where
 *   Claude Code's tokenizing is not certain: tabs, other Unicode spaces, case)
 *   a first line whose first whitespace-delimited token is `/model` in any case
 *   followed by more text on that line: the command with an argument.
 *   - one line, `/model <id>` with one acceptable id: well-formed (applied).
 *   - more lines anywhere in the prompt: malformed, flagged `extraLines`.
 *   - anything else: malformed.
 * - Claude Code's command `model` with no arguments, or a first line that is
 *   exactly `/model` followed only by other lines (Claude Code reads that as the
 *   unknown command `model\n...`): the bare command (`arg` null), left to Claude
 *   Code as a bare `/model` always was.
 * - anything else: not the command.
 *
 * Chroxy's id grammar stays stricter than Claude Code's for what is applied.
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
  const t = text.trim().replace(/\u00a0/g, ' ')
  const view = claudeCodeSlashView(t)
  const firstLine = t.split(LINE_BREAK_RE)[0].trim()
  const lead = LEAD_TOKEN_RE.exec(firstLine)
  let args
  if (view && view.command === 'model' && view.args.length > 0) {
    args = view.args
  } else if (lead && lead[1].toLowerCase() === '/model') {
    // `t` is trimmed, so it starts with the first line's first token.
    args = t.slice(lead[1].length).trim()
  } else if ((view && view.command === 'model') || firstLine === '/model') {
    return { arg: null, wellFormed: true }
  } else {
    return null
  }
  if (LINE_BREAK_RE.test(t)) return { arg: firstLineOf(args), wellFormed: false, extraLines: true }
  const wellFormed = args.length <= MODEL_COMMAND_MAX_ID_LENGTH && MODEL_ID_RE.test(args)
  return { arg: args, wellFormed }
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
 * `/model <id>` prompt, or it names EXACTLY the full id the session runs).
 *
 * The exemption is an exact match only. Claude Code resolves an alias such as
 * `opus` with its own table, which need not agree with chroxy's pinned ids, so
 * an alias that chroxy maps to the session's model may still be a switch there.
 * A typed `/model <alias>` never gets here: the input handler answers it
 * (`handleTypedModelCommand`, "already uses ...").
 *
 * @param {unknown} prompt - the exact text Claude Code would receive
 * @param {string|null} sessionModel - the session's stored (resolved) model
 * @returns {string|null}
 */
export function modelCommandMismatch(prompt, sessionModel) {
  const parsed = parseModelCommand(prompt)
  if (!parsed || parsed.arg === null) return null
  if (parsed.wellFormed && sessionModel && parsed.arg === sessionModel) return null
  return MODEL_COMMAND_USE_PICKER
}

// Reached only by a `/model` the input handler did not apply (another route), so
// it never tells the person to type the command they may just have typed.
export const MODEL_COMMAND_USE_PICKER =
  'The /model command was not sent to Claude Code: it would switch the model for one reply only, not for this session. Change the model from the model list.'

/**
 * #9958: the refusal for a provider that cannot switch models (claude-tui). One
 * text for the input handler, `set_model` and the provider backstop.
 * @param {string} providerId
 */
export function modelSwitchUnsupportedMessage(providerId) {
  return `The active provider '${providerId}' does not support model switching.`
}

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
