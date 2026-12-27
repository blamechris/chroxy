/**
 * #9797: the New Session name input and the tab Rename field stop at the daemon's
 * limits, and the folder input flags a path past its limit, all taken from the one
 * definition in @chroxy/protocol (a test that hard-coded 200/4096 here would not
 * notice the two drifting apart).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { SESSION_NAME_MAX_LENGTH, FOLDER_PATH_MAX_LENGTH } from '@chroxy/protocol'

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      defaultProvider: 'claude-sdk',
      availableProviders: [],
      requestDirectoryListing: vi.fn(),
      setDirectoryListingCallback: vi.fn(),
      requestDirectoryListingFor: vi.fn(() => () => {}),
      requestGitRepoCheck: vi.fn(),
      setGitRepoCheckCallback: vi.fn(),
      requestSessionPreset: vi.fn(() => true),
      sessionPresetSnapshots: {},
      defaultCwd: null,
    }),
}))

import { CreateSessionModal } from './CreateSessionModal'
import { SessionBar } from './SessionBar'

afterEach(cleanup)

describe('dashboard inputs use the protocol limits (#9797)', () => {
  it('New Session: the name input stops at SESSION_NAME_MAX_LENGTH', () => {
    render(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    expect(screen.getByLabelText('Session name').getAttribute('maxlength')).toBe(String(SESSION_NAME_MAX_LENGTH))
  })

  // The folder field keeps every character typed or pasted (#9792): a cap would
  // silently cut a pasted path into a different one. A path past the limit is
  // flagged in place instead, with the limit taken from the protocol.
  it('New Session: the folder input has no cap and flags a path past FOLDER_PATH_MAX_LENGTH', () => {
    render(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    const input = screen.getByLabelText('Working directory')
    expect(input.getAttribute('maxlength')).toBeNull()
    fireEvent.change(input, { target: { value: '/' + 'a'.repeat(FOLDER_PATH_MAX_LENGTH) } })
    expect(screen.getByRole('alert').textContent).toContain(`at most ${FOLDER_PATH_MAX_LENGTH} characters`)
  })

  it('tab Rename: the field stops at SESSION_NAME_MAX_LENGTH', () => {
    render(
      <SessionBar
        sessions={[{ sessionId: 's1', name: 'Default', isBusy: false, isActive: true }]}
        onSwitch={vi.fn()}
        onClose={vi.fn()}
        onRename={vi.fn()}
        onNewSession={vi.fn()}
      />,
    )
    fireEvent.doubleClick(screen.getByText('Default'))
    expect(screen.getByDisplayValue('Default').getAttribute('maxlength')).toBe(String(SESSION_NAME_MAX_LENGTH))
  })
})
