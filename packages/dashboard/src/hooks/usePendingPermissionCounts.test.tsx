import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode } from 'react'
import { render, cleanup, act } from '@testing-library/react'
import type { ChatMessage } from '@chroxy/store-core'

// A swappable store state, read by whatever selector the hook passes. No store
// update ever happens after the first render: that is the disconnected case.
let storeState: Record<string, unknown> = {}
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector(storeState),
}))

import { usePendingPermissionCounts, MAX_TIMEOUT_MS } from './usePendingPermissionCounts'
import { totalPendingPermissions } from '../utils/pendingPermissions'
import { NotificationBanners, permissionNotificationStatus } from '../components/NotificationBanners'
import type { SessionNotification } from '../store/types'

const T0 = 1_800_000_000_000

function permission(id: string, expiresAt: number): ChatMessage {
  return { id, type: 'prompt', content: 'Bash: ls', tool: 'Bash', requestId: `req-${id}`, expiresAt, timestamp: T0 } as ChatMessage
}

function setSessions(sessions: Record<string, ChatMessage[]>) {
  const sessionStates: Record<string, { messages: ChatMessage[] }> = {}
  for (const id in sessions) sessionStates[id] = { messages: sessions[id]! }
  storeState = { sessionStates, activity: { bySession: {} } }
}

// Renders what the header badge (total) and the session tab (marker) read.
function Harness() {
  const counts = usePendingPermissionCounts()
  return (
    <div>
      <span data-testid="total">{totalPendingPermissions(counts)}</span>
      <span data-testid="tab-a">{(counts['a'] ?? 0) > 0 ? 'marked' : 'clear'}</span>
    </div>
  )
}

const text = (container: HTMLElement, id: string) => container.querySelector(`[data-testid="${id}"]`)!.textContent

describe('usePendingPermissionCounts expiry re-render (#9485)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('drops the badge and the tab marker when the prompt expires with no store change', () => {
    setSessions({ a: [permission('1', T0 + 60_000)] })
    const { container } = render(<Harness />)
    // positive control: counted before expiry
    expect(text(container, 'total')).toBe('1')
    expect(text(container, 'tab-a')).toBe('marked')

    act(() => { vi.advanceTimersByTime(59_000) })
    expect(text(container, 'total')).toBe('1')

    act(() => { vi.advanceTimersByTime(1_500) })
    expect(text(container, 'total')).toBe('0')
    expect(text(container, 'tab-a')).toBe('clear')
  })

  it('steps 2 -> 1 -> 0 for prompts expiring at different times', () => {
    setSessions({ a: [permission('1', T0 + 10_000), permission('2', T0 + 30_000)] })
    const { container } = render(<Harness />)
    expect(text(container, 'total')).toBe('2')
    act(() => { vi.advanceTimersByTime(10_500) })
    expect(text(container, 'total')).toBe('1')
    expect(text(container, 'tab-a')).toBe('marked')
    act(() => { vi.advanceTimersByTime(20_000) })
    expect(text(container, 'total')).toBe('0')
    expect(text(container, 'tab-a')).toBe('clear')
  })

  it('arms no timer when nothing can expire', () => {
    setSessions({ a: [permission('1', T0 - 1_000)], b: [] })
    render(<Harness />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('arms no timer on an empty store', () => {
    setSessions({})
    render(<Harness />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves exactly one timer armed under StrictMode and none after the last expiry or unmount', () => {
    setSessions({ a: [permission('1', T0 + 10_000)] })
    const { container, unmount } = render(<StrictMode><Harness /></StrictMode>)
    expect(vi.getTimerCount()).toBe(1)
    act(() => { vi.advanceTimersByTime(10_500) })
    expect(text(container, 'total')).toBe('0')
    expect(vi.getTimerCount()).toBe(0)

    setSessions({ a: [permission('2', T0 + 600_000)] })
    const second = render(<Harness />)
    expect(vi.getTimerCount()).toBe(1)
    second.unmount()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  // Pins the `tick` dependency of the arming effect (mutant (c): drop `tick` from
  // the deps). An expiry beyond MAX_TIMEOUT_MS gets a CLAMPED timer that fires
  // while the prompt is still live. `earliestExpiry` is unchanged then, so only
  // the bumped `tick` re-runs the effect and re-arms; without it the badge would
  // stay stale past the real expiry.
  it('re-arms when a clamped timer fires while the prompt is still live', () => {
    setSessions({ a: [permission('1', T0 + MAX_TIMEOUT_MS + 1_000)] })
    const { container } = render(<Harness />)
    expect(text(container, 'total')).toBe('1')
    expect(vi.getTimerCount()).toBe(1)

    act(() => { vi.advanceTimersByTime(MAX_TIMEOUT_MS) })
    expect(text(container, 'total')).toBe('1')
    expect(vi.getTimerCount()).toBe(1) // re-armed for the remaining second

    act(() => { vi.advanceTimersByTime(1_100) })
    expect(text(container, 'total')).toBe('0')
    expect(vi.getTimerCount()).toBe(0)
  })

  // The banner reads `Date.now()` inside its `permissionStatus` call, and
  // NotificationBanners is not memoized, so the expiry re-render the hook causes
  // in App is enough to move a disconnected banner to its retired form.
  it('retires a disconnected permission banner at expiry with no store change', () => {
    setSessions({ a: [permission('1', T0 + 30_000)] })
    const n: SessionNotification = {
      id: 'n-1', sessionId: 'a', sessionName: 'Session A', eventType: 'permission',
      message: 'Bash: ls', timestamp: T0, requestId: 'req-1',
    }
    function BannerHarness() {
      usePendingPermissionCounts() // what App calls; the source of the re-render
      const sessionStates = (storeState as { sessionStates: Record<string, { messages: ChatMessage[] }> }).sessionStates
      return (
        <NotificationBanners
          notifications={[n]}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
          onDismiss={vi.fn()}
          onMarkRead={vi.fn()}
          onSwitchSession={vi.fn()}
          isSessionListed={() => true}
          isSessionStarting={() => false}
          permissionStatus={(x) => permissionNotificationStatus(x, sessionStates, Date.now(), false)}
        />
      )
    }
    const { queryByTestId } = render(<BannerHarness />)
    expect(queryByTestId('notification-banner-disconnected-hint')).not.toBeNull()
    expect(queryByTestId('notification-banner-stale')).toBeNull()

    act(() => { vi.advanceTimersByTime(30_500) })
    expect(queryByTestId('notification-banner-stale')).not.toBeNull()
    expect(queryByTestId('notification-banner-disconnected-hint')).toBeNull()
  })
})
