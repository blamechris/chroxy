import { PROVIDER_LABELS } from '../constants/providers';

/** Longest name the placeholder will carry; a server-supplied label is clamped. */
export const PLACEHOLDER_NAME_MAX = 24;

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * #9909 — the name the composer placeholder may use for a session's provider:
 * the family word of its registered label ("Claude Code (SDK)" -> "Claude",
 * "Codex (CLI)" -> "Codex"). Unregistered providers (config-driven ones, the
 * user shell) get no name, so the placeholder never names the wrong agent.
 *
 * The id is server-supplied: only an own string entry of the registry counts,
 * so ids such as `constructor` or `__proto__` fall back like any unknown one.
 */
export function providerPlaceholderName(provider: string | null | undefined): string | null {
  if (typeof provider !== 'string' || !provider || !hasOwn(PROVIDER_LABELS, provider)) return null;
  const label = (PROVIDER_LABELS as Record<string, unknown>)[provider];
  if (typeof label !== 'string') return null;
  const name = label.split(/[\s(]/)[0].slice(0, PLACEHOLDER_NAME_MAX);
  return name ? name : null;
}
