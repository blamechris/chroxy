/** The attachment identity shared by the composer chip and inspect dialog. */
export function pastedTextLabel(id: number, label?: string, source?: 'mcp-resource'): string {
  if (!label) return `Pasted text #${id}`
  return `${source === 'mcp-resource' ? 'MCP resource' : 'Terminal excerpt'} #${id} · ${label}`
}
