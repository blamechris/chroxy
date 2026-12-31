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
  render(<StartupRestoreNotice report={report} onOpen={vi.fn()} onAcknowledge={acknowledge} />)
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

it('shows and dismisses a report containing only unavailable directories', () => {
  render(<StartupRestoreNotice report={{ ...report, archivedInactive: 0, failedRestore: 0, unavailableDirectory: 1 }} onOpen={vi.fn()} />)
  expect(screen.getByTestId('startup-restore-notice')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('A working directory was unavailable.')
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})
