import { z } from 'zod'

export const AGENT_CONNECTION_VERSION = 1 as const

const NullableBoundedString = z.string().max(512).nullable()

export const AgentConnectionSchema = z.object({
  version: z.literal(AGENT_CONNECTION_VERSION),
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  label: z.string().min(1).max(200),
  provider: z.string().min(1).max(128),
  runtime: z.object({
    id: z.string().min(1).max(256),
    version: NullableBoundedString,
  }),
  accountRef: NullableBoundedString,
  authentication: z.object({
    requested: z.enum(['native', 'api', 'local', 'imported', 'unknown']),
    observed: z.enum(['native', 'api-key', 'local', 'none', 'unknown']),
  }),
  entitlement: z.object({
    route: z.enum(['subscription', 'api', 'local', 'unknown']),
    status: z.enum(['available', 'unavailable', 'unknown']),
  }),
  model: z.object({
    requested: NullableBoundedString,
    resolved: NullableBoundedString,
  }),
  execution: z.object({
    host: z.enum(['daemon', 'container', 'remote', 'unknown']),
    inference: z.enum(['local', 'remote', 'unknown']),
  }),
  readiness: z.object({
    state: z.enum(['ready', 'blocked', 'unsupported', 'unknown']),
    reasonCode: NullableBoundedString,
    message: NullableBoundedString,
    recoveryAction: NullableBoundedString,
  }),
  provenance: z.object({
    source: z.enum(['configured', 'legacy']),
    observedAt: z.string().datetime(),
    expiresAt: z.string().datetime().nullable(),
  }),
}).strict()

export type AgentConnection = z.infer<typeof AgentConnectionSchema>
export type AgentConnectionAuthRoute = AgentConnection['authentication']['requested']

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? []

type AgentConnectionTermsInput = Pick<AgentConnection, 'label'> & {
  authentication: Pick<AgentConnection['authentication'], 'requested'>
  entitlement: Pick<AgentConnection['entitlement'], 'route'>
}

/**
 * The login (`native`, `api`, ...) and billing (`subscription`, `api`, ...)
 * terms a client should show beside a connection's label (#8611, #9658). A term
 * the label already says, or that an earlier term here already said, is
 * dropped — the label is operator-written, so "Codex — ChatGPT subscription"
 * must not gain "subscription", and `api · api` / `local · local` collapse.
 * Clients that print the label elsewhere (a chip) show just these terms.
 */
export function agentConnectionTerms(connection: AgentConnectionTermsInput): string[] {
  const seen = new Set(wordsOf(connection.label))
  const terms: string[] = []
  for (const term of [connection.authentication.requested, connection.entitlement.route]) {
    const words = wordsOf(term)
    if (words.length === 0 || words.every((w) => seen.has(w))) continue
    words.forEach((w) => seen.add(w))
    terms.push(term)
  }
  return terms
}

/**
 * The text a client shows for one connection choice (#8611): the operator's
 * label followed by `agentConnectionTerms`. One implementation, shared by every
 * client and the server test.
 */
export function agentConnectionOptionLabel(connection: AgentConnectionTermsInput): string {
  return [connection.label, ...agentConnectionTerms(connection)].join(' · ')
}
