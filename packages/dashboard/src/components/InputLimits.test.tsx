/**
 * #9797: the New Session name and folder inputs and the tab Rename field stop at
 * the daemon's limits, taken from the one definition in @chroxy/protocol (a test
 * that hard-coded 200/4096 here would not notice the two drifting apart).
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

  it('New Session: the folder input stops at FOLDER_PATH_MAX_LENGTH', () => {
    render(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    expect(screen.getByLabelText('Working directory').getAttribute('maxlength')).toBe(String(FOLDER_PATH_MAX_LENGTH))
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
