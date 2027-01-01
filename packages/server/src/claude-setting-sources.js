/**
 * Which Claude settings scopes a chroxy-launched Claude process may load.
 *
 * Every launch path (SDK, CLI, claude-tui, web tasks) uses this adapter to the
 * shared trust resolver. The status-line reader requires a direct approval.
 *
 * The user's own settings (`~/.claude`, or `CLAUDE_CONFIG_DIR`) are always used.
 * Settings that live in the session's working directory (`.mcp.json`,
 * `.claude/settings.json`, project `CLAUDE.md`, skills, agents, commands) are
 * loaded after direct approval or verified copy trust (folder-trust.js). Each
 * path checks its applicable approved digest before loading. The `local` scope
 * (`.claude/settings.local.json`) is never included, whatever the folder's state.
 *
 * With no `cwd` the answer is "not allowed".
 */

import { getFolderTrustStateForLaunch } from './folder-trust.js'
import { decideWithoutScan } from './folder-trust-resolver.js'

/**
 * Setting-source names for a project-settings decision already taken.
 * @param {boolean} allowed
 * @returns {string[]}
 */
export function claudeSettingSourcesFor(allowed) {
  return allowed ? ['user', 'project'] : ['user']
}

/**
 * The same, as the value of the CLI's `--setting-sources` flag.
 * @param {boolean} allowed
 * @returns {string}
 */
export function claudeSettingSourcesValueFor(allowed) {
  return claudeSettingSourcesFor(allowed).join(',')
}

/**
 * Decide, without any scan, a folder that cannot be trusted: no folder, one that
 * cannot be resolved, or an unrecorded folder that plainly is not a worktree.
 * @param {string} [cwd] - session working directory
 * @returns {false|null} `false` when decided untrusted, `null` when a scan must decide
 */
export function projectSettingsDecidedWithoutScan(cwd, opts) {
  return decideWithoutScan(cwd, opts)
}

/**
 * May settings files in `cwd` (project scope) be read or executed? The resolver
 * must authorize direct trust or a verified copy of an approved main folder.
 * An empty configuration alone never grants trust. Web tasks disable copies.
 *
 * This is the launch decision. Direct approvals and possible copies are checked
 * against files as they are NOW, in a worker thread, by a
 * scan started for this call: never the display cache, never a scan another caller
 * started. Any error, timeout or incomplete scan is "not allowed".
 * @param {string} [cwd] - session working directory
 * @returns {Promise<boolean>}
 */
export async function projectSettingsAllowedAsync(cwd, { allowCopy = true } = {}) {
  const decided = projectSettingsDecidedWithoutScan(cwd, { allowCopy })
  if (decided !== null) return decided
  try {
    const state = await getFolderTrustStateForLaunch(cwd)
    return state.status === 'trusted' && (allowCopy || state.via !== 'copy')
  } catch {
    return false
  }
}
