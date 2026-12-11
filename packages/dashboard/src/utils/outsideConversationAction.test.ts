import { describe, it, expect } from 'vitest'
import { outsideConversationAction, outsideConversationCue } from './outsideConversationAction'

describe('outsideConversationAction (#9649)', () => {
  it('views a row another app holds', () => {
    expect(outsideConversationAction({ inUseLabel: 'Open in Claude app' })).toBe('view')
    expect(outsideConversationAction({ inUseLabel: 'Open elsewhere' })).toBe('view')
  })

  it('resumes a free row', () => {
    expect(outsideConversationAction({})).toBe('resume')
    expect(outsideConversationAction({ inUseLabel: null })).toBe('resume')
    expect(outsideConversationAction({ inUseLabel: '' })).toBe('resume')
  })

  it('views a row whose provider cannot be resumed from here, free or not (#7828)', () => {
    expect(outsideConversationAction({ provider: 'gemini' })).toBe('view')
    expect(outsideConversationAction({ provider: 'gemini', inUseLabel: null })).toBe('view')
  })

  it('still resumes free Claude, Codex and untagged rows (#7828)', () => {
    expect(outsideConversationAction({ provider: 'claude' })).toBe('resume')
    expect(outsideConversationAction({ provider: 'codex' })).toBe('resume')
    expect(outsideConversationAction({ provider: null })).toBe('resume')
  })

  it('cues only a row that is view-only because of its provider (#7828)', () => {
    expect(outsideConversationCue({ provider: 'gemini' })).toBe('View only')
    expect(outsideConversationCue({ provider: 'gemini', inUseLabel: 'Open in X' })).toBeNull()
    expect(outsideConversationCue({ provider: 'codex' })).toBeNull()
    expect(outsideConversationCue({})).toBeNull()
  })
})
