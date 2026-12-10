import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode } from 'react'
import { renderHook, cleanup } from '@testing-library/react'
import { useHeldConversationRecheck, HELD_CONVERSATION_RECHECK_MS } from './useHeldConversationRecheck'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
}

beforeEach(() => {
  vi.useFakeTimers()
  setVisibility('visible')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setVisibility('visible')
})

describe('useHeldConversationRecheck (#9649)', () => {
  it('refreshes on window focus and when the document becomes visible', () => {
    const refresh = vi.fn()
    const { unmount } = renderHook(() => useHeldConversationRecheck(true, refresh))
    window.dispatchEvent(new Event('focus'))
    expect(refresh).toHaveBeenCalledTimes(1)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(2)
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('refreshes every 15 s while visible, and not while hidden', () => {
    const refresh = vi.fn()
    const { unmount } = renderHook(() => useHeldConversationRecheck(true, refresh))
    vi.advanceTimersByTime(HELD_CONVERSATION_RECHECK_MS * 2)
    expect(refresh).toHaveBeenCalledTimes(2)
    setVisibility('hidden')
    vi.advanceTimersByTime(HELD_CONVERSATION_RECHECK_MS * 3)
    expect(refresh).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('does nothing while inactive', () => {
    const refresh = vi.fn()
    const { unmount } = renderHook(() => useHeldConversationRecheck(false, refresh))
    window.dispatchEvent(new Event('focus'))
    vi.advanceTimersByTime(HELD_CONVERSATION_RECHECK_MS * 2)
    expect(refresh).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    unmount()
  })

  it('removes its listeners and interval when it goes inactive and on unmount', () => {
    const refresh = vi.fn()
    const { rerender, unmount } = renderHook(({ active }) => useHeldConversationRecheck(active, refresh), {
      initialProps: { active: true },
    })
    expect(vi.getTimerCount()).toBe(1)
    rerender({ active: false })
    expect(vi.getTimerCount()).toBe(0)
    window.dispatchEvent(new Event('focus'))
    expect(refresh).not.toHaveBeenCalled()

    rerender({ active: true })
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('under StrictMode registers exactly one interval and one listener set', () => {
    const refresh = vi.fn()
    const { unmount } = renderHook(() => useHeldConversationRecheck(true, refresh), { wrapper: StrictMode })
    expect(vi.getTimerCount()).toBe(1)
    window.dispatchEvent(new Event('focus'))
    expect(refresh).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(HELD_CONVERSATION_RECHECK_MS)
    expect(refresh).toHaveBeenCalledTimes(2)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('calls the latest refresh without re-arming the interval', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender, unmount } = renderHook(({ fn }) => useHeldConversationRecheck(true, fn), { initialProps: { fn: first } })
    vi.advanceTimersByTime(HELD_CONVERSATION_RECHECK_MS - 1)
    rerender({ fn: second })
    vi.advanceTimersByTime(1)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    unmount()
  })
})
