/**
 * SidebarAgentsView (#6777) — the project's and the user's custom agents
 * (`.claude/agents/*.md`) in the sidebar panel slot.
 *
 * Custom agents belong to the active session's project directory, so the list
 * lives with the other per-session views (Tokens, MCP) rather than in the global
 * settings page, and it is visible while composing. Clicking a row (or pressing
 * Enter / Space on it) only puts `@name ` into the composer; it never sends. Each
 * row's second control, "Details", opens a dialog with the agent's definition
 * (tools, model, system prompt; AgentDetailDialog).
 *
 * The store keeps one flat `customAgents` list that is replaced by each
 * `agent_list` reply and is NOT cleared when the active session changes, so it
 * can still describe the previous project. This view therefore asks again when
 * it is shown and whenever the active session changes, and shows no rows until
 * the reply to that request has replaced the list (every reply is a new array).
 * A request that goes unanswered ends in an error with Retry, not in a spinner.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CustomAgent } from '@chroxy/store-core'
import { useConnectionStore } from '../store/connection'
import { groupCustomAgents } from '../lib/agent-mention'
import { AgentDetailDialog } from './AgentDetailDialog'

/** How long a request may go unanswered before the view says it failed. */
export const AGENTS_LOAD_TIMEOUT_MS = 8000

type LoadStatus = 'loading' | 'loaded' | 'failed'
/** The status belongs to the session it was reached for. */
interface LoadState { status: LoadStatus; sessionId: string | null }

export interface SidebarAgentsViewProps {
  /** Put `@name ` into the active session's composer. */
  onMention?: (name: string) => void
}

export function SidebarAgentsView({ onMention }: SidebarAgentsViewProps) {
  const customAgents = useConnectionStore(s => s.customAgents)
  const activeSessionId = useConnectionStore(s => s.activeSessionId)
  const connected = useConnectionStore(s => s.connectionPhase === 'connected')
  const fetchCustomAgents = useConnectionStore(s => s.fetchCustomAgents)

  const [load, setLoad] = useState<LoadState>({ status: 'loading', sessionId: activeSessionId })
  // The list as it was when the current request went out: a reply is whatever
  // replaces it. Held in a ref so the reply check does not re-run the request.
  const baselineRef = useRef<CustomAgent[]>(customAgents)
  const listRef = useRef(customAgents)
  listRef.current = customAgents
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!connected) return
    setLoad({ status: 'loading', sessionId: activeSessionId })
    baselineRef.current = listRef.current
    fetchCustomAgents()
    const timer = setTimeout(() => {
      setLoad(prev => (prev.status === 'loading' ? { ...prev, status: 'failed' } : prev))
    }, AGENTS_LOAD_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [activeSessionId, connected, attempt, fetchCustomAgents])

  // A reply to the current request, even one that lands after the timeout.
  useEffect(() => {
    if (!connected || customAgents === baselineRef.current) return
    setLoad(prev => (prev.status === 'loaded' && prev.sessionId === activeSessionId
      ? prev
      : { status: 'loaded', sessionId: activeSessionId }))
  }, [customAgents, connected, activeSessionId])

  // A connection that returns starts a new load. Reset during render (not in the
  // effect above) so no frame shows the list of the connection that went away.
  const [wasConnected, setWasConnected] = useState(connected)
  if (wasConnected !== connected) {
    setWasConnected(connected)
    if (connected) setLoad({ status: 'loading', sessionId: activeSessionId })
  }

  // Derived at render, so the first frame after a session change (before the
  // effects above run) already shows no rows from the previous project.
  const status: LoadStatus | 'offline' = !connected
    ? 'offline'
    : load.sessionId === activeSessionId ? load.status : 'loading'

  const retry = useCallback(() => setAttempt(n => n + 1), [])
  // The agent whose Details dialog is open. It belongs to the session it was opened
  // from: a switch to another session drops it here as well as in the dialog.
  const [detailOf, setDetailOf] = useState<{ name: string; source: 'project' | 'user'; sessionId: string | null } | null>(null)
  const closeDetail = useCallback(() => setDetailOf(null), [])
  // A selection made in another session is forgotten, not merely hidden: coming back
  // to that session must not bring the dialog (and its request) back by itself.
  // Reset during render so no frame shows it.
  if (detailOf !== null && detailOf.sessionId !== activeSessionId) setDetailOf(null)
  const detailOpen = detailOf !== null && detailOf.sessionId === activeSessionId
  const groups = useMemo(() => groupCustomAgents(customAgents), [customAgents])

  return (
    <div className="sidebar-agents-view" data-testid="sidebar-agents-view">
      <h3 className="sidebar-agents-view-title">Custom agents</h3>
      {status === 'loading' && (
        <div className="sidebar-agents-view-note" data-testid="sidebar-agents-view-loading" role="status">
          Loading…
        </div>
      )}
      {status === 'offline' && (
        <div className="sidebar-agents-view-note" data-testid="sidebar-agents-view-offline" role="status">
          Not connected. The list reloads when the connection returns.
        </div>
      )}
      {status === 'failed' && (
        <div className="sidebar-agents-view-note" data-testid="sidebar-agents-view-failed" role="alert">
          <span>Could not load custom agents.</span>
          <button
            type="button"
            className="sidebar-agents-view-retry"
            data-testid="sidebar-agents-view-retry"
            onClick={retry}
          >
            Retry
          </button>
        </div>
      )}
      {status === 'loaded' && groups.length === 0 && (
        <div className="sidebar-agents-view-note" data-testid="sidebar-agents-view-empty">
          No custom agents. Add a Markdown file under .claude/agents in the project or in your home folder.
        </div>
      )}
      {status === 'loaded' && groups.map(group => (
        <ul
          key={group.source}
          className="sidebar-agents-view-list"
          data-testid={`sidebar-agents-view-group-${group.source}`}
          aria-label={`${group.label} agents`}
        >
          {group.agents.map(agent => (
            <li key={`${group.source}:${agent.name}`} className="sidebar-agents-view-item">
              <button
                type="button"
                className="sidebar-agents-view-row"
                data-testid={`sidebar-agents-view-row-${group.source}-${agent.name}`}
                aria-label={`Mention ${agent.name} in the message`}
                onClick={() => onMention?.(agent.name)}
              >
                <span className="sidebar-agents-view-row-head">
                  <span className="sidebar-agents-view-name">{agent.name}</span>
                  <span className="sidebar-agents-view-source">{group.label}</span>
                </span>
                {agent.description ? (
                  <span className="sidebar-agents-view-desc">{agent.description}</span>
                ) : null}
              </button>
              <button
                type="button"
                className="sidebar-agents-view-details"
                data-testid={`sidebar-agents-view-details-${group.source}-${agent.name}`}
                aria-label={`Details of ${agent.name}`}
                onClick={() => setDetailOf({ name: agent.name, source: group.source, sessionId: activeSessionId })}
              >
                Details
              </button>
            </li>
          ))}
        </ul>
      ))}
      {detailOpen && detailOf && (
        <AgentDetailDialog name={detailOf.name} source={detailOf.source} onClose={closeDetail} onMention={onMention} />
      )}
    </div>
  )
}
