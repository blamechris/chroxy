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

/**
 * #9649: the holder's name for use inside a sentence ("Open in <holder>.",
 * "Close it in <holder>"), from the server's `inUseBy` token. Anything the
 * client does not recognise, or a missing token (the server could tell it is
 * held but not by whom), reads as "another app".
 */
export function conversationHolderName(inUseBy: string | null | undefined): string {
  switch (inUseBy) {
    case 'claude-desktop': return 'the Claude desktop app'
    case 'cli': return 'a terminal'
    case 'codex': return 'Codex'
    case 'chroxy': return 'another Chroxy session'
    default: return 'another app'
  }
}
