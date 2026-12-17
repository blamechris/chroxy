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

/**
 * Parse a `background_tasks_changed` system message.
 *
 * Returns `null` for anything that must not be acted on, and the caller then
 * changes nothing (no marks set, none cleared):
 *   - `tasks` missing or not an array, or any entry that is not an object with
 *     a non-empty string `task_id` and a string `task_type`. One bad entry
 *     discards the WHOLE list, because a list that cannot be trusted completely
 *     cannot be used to say that something is absent from it.
 *   - a message carrying a non-null `parent_tool_use_id`: it belongs to a
 *     sub-agent's scope and would name only that scope's tasks.
 *
 * `taskIds` holds EVERY `task_id` in the list whatever its `task_type`: a list
 * that names a task at all is evidence it is alive, so a tracked entry is
 * "listed" when its id is anywhere in it, even under a type this code has never
 * seen. The evidence for this event is one sample; wherever the list can be
 * read two ways, it is read the way that keeps work tracked.
 *
 * @param {unknown} data
 * @returns {{ taskIds: Set<string> } | null}
 */
export function parseBackgroundTasksSnapshot(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return null
  if (data.parent_tool_use_id !== undefined && data.parent_tool_use_id !== null) return null
  const taskIds = new Set()
  for (const task of data.tasks) {
    if (!task || typeof task !== 'object') return null
    if (typeof task.task_id !== 'string' || task.task_id.length === 0) return null
    if (typeof task.task_type !== 'string') return null
    taskIds.add(task.task_id)
  }
  return { taskIds }
}
