// #7397: Claude Code's full-list system event
//
//   { type: 'system', subtype: 'background_tasks_changed',
//     tasks: [{ task_id, task_type, description }, ...] }
//
// is sent on every change to the set of background tasks. This module only
// PARSES it; deciding what to end lives in BaseSession so claude-cli and
// claude-sdk share one implementation.
//
// NOT chroxy's own `background_tasks_changed` session event (emitted by
// claude-tui-session.js, shaped by event-normalizer.js). That is a different
// payload on a different channel, and nothing here feeds it.

/** The two task types a tracker can be compared with. Anything else is ignored. */
export const SNAPSHOT_AGENT_TYPE = 'local_agent'
export const SNAPSHOT_SHELL_TYPE = 'local_bash'

/**
 * Parse a `background_tasks_changed` system message.
 *
 * Returns `null` for anything not well formed, and the caller then changes
 * nothing: `tasks` missing or not an array, or any entry that is not an object
 * with a non-empty string `task_id` and a string `task_type`. One bad entry
 * discards the WHOLE list, because a list that cannot be trusted completely
 * cannot be used to say that something is absent from it.
 *
 * Entries with a `task_type` other than the two above are well formed but
 * belong to neither tracker; they are simply not collected.
 *
 * @param {unknown} data
 * @returns {{ agentTaskIds: Set<string>, shellTaskIds: Set<string> } | null}
 */
export function parseBackgroundTasksSnapshot(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return null
  const agentTaskIds = new Set()
  const shellTaskIds = new Set()
  for (const task of data.tasks) {
    if (!task || typeof task !== 'object') return null
    if (typeof task.task_id !== 'string' || task.task_id.length === 0) return null
    if (typeof task.task_type !== 'string') return null
    if (task.task_type === SNAPSHOT_AGENT_TYPE) agentTaskIds.add(task.task_id)
    else if (task.task_type === SNAPSHOT_SHELL_TYPE) shellTaskIds.add(task.task_id)
  }
  return { agentTaskIds, shellTaskIds }
}
