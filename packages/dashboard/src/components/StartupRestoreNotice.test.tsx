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
