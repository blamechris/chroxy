import { useEffect, useRef, useState } from 'react'
import type { ServerFailedRestoresListMessage, StartupRestoreReport } from '@chroxy/protocol'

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

export function StartupRestoreNotice({ report, onOpen, onAcknowledge, onRequestTargets, roster = null }: {
  report?: StartupRestoreReport | null
  onOpen: (tab: RecoveryTab) => void
  roster?: ServerFailedRestoresListMessage | null
  onRequestTargets?: () => boolean
  onAcknowledge?: (targets: Array<{ sessionId: string; failureId: string }>) => boolean
}) {
  type Targets = Array<{ sessionId: string; failureId: string }>
  const [snapshot, setSnapshot] = useState<{ id?: string; targets: Targets | null; localOnly: boolean }>({ targets: null, localOnly: false })
  const [dismissed, setDismissed] = useState(readDismissed)
  const shown = !!report && !!(report.archivedInactive || report.failedRestore) && !dismissed.includes(report.id)
  const serverBacked = !!onAcknowledge && (report?.failedRestore ?? 0) > 0
  const currentRoster = useRef(roster)
  currentRoster.current = roster
  const requested = useRef<{ id?: string; baseline: typeof roster } | null>(null)
  const reportId = report?.id
  useEffect(() => {
    if (!shown || !serverBacked) return
    // Capture the actual cached response identity, never a freshly mapped array.
    // The store replaces it on every response, even with the same generatedAt.
    requested.current = { id: reportId, baseline: currentRoster.current }
    const sent = onRequestTargets?.() === true
    setSnapshot({ id: reportId, targets: null, localOnly: !sent })
    const timer = setTimeout(() => {
      setSnapshot(previous => previous.id === reportId && previous.targets === null
        ? { ...previous, localOnly: true } : previous)
    }, 10_000)
    return () => clearTimeout(timer)
  }, [reportId, shown, serverBacked, onRequestTargets])
  useEffect(() => {
    const request = requested.current
    if (!shown || !serverBacked || !request || request.id !== reportId
      || roster === null || roster === request.baseline) return
    setSnapshot(previous => {
      if (previous.id !== reportId || previous.targets !== null || previous.localOnly) return previous
      if (roster.refused) return { ...previous, localOnly: true }
      return { ...previous, targets: roster.restores.flatMap(row => row.fromStartup === true && row.failureId && !row.acknowledged
        ? [{ sessionId: row.sessionId, failureId: row.failureId }] : []) }
    })
  }, [reportId, shown, serverBacked, roster])
  const displayedTargets = snapshot.id === reportId ? snapshot.targets : null
  const localOnly = snapshot.id === reportId && snapshot.localOnly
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
    if (failedRestore > 0 && onAcknowledge && !localOnly) {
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
        <button className="daemon-update-btn" type="button" disabled={serverBacked && displayedTargets === null && !localOnly} onClick={() => dismiss(report.id)}>Dismiss</button>
      </div>
    </div>
  )
}
