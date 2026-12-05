import { describe, it, expect } from 'vitest'
import { conversationInUseLabel } from './conversation-in-use'

describe('conversationInUseLabel (#9527)', () => {
  it('is null unless the server marked the conversation in use', () => {
    expect(conversationInUseLabel({})).toBeNull()
    expect(conversationInUseLabel({ inUse: false, inUseBy: 'cli' })).toBeNull()
  })

  it('names the holder the server reported', () => {
    expect(conversationInUseLabel({ inUse: true, inUseBy: 'claude-desktop' })).toBe('Open in Claude app')
    expect(conversationInUseLabel({ inUse: true, inUseBy: 'cli' })).toBe('Open in a terminal')
    expect(conversationInUseLabel({ inUse: true, inUseBy: 'chroxy' })).toBe('Open in Chroxy')
    expect(conversationInUseLabel({ inUse: true, inUseBy: 'codex' })).toBe('Open in Codex')
  })

  it('falls back to a generic label for an unknown holder', () => {
    expect(conversationInUseLabel({ inUse: true, inUseBy: 'sdk-ts' })).toBe('Open elsewhere')
    expect(conversationInUseLabel({ inUse: true })).toBe('Open elsewhere')
  })
})
