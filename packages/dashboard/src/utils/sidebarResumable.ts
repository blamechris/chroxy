/**
 * #9546 — the sidebar's resumable rows: outside conversations (Claude
 * transcripts and Codex threads) a user can take over while sessions are open.
 *
 * Built from the `conversations_list` the store already holds
 * (`conversationHistory`), grouped under the same repo key the open sessions
 * use (`sessionGroupKey`, #8180), so a conversation sits in the group of the
 * project it belongs to. Bounded so a large history cannot flood the sidebar.
 */
import { conversationInUseLabel, sessionGroupKey } from '@chroxy/store-core'
import type { ConversationSummary } from '@chroxy/store-core'
import type { ResumableSessionNode } from '../components/Sidebar'

/** Most recent conversations shown under one project. */
export const RESUMABLE_PER_REPO = 5
/** Most recent projects with NO open session that get a group of their own. */
export const RESUMABLE_EXTRA_REPOS = 3

// Chroxy's own worktree-isolated sessions run in `~/.chroxy/worktrees/<hex>`;
// those transcripts belong to the session's repo, not to a project of their own.
export const MANAGED_WORKTREE_RE = /[\\/]\.chroxy[\\/]worktrees[\\/]/

export interface ResumableSessionRef {
  cwd?: string
  repoCwd?: string | null
  conversationId?: string | null
}

export interface ResumableGroup {
  /** Repo group key (`sessionGroupKey` rule). */
  key: string
  /** The project directory to label an extra (no open session) group with. */
  cwd: string
  conversations: ResumableSessionNode[]
}

/**
 * Resumable rows per repo-group key, newest project first. Keys of projects
 * with an open session are always kept (capped per repo); at most
 * `RESUMABLE_EXTRA_REPOS` further projects are added.
 */
export function buildResumableGroups(
  conversations: readonly ConversationSummary[],
  sessions: readonly ResumableSessionRef[],
): ResumableGroup[] {
  const openIds = new Set<string>()
  const openKeys = new Set<string>()
  // An open session's own cwd -> its group key, so a conversation started in a
  // worktree whose session is open here lands in that session's repo group.
  const keyByCwd = new Map<string, string>()
  for (const s of sessions) {
    if (s.conversationId) openIds.add(s.conversationId)
    if (s.cwd) {
      const key = sessionGroupKey(s)
      openKeys.add(key)
      keyByCwd.set(s.cwd, key)
    }
  }

  const sorted = [...conversations].sort((a, b) => (b.modifiedAtMs ?? 0) - (a.modifiedAtMs ?? 0))
  const groups = new Map<string, ResumableGroup>()
  for (const c of sorted) {
    if (!c.preview || !c.cwd || MANAGED_WORKTREE_RE.test(c.cwd)) continue
    // Already a session here: its own row is the way in.
    if (openIds.has(c.conversationId) || (c.inUse === true && c.inUseBy === 'chroxy')) continue
    const key = keyByCwd.get(c.cwd) ?? sessionGroupKey({ cwd: c.cwd })
    let group = groups.get(key)
    if (!group) {
      group = { key, cwd: c.cwd, conversations: [] }
      groups.set(key, group)
    }
    if (group.conversations.length >= RESUMABLE_PER_REPO) continue
    group.conversations.push({
      conversationId: c.conversationId,
      preview: c.preview,
      modifiedAt: c.modifiedAt,
      cwd: c.cwd,
      provider: c.provider ?? null,
      inUseLabel: conversationInUseLabel(c),
    })
  }

  const out: ResumableGroup[] = []
  let extra = 0
  for (const g of groups.values()) {
    if (!openKeys.has(g.key)) {
      if (extra >= RESUMABLE_EXTRA_REPOS) continue
      extra++
    }
    out.push(g)
  }
  return out
}
