/**
 * FileOpenPalette — tests for the Cmd+P quick-open file palette (#6473).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { FileOpenPalette } from './FileOpenPalette'

const mockFetchFileList = vi.fn()
const mockOpenFileInBrowser = vi.fn()
let mockFiles: any = null

vi.mock('../store/connection', () => {
  const storeState = () => ({
    fetchFileList: mockFetchFileList,
    filePickerFiles: mockFiles,
    openFileInBrowser: mockOpenFileInBrowser,
  })
  const useConnectionStore = Object.assign(
    (selector: any) => selector(storeState()),
    { getState: () => storeState(), setState: () => {} },
  )
  return { useConnectionStore }
})

afterEach(() => cleanup())
beforeEach(() => {
  vi.clearAllMocks()
  mockFiles = [
    { path: 'src/index.ts', type: 'file', size: 100 },
    { path: 'src/App.tsx', type: 'file', size: 200 },
    { path: 'README.md', type: 'file', size: 50 },
  ]
})

describe('FileOpenPalette (#6473)', () => {
  it('does not render when closed', () => {
    render(<FileOpenPalette isOpen={false} onClose={() => {}} />)
    expect(screen.queryByTestId('file-open-palette')).toBeNull()
    expect(mockFetchFileList).not.toHaveBeenCalled()
  })

  it('fetches the file list and renders files when opened', async () => {
    render(<FileOpenPalette isOpen={true} onClose={() => {}} />)
    expect(mockFetchFileList).toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByTestId('file-open-palette-input')).toBeTruthy()
      expect(screen.getByTestId('file-open-item-src/index.ts')).toBeTruthy()
      expect(screen.getByTestId('file-open-item-README.md')).toBeTruthy()
    })
  })

  it('filters files by the typed query', async () => {
    render(<FileOpenPalette isOpen={true} onClose={() => {}} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.change(input, { target: { value: 'readme' } })
    await waitFor(() => {
      expect(screen.getByTestId('file-open-item-README.md')).toBeTruthy()
      expect(screen.queryByTestId('file-open-item-src/index.ts')).toBeNull()
    })
  })

  describe('fuzzy ranking (#6758)', () => {
    beforeEach(() => {
      mockFiles = [
        { path: 'docs/unconcatenation.md', type: 'file', size: 1 },
        { path: 'src/components/Cons.tsx', type: 'file', size: 1 },
        { path: 'src/connection.ts', type: 'file', size: 1 },
      ]
    })
    const shownPaths = () =>
      screen.getAllByRole('option').map(o => o.querySelector('.file-open-palette-path')?.textContent)

    it('lists scattered-letter matches with the closest first', async () => {
      render(<FileOpenPalette isOpen={true} onClose={() => {}} />)
      const input = await screen.findByTestId('file-open-palette-input')
      fireEvent.change(input, { target: { value: 'cnctn' } })
      await waitFor(() => {
        expect(shownPaths()).toEqual(['src/connection.ts', 'docs/unconcatenation.md'])
      })
    })

    it('Enter opens the first ranked row, not the first row of the server list', async () => {
      const onClose = vi.fn()
      render(<FileOpenPalette isOpen={true} onClose={onClose} />)
      const input = await screen.findByTestId('file-open-palette-input')
      fireEvent.change(input, { target: { value: 'co' } })
      await waitFor(() => { expect(shownPaths()[0]).toBe('src/connection.ts') })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/connection.ts')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('opens the first file on Enter and closes', async () => {
    const onClose = vi.fn()
    render(<FileOpenPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/index.ts')
    expect(onClose).toHaveBeenCalled()
  })

  // #8064 — the Enter that commits an IME composition must not be read as
  // "open the highlighted file".
  it('does not open the highlighted file on Enter during IME composition', async () => {
    const onClose = vi.fn()
    render(<FileOpenPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(mockOpenFileInBrowser).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('arrow-down then Enter opens the second file', async () => {
    const onClose = vi.fn()
    render(<FileOpenPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/App.tsx')
  })

  it('opens a file on click', async () => {
    const onClose = vi.fn()
    render(<FileOpenPalette isOpen={true} onClose={onClose} />)
    const item = await screen.findByTestId('file-open-item-README.md')
    fireEvent.mouseDown(item)
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('README.md')
    expect(onClose).toHaveBeenCalled()
  })

  it('closes on Escape without opening a file', async () => {
    const onClose = vi.fn()
    render(<FileOpenPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    expect(mockOpenFileInBrowser).not.toHaveBeenCalled()
  })

  it('shows an empty state when the filter matches nothing', async () => {
    render(<FileOpenPalette isOpen={true} onClose={() => {}} />)
    const input = await screen.findByTestId('file-open-palette-input')
    fireEvent.change(input, { target: { value: 'zzz-no-match' } })
    await waitFor(() => expect(screen.getByTestId('file-open-palette-empty')).toBeTruthy())
  })
})
