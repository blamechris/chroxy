import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StartupRestoreReportSchema } from '@chroxy/protocol'
import { StartupRestoreNotice } from './StartupRestoreNotice'

const report = StartupRestoreReportSchema.parse({ id: 'a'.repeat(32), archivedInactive: 1, failedRestore: 1, unavailableDirectory: 1 })
const key = 'chroxy.startupRestore.dismissed'

beforeEach(() => localStorage.removeItem(key))
afterEach(() => {
  vi.useRealTimers()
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


const roster = (failureId: string): NonNullable<Parameters<typeof StartupRestoreNotice>[0]['roster']> => ({
  type: 'failed_restores_list',
  generatedAt: 'same-timestamp',
  restores: [{ sessionId: 'a', name: 'Boot failure', provider: 'codex', errorCode: 'RESTORE_FAILED', errorMessage: 'fixture', failureId, fromStartup: true }],
})

it('acknowledges only a fresh displayed roster and keeps the notice if it cannot send', () => {
  const acknowledge = vi.fn(() => false)
  const props = { report, onOpen: vi.fn(), onRequestTargets: vi.fn(() => true), onAcknowledge: acknowledge }
  const view = render(<StartupRestoreNotice {...props} roster={roster('cached')} />)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  view.rerender(<StartupRestoreNotice {...props} roster={roster('fresh')} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledWith([{ sessionId: 'a', failureId: 'fresh' }])
  expect(screen.getByTestId('startup-restore-notice')).toBeVisible()
  acknowledge.mockReturnValue(true)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('hides a refreshed report with no remaining failures or archives', () => {
  render(<StartupRestoreNotice report={{ ...report, failedRestore: 0, archivedInactive: 0, unavailableDirectory: 0 }} onOpen={vi.fn()} />)
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('hides a notice with a fresh empty snapshot without acknowledging', () => {
  const acknowledge = vi.fn()
  const props = { report, onOpen: vi.fn(), onRequestTargets: vi.fn(() => true), onAcknowledge: acknowledge }
  const view = render(<StartupRestoreNotice {...props} />)
  view.rerender(<StartupRestoreNotice {...props} roster={{ type: 'failed_restores_list', generatedAt: 'now', restores: [] }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).not.toHaveBeenCalled()
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('requests a missing roster and freezes its first response', () => {
  const acknowledge = vi.fn(() => true)
  const request = vi.fn(() => true)
  const props = { report, onOpen: vi.fn(), onAcknowledge: acknowledge, onRequestTargets: request }
  const view = render(<StartupRestoreNotice {...props} />)
  expect(request).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  view.rerender(<StartupRestoreNotice {...props} roster={roster('first')} />)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled()
  view.rerender(<StartupRestoreNotice {...props} roster={roster('second')} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledWith([{ sessionId: 'a', failureId: 'first' }])
})

it('requests a fresh roster for each report id even with an older roster cached', () => {
  const acknowledge = vi.fn(() => true)
  const request = vi.fn(() => true)
  const props = { onOpen: vi.fn(), onAcknowledge: acknowledge, onRequestTargets: request }
  const cached = roster('cached')
  const view = render(<StartupRestoreNotice {...props} report={report} roster={cached} />)
  const firstResponse = roster('first-report')
  view.rerender(<StartupRestoreNotice {...props} report={report} roster={firstResponse} />)
  const nextReport = { ...report, id: 'b'.repeat(32) }
  view.rerender(<StartupRestoreNotice {...props} report={nextReport} roster={firstResponse} />)
  expect(request).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  view.rerender(<StartupRestoreNotice {...props} report={nextReport} roster={roster('new-report')} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledWith([{ sessionId: 'a', failureId: 'new-report' }])
})

it('locally dismisses after 10 seconds when a new report only has a cached roster and no response', () => {
  vi.useFakeTimers()
  const acknowledge = vi.fn(() => true)
  const request = vi.fn(() => true)
  const cached = roster('cached')
  const props = { onOpen: vi.fn(), onAcknowledge: acknowledge, onRequestTargets: request, roster: cached }
  const view = render(<StartupRestoreNotice {...props} report={report} />)
  act(() => vi.advanceTimersByTime(5000))
  view.rerender(<StartupRestoreNotice {...props} report={{ ...report, id: 'b'.repeat(32) }} />)
  act(() => vi.advanceTimersByTime(9999))
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).not.toHaveBeenCalled()
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

for (const refusal of ['send', 'response']) {
  it(`locally dismisses on ${refusal} refusal without acknowledging the cached roster`, () => {
    const acknowledge = vi.fn(() => true)
    const props = { report, onOpen: vi.fn(), onAcknowledge: acknowledge, onRequestTargets: vi.fn(() => refusal !== 'send') }
    const view = render(<StartupRestoreNotice {...props} roster={roster('cached')} />)
    if (refusal === 'response') view.rerender(<StartupRestoreNotice {...props} roster={{ type: 'failed_restores_list', generatedAt: 'now', restores: [], refused: true }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(acknowledge).not.toHaveBeenCalled()
    expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
  })
}


it('does not acknowledge runtime failures arriving before the first roster response', () => {
  const acknowledge = vi.fn(() => true)
  const props = { report, onOpen: vi.fn(), onRequestTargets: vi.fn(() => true), onAcknowledge: acknowledge }
  const view = render(<StartupRestoreNotice {...props} />)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
  // A runtime failure lands while the requested roster is in flight. The first
  // response includes it beside the boot failure counted by the startup report.
  const response = roster('boot')
  response.restores.push(
    { ...response.restores[0]!, sessionId: 'runtime', failureId: 'runtime', fromStartup: false },
    { ...response.restores[0]!, sessionId: 'legacy', failureId: 'legacy', fromStartup: undefined },
    { ...response.restores[0]!, sessionId: 'acknowledged', failureId: 'acknowledged', acknowledged: true },
  )
  view.rerender(<StartupRestoreNotice {...props} roster={response} />)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith([{ sessionId: 'a', failureId: 'boot' }])
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})

it('dismisses an archive-only notice without requesting or acknowledging failures', () => {
  const acknowledge = vi.fn(() => true)
  const request = vi.fn(() => true)
  const props = { report: StartupRestoreReportSchema.parse({ ...report, archivedInactive: 1, failedRestore: 0, unavailableDirectory: 0 }), onOpen: vi.fn(), onRequestTargets: request, onAcknowledge: acknowledge }
  const view = render(<StartupRestoreNotice {...props} />)
  view.rerender(<StartupRestoreNotice {...props} roster={roster('boot')} />)
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(request).not.toHaveBeenCalled()
  expect(acknowledge).not.toHaveBeenCalled()
  expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
})
