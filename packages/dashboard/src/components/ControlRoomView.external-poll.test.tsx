/**
 * #9529 — the mission-control tab re-requests the external-session list every
 * 15 s while mounted (it is a pull survey), never stacks intervals, and stops on
 * unmount.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const requestExternalSessions = vi.fn(() => true)
let storeState: Record<string, unknown> = {}

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector?: (s: Record<string, unknown>) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
}))
vi.mock('./ControlRoomSection', () => ({ ControlRoomSection: () => <div>repos</div> }))
vi.mock('./RunnerStatusSection', () => ({ RunnerStatusSection: () => <div>runners</div> }))
vi.mock('./IntegrationsSection', () => ({ IntegrationsSection: () => <div>integrations</div> }))
vi.mock('./SettingsPanel', () => ({ SettingsContent: () => <div>settings</div> }))
vi.mock('./CrossSessionMissionControl', () => ({
  CrossSessionMissionControl: () => <div data-testid="stub-mission-control">mission-control</div>,
}))

import { ControlRoomView, EXTERNAL_SESSIONS_POLL_MS } from './ControlRoomView'

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('chroxy_cr_tab', 'mission-control')
  requestExternalSessions.mockClear()
  storeState = {
    connectionPhase: 'connected',
    hostStatus: null,
    runnerStatus: null,
    integrationStatus: null,
    hostStatusLoading: false,
    runnerStatusLoading: false,
    integrationStatusLoading: false,
    requestHostStatus: vi.fn(() => true),
    requestRunnerStatus: vi.fn(() => true),
    requestIntegrationStatus: vi.fn(() => true),
    sessions: [],
    activity: { bySession: {} },
    externalSessionsSnapshot: null,
    requestExternalSessions,
  }
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('mission-control external-session polling (#9529)', () => {
  it('polls every 15 s while mounted', () => {
    expect(EXTERNAL_SESSIONS_POLL_MS).toBe(15_000)
    render(<ControlRoomView />)
    expect(screen.getByTestId('stub-mission-control')).toBeTruthy()
    expect(requestExternalSessions).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(14_999)
    expect(requestExternalSessions).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(requestExternalSessions).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(30_000)
    expect(requestExternalSessions).toHaveBeenCalledTimes(4)
  })

  it('does not stack intervals across re-renders', () => {
    const { rerender } = render(<ControlRoomView />)
    rerender(<ControlRoomView />)
    rerender(<ControlRoomView />)
    requestExternalSessions.mockClear()
    vi.advanceTimersByTime(15_000)
    expect(requestExternalSessions).toHaveBeenCalledTimes(1)
  })

  it('stops polling on unmount', () => {
    const { unmount } = render(<ControlRoomView />)
    unmount()
    requestExternalSessions.mockClear()
    vi.advanceTimersByTime(60_000)
    expect(requestExternalSessions).not.toHaveBeenCalled()
  })

  it('keeps ticking harmlessly while disconnected (the action returns false and sends nothing)', () => {
    requestExternalSessions.mockReturnValue(false)
    render(<ControlRoomView />)
    vi.advanceTimersByTime(30_000)
    expect(requestExternalSessions).toHaveBeenCalledTimes(3)
  })
})
