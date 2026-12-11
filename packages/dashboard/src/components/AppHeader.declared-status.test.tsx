/** Declared-status strip in the header (#8706). */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'

vi.mock('./ChatSettingsDropdown', () => ({ ChatSettingsDropdown: () => null }))
vi.mock('./NotificationsWidget', () => ({ NotificationsWidget: () => null }))
vi.mock('./StatusBar', () => ({ StatusBar: () => null }))
vi.mock('./DevPreviewChip', () => ({ DevPreviewChip: () => null }))
vi.mock('./SessionCiChip', () => ({ SessionCiChip: () => null }))

const { AppHeader } = await import('./AppHeader')
const { declaredStatusClockSubscriberCount } = await import('../hooks/useDeclaredStatusClock')

const T0 = 1_800_000_000_000
const MIN = 60_000

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0) })
afterEach(() => { cleanup(); vi.useRealTimers() })

function renderHeader(extra: Record<string, unknown> = {}) {
  const props = {
    serverVersion: '0.11.4', connectionPhase: 'connected', serverPhase: null, isConnected: true, tunnelReady: true,
    devPreviews: [], sessionNotifications: [], onNewSession: vi.fn(), onToggleSkillsPanel: vi.fn(), onOpenSettings: vi.fn(),
    ...extra,
  }
  return render(<AppHeader {...(props as unknown as Parameters<typeof AppHeader>[0])} />)
}

const declared = (over: Record<string, unknown> = {}) => ({
  state: 'blocked', summary: 'waiting on review', next: 'merge when green', updatedAt: T0 - 12 * MIN, source: 'api', ...over,
})

describe('AppHeader declared-status strip (#8706)', () => {
  it('is absent without a declared status', () => {
    renderHeader()
    expect(screen.queryByTestId('declared-status-strip')).toBeNull()
  })

  it('shows state, summary, next and both ages', () => {
    renderHeader({ declaredStatus: declared(), lastActivityAt: T0 - 3 * MIN, clientActivityAt: T0 - 3 * MIN })
    const strip = screen.getByTestId('declared-status-strip')
    expect(strip.getAttribute('data-declared-ring')).toBe('blocked')
    expect(screen.getByTestId('declared-status-summary').textContent).toBe('waiting on review')
    expect(screen.getByTestId('declared-status-next').textContent).toBe('next: merge when green')
    expect(screen.getByTestId('declared-status-ages').textContent).toBe('declared 12 min ago · last event 3 min ago')
    expect(strip.getAttribute('aria-label')).toBe(
      'BLOCKED · "waiting on review" · declared 12 min ago · last event 3 min ago · next: merge when green',
    )
  })

  it('ages advance with time and the timer is released on unmount', () => {
    const { unmount } = renderHeader({ declaredStatus: declared(), lastActivityAt: T0 - 3 * MIN, clientActivityAt: T0 - 3 * MIN })
    expect(declaredStatusClockSubscriberCount()).toBe(1)
    act(() => { vi.advanceTimersByTime(5 * MIN) })
    expect(screen.getByTestId('declared-status-ages').textContent).toBe('declared 17 min ago · last event 8 min ago')
    unmount()
    expect(declaredStatusClockSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('renders agent text as text, bounded', () => {
    const evil = '<img src=x onerror=alert(1)>' + 'y'.repeat(2000)
    renderHeader({ declaredStatus: declared({ summary: evil, next: undefined }), lastActivityAt: T0 })
    const el = screen.getByTestId('declared-status-summary')
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent!.startsWith('<img src=x onerror=alert(1)>')).toBe(true)
    expect(el.textContent!.length).toBe(280)
  })

  it('shows the stale running amber state', () => {
    renderHeader({ declaredStatus: declared({ state: 'running' }), lastActivityAt: T0 - 10 * MIN, clientActivityAt: T0 - 10 * MIN, declaredStatusWorking: false })
    expect(screen.getByTestId('declared-status-strip').getAttribute('data-declared-ring')).toBe('stale')
    expect(screen.getByTestId('declared-status-strip').getAttribute('aria-label')!.startsWith('RUNNING (stale)')).toBe(true)
  })

  it('a working session with old times shows running, no (stale) and no last event', () => {
    renderHeader({ declaredStatus: declared({ state: 'running' }), lastActivityAt: T0 - 15 * MIN, clientActivityAt: T0 - 11 * MIN, declaredStatusWorking: true })
    const strip = screen.getByTestId('declared-status-strip')
    expect(strip.getAttribute('data-declared-ring')).toBe('running')
    expect(strip.getAttribute('aria-label')!.includes('(stale)')).toBe(false)
    expect(strip.getAttribute('aria-label')!.includes('last event')).toBe(false)
    expect(screen.getByTestId('declared-status-ages').textContent).toBe('declared 12 min ago')
  })

  it('strips bidirectional controls from agent text', () => {
    renderHeader({ declaredStatus: declared({ summary: 'ab\u202ecd\u2066ef' }), lastActivityAt: T0, clientActivityAt: T0 })
    expect(screen.getByTestId('declared-status-summary').textContent).toBe('ab cd ef')
  })

  it('is not a tab stop', () => {
    renderHeader({ declaredStatus: declared(), lastActivityAt: T0, clientActivityAt: T0 })
    expect(screen.getByTestId('declared-status-strip').hasAttribute('tabindex')).toBe(false)
  })
})
