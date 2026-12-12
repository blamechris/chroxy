/**
 * #6786 — the Control Room Diagnostics tab, as the tab shell wires it.
 *
 * The tab is listed directly before Settings, is reachable by keyboard like its
 * neighbours, reads `GET /diagnostics` once when it becomes active (and never
 * while another tab is), and never on a timer: the route is rate-limited per
 * address, so a tab left open must not spend that budget.
 *
 * The real DiagnosticsSection is rendered (the point is the activation wiring);
 * only the connection store and `window.fetch` are stubbed, and both are
 * restored in this file.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

let storeState: Record<string, unknown> = {}
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector?: (s: Record<string, unknown>) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
}))
vi.mock('./ControlRoomSection', () => ({ ControlRoomSection: () => <div data-testid="stub-repos">repos</div> }))
vi.mock('./RunnerStatusSection', () => ({ RunnerStatusSection: () => <div>runners</div> }))
vi.mock('./IntegrationsSection', () => ({ IntegrationsSection: () => <div>integrations</div> }))
vi.mock('./SettingsPanel', () => ({ SettingsContent: () => <div data-testid="stub-settings">settings</div> }))
vi.mock('./CrossSessionMissionControl', () => ({
  CrossSessionMissionControl: () => <div>mission-control</div>,
}))

import { ControlRoomView, CONTROL_ROOM_TABS } from './ControlRoomView'
import { resetDiagnosticsHolderForTests } from './DiagnosticsSection'

const KEY = 'chroxy_cr_tab'
const originalFetch = window.fetch
let fetchMock: ReturnType<typeof vi.fn>

function snapshotBody() {
  return {
    server: { version: '1.2.3', mode: 'cli', uptime: 5, pid: 1, nodeVersion: 'v22.0.0', memory: {} },
    clients: { connected: 0, authenticated: 0 },
    counters: {},
    rateLimiters: [],
    sessions: [],
    logs: { source: 'disabled', path: null, lines: [] },
  }
}

beforeEach(() => {
  resetDiagnosticsHolderForTests()
  localStorage.clear()
  storeState = {
    connectionPhase: 'connected',
    wsUrl: null,
    sessions: [],
    activity: { bySession: {} },
    externalSessionsSnapshot: null,
    requestExternalSessions: vi.fn(() => true),
  }
  fetchMock = vi.fn(async () => new Response(JSON.stringify(snapshotBody()), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  window.fetch = fetchMock as unknown as typeof fetch
})
afterEach(() => {
  cleanup()
  resetDiagnosticsHolderForTests()
  vi.useRealTimers()
  window.fetch = originalFetch
})

describe('ControlRoomView Diagnostics tab (#6786)', () => {
  it('is listed as a static tab directly before Settings', () => {
    const keys = CONTROL_ROOM_TABS.map((t) => t.key as string)
    const at = keys.indexOf('diagnostics')
    expect(at).toBeGreaterThan(-1)
    expect(keys[at + 1]).toBe('settings')
    expect(CONTROL_ROOM_TABS[at]!.survey).toBe(false)
    render(<ControlRoomView />)
    expect(screen.getByTestId('cr-tab-diagnostics').textContent).toBe('Diagnostics')
  })

  it('does not read the route while another tab is active', async () => {
    render(<ControlRoomView />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('stub-repos')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads the route once when the tab is opened, and persists the choice', async () => {
    render(<ControlRoomView />)
    fireEvent.click(screen.getByTestId('cr-tab-diagnostics'))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('diagnostics-section')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('/diagnostics')
    expect(localStorage.getItem(KEY)).toBe('diagnostics')
    expect(screen.getByTestId('cr-tab-diagnostics').getAttribute('aria-selected')).toBe('true')
  })

  it('reads the route on open when restored as the persisted tab', async () => {
    localStorage.setItem(KEY, 'diagnostics')
    render(<ControlRoomView />)
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('is reached with ArrowLeft from Settings and left with ArrowRight, like its neighbours', async () => {
    localStorage.setItem(KEY, 'settings')
    render(<ControlRoomView />)
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByTestId('cr-tab-settings'), { key: 'ArrowLeft' })
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('cr-tab-diagnostics').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('diagnostics-section')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByTestId('cr-tab-diagnostics'), { key: 'ArrowRight' })
    expect(screen.getByTestId('stub-settings')).toBeTruthy()
    expect(screen.queryByTestId('diagnostics-section')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('is still reached with ArrowLeft from Settings when the capability-gated tabs are shown', async () => {
    storeState = { ...storeState, serverCapabilities: { orchestration: true, scheduledTasks: true } }
    localStorage.setItem(KEY, 'settings')
    render(<ControlRoomView />)
    fireEvent.keyDown(screen.getByTestId('cr-tab-settings'), { key: 'ArrowLeft' })
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('cr-tab-diagnostics').getAttribute('aria-selected')).toBe('true')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not read the route on a timer while the tab stays open', async () => {
    vi.useFakeTimers()
    localStorage.setItem(KEY, 'diagnostics')
    render(<ControlRoomView />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reads the route again when the tab is left and opened again', async () => {
    render(<ControlRoomView />)
    fireEvent.click(screen.getByTestId('cr-tab-diagnostics'))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByTestId('cr-tab-repos'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('cr-tab-diagnostics'))
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('wraps the arrow keys at both ends of the visible tab list', async () => {
    const visible = CONTROL_ROOM_TABS.filter((t) => !('capability' in t)).map((t) => t.key as string)
    localStorage.setItem(KEY, visible[0]!)
    render(<ControlRoomView />)
    fireEvent.keyDown(screen.getByTestId(`cr-tab-${visible[0]}`), { key: 'ArrowLeft' })
    expect(screen.getByTestId(`cr-tab-${visible[visible.length - 1]}`).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(screen.getByTestId(`cr-tab-${visible[visible.length - 1]}`), { key: 'ArrowRight' })
    expect(screen.getByTestId(`cr-tab-${visible[0]}`).getAttribute('aria-selected')).toBe('true')
    await act(async () => { await Promise.resolve() })
  })

  it('a 429 wait survives switching tabs: coming back inside it reads nothing', async () => {
    let n = 0
    fetchMock.mockImplementation(async () =>
      n++ === 0
        ? new Response(JSON.stringify(snapshotBody()), { status: 200 })
        : new Response(JSON.stringify({ error: 'rate limited' }), { status: 429, headers: { 'Retry-After': '30' } }),
    )
    render(<ControlRoomView />)
    fireEvent.click(screen.getByTestId('cr-tab-diagnostics'))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByTestId('cr-tab-repos'))
    fireEvent.click(screen.getByTestId('cr-tab-diagnostics'))
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('Refresh works again in about')
  })
})
