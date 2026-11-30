/**
 * ACP permission bridge (#7320) — translates ACP `session/request_permission`
 * requests onto Chroxy's existing `PermissionManager` (and therefore its single
 * protected-path floor in `permission-floor.js`) and maps decisions back onto
 * ACP option selections.
 *
 * ONE RULE MATTERS MOST:
 *   Never implement a second permission floor here. Protected-path / secret-read
 *   classification belongs solely to `permission-floor.js` (reached through
 *   `PermissionManager.handlePermission` and consulted directly via
 *   `isFlooredTarget` only to prevent promoting an `allowAlways` decision onto
 *   an ACP `allow_always` option for a floored target).
 *
 * Option-selection safety:
 *   ACP permissions are option-based — the agent proposes the option list.
 *   - One-shot `allow` NEVER selects `allow_always`. If the agent offered no
 *     `allow_once` option, we fail closed (`{ outcome: { outcome: 'cancelled' } }`)
 *     rather than silently widening a single approval into a standing grant.
 *   - `allowAlways` selects `allow_always` ONLY when the tool is eligible for
 *     durable rules (`isPersistableTool`) AND the target is NOT floored
 *     (`!isFlooredTarget`); otherwise it narrows to `allow_once`.
 */

import { isFlooredTarget } from './permission-floor.js'
import { isPersistableTool } from './permission-rule-store.js'

const ACP_KIND_TO_CHROXY_TOOL = Object.freeze({
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'WebFetch',
})

/**
 * Extract normalized target paths from ACP `toolCall.locations`.
 *
 * @param {Array<{ path?: string }>|null|undefined} locations
 * @returns {string[]}
 */
function extractLocationPaths(locations) {
  if (!Array.isArray(locations)) return []
  const paths = []
  for (const loc of locations) {
    if (loc && typeof loc === 'object' && typeof loc.path === 'string' && loc.path.trim().length > 0) {
      paths.push(loc.path.trim())
    }
  }
  return paths
}

/**
 * Map an ACP `ToolCallUpdate` (`params.toolCall`) onto the `(toolName, input)`
 * pair that `PermissionManager.handlePermission` and `permission-floor.js`
 * expect.
 *
 * Every path in `toolCall.locations` is forwarded into `input.changes` (and the
 * first into `input.file_path` when no path field was already supplied on
 * `rawInput`), so `isFlooredTarget` inspects ALL target paths — never just the
 * first location.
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

  const locationPaths = extractLocationPaths(tc.locations)
  const hasAnyPath = locationPaths.length > 0
    || typeof rawInput.file_path === 'string'
    || typeof rawInput.path === 'string'
    || typeof rawInput.notebook_path === 'string'

  // Unknown kinds carrying a path fail closed to 'Edit' (full write floor);
  // unknown pathless kinds map to 'acp_tool' (also non-read, so full floor if
  // any path is later present, and NOT in ELIGIBLE_TOOLS/ACCEPT_EDITS_TOOLS).
  const toolName = (kind && ACP_KIND_TO_CHROXY_TOOL[kind])
    || (hasAnyPath ? 'Edit' : 'acp_tool')

  const input = { ...rawInput }
  if (locationPaths.length > 0) {
    if (typeof input.file_path !== 'string' && typeof input.path !== 'string') {
      input.file_path = locationPaths[0]
    }
    if (!Array.isArray(input.changes)) {
      input.changes = locationPaths.map((p) => ({ path: p }))
    }
  }
  if (typeof input.description !== 'string' && typeof tc.title === 'string' && tc.title.trim().length > 0) {
    input.description = tc.title.trim()
  }

  return { toolName, input, toolCallId, kind }
}

/**
 * Select the ACP `RequestPermissionOutcome` for a resolved `PermissionManager`
 * result.
 *
 * @param {object} opts
 * @param {'allow'|'deny'|string} opts.behavior
 * @param {boolean} opts.allowAlways
 * @param {string} opts.toolName
 * @param {object} opts.input
 * @param {string|null|undefined} opts.cwd
 * @param {Array<{ optionId?: string, kind?: string }>} opts.options
 * @returns {{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }}
 */
export function selectAcpPermissionOption({
  behavior,
  allowAlways = false,
  toolName,
  input,
  cwd,
  options,
}) {
  const list = Array.isArray(options)
    ? options.filter((o) => o && typeof o === 'object' && typeof o.optionId === 'string' && o.optionId.length > 0)
    : []

  if (behavior === 'allow') {
    const canGrantStanding = allowAlways === true
      && isPersistableTool(toolName)
      && !isFlooredTarget(toolName, input, cwd)

    if (canGrantStanding) {
      const alwaysOpt = list.find((o) => o.kind === 'allow_always')
      if (alwaysOpt) return { outcome: { outcome: 'selected', optionId: alwaysOpt.optionId } }
    }

    const onceOpt = list.find((o) => o.kind === 'allow_once')
    if (onceOpt) return { outcome: { outcome: 'selected', optionId: onceOpt.optionId } }

    // Never silently promote a one-shot allow (or ineligible/floored grant)
    // onto `allow_always`. Fail closed with `cancelled`.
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
 * @param {string|null} [opts.cwd] - Defaults to `permissionManager._cwd`
 * @returns {Promise<{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }>}
 */
export async function bridgeAcpPermissionRequest({
  params,
  permissionManager,
  permissionMode = 'approve',
  signal = null,
  cwd,
}) {
  if (!permissionManager || typeof permissionManager.handlePermission !== 'function') {
    return selectAcpPermissionOption({
      behavior: 'deny',
      allowAlways: false,
      toolName: 'acp_tool',
      input: {},
      cwd: null,
      options: params?.options,
    })
  }

  const { toolName, input, toolCallId, kind } = mapAcpToolCallToPermissionInput(params?.toolCall)
  const effectiveCwd = cwd !== undefined ? cwd : permissionManager._cwd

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

  const allowAlways = result?.behavior === 'allow' && Array.isArray(result.updatedPermissions) && result.updatedPermissions.length > 0
  return selectAcpPermissionOption({
    behavior: result?.behavior,
    allowAlways,
    toolName,
    input,
    cwd: effectiveCwd,
    options: params?.options,
  })
}
