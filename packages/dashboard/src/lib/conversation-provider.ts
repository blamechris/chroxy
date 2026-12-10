/**
 * Provider-aware wording for closed conversations (#7828).
 *
 * Three different things can be done with a closed conversation and they are
 * not interchangeable across providers:
 *  - view its transcript (read-only; needs a store Chroxy can replay),
 *  - resume it (native context; only providers that support resume/takeover),
 *  - start a new session from a handoff.
 *
 * The server stays authoritative (it refuses with `reason: 'unsupported'`); this
 * module only words the result so it never implies Claude-only behaviour for
 * another provider.
 */

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
}

/** Display name for a conversation's provider, or null when none is recorded. */
export function conversationProviderLabel(provider: string | null | undefined): string | null {
  if (!provider) return null
  return PROVIDER_LABELS[provider] ?? provider
}

/** Message for a transcript the server reported `unsupported`; null when the provider is unknown. */
export function transcriptUnsupportedMessage(provider: string | null | undefined): string | null {
  const label = conversationProviderLabel(provider)
  return label ? `Transcript viewing isn't available for ${label} conversations yet.` : null
}

/**
 * Label for the Resume action. Claude (and untagged) conversations resume their
 * native context; a Codex thread is taken over by the Codex provider, which is
 * a different operation and is named as such.
 */
export function resumeConversationLabel(provider: string | null | undefined): string {
  if (provider === 'codex') return 'Resume Codex Thread'
  return 'Resume Conversation'
}
