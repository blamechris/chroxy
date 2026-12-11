/**
 * SymbolSearchPalette — tests for the Cmd+Shift+O fuzzy symbol search (#6476).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { SymbolSearchPalette } from './SymbolSearchPalette'

const mockRequestWorkspaceSymbols = vi.fn()
const mockOpenFileInBrowser = vi.fn()
let mockWorkspaceSymbols: any = null

vi.mock('../store/connection', () => {
  const storeState = () => ({
    requestWorkspaceSymbols: mockRequestWorkspaceSymbols,
    workspaceSymbols: mockWorkspaceSymbols,
    workspaceSymbolsLoading: false,
    // #8404 — the palettes read the connection phase (via useIdeRequestStatus).
    connectionPhase: 'connected',
    serverCapabilities: { ide: true },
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
  mockWorkspaceSymbols = {
    path: null, truncated: false, error: null,
    symbols: [
      { name: 'parseSymbols', kind: 'function', file: 'src/ide/symbols.js', line: 42, exported: true },
      { name: 'Widget', kind: 'class', file: 'src/ui/Widget.tsx', line: 10, exported: true },
      { name: 'helper', kind: 'function', file: 'src/util.ts', line: 5, exported: false },
    ],
  }
})

describe('SymbolSearchPalette (#6476)', () => {
  it('does not render when closed', () => {
    render(<SymbolSearchPalette isOpen={false} onClose={() => {}} />)
    expect(screen.queryByTestId('symbol-search-palette')).toBeNull()
    expect(mockRequestWorkspaceSymbols).not.toHaveBeenCalled()
  })

  it('requests the workspace symbols and renders them when opened', async () => {
    render(<SymbolSearchPalette isOpen={true} onClose={() => {}} />)
    expect(mockRequestWorkspaceSymbols).toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByTestId('symbol-search-item-parseSymbols')).toBeTruthy()
      expect(screen.getByTestId('symbol-search-item-Widget')).toBeTruthy()
    })
  })

  it('filters symbols by the typed query', async () => {
    render(<SymbolSearchPalette isOpen={true} onClose={() => {}} />)
    const input = await screen.findByTestId('symbol-search-input')
    fireEvent.change(input, { target: { value: 'widget' } })
    await waitFor(() => {
      expect(screen.getByTestId('symbol-search-item-Widget')).toBeTruthy()
      expect(screen.queryByTestId('symbol-search-item-parseSymbols')).toBeNull()
    })
  })

  describe('fuzzy ranking (#6758)', () => {
    beforeEach(() => {
      mockWorkspaceSymbols = {
        path: null, truncated: false, error: null,
        symbols: [
          { name: 'compressedSymbolTable', kind: 'function', file: 'src/a.js', line: 1, exported: true },
          { name: 'parseSymbols', kind: 'function', file: 'src/ide/symbols.js', line: 42, exported: true },
          { name: 'ParseSymbolsCache', kind: 'class', file: 'src/b.js', line: 7, exported: true },
        ],
      }
    })
    const shownNames = () =>
      screen.getAllByRole('option').map(o => o.querySelector('.file-open-palette-path')?.textContent)

    it('matches letters in order and lists the closest match first', async () => {
      render(<SymbolSearchPalette isOpen={true} onClose={() => {}} />)
      const input = await screen.findByTestId('symbol-search-input')
      fireEvent.change(input, { target: { value: 'prsmb' } })
      await waitFor(() => {
        expect(shownNames()).toEqual(['parseSymbols', 'ParseSymbolsCache', 'compressedSymbolTable'])
      })
    })

    it('Enter jumps to the first ranked symbol', async () => {
      const onClose = vi.fn()
      render(<SymbolSearchPalette isOpen={true} onClose={onClose} />)
      const input = await screen.findByTestId('symbol-search-input')
      fireEvent.change(input, { target: { value: 'parse' } })
      await waitFor(() => { expect(shownNames()[0]).toBe('parseSymbols') })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/ide/symbols.js', 42)
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('jumps to file:line on Enter (opens the file at the symbol line)', async () => {
    const onClose = vi.fn()
    render(<SymbolSearchPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('symbol-search-input')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/ide/symbols.js', 42)
    expect(onClose).toHaveBeenCalled()
  })

  // #8064 — the Enter that commits an IME composition must not be read as
  // "jump to the highlighted symbol".
  it('does not jump to the highlighted symbol on Enter during IME composition', async () => {
    const onClose = vi.fn()
    render(<SymbolSearchPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('symbol-search-input')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(mockOpenFileInBrowser).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('arrow-down then Enter jumps to the second symbol', async () => {
    render(<SymbolSearchPalette isOpen={true} onClose={() => {}} />)
    const input = await screen.findByTestId('symbol-search-input')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/ui/Widget.tsx', 10)
  })

  it('jumps on click', async () => {
    const onClose = vi.fn()
    render(<SymbolSearchPalette isOpen={true} onClose={onClose} />)
    const item = await screen.findByTestId('symbol-search-item-helper')
    fireEvent.mouseDown(item)
    expect(mockOpenFileInBrowser).toHaveBeenCalledWith('src/util.ts', 5)
  })

  it('closes on Escape without jumping', async () => {
    const onClose = vi.fn()
    render(<SymbolSearchPalette isOpen={true} onClose={onClose} />)
    const input = await screen.findByTestId('symbol-search-input')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    expect(mockOpenFileInBrowser).not.toHaveBeenCalled()
  })
})
