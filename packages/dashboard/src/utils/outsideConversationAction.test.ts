import { describe, it, expect } from 'vitest'
import { outsideConversationAction } from './outsideConversationAction'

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
})
