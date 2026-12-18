/**
 * #9776: keyboard focus in the New Session folder browser. Opening it moves focus
 * onto the folder list (the Browse button it replaces is gone), navigating deeper
 * keeps it there, and closing it with Select or Cancel puts it back on Browse.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

let capturedCallback: ((listing: Record<string, unknown>) => void) | null = null
const mockSetDirectoryListingCallback = vi.fn((cb: unknown) => {
  capturedCallback = cb as typeof capturedCallback
})

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      defaultProvider: 'claude-sdk',
      availableProviders: [],
      requestDirectoryListing: vi.fn(),
      setDirectoryListingCallback: mockSetDirectoryListingCallback,
      defaultCwd: null,
    }),
}))

import { CreateSessionModal } from './CreateSessionModal'

afterEach(() => {
  cleanup()
  capturedCallback = null
  mockSetDirectoryListingCallback.mockClear()
})

function openModal() {
  render(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} initialCwd="/home/user" knownCwds={[]} existingNames={[]} />)
}

function deliver(path: string, entries: { name: string; isDirectory: boolean }[]) {
  act(() => { capturedCallback!({ path, entries }) })
}

const folderList = () => screen.getByRole('group', { name: /folders in/i })

describe('folder browser focus (#9776)', () => {
  it('moves focus onto the folder list when Browse opens it', () => {
    openModal()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    expect(document.activeElement).toBe(folderList())
    // and it stays there when the listing arrives
    deliver('/home/user', [{ name: 'projects', isDirectory: true }])
    expect(document.activeElement).toBe(folderList())
  })

  it('names the list after the directory being shown', () => {
    openModal()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    expect(folderList().getAttribute('aria-label')).toBe('Folders in /home/user')
  })

  it('keeps focus on the list when the focused folder is replaced by the next listing', () => {
    openModal()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    deliver('/home/user', [{ name: 'projects', isDirectory: true }])
    const entry = screen.getByRole('button', { name: /projects/ })
    entry.focus()
    fireEvent.click(entry) // navigate: the entry unmounts while the next listing loads
    expect(document.activeElement).toBe(document.body)
    deliver('/home/user/projects', [{ name: 'app', isDirectory: true }])
    expect(document.activeElement).toBe(folderList())
  })

  it('returns focus to Browse when Cancel closes the folder browser', () => {
    openModal()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    fireEvent.click(screen.getByLabelText('Cancel'))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Browse directories' }))
  })

  it('returns focus to Browse when Select closes the folder browser, with the path filled in', () => {
    openModal()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    deliver('/home/user', [{ name: 'projects', isDirectory: true }])
    screen.getByLabelText('Select').focus()
    fireEvent.click(screen.getByLabelText('Select'))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Browse directories' }))
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/home/user')
  })

  it('does not move focus to Browse when the dialog is closed mid-browse and reopened', () => {
    const props = { onClose: vi.fn(), onCreate: vi.fn(), initialCwd: '/home/user', knownCwds: [], existingNames: [] }
    const view = render(<CreateSessionModal open {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    view.rerender(<CreateSessionModal open={false} {...props} />)
    view.rerender(<CreateSessionModal open {...props} />)
    // the browser was never closed by Select or Cancel, so nothing returns focus to Browse:
    // the dialog's own first control keeps it
    expect(document.activeElement).toBe(screen.getByLabelText('Session name'))
  })
})
