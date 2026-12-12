/**
 * #7314 — the follow-mode controller: settle delay, active-session filter,
 * dedupe, and "off means off". Mock timers throughout.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'

let mockActiveSessionId: string | null = 's1'
vi.mock('../store/connection', () => {
  const state = () => ({ activeSessionId: mockActiveSessionId })
  const useConnectionStore = Object.assign((selector: (s: unknown) => unknown) => selector(state()), { getState: state })
  return { useConnectionStore }
})

import { useFollowMode, FOLLOW_SETTLE_MS } from './useFollowMode'
import { publishToolCall, hasToolCallListeners } from '../lib/tool-file-events'

const read = (path: string, extra: Record<string, unknown> = {}) => ({
  sessionId: 's1', toolUseId: `tu-${path}`, tool: 'Read', input: { file_path: path }, ...extra,
})

describe('useFollowMode', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockActiveSessionId = 's1'
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('runs no listener while inactive', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(false, onFollow))
    expect(hasToolCallListeners()).toBe(false)
    act(() => { publishToolCall(read('/w/a.ts')); vi.advanceTimersByTime(FOLLOW_SETTLE_MS * 3) })
    expect(onFollow).not.toHaveBeenCalled()
  })

  it('opens the file only after the settle delay', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => { publishToolCall(read('/w/a.ts')) })
    act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS - 1) })
    expect(onFollow).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(onFollow).toHaveBeenCalledTimes(1)
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/a.ts' }, false)
  })

  it('opens only the latest file of a burst, once', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    for (let i = 1; i <= 12; i++) {
      act(() => { publishToolCall(read(`/w/f${i}.ts`)); vi.advanceTimersByTime(FOLLOW_SETTLE_MS - 50) })
    }
    expect(onFollow).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS) })
    expect(onFollow).toHaveBeenCalledTimes(1)
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/f12.ts' }, false)
  })

  it('carries the line of a read with an offset', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'tu', tool: 'Read', input: { file_path: '/w/a.ts', offset: 40 } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/a.ts', line: 40 }, false)
  })

  it('tells the viewer when the call was an edit, so it can re-read the open file', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'tu', tool: 'Edit', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/a.ts' }, true)
  })

  it('an edit then a read of the same file in one burst still counts as an edit', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'e', tool: 'Edit', input: { file_path: '/w/a.ts' } })
      publishToolCall({ sessionId: 's1', toolUseId: 'r', tool: 'Read', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenCalledTimes(1)
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/a.ts' }, true)
  })

  describe('an edit and a read of the same file written two ways still count as an edit', () => {
    const burst = (editPath: string, readPath: string, root: string | null) => {
      const onFollow = vi.fn()
      renderHook(() => useFollowMode(true, onFollow, root))
      act(() => {
        publishToolCall({ sessionId: 's1', toolUseId: 'e', tool: 'Edit', input: { file_path: editPath } })
        publishToolCall({ sessionId: 's1', toolUseId: 'r', tool: 'Read', input: { file_path: readPath } })
        vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
      })
      expect(onFollow).toHaveBeenCalledTimes(1)
      return onFollow.mock.calls[0]![1] as boolean
    }

    it('./a.ts against a.ts', () => { expect(burst('./a.ts', 'a.ts', null)).toBe(true) })
    it('src\\a.ts against src/a.ts', () => { expect(burst('src\\a.ts', 'src/a.ts', null)).toBe(true) })
    it('a relative path against the absolute path of the same file, given the root', () => {
      expect(burst('src/a.ts', '/w/src/a.ts', '/w')).toBe(true)
      expect(burst('/w/src/a.ts', './src/a.ts', '/w/')).toBe(true)
    })
    it('different files stay different', () => {
      expect(burst('src/a.ts', '/w/src/b.ts', '/w')).toBe(false)
      expect(burst('a.ts', '/other/a.ts', '/w')).toBe(false)
    })
  })

  it('an edit of another file in the burst does not make the shown file an edit, and the next burst starts clean', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'e2', tool: 'Edit', input: { file_path: '/w/other.ts' } })
      publishToolCall({ sessionId: 's1', toolUseId: 'r2', tool: 'Read', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenLastCalledWith({ path: '/w/a.ts' }, false)
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'e3', tool: 'Edit', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
      publishToolCall({ sessionId: 's1', toolUseId: 'r3', tool: 'Read', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenLastCalledWith({ path: '/w/a.ts' }, false)
  })

  it('ignores a background session and a call with no file', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall(read('/w/a.ts', { sessionId: 'background' }))
      publishToolCall({ sessionId: 's1', toolUseId: 'sh', tool: 'Bash', input: { command: 'ls' } })
      publishToolCall({ sessionId: null, toolUseId: 'n', tool: 'Read', input: { file_path: '/w/n.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS * 3)
    })
    expect(onFollow).not.toHaveBeenCalled()
  })

  it('a background call inside a burst does not displace the active session file', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall(read('/w/mine.ts'))
      publishToolCall(read('/w/theirs.ts', { sessionId: 'background' }))
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenCalledTimes(1)
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/mine.ts' }, false)
  })

  it('counts a call reported twice once', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => {
      publishToolCall({ sessionId: 's1', toolUseId: 'tu', tool: 'Read', input: null })
      publishToolCall({ sessionId: 's1', toolUseId: 'tu', tool: 'Read', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
      publishToolCall({ sessionId: 's1', toolUseId: 'tu', tool: 'Read', input: { file_path: '/w/a.ts' } })
      vi.advanceTimersByTime(FOLLOW_SETTLE_MS)
    })
    expect(onFollow).toHaveBeenCalledTimes(1)
  })

  it('drops the pending open and the listener when it goes inactive, and resumes with the next call only', () => {
    const onFollow = vi.fn()
    const { rerender } = renderHook(({ active }) => useFollowMode(active, onFollow), { initialProps: { active: true } })
    act(() => { publishToolCall(read('/w/old.ts')) })
    rerender({ active: false })
    expect(hasToolCallListeners()).toBe(false)
    act(() => { publishToolCall(read('/w/while-paused.ts')); vi.advanceTimersByTime(FOLLOW_SETTLE_MS * 3) })
    expect(onFollow).not.toHaveBeenCalled()
    rerender({ active: true })
    act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS * 3) })
    expect(onFollow, 'resuming never replays an old call').not.toHaveBeenCalled()
    act(() => { publishToolCall(read('/w/next.ts')); vi.advanceTimersByTime(FOLLOW_SETTLE_MS) })
    expect(onFollow).toHaveBeenCalledTimes(1)
    expect(onFollow).toHaveBeenCalledWith({ path: '/w/next.ts' }, false)
  })

  it('does not open if the active session changed inside the settle window', () => {
    const onFollow = vi.fn()
    renderHook(() => useFollowMode(true, onFollow))
    act(() => { publishToolCall(read('/w/a.ts')) })
    mockActiveSessionId = 's2'
    act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS) })
    expect(onFollow).not.toHaveBeenCalled()
  })

  it('stops listening on unmount', () => {
    const onFollow = vi.fn()
    const { unmount } = renderHook(() => useFollowMode(true, onFollow))
    unmount()
    expect(hasToolCallListeners()).toBe(false)
  })
})
