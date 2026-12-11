/**
 * #7828 — pick ONE row of the conversation list. The same id can be listed under
 * more than one provider (a Claude store and a Codex store), so an id alone is
 * not a key. With a provider: the exact id + provider row, never another one.
 * Without one: the row with no provider if there is one, else the only row with
 * that id, else nothing — never a guess between several.
 */
import type { ConversationSummary } from '@chroxy/store-core'

export function findConversation(
  history: readonly ConversationSummary[],
  conversationId: string,
  provider?: string | null,
): ConversationSummary | undefined {
  const lowered = conversationId.toLowerCase()
  const sameId = history.filter(c => c.conversationId.toLowerCase() === lowered)
  if (provider) return sameId.find(c => c.provider === provider)
  const untagged = sameId.find(c => !c.provider)
  if (untagged) return untagged
  return sameId.length === 1 ? sameId[0] : undefined
}
