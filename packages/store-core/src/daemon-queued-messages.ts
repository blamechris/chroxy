import { isServerAssignedMessageId } from './server-assigned-message-id'
import type { QueuedSessionMessage } from './types'

/** Daemon wakes have no user bubble. Render a temporary system row while queued. */
export function daemonQueuedMessages(queue: readonly QueuedSessionMessage[] = []) {
  return queue.filter((entry) => (entry.origin === 'daemon' || isServerAssignedMessageId(entry.clientMessageId)) && entry.clientMessageId).map((entry) => ({
    id: entry.clientMessageId!,
    type: 'system' as const,
    content: 'Daemon wake',
    timestamp: entry.queuedAt,
  }))
}
