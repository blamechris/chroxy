/**
 * Tests for native folder picker integration in CreateSessionModal (#1473)
 *
 * When running in Tauri, the Browse button should use the native OS folder
 * picker via __TAURI_INTERNALS__.invoke('pick_directory'). In browser context,
 * it falls back to the server-based DirectoryBrowser.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { useState } from 'react'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      defaultProvider: 'claude-sdk',
      availableProviders: [],
      requestDirectoryListing: vi.fn(),
      setDirectoryListingCallback: vi.fn(),
      defaultCwd: null,
    }),
}))

import { CreateSessionModal } from './CreateSessionModal'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function RefusedModal() {
  const [error, setError] = useState<string | undefined>('Working directory not allowed')
  return (
    <CreateSessionModal
      open
      onClose={vi.fn()}
      onCreate={vi.fn()}
      initialCwd="/projects/refused"
      knownCwds={[]}
      existingNames={[]}
      serverError={error}
      onClearError={() => setError(undefined)}
    />
  )
}

const modalSource = fs.readFileSync(
  path.resolve(__dirname, './CreateSessionModal.tsx'),
  'utf-8',
)

describe('Native folder picker integration (#1473)', () => {
  it('clears the refusal and updates the folder and generated name on native selection (#9787)', async () => {
    const invoke = vi.fn().mockResolvedValue('/projects/corrected')
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
    render(<RefusedModal />)
    expect(screen.getByText('Working directory not allowed')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    })

    expect(invoke).toHaveBeenCalledExactlyOnceWith('pick_directory', { defaultPath: '/projects/refused' })
    expect(screen.getByLabelText('Working directory')).toHaveValue('/projects/corrected')
    expect(screen.getByLabelText('Session name')).toHaveValue('corrected')
    expect(screen.queryByText('Working directory not allowed')).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: /breadcrumb/i })).not.toBeInTheDocument()
  })

  it('preserves the refusal, folder and name when the native picker is cancelled (#9787)', async () => {
    const invoke = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
    render(<RefusedModal />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    })

    expect(invoke).toHaveBeenCalledExactlyOnceWith('pick_directory', { defaultPath: '/projects/refused' })
    expect(screen.getByText('Working directory not allowed')).toBeInTheDocument()
    expect(screen.getByLabelText('Working directory')).toHaveValue('/projects/refused')
    expect(screen.getByLabelText('Session name')).toHaveValue('refused')
    expect(screen.queryByRole('navigation', { name: /breadcrumb/i })).not.toBeInTheDocument()
  })

  it('detects Tauri via __TAURI_INTERNALS__ before opening native dialog', () => {
    expect(modalSource).toMatch(/__TAURI_INTERNALS__/)
  })

  it('invokes pick_directory Tauri command', () => {
    expect(modalSource).toMatch(/invoke\('pick_directory'/)
  })

  it('accesses __TAURI_INTERNALS__ for invoke', () => {
    expect(modalSource).toMatch(/__TAURI_INTERNALS__/)
  })

  it('falls back to server-based browser when not in Tauri', () => {
    // Should still have the setBrowsing(true) + handleBrowseNavigate path
    expect(modalSource).toMatch(/setBrowsing\(true\)/)
    expect(modalSource).toMatch(/handleBrowseNavigate\(startPath\)/)
  })

  it('passes defaultPath to pick_directory', () => {
    expect(modalSource).toMatch(/defaultPath:/)
  })

  it('updates CWD and name when folder is selected', () => {
    // After native selection, should set cwd and generate name
    expect(modalSource).toMatch(/setCwd\(selected\)/)
    expect(modalSource).toMatch(/suggestName\(selected/)
  })
})
