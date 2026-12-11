/**
 * Custom-agent mentions for the composer (#6777).
 *
 * Pure helpers: how the sidebar's Agents view orders the store's `customAgents`,
 * and where an `@name ` mention lands in a draft. Nothing here touches the DOM
 * or the store.
 */
import type { CustomAgent } from '@chroxy/store-core'

export interface AgentGroup {
  source: 'project' | 'user'
  label: 'Project' | 'User'
  agents: CustomAgent[]
}

const byName = (a: CustomAgent, b: CustomAgent) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/**
 * Project agents first, then user agents, each alphabetical by name. A name
 * defined under both sources keeps both rows. Entries whose source is neither
 * tag are not listed (the wire carries only these two).
 */
export function groupCustomAgents(agents: readonly CustomAgent[]): AgentGroup[] {
  const project = agents.filter(a => a.source === 'project').sort(byName)
  const user = agents.filter(a => a.source === 'user').sort(byName)
  const groups: AgentGroup[] = []
  if (project.length > 0) groups.push({ source: 'project', label: 'Project', agents: project })
  if (user.length > 0) groups.push({ source: 'user', label: 'User', agents: user })
  return groups
}

export interface MentionInsertion {
  text: string
  /** Caret position right after the inserted mention. */
  caret: number
}

/**
 * Insert `@name ` into `text` at `caret` (appended when the caret is unknown or
 * out of range). Existing text is never dropped. A space is added before the `@`
 * when the character before the insertion point is not whitespace, and one after
 * the name unless whitespace already follows the insertion point.
 */
export function insertMention(text: string, caret: number | null, name: string): MentionInsertion {
  const at = caret === null || !Number.isFinite(caret) ? text.length : Math.min(Math.max(caret, 0), text.length)
  const before = text.slice(0, at)
  const after = text.slice(at)
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : ''
  // Whitespace already follows the insertion point: it is the mention's trailing
  // space, so none is added, and the caret lands after it.
  const followedByWhitespace = after.length > 0 && /^\s/.test(after)
  const mention = `${lead}@${name}`
  const inserted = followedByWhitespace ? mention : `${mention} `
  const caretAfter = before.length + inserted.length + (followedByWhitespace ? 1 : 0)
  return { text: before + inserted + after, caret: caretAfter }
}
