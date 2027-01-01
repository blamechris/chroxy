import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import { resolve, relative, sep, isAbsolute } from 'node:path'
import { realpathSync } from 'node:fs'
import { resolveTargetComponentwiseSync } from './utils/componentwise-resolver.js'
import { isPathWithin } from './utils/path-containment.js'
import { freeformAnswerText } from './utils/freeform-answer.js'
import { createLogger } from './logger.js'
import { globPatternEscapeReason } from './built-in-tools/tool-transforms.js'
// #7004: the protected-path / secret-read FLOOR lives in permission-floor.js — a
// leaf module — because BOTH permission pipelines must apply the identical floor:
// this in-process path, and the HOOK-routed path (claude-tui/cli-session decide
// auto/acceptEdits in shell, so `POST /permission-floor` in ws-permissions.js
// calls the same isFlooredTarget). Never reimplement the floor at either call
// site; extend it there. Re-exported below for back-compat with existing
// importers/tests that took the predicates off this module.
import {
  isFlooredTarget,
  isInsideSessionScope,
  isProtectedPathTarget,
  isSecretReadTarget,
  PROTECTED_PATH_INPUT_FIELDS,
  collectChangeTargets,
  effectiveSearchRoot,
} from './permission-floor.js'
// #6038: the SDK/TUI permission path broadcasts to clients too, so it must apply
// the same redaction as the hook path. Shared sanitizer + value redactor live in
// redaction.js (a leaf module — no import cycle / HTTP-handler weight).
import { sanitizeToolInput, redactBounded, describeByNamedField, describeToolInput, describeComposedText } from './redaction.js'
import { redactMcpUrl, resolveTrustAddress, MCP_SERVER_SOURCE_VALUES } from './byok-mcp-config.js'
import { DROPPED_HUNKS_KEY, KEPT_HUNKS_KEY, EditedInputRefusedError, isHunkReviewedTool, narrowByDroppedHunks, assertClientTextAllowed } from './edited-input.js'
// #6842 review (Copilot) — audit entries must carry the store's NORMALIZED
// project key, not the raw session cwd, or a relative / `..`-laden cwd
// produces entries that never correlate with the persisted rule they audit.
// Import is cycle-safe: permission-rule-store.js imports our ELIGIBLE_TOOLS /
// NEVER_AUTO_ALLOW consts, but both modules only touch each other's exports
// inside function bodies (call time), never at module evaluation, and
// normalizeProjectKey is a hoisted function declaration.
import { normalizeProjectKey } from './permission-rule-store.js'
import { permissionScope } from './permission-scope.js'
import { RESOLVED_BY, resolvedByForReason, normalizeResolvedBy } from './permission-resolved-by.js'

const _fallbackLog = createLogger('permission-manager')

// Tools that acceptEdits mode auto-approves. `apply_patch` is codex's file-edit
// approval (item/fileChange/requestApproval, #6605) — the codex analogue of
// Write/Edit, so acceptEdits auto-approves codex edits too.
// Exported so the classification can be PINNED by tests: it is the strongest of
// the three read-only premises behind #7295 (ELIGIBLE_TOOLS needs a user to
// create a rule; this one is automatic in acceptEdits mode), and it was the only
// one a test could not assert.
export const ACCEPT_EDITS_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep', 'apply_patch'])

// Tools eligible for session-scoped auto-allow rules (`apply_patch` = codex edits).
export const ELIGIBLE_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep', 'apply_patch'])

// Tools that can never be auto-allowed by rules (too dangerous to whitelist).
// `shell` is codex's command-execution approval — the codex analogue of Bash, so
// arbitrary codex command execution can't be rule-whitelisted either (#6605).
// `request_permissions` is codex's sandbox-escalation approval (#6610) — broadening
// filesystem/network scope must always prompt, never be silently rule-whitelisted.
// `mcp_elicitation` is a codex MCP connector eliciting the user (#6635, e.g. a
// GitHub connector write approval) — a connector action must always prompt too.
// `Agent` is what Claude Code calls the sub-delegation tool today; `Task` is the
// older spelling and both are live, because chroxy runs against whatever
// `claude` the user has installed (#7340). Not exploitable on its own — a rule
// also has to clear `ELIGIBLE_TOOLS`, which neither name is in — but a denylist
// that names only the retired spelling is a guard whose comment describes a
// stronger check than its code performs.
export const NEVER_AUTO_ALLOW = new Set(['Bash', 'Task', 'Agent', 'WebFetch', 'WebSearch', 'shell', 'request_permissions', 'mcp_elicitation'])

// #7973 — tools an EXTERNAL PLANNER (agent-control's `chroxy_respond_permission`,
// packages/server/src/agent-control/client.js) may never approve with `allow`,
// WHATEVER the protected-path floor's `floored` verdict says about the request
// — these are high-authority independent of any path field:
//   - `mcp_spawn` (#4462): an `allow` PERSISTS a permanent "trust this binary"
//     grant to disk (byok-mcp-fleet's recordTrust). `autoAllowPending()` below
//     already refuses to fold this into a bypass-mode sweep, via the
//     `pending.mcpTrust` flag it sets on the pending entry — a per-REQUEST
//     runtime marker, not a tool-name membership check. `mcp_spawn` was never
//     added to NEVER_AUTO_ALLOW above because that set gates PERSISTED
//     permission RULES, a mechanism `requestMcpTrust` never consults in the
//     first place (it skips `_matchesRule` entirely).
//   - `request_permissions` (codex's sandbox-scope escalation prompt) is
//     already in NEVER_AUTO_ALLOW, so a persisted "always allow" RULE for it
//     is rejected. This set additionally covers the ONE-SHOT external-planner
//     `allow` path in agent-control, which NEVER_AUTO_ALLOW does not govern.
//
// FIXED (#7975, was FINDING #7973): `autoAllowPending()` below now consults
// this EXACT set (by tool name, via `_lastPermissionData`) so a pending
// `request_permissions` prompt — which carries neither `protectedTarget` nor
// `mcpTrust` — is left genuinely pending for a human rather than silently
// folded into a bypass-mode sweep. `mcp_spawn`'s own `pending.mcpTrust`
// handling (explicit deny, never silently allowed) is unchanged; the new
// check only ever widens which tools autoAllowPending refuses to auto-allow,
// checked after the mcpTrust branch so it never intercepts mcp_spawn's
// existing behavior.
//
// Exported so agent-control/client.js AND autoAllowPending() below both
// consult this EXACT Set (identity, not an equal-valued copy) rather than
// hand-rolling independent, driftable copies of "which tools are too
// high-authority for an unattended approver to ever say yes to."
export const NOT_DELEGABLE_TOOLS = new Set(['mcp_spawn', 'request_permissions', 'dev_preview'])

// #7973 — tools that execute an arbitrary, caller-supplied command/shell
// string. The protected-path floor (`isFlooredTarget`, permission-floor.js)
// inspects PATH-carrying input fields only — it is fundamentally unable to
// see a command string, so `floored: false` on one of these tools means "no
// path field looked protected," not "this command is safe" (`cat .env` is an
// ordinary, unfloored Bash invocation). Names are sourced from what each
// provider actually hands `handlePermission` or `POST /permission` — never
// guessed:
//   - `Bash` — Claude Code (the Agent SDK's bundled binary for sdk-session.js,
//     and the installed CLI behind the hook-routed claude-cli / claude-tui /
//     claude-channel providers) and BYOK's built-in tool executor
//     (byok-tool-executor.js, which dispatches by exact, case-sensitive name).
//   - `PowerShell` — Claude Code's Windows shell tool, and the ONLY shell tool
//     on a Windows host without Git Bash. Permission-checked with Bash's rules.
//   - `Monitor` — Claude Code's background-script tool: its input is a bash
//     `command`, permission-checked by the same function as Bash.
//   - `shell` — codex's app-server driver (codex-app-server-session.js).
// Gemini sessions (gemini-session.js) declare `permissions: false` and never
// call `handlePermission` at all. ACP-backed providers (acp-session.js) DO reach
// it, through acp-permission-bridge.js, which maps each `session/request_permission`
// onto one of these tool names (an ACP `execute` is `Bash`) and fails closed
// (`requirePrompt`) on anything the floor cannot judge.
// This is a DENYLIST beside a tool roster that grows with every Claude Code
// release (PowerShell and Monitor were missed when it was first written) — a
// new command-executing tool is approvable until its name is added here.
//
// Exported for the same reason as NOT_DELEGABLE_TOOLS above — one shared Set,
// imported (not copied) by agent-control/client.js.
export const COMMAND_TOOLS = new Set(['Bash', 'shell', 'PowerShell', 'Monitor'])

// #7975 (S3, final security review of #7854) — the ALLOWLIST of tools an
// EXTERNAL PLANNER's `chroxy_respond_permission` may ever send `allow` for
// (before the #7973 command-tool opt-in on top): exactly the tools whose
// inputs the protected-path floor (`isFlooredTarget`, permission-floor.js)
// FULLY inspects — meaning every field of that tool's real input which
// selects the file(s) it reads or writes is one of PROTECTED_PATH_INPUT_FIELDS
// (`file_path`/`path`/`notebook_path`) or, for codex `apply_patch`, its
// `changes[]` member paths. `floored: false` is only a MEANINGFUL "nothing
// protected here" signal when that condition holds for EVERY field — not
// merely when the floor recognizes *some* field on the tool.
//
// Read/Write/Edit/NotebookEdit/apply_patch satisfy it: the one field the
// floor inspects (`file_path`/`notebook_path`/`changes[].path`) is exactly the
// field that determines what gets read or written.
//
// #7975-followup (adversarial review of 71e78ba38) — `Grep` and `Glob` do
// NOT satisfy it and are deliberately EXCLUDED, even though both are in
// {@link ACCEPT_EDITS_TOOLS} and both DO carry a `path` field the floor
// inspects. Each also carries a SECOND, file-selecting field the floor never
// looks at: `Grep`'s `glob` (byok-tools.js) and `Glob`'s `pattern`. A caller
// can leave `path` pointed at a wholly benign directory and use that second
// field to select a secret file directly — `isFlooredTarget` sees only the
// benign `path` and reports `floored: false`, exactly the vacuous-`false`
// failure mode #7975 was written to close, just moved one field over. Grep is
// the sharper case because it returns the matched file's CONTENT: measured
// against ripgrep 15.2.0, `rg --glob=.env -e <pattern> -- <benign-dir>`
// matches `.env` even WITHOUT `--hidden` — an explicit `--glob` overrides the
// default hidden-file/`.gitignore` skip that would otherwise protect a
// dotfile. So `Grep({ path: '<cwd>', glob: '.env', pattern: '.' })` returned
// live secret bytes while `floored` read `false`.
//
// #7978 closed that one shape: the floor now inspects Grep's `glob` and floors
// a glob that can select a secret (permission-floor.js, "Grep's FILE-SELECTING
// `glob` field"). Grep STAYS excluded, because the floor still cannot see the
// other half: a Grep with NO glob reads every file under `path` that the ignore
// rules let through, and a committed (non-gitignored) secret is one of them.
// `floored: false` on a Grep therefore still means "the path is not a secret",
// never "nothing this call reads is a secret". `Glob` shares the same
// blind field but can only ever return a matched PATH NAME (see its
// `input_schema` and description in byok-tools.js — "Returns sorted file
// paths"), never file bytes, so it cannot leak secret VALUES; it is excluded
// anyway for consistency with "meaningful for every allowlisted tool" and
// because listing files (unlike reading their content) is already the
// existing, deliberate design of the read floor itself (`isSecretReadTarget`
// floors a config-dir READ only when the target is a specific secret FILE,
// not merely because a directory containing one is being enumerated). See
// `tests/agent-control/permission-policy.test.js` for the bypass proof
// (a real `path`-benign / `glob`-malicious Grep input against
// `isFlooredTarget`) and `tests/built-in-tools/tool-transforms.js`'s own doc
// comment on `buildGrepCommand`, which already flagged this exact tension for
// the acceptEdits/rule-engine surface before agent-control existed.
//
// Deliberately NOT the same object as {@link ACCEPT_EDITS_TOOLS} (no more
// identity reuse): aliasing the planner's allowlist to the acceptEdits set
// meant any FUTURE widening of acceptEdits (adding a tool there because it is
// fine for a human clicking "accept edits" to auto-approve) would silently
// widen what an unattended external planner may also approve — a different,
// stronger bar. This Set is its own literal, a strict SUBSET of
// ACCEPT_EDITS_TOOLS, pinned by a behavioral test against permission-floor.js
// (not by comparing two hand-authored lists) that fails if a tool whose real
// input schema carries an uninspected file-selecting field (`glob`/`pattern`)
// is ever added back.
export const FLOOR_ALLOWLISTED_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'apply_patch'])

// #7004 — back-compat re-exports. The floor moved to permission-floor.js (the
// single source both pipelines import); these names were exported from here since
// #6794/#6803, so keep them resolvable from this module for existing importers.
export { isProtectedPathTarget, isSecretReadTarget, PROTECTED_PATH_INPUT_FIELDS }

// Default permission timeout (5 minutes)
const DEFAULT_TIMEOUT_MS = 300_000

// #6448 — resource-limit caps (DoS hardening). A normal session sits far below
// all of these; they only bite under a flood of requests or a malicious tool
// input, where the alternative is unbounded memory/CPU growth.
const MAX_PENDING_PERMISSIONS = 1000  // concurrent pending requests (each holds map entries + a timer)
const MAX_SESSION_RULES = 100         // session-scoped auto-allow rules

/**
 * #6543 (IDE P3 feature B) / #6773 — per-tool whitelist of the field(s) a client
 * may substitute via `editedInput` on an `allow` (the pre-approve review/edit).
 * ONLY these fields can come from the client; the path/anchor fields
 * (`file_path`, `old_string`, …) are always taken from the ORIGINAL input, so an
 * operator can narrow/edit the shown content or the command but can NEVER
 * redirect where a write lands. A tool absent from this map ignores `editedInput`
 * entirely (accept/reject-the-whole-tool). `old_string` is deliberately NOT
 * editable — it is the Edit's match anchor, not shown content.
 *
 * #6773 — `Bash: ['command']` makes the shell command text editable before
 * approve. For Bash the WHOLE command IS the reviewed content (there is no
 * separate path field to redirect), and Bash carries none of
 * {@link PROTECTED_PATH_INPUT_FIELDS}, so the protected-path floor never applied
 * to it — editing `command` therefore cannot "edit around" the floor (the floor
 * only ever guards a path-carrying tool's path fields, and no path field is ever
 * whitelisted here — asserted by the editedInput-whitelist guard test). The
 * merged command still flows to the SDK/BYOK tool executor as `updatedInput`,
 * which runs the operator-approved text.
 *
 * Codex's `shell` is deliberately ABSENT: the codex app-server owns and runs its
 * own already-parsed command and ignores `updatedInput` (see
 * codex-app-server-session.js `_routeApproval`, which reads only allow/deny), so
 * a `shell` edit would silently not take effect — surfacing an editable field
 * there would mislead the operator. Deferred to a codex follow-up.
 */
export const EDITABLE_INPUT_FIELDS = {
  Write: ['content'],
  Edit: ['new_string'],
  Bash: ['command'],
}

// #6773 — hard cap on the operator-supplied DENY REASON before it becomes the
// agent-facing tool-result message. Far above any reasonable one-liner; it only
// bites a pathological paste. The wire schema (PermissionResponseSchema) caps at
// the same ceiling — this is the server-authoritative re-cap.
const MAX_DENY_REASON_LEN = 2000

/**
 * Merge a client's `editedInput` into the agent's original tool input under the
 * strict {@link EDITABLE_INPUT_FIELDS} whitelist. Returns the original REFERENCE
 * when there's no editedInput, it isn't a plain object, or the tool isn't
 * editable; otherwise returns a shallow clone with only the whitelisted STRING
 * fields substituted (a non-string edited value is skipped, so the clone equals
 * the original by value). Never mutates the inputs. This is the load-bearing
 * "narrow-only, no path redirect" control for feature B — keep it dumb + auditable.
 *
 * #8446 — what reaches the tool executor is built from `originalInput`, the RAW
 * input held here, never from content the client saw. The client reviewed a
 * REDACTED copy, so text it builds carries `[REDACTED]` where a secret was:
 *  - a Write/Edit whose `editedInput` has a `droppedHunks` key (an empty list
 *    included) is rebuilt here from the raw input and those ranges (see
 *    edited-input.js); any text the client also sent for that field is ignored;
 *  - any other whitelisted text (an older client's content, a Bash command) is
 *    refused when redaction changed the copy it was drawn from, whatever the text
 *    contains.
 * Anything that goes wrong while doing this is a refusal, never a throw of another
 * kind: the caller answers a refusal by denying the request.
 *
 * @param {object} originalInput  the agent's proposed tool input
 * @param {*} editedInput         the client-supplied override (untrusted)
 * @param {string} toolName       the tool the permission is for
 * @returns {object}
 * @throws {EditedInputRefusedError} the edit cannot be applied safely; nothing has
 *   been changed
 */
export function mergeEditedInput(originalInput, editedInput, toolName) {
  if (!editedInput || typeof editedInput !== 'object' || Array.isArray(editedInput)) return originalInput
  const allowed = EDITABLE_INPUT_FIELDS[toolName]
  if (!allowed) return originalInput
  try {
    const merged = { ...originalInput }
    // The key being present puts the field in hunk mode, an empty list included.
    const hunkMode = isHunkReviewedTool(toolName)
      && Object.prototype.hasOwnProperty.call(editedInput, DROPPED_HUNKS_KEY)
    if (hunkMode) merged[allowed[0]] = narrowByDroppedHunks(originalInput, toolName, editedInput[DROPPED_HUNKS_KEY], editedInput[KEPT_HUNKS_KEY])
    for (const field of allowed) {
      if (hunkMode && field === allowed[0]) continue
      if (Object.prototype.hasOwnProperty.call(editedInput, field) && typeof editedInput[field] === 'string') {
        assertClientTextAllowed(originalInput, toolName, field)
        merged[field] = editedInput[field]
      }
    }
    return merged
  } catch (err) {
    if (err instanceof EditedInputRefusedError) throw err
    throw new EditedInputRefusedError('This edit could not be applied, so the request was denied.')
  }
}

/**
 * #6773 — build the agent-facing DENY message from an optional operator reason.
 * A deny used to always resolve as the fixed `'User denied'` string, so nothing
 * the operator typed reached the agent. When a non-empty reason is supplied it
 * REPLACES that string (verbatim, so the model reads the operator's intent as
 * the refusal reason and can adjust its next attempt — desktop-app "tell Claude
 * what to do differently" parity). Bounded ({@link MAX_DENY_REASON_LEN}) and
 * redacted (same {@link redactValue} pass every other freeform field entering
 * the broadcast/agent stream gets, so an operator can't accidentally leak a
 * secret into the streamed tool result). Falls back to `'User denied'` for a
 * missing / non-string / blank reason.
 * @param {*} reason  the operator-supplied deny reason (untrusted)
 * @returns {string}
 */
export function buildDenyMessage(reason) {
  if (typeof reason !== 'string') return 'User denied'
  const trimmed = reason.trim()
  if (trimmed.length === 0) return 'User denied'
  // Redact the whole reason, then cut it: clipping first leaves a short fragment of a
  // credential straddling the cap (#8416).
  return redactBounded(trimmed, MAX_DENY_REASON_LEN)
}


/**
 * Tools whose single path-carrying input field a scoped rule reads. Glob and
 * Grep are handled separately: they search from an effective root.
 */
const SCOPED_RULE_PATH_FIELD = {
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
}

/** Does a Glob pattern select files outside its search root? */
function _globPatternLeavesRoot(pattern) {
  if (typeof pattern !== 'string') return false
  // The whitespace rule only concerns how a container splits a pattern; a space
  // does not make a pattern leave its root. An unquoted space starts a new word,
  // so judge each word by turning whitespace into a comma: that is both a
  // word-start anchor and a segment delimiter for the other rules.
  const reason = globPatternEscapeReason(pattern.replace(/\s/g, ','))
  return reason !== null || isAbsolute(pattern) || /^[/\\]/.test(pattern)
}

/** A path starting with `~` may be expanded to a home directory, so it names no fixed target. */
function _startsWithHomeMarker(value) {
  return /^~/.test(value)
}

/**
 * #6803 — collect every concrete target path a tool call names, for the
 * rule-scope test. Tool-aware: Read/Write/Edit use `file_path`, NotebookEdit uses
 * `notebook_path`, Glob/Grep search from their effective root (`path`, else the
 * session cwd; a Glob pattern that is absolute, climbs with `..` or expands
 * through `~` or braces to such a path selects files outside it), and
 * `apply_patch` uses every `changes` path and rename destination plus the
 * approval's top-level `file_path` (the root the approval grants writes under),
 * requiring a complete change list. Other fields are ignored.
 *
 * Returns null when the call names no usable target set: a command-shaped tool,
 * a malformed or incomplete patch, a missing path, a `~`-prefixed path, or a
 * Glob pattern that leaves its root. A rule that grants (allow) does not match
 * such a call; a rule that refuses (deny) does.
 * @param {string} toolName
 * @param {object} input
 * @returns {string[]|null}
 */
function collectTargetPaths(toolName, input) {
  const targets = _collectTargets(toolName, input)
  if (targets === null || targets.length === 0) return null
  return targets.some(_startsWithHomeMarker) ? null : targets
}

// #7320 — BEHAVIOUR PINNED BY tests/permission-manager-scoped-changes.test.js: an
// `input.changes` list is unioned into the scoped-rule targets of EVERY provider,
// not only ACP (whose bridge puts every location there). For a non-ACP Edit that
// merely carries a stray `changes` field this is the safe direction: a path-scoped
// ALLOW rule must cover every path the call names, so an extra target outside the
// scope stops the rule matching (the call prompts), and an incomplete `changes`
// list means no target set at all (no allow rule matches). A path-scoped DENY rule
// matching any of the paths still denies. It can only remove an auto-allow, never add one.
function _collectTargets(toolName, input) {
  if (!input || typeof input !== 'object') return null
  if (toolName === 'apply_patch') {
    const { complete, paths } = collectChangeTargets(input.changes)
    if (!complete) return null
    const root = input.file_path
    if (root !== undefined && root !== null) {
      if (typeof root !== 'string') return null
      if (root.length > 0) paths.push(root)
    }
    return paths
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    if (toolName === 'Glob' && _globPatternLeavesRoot(input.pattern)) return null
    const root = effectiveSearchRoot(input)
    if (root === null) return null
    if (input.changes !== undefined) {
      // #7320 — multi-location ACP search calls carry every target path in
      // `input.changes`. Fail closed if `changes` is incomplete, otherwise
      // inspect the union of `root` and every `changes` target.
      const { complete, paths } = collectChangeTargets(input.changes)
      if (!complete) return null
      if (!paths.includes(root)) paths.push(root)
      return paths.length > 0 ? paths : null
    }
    return [root]
  }
  const field = SCOPED_RULE_PATH_FIELD[toolName]
  if (field === undefined) return null
  const value = input[field]
  if (input.changes !== undefined) {
    // #7320 — multi-location ACP calls carry every target path in `input.changes`
    // alongside `input.file_path`. Collect ALL of them (failing closed if
    // `changes` is incomplete) so a path-scoped allow rule cannot match when a
    // second location escapes the scope.
    const { complete, paths } = collectChangeTargets(input.changes)
    if (!complete) return null
    if (typeof value === 'string' && value.length > 0 && !paths.includes(value)) {
      paths.push(value)
    }
    return paths.length > 0 ? paths : null
  }
  return typeof value === 'string' && value.length > 0 ? [value] : null
}

// #6803 — a scope string is a GLOB (vs a plain directory prefix) when it carries
// a wildcard metachar (`*` or `?`). Globs match path-shaped; prefixes match "at
// or under this directory". Only `*` / `**` / `?` are supported — NOT character
// classes, so a scope containing `[`/`]` is a literal directory prefix, not a
// class (globToRegExp would escape the brackets anyway).
function _scopeHasGlobMagic(scope) {
  return /[*?]/.test(scope)
}

/**
 * #6803 — compile a rule-scope GLOB to an anchored RegExp. Dependency-free
 * (the existing floor is pure string ops; a scope glob shouldn't drag in
 * minimatch). Semantics, POSIX `/`-separated:
 *   - `**` → any run of characters INCLUDING separators (crosses directories)
 *   - `**` + `/` → the same, with the trailing `/` optional so `**​/x` also
 *     matches a bare `x`
 *   - `*`  → any run of NON-separator characters (one path segment)
 *   - `?`  → a single non-separator character
 * Only these wildcards are supported — NOT character classes: `[`/`]` (and every
 * other regex metachar) are ESCAPED and matched literally.
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } // `**/` → optional dir prefix
      else { re += '.*'; i += 1 }                           // bare `**`
      continue
    }
    if (c === '*') { re += '[^/]*'; continue }
    if (c === '?') { re += '[^/]'; continue }
    re += c.replace(/[.+^${}()|[\]\\/]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

/**
 * #6803 — is `target` inside the rule `scope`, both resolved against `base`
 * (the session cwd)? A GLOB scope is matched against the target's cwd-relative,
 * POSIX-normalized path; a plain scope is a DIRECTORY PREFIX (target is at or
 * under the resolved scope dir). Used by _ruleScopeMatches — a scoped rule only
 * auto-decides a tool call whose targets all fall within scope.
 * @param {string} target  a tool-input path value
 * @param {string} scope   the rule's `path` scope
 * @param {string} base    the session cwd
 * @returns {boolean}
 */
function pathWithinScope(target, scope, base) {
  return lexicallyWithinScope(target, scope, base) && realLocationWithinScope(target, scope, base)
}

/** The path-text half of {@link pathWithinScope}: resolve()/relative() only. */
function lexicallyWithinScope(target, scope, base) {
  const resolvedTarget = resolve(base, target)
  if (_scopeHasGlobMagic(scope)) {
    // PR #6873 review — a glob scope must NEVER reach ABOVE the session cwd:
    // `**/*.js` must not match `../evil.js`, `**` must not match `/etc/passwd`.
    // Reject an escaping target FIRST (same under-base guard the prefix branch
    // uses), THEN glob-match the under-base relative path. Without this the glob
    // ran against `relative(base, target)` unchecked, so `..`/absolute targets
    // supplied via set_permission_rules could be auto-approved out of scope.
    const rel = relative(base, resolvedTarget)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false
    return globToRegExp(scope).test(rel.split(sep).join('/'))
  }
  const resolvedScope = resolve(base, scope)
  const rel = relative(resolvedScope, resolvedTarget)
  // At the scope dir itself (rel === '') or under it (not `..`, not absolute).
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

/**
 * The filesystem half of {@link pathWithinScope}: a path-scoped rule matches
 * only when the target's real location is inside the scope, as the permission
 * floor already does. The base is resolved with realpath, the target and a
 * plain scope are walked component by component (symlinks followed, a missing
 * tail applied lexically), then compared. A glob scope also requires the real
 * location to be under the real base and to satisfy the glob on its path
 * relative to the real base. Any resolution error means no match.
 */
function realLocationWithinScope(target, scope, base, onError = false) {
  try {
    const realBase = realpathSync(base)
    const realTarget = resolveTargetComponentwiseSync(realBase, target)
    if (_scopeHasGlobMagic(scope)) {
      if (!isPathWithin(realTarget, realBase)) return false
      // The directory named before the first wildcard may itself be a link, so
      // resolve it and match the glob against the target's path below it, as
      // if the target were reached through the prefix's written spelling.
      const head = scope.slice(0, scope.search(/[*?]/))
      const prefix = head.slice(0, Math.max(head.lastIndexOf('/'), 0))
      const written = relative(base, resolve(base, prefix)).split(sep).join('/')
      const realPrefix = resolveTargetComponentwiseSync(realBase, prefix === '' ? '.' : prefix)
      if (!isPathWithin(realTarget, realPrefix)) return false
      const below = relative(realPrefix, realTarget).split(sep).join('/')
      const through = written === '' ? below : below === '' ? written : `${written}/${below}`
      return globToRegExp(scope).test(through)
    }
    const realScope = resolveTargetComponentwiseSync(realBase, scope)
    return isPathWithin(realTarget, realScope)
  } catch {
    return onError
  }
}

/**
 * #6803 — normalize a rule to the stored shape `{ tool, decision }`, carrying an
 * optional `path` scope ONLY when it is a non-empty string. Keeping `path` off
 * the object entirely when unscoped means unscoped rules stay deepEqual to a
 * plain `{ tool, decision }` (the shape every existing test/consumer asserts).
 * @param {{tool: string, decision: string, path?: string}} rule
 * @returns {{tool: string, decision: string, path?: string}}
 */
function normalizeStoredRule(rule) {
  const out = { tool: rule.tool, decision: rule.decision }
  if (typeof rule.path === 'string' && rule.path.length > 0) out.path = rule.path
  return out
}

/**
 * #8430: a prompt or question the user's Stop resolved carries the provider's id
 * for the tool call, so the session can mark that tool row stopped. Only for a
 * `stopped` resolution: a Deny, a timeout or a rule decision made in the same
 * window must keep its own row. The event normalizer picks its wire fields, so this never
 * reaches a client.
 */
function stoppedToolUseField(reason, toolUseId) {
  return reason === 'stopped' && typeof toolUseId === 'string' && toolUseId.length > 0
    ? { sourceToolUseId: toolUseId }
    : {}
}

/**
 * Manages in-process permission requests for SDK-style sessions.
 *
 * Handles the lifecycle of permission prompts:
 *   - Creating permission requests with unique IDs
 *   - Emitting permission_request events for the UI
 *   - Resolving/denying requests via respondToPermission()
 *   - Auto-denying on timeout or abort signal
 *   - Tracking last permission data for reconnect re-send
 *   - AskUserQuestion routing and handling
 *
 * Events emitted:
 *   permission_request  { requestId, tool, description, input, remainingMs, createdAt }
 *   user_question       { toolUseId, questions }
 */
export class PermissionManager extends EventEmitter {
  constructor({ timeoutMs, log, maxPendingPermissions, cwd, ruleStore, mcpTrustLookup, refuseEditedInput = false, persistAllowAlways = true } = {}) {
    super()
    // #7320 — a provider whose approval carries no way to apply an operator's
    // edit (an ACP agent only receives an option id) sets this so an edited
    // approval is REFUSED (the resolver then denies, with the reason shown to
    // the operator) instead of silently approving the agent's ORIGINAL
    // operation. Default off: every other provider forwards `updatedInput`.
    this._refuseEditedInput = refuseEditedInput === true
    // #7320 — `false` degrades an `allowAlways` to a one-shot allow: no durable
    // project rule is written (a rule is keyed by project + tool, so it would
    // also apply to every other provider's session in that cwd). Default on.
    this._persistAllowAlways = persistAllowAlways !== false
    this._destroyed = false
    this._timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS
    this._log = log || console
    // #6834 — injectable DNS resolver for the MCP-trust prompt's resolved-address
    // display. Defaults to node:dns/promises lookup (via resolveTrustAddress)
    // when unset; tests pass a fake so they never touch real DNS.
    this._mcpTrustLookup = typeof mcpTrustLookup === 'function' ? mcpTrustLookup : null
    // #6448 — bound on concurrent pending permissions; injectable so the cap is
    // testable without minting 1000 real requests.
    this._maxPendingPermissions = maxPendingPermissions || MAX_PENDING_PERMISSIONS
    // #6794 — session cwd anchors the protected-path floor (see
    // isProtectedPathTarget). Optional: when unset the floor resolves targets
    // against process.cwd(), which still catches relative protected paths.
    this._cwd = (typeof cwd === 'string' && cwd.length > 0) ? cwd : null
    // #6771 — durable per-project rule store (PermissionRuleStore). Optional:
    // when present, an `allowAlways` decision persists a rule keyed by this
    // session's cwd, and this session seeds its persistent rules from the store
    // on construction (below) so a prior grant takes effect without re-prompting
    // after a daemon restart.
    this._ruleStore = ruleStore || null
    // #6830 (PR #6842 review) — direct audit callback for persisted-rule
    // auto-approves. Deliberately NOT an EventEmitter event: emitting
    // `permission_resolved` here would ride wirePermissionManager →
    // SessionManager → ws-forwarding → broadcastToSession, spamming every
    // subscribed client with a wire message per rule-matched tool call. The
    // sink is a plain function the WsServer wires straight into its
    // PermissionAuditLog (see ws-server.js _attachPermissionAuditSink), so
    // the signal stays in the audit lane only. Null until wired.
    this._auditSink = null

    this._pendingPermissions = new Map() // requestId -> { resolve, input }
    this._permissionTimers = new Map()   // requestId -> timer
    this._permissionCounter = 0
    // #8430: the user pressed Stop on the turn that is running. Turn-scoped, set
    // by `markUserStopInFlight()` and cleared by `clearUserStopInFlight()` at turn
    // end. The abort listener reads it, so a prompt raised AFTER the Stop but
    // before the provider's abort lands is a Stop's too.
    this._userStopInFlight = false
    // Per-instance (per-session) nonce so requestIds are globally unique
    // across sessions. Without it the id was `perm-${counter}-${ms}` with a
    // counter that restarts at 0 every session — two sessions could mint the
    // same id (same counter + same millisecond), and the parent-level
    // subagent routing table (byok-session.js) would then alias a parent's
    // own pending id against a child's (#5121). The counter is retained for
    // human-readable ordering in logs; global uniqueness comes from the
    // nonce. The id is opaque to all consumers — nothing parses its shape.
    // Full 128-bit UUID (dashes stripped so the nonce stays a single id
    // segment) — 32 bits would be birthday-bound vulnerable at scale.
    this._idNonce = randomUUID().replace(/-/g, '')
    this._lastPermissionData = new Map() // requestId -> emitted permission_request payload

    // Session-scoped permission rules
    this._sessionRules = [] // [{ tool, decision, path? }] — path = #6803 optional scope

    // #6771 — durable per-project rules seeded from the store for THIS
    // session's cwd. Kept SEPARATE from `_sessionRules` so `setRules`/
    // `clearRules` (the session-scoped `set_permission_rules` path, and the
    // clearRules() on a permission-mode switch) never wipe a project-level
    // "always allow", and vice-versa. `_matchesRule` consults both.
    this._persistentRules = (this._ruleStore && this._cwd)
      ? this._ruleStore.getRules(this._cwd)
      : []

    // AskUserQuestion handling
    this._pendingUserAnswer = null // { resolve, input, toolUseId } when waiting for user answer
    this._questionTimer = null
    this._waitingForAnswer = false
  }

  /**
   * Set session-scoped permission rules.
   * Each rule must have a `tool` in ELIGIBLE_TOOLS and a `decision` of 'allow' or 'deny'.
   * Rules for NEVER_AUTO_ALLOW tools are rejected with an error. #6803 — a rule
   * may carry an optional `path` SCOPE (a non-empty string); the stored rule
   * preserves it and {@link _matchesRule} only matches a scoped rule when the
   * tool's target paths fall within it.
   *
   * @param {Array<{tool: string, decision: string, path?: string}>} rules
   * @throws {Error} if any rule is invalid
   */
  setRules(rules) {
    if (!Array.isArray(rules)) {
      throw new Error('rules must be an array')
    }
    // #6448 — bound the session rules array (it is matched on every tool call).
    if (rules.length > MAX_SESSION_RULES) {
      throw new Error(`too many rules (max ${MAX_SESSION_RULES})`)
    }
    for (const rule of rules) {
      if (!rule || typeof rule.tool !== 'string') {
        throw new Error('each rule must have a tool string')
      }
      if (rule.decision !== 'allow' && rule.decision !== 'deny') {
        throw new Error(`rule decision must be 'allow' or 'deny', got '${rule.decision}'`)
      }
      if (NEVER_AUTO_ALLOW.has(rule.tool)) {
        throw new Error(`${rule.tool} is in NEVER_AUTO_ALLOW and cannot be auto-allowed`)
      }
      if (!ELIGIBLE_TOOLS.has(rule.tool)) {
        throw new Error(`${rule.tool} is not in ELIGIBLE_TOOLS`)
      }
      if (rule.path !== undefined && (typeof rule.path !== 'string' || rule.path.length === 0)) {
        throw new Error('rule path scope must be a non-empty string')
      }
    }
    // #6803 — normalize to the stored shape, carrying `path` only when present so
    // an unscoped rule stays a plain { tool, decision } (deepEqual-friendly).
    this._sessionRules = rules.map(normalizeStoredRule)
  }

  /**
   * Return a copy of the current session rules (each rule object cloned so a
   * caller can't mutate the internal set; #6803 — carries `path` when scoped).
   *
   * @returns {Array<{tool: string, decision: string, path?: string}>}
   */
  getRules() {
    return this._sessionRules.map(normalizeStoredRule)
  }

  /**
   * Clear all session-scoped permission rules. Persistent (project-scoped)
   * rules are UNTOUCHED — a mode switch or a `set_permission_rules []` must not
   * silently revoke a durable "always allow" (#6771).
   */
  clearRules() {
    this._sessionRules = []
  }

  /**
   * Return a copy of the durable (project-scoped) rules currently applied to
   * this session, each tagged `persist: 'project'` so a client can render them
   * distinctly from session rules (#6771).
   *
   * @returns {Array<{tool: string, decision: string, persist: 'project'}>}
   */
  getPersistentRules() {
    return this._persistentRules.map((r) => {
      const out = { tool: r.tool, decision: r.decision, persist: 'project' }
      if (typeof r.path === 'string' && r.path.length > 0) out.path = r.path
      return out
    })
  }

  /**
   * Replace this session's durable rule set in memory (does NOT persist —
   * callers that own the store persist separately). Used to re-seed after the
   * store changes out-of-band (e.g. a client edited the project's rules).
   *
   * @param {Array<{tool: string, decision: string}>} rules
   */
  setPersistentRules(rules) {
    this._persistentRules = Array.isArray(rules)
      ? rules
        .filter((r) => r && typeof r.tool === 'string' && (r.decision === 'allow' || r.decision === 'deny'))
        .map(normalizeStoredRule) // #6803 — preserve an optional `path` scope
      : []
  }

  /**
   * #6803 — does this rule's optional `path` SCOPE admit `input`? An UNSCOPED
   * rule (no `path`) matches every input, exactly as before. For a SCOPED rule:
   * an allow rule matches only when the input names at least one target and
   * EVERY target is within the scope (resolved against the session cwd); a deny
   * rule matches when ANY target is within the scope, or when the targets cannot
   * be determined. So a scoped `allow` never auto-approves an out-of-scope
   * target, and an input with no path never matches a scoped allow and falls
   * through to a prompt.
   * @param {{tool: string, decision: string, path?: string}} rule
   * @param {object} [input]
   * @returns {boolean}
   */
  _ruleScopeMatches(rule, input) {
    if (typeof rule.path !== 'string' || rule.path.length === 0) return true
    const targets = collectTargetPaths(rule.tool, input)
    const base = this._cwd || process.cwd()
    if (rule.decision === 'deny') {
      // A refusal matches when ANY target is inside the scope by its path text or
      // by its real location, and when the targets cannot be determined.
      if (targets === null) return true
      return targets.some((t) => lexicallyWithinScope(t, rule.path, base) || realLocationWithinScope(t, rule.path, base, true))
    }
    if (targets === null) return false
    return targets.every((t) => pathWithinScope(t, rule.path, base))
  }

  /**
   * Check whether a tool call matches a session or persistent rule. Session
   * rules are consulted FIRST (a live, intentional session decision wins over a
   * standing project grant), then the durable project rules (#6771). #6803 — a
   * rule with a `path` scope only matches when the tool's target paths fall
   * within it (see {@link _ruleScopeMatches}); `input` is optional, so a bare
   * `_matchesRule(tool)` still resolves unscoped rules unchanged.
   *
   * @param {string} toolName
   * @param {object} [input]  the tool input (for path-scope matching)
   * @returns {'allow'|'deny'|null} null if no rule matches
   */
  _matchesRule(toolName, input) {
    for (const rule of this._sessionRules) {
      if (rule.tool === toolName && this._ruleScopeMatches(rule, input)) {
        return rule.decision
      }
    }
    for (const rule of this._persistentRules) {
      if (rule.tool === toolName && this._ruleScopeMatches(rule, input)) {
        return rule.decision
      }
    }
    return null
  }

  /**
   * #6830 — was the 'allow' decision _matchesRule just returned for `toolName`
   * SOURCED from a durable project-scoped rule (as opposed to a session rule)?
   * Mirrors _matchesRule's own precedence (session rules are checked first and
   * shadow a persistent rule for the same tool) WITHOUT changing _matchesRule's
   * tested return contract (a plain 'allow'|'deny'|null string, asserted
   * directly in permission-manager.test.js). Used only to decide whether a
   * silent auto-approve needs an audit-only signal (see
   * _auditPersistedRuleAutoApprove) — a session-rule-sourced allow is an
   * explicit, non-durable decision the user already made this session and
   * needs no extra trail beyond what's already logged for it.
   * #6803 — mirrors _matchesRule's scope filter too: a session rule only shadows
   * when it actually MATCHES this input (scope included), and the persistent
   * source must be a scope-matching allow.
   * @param {string} toolName
   * @param {object} [input]
   * @returns {boolean}
   */
  _persistentRuleSourced(toolName, input) {
    if (this._sessionRules.some((r) => r.tool === toolName && this._ruleScopeMatches(r, input))) return false
    return this._persistentRules.some((r) => r.tool === toolName && r.decision === 'allow' && this._ruleScopeMatches(r, input))
  }

  /**
   * #6830 (PR #6842 review) — install the direct audit callback for
   * persisted-rule auto-approves. Single-slot (last writer wins — one
   * WsServer audits at a time); pass null/non-function to detach.
   * `projectKey` arrives pre-NORMALIZED (normalizeProjectKey — the
   * PermissionRuleStore key), or null for an unkeyable cwd.
   * @param {null|((info: {tool: string, projectKey: string|null}) => void)} sink
   */
  setAuditSink(sink) {
    this._auditSink = typeof sink === 'function' ? sink : null
  }

  /**
   * #6830 — audit-only signal for a persisted (project-scoped) rule silently
   * auto-approving `toolName` with NO visible prompt: handlePermission
   * short-circuits BEFORE minting a requestId or emitting permission_request,
   * so without this the audit log has ZERO trace of the tool call — an
   * auditor querying permission history can't answer "why did tool X
   * auto-approve after a restart?" from the log alone.
   *
   * PR #6842 review — this must NOT emit `permission_resolved` (or any other
   * session event): permission_resolved is a broadcast-lane event
   * (session-manager.js builtinTransient → ws-forwarding →
   * broadcastToSession), so an emission here would send a wire message to
   * every subscribed client on EVERY rule-matched tool call, at machine
   * speed. Instead it calls the WsServer-wired `_auditSink` directly — the
   * audit lane only, coalesced ring-side by
   * PermissionAuditLog.logPersistedRuleApproval. Guarded so a sink bug can
   * never break tool approval; a no-op when no server has wired a sink.
   * @param {string} toolName
   */
  _auditPersistedRuleAutoApprove(toolName) {
    if (!this._auditSink) return
    try {
      // #6842 review (Copilot) — projectKey is the store's NORMALIZED key
      // (normalizeProjectKey, the same helper every PermissionRuleStore
      // read/write path uses), NOT the raw session cwd: a relative or
      // `..`-laden cwd would otherwise stamp entries an auditor can never
      // match against the persisted rule's key in permission-rules.json.
      this._auditSink({ tool: toolName, projectKey: normalizeProjectKey(this._cwd) })
    } catch (err) {
      this._logWarn(`Permission audit sink threw: ${err?.message || err}`)
    }
  }

  /** The session cwd the protected-path floor resolves against (null when unset). */
  get cwd() {
    return this._cwd
  }

  /**
   * Handle a permission check from the SDK canUseTool callback.
   *
   * For AskUserQuestion: emits user_question and waits for respondToQuestion().
   * For session rules: auto-resolves without prompting.
   * For acceptEdits mode: auto-approves file operation tools.
   * For all other tools: emits permission_request and waits for respondToPermission().
   *
   * @param {string} toolName - The tool requesting permission
   * @param {Object} input - The tool input
   * @param {AbortSignal|null} signal - Abort signal for cancellation
   * @param {string} permissionMode - Current permission mode
   * @param {PermissionUpdate[]} [suggestions] - Suggestions from the SDK
   *   canUseTool callback options — the pre-built permission rules to
   *   echo back via `updatedPermissions` when the user picks "allow
   *   always". Per the Agent SDK 'Always allow' flow, these are the
   *   correct shape of rule to persist for this tool in this session.
   * @param {string} [sourceToolUseId] - #8336: the PROVIDER's id for this
   *   tool call (the SDK's `toolUseID`, BYOK's `block.id`) -- the id its
   *   `tool_start` is recorded under. Only AskUserQuestion reads it.
   * @param {{ requirePrompt?: boolean }} [opts] #7320: `requirePrompt` makes this
   *   request always prompt, in every mode and under every allow rule, exactly as a
   *   floored one does (the caller's own fail-closed verdict, never a floor predicate).
   * @returns {Promise<{behavior: string, updatedInput?: Object, message?: string, updatedPermissions?: Array, cancelledByAbort?: boolean}>}
   */
  handlePermission(toolName, input, signal, permissionMode, suggestions = undefined, sourceToolUseId = undefined, { requirePrompt = false } = {}) {
    if (toolName === 'dev_preview') return Promise.resolve({ behavior: 'deny', message: 'Preview publication requires a client-bound explicit consent request' })
    if (toolName === 'AskUserQuestion') {
      return this._handleAskUserQuestion(input, signal, sourceToolUseId)
    }

    // #6794 — protected-path floor. A path-carrying tool aimed at a protected
    // path (.git/.claude/.vscode/.config/git/.env*) must NOT be silently
    // auto-approved by auto mode, a broad `allow` rule, or acceptEdits — mirror
    // Claude Code's "always ask" floor and let it fall through to the prompt.
    // This is a FLOOR, not a hard deny: a lenient mode simply stops
    // short-circuiting for these paths. A `deny` rule still denies (the floor
    // never widens access), and if the prompt path then auto-denies on
    // no-client/timeout, that is the existing fail-closed behavior.
    //
    // #6803 — the floor is TOOL-AWARE. A non-mutating read (Read/Glob/Grep) is
    // floored ONLY on secret files (env + key material) via isSecretReadTarget —
    // reading a config dir is benign and must stay un-prompted. Every other
    // (mutating / unknown) tool gets the full config-dir + secret write floor.
    //
    // #7004 — that tool-aware choice IS isFlooredTarget (permission-floor.js),
    // the one predicate the HOOK path (`POST /permission-floor`) calls too, so
    // both pipelines cannot drift on which tool gets which floor.
    // #7320 — `requirePrompt` is the caller's own fail-closed verdict (an ACP
    // request whose targets could not be read, or a delete/move/outside-cwd
    // call): it is treated exactly as a floored request — no mode and no allow
    // rule may answer for the operator — without a second floor predicate here.
    const protectedTarget = requirePrompt === true || isFlooredTarget(toolName, input, this._cwd)

    // 'auto' (= SDK bypassPermissions) short-circuit: approve every tool
    // call without consulting rules or emitting a prompt. SdkSession also
    // skips canUseTool registration when starting a turn in auto mode, but
    // a turn that started in another mode keeps its callback alive for the
    // whole turn — without this guard, flipping to auto mid-turn (#3729)
    // still emits prompts because session rules and the prompt path run
    // before any mode check. #6794: the floor takes precedence — a protected
    // target still prompts even under auto.
    //
    // #8619: so does NOT_DELEGABLE_TOOLS — the one list of tools an unattended
    // approver may never say yes to (#7975). A codex sandbox-scope escalation
    // (`request_permissions`) carries no path field, so the floor cannot see
    // it, yet a turn-scoped grant would switch off the only floor codex has
    // (`apply_patch` → `changes[].path`) for the rest of the turn. Now that
    // codex Auto keeps `approvalPolicy: 'on-request'`, this is the first path
    // on which such a request can reach the short-circuit; it falls through to
    // the prompt, exactly as `autoAllowPending` leaves a pending one pending.
    if (permissionMode === 'auto' && !protectedTarget && !NOT_DELEGABLE_TOOLS.has(toolName)) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input || {} })
    }

    // Session rules: check before acceptEdits and the prompt path. #6794: a
    // protected target skips the `allow` branch (fall through to the prompt);
    // a `deny` rule still denies.
    const ruleDecision = this._matchesRule(toolName, input)
    if (ruleDecision !== null && !(protectedTarget && ruleDecision === 'allow')) {
      this._logInfo(`Permission rule matched for ${toolName}: ${ruleDecision}`)
      if (ruleDecision === 'allow') {
        // #6830 — a durable project rule (not a session rule) just silently
        // auto-approved this tool call. Record it via the direct audit sink
        // (NOT an event — see _auditPersistedRuleAutoApprove) so the
        // permission audit log has a trace even though no prompt was shown.
        if (this._persistentRuleSourced(toolName, input)) {
          this._auditPersistedRuleAutoApprove(toolName)
        }
        return Promise.resolve({ behavior: 'allow', updatedInput: input || {} })
      }
      return Promise.resolve({ behavior: 'deny', message: 'Denied by session rule' })
    }

    // acceptEdits: auto-approve file operations, prompt for everything else.
    // #6794: the floor takes precedence — a protected target still prompts.
    // A file operation is auto-approved only when every target resolves inside
    // the session cwd (isInsideSessionScope, the predicate the hook path asks
    // through `POST /permission-floor` too); a target outside it prompts. A
    // matching `allow` rule above is the user's own grant and has already
    // answered for an ordinary outside target; only the floor outranks a rule.
    if (permissionMode === 'acceptEdits' && ACCEPT_EDITS_TOOLS.has(toolName) && !protectedTarget &&
        isInsideSessionScope(toolName, input, this._cwd)) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input || {} })
    }

    return new Promise((resolve) => {
      const requestId = `perm-${this._idNonce}-${++this._permissionCounter}-${Date.now()}`
      // #6448 — bound concurrent pending permissions (each holds entries in
      // _pendingPermissions / _permissionTimers / _lastPermissionData plus a
      // live timer). A normal session has 1-2 pending; this only trips under a
      // flood, where the incoming request is auto-denied rather than letting
      // those grow unbounded. The per-request timeout (below) sweeps stuck old
      // entries, so the cap + timeout together bound memory.
      if (this._pendingPermissions.size >= this._maxPendingPermissions) {
        this._logInfo(`Pending-permission cap (${this._maxPendingPermissions}) reached — auto-denying ${requestId}`)
        resolve({ behavior: 'deny', message: 'Too many pending permission requests' })
        return
      }
      this._pendingPermissions.set(requestId, {
        resolve,
        // #8363: the provider's id for this tool call, so `hasPendingForToolUse`
        // can say whether its prompt is STILL waiting (not merely was asked).
        toolUseId: sourceToolUseId,
        input: input || {},
        // Preserve the single floor verdict made above. A later mode switch
        // may drain ordinary prompts, but it must not turn an already pending
        // protected-path prompt into an implicit approval.
        protectedTarget,
        // Stashed for the allowAlways branch of respondToPermission so
        // we can echo them back as updatedPermissions per the SDK
        // 'Always allow' flow.
        suggestions: Array.isArray(suggestions) ? suggestions : [],
      })

      const toolInput = input || {}
      // #6038/#6048/#6049/#8384: the broadcast description is built by
      // `describeToolInput`, the one place a description is derived from a tool
      // input: redaction (of the identifying field, or of the SANITIZED input
      // when none exists) always runs before the 200-char clip. The raw input is
      // never serialized into it.
      const description = describeToolInput(toolInput, toolName).slice(0, 200)

      this._logInfo(`Permission request ${requestId}: ${toolName}`)

      // #6038: redact before broadcast. The raw input/description are kept for
      // execution via the _pendingPermissions entry above; this payload is
      // broadcast/display only, so a secret in a value (or the stringified
      // fallback description) must not reach subscribed clients.
      // #7968: carry the floor verdict computed above so an external consumer
      // of permission_request (e.g. the agent-control MCP, #7854) can tell a
      // floored prompt apart from an ordinary one. Stashed on _lastPermissionData
      // too, so both the resend path (resendPendingPermissions) and this
      // broadcast agree — one computation, replayed verbatim.
      const recordDescription = describeByNamedField(toolInput)
      const permPayload = {
        requestId,
        tool: toolName,
        description,
        input: sanitizeToolInput(toolInput),
        remainingMs: this._timeoutMs,
        createdAt: Date.now(),
        floored: protectedTarget,
        explicitConsent: false,
        nonDelegable: NOT_DELEGABLE_TOOLS.has(toolName),
        // #8348: the identifying field of the RAW input, redacted, for the
        // session's permission transcript. Not on the wire (the request builder
        // picks its fields), and read from the raw input because the broadcast
        // copy of a large input no longer has the field.
        ...(recordDescription !== undefined ? { recordDescription } : {}),
      }
      this._lastPermissionData.set(requestId, permPayload)
      this.emit('permission_request', permPayload)

      // Synchronous listeners may destroy, clear or answer the request. Drain
      // any entry registered after destruction too; clearAll skips settled ones.
      if (this._destroyed) this.clearAll()
      if (!this._pendingPermissions.has(requestId)) return

      // Auto-deny on abort signal. WHY the signal aborted is not on the signal --
      // a user Stop and a failed turn (a dead app-server, a stalled stream) abort
      // the same controller -- so the user's Stop entry point sets the turn's
      // "user Stop in flight" flag (`markUserStopInFlight`, #8374/#8430) and this
      // reads it when the abort lands: `stopped` for a Stop, `aborted` for
      // everything else. The flag, not a mark on each prompt, so a prompt raised
      // in the window between the Stop and the abort is covered too.
      if (signal) {
        const onAbort = () => {
          const pending = this._pendingPermissions.get(requestId)
          if (pending) {
            const reason = this._userStopInFlight ? 'stopped' : 'aborted'
            this._pendingPermissions.delete(requestId)
            this._lastPermissionData.delete(requestId)
            this._clearPermissionTimer(requestId)
            // Keep the settlement cause on the decision: a later abort must
            // not turn an already resolved user denial into a cancellation.
            resolve({ behavior: 'deny', message: 'Request cancelled', cancelledByAbort: true })
            this.emit('permission_resolved', {
              requestId,
              decision: 'deny',
              reason,
              resolvedBy: RESOLVED_BY.abort,
              ...stoppedToolUseField(reason, pending.toolUseId),
            })
          }
        }
        // An abort during the emit happened before the listener was attached.
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      // Auto-deny after timeout if no response
      const timer = setTimeout(() => {
        this._permissionTimers.delete(requestId)
        if (this._pendingPermissions.has(requestId)) {
          this._logInfo(`Permission ${requestId} timed out, auto-denying`)
          this._pendingPermissions.delete(requestId)
          this._lastPermissionData.delete(requestId)
          resolve({ behavior: 'deny', message: 'Permission timed out' })
          this.emit('permission_resolved', { requestId, decision: 'deny', reason: 'timeout', resolvedBy: RESOLVED_BY.timeout })
        }
      }, this._timeoutMs)
      this._permissionTimers.set(requestId, timer)
    })
  }

  /**
   * #8374/#8430: the user pressed Stop. Record that for the rest of the turn, so
   * the abort that follows resolves every open prompt -- including one raised
   * between this call and the abort -- with `reason: 'stopped'` instead of
   * `'aborted'`.
   *
   * Called only from the user's Stop entry point (the `interrupt` message
   * handler), never from `interrupt()` itself: the scheduler and teardown call
   * that too, and a turn failed by a stalled stream or a dead app-server aborts
   * the same controller. Those are not Stops.
   *
   * Ends with the turn (`clearUserStopInFlight`, called from the session's turn
   * teardown), so a later turn's failure is not mislabelled.
   */
  markUserStopInFlight() {
    this._userStopInFlight = true
  }

  /** #8430: the turn is over; a Stop pressed during it must not label the next. */
  clearUserStopInFlight() {
    this._userStopInFlight = false
  }

  /** #8430: has the user pressed Stop on the turn that is running? */
  isUserStopInFlight() {
    return this._userStopInFlight
  }

  /**
   * #8281: request ids of the permission prompts waiting for a decision. A copy,
   * so a caller cannot reach the private map through it.
   * @returns {string[]}
   */
  getPendingPermissionIds() {
    return Array.from(this._pendingPermissions.keys())
  }

  /** #8430: is any permission prompt or question waiting for a decision right now? */
  hasPendingPrompt() {
    return this._pendingPermissions.size > 0 || this._pendingUserAnswer != null
  }

  /**
   * Handle AskUserQuestion via canUseTool.
   * Emits user_question and waits for respondToQuestion() to deliver the
   * user's answer, then resolves with structured updatedInput.
   */
  /**
   * #8363: is a permission prompt (or AskUserQuestion) for this PROVIDER tool-use
   * id still waiting for a decision? Reads the live pending state, which a
   * response clears synchronously -- unlike a promise continuation, which runs a
   * microtask later.
   * @param {string} toolUseId
   * @returns {boolean}
   */
  hasPendingForToolUse(toolUseId) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return false
    if (this._pendingUserAnswer?.sourceToolUseId === toolUseId) return true
    for (const entry of this._pendingPermissions.values()) {
      if (entry.toolUseId === toolUseId) return true
    }
    return false
  }

  _handleAskUserQuestion(input, signal, sourceToolUseId = undefined) {
    return new Promise((resolve) => {
      const questionInput = input || {}
      // #8470: this manager holds ONE pending question. A second one arriving
      // while the first is still open used to overwrite the slot, so the first
      // `canUseTool` promise never settled (the tool call hung until the turn
      // ended), its timer kept running against the NEW question, and its card
      // read pending on every client. End it as a deny, tell the clients, and
      // only then take the slot.
      this._supersedePendingQuestion()
      this._waitingForAnswer = true
      const toolUseId = `ask-${this._idNonce}-${++this._permissionCounter}-${Date.now()}`
      // #3975: stash toolUseId on the pending entry so clearAll() can
      // emit it on the cleared-variant permission_resolved. Without
      // toolUseId the sdk-session re-emit gate at sdk-session.js:281
      // drops the event and the unified pipeline never prunes the
      // questionSessionMap entry — small leak (~80 bytes) per
      // message-completion-while-question-pending event, bounded only by
      // session_destroyed cleanup.
      const entry = { resolve, input: questionInput, toolUseId, sourceToolUseId }
      this._pendingUserAnswer = entry
      this._logInfo(`AskUserQuestion detected (${toolUseId})`)
      // #8336: without the provider's id, the restore-time sweep cannot tell
      // which `tool_start` this question belongs to, so a restart mid-question
      // will leave it looking like any other replayed question ("(resolved)").
      // Both providers that reach here (SDK, BYOK) are meant to supply it. Say so
      // once, with the id the question WAS recorded under, and carry on.
      if (typeof sourceToolUseId !== 'string' || sourceToolUseId.length === 0) {
        this._logWarn(
          `AskUserQuestion ${toolUseId} has no provider tool-use id; a restart while it is pending cannot mark it interrupted (#8336)`,
        )
      }

      // #8336: `toolUseId` here is chroxy's own `ask-...` id (what the answer
      // routes on), which is NOT the id the provider recorded the
      // AskUserQuestion `tool_start` under. Carry the provider's id alongside
      // it so the restore-time sweep can tell which question a swept tool start
      // belongs to. Never on the live wire: the event normalizer picks
      // `toolUseId` and `questions` only.
      this.emit('user_question', {
        toolUseId,
        questions: questionInput.questions,
        ...(typeof sourceToolUseId === 'string' && sourceToolUseId.length > 0
          ? { sourceToolUseId }
          : {}),
      })

      // Superseding the previous question can itself destroy the manager before
      // this entry is installed. Drain it too, without settling old entries twice.
      if (this._destroyed) this.clearAll()
      // Only the question still owning the slot may arm its timer.
      if (this._pendingUserAnswer !== entry) return

      // Auto-deny on abort signal
      if (signal) {
        const onAbort = () => {
          // #8470: identity, not "something is pending". A superseded question's
          // listener stays on the (shared) turn signal; without this it would
          // cancel the question that replaced it.
          if (this._pendingUserAnswer === entry) {
            // #8430: same cause attribution as a permission prompt's abort.
            const reason = this._userStopInFlight ? 'stopped' : 'aborted'
            this._clearQuestionTimer()
            this._pendingUserAnswer = null
            this._waitingForAnswer = false
            resolve({ behavior: 'deny', message: 'Cancelled', cancelledByAbort: true })
            this.emit('permission_resolved', { toolUseId, reason, resolvedBy: RESOLVED_BY.abort, ...stoppedToolUseField(reason, sourceToolUseId) })
          }
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      // Auto-deny after timeout if no response
      this._questionTimer = setTimeout(() => {
        this._questionTimer = null
        if (this._pendingUserAnswer) {
          this._logInfo(`Question ${toolUseId} timed out, auto-denying`)
          this._pendingUserAnswer = null
          this._waitingForAnswer = false
          resolve({ behavior: 'deny', message: 'Question timed out' })
          this.emit('permission_resolved', { toolUseId, reason: 'timeout', resolvedBy: RESOLVED_BY.timeout })
        }
      }, this._timeoutMs)
    })
  }

  /**
   * #8470: end the pending AskUserQuestion, if any, because a newer one is about
   * to replace it. Resolves its `canUseTool` promise as a deny (the tool call
   * ends and the agent hears why), stops its timer, and emits the question
   * variant of `permission_resolved` with `reason: 'superseded'` so the clients
   * stop showing it as waiting. Not an answer: nothing is recorded as answered.
   */
  _supersedePendingQuestion() {
    const superseded = this._pendingUserAnswer
    if (!superseded) return
    this._clearQuestionTimer()
    this._pendingUserAnswer = null
    this._waitingForAnswer = false
    this._logInfo(`Question ${superseded.toolUseId} superseded by a newer question`)
    superseded.resolve({ behavior: 'deny', message: 'Superseded by a newer question' })
    this.emit('permission_resolved', { toolUseId: superseded.toolUseId, decision: 'deny', reason: 'superseded', resolvedBy: RESOLVED_BY.cleared })
  }

  /**
   * Resolve a pending permission request.
   *
   * @param {string} requestId - The permission request ID
   * @param {string} decision - 'allow', 'deny', or 'allowAlways'
   * @param {*} [editedInput] - #6543/#6773 client edits merged under the
   *   {@link EDITABLE_INPUT_FIELDS} whitelist on an approve (ignored on deny).
   * @param {string} [reason] - #6773 operator-supplied free-text deny reason;
   *   used only on a `deny` to replace the fixed 'User denied' agent message.
   * @param {string} [scope] - #8517 `session` when the user chose "Allow for
   *   Session" (the decision is then `allow`). A LABEL for the permission_resolved
   *   event and the journal: it changes nothing about how the request is resolved,
   *   and is dropped unless it rides beside `allow` (permission-scope.js).
   * @param {{ kind: string }} [resolvedBy] #9119 WHO resolved it (`RESOLVED_BY.*`). Absent means
   *   `cleared`: an unattributed caller must never read as a person, so a client's answer
   *   passes `RESOLVED_BY.user` explicitly (permission-resolver.js) and a daemon-made one passes
   *   `rule` (policy) or `cleared` (nobody to ask).
   * @returns {boolean} true if a pending permission was found and resolved,
   *   false if the requestId was unknown (already resolved or expired).
   */
  respondToPermission(requestId, decision, editedInput, reason, scope, resolvedBy) {
    const pending = this._pendingPermissions.get(requestId)
    if (!pending) {
      this._logWarn(`No pending permission for ${requestId}`)
      return false
    }
    // Explicit consent has its own client-bound response route. Generic
    // responders, durable grants and edited inputs cannot approve it.
    if (pending.explicitConsent === true && decision !== 'deny') return false
    // #6543: capture the tool name BEFORE deleting the last-permission data, so
    // the editedInput whitelist knows which content field(s) are substitutable.
    const toolName = this._lastPermissionData.get(requestId)?.tool
    // #8446: build the approved input BEFORE touching any state. A refused edit
    // throws EditedInputRefusedError with the request still pending, so the caller
    // (permission-resolver.js) can answer it; ignored on a deny.
    const approvedInput = (decision === 'allow' || decision === 'allowAlways')
      ? mergeEditedInput(pending.input, editedInput, toolName)
      : pending.input
    // #7320: mergeEditedInput returns the pending input's own REFERENCE when
    // nothing was edited and a new object whenever an edit was applied.
    if (this._refuseEditedInput && approvedInput !== pending.input) {
      throw new EditedInputRefusedError('This agent cannot run an edited request, so it was denied. Approve the request unchanged or deny it.')
    }
    this._pendingPermissions.delete(requestId)
    this._lastPermissionData.delete(requestId)
    this._clearPermissionTimer(requestId)

    this._logInfo(`Permission ${requestId} resolved: ${decision}`)

    // Emit before resolve() so listeners see the pending-count drop
    // before any follow-on work runs synchronously.
    const resolvedScope = permissionScope(decision, scope)
    this.emit('permission_resolved', { requestId, decision, reason: 'user', resolvedBy: normalizeResolvedBy(resolvedBy) ?? RESOLVED_BY.cleared, ...(resolvedScope ? { scope: resolvedScope } : {}) })

    // #6543 (feature B): on an approve, an operator who reviewed the proposed
    // Write/Edit per-hunk may narrow the CONTENT (never the path — see
    // mergeEditedInput, built above from the RAW input, #8446). The merged input
    // flows to the agent's tool executor as `updatedInput`, which still
    // path-confines the write.

    if (decision === 'allow') {
      pending.resolve({ behavior: 'allow', updatedInput: approvedInput })
    } else if (decision === 'allowAlways') {
      // Per the Agent SDK type contract (PermissionResult in
      // @anthropic-ai/claude-agent-sdk coreTypes.d.ts), behavior is
      // strictly 'allow' | 'deny' — there is NO 'allowAlways' variant.
      // The "always allow" flow works by returning behavior='allow'
      // AND attaching a list of permission rules to persist via
      // updatedPermissions (which the SDK sources from the `suggestions`
      // field of the canUseTool callback options, stashed on pending
      // at capture time).
      //
      // Pre-audit, we passed behavior:'allowAlways' directly to the SDK
      // callback, which the SDK silently coerced (or dropped) — the
      // user-facing "Allow Always" button effectively did nothing more
      // than a plain "Allow", and no persistent rule was added. Found
      // by Skeptic in the 2026-04-11 production readiness audit.
      const result = {
        behavior: 'allow',
        updatedInput: approvedInput,
      }
      if (pending.suggestions && pending.suggestions.length > 0) {
        result.updatedPermissions = pending.suggestions
      }
      // #6771 — persist a DURABLE project-scoped rule so this grant survives a
      // daemon restart (the SDK `updatedPermissions` above only persists within
      // the SDK's own session). Only for rule-eligible tools: the store rejects
      // NEVER_AUTO_ALLOW / non-ELIGIBLE tools, so an `allowAlways` on Bash (or a
      // codex `shell`) degrades to a one-shot allow and is NEVER durably
      // whitelisted. Seed the in-memory persistent set too so the very next tool
      // call in THIS session auto-allows without re-prompting.
      if (toolName && this._persistAllowAlways && this._ruleStore && this._cwd) {
        const persisted = this._ruleStore.addRule(this._cwd, { tool: toolName, decision: 'allow' })
        if (persisted) {
          // Re-seed the in-memory set so the very next tool call in THIS session
          // auto-allows. The client-facing `permission_rules_updated` broadcast
          // is emitted by the WS response handler (settings-handlers.js) after
          // this resolves — getPersistentRules() reflects the update synchronously.
          this.setPersistentRules(this._ruleStore.getRules(this._cwd))
        }
      }
      pending.resolve(result)
    } else {
      // #6773 — carry the operator's free-text reason (bounded + redacted) back
      // to the agent as the denial message, instead of the fixed 'User denied'.
      pending.resolve({ behavior: 'deny', message: buildDenyMessage(reason) })
    }
    return true
  }

  /**
   * Send a response to an AskUserQuestion prompt.
   *
   * @param {string} text - The user's text answer
   * @param {Object} [answersMap] - Per-question answers map
   * @param {string} [toolUseId] - #8460: the chroxy question id the answer was
   *   given for (the `ask-...` id on the `user_question` frame). When supplied and
   *   it is not the pending question's, the answer is for a different question
   *   (a retry, a second client, a reconnect re-send landing after the first
   *   question was answered or timed out), so it is dropped rather than resolved
   *   against whichever question happens to be pending now. Absent, the answer
   *   goes to the pending question as before. `typeof === 'string'`, not
   *   truthiness: an empty id is still an id, and still not this question's.
   * @param {{ freeformText?: string }} [opts] - #9531: an "Other" answer arrives
   *   as `text` = the Other label plus `opts.freeformText` = what was typed. The
   *   agent gets the typed text.
   * @returns {boolean|undefined} `false` only when the answer was refused for a
   *   mismatching `toolUseId` (the pending question is untouched, nothing reached
   *   the agent). `undefined` otherwise, including "nothing was pending".
   */
  respondToQuestion(text, answersMap, toolUseId = undefined, opts = undefined) {
    if (!this._pendingUserAnswer) return
    if (typeof toolUseId === 'string' && toolUseId !== this._pendingUserAnswer.toolUseId) {
      this._logWarn(
        `Question response dropped: answer is for ${JSON.stringify(toolUseId)} but the pending question is ${JSON.stringify(this._pendingUserAnswer.toolUseId)}`,
      )
      return false
    }
    this._clearQuestionTimer()
    // #3988: include toolUseId on the answered emit for symmetry with the
    // other 3 question-variant emit sites (aborted/timeout/cleared). The
    // 'auto' path applies only to requestId-based prompts —
    // autoAllowPending() leaves AskUserQuestion entries untouched — so
    // there is no auto-variant question emit to mirror.
    //
    // The user-response handler at packages/server/src/handlers/input-handlers.js:451
    // already prunes questionSessionMap eagerly before calling this method,
    // so the unified-pipeline cleanup is redundant on the happy path — but
    // the sdk-session re-emit gate at sdk-session.js:281 keys on
    // (data.requestId || data.toolUseId), and any future internal path
    // (or refactor that drops the eager delete) would silently leak. Read
    // toolUseId BEFORE the null-out below, mirroring the clearAll #3975
    // pattern.
    const { resolve, input, toolUseId: pendingToolUseId } = this._pendingUserAnswer
    this._pendingUserAnswer = null
    this._waitingForAnswer = false

    // #9531: the agent gets the typed text of an Other answer. The log keeps the
    // label and only the typed text's length, as input-handlers does.
    const answerText = freeformAnswerText(text, opts)
    const typedNote = answerText === text ? '' : ` + typed text (${answerText.length} chars)`
    this._logInfo(`Question response received: "${text.slice(0, 60)}"${typedNote}`)

    // Emit before resolve() so listeners (e.g. the SdkSession
    // inactivity-timer resumer, #2831) see the state flip before any
    // downstream synchronous work runs.
    // Route cleanup only: the normalizer emits no frame for this. The clients learn
    // of the answer from `broadcastQuestionAnswered` (handlers/input-handlers.js,
    // #9582), the sole announcer, which carries the answer text this event lacks.
    this.emit('permission_resolved', { toolUseId: pendingToolUseId, reason: 'answered', resolvedBy: RESOLVED_BY.user })

    // Build structured answers map: SDK expects { [questionText]: selectedLabel }.
    // Per @anthropic-ai/claude-agent-sdk sdk-tools.d.ts (AskUserQuestionOutput.answers,
    // ~line 2696) the contract is explicit: each value is a plain string,
    // and multi-select answers are comma-separated. So this layer
    // normalizes the dashboard's wire shape (native string | string[] post-
    // #4731, or legacy JSON-stringified arrays from #4604 Chunk B
    // dashboards) into that canonical string-per-question shape before
    // resolving the canUseTool Promise — otherwise the model would receive
    // raw JSON literals like '["A","B"]' as the user's answer text (#4731).
    const answers = {}
    const questions = input.questions || []
    const questionKeys = new Set(questions.map(q => q.question))
    if (answersMap && typeof answersMap === 'object' && Object.keys(answersMap).length > 0) {
      // Per-question answers provided by the client — only copy known question keys
      for (const key of Object.keys(answersMap)) {
        if (questionKeys.has(key)) {
          answers[key] = normalizeAnswerValue(answersMap[key])
        }
      }
    } else if (questions.length > 0) {
      // Fallback: single answer mapped to all questions
      for (const q of questions) {
        answers[q.question] = answerText
      }
    }

    resolve({
      behavior: 'allow',
      updatedInput: {
        questions,
        answers,
      },
    })
  }

  /**
   * #7457 -- the AskUserQuestion this manager is still blocked on, if any.
   *
   * A read-through of `_pendingUserAnswer`, which IS the blocked `canUseTool`
   * resolver: every path that resolves the promise nulls it in the same
   * statement block (`respondToQuestion`, the abort listener, the question
   * timer, `clearAll`), so this can never report a question the turn is no
   * longer waiting on. There is no second record to leak.
   *
   * `autoAllowPending()` is deliberately NOT one of those paths (#3729/#4462):
   * solicited user input is not a permission gate, so a mode switch to
   * auto/bypass leaves the resolver blocked -- and therefore leaves the
   * question correctly pending here.
   *
   * Shaped as an array because the other two providers hold a MAP of them, and
   * `ws-history.resendPendingQuestions` reads one shape from every provider.
   *
   * @returns {{ toolUseId: string, questions: object[] }[]}
   */
  getPendingQuestions() {
    const pending = this._pendingUserAnswer
    if (!pending) return []
    return [{ toolUseId: pending.toolUseId, questions: pending.input?.questions ?? [] }]
  }

  /**
   * Clear a permission timeout timer by request ID.
   */
  _clearPermissionTimer(requestId) {
    const timer = this._permissionTimers.get(requestId)
    if (timer) {
      clearTimeout(timer)
      this._permissionTimers.delete(requestId)
    }
  }

  /**
   * Clear the AskUserQuestion timeout timer.
   */
  _clearQuestionTimer() {
    if (this._questionTimer) {
      clearTimeout(this._questionTimer)
      this._questionTimer = null
    }
  }

  /**
   * Auto-allow every ordinary outstanding permission request. Called when the
   * session switches into auto/bypass mode (#3729) — the user has just
   * enabled broad auto-approval, so an ordinary prompt still on screen should
   * resolve as if they had clicked Allow rather than sit there until
   * timeout. Pending AskUserQuestion prompts are NOT touched: those are
   * solicited user input, not permission gates. Protected-path prompts also
   * remain pending because Auto is still subject to the permission floor.
   *
   * #4462: MCP trust prompts (requestMcpTrust) are also exempt — their
   * allow path PERSISTS the binary to ~/.chroxy/mcp-trust.json forever
   * via byok-mcp-fleet's recordTrust call. A panic-button bypass is "I
   * trust everything for this turn" semantics, NOT "trust this MCP
   * binary forever." Treating mcp_spawn under auto as deny re-prompts
   * the user next start — they can explicitly approve then, when the
   * decision is in front of them.
   *
   * #7975: a pending `request_permissions` prompt (codex's sandbox-scope
   * escalation) carries neither `protectedTarget` nor `mcpTrust` — before
   * this fix it fell straight through to the default allow branch below, so
   * a session that flipped into auto/bypass mode mid-turn silently granted a
   * sandbox-scope escalation the user never explicitly approved. This is now
   * checked by TOOL NAME against {@link NOT_DELEGABLE_TOOLS} — the exact same
   * Set agent-control's `respondPermission` gate uses, so the daemon's "never
   * approve without a human" list has one source of truth, not two that can
   * drift — via the tool name stashed on `_lastPermissionData` (the pending
   * entry itself carries no tool field). It is left GENUINELY PENDING, the
   * same treatment as a protected-path prompt: the original `permission_request`
   * broadcast already reached any connected client when the prompt was first
   * emitted, and `resendPendingPermissions` (ws-permissions.js) replays it to
   * a reconnecting client for as long as it stays in `_pendingPermissions` —
   * nothing here removes it from either map, so it is neither silently
   * granted nor silently dropped. `mcp_spawn` is ALSO in NOT_DELEGABLE_TOOLS,
   * but this check is placed AFTER the `mcpTrust` branch below (which fires
   * for every mcp_spawn entry) so mcp_spawn's existing explicit-deny handling
   * is unchanged — this only widens what happens to `request_permissions`.
   *
   * #7975-followup: the tool-name lookup FAILS CLOSED — a pending entry with
   * no recoverable `_lastPermissionData` (which every current call site sets
   * in lockstep with `_pendingPermissions`, so this is a belt-and-braces
   * default, not a reachable path today) is preserved genuinely pending, same
   * as a known not-delegable tool, rather than silently allowed.
   */
  autoAllowPending() {
    if (this._pendingPermissions.size === 0) return
    const pendingIds = Array.from(this._pendingPermissions.keys())
    let allowed = 0
    let deniedMcpTrust = 0
    let preservedProtected = 0
    let preservedNotDelegable = 0
    for (const requestId of pendingIds) {
      const pending = this._pendingPermissions.get(requestId)
      if (!pending) continue
      if (pending.protectedTarget === true) {
        preservedProtected += 1
        continue
      }
      if (pending.mcpTrust === true) {
        this._pendingPermissions.delete(requestId)
        this._lastPermissionData.delete(requestId)
        this._clearPermissionTimer(requestId)
        // Don't silently persist trust on bypass. Deny — the MCP server
        // won't spawn for this session, but no on-disk trust entry is
        // written, and the user re-prompts next start.
        pending.resolve({
          behavior: 'deny',
          message: 'MCP trust not persisted via auto-mode bypass; approve explicitly to trust this server',
        })
        this.emit('permission_resolved', { requestId, decision: 'deny', reason: 'auto_mode_mcp_trust_bypass', resolvedBy: RESOLVED_BY.auto_mode })
        deniedMcpTrust += 1
        continue
      }
      // #7975 — same NOT_DELEGABLE_TOOLS set agent-control's respondPermission
      // gate consults, checked by the tool name stashed alongside this
      // requestId (the pending entry itself has no tool field). Left pending,
      // never deleted — see the doc comment above.
      //
      // #7975-followup — every current call site sets `_lastPermissionData`
      // in the SAME synchronous step as `_pendingPermissions` (handlePermission
      // and requestMcpTrust both do this, and nothing else in this module ever
      // mutates either map), so `lastData` below is not expected to be missing
      // in practice. But `NOT_DELEGABLE_TOOLS.has(undefined)` is `false` — if
      // that invariant were ever violated by a future change, an entry with no
      // recoverable tool name would silently fall through to the ALLOW branch
      // below, which is exactly the bug this fix exists to close, just for an
      // unknown tool instead of a known one. Fail closed instead: treat a
      // missing lookup the same as a not-delegable tool (leave it genuinely
      // pending for a human) rather than assume it is safe to allow.
      const lastData = this._lastPermissionData.get(requestId)
      if (pending.explicitConsent === true || !lastData || NOT_DELEGABLE_TOOLS.has(lastData.tool)) {
        preservedNotDelegable += 1
        continue
      }
      this._pendingPermissions.delete(requestId)
      this._lastPermissionData.delete(requestId)
      this._clearPermissionTimer(requestId)
      pending.resolve({ behavior: 'allow', updatedInput: pending.input })
      this.emit('permission_resolved', { requestId, decision: 'allow', reason: 'auto_mode', resolvedBy: RESOLVED_BY.auto_mode })
      allowed += 1
    }
    if (deniedMcpTrust > 0 || preservedProtected > 0 || preservedNotDelegable > 0) {
      this._logInfo(
        `Auto-allowed ${allowed} pending permission(s), denied ${deniedMcpTrust} MCP trust prompt(s), preserved ${preservedProtected} protected-path prompt(s), and preserved ${preservedNotDelegable} not-delegable prompt(s) on auto mode switch`,
      )
    } else {
      this._logInfo(`Auto-allowed ${allowed} pending permission(s) on auto mode switch`)
    }
  }

  /**
   * Auto-deny all pending permissions and questions. Called on message
   * completion or session destruction.
   */
  clearAll({ userStop = this._userStopInFlight } = {}) {
    // #8430: why the prompts are being drained. On a live claude-sdk Stop this is
    // the path that resolves them (the generator throws AbortError and the turn
    // ends through the session's teardown; the abort listener never ran first), so
    // a user Stop in flight must be read HERE. `userStop` lets a caller that has
    // already cleared the flag in its own teardown pass the value it captured.
    const requestReason = userStop === true ? 'stopped' : 'cleared'
    // Collect requestIds first so we can emit permission_resolved AFTER
    // the maps are cleared — the SdkSession timeout-pause listener decrements
    // its counter on each event and should see a consistent final state.
    const pendingIds = Array.from(this._pendingPermissions.keys())
    // #8430: the provider's tool-use id of each, for a `stopped` resolution.
    const pendingToolUseIds = new Map()
    for (const [requestId, pending] of this._pendingPermissions) pendingToolUseIds.set(requestId, pending.toolUseId)
    // #3975: capture the pending-answer entry (not just a boolean) so we
    // can include its toolUseId on the cleared emit. Without toolUseId the
    // sdk-session re-emit gate drops the event and questionSessionMap
    // leaks. Reading toolUseId BEFORE the null-out below avoids races
    // with any synchronous listeners on the resolve.
    const clearedUserAnswer = this._pendingUserAnswer

    // Auto-deny pending permissions and clear timers
    for (const [requestId, pending] of this._pendingPermissions) {
      this._clearPermissionTimer(requestId)
      pending.resolve({ behavior: 'deny', message: 'Message completed' })
    }
    this._pendingPermissions.clear()
    this._lastPermissionData.clear()

    // #6027: belt-and-braces — the loop above only clears timers for entries
    // still in _pendingPermissions. A permission timer whose requestId has
    // already left that map would otherwise survive destroy() and keep the
    // suite alive without --test-force-exit. Drop any stragglers.
    for (const timer of this._permissionTimers.values()) clearTimeout(timer)
    this._permissionTimers.clear()

    // Auto-deny pending user answer
    this._clearQuestionTimer()
    if (this._pendingUserAnswer) {
      this._pendingUserAnswer.resolve({ behavior: 'deny', message: 'Message completed' })
      this._pendingUserAnswer = null
    }
    this._waitingForAnswer = false

    // Emit resolved events so listeners reset any paused state (#2831).
    for (const requestId of pendingIds) {
      this.emit('permission_resolved', {
        requestId,
        decision: 'deny',
        reason: requestReason,
        resolvedBy: resolvedByForReason(requestReason),
        ...stoppedToolUseField(requestReason, pendingToolUseIds.get(requestId)),
      })
    }
    if (clearedUserAnswer) {
      // #3975: toolUseId is required for the EventNormalizer to prune
      // questionSessionMap on the cleared path. The SdkSession
      // timeout-pause listener (#2831) ignores fields it doesn't know
      // about, so the extra toolUseId is harmless there.
      this.emit('permission_resolved', {
        toolUseId: clearedUserAnswer.toolUseId,
        reason: requestReason,
        resolvedBy: resolvedByForReason(requestReason),
        ...stoppedToolUseField(requestReason, clearedUserAnswer.sourceToolUseId),
      })
    }
  }

  /** Request one-time human consent without mode, rule or durable-grant shortcuts. */
  requestExplicitConsent({ requestId, clientId, tool, input, description, signal }) {
    if (!requestId || !clientId || !NOT_DELEGABLE_TOOLS.has(tool)) throw new Error('Invalid explicit consent request')
    if (signal?.aborted || this._pendingPermissions.has(requestId)) return Promise.resolve(false)
    return new Promise((resolve) => {
      const finish = (allowed, reason) => {
        if (!this._pendingPermissions.has(requestId)) return
        this._pendingPermissions.delete(requestId)
        this._lastPermissionData.delete(requestId)
        this._clearPermissionTimer(requestId)
        signal?.removeEventListener('abort', abort)
        this.emit('permission_resolved', { requestId, decision: allowed ? 'allow' : 'deny', reason, resolvedBy: resolvedByForReason(reason) })
        resolve(allowed)
      }
      const abort = () => finish(false, 'aborted')
      const payload = {
        requestId, tool, input: sanitizeToolInput(input), description: describeComposedText(description),
        remainingMs: this._timeoutMs, createdAt: Date.now(), floored: true,
        explicitConsent: true, nonDelegable: true,
      }
      this._pendingPermissions.set(requestId, {
        input, suggestions: [], explicitConsent: true, clientId,
        finish,
        resolve: result => {
          signal?.removeEventListener('abort', abort)
          resolve(result?.behavior === 'allow')
        },
      })
      this._lastPermissionData.set(requestId, payload)
      signal?.addEventListener('abort', abort, { once: true })
      this._permissionTimers.set(requestId, setTimeout(() => finish(false, 'timeout'), this._timeoutMs))
      this.emit('permission_request', payload)
    })
  }

  respondToExplicitConsent(requestId, decision, { clientId, editedInput, scope } = {}) {
    const pending = this._pendingPermissions.get(requestId)
    if (pending?.explicitConsent !== true || pending.clientId !== clientId) return false
    if (!['allow', 'deny'].includes(decision) || editedInput !== undefined || scope !== undefined) return false
    pending.finish(decision === 'allow', 'user')
    return true
  }

  /**
   * #4457: trust gate for spawning an MCP server child. Reuses the
   * existing _pendingPermissions machinery so the dashboard / mobile
   * permission UIs render this with zero changes — they receive a
   * standard `permission_request` event and call `respondToPermission`
   * with allow/deny.
   *
   * Behavior:
   *  - On allow (or allowAlways): resolves to true; caller persists trust.
   *  - On deny: resolves to false; caller marks the client DEAD.
   *  - On timeout (default permissionTimeout): treated as deny.
   *
   * #6821: also handles REMOTE (streamable-HTTP / SSE) servers, which carry a
   * `url` + `headerKeys` instead of `command`/`args`/`envKeys`. The url is
   * credential-stripped (via redactMcpUrl) before it reaches the description
   * or the broadcast input; header VALUES are never passed in.
   *
   * #7939: `server.source` (an `MCP_SERVER_SOURCE` value — see
   * byok-mcp-config.js) names WHICH config scope this spawn config came from.
   * It is validated against the closed `MCP_SERVER_SOURCE_VALUES` roster and
   * only forwarded into the prompt payload when it matches — an absent or
   * unrecognized value is silently DROPPED (never passed through as-is),
   * consistent with never sending free-form text where a closed enum belongs.
   * A caller that predates #7939 (or a cfg built without going through
   * discovery/add) simply omits it, and the prompt shows no source, which is
   * the same "no source" the client already has to handle for every other
   * field it treats as optional.
   *
   * @param {{ name: string, command?: string, args?: string[], envKeys?: string[], url?: string, headerKeys?: string[], source?: string }} server
   * @param {{ isCancelled?: () => boolean }} [options] Caller cancellation checked before registration and after prompt listeners run.
   * @returns {Promise<boolean>}
   */
  async requestMcpTrust(server, { isCancelled } = {}) {
    if (this._destroyed) return false
    const isRemote = typeof server.url === 'string' && server.url.length > 0
    const safeUrl = isRemote ? redactMcpUrl(server.url) : ''
    const source = MCP_SERVER_SOURCE_VALUES.includes(server.source) ? server.source : undefined
    // #6834 — for a REMOTE server, best-effort-resolve the host BEFORE we build
    // the prompt so the consent string can show when a "remote" URL actually
    // points at a loopback / private / internal address (owner decision:
    // display, never block beyond the existing cloud-metadata hard-block).
    // Resolution is non-fatal — resolveTrustAddress returns a 'could not
    // resolve host' record on any failure and never throws. Only the hostname
    // is read (from the already-redacted url); only IPs come back. The stdio
    // path has no url, so no await runs and its prompt still emits synchronously
    // (autoAllowPending / pending-size assertions depend on that).
    const resolved = isRemote
      ? await resolveTrustAddress(safeUrl, { lookup: this._mcpTrustLookup || undefined })
      : null
    if (this._destroyed || isCancelled?.()) return false
    return new Promise((resolve) => {
      const requestId = `mcp-trust-${this._idNonce}-${++this._permissionCounter}-${Date.now()}`
      const argv0 = Array.isArray(server.args) && server.args.length > 0 ? server.args[0] : ''
      const input = {
        mcpServer: isRemote
          ? {
              name: server.name,
              url: safeUrl,
              headerKeys: Array.isArray(server.headerKeys) ? [...server.headerKeys] : [],
              // Structured mirror of the resolved-address marker embedded in
              // `description`. Plain strings/arrays/bools — survives
              // sanitizeToolInput untouched — so a client that renders MCP-trust
              // input structurally can surface it without re-parsing the string.
              resolvedAddress: resolved
                ? {
                    resolved: resolved.resolved,
                    addresses: resolved.addresses,
                    classification: resolved.classification,
                    display: resolved.display,
                  }
                : null,
              // #7939: OMITTED (not null) when absent/unrecognized, matching
              // every other optional field on this payload — a client that
              // doesn't know the field yet just doesn't see the key.
              ...(source ? { source } : {}),
            }
          : {
              name: server.name,
              command: server.command,
              args: Array.isArray(server.args) ? [...server.args] : [],
              envKeys: Array.isArray(server.envKeys) ? [...server.envKeys] : [],
              // #7939: see the remote branch's comment above.
              ...(source ? { source } : {}),
            },
      }
      const description = isRemote
        ? `Connect to MCP server "${server.name}" at ${safeUrl}${resolved ? ` — ${resolved.display}` : ''}`
        : `Spawn MCP server "${server.name}" running ${server.command}${argv0 ? ' ' + argv0 : ''}`

      // Wrap pending entry so respondToPermission's standard mapping
      // ({behavior:'allow'} or {behavior:'deny'}) translates to a boolean
      // for the caller. updatedInput / suggestions are unused on the trust
      // path — we only care about allow-vs-deny.
      //
      // #4462: mark this entry as an MCP-trust prompt so autoAllowPending
      // can treat it differently. Auto-allow is the "panic button"
      // bypass — it's the right call for one-shot Read/Bash/Edit prompts
      // (the user just declared "approve everything") but the WRONG call
      // for MCP trust, which persists forever via recordTrust on allow.
      // The persistence semantics turn a bypass into a "trust this binary
      // forever" decision the user never explicitly made. We tag the
      // entry and have autoAllowPending deny it instead.
      this._pendingPermissions.set(requestId, {
        resolve: (result) => resolve(result?.behavior === 'allow'),
        input,
        suggestions: [],
        mcpTrust: true,
      })

      this._logInfo(`MCP trust request ${requestId}: ${server.name}`)

      // #6038: redact before broadcast (description embeds server.command/argv0;
      // input carries args/envKeys). Raw values for execution live on the
      // _pendingPermissions entry above.
      // #7968: mcp_spawn carries no PROTECTED_PATH_INPUT_FIELDS (its input is
      // `{ mcpServer: {...} }`, not a bare file_path/path/notebook_path), so
      // isFlooredTarget is always false here — computed rather than hardcoded
      // so this stays correct if that ever changes.
      const shownDescription = describeComposedText(description)
      const permPayload = {
        requestId,
        tool: 'mcp_spawn',
        description: shownDescription,
        input: sanitizeToolInput(input),
        remainingMs: this._timeoutMs,
        createdAt: Date.now(),
        floored: isFlooredTarget('mcp_spawn', input, this._cwd),
        explicitConsent: false,
        nonDelegable: true,
        // #8348: for the permission transcript (see handlePermission). The
        // shown description is already redacted and clipped.
        recordDescription: shownDescription,
      }
      this._lastPermissionData.set(requestId, permPayload)
      this.emit('permission_request', permPayload)

      // destroy()/clearAll() or a synchronous response already settled the
      // pending entry. In particular, do not resolve a drained request twice.
      if (this._destroyed || !this._pendingPermissions.has(requestId)) return
      if (isCancelled?.()) {
        const pending = this._pendingPermissions.get(requestId)
        this._pendingPermissions.delete(requestId)
        this._lastPermissionData.delete(requestId)
        pending.resolve({ behavior: 'deny', message: 'Request cancelled' })
        this.emit('permission_resolved', { requestId, decision: 'deny', reason: 'cleared', resolvedBy: resolvedByForReason('cleared') })
        return
      }

      const timer = setTimeout(() => {
        this._permissionTimers.delete(requestId)
        if (this._pendingPermissions.has(requestId)) {
          this._logInfo(`MCP trust ${requestId} timed out, auto-denying`)
          this._pendingPermissions.delete(requestId)
          this._lastPermissionData.delete(requestId)
          resolve(false)
          this.emit('permission_resolved', { requestId, decision: 'deny', reason: 'timeout', resolvedBy: RESOLVED_BY.timeout })
        }
      }, this._timeoutMs)
      this._permissionTimers.set(requestId, timer)
    })
  }

  /**
   * Clean up all resources.
   */
  destroy() {
    this._destroyed = true
    this.clearAll()
    this.removeAllListeners()
  }

  /** @private */
  _logInfo(msg) {
    if (this._log.info) {
      this._log.info(msg)
    } else {
      _fallbackLog.info(msg)
    }
  }

  /** @private */
  _logWarn(msg) {
    if (this._log.warn) {
      this._log.warn(msg)
    } else {
      _fallbackLog.warn(msg)
    }
  }
}

/**
 * #4731 — coerce a dashboard-supplied per-question answer value into the
 * SDK's canonical string shape. The SDK's `AskUserQuestionOutput.answers`
 * (see `@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts:2696`) types every
 * value as a plain string with multi-select answers comma-separated.
 *
 * Accepted inputs:
 *   - Array of labels (post-#4731 wire shape from updated dashboards) →
 *     joined as `"A, B, C"`.
 *   - JSON-stringified array (`'["A","B"]'` — the legacy #4604 Chunk B
 *     dashboard JSON.stringifies multi-select arrays to fit the original
 *     `Record<string,string>` schema) → parsed then joined.
 *   - Plain string (single-select, freeform, or model-side "Other"
 *     sentinel) → passed through unchanged.
 *
 * Anything else (null, undefined, object, number) coerces to the empty
 * string — the SDK then receives a null-equivalent answer and the model
 * surfaces "no preference" semantics, which is safer than throwing and
 * stalling the canUseTool Promise.
 */
function normalizeAnswerValue(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '')).join(', ')
  }
  if (typeof value === 'string') {
    // Detect the legacy JSON-stringified-array shape. Bare strings (e.g.
    // `"Red"`) never look like JSON arrays, so this gate is tight enough
    // that no plain-string answer is accidentally parsed. The try/catch
    // means a string that merely starts with `[` but isn't valid JSON
    // (e.g. someone literally answered `"[note]"`) falls through to the
    // pass-through return below — no data loss.
    if (value.length >= 2 && value.startsWith('[') && value.endsWith(']')) {
      try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v ?? '')).join(', ')
        }
      } catch {
        // not JSON — fall through
      }
    }
    return value
  }
  return ''
}

/**
 * Wire a PermissionManager's three events to a session's own EventEmitter and
 * install the back-compat accessors (`_pendingPermissions` / `_lastPermissionData`,
 * read by ws-permissions.js + settings-handlers.js). Extracted from the two
 * in-process providers (SdkSession, ByokSession) that each hand-rolled the same
 * wiring (audit P2-9); Docker variants inherit from these.
 *
 * The only real asymmetry is SdkSession's inactivity-timer pause/resume around a
 * pending permission (#2831) — passed as optional `onRequest` (fired on both
 * permission_request and user_question, before the re-emit) and `onResolved`
 * (fired on every permission_resolved, before the requestId/toolUseId re-emit
 * guard). ByokSession passes neither.
 *
 * @param {import('events').EventEmitter} session  the session to re-emit on
 * @param {PermissionManager} permissions
 * @param {{ onRequest?: () => void, onResolved?: () => void }} [hooks]
 */
export function wirePermissionManager(session, permissions, { onRequest, onResolved } = {}) {
  permissions.on('permission_request', (data) => {
    if (onRequest) onRequest()
    session.emit('permission_request', data)
  })
  permissions.on('user_question', (data) => {
    if (onRequest) onRequest()
    session.emit('user_question', data)
  })
  permissions.on('permission_resolved', (data) => {
    if (onResolved) onResolved()
    // #3048: re-emit so the unified pipeline (SessionManager → ws-forwarding →
    // EventNormalizer → broadcast) fans the resolution out to every client.
    // #3736: AskUserQuestion resolutions carry `toolUseId` instead of
    // `requestId` — re-emit both shapes so the EventNormalizer can prune the
    // questionSessionMap entry (pre-fix this branch was dropped and the map
    // leaked one entry per timeout/abort/clear). The permission-audit listener
    // in ws-server.js gates on `data.requestId` and ignores the question variant.
    if (data && (data.requestId || data.toolUseId)) {
      session.emit('permission_resolved', data)
    }
  })
  // Backward-compatible accessors used by ws-permissions.js + settings-handlers.js.
  session._pendingPermissions = permissions._pendingPermissions
  session._lastPermissionData = permissions._lastPermissionData
  // #7457 -- delegate the still-blocked AskUserQuestion set, read after every
  // history replay by `ws-history.resendPendingQuestions`. Installed HERE, once,
  // rather than as three identical overrides on SdkSession / ByokSession /
  // CodexAppServerSession: those are exactly the hand-copied parallel wirings
  // audit P2-9 folded into this function, and the third copy is always the one
  // that gets forgotten. Shadows BaseSession's empty default as an own property.
  session.getPendingQuestions = () => permissions.getPendingQuestions()
  // #6830 (PR #6842 review) — public delegate so the WsServer can wire its
  // PermissionAuditLog straight into this manager's persisted-rule audit path
  // (ws-server.js _attachPermissionAuditSink) without reaching into privates.
  // Installed for every wirePermissionManager provider (sdk / byok / codex).
  session.setPermissionAuditSink = (sink) => permissions.setAuditSink(sink)
}
