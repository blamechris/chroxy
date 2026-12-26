/** Minimal frame shape required before inspecting or dispatching server messages. */
export function isWireMessage(value: unknown): value is Record<string, unknown> & { type: string } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).type === 'string'
}
