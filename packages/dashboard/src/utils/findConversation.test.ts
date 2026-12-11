import { describe, it, expect } from 'vitest'
import type { ConversationSummary } from '@chroxy/store-core'
import { findConversation } from './findConversation'

function row(id: string, provider: string | null | undefined, preview: string): ConversationSummary {
  return { conversationId: id, project: '/p', projectName: 'p', modifiedAt: '2026-12-01', modifiedAtMs: 1, sizeBytes: 1, preview, cwd: '/p', provider }
}

describe('findConversation (#7828)', () => {
  const claude = row('same-id', 'claude', 'claude row')
  const codex = row('same-id', 'codex', 'codex row')
  const other = row('other-id', 'claude', 'other')

  it('with a provider, returns exactly that provider\'s row', () => {
    expect(findConversation([claude, codex], 'same-id', 'codex')).toBe(codex)
    expect(findConversation([claude, codex], 'same-id', 'claude')).toBe(claude)
  })

  it('with a provider that has no row, returns nothing rather than another provider\'s', () => {
    expect(findConversation([claude], 'same-id', 'codex')).toBeUndefined()
  })

  it('without a provider: the untagged row, else the only row, else nothing', () => {
    const untagged = row('same-id', null, 'untagged')
    expect(findConversation([claude, untagged], 'same-id')).toBe(untagged)
    expect(findConversation([other, codex], 'same-id', null)).toBe(codex)
    expect(findConversation([claude, codex], 'same-id')).toBeUndefined()
    expect(findConversation([claude], 'missing')).toBeUndefined()
  })

  it('matches the id case-insensitively', () => {
    expect(findConversation([row('ABC', 'claude', 'x')], 'abc', 'claude')?.preview).toBe('x')
  })
})
