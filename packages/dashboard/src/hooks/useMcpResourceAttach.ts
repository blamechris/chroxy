/**
 * Choosing an MCP resource in the composer's `@`-picker attaches its text (#6975).
 *
 * `attach(resource)` asks the daemon for the resource (through the store's
 * `requestMcpResourceRead`) and keeps it as a pending entry of the session the
 * person is in, which the composer shows as a cancellable "fetching" chip and
 * which pauses Send. The answer settles exactly one entry:
 *
 *   - text: stashed in the composer of the session the request was made for, as a
 *     labelled block (see lib/mcp-resource-attachment.ts), even when the person has
 *     moved to another session meanwhile. It never lands in another session's
 *     composer, and not at all when that session has closed;
 *   - a refusal, a deadline or a closed connection: one visible error, and the
 *     composer is left as it was: nothing is typed into the message.
 *
 * Cancelling an entry (or closing its session) forgets the wait, so a late answer
 * is dropped by the store and reaches nothing.
 *
 * The composer's storage is the caller's: this hook only asks it how much the
 * draft already holds and hands it the finished block.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MCPResourceItem } from '../store/types'
import type { McpResourceReadOutcome } from '../store/mcp-resource-reads'
import {
  buildMcpResourceBlock,
  describeMcpResourceFailure,
  mcpResourceLabel,
} from '../lib/mcp-resource-attachment'
import { looksSecretShaped } from '../lib/terminal-excerpt'

export interface PendingMcpResource {
  /** The request id: also the key the chip is cancelled by. */
  id: string
  label: string
  server: string
  uri: string
}

export interface McpResourceBlockInput {
  content: string
  label: string
  source: 'mcp-resource'
  secretWarning?: boolean
}

export interface UseMcpResourceAttachDeps {
  /** The session the composer is showing now (for the pending chips and the Send pause). */
  shownSessionId: string | null
  /** The session the person is in at this moment; read when an answer arrives. */
  getActiveSessionId: () => string | null
  sessionExists: (sessionId: string) => boolean
  /** Characters the session's draft already expands to (markers expanded), for the message cap. */
  composerUsedChars: (sessionId: string) => number
  stashBlock: (sessionId: string, block: McpResourceBlockInput, targetIsActive: boolean) => void
  request: (
    args: { server: string; uri: string },
    onSettled: (outcome: McpResourceReadOutcome) => void,
  ) => { requestId: string; sessionId: string } | null
  cancelRequest: (requestId: string) => void
  notifyError: (message: string) => void
}

export interface McpResourceAttach {
  /** The active session's reads in flight. */
  pending: PendingMcpResource[]
  attach: (resource: MCPResourceItem) => void
  cancel: (requestId: string) => void
  /** Forget a session's reads (it closed, or its composer was reset). */
  discardSession: (sessionId: string) => void
}

const NONE: PendingMcpResource[] = []

export function useMcpResourceAttach(deps: UseMcpResourceAttachDeps): McpResourceAttach {
  const depsRef = useRef(deps)
  depsRef.current = deps
  const pendingRef = useRef<Map<string, PendingMcpResource[]>>(new Map())
  const [, setVersion] = useState(0)
  const bump = () => setVersion(v => v + 1)

  const remove = useCallback((sessionId: string, id: string): boolean => {
    const list = pendingRef.current.get(sessionId)
    if (!list || !list.some(p => p.id === id)) return false
    const next = list.filter(p => p.id !== id)
    if (next.length > 0) pendingRef.current.set(sessionId, next)
    else pendingRef.current.delete(sessionId)
    bump()
    return true
  }, [])

  const settle = useCallback((sessionId: string, id: string, resource: MCPResourceItem, outcome: McpResourceReadOutcome) => {
    if (!remove(sessionId, id)) return
    const d = depsRef.current
    const label = mcpResourceLabel(resource.server, resource.name, resource.uri)
    if (!outcome.ok) {
      d.notifyError(describeMcpResourceFailure(label, outcome.error))
      return
    }
    // The session closed while the request was out: there is no composer to put it in.
    if (!d.sessionExists(sessionId)) return
    const built = buildMcpResourceBlock({
      server: resource.server,
      name: resource.name,
      uri: resource.uri,
      text: outcome.text,
      mimeType: outcome.mimeType,
      omittedBinaryParts: outcome.omittedBinaryParts,
      usedChars: d.composerUsedChars(sessionId),
    })
    if (!built.ok) {
      d.notifyError(describeMcpResourceFailure(label, built.reason))
      return
    }
    d.stashBlock(
      sessionId,
      {
        content: built.content,
        label: built.label,
        source: 'mcp-resource',
        ...(looksSecretShaped(outcome.text) ? { secretWarning: true } : {}),
      },
      sessionId === d.getActiveSessionId(),
    )
  }, [remove])

  const attach = useCallback((resource: MCPResourceItem) => {
    const d = depsRef.current
    const sessionId = d.getActiveSessionId()
    const label = mcpResourceLabel(resource.server, resource.name, resource.uri)
    if (!sessionId) {
      d.notifyError(describeMcpResourceFailure(label, 'There is no open session.'))
      return
    }
    // The same resource is already on its way for this session: one fetch, one chip.
    if ((pendingRef.current.get(sessionId) ?? NONE).some(p => p.server === resource.server && p.uri === resource.uri)) return
    const holder = { id: '' }
    const started = d.request({ server: resource.server, uri: resource.uri }, outcome => settle(sessionId, holder.id, resource, outcome))
    if (!started) {
      d.notifyError(describeMcpResourceFailure(label, 'Not connected.'))
      return
    }
    holder.id = started.requestId
    const entry: PendingMcpResource = { id: started.requestId, label, server: resource.server, uri: resource.uri }
    pendingRef.current.set(sessionId, [...(pendingRef.current.get(sessionId) ?? NONE), entry])
    bump()
  }, [settle])

  const cancel = useCallback((requestId: string) => {
    for (const [sessionId, list] of pendingRef.current) {
      if (list.some(p => p.id === requestId)) {
        depsRef.current.cancelRequest(requestId)
        remove(sessionId, requestId)
        return
      }
    }
  }, [remove])

  const discardSession = useCallback((sessionId: string) => {
    const list = pendingRef.current.get(sessionId)
    if (!list) return
    for (const p of list) depsRef.current.cancelRequest(p.id)
    pendingRef.current.delete(sessionId)
    bump()
  }, [])

  // Unmounting forgets every wait this component still holds, so a late reply
  // neither settles into a dead hook nor leaves a registration behind.
  useEffect(() => () => {
    for (const list of pendingRef.current.values()) {
      for (const p of list) depsRef.current.cancelRequest(p.id)
    }
    pendingRef.current.clear()
  }, [])

  const active = deps.shownSessionId
  return {
    pending: (active && pendingRef.current.get(active)) || NONE,
    attach,
    cancel,
    discardSession,
  }
}
