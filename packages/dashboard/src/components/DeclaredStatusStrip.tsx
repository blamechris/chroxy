/**
 * Header strip (#8706): the active session's declared summary, `next` text and
 * the two ages. Renders nothing without a declared status. Agent text is
 * rendered as plain text nodes only (no HTML, no markdown) and length-bounded;
 * CSS truncates to one line and the full text is in the title.
 */
import type { DeclaredStatus } from '@chroxy/protocol'
import { describeDeclaredStatus } from '../lib/declared-status'
import { useDeclaredStatusClock } from '../hooks/useDeclaredStatusClock'

interface DeclaredStatusStripProps {
  declaredStatus?: DeclaredStatus
  lastActivityAt?: number
  clientActivityAt?: number | null
  working?: boolean
  /** #9808: background work was stopped with the last turn; no turn since. */
  backgroundStopped?: boolean
}

export function DeclaredStatusStrip({ declaredStatus, lastActivityAt, clientActivityAt, working, backgroundStopped }: DeclaredStatusStripProps) {
  const now = useDeclaredStatusClock()
  const view = describeDeclaredStatus(declaredStatus, { serverAt: lastActivityAt, clientAt: clientActivityAt, working, backgroundStopped }, now)
  if (!view) return null
  const ages = view.lastEventAgo
    ? `declared ${view.declaredAgo} · last event ${view.lastEventAgo}`
    : `declared ${view.declaredAgo}`
  return (
    <div
      className="declared-status-strip"
      data-testid="declared-status-strip"
      role="group"
      data-declared-ring={view.ring}
      title={view.tooltip + (view.next ? ` · next: ${view.next}` : '')}
      aria-label={view.tooltip + (view.next ? ` · next: ${view.next}` : '')}
    >
      <span className="declared-status-strip-state">{view.stale ? `${view.label} (stale)` : view.label}</span>
      {(view.summary || view.next) && (
        // One element for the two free-text parts: it takes whatever the label's line
        // has left (and never forces a line break), and they share it between them.
        <span className="declared-status-strip-body" data-testid="declared-status-body">
          {view.summary && <span className="declared-status-strip-summary" data-testid="declared-status-summary">{view.summary}</span>}
          {view.next && <span className="declared-status-strip-next" data-testid="declared-status-next">next: {view.next}</span>}
        </span>
      )}
      <span className="declared-status-strip-ages" data-testid="declared-status-ages">{ages}</span>
    </div>
  )
}
