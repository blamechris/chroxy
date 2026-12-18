/**
 * Status dot with the agent-declared ring (#8706), shared by the sidebar row
 * and the session tab.
 *
 * The observed busy state keeps the dot's fill (the caller's className); the
 * declared state is drawn as a ring (CSS outline, `data-declared-ring`) so the
 * two read independently. The ring state is also in the aria-label. Like the
 * dot before it, this is deliberately NOT `role="status"` (#4873): a live
 * region per dot would flood a screen reader with background churn.
 */
import type { DeclaredStatus } from '@chroxy/protocol'
import { describeDeclaredStatus } from '../lib/declared-status'
import { useDeclaredStatusClock } from '../hooks/useDeclaredStatusClock'

interface DeclaredStatusDotProps {
  className: string
  /** The existing observed-state label (title / aria-label before #8706). */
  observedLabel: string
  declaredStatus?: DeclaredStatus
  lastActivityAt?: number
  /** `lastClientActivityAt`: the last event this client saw for the session. */
  clientActivityAt?: number | null
  /** Observed working (visual status 'working'). */
  working?: boolean
  /** #9808: background work was stopped with the last turn; no turn since. */
  backgroundStopped?: boolean
  testId?: string
}

export function DeclaredStatusDot({ className, observedLabel, declaredStatus, lastActivityAt, clientActivityAt, working, backgroundStopped, testId }: DeclaredStatusDotProps) {
  const now = useDeclaredStatusClock()
  const view = describeDeclaredStatus(declaredStatus, { serverAt: lastActivityAt, clientAt: clientActivityAt, working, backgroundStopped }, now)
  const label = view ? `${observedLabel} — ${view.tooltip}` : observedLabel
  return (
    <span
      className={view ? `${className} has-declared-ring` : className}
      data-testid={testId}
      data-declared-ring={view?.ring}
      title={label}
      aria-label={label}
    />
  )
}
