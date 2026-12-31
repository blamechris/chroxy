import { useEffect, useState } from 'react'
import type { StartupRestoreReport } from '@chroxy/protocol'

const DISMISSED_REPORTS = 'chroxy.startupRestore.dismissed'
const MAX_DISMISSED = 20

function readDismissed(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(DISMISSED_REPORTS) ?? '[]')
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)).slice(-MAX_DISMISSED)
      : []
  } catch {
    return []
  }
}

export type RecoveryTab = 'archived-sessions' | 'failed-restores'

export function StartupRestoreNotice({ report, onOpen, onAcknowledge, onRequestTargets, targets = null }: {
  report?: StartupRestoreReport | null
  onOpen: (tab: RecoveryTab) => void
  targets?: Array<{ sessionId: string; failureId: string }> | null
  onRequestTargets?: () => boolean
  onAcknowledge?: (targets: Array<{ sessionId: string; failureId: string }>) => boolean
}) {
  const [displayedTargets, setDisplayedTargets] = useState<typeof targets>(null)
  const [dismissed, setDismissed] = useState(readDismissed)
  const shown = !!report && !!(report.archivedInactive || report.failedRestore) && !dismissed.includes(report.id)
  const serverBacked = !!onAcknowledge
  useEffect(() => {
    if (!shown || !serverBacked || targets !== null) return
    onRequestTargets?.()
  }, [shown, serverBacked, targets, onRequestTargets])
  useEffect(() => {
    if (shown && displayedTargets === null && targets !== null) {
      setDisplayedTargets(targets.map(target => ({ ...target })))
    }
  }, [shown, displayedTargets, targets])
  if (!shown || !report) return null
  const { archivedInactive, failedRestore, unavailableDirectory } = report
  const messages = []
  if (archivedInactive) {
    messages.push(`${archivedInactive} ${archivedInactive === 1 ? 'session was' : 'sessions were'} archived due to inactivity.`)
  }
  if (failedRestore) {
    messages.push(`${failedRestore} ${failedRestore === 1 ? 'session' : 'sessions'} could not be restored.`)
  }
  if (unavailableDirectory) {
    messages.push(unavailableDirectory === 1
      ? 'A working directory was unavailable.'
      : `${unavailableDirectory} working directories were unavailable.`)
  }

  function dismiss(id: string) {
    if (onAcknowledge) {
      if (displayedTargets === null) return
      if (displayedTargets.length && !onAcknowledge(displayedTargets)) return
    }
    const next = [...new Set([...readDismissed(), ...dismissed, id])].slice(-MAX_DISMISSED)
    setDismissed(next)
    try {
      localStorage.setItem(DISMISSED_REPORTS, JSON.stringify(next))
    } catch { /* In-memory dismissal still works. */ }
  }

  return (
    <div className="daemon-update-banner" data-testid="startup-restore-notice">
      <span role="status">After restart: {messages.join(' ')}</span>
      <div className="daemon-update-actions">
        {archivedInactive > 0 && (
          <button className="daemon-update-btn" type="button" onClick={() => onOpen('archived-sessions')}>Archived sessions</button>
        )}
        {failedRestore > 0 && (
          <button className="daemon-update-btn" type="button" onClick={() => onOpen('failed-restores')}>Failed restores</button>
        )}
        <button className="daemon-update-btn" type="button" disabled={serverBacked && displayedTargets === null} onClick={() => dismiss(report.id)}>Dismiss</button>
      </div>
    </div>
  )
}
