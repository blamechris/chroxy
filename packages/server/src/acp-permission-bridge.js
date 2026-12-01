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
import {
  isFlooredTarget,
  collectChangeTargets,
  FLOOR_MAX_CALL_TARGETS,
  FLOOR_MAX_TARGET_BYTES,
  FLOOR_MAX_TARGET_COMPONENTS,
  FLOOR_MAX_CALL_COMPONENTS,
  FLOOR_MAX_CALL_BYTES,
  FLOOR_MAX_CALL_WALK,
  FLOOR_MAX_NAME_LENGTH,
} from './permission-floor.js'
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

// The `rawInput` keys the mapper RECOGNISES. Anything else carrying a string, an
// array or an object is UNJUDGEABLE (it may name a file, or select files, in a
// spelling this module does not know), and a path kind then always prompts.
//
//  - single-path keys (one file or directory):
const PATH_STRING_FIELDS = [
  'file_path', 'path', 'notebook_path', 'absolute_path', 'filePath', 'dir_path',
  'file', 'filename', 'uri', 'source', 'destination', 'src', 'dst', 'target',
  'old_path', 'new_path', 'from_path', 'to_path',
]
//  - path-list keys (an array of paths, e.g. a read-many call):
const PATH_ARRAY_FIELDS = ['paths', 'files', 'file_paths', 'filePaths', 'sources', 'destinations']
//  - selector keys (which files a search or a directory read covers; a string or an
//    array of strings; a `pattern` is judged conservatively as a glob):
const SELECTOR_FIELDS = ['glob', 'globs', 'include', 'includes', 'pattern', 'patterns', 'file_pattern', 'include_pattern']
//  - known non-path keys: `changes` is read separately; the rest carry text that
//    names no file (and an exclusion only narrows a search):
const NON_PATH_FIELDS = [
  'changes', 'command', 'description', 'query', 'url', 'content', 'text',
  'old_string', 'new_string', 'exclude', 'excludes', 'exclude_pattern', 'ignore',
]
// The non-path keys must HOLD what their name says, or the call is unjudgeable for a path
// kind (an object under `command` or `content` may carry a path): text keys hold a string
// (`command` may also be an argv list of strings, which the prompt description reads);
// the exclusion keys hold a string or a list of strings. A `url` that is a file: URL is a
// target exactly like `uri`; any other scheme is plain text for a non-path use.
const TEXT_FIELDS = ['command', 'description', 'query', 'url', 'content', 'text', 'old_string', 'new_string']
const LIST_OK_TEXT_FIELDS = new Set(['command'])
const EXCLUDE_FIELDS = ['exclude', 'excludes', 'exclude_pattern', 'ignore']
const RECOGNISED_RAW_FIELDS = new Set([...PATH_STRING_FIELDS, ...PATH_ARRAY_FIELDS, ...SELECTOR_FIELDS, ...NON_PATH_FIELDS])
const MAX_RAW_ENTRIES = 256

// The `rawInput` keys worth remembering between a `tool_call` and its later
// `session/request_permission` (bounded: nothing else is kept).
const REMEMBERED_RAW_FIELDS = ['file_path', 'path', 'notebook_path', 'absolute_path', 'filePath', 'dir_path', 'command', 'url', 'query', 'description']

const MAX_REMEMBERED_TOOL_CALLS = 256
// Bounds on what one remembered id may hold (record time, so nothing grows without limit).
const MAX_KINDS_PER_ID = 8
const MAX_REMEMBERED_STRING = 8192
const MAX_REMEMBERED_ARRAY = 64
const MAX_TITLE_REMEMBERED = 200
const MAX_TITLE_IN_DESCRIPTION = 80
const MAX_COMMAND_IN_DESCRIPTION = 160
// Selector probes (each runs the floor's search check, roots x selectors) per call: over this, prompt.
const MAX_SELECTOR_PROBES = 16
// Identifiers the agent controls are length-limited before anything is stored or shown.
const MAX_TOOL_CALL_ID_LENGTH = 256
const MAX_KIND_LENGTH = 64
const MAX_SELECTOR_LENGTH = 512
// The most one remembered id may hold on to in total (paths, selectors, strings, kinds).
const MAX_ENTRY_BYTES = 65536
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/

function isStringList(v) {
  return Array.isArray(v) && v.length <= MAX_REMEMBERED_ARRAY && v.every((e) => typeof e === 'string')
}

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

// The most elements all of a call's target-bearing arrays may DECLARE in total
// (each one also may not exceed FLOOR_MAX_CALL_TARGETS on its own). Lengths are
// compared before anything is enumerated or copied.
const MAX_DECLARED_ELEMENTS = FLOOR_MAX_CALL_TARGETS * 4
const MAX_SELECTORS = 16

/**
 * What one call (or one remembered id) has collected so far. `oversize` means a
 * limit of the floor's was passed (the request is refused); `malformed`,
 * `unjudgeable`, `destructive` and `selectorsBad` each force a prompt.
 */
function newFacts() {
  return {
    paths: new Set(),
    selectors: [],
    malformed: false,
    oversize: false,
    selectorsBad: false,
    unjudgeable: false,
    destructive: false,
    budget: MAX_DECLARED_ELEMENTS,
    bytes: 0,
    components: 0,
  }
}

function spend(facts, n) {
  facts.budget -= n
  if (n > FLOOR_MAX_CALL_TARGETS || facts.budget < 0) facts.oversize = true
  return !facts.oversize
}

/**
 * Apply the floor's own per-target and per-call caps to one path BEFORE it is
 * kept, so no later step (a filesystem walk, the floor itself) ever sees a path
 * the floor would refuse to judge.
 */
function addPath(facts, value, { blankIsMalformed = false } = {}) {
  if (typeof value !== 'string') { facts.malformed = true; return }
  if (value.length > FLOOR_MAX_TARGET_BYTES) { facts.oversize = true; return }
  const normalized = normalizePathString(value)
  if (normalized === null) { facts.malformed = true; return }
  if (normalized === '') { if (blankIsMalformed) facts.malformed = true; return }
  if (facts.paths.has(normalized)) return
  const bytes = Buffer.byteLength(normalized, 'utf8')
  let components = 0
  let longest = 0
  for (const segment of normalized.split(/[\\/]+/)) {
    if (segment.length === 0) continue
    components++
    if (segment.length > longest) longest = segment.length
  }
  facts.bytes += bytes
  facts.components += components
  if (
    bytes > FLOOR_MAX_TARGET_BYTES || components > FLOOR_MAX_TARGET_COMPONENTS || longest > FLOOR_MAX_NAME_LENGTH
    || facts.bytes > FLOOR_MAX_CALL_BYTES || facts.components > FLOOR_MAX_CALL_COMPONENTS
    || facts.paths.size >= FLOOR_MAX_CALL_TARGETS
  ) { facts.oversize = true; return }
  facts.paths.add(normalized)
}

function addSelector(facts, value) {
  if (typeof value !== 'string' || value.length > MAX_SELECTOR_LENGTH) { facts.selectorsBad = true; return }
  if (value.length === 0 || facts.selectors.includes(value)) return
  if (facts.selectors.length >= MAX_SELECTORS) { facts.selectorsBad = true; return }
  facts.selectors.push(value)
}

/** Every selector spelling a call supplies (each element of a list on its own); each is judged. */
function collectSelectors(facts, raw) {
  for (const key of SELECTOR_FIELDS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.length > MAX_REMEMBERED_ARRAY) { facts.selectorsBad = true; continue }
      for (const element of value) addSelector(facts, element)
    } else {
      addSelector(facts, value)
    }
  }
}

/** A change entry that deletes, or renames to a destination, is never auto-approved. */
function noteDestructiveChange(facts, change) {
  if (!isPlainObject(change)) return
  const kind = change.kind
  if (kind === 'delete') facts.destructive = true
  else if (isPlainObject(kind) && (kind.type === 'delete' || (kind.move_path !== undefined && kind.move_path !== null))) facts.destructive = true
}

// The shapes this module RECOGNISES one level down. A key outside a list that carries a
// string or an object (for the change list and its kind objects: any key at all) is
// UNJUDGEABLE: it may name a file in a spelling this module does not know.
//
//  - locations[] item:  path (string), line, _meta
const LOCATION_ITEM_FIELDS = new Set(['path', 'line', '_meta'])
//  - content[] item, by `type` (exact, case-sensitive; anything else is malformed):
//      diff      { type, path, oldText, newText, _meta }   path is a target
//      terminal  { type, terminalId, _meta }
//      content   { type, content, _meta }                   content is one block:
//        text           { type, text, annotations, _meta }
//        image, audio   { type, data, mimeType, uri, annotations, _meta }   uri (if any) is a target
//        resource_link  { type, uri, name, title, description, mimeType, size, annotations, _meta }  uri is a target
//        resource       { type, resource: { uri, text, blob, mimeType, _meta }, annotations, _meta }  resource.uri is a target
const DIFF_ITEM_FIELDS = new Set(['type', 'path', 'oldText', 'newText', '_meta'])
const TERMINAL_ITEM_FIELDS = new Set(['type', 'terminalId', '_meta'])
const CONTENT_ITEM_FIELDS = new Set(['type', 'content', '_meta'])
const TEXT_BLOCK_FIELDS = new Set(['type', 'text', 'annotations', '_meta'])
const MEDIA_BLOCK_FIELDS = new Set(['type', 'data', 'mimeType', 'uri', 'annotations', '_meta'])
const RESOURCE_LINK_FIELDS = new Set(['type', 'uri', 'name', 'title', 'description', 'mimeType', 'size', 'annotations', '_meta'])
const RESOURCE_BLOCK_FIELDS = new Set(['type', 'resource', 'annotations', '_meta'])
const RESOURCE_FIELDS = new Set(['uri', 'text', 'blob', 'mimeType', '_meta'])
//  - rawInput.changes[] entry: path, kind.   A kind object: type, move_path.
const CHANGE_ENTRY_FIELDS = new Set(['path', 'kind'])
const CHANGE_KIND_FIELDS = new Set(['type', 'move_path'])
const MAX_SHAPE_ENTRIES = 32

/**
 * Does `obj` carry a key outside `allowed`? (Counted with an early stop.) With `anyValue`
 * every foreign key counts; otherwise only one holding a string or an object.
 */
function hasForeignKeys(obj, allowed, anyValue = false) {
  let n = 0
  for (const key in obj) {
    if (++n > MAX_SHAPE_ENTRIES) return true
    if (allowed.has(key)) continue
    if (anyValue) return true
    const value = obj[key]
    if (typeof value === 'string' || (value !== null && typeof value === 'object')) return true
  }
  return false
}

function collectContentBlock(facts, block) {
  if (!isPlainObject(block)) { facts.malformed = true; return }
  switch (block.type) {
    case 'text':
      if (hasForeignKeys(block, TEXT_BLOCK_FIELDS)) facts.malformed = true
      return
    case 'image':
    case 'audio':
      if (block.uri !== undefined && block.uri !== null) addPath(facts, block.uri)
      if (hasForeignKeys(block, MEDIA_BLOCK_FIELDS)) facts.malformed = true
      return
    case 'resource_link':
      addPath(facts, block.uri, { blankIsMalformed: true })
      if (hasForeignKeys(block, RESOURCE_LINK_FIELDS)) facts.malformed = true
      return
    case 'resource':
      if (isPlainObject(block.resource)) {
        addPath(facts, block.resource.uri, { blankIsMalformed: true })
        if (hasForeignKeys(block.resource, RESOURCE_FIELDS)) facts.malformed = true
      } else {
        facts.malformed = true
      }
      if (hasForeignKeys(block, RESOURCE_BLOCK_FIELDS)) facts.malformed = true
      return
    default:
      facts.malformed = true
  }
}

function collectContentItem(facts, item) {
  if (!isPlainObject(item)) { facts.malformed = true; return }
  switch (item.type) {
    case 'diff':
      addPath(facts, item.path, { blankIsMalformed: true })
      if (hasForeignKeys(item, DIFF_ITEM_FIELDS)) facts.malformed = true
      return
    case 'terminal':
      if (hasForeignKeys(item, TERMINAL_ITEM_FIELDS)) facts.malformed = true
      return
    case 'content':
      if (hasForeignKeys(item, CONTENT_ITEM_FIELDS)) facts.malformed = true
      collectContentBlock(facts, item.content)
      return
    default:
      facts.malformed = true
  }
}

/**
 * Collect the target paths named by ONE ACP tool-call-shaped object
 * (`locations`, `content` items, the recognised `rawInput` path keys, path lists and
 * `changes`, plus every selector) into `facts`. Anything that is not a well-formed
 * path, or a shape this module does not recognise, marks the call `malformed`; an
 * unrecognised `rawInput` key (or a `rawInput` that is not an object) marks it
 * `unjudgeable`; the caller then requires a prompt.
 */
function collectPaths(facts, tc) {
  const hasRaw = tc.rawInput !== undefined && tc.rawInput !== null
  const raw = isPlainObject(tc.rawInput) ? tc.rawInput : null
  // A rawInput that is not an object (a string, a list, a number...) cannot be read.
  if (hasRaw && raw === null) facts.unjudgeable = true
  if (raw) {
    // Stop counting at the limit: nothing is copied or listed past it.
    let entries = 0
    for (const _key in raw) {
      if (++entries > MAX_RAW_ENTRIES) { facts.oversize = true; return }
    }
  }
  // Declared lengths first: nothing is enumerated or copied once any target-bearing
  // array (locations, content, rawInput.changes, a path list) is over the limit.
  const arrays = [tc.locations, tc.content]
  if (raw) arrays.push(raw.changes, ...PATH_ARRAY_FIELDS.map((k) => raw[k]))
  for (const arr of arrays) {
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
          if (hasForeignKeys(loc, LOCATION_ITEM_FIELDS)) facts.malformed = true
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
        collectContentItem(facts, item)
        if (facts.oversize) return
      }
    }
  }
  if (!raw) return
  for (const key of Object.keys(raw)) {
    if (RECOGNISED_RAW_FIELDS.has(key)) continue
    const value = raw[key]
    if (typeof value === 'string' || (value !== null && typeof value === 'object')) facts.unjudgeable = true
  }
  for (const key of PATH_STRING_FIELDS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    addPath(facts, value)
  }
  for (const key of TEXT_FIELDS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (typeof value === 'string') {
      if (key === 'url' && /^\s*file:/i.test(value)) addPath(facts, value)
    } else if (!(LIST_OK_TEXT_FIELDS.has(key) && isStringList(value))) {
      facts.unjudgeable = true
    }
  }
  for (const key of EXCLUDE_FIELDS) {
    const value = raw[key]
    if (value === undefined || value === null || typeof value === 'string') continue
    if (!isStringList(value)) facts.unjudgeable = true
  }
  for (const key of PATH_ARRAY_FIELDS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (!Array.isArray(value)) { facts.malformed = true; continue }
    for (const element of value) addPath(facts, element)
    if (facts.oversize) return
  }
  // rawInput.changes: the patch-shaped list (path, and a rename's destination),
  // read by the same extraction the floor and scoped rules use.
  if (raw.changes !== undefined && raw.changes !== null) {
    if (!Array.isArray(raw.changes)) facts.malformed = true
    else {
      const { complete, paths } = collectChangeTargets(raw.changes)
      if (!complete) facts.malformed = true
      for (const change of raw.changes) {
        noteDestructiveChange(facts, change)
        if (!isPlainObject(change)) continue
        // A key other than path/kind (or other than type/move_path inside a kind object)
        // may name a file this extraction does not read.
        if (hasForeignKeys(change, CHANGE_ENTRY_FIELDS, true)) facts.unjudgeable = true
        if (isPlainObject(change.kind) && hasForeignKeys(change.kind, CHANGE_KIND_FIELDS, true)) facts.unjudgeable = true
      }
      for (const changePath of paths) addPath(facts, changePath)
    }
  }
  collectSelectors(facts, raw)
}

/**
 * A remembered `rawInput` value, or `keep: false` when it is over its bound or of a
 * shape that is not kept (the entry then prompts). An over-long string is REJECTED, never
 * sliced: a V8 slice keeps its whole parent string alive.
 */
function boundedRemembered(value) {
  if (typeof value === 'number' || typeof value === 'boolean') return { keep: true, value }
  if (typeof value === 'string') {
    return value.length > MAX_REMEMBERED_STRING ? { keep: false } : { keep: true, value }
  }
  if (Array.isArray(value) && value.length <= MAX_REMEMBERED_ARRAY && value.every((v) => typeof v === 'string' && v.length <= MAX_REMEMBERED_STRING)) {
    return { keep: true, value: [...value] }
  }
  return { keep: false }
}

/** Characters one remembered entry is holding on to (paths, selectors, strings, kinds). */
function storedSize(entry) {
  let size = entry.bytes
  for (const sel of entry.selectors) size += sel.length
  for (const kind of entry.kinds) size += kind.length
  if (entry.title) size += entry.title.length
  for (const value of Object.values(entry.rawInput)) {
    if (typeof value === 'string') size += value.length
    else if (Array.isArray(value)) for (const v of value) size += v.length
  }
  return size
}

/**
 * THREAT MODEL. The bridge judges what each `session/request_permission` itself declares.
 * This memory only fills the gaps an honest agent leaves (an ID-only or partial request) and
 * makes a re-label (a kind change, a later selector) sticky for as long as the id is remembered.
 * It is not an authority: past MAX_REMEMBERED_TOOL_CALLS ids the oldest entry is evicted, and a
 * request for an evicted id is judged on its own declared fields alone (an ID-only request with
 * nothing to hydrate from has no kind and no target, so it still prompts).
 *
 * Bounded memory of the metadata an agent sent in `tool_call` /
 * `tool_call_update` session updates, keyed by toolCallId. An ACP
 * `ToolCallUpdate` inside `session/request_permission` may omit everything but
 * the id, so the permission request is hydrated from what was sent earlier
 * (union of paths, selectors and kinds, latest title, remembered rawInput) —
 * otherwise a request naming only an id would be judged on an empty input.
 *
 * Everything is bounded at record time: the id (MAX_TOOL_CALL_ID_LENGTH) and each kind
 * (MAX_KIND_LENGTH) are length-limited, strings over their bound are rejected rather
 * than sliced, kinds per id are capped, and one entry may hold at most MAX_ENTRY_BYTES
 * in total (past which it goes oversize, is emptied and stops accumulating). Updates
 * mutate the entry in place.
 */
export class AcpToolCallMemory {
  constructor(max = MAX_REMEMBERED_TOOL_CALLS) {
    this._max = max
    this._calls = new Map()
  }

  /** @param {object} update a `tool_call` / `tool_call_update` session update */
  record(update) {
    if (!isPlainObject(update) || !nonEmptyString(update.toolCallId) || update.toolCallId.length > MAX_TOOL_CALL_ID_LENGTH) return
    const id = update.toolCallId
    let entry = this._calls.get(id)
    if (!entry) {
      entry = { ...newFacts(), kind: null, title: null, kinds: new Set(), kindsOverflow: false, rawInput: {} }
    } else {
      this._calls.delete(id) // re-inserted below: most recently used last
    }
    this._calls.set(id, entry)
    if (this._calls.size > this._max) this._calls.delete(this._calls.keys().next().value)
    if (entry.oversize) return
    entry.budget = MAX_DECLARED_ELEMENTS
    collectPaths(entry, update)
    if (entry.oversize) return
    if (typeof update.kind === 'string' && update.kind.length > MAX_KIND_LENGTH) {
      entry.malformed = true // an over-long kind is an unknown kind: not stored
    } else if (nonEmptyString(update.kind)) {
      entry.kind = update.kind
      // Every kind the call has ever carried, not just the latest: a re-label must not
      // drop the checks the earlier kind required. Past the cap the call is simply
      // "kind changed" forever (always prompts) and nothing more is stored.
      if (!entry.kinds.has(update.kind)) {
        if (entry.kinds.size >= MAX_KINDS_PER_ID) entry.kindsOverflow = true
        else entry.kinds.add(update.kind)
      }
    }
    if (nonEmptyString(update.title)) {
      // Display text only: an over-long title is dropped (stored nowhere), and causes no prompt.
      if (update.title.length <= MAX_TITLE_REMEMBERED) entry.title = update.title.trim()
    }
    if (isPlainObject(update.rawInput)) {
      for (const key of REMEMBERED_RAW_FIELDS) {
        if (!Object.hasOwn(update.rawInput, key)) continue
        const kept = boundedRemembered(update.rawInput[key])
        if (kept.keep) entry.rawInput[key] = kept.value
        else entry.malformed = true
      }
    }
    if (storedSize(entry) > MAX_ENTRY_BYTES) {
      entry.oversize = true
      entry.paths.clear()
      entry.selectors.length = 0
      entry.rawInput = {}
      entry.title = null
    }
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
 * @param {{ known?: object, cwd?: string, resolveTarget?: Function, floorProbe?: Function, realpathFns?: Function[] }} [opts]
 *   the last three are test seams (the component walk, the floor's search check, and the
 *   canonicalisers tried on the cwd: `realpathSync`, which keeps a Windows 8.3 short name, and
 *   `realpathSync.native`, which expands it)
 * @returns {{ toolName: string, input: object, toolCallId: string|undefined, kind: string|null, requirePrompt: boolean, oversize: boolean }}
 */
export function mapAcpToolCallToPermissionInput(toolCall, { known, cwd, resolveTarget = resolveTargetComponentwiseSync, floorProbe = isFlooredTarget, realpathFns = [realpathSync, realpathSync.native] } = {}) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {}
  const toolCallId = typeof tc.toolCallId === 'string' && tc.toolCallId.length > 0
    ? tc.toolCallId
    : undefined
  // An over-long id cannot be remembered or judged: refuse. An over-long kind is an
  // unknown kind (it prompts) and is never shown; an over-long title is not shown.
  if (typeof tc.toolCallId === 'string' && tc.toolCallId.length > MAX_TOOL_CALL_ID_LENGTH) {
    return { toolName: 'acp_tool', input: {}, toolCallId: undefined, kind: null, requirePrompt: true, oversize: true }
  }
  const kindTooLong = typeof tc.kind === 'string' && tc.kind.length > MAX_KIND_LENGTH
  const ownKind = nonEmptyString(tc.kind) && !kindTooLong ? tc.kind : null
  const kind = ownKind ?? (known?.kind ?? null)
  const title = (nonEmptyString(tc.title) && tc.title.length <= MAX_TITLE_REMEMBERED) ? tc.title : (known?.title ?? null)
  const ownRaw = isPlainObject(tc.rawInput) ? tc.rawInput : {}

  // Request first, hydrated paths after: the order the agent most recently named them.
  const ordered = newFacts()
  collectPaths(ordered, tc)
  if (known) {
    for (const p of known.paths) ordered.paths.add(p)
    for (const sel of known.selectors) if (!ordered.selectors.includes(sel)) ordered.selectors.push(sel)
    ordered.malformed = ordered.malformed || known.malformed
    ordered.oversize = ordered.oversize || known.oversize
    ordered.selectorsBad = ordered.selectorsBad || known.selectorsBad
    ordered.unjudgeable = ordered.unjudgeable || known.unjudgeable
    ordered.destructive = ordered.destructive || known.destructive
    ordered.bytes += known.bytes
    ordered.components += known.components
  }
  if (
    ordered.paths.size > FLOOR_MAX_CALL_TARGETS || ordered.selectors.length > MAX_SELECTORS
    || ordered.bytes > FLOOR_MAX_CALL_BYTES || ordered.components > FLOOR_MAX_CALL_COMPONENTS
  ) ordered.oversize = true
  // Over a limit: nothing below enumerates, copies or resolves anything further.
  if (ordered.oversize) {
    return { toolName: 'acp_tool', input: {}, toolCallId, kind, requirePrompt: true, oversize: true }
  }
  const rawInput = { ...(known?.rawInput || {}), ...ownRaw }
  const allPaths = [...ordered.paths]
  // Every kind this call has carried (latest wins for the tool name; the checks below
  // are the UNION of what each kind requires).
  const kinds = new Set(known?.kinds || [])
  if (ownKind !== null) kinds.add(ownKind)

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
  // Every selector spelling, remembered or current, is what the Grep check sees.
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
  // agent-supplied title (which can say anything) follows, clipped. The command is
  // clipped too, so a huge one is never copied into the description.
  let what = ''
  if (toolName === 'Bash') {
    if (typeof input.command === 'string') what = input.command.slice(0, MAX_COMMAND_IN_DESCRIPTION)
    else if (Array.isArray(input.command) && input.command.length <= MAX_REMEMBERED_ARRAY && input.command.every((c) => typeof c === 'string')) {
      what = input.command.map((c) => c.slice(0, MAX_COMMAND_IN_DESCRIPTION)).join(' ').slice(0, MAX_COMMAND_IN_DESCRIPTION)
    }
  } else if (allPaths.length > 0) {
    what = `${kind || 'tool'} ${allPaths[0]}${allPaths.length > 1 ? ` (+${allPaths.length - 1} more)` : ''}`
  }
  const clippedTitle = title ? title.trim().slice(0, MAX_TITLE_IN_DESCRIPTION) : ''
  const description = what && clippedTitle ? `${what} — ${clippedTitle}` : (what || clippedTitle)
  if (description) input.description = description
  else delete input.description

  let requirePrompt = ordered.malformed || ordered.selectorsBad || known?.kindsOverflow === true || kindTooLong
  // A call that changed kind between updates is not judged by whichever label came
  // last (a re-label must not shed checks): it always prompts.
  if (kinds.size > 1) requirePrompt = true
  const kindList = kinds.size > 0 ? [...kinds] : [null]
  const base = (typeof cwd === 'string' && cwd.length > 0) ? cwd : process.cwd()
  // ONE walk budget for the whole call, and the cwd is resolved once.
  const walk = { left: FLOOR_MAX_CALL_WALK }
  // The cwd in EVERY canonical spelling the filesystem has for it: `realpathSync` keeps a
  // Windows 8.3 short name (`C:\WINDOWS\SERVIC~1\...`) and `realpathSync.native` expands it,
  // and a target (an absolute path, a resource uri) may be written in either. A target is inside
  // when it is under ANY of them; `isPathWithin` compares case-insensitively on win32. Only a
  // target under none of them is outside, so a benign in-cwd target never prompts for a spelling.
  const resolvedBase = resolve(base)
  const realBases = []
  for (const canonicalize of realpathFns) {
    try {
      const real = canonicalize(resolvedBase)
      if (!realBases.includes(real)) realBases.push(real)
    } catch { /* that spelling is unavailable */ }
  }
  const spellings = [resolvedBase, ...realBases]
  const underAnySpelling = (p) => spellings.some((b) => isPathWithin(p, b))
  const outsideCwd = (target) => {
    if (realBases.length === 0) return true
    try {
      if (!underAnySpelling(resolve(resolvedBase, target))) return true
      return !underAnySpelling(resolveTarget(realBases[0], target, walk))
    } catch {
      return true
    }
  }
  for (const k of kindList) {
    if (PATH_KINDS.has(k)) {
      if (allPaths.length === 0) requirePrompt = true
      // Deleting or moving is never something a mode or a rule may approve silently:
      // not by kind, and not as an entry inside an edit's change list.
      if (k === 'delete' || k === 'move' || ordered.destructive) requirePrompt = true
      // An unrecognised rawInput key may name or select files this module cannot read.
      if (ordered.unjudgeable) requirePrompt = true
      if (!requirePrompt) {
        for (const p of allPaths) {
          if (outsideCwd(p)) { requirePrompt = true; break }
        }
      }
      // The floor's search checks read only `input.path`: ask it about every root, with
      // every selector the call supplies. A read of a directory with a selector is a search.
      if (!requirePrompt && (k === 'search' || ordered.selectors.length > 0)) {
        const probes = ordered.selectors.length > 0 ? ordered.selectors : [undefined]
        if (allPaths.length * probes.length > MAX_SELECTOR_PROBES) requirePrompt = true
        else {
          outer: for (const root of allPaths) {
            for (const sel of probes) {
              if (floorProbe('Grep', { path: root, ...(sel !== undefined ? { glob: sel } : {}) }, base)) { requirePrompt = true; break outer }
            }
          }
        }
      }
    } else if (!NON_PATH_KINDS.has(k)) {
      requirePrompt = true
    } else if (!requirePrompt) {
      // A command, fetch or thought that names a path outside the session cwd is not
      // something a mode may approve silently either.
      for (const p of allPaths) {
        if (outsideCwd(p)) { requirePrompt = true; break }
      }
    }
  }

  return { toolName, input, toolCallId, kind, requirePrompt, oversize: false }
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
