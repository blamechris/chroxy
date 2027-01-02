import { useCallback, useEffect, useRef, useState } from 'react'
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol'
import { utf16Prefix, type SessionInfo } from '@chroxy/store-core'
import { useConnectionStore } from '../store/connection'
import type { CreateFailure } from '../store/create-failure'
import { MANAGED_WORKTREE_RE } from '../utils/sidebarResumable'

type Attempt = {
  requestId: string
  name: string
  previousIds?: Set<string>
  timer: ReturnType<typeof setTimeout> | null
}

type RecoverySession = SessionInfo & { isolation?: string; plainDockerRecovery?: boolean }

// The manager labels worktrees first, even for a containerized worker.
// Require the actual Docker SDK route on both kinds of roster row. An
// explicit provider also makes a changed configured runtime a server refusal.
function canStartDocker(session: RecoverySession) {
  const connection = session.agentConnection
  if (session.plainDockerRecovery !== true ||
      session.provider !== 'docker-sdk' || session.capabilities?.containerized !== true ||
      connection?.runtime?.id !== 'docker-sdk' || connection.execution?.host !== 'container') return false
  const automatic = connection.provenance?.source === 'legacy' && connection.id === 'legacy:docker-sdk'
  const configured = connection.provenance?.source === 'configured' &&
    !!connection.id?.trim() && !connection.id.startsWith('legacy:')
  if (!automatic && !configured) return false
  return session.worktree === true
    ? session.isolation === 'worktree'
    : session.worktree === false && session.isolation === 'container' && !session.repoCwd
}

function target(session: RecoverySession) {
  const worktree = !!(session.worktree || session.isolation === 'worktree' || session.repoCwd)
  const cwd = worktree ? session.repoCwd : session.cwd
  const host = session.agentConnection?.execution?.host
  const docker = canStartDocker(session)
  if (!docker && (!session.provider?.trim() || session.provider !== session.provider.trim() ||
      session.provider === 'docker' || session.provider.startsWith('docker-') ||
      session.capabilities?.containerized || (host !== undefined && host !== 'daemon') ||
      (session.isolation !== undefined && !['worktree', 'none'].includes(session.isolation)))) {
    return { worktree, unavailable: 'This shortcut can’t confirm the original environment. Use New Session to review the folder and isolation options.' }
  }
  if (!cwd?.trim() || cwd !== cwd.trim() || MANAGED_WORKTREE_RE.test(cwd) ||
      (worktree && cwd.replace(/[\\/]+$/, '') === session.cwd?.replace(/[\\/]+$/, ''))) {
    return { worktree, unavailable: 'The original folder is unavailable. Use New Session to choose a folder.' }
  }
  return { worktree, cwd, docker }
}

/** Recovery only creates. Closing the original always requires a separate user action. */
export function useStdinRecovery(
  sessions: SessionInfo[], activeSessionId: string | null,
  confirmed: Record<string, string>, failures: CreateFailure[],
) {
  const serverId = useConnectionStore(s => s.activeServerId)
  const attempts = useRef(new Map<string, Attempt>())
  const sequence = useRef(0)
  const [feedback, setFeedback] = useState(() => new Map<string, {
    createdAt: number; serverId: string | null; message: string; waiting: boolean
  }>())
  const active = sessions.find(s => s.sessionId === activeSessionId)
  const destination = active?.stdinForwardingDisabled ? target(active) : undefined
  const entry = active && feedback.get(active.sessionId)
  const status = entry && entry.serverId === serverId && entry.createdAt === active?.createdAt ? entry : undefined

  const notify = useCallback((id: string, createdAt: number, message: string, waiting = false) => {
    setFeedback(prev => new Map(prev).set(id, { createdAt, serverId, message, waiting }))
  }, [serverId])

  useEffect(() => {
    const requests = attempts.current
    setFeedback(prev => prev.size ? new Map() : prev)
    return () => {
      for (const request of requests.values()) if (request.timer !== null) clearTimeout(request.timer)
      requests.clear()
    }
  }, [serverId])

  useEffect(() => {
    for (const [id, notice] of feedback) {
      if (notice.serverId !== serverId) continue
      const request = attempts.current.get(id)
      const source = sessions.find(s => s.sessionId === id)
      // A partial roster can temporarily omit the source. Keep the lock
      // only until the original deadline if the session never comes back.
      if (!source && request?.timer != null) continue
      if (!source?.stdinForwardingDisabled || source.createdAt !== notice.createdAt) {
        if (request?.timer != null) clearTimeout(request.timer)
        attempts.current.delete(id)
        setFeedback(prev => {
          const next = new Map(prev)
          next.delete(id)
          return next
        })
        continue
      }
      if (!request) continue
      const { requestId, name, previousIds } = request
      let message: string
      if (confirmed?.[requestId]) {
        message = `The server created “${name}”.`
      } else if (failures?.some(f => !f.inferred && f.ids.includes(requestId))) {
        message = `The server declined the request for “${name}”.`
      } else if (previousIds && sessions.some(s => !previousIds.has(s.sessionId) && s.name === name)) {
        // Legacy servers: the name is evidence of a row, not proof of a matching reply.
        message = `“${name}” appeared in the session list. Check it before retrying.`
      } else continue
      if (request.timer !== null) clearTimeout(request.timer)
      attempts.current.delete(id)
      notify(id, notice.createdAt, message)
      // A create confirmation normally switches tabs and hides the source banner.
      if (confirmed?.[requestId] && activeSessionId === confirmed[requestId]) {
        useConnectionStore.getState().addInfoNotification(message)
      }
    }
  }, [sessions, activeSessionId, confirmed, failures, feedback, serverId, notify])

  function start(id: string) {
    const state = useConnectionStore.getState()
    if (state.activeServerId !== serverId || state.activeSessionId !== id || activeSessionId !== id ||
        attempts.current.get(id)?.timer != null) return
    const session = state.sessions.find(s => s.sessionId === id)
    if (!session?.stdinForwardingDisabled || session.createdAt !== active?.createdAt) return
    const { cwd, worktree } = target(session)
    if (!cwd) return
    const { createdAt } = session
    // A retry supersedes even a timed-out attempt whose reply is still due.
    attempts.current.delete(id)

    // Put the distinguishing part first, even when the title gets truncated.
    let prefix: string
    do { prefix = `New ${++sequence.current} — ` }
    while (state.sessions.some(s => s.name.startsWith(prefix)))
    const name = utf16Prefix(prefix + (session.name.trim() || 'Session'), SESSION_NAME_MAX_LENGTH).trimEnd()
    const connection = session.agentConnection
    const requestId = state.createSession({
      name, cwd, worktree, provider: session.provider,
      connectionId: connection?.provenance?.source === 'configured' ? connection.id : undefined,
      model: session.model || undefined, permissionMode: session.permissionMode || undefined,
      codexSandbox: session.codexSandbox,
    })
    if (!requestId) {
      notify(id, createdAt, 'Could not send the request. Check your connection and try again.')
      return
    }

    // A send only gives us a request ID. Lock synchronously, including across
    // tab changes, without taking over the ordinary create dialog's pinned ID.
    const timer = setTimeout(() => {
      if (attempts.current.get(id)?.requestId !== requestId) return
      // Release the button, but still accept an exact reply for this attempt.
      // Drop the legacy roster snapshot when its observation window ends.
      attempts.current.set(id, { requestId, name, timer: null })
      notify(id, createdAt, `No confirmation for “${name}”. Check the session list before retrying.`)
    }, 15_000)
    attempts.current.set(id, {
      requestId, name, timer,
      previousIds: state.serverCapabilities?.createRequestIdV1 ? undefined : new Set(state.sessions.map(s => s.sessionId)),
    })
    notify(id, createdAt, `Waiting for the server to confirm “${name}”…`, true)
  }

  return {
    visible: !!active?.stdinForwardingDisabled,
    sessionId: activeSessionId,
    onRestart: start,
    worktree: destination?.worktree,
    docker: destination?.docker,
    unavailable: destination?.unavailable,
    pending: status?.waiting,
    feedback: status?.message,
  }
}
