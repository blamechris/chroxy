import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createEmptySessionState, useConnectionStore } from '../store/connection'
import { handleMessage } from '../store/message-handler'
import { NotificationBanners } from './NotificationBanners'
import { NotificationsWidget } from './NotificationsWidget'

afterEach(() => {
  cleanup()
  useConnectionStore.setState({ activeSessionId: null, sessionStates: {}, sessionNotifications: [] })
})

it('shows an interrupted background result in the banner and notification list (#10399)', () => {
  useConnectionStore.setState({
    activeSessionId: 'fg',
    sessionStates: { bg: createEmptySessionState() },
    sessionNotifications: [],
  })
  const send = (frame: Record<string, unknown>) => handleMessage({ sessionId: 'bg', ...frame }, {} as never)
  send({ type: 'session_activity', isBusy: true })
  send({ type: 'message', messageType: 'error', content: 'Turn failed', timestamp: 1 })
  send({ type: 'result', interrupted: true, cost: null, duration: 10 })
  send({ type: 'agent_idle' })
  const props = {
    notifications: useConnectionStore.getState().sessionNotifications,
    onSwitchSession: vi.fn(), onMarkRead: vi.fn(), onDismiss: vi.fn(),
    isSessionListed: () => true, isSessionStarting: () => false,
  }
  render(<>
    <NotificationBanners {...props} onApprove={vi.fn()} onDeny={vi.fn()} permissionStatus={() => 'actionable'} />
    <NotificationsWidget {...props} onMarkAllRead={vi.fn()} />
  </>)
  const row = screen.getByText('Task interrupted').closest('.notification-banner')
  expect(row).toHaveClass('notification-banner--interrupted')
  expect(row).not.toHaveClass('notification-banner--completed')
  fireEvent.click(screen.getByTestId('notifications-widget-trigger'))
  expect(screen.getAllByText('Interrupted')).toHaveLength(2)
  expect(screen.queryByText('Completed')).toBeNull()

  send({ type: 'session_activity', isBusy: true })
  send({ type: 'result' })
  expect(useConnectionStore.getState().sessionNotifications.map(n => n.message)).toEqual(['Task completed'])
})
