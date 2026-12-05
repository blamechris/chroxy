/**
 * #9527: the badge a client shows on a past conversation that another process
 * still has open. Resuming it is refused by the server until it is closed
 * there, so the badge tells the user where to close it.
 */
import type { ConversationSummary } from './types'

export function conversationInUseLabel(conv: Pick<ConversationSummary, 'inUse' | 'inUseBy'>): string | null {
  if (conv.inUse !== true) return null
  switch (conv.inUseBy) {
    case 'chroxy': return 'Open in Chroxy'
    case 'claude-desktop': return 'Open in Claude app'
    case 'cli': return 'Open in a terminal'
    case 'codex': return 'Open in Codex'
    default: return 'Open elsewhere'
  }
}
