/**
 * ACP permission bridge (#7320) — translates ACP `session/request_permission`
 * requests onto Chroxy's existing `PermissionManager` (and therefore its single
 * protected-path floor in `permission-floor.js`) and maps decisions back onto
 * ACP option selections.
 *
 * ONE RULE MATTERS MOST:
 *   Never implement a second permission floor here. Protected-path / secret-read
 *   classification belongs solely to `permission-floor.js` (reached through
 *   `PermissionManager.handlePermission`).
 *
 * Option-selection safety:
 *   ACP permissions are option-based — the agent proposes the option list.
 *   - We NEVER send `allow_always` to the external ACP agent. Even when the
 *     user chooses `allowAlways` in Chroxy, `PermissionManager` +
 *     `PermissionRuleStore` own the standing grant and silently auto-approve
 *     subsequent benign calls with `allow_once`. Granting `allow_always` on the
 *     ACP wire would make the external agent stop sending
 *     `session/request_permission` for future calls — bypassing Chroxy's
 *     protected-path floor (`.env`, `.git/hooks/*`, `.claude/settings.json`),
 *     path-scoped rule boundaries, and live rule revocation.
 *   - An approval that carries an operator EDIT is never forwarded as a plain
 *     option: the agent only receives an option id, so it would run its ORIGINAL
 *     operation while the operator believes the edited one was approved. The
 *     PermissionManager refuses such edits (see `refuseEditedInput`); this
 *     bridge additionally selects `cancelled` for any allow whose `updatedInput`
 *     is not the request's own input.
 *   - If the agent offers no `allow_once` option, we fail closed
 *     (`{ outcome: { outcome: 'cancelled' } }`) rather than silently widening a
 *     single approval into an agent-side standing grant.
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isFlooredTarget, collectChangeTargets, FLOOR_MAX_CALL_TARGETS } from './permission-floor.js'
import { resolveTargetComponentwiseSync } from './utils/componentwise-resolver.js'
import { isPathWithin } from './utils/path-containment.js'

const ACP_KIND_TO_CHROXY_TOOL = Object.freeze(Object.assign(Object.create(null), {
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'WebFetch',
}))

// Kinds whose permission is about files: a request of one of these kinds whose
// target cannot be read must prompt (fail closed), never fall through to a mode
// or a rule that cannot see what it is approving.
const PATH_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search'])
// Kinds that carry no file target; they keep the normal policy.
const NON_PATH_KINDS = new Set(['execute', 'fetch', 'think'])

// Every spelling of a file path an ACP agent is known to put in `rawInput`.
const RAW_PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'absolute_path', 'filePath', 'dir_path']
// The `rawInput` keys worth remembering between a `tool_call` and its later
// `session/request_permission` (bounded: nothing else is kept).
const REMEMBERED_RAW_FIELDS = [...RAW_PATH_FIELDS, 'command', 'glob', 'include', 'pattern', 'url', 'query', 'description']

const MAX_REMEMBERED_TOOL_CALLS = 256
const MAX_TITLE_IN_DESCRIPTION = 80
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0
}

/**
 * Normalise one path string: a `file://` URI becomes a filesystem path; any
 * other scheme cannot be judged and is unextractable (`null`); a blank string is
 * `''` (nothing to judge).
 * @param {string} value
 * @returns {string|null}
 */
function normalizePathString(value) {
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  if (SCHEME_RE.test(trimmed)) {
    if (!/^file:/i.test(trimmed)) return null
    try { return fileURLToPath(trimmed) } catch { return null }
  }
  return trimmed
}

/**
 * Collector for the target paths of one tool call. A Set dedupes in O(1), and
 * the call is marked `oversize` as soon as more than FLOOR_MAX_CALL_TARGETS
 * would be copied, so an agent-sized array is never enumerated past the cap.
 */
function newFacts() {
  return { paths: new Set(), malformed: false, oversize: false, selectors: [], selectorsBad: false, budget: MAX_DECLARED_ELEMENTS }
}

// The most elements all of a call's target-bearing arrays may DECLARE in total
// (each one also may not exceed FLOOR_MAX_CALL_TARGETS on its own). Lengths are
// compared before anything is enumerated or copied.
const MAX_DECLARED_ELEMENTS = FLOOR_MAX_CALL_TARGETS * 4
const MAX_SELECTORS = 16

function spend(facts, n) {
  facts.budget -= n
  if (n > FLOOR_MAX_CALL_TARGETS || facts.budget < 0) facts.oversize = true
  return !facts.oversize
}

/** Every search selector spelling (`glob`, `include`) a call supplies; each is judged. */
function collectSelectors(facts, rawInput) {
  for (const key of ['glob', 'include']) {
    const value = rawInput[key]
    if (value === undefined || value === null) continue
    let text = null
    if (typeof value === 'string') text = value
    else if (Array.isArray(value) && value.length <= 64 && value.every((v) => typeof v === 'string')) text = value.join(' ')
    if (text === null || facts.selectors.length >= MAX_SELECTORS) { facts.selectorsBad = true; continue }
    if (!facts.selectors.includes(text)) facts.selectors.push(text)
  }
}

function addPath(facts, value, { blankIsMalformed = false } = {}) {
  if (typeof value !== 'string') { facts.malformed = true; return }
  const normalized = normalizePathString(value)
  if (normalized === null) { facts.malformed = true; return }
  if (normalized === '') { if (blankIsMalformed) facts.malformed = true; return }
  if (facts.paths.size >= FLOOR_MAX_CALL_TARGETS && !facts.paths.has(normalized)) { facts.oversize = true; return }
  facts.paths.add(normalized)
}

/**
 * Collect the target paths named by ONE ACP tool-call-shaped object
 * (`locations`, diff `content`, the known `rawInput` path keys) into `facts`.
 * Anything that is not a well-formed path marks the call `malformed`; the
 * caller then requires a prompt.
 */
function collectPaths(facts, tc) {
  const raw = isPlainObject(tc.rawInput) ? tc.rawInput : null
  // Declared lengths first: nothing is enumerated or copied once any target-bearing
  // array (locations, diff content, rawInput.changes) is over the limit.
  for (const arr of [tc.locations, tc.content, raw?.changes]) {
    if (Array.isArray(arr) && !spend(facts, arr.length)) return
  }
  if (tc.locations !== undefined && tc.locations !== null) {
    if (!Array.isArray(tc.locations)) facts.malformed = true
    else {
      for (const loc of tc.locations) {
        if (typeof loc === 'string') {
          // Not the ACP shape (`{ path }`), but the path is still judged.
          facts.malformed = true
          addPath(facts, loc)
        } else if (isPlainObject(loc) && Array.isArray(loc.path)) {
          facts.malformed = true
          if (!spend(facts, loc.path.length)) return
          for (const element of loc.path) addPath(facts, element)
        } else if (isPlainObject(loc)) {
          addPath(facts, loc.path, { blankIsMalformed: true })
        } else {
          facts.malformed = true
        }
        if (facts.oversize) return
      }
    }
  }
  if (tc.content !== undefined && tc.content !== null) {
    if (!Array.isArray(tc.content)) facts.malformed = true
    else {
      for (const item of tc.content) {
        if (isPlainObject(item) && item.type === 'diff') addPath(facts, item.path, { blankIsMalformed: true })
        if (facts.oversize) return
      }
    }
  }
  if (raw) {
    for (const key of RAW_PATH_FIELDS) {
      const value = raw[key]
      if (value === undefined || value === null) continue
      addPath(facts, value)
    }
    // rawInput.changes: the patch-shaped list (path, and a rename's destination),
    // read by the same extraction the floor and scoped rules use.
    if (raw.changes !== undefined && raw.changes !== null) {
      if (!Array.isArray(raw.changes)) facts.malformed = true
      else {
        const { complete, paths } = collectChangeTargets(raw.changes)
        if (!complete) facts.malformed = true
        for (const changePath of paths) addPath(facts, changePath)
      }
    }
    collectSelectors(facts, raw)
  }
}

/**
 * Bounded memory of the metadata an agent sent in `tool_call` /
 * `tool_call_update` session updates, keyed by toolCallId. An ACP
 * `ToolCallUpdate` inside `session/request_permission` may omit everything but
 * the id, so the permission request is hydrated from what was sent earlier
 * (union of paths, latest kind/title, merged rawInput) — otherwise a request
 * naming only an id would be judged on an empty input.
 */
export class AcpToolCallMemory {
  constructor(max = MAX_REMEMBERED_TOOL_CALLS) {
    this._max = max
    this._calls = new Map()
  }

  /** @param {object} update a `tool_call` / `tool_call_update` session update */
  record(update) {
    if (!isPlainObject(update) || !nonEmptyString(update.toolCallId)) return
    const id = update.toolCallId
    const prior = this._calls.get(id)
    const facts = newFacts()
    if (prior) {
      for (const p of prior.paths) facts.paths.add(p)
      facts.malformed = prior.malformed
      facts.oversize = prior.oversize
      facts.selectors = [...prior.selectors]
      facts.selectorsBad = prior.selectorsBad
    }
    collectPaths(facts, update)
    // Every kind the call has ever carried, not just the latest: a re-label must not
    // drop the checks the earlier kind required.
    const kinds = new Set(prior?.kinds || [])
    if (nonEmptyString(update.kind)) kinds.add(update.kind)
    const rawInput = { ...(prior?.rawInput || {}) }
    if (isPlainObject(update.rawInput)) {
      for (const key of REMEMBERED_RAW_FIELDS) {
        if (Object.hasOwn(update.rawInput, key)) rawInput[key] = update.rawInput[key]
      }
    }
    const entry = {
      kind: nonEmptyString(update.kind) ? update.kind : (prior?.kind ?? null),
      title: nonEmptyString(update.title) ? update.title : (prior?.title ?? null),
      kinds,
      rawInput,
      paths: facts.paths,
      malformed: facts.malformed,
      oversize: facts.oversize,
      selectors: facts.selectors,
      selectorsBad: facts.selectorsBad,
    }
    this._calls.delete(id)
    this._calls.set(id, entry)
    if (this._calls.size > this._max) this._calls.delete(this._calls.keys().next().value)
  }

  get(toolCallId) {
    return typeof toolCallId === 'string' ? this._calls.get(toolCallId) : undefined
  }

  clear() {
    this._calls.clear()
  }

  get size() {
    return this._calls.size
  }
}

/** Is `target` outside the session cwd, as the filesystem resolves it? Fails closed. */
function resolvesOutsideCwd(target, cwd) {
  try {
    const base = resolve(cwd)
    if (!isPathWithin(resolve(base, target), base)) return true
    const realBase = realpathSync(base)
    return !isPathWithin(resolveTargetComponentwiseSync(realBase, target, { left: FLOOR_MAX_CALL_TARGETS * 16 }), realBase)
  } catch {
    return true
  }
}

/**
 * Map an ACP `ToolCallUpdate` (`params.toolCall`) onto the `(toolName, input)`
 * pair that `PermissionManager.handlePermission` and `permission-floor.js`
 * expect.
 *
 * Every path in `toolCall.locations`, `toolCall.content` diff blocks and the
 * known `rawInput` path keys (`file://` URIs converted) — plus anything the
 * agent sent earlier for the same toolCallId (`known`, see
 * {@link AcpToolCallMemory}) — is merged into `input.changes`, and the first is
 * populated onto `input.file_path` (`input.path` for a search) when no path
 * field was supplied, so both `isFlooredTarget` and path-scoped rules (`#6803`)
 * inspect ALL target paths — never just the first location.
 *
 * Unknown or missing ACP kinds always map to `'acp_tool'` (fail closed:
 * ineligible for `acceptEdits` / durable auto-allow rules, while still subject
 * to the full protected-path write floor when any path is attached).
 *
 * `requirePrompt` is the fail-closed verdict for what the floor cannot judge
 * (the caller passes it to `handlePermission`, which then treats the request
 * exactly like a floored one): a path kind with no readable target or a
 * malformed location, a missing/unknown/`other` kind, a delete or move, a
 * target outside `cwd`, and a search whose ANY root is floored (the floor's own
 * search predicate is asked once per root: it reads only one `path`).
 * `oversize` means more targets than the floor's per-call limit: refuse.
 *
 * @param {object|null|undefined} toolCall
 * @param {{ known?: object, cwd?: string }} [opts]
 * @returns {{ toolName: string, input: object, toolCallId: string|undefined, kind: string|null, requirePrompt: boolean, oversize: boolean }}
 */
export function mapAcpToolCallToPermissionInput(toolCall, { known, cwd } = {}) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {}
  const toolCallId = typeof tc.toolCallId === 'string' && tc.toolCallId.length > 0
    ? tc.toolCallId
    : undefined
  const kind = nonEmptyString(tc.kind) ? tc.kind : (known?.kind ?? null)
  const title = nonEmptyString(tc.title) ? tc.title : (known?.title ?? null)
  const ownRaw = isPlainObject(tc.rawInput) ? tc.rawInput : {}
  const rawInput = { ...(known?.rawInput || {}), ...ownRaw }

  // Request first, hydrated paths after: the order the agent most recently named them.
  const ordered = newFacts()
  collectPaths(ordered, tc)
  if (known) {
    for (const p of known.paths) ordered.paths.add(p)
    for (const sel of known.selectors) if (!ordered.selectors.includes(sel)) ordered.selectors.push(sel)
    ordered.malformed = ordered.malformed || known.malformed
    ordered.oversize = ordered.oversize || known.oversize
    ordered.selectorsBad = ordered.selectorsBad || known.selectorsBad
  }
  if (ordered.paths.size > FLOOR_MAX_CALL_TARGETS || ordered.selectors.length > MAX_SELECTORS) ordered.oversize = true
  // Over the limit: nothing below enumerates or copies anything further.
  if (ordered.oversize) {
    return { toolName: 'acp_tool', input: {}, toolCallId, kind, requirePrompt: true, oversize: true }
  }
  const allPaths = [...ordered.paths]
  // Every kind this call has carried (latest wins for the tool name; the checks below
  // are the UNION of what each kind requires).
  const kinds = new Set(known?.kinds || [])
  if (nonEmptyString(tc.kind)) kinds.add(tc.kind)

  // Own-property lookup against a null-prototype table prevents prototype keys
  // (e.g. `toString`, `constructor`) from matching, and unknown/omitted kinds
  // always fail closed to `'acp_tool'` (never `'Edit'`, which is in
  // ACCEPT_EDITS_TOOLS and ELIGIBLE_TOOLS).
  const toolName = (kind && Object.hasOwn(ACP_KIND_TO_CHROXY_TOOL, kind))
    ? ACP_KIND_TO_CHROXY_TOOL[kind]
    : 'acp_tool'

  const input = { ...rawInput }
  const hasNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0
  if (allPaths.length > 0) {
    if (toolName === 'Grep') {
      if (!hasNonEmptyString(input.path)) input.path = allPaths[0]
    } else if (!hasNonEmptyString(input.file_path) && !hasNonEmptyString(input.path)) {
      input.file_path = allPaths[0]
    }
  }
  // Every selector alias, remembered or current, is what the Grep check sees.
  if (ordered.selectors.length > 0) input.glob = ordered.selectors.join(' ')

  // Every synthetic change carries a valid PATCH_CHANGE_KINDS `kind` so
  // `collectChangeTargets()` returns `complete: true` for well-formed ACP
  // calls (enabling path-scoped rules in PermissionManager without false
  // denials or false safety guards) while still failing closed if `rawInput.changes`
  // contained a malformed or non-array value.
  const changeKind = kind === 'delete' ? 'delete' : 'update'
  const mappedChanges = allPaths.map((p) => ({ path: p, kind: changeKind }))
  if (Array.isArray(input.changes)) {
    input.changes = [...input.changes, ...mappedChanges]
  } else if (input.changes !== undefined) {
    // Preserve non-array rawInput.changes as an invalid entry so
    // `collectChangeTargets()` marks `complete: false` (fail closed for scoped
    // allow rules) while still inspecting every mapped target path for the floor.
    input.changes = [input.changes, ...mappedChanges]
  } else if (mappedChanges.length > 0) {
    input.changes = mappedChanges
  }

  // The prompt headline leads with what will actually run or be touched; the
  // agent-supplied title (which can say anything) follows, clipped.
  let what = ''
  if (toolName === 'Bash') {
    if (typeof input.command === 'string') what = input.command
    else if (Array.isArray(input.command) && input.command.every((c) => typeof c === 'string')) what = input.command.join(' ')
  } else if (allPaths.length > 0) {
    what = `${kind || 'tool'} ${allPaths[0]}${allPaths.length > 1 ? ` (+${allPaths.length - 1} more)` : ''}`
  }
  const clippedTitle = title ? title.trim().slice(0, MAX_TITLE_IN_DESCRIPTION) : ''
  const description = what && clippedTitle ? `${what} — ${clippedTitle}` : (what || clippedTitle)
  if (description) input.description = description
  else delete input.description

  let requirePrompt = ordered.malformed || ordered.selectorsBad
  // A call that changed kind between updates is not judged by whichever label came
  // last (a re-label must not shed checks): it always prompts.
  if (kinds.size > 1) requirePrompt = true
  const kindList = kinds.size > 0 ? [...kinds] : [null]
  const base = (typeof cwd === 'string' && cwd.length > 0) ? cwd : process.cwd()
  for (const k of kindList) {
    if (PATH_KINDS.has(k)) {
      if (allPaths.length === 0) requirePrompt = true
      // Deleting or moving is never something a mode or a rule may approve silently.
      if (k === 'delete' || k === 'move') requirePrompt = true
      if (!requirePrompt) {
        for (const p of allPaths) {
          if (resolvesOutsideCwd(p, base)) { requirePrompt = true; break }
        }
      }
      if (k === 'search' && !requirePrompt) {
        // The floor's search checks read only `input.path`; ask it about every root,
        // with every selector the call supplied.
        const probes = ordered.selectors.length > 0 ? ordered.selectors : [undefined]
        outer: for (const root of allPaths) {
          for (const sel of probes) {
            if (isFlooredTarget('Grep', { path: root, ...(sel !== undefined ? { glob: sel } : {}) }, base)) { requirePrompt = true; break outer }
          }
        }
      }
    } else if (!NON_PATH_KINDS.has(k)) {
      requirePrompt = true
    }
  }

  return { toolName, input, toolCallId, kind, requirePrompt, oversize: ordered.oversize }
}

/**
 * Select the ACP `RequestPermissionOutcome` for a resolved `PermissionManager`
 * result.
 *
 * Always selects `allow_once` on allow (never `allow_always`) so Chroxy's
 * `PermissionManager` + `permission-floor.js` remain in the loop for every
 * future tool call and respect live rule revocations. An option roster that
 * repeats an `optionId` is ambiguous (an allow and a reject sharing one id), so
 * it selects nothing.
 *
 * @param {object} opts
 * @param {'allow'|'deny'|string} opts.behavior
 * @param {Array<{ optionId?: string, kind?: string }>} opts.options
 * @returns {{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }}
 */
export function selectAcpPermissionOption({
  behavior,
  options,
}) {
  const list = Array.isArray(options)
    ? options.filter((o) => o && typeof o === 'object' && typeof o.optionId === 'string' && o.optionId.length > 0)
    : []

  if (hasDuplicateOptionIds(list)) return { outcome: { outcome: 'cancelled' } }

  if (behavior === 'allow') {
    const onceOpt = list.find((o) => o.kind === 'allow_once')
    if (onceOpt) return { outcome: { outcome: 'selected', optionId: onceOpt.optionId } }

    // Never widen an approval onto agent-side `allow_always`. Fail closed.
    return { outcome: { outcome: 'cancelled' } }
  }

  if (behavior === 'deny') {
    const rejectOnce = list.find((o) => o.kind === 'reject_once')
    if (rejectOnce) return { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } }
    // Declining is the safe direction, so a reject_always is an acceptable
    // fallback when no reject_once is offered — it only ever refuses, and the
    // agent is free to ask again; it never grants anything. (The mirror
    // fallback for allow does NOT exist: see above.)
    const rejectAlways = list.find((o) => o.kind === 'reject_always')
    if (rejectAlways) return { outcome: { outcome: 'selected', optionId: rejectAlways.optionId } }
    return { outcome: { outcome: 'cancelled' } }
  }

  return { outcome: { outcome: 'cancelled' } }
}

function hasDuplicateOptionIds(list) {
  const seen = new Set()
  for (const o of list) {
    if (seen.has(o.optionId)) return true
    seen.add(o.optionId)
  }
  return false
}

const cancelled = () => ({ outcome: { outcome: 'cancelled' } })

/**
 * Bridge one ACP `session/request_permission` request through a real
 * `PermissionManager` and return an ACP `RequestPermissionResponse`.
 *
 * @param {object} opts
 * @param {object} opts.params - ACP `RequestPermissionRequest`
 * @param {import('./permission-manager.js').PermissionManager} opts.permissionManager
 * @param {string} [opts.permissionMode='approve']
 * @param {AbortSignal|null} [opts.signal=null]
 * @param {string} [opts.cwd] - the session cwd (defaults to the manager's)
 * @param {AcpToolCallMemory|null} [opts.toolCallMemory] - earlier tool_call metadata to hydrate from
 * @returns {Promise<{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }>}
 */
export async function bridgeAcpPermissionRequest({
  params,
  permissionManager,
  permissionMode = 'approve',
  signal = null,
  cwd,
  toolCallMemory = null,
}) {
  if (signal?.aborted) return cancelled()

  if (!permissionManager || typeof permissionManager.handlePermission !== 'function') {
    return selectAcpPermissionOption({
      behavior: 'deny',
      options: params?.options,
    })
  }

  // An ambiguous roster can never produce an allow: do not even ask.
  const rosterOptions = Array.isArray(params?.options)
    ? params.options.filter((o) => o && typeof o === 'object' && typeof o.optionId === 'string' && o.optionId.length > 0)
    : []
  if (hasDuplicateOptionIds(rosterOptions)) return cancelled()

  const toolCall = params?.toolCall
  const known = toolCallMemory?.get(toolCall?.toolCallId)
  const effectiveCwd = (typeof cwd === 'string' && cwd.length > 0) ? cwd : permissionManager.cwd
  const { toolName, input, toolCallId, kind, requirePrompt, oversize } = mapAcpToolCallToPermissionInput(toolCall, { known, cwd: effectiveCwd })
  // More targets than the floor will judge in one call: refuse, never prompt.
  if (oversize) return cancelled()

  // Sentinel suggestion so `PermissionManager.respondToPermission(..., 'allowAlways')`
  // attaches `updatedPermissions` on the resolved decision. Never persisted as an
  // SDK rule; durable persistence is handled inside PermissionManager via ruleStore.
  const suggestions = [{ acpToolCallId: toolCallId || null, acpKind: kind }]

  // A per-request signal: the PermissionManager hangs an abort listener on the
  // signal it is given for every prompt, so giving it the long-lived turn
  // signal would accumulate one per request. The single link to the turn signal
  // below is removed when the request settles.
  const requestAbort = new AbortController()
  const onTurnAbort = () => requestAbort.abort()
  if (signal) signal.addEventListener('abort', onTurnAbort, { once: true })

  let result
  try {
    result = await permissionManager.handlePermission(
      toolName,
      input,
      requestAbort.signal,
      permissionMode,
      suggestions,
      toolCallId,
      { requirePrompt },
    )
  } catch {
    return cancelled()
  } finally {
    if (signal) signal.removeEventListener('abort', onTurnAbort)
  }

  if (signal?.aborted) return cancelled()

  // The agent receives only an option id, so an approval whose input is not the
  // request's own (an operator edit) cannot be honoured: approving would run
  // the agent's ORIGINAL operation. Fail closed.
  if (result?.behavior === 'allow' && result.updatedInput !== input) return cancelled()

  return selectAcpPermissionOption({
    behavior: result?.behavior,
    options: params?.options,
  })
}
