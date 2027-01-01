/** Declared MCP prompt arguments carried to slash-command pickers. */
export interface McpPromptArgument {
  name: string
  required: boolean
}

// Eight visible names, each with at most 40 characters plus the clipping suffix.
export const MCP_PROMPT_ARGUMENT_LIMITS = { count: 8, name: 43 } as const

/** Keep only names and required flags, matching the invocation parser's declarations. */
export function normalizeMcpPromptArguments(raw: unknown): McpPromptArgument[] {
  const byName = new Map<string, McpPromptArgument>()
  for (const arg of Array.isArray(raw) ? raw : []) {
    if (typeof arg?.name !== 'string' || !arg.name.trim()) continue
    const existing = byName.get(arg.name)
    if (existing) {
      if (arg.required === true) existing.required = true
    } else {
      byName.set(arg.name, { name: arg.name, required: arg.required === true })
    }
  }
  return [...byName.values()]
}

// Shared by refusal text and both pickers: 40 characters per name, eight names.
// Control, zero-width and bidi-override characters become `?`, as in refusal text.
function isHiding(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x00ad || code === 0x061c ||
    code === 0x180e || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) || (code >= 0x2066 && code <= 0x206f) ||
    code === 0xfeff || (code >= 0xfff9 && code <= 0xfffb)
}

export function clipMcpPromptName(s: string, max = 40): string {
  // Backing up for a surrogate pair leaves max - 1 units plus three dots.
  // A literal name of the same shape is indistinguishable. Preserve both.
  const shortLabel = s.length === max + 2 && s.endsWith('...')
  const clipped = s.length > max && !shortLabel
  let head = clipped ? s.slice(0, max) : s
  // Keep the wire size cap without splitting an astral character at the boundary.
  const last = head.charCodeAt(head.length - 1)
  if (clipped && last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  let out = ''
  for (let i = 0; i < head.length; i += 1) out += isHiding(head.charCodeAt(i)) ? '?' : head[i]
  return clipped ? `${out}...` : out
}

export function listMcpPromptArgumentNames(names: string[], sep: string, render = (n: string, _i: number) => n): string {
  const shown = names.slice(0, 8).map((n, i) => render(clipMcpPromptName(n), i)).join(sep)
  return names.length > 8 ? `${shown}${sep}and ${names.length - 8} more` : shown
}

/** Picker-only copy. Never use this clipped metadata to invoke a prompt. */
export function mcpPromptArgumentMetadata(raw: unknown, argumentCount?: number): {
  arguments: McpPromptArgument[]
  argumentCount: number
} {
  // A supplied total identifies an already-normalized wire copy. Preserve its
  // entries: different full names may have identical clipped display names.
  const hasTotal = Number.isSafeInteger(argumentCount) && argumentCount! >= 0
  const args = hasTotal
    ? (Array.isArray(raw) ? raw : []).filter((a) => typeof a?.name === 'string' && a.name.trim())
    : normalizeMcpPromptArguments(raw)
  return {
    arguments: args.slice(0, MCP_PROMPT_ARGUMENT_LIMITS.count).map((a) => ({
      name: clipMcpPromptName(a.name), required: a.required === true,
    })),
    argumentCount: Math.max(args.length, hasTotal ? argumentCount! : 0),
  }
}

/** An empty string for old daemons / prompts without declared arguments. */
export function formatMcpPromptArguments(raw: unknown, argumentCount?: number): string {
  const metadata = mcpPromptArgumentMetadata(raw, argumentCount)
  const args = metadata.arguments
  if (!args.length) return ''
  const shown = args.map((a) => `${a.name}${a.required ? ' (required)' : ''}`).join(', ')
  const remaining = metadata.argumentCount - args.length
  return `Arguments: ${shown}${remaining > 0 ? `, and ${remaining} more` : ''}`
}
