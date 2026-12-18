/**
 * SessionInfo -> sidebar `ActiveSessionNode` mapping (#8624).
 *
 * Extracted from App.tsx so the fields the sidebar badges depend on are
 * unit-testable: dropping `billingClass` here silently turns the cost badge's
 * "≈" / "not billed" wording off while every hand-built-props test stays green.
 */
import type { CumulativeUsage, SessionInfo } from '@chroxy/store-core'
import type { DeclaredStatus } from '@chroxy/protocol'
import type { ActiveSessionNode } from '../components/Sidebar'
import { pickDeclaredStatus } from './declared-status'

export function toActiveSessionNode(
  s: SessionInfo,
  status: ActiveSessionNode['status'],
  cumulativeUsage: CumulativeUsage | null | undefined,
  // #8706: the last event this client itself saw for the session.
  clientActivityAt?: number | null,
  // #8706: the per-session state's declared status, kept current by `session_status`.
  liveDeclaredStatus?: DeclaredStatus | null,
): ActiveSessionNode {
  return {
    sessionId: s.sessionId,
    name: s.name,
    isBusy: s.isBusy,
    // #8872: listed but not openable until the provider's start settles.
    starting: s.starting,
    provider: s.provider,
    // #8624: lets the sidebar cost badge say whether its figure is a charge.
    billingClass: s.billingClass,
    worktree: s.worktree,
    status,
    // #3567: surface latched stdin-disabled flag from session_list.
    stdinForwardingDisabled: s.stdinForwardingDisabled,
    cumulativeUsage,
    // #8706: declared status ring + ages on the sidebar dot.
    declaredStatus: pickDeclaredStatus(s.declaredStatus, liveDeclaredStatus),
    lastActivityAt: s.lastActivityAt,
    clientActivityAt,
    // #9808: background work stopped with the last turn; no turn since.
    backgroundStopped: s.backgroundStopped === true ? true : undefined,
  }
}
