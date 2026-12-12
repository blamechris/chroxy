/**
 * The file a tool call touches (#7314, follow mode).
 *
 * ONE pure decision, shared by everything that wants to know "which file is the
 * agent working on": a tool name and its input go in, a `{ path, line? }` target
 * (or `null`) comes out. A tool with no file path (a shell command, a search, a
 * web fetch) yields `null` and is ignored.
 *
 * The table below is the whole contract. Each provider family reports a file
 * differently:
 *
 *   - Claude SDK / CLI / TUI and BYOK built-ins: `Read`, `Edit`, `Write`,
 *     `MultiEdit` carry `file_path`; `NotebookEdit` carries `notebook_path`.
 *     `Read` may carry a 1-based `offset`, the first line it shows.
 *   - Gemini CLI: `read_file`, `write_file`, `replace` carry `file_path`
 *     (older builds `absolute_path`). No line.
 *   - ACP agents (including Gemini over ACP): the tool name is the call's
 *     `kind` (`read`, `edit`, `move`), and the input is
 *     `{ title, kind, rawInput, locations }` where `locations` is
 *     `[{ path, line? }]` (ACP `ToolCall.locations`).
 *   - Codex app-server: `apply_patch` carries `changes`, a list of
 *     `{ path, kind, diff }`; the first change's path is the target. Codex has
 *     no read tool (it reads through its shell), so a read is never reported.
 */

/** A file a tool call touches, with the 1-based line to reveal when known. */
export interface ToolFileTarget {
  path: string
  line?: number
}

/** Whether the call reads the file it names or writes it. */
type ToolKind = 'read' | 'edit'

type TargetSpec = { kind: ToolKind } & (
  | { from: 'field'; fields: readonly string[]; lineField?: string }
  | { from: 'locations' }
  | { from: 'changes' }
)

/** Tool name -> where its file path lives. Exact, case-sensitive names. */
export const TOOL_FILE_TABLE: Readonly<Record<string, TargetSpec>> = Object.freeze({
  // Claude family + BYOK built-ins
  Read: { kind: 'read', from: 'field', fields: ['file_path'], lineField: 'offset' },
  Edit: { kind: 'edit', from: 'field', fields: ['file_path'] },
  Write: { kind: 'edit', from: 'field', fields: ['file_path'] },
  MultiEdit: { kind: 'edit', from: 'field', fields: ['file_path'] },
  NotebookEdit: { kind: 'edit', from: 'field', fields: ['notebook_path'] },
  // Gemini CLI
  read_file: { kind: 'read', from: 'field', fields: ['file_path', 'absolute_path'] },
  write_file: { kind: 'edit', from: 'field', fields: ['file_path', 'absolute_path'] },
  replace: { kind: 'edit', from: 'field', fields: ['file_path', 'absolute_path'] },
  // ACP (tool name = ToolKind). `delete` is left out: there is nothing to open.
  read: { kind: 'read', from: 'locations' },
  edit: { kind: 'edit', from: 'locations' },
  move: { kind: 'edit', from: 'locations' },
  // Codex app-server
  apply_patch: { kind: 'edit', from: 'changes' },
})

/** A path worth asking the server about: a non-empty string without NUL. */
function cleanPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  return trimmed
}

/** A 1-based line number, or undefined for anything else. */
function cleanLine(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function target(path: string, line: number | undefined): ToolFileTarget {
  return line === undefined ? { path } : { path, line }
}

/**
 * The file `tool` touches given its `input`, or `null` when it touches none
 * (unknown tool, no path in the input, or an input of the wrong shape).
 */
export function fileForToolCall(tool: unknown, input: unknown): ToolFileTarget | null {
  if (typeof tool !== 'string' || !Object.prototype.hasOwnProperty.call(TOOL_FILE_TABLE, tool)) return null
  if (!isRecord(input)) return null
  const spec = TOOL_FILE_TABLE[tool]!
  if (spec.from === 'field') {
    for (const field of spec.fields) {
      const path = cleanPath(input[field])
      if (path) return target(path, spec.lineField ? cleanLine(input[spec.lineField]) : undefined)
    }
    return null
  }
  if (spec.from === 'locations') {
    const locations = input.locations
    if (!Array.isArray(locations)) return null
    for (const loc of locations) {
      if (!isRecord(loc)) continue
      const path = cleanPath(loc.path)
      if (path) return target(path, cleanLine(loc.line))
    }
    return null
  }
  const changes = input.changes
  if (!Array.isArray(changes)) return null
  for (const change of changes) {
    if (!isRecord(change)) continue
    const path = cleanPath(change.path)
    if (path) return { path }
  }
  return null
}

/** True when `tool` writes the file it names (as opposed to reading it): its row's kind. */
export function isFileEditTool(tool: unknown): boolean {
  if (typeof tool !== 'string' || !Object.prototype.hasOwnProperty.call(TOOL_FILE_TABLE, tool)) return false
  return TOOL_FILE_TABLE[tool]!.kind === 'edit'
}
