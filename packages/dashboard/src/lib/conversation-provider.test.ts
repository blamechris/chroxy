import { describe, it, expect } from 'vitest'
import {
  conversationProviderLabel,
  resumeConversationLabel,
  transcriptUnsupportedMessage,
} from './conversation-provider'

describe('conversation provider wording (#7828)', () => {
  it('labels known providers and passes unknown ones through', () => {
    expect(conversationProviderLabel('claude')).toBe('Claude')
    expect(conversationProviderLabel('codex')).toBe('Codex')
    expect(conversationProviderLabel('gemini')).toBe('Gemini')
    expect(conversationProviderLabel('acme')).toBe('acme')
    expect(conversationProviderLabel(null)).toBeNull()
    expect(conversationProviderLabel('')).toBeNull()
  })

  it('names the provider in the unsupported-transcript message, or none when unknown', () => {
    expect(transcriptUnsupportedMessage('codex')).toBe("Transcript viewing isn't available for Codex conversations yet.")
    expect(transcriptUnsupportedMessage(null)).toBeNull()
  })

  it('labels Resume by what it does for the provider', () => {
    expect(resumeConversationLabel('claude')).toBe('Resume Conversation')
    expect(resumeConversationLabel(null)).toBe('Resume Conversation')
    expect(resumeConversationLabel(undefined)).toBe('Resume Conversation')
    expect(resumeConversationLabel('codex')).toBe('Resume Codex Thread')
  })
})
