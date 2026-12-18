import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  registerMcpResourceRead,
  cancelMcpResourceRead,
  clearMcpResourceReads,
  settleMcpResourceRead,
  pendingMcpResourceReadCount,
  MCP_RESOURCE_READ_DEADLINE_MS,
  type McpResourceReadOutcome,
} from './mcp-resource-reads'

const OK: McpResourceReadOutcome = { ok: true, text: 't', omittedBinaryParts: 0 }

describe('mcp resource read routing (#6975)', () => {
  beforeEach(() => { vi.useFakeTimers(); clearMcpResourceReads() })
  afterEach(() => { clearMcpResourceReads(); vi.useRealTimers() })

  it('settles the registered wait once, then forgets it', () => {
    const cb = vi.fn()
    registerMcpResourceRead('r1', 's1', cb)
    expect(settleMcpResourceRead('r1', 's1', OK)).toBe(true)
    expect(settleMcpResourceRead('r1', 's1', OK)).toBe(false)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith(OK)
    expect(pendingMcpResourceReadCount()).toBe(0)
  })

  it('drops a reply nobody is waiting for', () => {
    expect(settleMcpResourceRead('nope', 's1', OK)).toBe(false)
  })

  it('drops a reply that names another session and keeps waiting for its own answer', () => {
    const cb = vi.fn()
    registerMcpResourceRead('r1', 's1', cb)
    expect(settleMcpResourceRead('r1', 's2', OK)).toBe(false)
    expect(cb).not.toHaveBeenCalled()
    expect(pendingMcpResourceReadCount()).toBe(1)
    expect(settleMcpResourceRead('r1', undefined, OK)).toBe(true)
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('a cancelled wait is never settled, by a late reply or by the deadline', () => {
    const cb = vi.fn()
    registerMcpResourceRead('r1', 's1', cb)
    cancelMcpResourceRead('r1')
    expect(settleMcpResourceRead('r1', 's1', OK)).toBe(false)
    vi.advanceTimersByTime(MCP_RESOURCE_READ_DEADLINE_MS * 2)
    expect(cb).not.toHaveBeenCalled()
    expect(pendingMcpResourceReadCount()).toBe(0)
  })

  it('a daemon that never answers is settled by the deadline with a refusal', () => {
    const cb = vi.fn()
    registerMcpResourceRead('r1', 's1', cb)
    vi.advanceTimersByTime(MCP_RESOURCE_READ_DEADLINE_MS - 1)
    expect(cb).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb.mock.calls[0]![0]).toMatchObject({ ok: false, code: 'timeout' })
    expect(pendingMcpResourceReadCount()).toBe(0)
  })

  it('clearing settles every wait as refused (the connection is gone)', () => {
    const a = vi.fn()
    const b = vi.fn()
    registerMcpResourceRead('r1', 's1', a)
    registerMcpResourceRead('r2', 's1', b)
    clearMcpResourceReads()
    expect(a.mock.calls[0]![0]).toMatchObject({ ok: false, code: 'disconnected' })
    expect(b).toHaveBeenCalledTimes(1)
    expect(pendingMcpResourceReadCount()).toBe(0)
    vi.advanceTimersByTime(MCP_RESOURCE_READ_DEADLINE_MS * 2)
    expect(a).toHaveBeenCalledTimes(1)
  })

  it('registering an id that is already waiting settles the old wait as refused; each cancel is its own', () => {
    const old = vi.fn()
    const fresh = vi.fn()
    const cancelOld = registerMcpResourceRead('r1', 's1', old)
    const cancelFresh = registerMcpResourceRead('r1', 's1', fresh)
    expect(old).toHaveBeenCalledTimes(1)
    expect(old.mock.calls[0]![0]).toMatchObject({ ok: false, code: 'superseded' })
    expect(fresh).not.toHaveBeenCalled()
    expect(pendingMcpResourceReadCount()).toBe(1)
    // The old registration's cancel must not remove the new one.
    cancelOld()
    expect(pendingMcpResourceReadCount()).toBe(1)
    expect(settleMcpResourceRead('r1', 's1', OK)).toBe(true)
    expect(fresh).toHaveBeenCalledTimes(1)
    cancelFresh()
    expect(old).toHaveBeenCalledTimes(1)
  })
})
