/**
 * #6975 — choosing an MCP resource attaches its text to the composer of the
 * session it was chosen in. The composer here is a small stand-in with the same
 * contract App has (per-session draft + blocks, markers expanded at send), so the
 * test can say what would be sent to the model.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'
import { formatPasteMarker, expandPasteMarkers } from '@chroxy/store-core'
import { useMcpResourceAttach, type McpResourceBlockInput } from './useMcpResourceAttach'
import type { McpResourceReadOutcome } from '../store/mcp-resource-reads'
import { MCP_RESOURCE_TEXT_MAX_CHARS } from '../lib/mcp-resource-attachment'

const NOTES = { uri: 'file:///notes.md', name: 'Notes', server: 'stub' }
const USERS = { uri: 'db://users', name: 'Users', server: 'stub' }

function setup(initial: { active: string | null; sessions: string[]; connected?: boolean }) {
  let active = initial.active
  const sessions = new Set(initial.sessions)
  const drafts = new Map<string, string>()
  const blocks = new Map<string, Array<{ id: number; content: string; label: string }>>()
  const requests: Array<{ requestId: string; sessionId: string; server: string; uri: string; settle: (o: McpResourceReadOutcome) => void }> = []
  const cancelled: string[] = []
  const errors: string[] = []
  let n = 0

  const deps = () => ({
    shownSessionId: active,
    getActiveSessionId: () => active,
    sessionExists: (id: string) => sessions.has(id),
    // Like App: the draft with its block markers expanded, which is what would be sent.
    composerUsedChars: (id: string) => expandPasteMarkers(drafts.get(id) ?? '', new Map((blocks.get(id) ?? []).map(b => [b.id, b.content]))).length,
    stashBlock: (id: string, block: McpResourceBlockInput, _isActive: boolean) => {
      const list = blocks.get(id) ?? []
      const next = { id: list.length + 1, content: block.content, label: block.label }
      blocks.set(id, [...list, next])
      drafts.set(id, `${drafts.get(id) ?? ''}${formatPasteMarker(next.id, block.content)}`)
    },
    request: (args: { server: string; uri: string }, settle: (o: McpResourceReadOutcome) => void) => {
      if (initial.connected === false || !active) return null
      const requestId = `req-${++n}`
      requests.push({ requestId, sessionId: active, ...args, settle })
      return { requestId, sessionId: active }
    },
    cancelRequest: (id: string) => { cancelled.push(id) },
    notifyError: (m: string) => { errors.push(m) },
  })
  const view = renderHook(() => useMcpResourceAttach(deps()))
  const sent = (id: string) => expandPasteMarkers(drafts.get(id) ?? '', new Map((blocks.get(id) ?? []).map(b => [b.id, b.content])))
  return {
    view, requests, cancelled, errors, drafts, blocks, sent,
    setActive: (id: string | null) => { active = id; view.rerender() },
    closeSession: (id: string) => { sessions.delete(id) },
  }
}

const ok = (text: string, extra: Partial<Extract<McpResourceReadOutcome, { ok: true }>> = {}): McpResourceReadOutcome => ({ ok: true, text, omittedBinaryParts: 0, ...extra })

describe('useMcpResourceAttach', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('choosing a resource asks for it by server and URI and shows it as pending', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => t.view.result.current.attach(NOTES))
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]).toMatchObject({ sessionId: 's1', server: 'stub', uri: 'file:///notes.md' })
    expect(t.view.result.current.pending).toEqual([{ id: 'req-1', label: 'stub · Notes', server: 'stub', uri: 'file:///notes.md' }])
    expect(t.blocks.size).toBe(0)
    expect(t.drafts.size).toBe(0)
  })

  it('the reply is attached as a block and the model receives its text with the source line', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => t.view.result.current.attach(NOTES))
    act(() => t.requests[0]!.settle(ok('# Notes\nbuy milk', { mimeType: 'text/markdown' })))
    expect(t.view.result.current.pending).toEqual([])
    expect(t.errors).toEqual([])
    expect(t.blocks.get('s1')).toHaveLength(1)
    expect(t.blocks.get('s1')![0]!.label).toBe('stub · Notes')
    expect(t.sent('s1')).toBe('[MCP resource "Notes" from server "stub" (file:///notes.md, text/markdown)]\n# Notes\nbuy milk')
  })

  it('a refusal shows one error naming the resource and attaches nothing', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => t.view.result.current.attach(NOTES))
    act(() => t.requests[0]!.settle({ ok: false, error: 'This is a binary resource and cannot be attached.', code: 'binary' }))
    expect(t.errors).toEqual(['Could not attach MCP resource stub · Notes: This is a binary resource and cannot be attached.'])
    expect(t.blocks.size).toBe(0)
    expect(t.drafts.size).toBe(0)
    expect(t.view.result.current.pending).toEqual([])
  })

  it('with no open connection nothing is sent, an error shows, and nothing waits', () => {
    const t = setup({ active: 's1', sessions: ['s1'], connected: false })
    act(() => t.view.result.current.attach(NOTES))
    expect(t.errors).toHaveLength(1)
    expect(t.errors[0]).toContain('Not connected')
    expect(t.view.result.current.pending).toEqual([])
  })

  it('cancelling the pending chip forgets the wait: the late reply attaches nothing', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => t.view.result.current.attach(NOTES))
    act(() => t.view.result.current.cancel('req-1'))
    expect(t.cancelled).toEqual(['req-1'])
    expect(t.view.result.current.pending).toEqual([])
    // The store drops a cancelled wait's reply; even if one reached the callback, nothing is pending to settle.
    act(() => t.requests[0]!.settle(ok('late')))
    expect(t.blocks.size).toBe(0)
    expect(t.errors).toEqual([])
  })

  it('a reply that arrives after the person switched sessions lands in the session it was chosen in, never the one showing', () => {
    const t = setup({ active: 's1', sessions: ['s1', 's2'] })
    act(() => t.view.result.current.attach(NOTES))
    t.setActive('s2')
    expect(t.view.result.current.pending).toEqual([])
    act(() => t.requests[0]!.settle(ok('notes body')))
    expect(t.blocks.get('s2')).toBeUndefined()
    expect(t.drafts.get('s2')).toBeUndefined()
    expect(t.sent('s1')).toContain('notes body')
    t.setActive('s1')
    expect(t.view.result.current.pending).toEqual([])
  })

  it('pending chips belong to their session: switching away hides them, switching back shows them', () => {
    const t = setup({ active: 's1', sessions: ['s1', 's2'] })
    act(() => t.view.result.current.attach(NOTES))
    t.setActive('s2')
    expect(t.view.result.current.pending).toEqual([])
    t.setActive('s1')
    expect(t.view.result.current.pending.map(p => p.id)).toEqual(['req-1'])
  })

  it('a reply for a session that has closed attaches nothing and shows no error', () => {
    const t = setup({ active: 's1', sessions: ['s1', 's2'] })
    act(() => t.view.result.current.attach(NOTES))
    t.setActive('s2')
    t.closeSession('s1')
    act(() => t.requests[0]!.settle(ok('orphan')))
    expect(t.blocks.size).toBe(0)
    expect(t.errors).toEqual([])
  })

  it('discarding a session cancels its waits', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => { t.view.result.current.attach(NOTES); t.view.result.current.attach(USERS) })
    act(() => t.view.result.current.discardSession('s1'))
    expect(t.cancelled).toEqual(['req-1', 'req-2'])
    expect(t.view.result.current.pending).toEqual([])
  })

  it('choosing the same resource twice while it is on its way sends one request', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => { t.view.result.current.attach(NOTES); t.view.result.current.attach(NOTES) })
    expect(t.requests).toHaveLength(1)
    expect(t.view.result.current.pending).toHaveLength(1)
  })

  it('two resources can be fetched at once and each reply settles its own chip', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => { t.view.result.current.attach(NOTES); t.view.result.current.attach(USERS) })
    act(() => t.requests[1]!.settle(ok('users body')))
    expect(t.view.result.current.pending.map(p => p.label)).toEqual(['stub · Notes'])
    act(() => t.requests[0]!.settle(ok('notes body')))
    expect(t.view.result.current.pending).toEqual([])
    expect(t.sent('s1')).toContain('users body')
    expect(t.sent('s1')).toContain('notes body')
  })

  it('text the message cannot carry on top of the draft is refused with an error and attaches nothing', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    t.drafts.set('s1', 'x'.repeat(95_000))
    act(() => t.view.result.current.attach(NOTES))
    act(() => t.requests[0]!.settle(ok('y'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS - 1))))
    expect(t.errors).toHaveLength(1)
    expect(t.errors[0]).toContain('too large to send')
    expect(t.blocks.size).toBe(0)
  })

  it('there is no session to attach to: an error, no request', () => {
    const t = setup({ active: null, sessions: [] })
    act(() => t.view.result.current.attach(NOTES))
    expect(t.requests).toEqual([])
    expect(t.errors).toHaveLength(1)
  })

  it('unmounting cancels this hook\'s pending waits', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => { t.view.result.current.attach(NOTES); t.view.result.current.attach(USERS) })
    t.view.unmount()
    expect(t.cancelled.sort()).toEqual(['req-1', 'req-2'])
  })

  it('counts the draft with its blocks expanded: an earlier attachment leaves less room', () => {
    const t = setup({ active: 's1', sessions: ['s1'] })
    act(() => t.view.result.current.attach(NOTES))
    act(() => t.requests[0]!.settle(ok('a'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS - 200))))
    act(() => t.view.result.current.attach(USERS))
    act(() => t.requests[1]!.settle(ok('b'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS - 200))))
    expect(t.blocks.get('s1')).toHaveLength(2)
    act(() => t.view.result.current.attach({ ...NOTES, uri: 'file:///c.md', name: 'C' }))
    act(() => t.requests[2]!.settle(ok('c'.repeat(1_000))))
    expect(t.errors).toHaveLength(1)
    expect(t.blocks.get('s1')).toHaveLength(2)
  })
})
