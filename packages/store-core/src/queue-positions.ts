import type { QueuedSessionMessage } from './types'

/** Number renderable waiting rows in queue order; a lone row stays plain "Queued". */
export function queuedMessagePositions(
  rows: readonly { id: string; type: string; notSent?: string }[],
  queue?: readonly QueuedSessionMessage[],
  queuedIds?: ReadonlySet<string>,
): Map<string, number> {
  const positions = new Map<string, number>()
  let n = 0
  if (queue?.length) {
    const rendered = new Map(rows.map((row) => [row.id, row]))
    for (const entry of queue) {
      const row = entry.clientMessageId ? rendered.get(entry.clientMessageId) : undefined
      if (row && !(row.type === 'user_input' && row.notSent !== undefined)) positions.set(row.id, ++n)
    }
    // The authoritative queue wins even when fewer than two rows can be numbered;
    // falling back to queuedIds here could number stale or missing entries.
  } else {
    for (const row of rows) {
      if (queuedIds?.has(row.id) && !(row.type === 'user_input' && row.notSent !== undefined)) positions.set(row.id, ++n)
    }
  }
  return n > 1 ? positions : new Map<string, number>()
}
