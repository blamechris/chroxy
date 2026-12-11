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

import { PROVIDER_LABELS, getProviderInfo } from '@chroxy/store-core'

/** Display name for a conversation's provider, or null when none is recorded. */
export function conversationProviderLabel(provider: string | null | undefined): string | null {
  if (!provider) return null
  // A conversation's provider is the store it was found in: `claude` is not a
  // session-provider id, so it is named here; every other known provider uses the
  // shared short name (the full label, "Codex (CLI)", reads badly in a sentence).
  if (provider === 'claude') return 'Claude'
  return provider in PROVIDER_LABELS ? getProviderInfo(provider).short : provider
}

/** Message for a transcript the server reported `unsupported`; null when the provider is unknown. */
export function transcriptUnsupportedMessage(provider: string | null | undefined): string | null {
  const label = conversationProviderLabel(provider)
  return label ? `Transcript viewing isn't available for ${label} conversations yet.` : null
}

/**
 * Whether Resume can work for a conversation of this provider. Mirrors what the
 * daemon accepts for `resume_conversation`: a Claude-store conversation (or one
 * with no recorded provider, an older daemon) or a Codex thread. Any other
 * provider's conversation is view-only here.
 */
export function conversationCanResume(provider: string | null | undefined): boolean {
  return !provider || provider === 'claude' || provider === 'codex'
}

/** Why Resume is unavailable for this provider's conversation; null when it is available. */
export function resumeUnavailableMessage(provider: string | null | undefined): string | null {
  if (conversationCanResume(provider)) return null
  return `${conversationProviderLabel(provider)} conversations can't be resumed from here.`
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
