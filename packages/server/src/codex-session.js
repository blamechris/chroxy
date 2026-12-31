import { assistantResponseText } from './assistant-response.js'
import { JsonlSubprocessSession } from './jsonl-subprocess-session.js'
import { CODEX_EXEC_CUSTOMIZATION } from './provider-customization.js'
import { buildBaseSessionOpts } from './base-session.js'
import { homedir } from 'os'
import { join } from 'path'
import { resolveBinary } from './utils/resolve-binary.js'
import { buildSpawnEnv } from './utils/spawn-env.js'
import { assertSafeArgvValue } from './utils/argv-safety.js'
import {
  CONTEXT_WINDOW_HEADROOM,
  getRatchetCap,
  maybeRatchetContextWindow,
} from './utils/context-window-learn.js'
import { nonNegInt } from './usage-normalize.js'
import { BILLING_CLASSES } from './billing-class.js'
import { hasCodexOAuthCreds } from './auth-probes.js'
import { getRegistryForProvider } from './models.js'
import {
  getCodexCatalogRow,
  getCodexCatalogRows,
  hasCodexCatalog,
  refreshCodexModels,
} from './codex-model-catalog.js'
import {
  CODEX_SANDBOX_MODES as PROTOCOL_CODEX_SANDBOX_MODES,
  CODEX_DEFAULT_SANDBOX as PROTOCOL_CODEX_DEFAULT_SANDBOX,
} from '@chroxy/protocol'

/**
 * Manages a Codex CLI session using `codex exec --json`.
 *
 * Implements the same EventEmitter interface as SdkSession/CliSession so
 * SessionManager and WsServer work identically regardless of provider.
 *
 * Codex CLI outputs JSONL events via --json flag:
 *   thread.started  { thread_id }
 *   turn.started    {}
 *   item.completed  { item: { id, type, text, ... } }
 *   turn.completed  { usage: { input_tokens, output_tokens, cached_input_tokens } }
 *
 * Events emitted (standard provider contract):
 *   ready        { model }
 *   stream_start { messageId }
 *   stream_delta { messageId, delta }
 *   stream_end   { messageId }
 *   tool_start   { messageId, toolUseId, tool, input }
 *   tool_result  { toolUseId, result }
 *   result       { cost, duration, usage, sessionId }
 *                usage is the DISJOINT split (#6718): the wire's
 *                `cached_input_tokens` is a subset of `input_tokens`, so it is
 *                re-emitted as `cache_read_input_tokens` with input reduced by
 *                that amount. See _mapUsage().
 *   error        { message }
 */

/**
 * No default model is hard-coded here.
 *
 * Previously this module shipped `DEFAULT_MODEL = 'gpt-5.4'`, which pinned
 * the server to a specific Codex release and caused `codex exec -c model=...`
 * to fail whenever that version wasn't available on the host. Instead we now
 * pass `null` through to `BaseSession` when no model is supplied, and
 * `buildCodexArgs()` below omits the `-c model=...` override so Codex CLI
 * falls back to whatever default is configured in `~/.codex/config.toml`.
 */
const DEFAULT_MODEL = null

// Resolve the codex binary once at module load. Under a GUI launch
// (e.g. Tauri on macOS) PATH is minimal and may exclude the user's
// install dir — fall through to known locations so `spawn()` succeeds.
// Covers curl|sh installers (~/.local/bin) and `npm install -g` without
// sudo (~/.npm-global/bin).
const BINARY_CANDIDATES = [
  join(homedir(), '.local/bin/codex'),
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
  '/usr/bin/codex',
  join(homedir(), '.npm-global/bin/codex'),
]

// NOTE: the codex binary is intentionally NOT cached in a module-load const.
// A frozen path is spawned even after XProtect/Gatekeeper quarantines or moves
// the binary out from under a long-running daemon (#6708 defect #3). The
// `resolvedBinary` getter re-resolves fresh per access instead.

/**
 * Codex CLI sandbox modes. Source: `codex exec --sandbox <MODE>` accepts
 * exactly these three values (verified against codex-cli 0.128.0). Exported
 * so tests and consumers can pin the canonical list without re-declaring it.
 */
// #6689: single-sourced from @chroxy/protocol (the wire contract) so the
// server, the create_session schema, and both client selectors share exactly
// one list. Frozen re-export preserves the pre-#6689 API for the server
// consumers that already `import { CODEX_SANDBOX_MODES } from './codex-session.js'`.
export const CODEX_SANDBOX_MODES = Object.freeze([...PROTOCOL_CODEX_SANDBOX_MODES])

/**
 * Default sandbox mode when nothing overrides it. Matches the #3846 stopgap
 * — Codex would otherwise fall back to read-only in any non-trusted dir and
 * be unable to edit files in fresh chroxy sessions.
 */
export const CODEX_DEFAULT_SANDBOX = PROTOCOL_CODEX_DEFAULT_SANDBOX

/**
 * Module-level cache of invalid `CHROXY_CODEX_SANDBOX` values we have
 * already warned about (#3981). Because `resolveCodexSandbox()` runs on
 * every `sendMessage()`, a single typo in an operator's environment would
 * otherwise spam `console.warn` for every turn of every session for the
 * lifetime of the server. We still want loud-on-first-call so the typo is
 * discoverable, but bounded volume after that — one log line per distinct
 * bad value per process.
 *
 * Keyed by the trimmed raw string so a later typo-correction to a *different*
 * invalid value still surfaces. Never cleared; the set is bounded by the
 * number of distinct invalid values an operator types, which in practice is
 * 1 or 2.
 */
const _warnedSandboxValues = new Set()

/**
 * Resolve the Codex sandbox mode from the environment (#3847).
 *
 * Operators may pin a non-default sandbox without source edits by setting
 * `CHROXY_CODEX_SANDBOX` to one of {@link CODEX_SANDBOX_MODES}. Unknown values
 * log a warning (once per distinct value per process — see #3981) and fall
 * back to {@link CODEX_DEFAULT_SANDBOX} — refusing to start the whole server
 * would be the wrong failure mode for a stopgap env knob, and a silent
 * fall-through would hide typos.
 *
 * Read at call time (not module-load time) so the override responds to test
 * harnesses, hot reload, and in-process env changes.
 *
 * #6638: a per-session `override` (from create_session `codexSandbox`) wins over
 * the env when it is a valid mode — so a session can pick read-only / full-access
 * without changing the server-wide env. An invalid override is ignored and the
 * env → default resolution proceeds (the schema already gates the wire value, so
 * this only bites an internal caller passing garbage).
 *
 * @param {string} [override] - per-session sandbox mode, wins over the env if valid
 * @returns {'read-only'|'workspace-write'|'danger-full-access'}
 */
export function resolveCodexSandbox(override) {
  if (typeof override === 'string' && CODEX_SANDBOX_MODES.includes(override.trim())) {
    return override.trim()
  }
  const raw = process.env.CHROXY_CODEX_SANDBOX
  if (typeof raw !== 'string' || raw.length === 0) return CODEX_DEFAULT_SANDBOX
  const trimmed = raw.trim()
  if (trimmed.length === 0) return CODEX_DEFAULT_SANDBOX
  if (CODEX_SANDBOX_MODES.includes(trimmed)) return trimmed
  // Case-sensitive match — Codex CLI is case-sensitive on these values, so
  // silently coercing `Read-Only` would mask a typo that would have failed
  // loudly downstream.
  if (!_warnedSandboxValues.has(trimmed)) {
    _warnedSandboxValues.add(trimmed)
    console.warn(
      `[codex] CHROXY_CODEX_SANDBOX="${trimmed}" is not a valid sandbox mode `
      + `(expected one of: ${CODEX_SANDBOX_MODES.join(', ')}); `
      + `falling back to ${CODEX_DEFAULT_SANDBOX}`,
    )
  }
  return CODEX_DEFAULT_SANDBOX
}

/**
 * Serialize a string as a TOML **basic string** for a `codex exec -c key=<v>`
 * override. Exported for unit testing.
 *
 * Why this exists (#7766): before #7727 the `model` id reaching
 * `buildCodexArgs` was always one of six compiled-in literals, so raw
 * interpolation into `model="${id}"` was safe by construction. Tri-state
 * validation removed that construction — on the unrestricted branch the id is
 * an arbitrary operator-supplied string — and argv-shape safety (one element,
 * no shell) does NOT extend to the TOML grammar codex parses that element
 * under. That is the "validated value handed on to something that parses it
 * under a different grammar" entry in `docs/false-safety-guards.md`.
 *
 * JSON's string escaping is a SUBSET of TOML 1.0's basic-string escaping with
 * exactly two known exceptions, both listed below: `JSON.stringify` escapes
 * `"` and the backslash, emits the short forms `\\b \\f \\n \\r \\t` that TOML
 * also defines, and `\\uXXXX` for every other control character — all of which
 * TOML accepts. Everything else passes through unchanged, which is why an
 * ordinary id still round-trips to the byte-identical `model="gpt-5-codex"`
 * this produced before.
 *
 * Exception 1 — DEL (U+007F). The one character TOML forbids raw in a basic
 * string but JSON leaves alone, so it is escaped afterwards by the `.replace`
 * below.
 *
 * Exception 2 — a LONE SURROGATE, and it is NOT fixed here. ES2019
 * well-formed `JSON.stringify` emits `\\udXXX` for an unpaired surrogate
 * (`toTomlBasicString('a\\uD800b')` → `"a\\ud800b"`), but TOML's `\\uXXXX`
 * must name a Unicode SCALAR value and a surrogate is not one, so that output
 * is invalid TOML. Reachable post-#7727: on the unrestricted branch
 * `handleSetModel` only trims and checks non-empty, so a client can send
 * `{"model":"\\ud800"}`. The outcome is a CLOSED failure — codex's own TOML
 * parser rejects the `-c` override and the turn errors out; the value is still
 * one argv element, there is no shell, and no second `-c` appears, so nothing
 * escapes into the grammar. It is deliberately NOT stripped or replaced: the
 * contract these tests pin is escaped-not-sanitised, and silently rewriting an
 * id would mangle a value the operator supplied rather than surface a bad one.
 *
 * @param {string} value
 * @returns {string} a quoted, escaped TOML basic string
 */
export function toTomlBasicString(value) {
  return JSON.stringify(String(value)).replace(/\u007f/g, '\\u007F')
}

/**
 * Build the argv passed to `codex exec`. Exported for unit testing.
 *
 * `--skip-git-repo-check` is always passed: chroxy owns its own session-trust
 * gate, and Codex's git-repo heuristic refuses non-git directories outright
 * with a bare `exit 1`, which surfaced as an undiagnosable error in the UI
 * (#3834).
 *
 * REVISIT (#3840): if chroxy ever grows a directory-trust prompt (i.e. a
 * per-cwd "you've never opened this directory before, allow?" confirmation
 * driven by chroxy's UX, distinct from the skills-content `trustStore` in
 * `base-session.js`), gate this flag on that confirmation — pass it for
 * trusted cwds, omit it for untrusted ones so Codex's own git-repo heuristic
 * adds a second line of defense. Until that UX lands, always-on is correct
 * because the user picking a cwd in chroxy IS today's trust signal.
 *
 * `--sandbox <mode>` is always passed (#3837 stopgap): without it Codex
 * falls back to `read-only` in any directory that isn't explicitly listed
 * under `[projects."…"]` with `trust_level = "trusted"` in
 * `~/.codex/config.toml`, which makes Codex unable to write files in
 * fresh chroxy sessions and looks like a chroxy bug. The user picking
 * a directory in chroxy IS the trust signal, so `workspace-write` is the
 * right default. Operators may override the default via the
 * `CHROXY_CODEX_SANDBOX` env var (#3847) — e.g. on a multi-tenant host
 * where Codex should start `read-only` until the user opts in. A
 * per-session sandbox selector is tracked separately under #3837.
 *
 * SECURITY INVARIANT (#3843, #3869): `text`, `model`, and `threadId` are
 * interpolated into argv passed directly to `spawn()` — no shell, so shell
 * metacharacters can't escape.
 *
 * - `model` is serialized into `-c model=<toml basic string>` *without*
 *   re-validation here. **The caller-side gate is TRI-STATE since #7727 and is
 *   NOT an allowlist in general** — `CodexSession.getAllowedModels()` returns
 *   the binary's own catalog ids when it has one and `null` (unrestricted)
 *   when it does not, so pre-#7727 statements that this argument is always one
 *   of six compiled-in ids are no longer true. Read that as: on the
 *   unrestricted branch this receives an arbitrary non-empty string the
 *   operator asked for (`handleSetModel` still rejects a non-string /
 *   whitespace-only id, and `providers.allowAnyModel` could already produce
 *   exactly this before #7727).
 *
 *   TWO independent things keep that safe, and the second is new in #7766
 *   because the first was being asked to do work it cannot do:
 *
 *   1. `spawn()` without a shell, so the value is ONE argv element: no shell
 *      metacharacter can escape into a second process, and no second `-c`
 *      override can be introduced. That bounds the blast radius to "whatever
 *      codex's own TOML parser makes of this one element".
 *   2. `toTomlBasicString()` escapes the value, so it cannot escape the TOML
 *      string EITHER. This prose used to stop at (1) and claim that a quote
 *      merely produced "invalid TOML that Codex CLI rejects" — an unverified
 *      claim about a third-party parser's error handling, standing in for
 *      escaping we were not doing (`docs/false-safety-guards.md`: a guard
 *      whose comment describes a stronger check than its code performs). A
 *      `"` plus a newline is a plausible way to close the string and open a
 *      second key INSIDE the same argv element, and an argv-shape assertion
 *      says nothing about that. Escaping removes the question rather than
 *      answering it.
 *
 *   `tests/codex-session.test.js` executes both halves against a hostile id —
 *   the argv shape, the escaping, and the absence of a `shell` option on the
 *   spawn path — so neither claim survives only in prose (#7646).
 *
 * - `threadId` (#3865) is **trusted because it comes from Codex CLI's own
 *   `thread.started` JSONL stdout** — captured in `_processJsonlLine`, never
 *   from user input. If a future caller wires this to a different source
 *   (e.g. a user-supplied resume input from the dashboard), validate it as a
 *   UUID first. Note that `codex exec resume <id>` silently falls back to a
 *   *new* thread when the id is malformed or unknown rather than erroring —
 *   so a "resume isn't resuming" bug report likely means the threadId path
 *   is wrong, not that the CLI rejected the value.
 *
 * If a future refactor exposes `buildCodexArgs` to a new caller (e.g. an
 * alternate spawn path), preserve these invariants or add validation here.
 *
 * @param {string} text   User prompt
 * @param {string|null} model  Optional model ID. The caller-side gate is
 *                              TRI-STATE since #7727, so this is NOT
 *                              guaranteed to come from an allowlist — see the
 *                              SECURITY INVARIANT above for what does hold. If
 *                              falsy, no `-c model=` flag is appended — Codex
 *                              CLI uses its own default.
 * @param {string|null} threadId  Optional Codex thread_id captured from a
 *                                 previous turn's `thread.started` event.
 *                                 When set, switches to `exec resume <id>`
 *                                 form so the CLI replays prior conversation
 *                                 state instead of treating each message as
 *                                 a fresh thread (#3865).
 * @param {string} [sandboxOverride]  #6638 — per-session sandbox mode; wins over
 *                                 the CHROXY_CODEX_SANDBOX env / default if valid.
 * @returns {string[]}
 */
export function buildCodexArgs(text, model, threadId = null, sandboxOverride = undefined) {
  // INVARIANT 1: --sandbox must be passed to the parent `exec`, not to the
  // `resume` subcommand. `codex exec resume --sandbox ...` errors out with
  // `unexpected argument '--sandbox' found` (verified against codex-cli
  // 0.128.0, still true on 0.154.0) because --sandbox is only declared on the
  // parent `exec` command. Keep --sandbox BEFORE the `resume` subcommand.
  //
  // INVARIANT 2 (#7342/#7291): `text` is TERMINATED, never bare. It is the raw
  // client chat message, and it used to sit in a bare positional slot on both
  // branches, where codex option-PARSED it. Measured on codex-cli 0.154.0:
  //
  //   codex exec "- first bullet" --json …
  //     → error: unexpected argument '- ' found
  //       tip: to pass '- ' as a value, use '-- - '            (exit 2)
  //   codex exec --sandbox read-only resume <id> "--thread-source=x" --json …
  //     → consumed as an OPTION; the prompt slot falls empty and codex drops
  //       to "Reading prompt from stdin..."                    (exit 1)
  //
  // `resume` also declares --dangerously-bypass-approvals-and-sandbox, so the
  // second shape was a sandbox-escape primitive and not merely a parse bug. A
  // leading dash is LEGITIMATE input ("- first bullet"), so the fix is the `--`
  // terminator (utils/argv-safety.js case 2), not rejection.
  //
  // Everything after `--` is POSITIONAL, which is why every flag — and the
  // resume SESSION_ID, itself a positional — is emitted BEFORE it, and why
  // `text` must stay the LAST element. Appending a flag after it would silently
  // turn that flag into part of the prompt.
  //
  // #7868 — unlike `text`, `threadId` can never LEGITIMATELY start with `-`:
  // it is chroxy's own identifier (a codex `thread_id`, or a client-supplied
  // resume target already required to be a canonical UUID at the WS layer —
  // see handlers/conversation-handlers.js's CONVERSATION_ID_RE), never free-
  // form chat text. So the correct shape here is case 1 (reject), not a `--`
  // terminator — which would not even help, since the SESSION_ID positional
  // must stay BEFORE the separator (INVARIANT above). Before this, nothing in
  // buildCodexArgs itself constrained threadId's shape: safety depended
  // entirely on every external producer already happening to constrain it,
  // which is the exact "someone remembers to sweep" pattern this issue's own
  // lint exists to close. `resume` declares
  // --dangerously-bypass-approvals-and-sandbox, so a producer that ever
  // relaxed that external constraint would have reopened a sandbox-escape
  // primitive, not just a parse nuisance.
  if (threadId) assertSafeArgvValue(threadId, 'threadId')
  const sandbox = resolveCodexSandbox(sandboxOverride)
  const args = threadId
    ? ['exec', '--sandbox', sandbox, 'resume', '--json', '--skip-git-repo-check']
    : ['exec', '--json', '--skip-git-repo-check', '--sandbox', sandbox]
  if (model) {
    // #7766 — SERIALIZED, not interpolated. See the SECURITY INVARIANT above.
    args.push('-c', `model=${toTomlBasicString(model)}`)
  }
  // Positionals, in order: [SESSION_ID] on the resume form, then the prompt
  // behind the terminator.
  if (threadId) args.push(threadId)
  args.push('--', text)
  return args
}

// Per-provider model metadata — #2956.
//
// #7726 DEMOTED this from "the roster" to a CATALOGUED label/window SEED. The
// binary answers `model/list` with its own roster (codex-model-catalog.js), and
// once that catalog is in hand it REPLACES this list in getFallbackModels() —
// a union would mean a retired model never dies. These six remain as the
// cold-boot seed (before any probe has resolved) and as the label/window
// lookup for an id the catalog does not carry; every row they produce is
// stamped `provenance: 'catalogued'` so a hand-maintained row is LABELLED as
// hand-maintained instead of masquerading as provider truth (the #7348 class).
//
// #7727 finished the demotion: this table is NO LONGER a validation roster at
// all. It is consumed by exactly two things — `CODEX_FALLBACK_MODELS` (the
// cold-boot picker) and `getModelMetadata`'s label/window LOOKUP for a still-
// known id. `getAllowedModels()` reads the catalog and nothing else; there is
// deliberately no `CODEX_ALLOWED_MODELS` constant here for a future edit to
// reach for.
//
// Context-window values come from the OpenAI model docs; `contextWindow` is
// used both in the token-usage HUD and as the Codex-side override for the
// generic 200k default shipped by `models.js`.
//
// #3857: gpt-5 / gpt-5-codex bumped from 272k → 400k. The 272k value was an
// internal pre-launch limit that was never updated when OpenAI shipped the
// public 400k Codex window — surfaced as a permanent 100% footer meter at
// ~321k tokens even though Codex kept responding coherently (issue #3857,
// also captured upstream in openai/codex#19319 + community.openai.com:
// "Input tokens exceed the configured limit of 272,000 tokens"). The runtime
// learn-loop in `_processJsonlLine` ratchets these upward when the SDK
// reports an `input_tokens` value larger than the static entry, so a future
// upstream bump (1M variants on certain plans) self-corrects without
// requiring another source-code change.
const CODEX_MODEL_METADATA = Object.freeze({
  'gpt-5-codex': { label: 'GPT-5 Codex', contextWindow: 400_000 },
  'gpt-5':       { label: 'GPT-5',        contextWindow: 400_000 },
  'gpt-4.1':     { label: 'GPT-4.1',      contextWindow: 1_000_000 },
  'gpt-4o':      { label: 'GPT-4o',       contextWindow: 128_000 },
  'o1':          { label: 'o1',           contextWindow: 200_000 },
  'o3':          { label: 'o3',           contextWindow: 200_000 },
})

/**
 * #7731 (GUARD-1) — the ids of `CODEX_MODEL_METADATA` that the shipped binary
 * NO LONGER OFFERS, declared rather than inferred.
 *
 * The seed above is a hand-maintained list sitting beside a set that moves with
 * OpenAI's releases, which is this repo's #1 recurring defect shape. #7726
 * removed its authority (the binary's `model/list` is the roster) but left it
 * free to ROT: a row nothing serves any more keeps its label/window lookup and
 * keeps seeding the cold-boot picker, and nothing goes red.
 *
 * This roster is what the parity guard (`tests/model-catalog-parity.test.js`)
 * measures the seed against: every seed id must be either present in the
 * producer's own catalog or named HERE, and every id named here must still be
 * in the seed. A retired model therefore has to be declared in a diff instead
 * of lingering, and a stale declaration cannot outlive the row it describes.
 *
 * All six are listed today because none of them is in the roster codex-cli
 * 0.154.0 serves (`gpt-6-astra, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna,
 * gpt-5.5, gpt-5.3-codex-spark` — recorded on epic #7721, comment 5644101381,
 * and restated at the top of `codex-model-catalog.js`). "Deprecated" here means
 * exactly that and nothing more: not offered by the binary this repo has
 * evidence for, kept as a label/window LOOKUP for a historical id. Nothing
 * reads this set at runtime — it changes no roster, no validation and no wire
 * field, so a row's presence here is a claim about the producer, never a
 * behaviour change.
 */
const CODEX_DEPRECATED_SEED_IDS = Object.freeze(new Set([
  'gpt-5-codex',
  'gpt-5',
  'gpt-4.1',
  'gpt-4o',
  'o1',
  'o3',
]))

// #7727 — `CODEX_ALLOWED_MODELS` is DELETED, not merely unreferenced. It was
// `Object.keys(CODEX_MODEL_METADATA)`, returned verbatim by
// `getAllowedModels()`, and it is the frozen-roster lockout this issue retires:
// every model the binary actually serves today (gpt-5.5, gpt-6-astra, …) was
// rejected by it, leaving `providers.allowAnyModel: ["codex"]` as the only way
// to run codex at all (#6378). Removing the NAME is the structural half of the
// fix — a later edit cannot `return` a constant that does not exist, and this
// file no longer holds a six-id array for one to reach for.
const CODEX_FALLBACK_MODELS = Object.freeze(Object.keys(CODEX_MODEL_METADATA).map(id => {
  const meta = CODEX_MODEL_METADATA[id]
  return Object.freeze({
    id,
    label: meta.label,
    fullId: id,
    contextWindow: meta.contextWindow,
    // #7726 — hand-maintained, and says so on the wire.
    provenance: 'catalogued',
  })
}))

/**
 * #7726 — one catalog row to the `{id,label,fullId,contextWindow,...}` entry
 * shape both `getFallbackModels()` and `getModelMetadata()` hand the registry.
 *
 * `contextWindow` is the row's value or explicit `null` — never a fabricated
 * number and never borrowed from a same-named static row. models.js preserves
 * an explicit null instead of substituting DEFAULT_CONTEXT_WINDOW, so the
 * dashboard omits the chip rather than showing an invented 200k (#5418/#5444).
 *
 * `reasoningLevels` / `defaultReasoningLevel` are OMITTED when the row has
 * none, rather than emitted empty: `withModelMetadata` (models.js) skips
 * undefined/null, so an absent key means "not recorded" on the wire, which is
 * the contract #7723 established for these fields.
 */
function catalogEntry(row) {
  const entry = {
    id: row.id,
    label: typeof row.label === 'string' && row.label.length > 0 ? row.label : row.id,
    fullId: row.id,
    contextWindow: Number.isInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : null,
    description: typeof row.description === 'string' ? row.description : '',
    provenance: typeof row.provenance === 'string' && row.provenance.length > 0 ? row.provenance : 'discovered',
  }
  if (Array.isArray(row.reasoningLevels) && row.reasoningLevels.length > 0) {
    entry.reasoningLevels = row.reasoningLevels
  }
  if (typeof row.defaultReasoningLevel === 'string' && row.defaultReasoningLevel.length > 0) {
    entry.defaultReasoningLevel = row.defaultReasoningLevel
  }
  return entry
}

/**
 * Headroom multiplier for the learn-loop. Re-exported from the shared
 * `CONTEXT_WINDOW_HEADROOM` constant in `utils/context-window-learn.js`
 * (#4414) so the value lives in one place and any future provider that
 * adopts the learn-loop picks up the same headroom.
 *
 * Kept exported under the legacy `CODEX_*` name so existing tests and any
 * consumers continue to compile unchanged.
 */
export const CODEX_CONTEXT_WINDOW_HEADROOM = CONTEXT_WINDOW_HEADROOM

/**
 * Sanity cap on the learn-loop ratchet target for the Codex provider —
 * a single `turn.completed` event with a corrupt or malicious
 * `input_tokens` value (overflow, JSONL parse glitch, future Codex CLI
 * bug) must not be able to balloon the registered window to an absurd
 * number. 2,000,000 tokens is well above today's largest published Codex
 * window (1M for gpt-4.1 / certain 1M GPT-5 variants on plan tiers).
 *
 * Sourced from the per-provider cap table in `utils/context-window-learn.js`
 * (#4414) — bump it there if a legit future Codex model exceeds 2M.
 */
export const CODEX_CONTEXT_WINDOW_RATCHET_CAP = getRatchetCap('codex')

/**
 * #3857 learn-loop helper. Thin Codex-specific wrapper around the shared
 * `maybeRatchetContextWindow` (#4414) so the existing test suite and any
 * direct callers continue to compile unchanged.
 *
 * @param {import('events').EventEmitter} session  The CodexSession instance
 * @param {string} modelId  Short id or fullId of the active Codex model
 * @param {number} inputTokens  `usage.input_tokens` from `turn.completed`
 * @returns {boolean}  true when the registry was updated, false when no-op
 */
export function _maybeRatchetContextWindow(session, modelId, inputTokens) {
  // #4413 persistence behavior is preserved by the shared helper, which
  // calls `registry.saveCache()` after a successful update. Both Codex
  // and Gemini providers route through the same path now.
  return maybeRatchetContextWindow('codex', modelId, inputTokens, session.emit.bind(session))
}

export class CodexSession extends JsonlSubprocessSession {
  static canonicalAssistantResponses = true

  static get customizationDescriptor() {
    return CODEX_EXEC_CUSTOMIZATION
  }

  // ------------------------------------------------------------------
  // Static provider identity — required by JsonlSubprocessSession
  // ------------------------------------------------------------------

  static get binaryCandidates() {
    return BINARY_CANDIDATES
  }

  static get resolvedBinary() {
    // Re-resolve fresh on every access (NOT a frozen module-load const) so a
    // binary quarantined / moved / reinstalled after daemon start is spawned
    // from its CURRENT path — and matches what preflight verified (#6708).
    //
    // #8609 — CHROXY_CODEX_BIN (config `codexBinary`) names the client to
    // launch. No PATH lookup: this exact path is what preflight/provenance
    // verifies, so a bad path fails at preflight naming it. Read per access.
    const override = typeof process.env.CHROXY_CODEX_BIN === 'string' ? process.env.CHROXY_CODEX_BIN.trim() : ''
    if (override) return override
    return resolveBinary('codex', BINARY_CANDIDATES)
  }

  static get apiKeyEnv() {
    return 'OPENAI_API_KEY'
  }

  /**
   * #6563 — Codex authenticates via OPENAI_API_KEY OR OAuth tokens cached in
   * ~/.codex/auth.json by `codex login`. Reuse the SAME probe resolveAuth() and
   * the preflight use so all three layers (display, runtime, preflight) agree
   * that a `codex login`-only user is authenticated — start() must not throw for
   * them just because the env key is unset.
   */
  static hasAlternativeCredentials() {
    return hasCodexOAuthCreds()
  }

  static get providerName() {
    return 'codex'
  }

  /**
   * Human-readable label shown in the startup banner and anywhere else the
   * server needs to name this provider (#2953). Each provider owns its own
   * display name so `server-cli.js` no longer has to maintain a hardcoded
   * `PROVIDER_LABELS` map that drifts every time a new provider lands.
   */
  static get displayLabel() {
    return 'OpenAI Codex'
  }

  /**
   * Root data directory for this provider (#2965).
   * Consumers (conversation-scanner, ws-file-ops) use this to locate
   * provider-specific subdirs (projects/, agents/, commands/) without
   * hardcoding the path.
   */
  static get dataDir() {
    return join(homedir(), '.codex')
  }

  static get messageIdPrefix() {
    return 'codex'
  }

  static get capabilities() {
    return {
      permissions: false,
      inProcessPermissions: false,
      permissionFloor: false,
      autoPermissionMode: false,
      nativeSandbox: true,
      // #9695: the provider cannot take attachments; the input handler refuses one
      // before any evaluation or history write.
      attachments: false,
      modelSwitch: true,
      permissionModeSwitch: false,
      planMode: false,
      resume: false,
      terminal: false,
      thinkingLevel: false,
      // #7725: codex has its own reasoning-effort knob, but the Claude magic
      // keywords mean nothing to it and the daemon never scans for them here.
      // Kept SEPARATE from `thinkingLevel` precisely so #7730 can flip that one
      // on without the client also promising keyword escalation.
      thinkingKeywords: false,
      thinkingLevelEffective: false, // #8700: no report of the applied level
      // #3932: declared explicitly so the capability matrix matches across
      // providers — claude-tui is the only one that sets this to false.
      streaming: true,
    }
  }

  /**
   * #7727 — TRI-STATE model validation, read by BOTH gates:
   * `getProviderAllowedModels` (handlers/settings-handlers.js, the `set_model`
   * path) and `_resolveCreateSessionPlan` (session-manager.js, the
   * create-session path).
   *
   *   - **catalog in hand** → its ids, and they are AUTHORITATIVE. The binary
   *     answered `model/list`; anything it did not name cannot be started, so
   *     rejecting is the provider's own truth rather than a chroxy opinion.
   *   - **no catalog** (never probed, probe failed, or the binary answered
   *     with ZERO rows) → `null`, i.e. UNRESTRICTED. Both gates map a
   *     non-array to "accept any non-empty id verbatim" — the ollama rule
   *     (#5418) — and the id is then validated by codex itself.
   *
   * Two returns are forbidden here, and each has its own red-proof in
   * `tests/codex-model-validation.test.js`:
   *
   *   - **the static seed.** "I could not ask" collapsing back into "these
   *     six" is precisely the lockout #7726/#7727 exist to remove, and it is
   *     the shape `anthropic-compatible-session.js:405-412` uses
   *     (`catalogIds -> entry.models -> null`) — correct THERE, because its
   *     middle rung is an operator-declared list, and wrong here, because
   *     ours is a hand-maintained seed that no longer matches any shipped
   *     binary. Deliberately NOT copied.
   *   - **an empty array.** It is the dangerous near-miss: `session-manager`
   *     skips it (`length > 0`) while `set_model` treats it as a DENY-ALL
   *     (`[]` is truthy, `[].includes(x)` is false) — so the same value means
   *     "unvalidated" at one gate and "nothing is allowed" at the other, and
   *     it reads as an authoritative allowlist to every future reader. A
   *     zero-row answer therefore takes the `null` branch, exactly like a
   *     failed probe: `hasCodexCatalog()` is false for BOTH, and
   *     `getCodexCatalogState()` is what tells them apart when that matters.
   *
   * The catalog is read DIRECTLY — not through `getFallbackModels()` and not
   * through the models registry. The registry's roster is
   * `discovered ∪ the statics captured at construction` (the #7761 deviation
   * recorded on #7757: `createModelsRegistry` snapshots `getFallbackModels()`
   * once, always before the first probe resolves, and `updateModels` merges
   * the captured rows back), so validating against it would accept a stale
   * hand-maintained id the binary does not serve. `tests/codex-model-
   * validation.test.js` pins that divergence in both directions.
   *
   * `providers.allowAnyModel: ["codex"]` (#6378) is now a redundant
   * workaround rather than the only way to run this provider — it still
   * short-circuits both gates ahead of this method, and is deliberately kept.
   *
   * @returns {string[]|null} the catalog ids, or null = unrestricted.
   */
  static getAllowedModels() {
    // A fresh array per call: the catalog rows are frozen, but the ARRAY a
    // caller receives must not be a handle onto module state (the
    // deepseek/anthropic-compatible rule — a caller `.push()`ing into the
    // allowlist must not widen it for everyone).
    if (hasCodexCatalog()) return getCodexCatalogRows().map((row) => row.id)
    return null
  }

  /**
   * Minimal model list shown in the dashboard when the SDK has not pushed
   * a dynamic update for this provider. Mirrors the shape returned by
   * `createModelsRegistry().getModels()` so it can be dropped straight
   * into the per-provider registry (#2956).
   *
   * @returns {ReadonlyArray<{id:string,label:string,fullId:string,contextWindow:number}>}
   */
  static getFallbackModels() {
    // #7726 — REPLACE, not union, AT THIS FUNCTION. Once the binary has
    // answered `model/list`, its roster is what this RETURNS; the six static
    // rows do not ride along here, because a union means a model OpenAI
    // retired never disappears. Pre-catalog (cold boot, probe not resolved,
    // probe failed) the catalogued seed keeps the picker useful. `hasCatalog`
    // is the sentinel-aware check: a catalog that was never fetched and one
    // that came back empty are different facts, and neither of them may be
    // reported as a roster.
    //
    // AND IT NOW ALSO HOLDS AT THE WIRE (#7761). It did not until that issue:
    // the codex registry snapshots this function's result ONCE, at construction
    // (`getRegistryForProvider` → `fallbackModels: getFallbackModels()`,
    // models.js) — which always happens while the catalog is still UNSET, so
    // the captured roster is always the six statics, and `updateModels` used to
    // merge back every one the refresh omitted (the #3075 under-reporting
    // union). Net `available_models` was `discovered ∪ {gpt-5-codex, gpt-5,
    // gpt-4.1, gpt-4o, o1, o3}` in every process, PERMANENTLY — no path builds
    // the registry after the catalog exists, so a restart reproduced it rather
    // than clearing it, and `gpt-4.1`'s 1M window then minted a `gpt-4.1[1m]`
    // chip that exists in no catalog (#7747). #7761 scoped BOTH rules to the
    // Claude registry (identity check on the fallback roster), so a discovered
    // codex roster now REPLACES at the wire as well. The registry-level test in
    // codex-model-catalog.test.js pins that in BOTH directions — the discovered
    // ids are present AND every static the refresh did not discover is absent —
    // so a re-widening cannot land quietly. The captured roster is still stale
    // by construction; it is simply no longer consulted once a refresh lands.
    //
    // The precise scope, because "REPLACES at the wire" on its own overstates
    // it: the statics ARE still what `available_models` carries BEFORE any
    // roster is learned — cold boot with no cache, probe unresolved, probe
    // failed — which is the seed doing its job, not the union. What #7761/#7776
    // removed is the seed riding back in ON TOP of a roster the binary reported,
    // and that now holds at all three merge sites in models.js (`updateModels`,
    // `loadCache`, `applyOverlay`'s cache-warmed branch). Stated at the
    // observable rather than at the rule, because the two differ: the UNION no
    // longer re-adds them, and rows a pre-fix build already PERSISTED are still
    // served until the migration runs — `saveCache()` wrote `activeModels`, and
    // the file is what boots. `loadCache`'s one-time schema-marker migration
    // (models.js, `migrateLegacyStaticSeed`) is what takes them out of the file;
    // absent that, they would be served indefinitely on an install whose probe
    // never succeeds. Validation (`getAllowedModels`) is a separate roster and is
    // untouched: #7727 is where the catalogue becomes authoritative there, so
    // until it lands an id this function stopped OFFERING can still be ACCEPTED.
    if (hasCodexCatalog()) {
      return Object.freeze(getCodexCatalogRows().map((row) => Object.freeze(catalogEntry(row))))
    }
    return CODEX_FALLBACK_MODELS
  }

  /**
   * #7731 — the ids of this provider's IN-REPO seed that the producer no longer
   * offers (see `CODEX_DEPRECATED_SEED_IDS`). A fresh Set per call so a caller
   * cannot widen the declaration for everyone; nothing in the runtime reads it.
   *
   * The parity guard treats "a provider with a catalog source AND an in-repo
   * seed" as required to declare this — a provider that gains a catalog source
   * and forgets it goes red rather than acquiring a seed nothing can retire.
   *
   * @returns {Set<string>}
   */
  static get deprecatedSeedModelIds() {
    return new Set(CODEX_DEPRECATED_SEED_IDS)
  }

  /**
   * Lookup metadata for a known Codex model. Returns null for unknown
   * ids so the registry can fall through to its generic heuristic
   * (useful when Codex adds a new model before the server is updated).
   *
   * @param {string} modelId
   * @returns {{id:string,label:string,fullId:string,contextWindow:number,description?:string}|null}
   */
  static getModelMetadata(modelId) {
    if (typeof modelId !== 'string' || modelId.length === 0) return null
    // #7726 — the discovered row wins: it carries the binary's own label, its
    // reasoning levels, and a context window that came from the Codex CLI's
    // cache or is honestly null.
    const row = getCodexCatalogRow(modelId)
    if (row) return catalogEntry(row)
    // Not in the catalog (or no catalog yet): fall back to the catalogued seed
    // for a LOOKUP only. This is not a membership decision — getFallbackModels
    // above is the roster — so an id the seed still knows keeps its real label
    // and window instead of falling through to the registry's generic 200k
    // heuristic. An unknown id stays null, exactly as before.
    const meta = CODEX_MODEL_METADATA[modelId]
    if (!meta) return null
    return {
      id: modelId,
      label: meta.label,
      fullId: modelId,
      contextWindow: meta.contextWindow,
      description: meta.description || '',
      provenance: 'catalogued',
    }
  }

  /**
   * #7726 — refresh the codex model catalog from the app-server's own
   * `model/list` and feed it into the codex models registry.
   *
   * This is the hook `scheduleProviderModelsRefresh` (ws-history.js) calls,
   * fire-and-forget, whenever it sends `available_models` for this provider.
   * Resolves to the refreshed list when the picker CHANGED, else null. Never
   * throws and never blocks: every failure path resolves null and leaves the
   * previous catalog untouched.
   *
   * With no `client` in `deps` this spawns a SHORT-LIVED app-server for the
   * probe — the no-session/create-session path, which is exactly where the
   * frozen roster used to reject the operator's configured model. A live
   * session passes its own client instead (CodexAppServerSession.start).
   *
   * `deps` is the test seam (client / createClient / registry / now / ttlMs /
   * timeoutMs / windows).
   *
   * `bin` and `env` are passed as THUNKS, not values (#7757 review).
   * `resolvedBinary` re-runs a synchronous `execFileSync('which', …)` on every
   * read by design (#6708) and `buildSpawnEnv` walks the environment; this
   * method runs on the post-auth `available_models` path for the DEFAULT
   * provider, so building them eagerly meant a blocking child process on every
   * push — including the calls that carry a live client (never spawns) and the
   * ones the TTL gate drops without probing. `probeCodexCatalog` calls the
   * thunk on the one branch that actually spawns.
   */
  static refreshModels(deps = {}) {
    try {
      return refreshCodexModels({
        ...deps,
        registry: deps.registry || getRegistryForProvider('codex'),
        // #8059 review (Suggestion 1 / S1) — a caller with NEITHER a live
        // `client` NOR a verified `bin` thunk now gets REFUSED, not a silent
        // unverified spawn off `this.resolvedBinary`. #8030 set this precedent
        // for the one-shot summarizer/title calls (`defaultRunOneShot` throws
        // when no verified `resolveExecutable` is supplied,
        // summarize-session.js:207-210); this no-session probe has the exact
        // same shape and the exact same risk, so it gets the same default.
        // `bin` is only ever CALLED on the no-client spawn branch
        // (`probeCodexCatalog`) — a `client`-carrying caller (the live
        // session's own refresh) never reaches it, so this default is inert
        // for that path. Today's only no-client caller (`ws-history.js`'s
        // `scheduleProviderModelsRefresh`) always supplies `bin`, so this is
        // a safety net for the NEXT no-client caller that forgets to, not a
        // behaviour change for any caller that exists today.
        bin: 'bin' in deps ? deps.bin : () => {
          const err = new Error('CodexSession.refreshModels: no live client and no verified `bin` were supplied — refusing an unverified spawn (#8036/S1). Pass a `client`, or a `bin` built from a verified resolver (e.g. SessionManager.verifyOneShotExecutable).')
          err.code = 'PROVIDER_BINARY_UNVERIFIED'
          throw err
        },
        cwd: 'cwd' in deps ? deps.cwd : undefined,
        env: 'env' in deps ? deps.env : () => buildSpawnEnv('codex'),
      })
    } catch {
      // A refresh is advisory. A throw here (a registry build that blew up, a
      // binary resolver that threw) must not become an unhandled rejection in
      // the post-auth path.
      return Promise.resolve(null)
    }
  }

  /**
   * Preflight dependency spec used by `chroxy doctor`.
   */
  static get preflight() {
    return {
      label: 'Codex',
      binary: {
        name: 'codex',
        args: ['--version'],
        candidates: BINARY_CANDIDATES,
        installHint: 'install Codex CLI',
        overrideEnv: 'CHROXY_CODEX_BIN', // #8609
      },
      credentials: {
        envVars: ['OPENAI_API_KEY'],
        hint: 'set OPENAI_API_KEY',
        // #6563: the env var is OPTIONAL when OAuth creds exist (`codex login`),
        // so `chroxy doctor` downgrades the missing env var from fail→warn instead
        // of a hard credentials failure — doctor can't read the OAuth token, but it
        // must not report a false failure when resolveAuth() is ready on OAuth. Same
        // probe as resolveAuth() + hasAlternativeCredentials() → one definition of
        // "has a usable credential".
        optional: hasCodexOAuthCreds(),
      },
    }
  }

  /**
   * Resolve runtime auth state for the dashboard (#4769).
   *
   * Codex authenticates via OPENAI_API_KEY env OR the OAuth tokens cached
   * under `~/.codex/auth.json` by `codex login`. The CLI works fine even
   * when the file's OPENAI_API_KEY field is null because the tokens block
   * carries the round-trip (#4301). Env wins; OAuth file fallback covers
   * users who logged in via the CLI instead of exporting a key.
   *
   * @param {NodeJS.ProcessEnv} env
   * @param {{ hasCodexOAuthCreds: () => boolean }} helpers
   * @returns {{ready:boolean, source:string, envVar:string|null, envVars:string[], hint:string, detail:string}}
   */
  static resolveAuth(env, helpers) {
    const credSpec = this.preflight.credentials
    const envVars = credSpec.envVars
    const hint = credSpec.hint || `set ${envVars.join(' or ')}`

    const matched = envVars.find(v => env[v])
    if (matched) {
      return {
        ready: true,
        source: 'env',
        envVar: matched,
        envVars,
        hint: '',
        detail: `OpenAI API (${matched} set)`,
        billingClass: BILLING_CLASSES.API_KEY,
      }
    }
    if (helpers.hasCodexOAuthCreds()) {
      return {
        ready: true,
        source: 'oauth',
        envVar: null,
        envVars,
        hint,
        detail: 'OpenAI API (OAuth from `codex login`)',
        billingClass: BILLING_CLASSES.API_KEY,
      }
    }
    const resolvedHint = hint
      ? `${hint} or run \`codex login\``
      : 'run `codex login` or set OPENAI_API_KEY'
    return {
      ready: false,
      source: 'none',
      envVar: null,
      envVars,
      hint: resolvedHint,
      detail: envVars.length ? `Not configured — ${resolvedHint}` : 'Not configured',
      // Non-Claude provider — always per-token api-key billing, era-independent.
      billingClass: BILLING_CLASSES.API_KEY,
    }
  }

  constructor(opts = {}) {
    // `model` may be null/undefined — BaseSession coerces to null and
    // _buildArgs() omits the `-c model=...` flag so Codex CLI defers
    // to its own default from ~/.codex/config.toml.
    // #5367: forward every BaseSession opt via the canonical picker (which
    // preserves the #3899 hardTimeoutMs / #4790 streamStallTimeoutMs plumbing
    // that used to be hand-maintained here). Overrides: provider default,
    // `model || DEFAULT_MODEL`, and `resumeSessionId` — the last is a
    // JsonlSubprocessSession-local opt (not a BaseSession key) so it must ride
    // through the overrides bag to reach the middle layer.
    super(buildBaseSessionOpts(opts, {
      provider: opts.provider || 'codex',
      model: opts.model || DEFAULT_MODEL,
      // This adapter cannot intercept Auto. Do not inherit the subprocess
      // layer's Auto default when the caller omitted a permission mode.
      permissionMode: opts.permissionMode || 'approve',
      resumeSessionId: opts.resumeSessionId,
    }))
    // #6638: per-session sandbox override — honored on the exec path too, so a
    // read-only/full-access session isn't a silent no-op under CHROXY_CODEX_APPSERVER=0.
    this._codexSandbox = opts.codexSandbox || null
    // #6929 review — resolve ONCE here rather than on every `_buildArgs`/
    // `getCodexSandbox()` call. `opts.codexSandbox` is fixed for the life of this
    // session and nothing between construction and the first spawn can change it,
    // so resolving now and reusing the stored value keeps every turn's `--sandbox`
    // AND the displayed `getCodexSandbox()` value in permanent agreement — a later
    // `CHROXY_CODEX_SANDBOX` env change can no longer retroactively change what a
    // running session reports (display/reality drift).
    this._resolvedCodexSandbox = resolveCodexSandbox(this._codexSandbox)
  }

  /**
   * #6901: the ACTIVE/resolved sandbox mode this session runs under, so
   * `SessionManager.listSessions()` can surface it in `session_list`
   * (`SessionInfo.codexSandbox`) for a running codex session. #6929 review:
   * returns the value resolved ONCE at construction (see ctor) instead of
   * re-resolving `CHROXY_CODEX_SANDBOX` on every call, so a later env change
   * can't make the display drift from what this session's turns actually spawn
   * with. Display-only: a mid-session change needs a new session (Codex
   * applies `--sandbox` fresh per turn here, but always with this same value).
   * @returns {string} one of CODEX_SANDBOX_MODES
   */
  getCodexSandbox() {
    return this._resolvedCodexSandbox
  }

  // ------------------------------------------------------------------
  // JsonlSubprocessSession overrides
  // ------------------------------------------------------------------

  _buildArgs(text) {
    return buildCodexArgs(text, this.model, this.resumeSessionId, this._resolvedCodexSandbox)
  }

  _buildChildEnv() {
    return buildSpawnEnv('codex')
  }

  _processJsonlLine(event, ctx) {
    if (!event.type) return

    switch (event.type) {
      case 'thread.started': {
        // Codex CLI emits this as the first JSONL line of every `codex exec`
        // invocation. Capturing thread_id is what lets subsequent turns
        // resume the conversation (#3865) — without it, every sendMessage
        // spawns `codex exec "<prompt>"` with no prior context.
        if (event.thread_id) {
          this.resumeSessionId = event.thread_id
        }
        break
      }

      case 'item.completed': {
        const item = event.item
        if (!item) break

        if (item.type === 'agent_message') {
          this.emit('assistant_response', { responseId: item.id, text: assistantResponseText(item.text) })
          if (typeof item.text !== 'string' || !item.text) break
          if (!ctx.didStreamStart) {
            this.emit('stream_start', { messageId: ctx.messageId })
            ctx.didStreamStart = true
          }
          this.emit('stream_delta', { messageId: ctx.messageId, delta: item.text })
        } else if (item.type === 'tool_call') {
          const toolMessageId = `codex-tool-${++this._messageCounter}`
          this.emit('tool_start', {
            messageId: toolMessageId,
            toolUseId: item.id || toolMessageId,
            tool: item.name || 'unknown',
            input: item.arguments || item.input || {},
          })
        } else if (item.type === 'tool_output') {
          this.emit('tool_result', {
            toolUseId: item.call_id || item.id || `codex-tool-${this._messageCounter}`,
            result: item.output || item.text || '',
          })
        }
        break
      }

      case 'turn.completed': {
        ctx.didEmitResult = true
        // End stream before result (standard provider contract)
        if (ctx.didStreamStart) {
          this.emit('stream_end', { messageId: ctx.messageId })
          ctx.didStreamStart = false
        }
        const usage = event.usage || {}
        // #6718: the ratchet below keys off the INCLUSIVE prompt size — codex
        // reports `input_tokens` as the whole prompt with `cached_input_tokens`
        // as a SUBSET of it, and a cache-heavy turn still occupies that much
        // context window. The emitted usage uses the DISJOINT split instead
        // (see _mapUsage); the two must not be conflated.
        const inputTokens = nonNegInt(usage.input_tokens)
        // #3857 learn-loop: when Codex reports an `input_tokens` value that
        // exceeds the registered context window for the active model, the
        // static window is stale (this is exactly how we found the original
        // 272k drift — 321k turns kept succeeding past 100%). Ratchet the
        // registry upward to at least `input_tokens * 1.1` so the next turn's
        // meter reflects reality, and emit `models_updated` so connected
        // dashboards pick up the corrected value without waiting for a
        // refresh. Mirrors the Claude path in sdk-session.js:741 — except
        // the SDK there has an explicit `contextWindow` field; here we infer
        // it from the observed token count.
        //
        // Only ratchets *up* — a single small turn must never shrink the
        // registered window (the model didn't change, only the prompt size
        // for this one turn did).
        if (this.model && inputTokens > 0) {
          _maybeRatchetContextWindow(this, this.model, inputTokens)
        }
        this.emit('result', {
          cost: null,
          duration: null,
          usage: this._mapUsage(usage),
          declarationEligible: !event.error,
          sessionId: this.resumeSessionId,
        })
        break
      }

      default:
        break
    }
  }

  /**
   * #6718 — map a `turn.completed` usage payload onto chroxy's accounting keys.
   *
   * Codex reports cached tokens as a SUBSET of `input_tokens` (OpenAI's
   * `prompt_tokens_details` convention; corroborated in-repo by the context
   * ratchet above, which treats `input_tokens` as the full prompt). Chroxy's
   * accumulator keys are ADDITIVE (Anthropic shape: input EXCLUDES cache
   * reads), so split into uncached input + cache_read. The subtraction is
   * clamped, so a future codex build that switched to additive reporting would
   * undercount input rather than go negative.
   *
   * Before this fix the exec path emitted only `input_tokens`/`output_tokens`
   * and dropped the cached count entirely — session-manager `_trackUsage`
   * reads `cache_read_input_tokens`, so codex-exec cache tokens never reached
   * `cumulativeUsage`. The app-server path got the same fix in #6717/#6692;
   * this is the deliberate mirror of `CodexAppServerSession._mapUsage`, and
   * the two splits must stay identical — a divergent split between the default
   * and the `CHROXY_CODEX_APPSERVER=0` opt-out is worse than no split at all.
   *
   * Extracted as a method (rather than inlined) so the mapping is directly
   * unit-testable without spawning a subprocess — the reason #6717 could not
   * safely fix this path (the old shim harness reimplemented the parse loop).
   *
   * @param {object} usage  raw `turn.completed` usage object (may be empty)
   * @returns {{input_tokens:number,output_tokens:number,cache_read_input_tokens:number,cached_input_tokens:number}}
   */
  _mapUsage(usage) {
    const u = usage || {}
    // Snake_case is the `codex exec --json` wire shape; camelCase is accepted
    // purely so this stays interchangeable with the app-server `_mapUsage`,
    // whose JSON-RPC wire is camel. Key PRECEDENCE is deliberately identical
    // to the app-server mirror (camel first) rather than "native wire first":
    // both orders behave the same on either real wire (the other casing is
    // absent), but a payload carrying BOTH casings would otherwise be split
    // differently by the two codex drivers — the exact divergence the
    // "must stay identical" rule above exists to prevent.
    const rawInput = nonNegInt(u.inputTokens ?? u.input_tokens)
    const cached = nonNegInt(u.cachedInputTokens ?? u.cached_input_tokens)
    return {
      input_tokens: nonNegInt(rawInput - cached),
      output_tokens: nonNegInt(u.outputTokens ?? u.output_tokens),
      cache_read_input_tokens: cached,
      // Deprecated duplicate of cache_read_input_tokens — mirrors the
      // app-server payload for one release so any external reader of the raw
      // result sees the same shape on both codex paths (#6692).
      cached_input_tokens: cached,
    }
  }
}
