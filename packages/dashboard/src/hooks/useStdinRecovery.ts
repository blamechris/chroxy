import { useEffect, useRef, useState } from 'react'
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol'
import { utf16Prefix, type SessionInfo } from '@chroxy/store-core'
import { useConnectionStore } from '../store/connection'
import type { CreateFailure } from '../store/create-failure'
import { MANAGED_WORKTREE_RE } from '../utils/sidebarResumable'

type Pending = {
  requestId: string
  name: string
  previousIds?: Set<string>
  timer: ReturnType<typeof setTimeout>
}

function target(session: SessionInfo & { isolation?: string }) {
  // The roster gives us the isolation label, but no environment ID or
  // sandbox configuration. Never silently turn these into ordinary creates.
  const worktree = !!(session.worktree || session.isolation === 'worktree' || session.repoCwd)
  const cwd = worktree ? session.repoCwd : session.cwd
  const host = session.agentConnection?.execution?.host
  if (!session.provider?.trim() || session.provider.startsWith('docker-') || session.capabilities?.containerized ||
      host === 'container' || host === 'remote' ||
      (session.isolation && !['worktree', 'none'].includes(session.isolation))) {
    return { worktree, unavailable: 'The original environment settings are unavailable. Use New Session to review the folder and isolation options.' }
  }
  if (!cwd?.trim() || cwd !== cwd.trim() || MANAGED_WORKTREE_RE.test(cwd) ||
      (worktree && cwd.replace(/[\\/]+$/, '') === session.cwd?.replace(/[\\/]+$/, ''))) {
    return { worktree, unavailable: 'The original folder is unavailable. Use New Session to choose a folder.' }
  }
  return { worktree, cwd }
}

/** Recovery only creates. Closing the original always requires a separate user action. */
export function useStdinRecovery(
  sessions: SessionInfo[], activeSessionId: string | null,
  confirmed: Record<string, string>, failures: CreateFailure[],
) {
  const serverId = useConnectionStore(s => s.activeServerId)
  const pending = useRef(new Map<string, Pending>())
  const sequence = useRef(0)
  const [feedback, setFeedback] = useState(() => new Map<string, { message: string; waiting: boolean }>())
  const active = sessions.find(s => s.sessionId === activeSessionId)
  const destination = active?.stdinForwardingDisabled ? target(active) : undefined
  const status = active && feedback.get(active.sessionId)

  function notify(id: string, message: string, waiting = false) {
    setFeedback(prev => new Map(prev).set(id, { message, waiting }))
  }

  useEffect(() => {
    const requests = pending.current
    setFeedback(prev => prev.size ? new Map() : prev)
    return () => {
      for (const request of requests.values()) clearTimeout(request.timer)
      requests.clear()
    }
  }, [serverId])

  useEffect(() => {
    for (const id of feedback.keys()) {
      const request = pending.current.get(id)
      if (!sessions.some(s => s.sessionId === id && s.stdinForwardingDisabled)) {
        if (request) clearTimeout(request.timer)
        pending.current.delete(id)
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
      clearTimeout(request.timer)
      pending.current.delete(id)
      notify(id, message)
      // A create confirmation normally switches tabs and hides the source banner.
      if (confirmed?.[requestId] && activeSessionId === confirmed[requestId]) {
        useConnectionStore.getState().addInfoNotification(message)
      }
    }
  }, [sessions, activeSessionId, confirmed, failures, feedback])

  function start(id: string) {
    const state = useConnectionStore.getState()
    if (state.activeServerId !== serverId || state.activeSessionId !== id || pending.current.has(id)) return
    const session = state.sessions.find(s => s.sessionId === id)
    if (!session?.stdinForwardingDisabled) return
    const { cwd, worktree } = target(session)
    if (!cwd) return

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
      notify(id, 'Could not send the request. Check your connection and try again.')
      return
    }

    // A send only gives us a request ID. Lock synchronously, including across
    // tab changes, without taking over the ordinary create dialog's pinned ID.
    const timer = setTimeout(() => {
      if (pending.current.get(id)?.requestId !== requestId) return
      pending.current.delete(id)
      notify(id, `No confirmation for “${name}”. Check the session list before retrying.`)
    }, 15_000)
    pending.current.set(id, {
      requestId, name, timer,
      previousIds: state.serverCapabilities?.createRequestIdV1 ? undefined : new Set(state.sessions.map(s => s.sessionId)),
    })
    notify(id, `Waiting for the server to confirm “${name}”…`, true)
  }

  return {
    visible: !!active?.stdinForwardingDisabled,
    sessionId: activeSessionId,
    onRestart: start,
    worktree: destination?.worktree,
    unavailable: destination?.unavailable,
    pending: status?.waiting,
    feedback: status?.message,
  }
}
