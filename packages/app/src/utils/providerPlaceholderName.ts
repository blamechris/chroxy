import { PROVIDER_LABELS } from '../constants/providers';

/**
 * #9909 — the name the composer placeholder may use for a session's provider:
 * the family word of its registered label ("Claude Code (SDK)" -> "Claude",
 * "Codex (CLI)" -> "Codex"). Unregistered providers (config-driven ones, the
 * user shell) get no name, so the placeholder never names the wrong agent.
 */
export function providerPlaceholderName(provider: string | null | undefined): string | null {
  const label = provider ? PROVIDER_LABELS[provider] : undefined;
  const name = label?.split(/[\s(]/)[0];
  return name ? name : null;
}
