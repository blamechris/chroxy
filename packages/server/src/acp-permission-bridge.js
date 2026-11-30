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
 *   - If the agent offers no `allow_once` option, we fail closed
 *     (`{ outcome: { outcome: 'cancelled' } }`) rather than silently widening a
 *     single approval into an agent-side standing grant.
 */

const ACP_KIND_TO_CHROXY_TOOL = Object.freeze(Object.assign(Object.create(null), {
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'WebFetch',
}))

/**
 * Extract normalized target paths from ACP `toolCall.locations` and
 * `toolCall.content` diff entries (`{ type: 'diff', path }`).
 *
 * @param {object} tc
 * @returns {string[]}
 */
function extractToolCallTargetPaths(tc) {
  const paths = []
  if (Array.isArray(tc.locations)) {
    for (const loc of tc.locations) {
      if (loc && typeof loc === 'object' && typeof loc.path === 'string' && loc.path.trim().length > 0) {
        paths.push(loc.path.trim())
      }
    }
  }
  if (Array.isArray(tc.content)) {
    for (const item of tc.content) {
      if (item && typeof item === 'object' && item.type === 'diff' && typeof item.path === 'string' && item.path.trim().length > 0) {
        paths.push(item.path.trim())
      }
    }
  }
  return paths
}

/**
 * Map an ACP `ToolCallUpdate` (`params.toolCall`) onto the `(toolName, input)`
 * pair that `PermissionManager.handlePermission` and `permission-floor.js`
 * expect.
 *
 * Every path in `toolCall.locations` and `toolCall.content` diff blocks is
 * merged into `input.changes` (even if `rawInput.changes` is already an array)
 * and the first is populated onto `input.file_path` when no path field was
 * supplied on `rawInput`, so both `isFlooredTarget` and path-scoped rules
 * (`#6803`) inspect ALL target paths — never just the first location.
 *
 * Unknown or missing ACP kinds always map to `'acp_tool'` (fail closed:
 * ineligible for `acceptEdits` / durable auto-allow rules, while still subject
 * to the full protected-path write floor when any path is attached).
 *
 * @param {object|null|undefined} toolCall
 * @returns {{ toolName: string, input: object, toolCallId: string|undefined, kind: string|null }}
 */
export function mapAcpToolCallToPermissionInput(toolCall) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {}
  const kind = typeof tc.kind === 'string' && tc.kind.length > 0 ? tc.kind : null
  const toolCallId = typeof tc.toolCallId === 'string' && tc.toolCallId.length > 0
    ? tc.toolCallId
    : undefined

  const rawInput = tc.rawInput && typeof tc.rawInput === 'object' && !Array.isArray(tc.rawInput)
    ? { ...tc.rawInput }
    : {}

  const targetPaths = extractToolCallTargetPaths(tc)
  const rawPathFields = []
  for (const key of ['file_path', 'path', 'notebook_path']) {
    if (typeof rawInput[key] === 'string' && rawInput[key].trim().length > 0) {
      rawPathFields.push(rawInput[key].trim())
    }
  }
  const allPaths = []
  for (const p of [...targetPaths, ...rawPathFields]) {
    if (!allPaths.includes(p)) allPaths.push(p)
  }

  // Own-property lookup against a null-prototype table prevents prototype keys
  // (e.g. `toString`, `constructor`) from matching, and unknown/omitted kinds
  // always fail closed to `'acp_tool'` (never `'Edit'`, which is in
  // ACCEPT_EDITS_TOOLS and ELIGIBLE_TOOLS).
  const toolName = (kind && Object.hasOwn(ACP_KIND_TO_CHROXY_TOOL, kind))
    ? ACP_KIND_TO_CHROXY_TOOL[kind]
    : 'acp_tool'

  const input = { ...rawInput }
  const hasNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0
  if (targetPaths.length > 0) {
    if (toolName === 'Grep') {
      if (!hasNonEmptyString(input.path)) {
        input.path = targetPaths[0]
      }
    } else if (!hasNonEmptyString(input.file_path) && !hasNonEmptyString(input.path)) {
      input.file_path = targetPaths[0]
    }
  }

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

  if (!hasNonEmptyString(input.description) && hasNonEmptyString(tc.title)) {
    input.description = tc.title.trim()
  }

  return { toolName, input, toolCallId, kind }
}

/**
 * Select the ACP `RequestPermissionOutcome` for a resolved `PermissionManager`
 * result.
 *
 * Always selects `allow_once` on allow (never `allow_always`) so Chroxy's
 * `PermissionManager` + `permission-floor.js` remain in the loop for every
 * future tool call and respect live rule revocations.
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

  if (behavior === 'allow') {
    const onceOpt = list.find((o) => o.kind === 'allow_once')
    if (onceOpt) return { outcome: { outcome: 'selected', optionId: onceOpt.optionId } }

    // Never widen an approval onto agent-side `allow_always`. Fail closed.
    return { outcome: { outcome: 'cancelled' } }
  }

  if (behavior === 'deny') {
    const rejectOnce = list.find((o) => o.kind === 'reject_once')
    if (rejectOnce) return { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } }
    const rejectAlways = list.find((o) => o.kind === 'reject_always')
    if (rejectAlways) return { outcome: { outcome: 'selected', optionId: rejectAlways.optionId } }
    return { outcome: { outcome: 'cancelled' } }
  }

  return { outcome: { outcome: 'cancelled' } }
}

/**
 * Bridge one ACP `session/request_permission` request through a real
 * `PermissionManager` and return an ACP `RequestPermissionResponse`.
 *
 * @param {object} opts
 * @param {object} opts.params - ACP `RequestPermissionRequest`
 * @param {import('./permission-manager.js').PermissionManager} opts.permissionManager
 * @param {string} [opts.permissionMode='approve']
 * @param {AbortSignal|null} [opts.signal=null]
 * @returns {Promise<{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }>}
 */
export async function bridgeAcpPermissionRequest({
  params,
  permissionManager,
  permissionMode = 'approve',
  signal = null,
}) {
  if (signal?.aborted) {
    return { outcome: { outcome: 'cancelled' } }
  }

  if (!permissionManager || typeof permissionManager.handlePermission !== 'function') {
    return selectAcpPermissionOption({
      behavior: 'deny',
      options: params?.options,
    })
  }

  const { toolName, input, toolCallId, kind } = mapAcpToolCallToPermissionInput(params?.toolCall)

  // Sentinel suggestion so `PermissionManager.respondToPermission(..., 'allowAlways')`
  // attaches `updatedPermissions` on the resolved decision. Never persisted as an
  // SDK rule; durable persistence is handled inside PermissionManager via ruleStore.
  const suggestions = [{ acpToolCallId: toolCallId || null, acpKind: kind }]

  let result
  try {
    result = await permissionManager.handlePermission(
      toolName,
      input,
      signal,
      permissionMode,
      suggestions,
      toolCallId,
    )
  } catch {
    return { outcome: { outcome: 'cancelled' } }
  }

  if (signal?.aborted) {
    return { outcome: { outcome: 'cancelled' } }
  }

  return selectAcpPermissionOption({
    behavior: result?.behavior,
    options: params?.options,
  })
}
