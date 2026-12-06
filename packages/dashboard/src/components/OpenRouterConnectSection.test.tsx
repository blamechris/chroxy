/**
 * OpenRouterConnectSection tests (#9579): renders the status, sends connect with the
 * typed key and clears the input, shows success and the daemon's actionable errors,
 * and disconnects. The key is never rendered back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { OpenRouterConnectSection } from './OpenRouterConnectSection'
import type { ProviderConnectionEntry } from '../store/types'

const KEY = 'sk-or-v1-' + 'd4'.repeat(32)

const mockConnect = vi.fn(() => true)
const mockDisconnect = vi.fn(() => true)
const mockStatus = vi.fn(() => true)
let mockState: Record<string, unknown> = {}

function entry(over: Partial<ProviderConnectionEntry> = {}): ProviderConnectionEntry {
  return {
    connected: false, keySource: 'none', modelCount: null, envOverrides: false, warning: null, error: null,
    pendingRequestId: null, pendingAction: null, ...over,
  }
}

function setMockState(openrouter?: ProviderConnectionEntry, extra: Record<string, unknown> = {}) {
  mockState = {
    connectionPhase: 'connected',
    providerConnections: openrouter ? { openrouter } : {},
    connectProvider: mockConnect,
    disconnectProvider: mockDisconnect,
    requestProviderConnectionStatus: mockStatus,
    ...extra,
  }
}

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector(mockState),
}))

beforeEach(() => {
  mockConnect.mockClear().mockImplementation(() => true)
  mockDisconnect.mockClear()
  mockStatus.mockClear()
  setMockState(entry())
})
afterEach(cleanup)

describe('OpenRouterConnectSection', () => {
  it('renders the section, a password input and the next-step hint, and probes status on open', () => {
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.getByTestId('openrouter-connect-section')).toBeTruthy()
    const input = screen.getByTestId('openrouter-key-input') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.autocomplete).toBe('off')
    expect(screen.getByTestId('openrouter-next-step').textContent).toContain('pick a model from the model picker')
    expect(screen.getByTestId('openrouter-status').textContent).toContain('Not connected')
    expect(mockStatus).toHaveBeenCalledWith('openrouter')
  })

  it('does not probe while the panel is closed', () => {
    render(<OpenRouterConnectSection isOpen={false} />)
    expect(mockStatus).not.toHaveBeenCalled()
  })

  it('Connect is disabled until a key is typed, sends the trimmed key, and keeps it until the daemon accepts', () => {
    const { rerender } = render(<OpenRouterConnectSection isOpen />)
    const button = screen.getByTestId('openrouter-connect-button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    const input = screen.getByTestId('openrouter-key-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: `  ${KEY} ` } })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(mockConnect).toHaveBeenCalledWith('openrouter', KEY)

    // in flight: still there
    setMockState(entry({ pendingRequestId: 'r1', pendingAction: 'connect' }))
    rerender(<OpenRouterConnectSection isOpen />)
    expect((screen.getByTestId('openrouter-key-input') as HTMLInputElement).value).toContain(KEY)

    // rejected: still there, so it can be corrected
    setMockState(entry({ error: { code: 'PROVIDER_KEY_REJECTED', message: 'OpenRouter rejected this key' } }))
    rerender(<OpenRouterConnectSection isOpen />)
    expect((screen.getByTestId('openrouter-key-input') as HTMLInputElement).value).toContain(KEY)

    // retry then success: cleared
    setMockState(entry({ pendingRequestId: 'r2', pendingAction: 'connect' }))
    rerender(<OpenRouterConnectSection isOpen />)
    setMockState(entry({ connected: true, keySource: 'store', modelCount: 3 }))
    rerender(<OpenRouterConnectSection isOpen />)
    expect((screen.getByTestId('openrouter-key-input') as HTMLInputElement).value).toBe('')
  })

  it('stops saying "Checking…" after the probe timeout when the daemon never answers', () => {
    vi.useFakeTimers()
    try {
      setMockState(undefined)
      render(<OpenRouterConnectSection isOpen />)
      expect(screen.getByTestId('openrouter-status').textContent).toContain('Checking')
      expect(screen.queryByTestId('openrouter-status-timeout')).toBeNull()
      act(() => { vi.advanceTimersByTime(15_001) })
      expect(screen.getByTestId('openrouter-status-timeout').textContent).toContain('Could not get the OpenRouter status from this daemon')
      expect(screen.getByTestId('openrouter-status').textContent).not.toContain('Checking')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows an inline error and keeps the key out of the DOM when the socket is closed', () => {
    mockConnect.mockImplementation(() => false)
    render(<OpenRouterConnectSection isOpen />)
    fireEvent.change(screen.getByTestId('openrouter-key-input'), { target: { value: KEY } })
    fireEvent.click(screen.getByTestId('openrouter-connect-button'))
    expect(screen.getByTestId('openrouter-ws-closed')).toBeTruthy()
    expect(document.body.textContent?.includes(KEY)).toBe(false)
  })

  it('shows a pending state while a connect is in flight', () => {
    setMockState(entry({ pendingRequestId: 'r1', pendingAction: 'connect' }))
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.getByTestId('openrouter-status').textContent).toContain('Checking your key')
    expect((screen.getByTestId('openrouter-key-input') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId('openrouter-connect-button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('renders "Connected: N models" and a Disconnect button when connected', () => {
    setMockState(entry({ connected: true, keySource: 'store', modelCount: 312 }))
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.getByTestId('openrouter-status').textContent).toContain('Connected: 312 models')
    fireEvent.click(screen.getByTestId('openrouter-disconnect-button'))
    expect(mockDisconnect).toHaveBeenCalledWith('openrouter')
  })

  it('has no Disconnect button when not connected', () => {
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.queryByTestId('openrouter-disconnect-button')).toBeNull()
  })

  it('renders the daemon error as an alert', () => {
    setMockState(entry({ error: { code: 'PROVIDER_KEY_REJECTED', message: 'OpenRouter rejected this key — check it at https://openrouter.ai/settings/keys' } }))
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.getByTestId('openrouter-error').textContent).toContain('rejected this key')
  })

  it('notes an environment override and a warning', () => {
    setMockState(entry({ connected: true, modelCount: null, envOverrides: true, warning: 'The model list could not be loaded yet.' }))
    render(<OpenRouterConnectSection isOpen />)
    expect(screen.getByTestId('openrouter-env-note').textContent).toContain('OPENROUTER_API_KEY')
    expect(screen.getByTestId('openrouter-warning').textContent).toContain('model list')
    expect(screen.getByTestId('openrouter-status').textContent).toContain('Connected')
  })

  it('gives its controls a 44px minimum tap target', () => {
    render(<OpenRouterConnectSection isOpen />)
    const style = (screen.getByTestId('openrouter-connect-button') as HTMLButtonElement).style
    expect(style.minHeight).toBe('44px')
    expect(style.minWidth).toBe('44px')
    expect((screen.getByTestId('openrouter-key-input') as HTMLInputElement).style.minHeight).toBe('44px')
  })
})
