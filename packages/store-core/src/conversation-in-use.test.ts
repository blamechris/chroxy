import { describe, it, expect } from 'vitest'
import { conversationInUseLabel, conversationHolderName } from './conversation-in-use'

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

describe('conversationHolderName (#9649)', () => {
  it('names each known holder for use in a sentence', () => {
    expect(conversationHolderName('claude-desktop')).toBe('the Claude desktop app')
    expect(conversationHolderName('cli')).toBe('a terminal')
    expect(conversationHolderName('codex')).toBe('Codex')
    expect(conversationHolderName('chroxy')).toBe('another Chroxy session')
  })

  it('reads as "another app" for an unknown or missing holder', () => {
    expect(conversationHolderName('sdk-ts')).toBe('another app')
    expect(conversationHolderName(undefined)).toBe('another app')
    expect(conversationHolderName(null)).toBe('another app')
    expect(conversationHolderName('')).toBe('another app')
  })
})
