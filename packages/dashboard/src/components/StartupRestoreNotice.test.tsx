import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StartupRestoreNotice } from './StartupRestoreNotice'

const report = { id: 'a'.repeat(32), archivedInactive: 1, failedRestore: 1, unavailableDirectory: 1 }
const key = 'chroxy.startupRestore.dismissed'

beforeEach(() => localStorage.removeItem(key))
afterEach(() => {
  cleanup()
  localStorage.removeItem(key)
})

it('keeps a dismissed startup report quiet on reconnect and after a reload', () => {
  const open = vi.fn()
  const { rerender, unmount } = render(<StartupRestoreNotice report={report} onOpen={open} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
  rerender(<StartupRestoreNotice report={null} onOpen={open} />)
  rerender(<StartupRestoreNotice report={{ ...report }} onOpen={open} />)
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
  unmount()

  const afterReload = render(<StartupRestoreNotice report={report} onOpen={open} />)
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
  afterReload.rerender(<StartupRestoreNotice report={{ ...report, id: 'c'.repeat(32) }} onOpen={open} />)
  expect(screen.getByTestId('startup-restore-notice')).toBeVisible()
})


it('acknowledges the displayed report on supported dismiss, and keeps the notice if it cannot send', () => {
  const acknowledge = vi.fn(() => false)
  render(<StartupRestoreNotice report={report} onOpen={vi.fn()} targets={[{ sessionId: 'a', failureId: 'old' }]} onAcknowledge={acknowledge} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledOnce()
  expect(screen.getByTestId('startup-restore-notice')).toBeVisible()
  acknowledge.mockReturnValue(true)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('hides a refreshed report with no remaining failures or archives', () => {
  render(<StartupRestoreNotice report={{ ...report, failedRestore: 0, archivedInactive: 0, unavailableDirectory: 0 }} onOpen={vi.fn()} />)
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('hides a notice with an empty snapshot without sending an acknowledgement', () => {
  const acknowledge = vi.fn()
  render(<StartupRestoreNotice report={report} onOpen={vi.fn()} targets={[]} onAcknowledge={acknowledge} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).not.toHaveBeenCalled()
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('requests a missing roster, then freezes its first targets when the report arrives first', () => {
  const acknowledge = vi.fn(() => true)
  const request = vi.fn(() => true)
  const props = { report, onOpen: vi.fn(), onAcknowledge: acknowledge, onRequestTargets: request }
  const view = render(<StartupRestoreNotice {...props} targets={null} />)
  expect(request).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).not.toHaveBeenCalled()
  view.rerender(<StartupRestoreNotice {...props} targets={[{ sessionId: 'a', failureId: 'first' }]} />)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled()
  view.rerender(<StartupRestoreNotice {...props} targets={[{ sessionId: 'a', failureId: 'second' }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledWith([{ sessionId: 'a', failureId: 'first' }])
})
