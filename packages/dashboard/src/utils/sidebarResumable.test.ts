import { describe, it, expect } from 'vitest'
import type { ConversationSummary } from '@chroxy/store-core'
import { buildResumableGroups, RESUMABLE_EXTRA_REPOS, RESUMABLE_PER_REPO } from './sidebarResumable'

const conv = (id: string, cwd: string | null, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({
  conversationId: id, project: null, projectName: 'p', modifiedAt: '2026-12-05T00:00:00.000Z',
  modifiedAtMs: 1_000, sizeBytes: 1, preview: `preview ${id}`, cwd, ...extra,
})

describe('buildResumableGroups (#9546)', () => {
  it('groups by the session group key, so a worktree session\'s repo collects its project\'s conversations', () => {
    const groups = buildResumableGroups(
      [conv('a', '/work/repo')],
      [{ cwd: '/home/.chroxy/worktrees/abc123', repoCwd: '/work/repo' }],
    )
    expect(groups.map(g => [g.key, g.conversations.map(c => c.conversationId)])).toEqual([['/work/repo', ['a']]])
  })

  it('leaves out a conversation open as a session, by session id and by the in-use mark', () => {
    const groups = buildResumableGroups(
      [conv('open', '/w'), conv('held', '/w', { inUse: true, inUseBy: 'chroxy' }), conv('free', '/w')],
      [{ cwd: '/w', conversationId: 'open' }],
    )
    expect(groups[0]!.conversations.map(c => c.conversationId)).toEqual(['free'])
  })

  it('keeps a conversation another app holds, with its label and provider', () => {
    const [g] = buildResumableGroups(
      [conv('t', '/w', { provider: 'codex', inUse: true, inUseBy: 'codex' }), conv('c', '/w', { inUse: true, inUseBy: 'cli' })],
      [{ cwd: '/w' }],
    )
    const byId = new Map(g!.conversations.map(c => [c.conversationId, c]))
    expect(byId.get('t')).toMatchObject({ provider: 'codex', inUseLabel: 'Open in Codex', cwd: '/w' })
    expect(byId.get('c')).toMatchObject({ provider: null, inUseLabel: 'Open in a terminal' })
  })

  it('caps each project and the number of projects without an open session', () => {
    const many = Array.from({ length: RESUMABLE_PER_REPO + 4 }, (_, i) => conv(`m${i}`, '/w', { modifiedAtMs: 100 - i }))
    const others = Array.from({ length: RESUMABLE_EXTRA_REPOS + 2 }, (_, i) => conv(`o${i}`, `/o${i}`, { modifiedAtMs: 50 - i }))
    const groups = buildResumableGroups([...others, ...many], [{ cwd: '/w' }])
    expect(groups.find(g => g.key === '/w')!.conversations).toHaveLength(RESUMABLE_PER_REPO)
    expect(groups.filter(g => g.key !== '/w').map(g => g.key)).toEqual(['/o0', '/o1', '/o2'])
  })

  it('skips rows with no preview or cwd and managed worktree transcripts', () => {
    const groups = buildResumableGroups(
      [conv('np', '/w', { preview: null }), conv('nc', null), conv('wt', '/home/u/.chroxy/worktrees/abc'), conv('ok', '/w')],
      [{ cwd: '/w' }],
    )
    expect(groups.flatMap(g => g.conversations.map(c => c.conversationId))).toEqual(['ok'])
  })

  it('puts a conversation from an open worktree session\'s cwd under that session\'s repo group, not an extra project', () => {
    const wt = '/home/u/work/repo-wt'
    const others = Array.from({ length: RESUMABLE_EXTRA_REPOS }, (_, i) => conv(`o${i}`, `/o${i}`, { modifiedAtMs: 5_000 - i }))
    const groups = buildResumableGroups(
      [...others, conv('w', wt, { modifiedAtMs: 1 })],
      [{ cwd: wt, repoCwd: '/work/repo' }],
    )
    const repo = groups.find(g => g.key === '/work/repo')
    expect(repo?.conversations.map(c => c.conversationId)).toEqual(['w'])
    expect(groups.find(g => g.key === wt)).toBeUndefined()
    expect(groups.filter(g => g.key !== '/work/repo')).toHaveLength(RESUMABLE_EXTRA_REPOS)
  })
})
