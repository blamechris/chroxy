/**
 * AgentDetailDialog (#6777) — one custom agent's definition: where it comes from,
 * its description, the tools it may use, its model and its system prompt.
 *
 * Opened from the Agents tab's "Details" button. It asks the daemon for the
 * definition (`get_agent_detail`) when it opens and shows what comes back in the
 * store's `agentDetail`, which only ever holds the reply to the latest request, so
 * a reply for another agent, a closed dialog or another session never shows here.
 * Everything from the file is rendered as text, never as markup.
 *
 * Built on the shared Modal: focus moves in, Escape closes, focus goes back to the
 * Details button. An unanswered request ends in an error with Retry; with no
 * connection the dialog says so and offers no Retry (the request goes out again
 * when the connection returns).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useConnectionStore } from '../store/connection'
import type { AgentDetailSource } from '../store/types'
import { writeText } from '../utils/clipboard'
import { Modal } from './Modal'

/** How long a request may go unanswered before the dialog says it failed. */
export const AGENT_DETAIL_TIMEOUT_MS = 8000

const SOURCE_LABEL: Record<AgentDetailSource, string> = { project: 'Project agent', user: 'Your agent' }

export interface AgentDetailDialogProps {
  name: string
  source: AgentDetailSource
  onClose: () => void
  /** Put `@name ` into the active session's composer. */
  onMention?: (name: string) => void
}

type CopyState = 'idle' | 'copied' | 'failed'

export function AgentDetailDialog({ name, source, onClose, onMention }: AgentDetailDialogProps) {
  const connected = useConnectionStore(s => s.connectionPhase === 'connected')
  const activeSessionId = useConnectionStore(s => s.activeSessionId)
  const state = useConnectionStore(s => s.agentDetail)
  const requestAgentDetail = useConnectionStore(s => s.requestAgentDetail)
  const clearAgentDetail = useConnectionStore(s => s.clearAgentDetail)

  const [attempt, setAttempt] = useState(0)
  const [timedOut, setTimedOut] = useState(false)
  const [copy, setCopy] = useState<CopyState>('idle')
  const openedFor = useRef(activeSessionId)

  // Ask when opened, when the connection returns and on Retry.
  useEffect(() => {
    if (!connected) return
    setTimedOut(false)
    requestAgentDetail(name, source)
    const timer = setTimeout(() => setTimedOut(true), AGENT_DETAIL_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [name, source, connected, attempt, requestAgentDetail])

  // Forget the request when the dialog goes away, so a late reply lands nowhere.
  useEffect(() => () => clearAgentDetail(), [clearAgentDetail])

  // The agent belongs to the session it was opened from: a switch closes the dialog.
  useEffect(() => {
    if (activeSessionId !== openedFor.current) onClose()
  }, [activeSessionId, onClose])

  const retry = useCallback(() => setAttempt(n => n + 1), [])

  // Only a state that is for THIS agent counts; anything else is still loading.
  const mine = state && state.name === name && state.source === source ? state : null
  const status: 'offline' | 'loading' | 'failed' | 'loaded' = !connected
    ? 'offline'
    : mine?.status === 'failed' || (timedOut && mine?.status !== 'loaded')
      ? 'failed'
      : mine?.status === 'loaded' && mine.detail ? 'loaded' : 'loading'
  const detail = status === 'loaded' ? mine?.detail : undefined

  const mention = useCallback(() => {
    // Close first and let the dialog unmount (which hands focus back to the button),
    // THEN mention, so the composer keeps the focus the mention gives it.
    flushSync(() => onClose())
    onMention?.(name)
  }, [onClose, onMention, name])

  const onCopy = useCallback(() => {
    if (!detail) return
    void writeText(detail.body).then(ok => setCopy(ok ? 'copied' : 'failed'))
  }, [detail])

  return (
    <Modal open onClose={onClose} title={name} maxWidth="640px" contentClassName="agent-detail-dialog">
      <div className="agent-detail" data-testid="agent-detail">
        <div className="agent-detail-source" data-testid="agent-detail-source">{SOURCE_LABEL[source]}</div>
        {status === 'loading' && (
          <div className="agent-detail-note" data-testid="agent-detail-loading" role="status">Loading…</div>
        )}
        {status === 'offline' && (
          <div className="agent-detail-note" data-testid="agent-detail-offline" role="status">
            Not connected. The details load when the connection returns.
          </div>
        )}
        {status === 'failed' && (
          <div className="agent-detail-note" data-testid="agent-detail-failed" role="alert">
            <span>
              {mine?.error === 'not_found'
                ? 'This agent is no longer in the list.'
                : 'Could not load this agent.'}
            </span>
            <button type="button" className="agent-detail-button" data-testid="agent-detail-retry" onClick={retry}>
              Retry
            </button>
          </div>
        )}
        {detail && (
          <dl className="agent-detail-fields">
            <dt>Description</dt>
            <dd data-testid="agent-detail-description">{detail.description || 'No description.'}</dd>
            <dt>Tools</dt>
            <dd data-testid="agent-detail-tools">
              {detail.tools
                ? (
                  <ul className="agent-detail-tools">
                    {detail.tools.map((tool, i) => <li key={`${i}:${tool}`}>{tool}</li>)}
                  </ul>
                )
                : 'Inherits every tool.'}
            </dd>
            <dt>Model</dt>
            <dd data-testid="agent-detail-model">{detail.model ?? "Inherits the session's model."}</dd>
            <dt>System prompt</dt>
            <dd>
              <pre
                className="agent-detail-body"
                data-testid="agent-detail-body"
                tabIndex={0}
                aria-label="System prompt"
              >{detail.body}</pre>
              {detail.truncated && (
                <div className="agent-detail-note" data-testid="agent-detail-truncated">
                  The system prompt is longer than this; only the start is shown.
                </div>
              )}
            </dd>
          </dl>
        )}
        <div className="agent-detail-actions">
          {detail && (
            <button type="button" className="agent-detail-button" data-testid="agent-detail-copy" onClick={onCopy}>
              {copy === 'copied' ? 'Copied' : 'Copy'}
            </button>
          )}
          <span className="sr-only" role="status" aria-live="polite">
            {copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Could not copy' : ''}
          </span>
          {copy === 'failed' && <span className="agent-detail-note" data-testid="agent-detail-copy-failed">Could not copy.</span>}
          {onMention && (
            <button type="button" className="agent-detail-button" data-testid="agent-detail-mention" onClick={mention}>
              Mention
            </button>
          )}
          <button type="button" className="agent-detail-button" data-testid="agent-detail-close" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  )
}
