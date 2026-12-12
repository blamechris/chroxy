/**
 * #7314 — the pure "which file does this tool call touch" decision, one case
 * per row of its table plus the shapes that must yield nothing.
 */
import { describe, it, expect } from 'vitest'
import { fileForToolCall, isFileEditTool, TOOL_FILE_TABLE } from './tool-file-target'

describe('fileForToolCall', () => {
  it('reads file_path for the Claude-family file tools', () => {
    for (const tool of ['Read', 'Edit', 'Write', 'MultiEdit']) {
      expect(fileForToolCall(tool, { file_path: '/w/src/a.ts' }), tool).toEqual({ path: '/w/src/a.ts' })
    }
  })

  it('reads notebook_path for NotebookEdit', () => {
    expect(fileForToolCall('NotebookEdit', { notebook_path: '/w/n.ipynb', new_source: 'x' })).toEqual({ path: '/w/n.ipynb' })
    expect(fileForToolCall('NotebookEdit', { file_path: '/w/n.ipynb' })).toBeNull()
  })

  it('carries a Read offset as the line, and only for Read', () => {
    expect(fileForToolCall('Read', { file_path: '/w/a.ts', offset: 120, limit: 40 })).toEqual({ path: '/w/a.ts', line: 120 })
    expect(fileForToolCall('Edit', { file_path: '/w/a.ts', offset: 120 })).toEqual({ path: '/w/a.ts' })
  })

  it('drops an offset that is not a 1-based integer', () => {
    for (const offset of [0, -3, 1.5, '12', NaN, null]) {
      expect(fileForToolCall('Read', { file_path: '/w/a.ts', offset }), String(offset)).toEqual({ path: '/w/a.ts' })
    }
  })

  it('reads file_path (or absolute_path) for the Gemini CLI tools', () => {
    for (const tool of ['read_file', 'write_file', 'replace']) {
      expect(fileForToolCall(tool, { file_path: '/w/g.js' }), tool).toEqual({ path: '/w/g.js' })
      expect(fileForToolCall(tool, { absolute_path: '/w/g.js' }), tool).toEqual({ path: '/w/g.js' })
    }
  })

  it('reads the first usable location of an ACP read, edit or move', () => {
    for (const tool of ['read', 'edit', 'move']) {
      const input = { title: 't', kind: tool, rawInput: {}, locations: [{ path: 'src/b.py', line: 7 }, { path: 'other.py' }] }
      expect(fileForToolCall(tool, input), tool).toEqual({ path: 'src/b.py', line: 7 })
    }
  })

  it('takes an ACP location without a line, skipping unusable entries', () => {
    const input = { locations: [null, { line: 3 }, { path: '' }, { path: '/w/c.rs' }] }
    expect(fileForToolCall('edit', input)).toEqual({ path: '/w/c.rs' })
  })

  it('has no target for an ACP call without locations, or a kind that opens nothing', () => {
    expect(fileForToolCall('read', { title: 'Read file', kind: 'read' })).toBeNull()
    expect(fileForToolCall('read', { locations: [] })).toBeNull()
    expect(fileForToolCall('execute', { locations: [{ path: '/w/a' }] })).toBeNull()
    expect(fileForToolCall('delete', { locations: [{ path: '/w/a' }] })).toBeNull()
    expect(fileForToolCall('search', { locations: [{ path: '/w/a' }] })).toBeNull()
  })

  it('reads the first change path of a Codex apply_patch', () => {
    const changes = [{ path: 'lib/x.js', kind: 'update', diff: '@@' }, { path: 'lib/y.js', kind: 'add' }]
    expect(fileForToolCall('apply_patch', { changes })).toEqual({ path: 'lib/x.js' })
    expect(fileForToolCall('apply_patch', { changes: null })).toBeNull()
    expect(fileForToolCall('apply_patch', { changes: [] })).toBeNull()
  })

  it('ignores tools that touch no file', () => {
    expect(fileForToolCall('Bash', { command: 'ls', file_path: '/w/a' })).toBeNull()
    expect(fileForToolCall('shell', { command: 'ls', cwd: '/w' })).toBeNull()
    expect(fileForToolCall('Grep', { pattern: 'x', path: '/w' })).toBeNull()
    expect(fileForToolCall('Glob', { pattern: '*.ts', path: '/w' })).toBeNull()
    expect(fileForToolCall('WebFetch', { url: 'https://example.com' })).toBeNull()
    expect(fileForToolCall('mcp__srv__read', { file_path: '/w/a' })).toBeNull()
  })

  it('ignores a tool name that is not an own table key', () => {
    expect(fileForToolCall('toString', { file_path: '/w/a' })).toBeNull()
    expect(fileForToolCall('__proto__', { file_path: '/w/a' })).toBeNull()
    expect(fileForToolCall('constructor', { file_path: '/w/a' })).toBeNull()
  })

  it('has no target for a missing, empty or malformed input', () => {
    for (const input of [null, undefined, 'x', 5, [], {}, { file_path: '' }, { file_path: '   ' }, { file_path: 7 }, { file_path: 'a\0b' }]) {
      expect(fileForToolCall('Read', input), JSON.stringify(input)).toBeNull()
    }
    expect(fileForToolCall(undefined, { file_path: '/w/a' })).toBeNull()
    expect(fileForToolCall(42, { file_path: '/w/a' })).toBeNull()
  })

  it('has a row for every name it documents', () => {
    expect(Object.keys(TOOL_FILE_TABLE).sort()).toEqual(
      ['Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'Write', 'apply_patch', 'edit', 'move', 'read', 'read_file', 'replace', 'write_file'].sort(),
    )
  })

  it('derives the edit classification from each row of the table', () => {
    for (const [tool, spec] of Object.entries(TOOL_FILE_TABLE)) {
      expect(spec.kind === 'read' || spec.kind === 'edit', `${tool} has a kind`).toBe(true)
      expect(isFileEditTool(tool), tool).toBe(spec.kind === 'edit')
    }
  })

  it('tells editing tools from reading ones', () => {
    for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'write_file', 'replace', 'edit', 'move', 'apply_patch']) {
      expect(isFileEditTool(tool), tool).toBe(true)
    }
    for (const tool of ['Read', 'read_file', 'read', 'Bash', undefined]) {
      expect(isFileEditTool(tool), String(tool)).toBe(false)
    }
  })
})
