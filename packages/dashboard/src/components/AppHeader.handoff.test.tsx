/**
 * #8629 — the model button may live in the overflow menu. Opening the picker
 * from there closes the menu first and opens the modal one tick later (so the
 * menu's focus restore cannot pull focus out of the dialog). That deferred open
 * is a timer: it must not outlive the header.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'

vi.mock('../hooks/useCollapsedHeaderControls', () => ({ useCollapsedHeaderControls: () => ({ collapsed: new Set(['model']), shedCaptions: new Set() }) }))
vi.mock('./ChatSettingsDropdown', () => ({
  ChatSettingsDropdown: (p: { placement?: string; pickerOpen?: boolean; onPickerOpenChange?: (o: boolean) => void }) => (
    p.placement === 'menu'
      ? <button type="button" data-testid="menu-model" onClick={() => p.onPickerOpenChange?.(true)}>model</button>
      : <span data-testid="picker-state">{String(p.pickerOpen)}</span>
  ),
}))
vi.mock('./NotificationsWidget', () => ({ NotificationsWidget: () => null }))
vi.mock('./StatusBar', () => ({ StatusBar: () => null }))
vi.mock('./DevPreviewChip', () => ({ DevPreviewChip: () => null }))
vi.mock('./SessionCiChip', () => ({ SessionCiChip: () => null }))

const { AppHeader } = await import('./AppHeader')

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers() })

function renderHeader() {
  const props = {
    serverVersion: '0.11.4', connectionPhase: 'connected', serverPhase: null, isConnected: true, tunnelReady: true,
    devPreviews: [], sessionNotifications: [], onNewSession: vi.fn(), onToggleSkillsPanel: vi.fn(), onOpenSettings: vi.fn(),
  }
  return render(<AppHeader {...(props as unknown as Parameters<typeof AppHeader>[0])} />)
}

describe('AppHeader menu-to-modal hand-off (#8629)', () => {
  it('closes the menu, then opens the picker one tick later', () => {
    renderHeader()
    fireEvent.click(screen.getByTestId('header-settings-trigger'))
    fireEvent.click(screen.getByTestId('menu-model'))
    expect(screen.queryByTestId('header-settings-popover')).not.toBeInTheDocument()
    expect(screen.getByTestId('picker-state').textContent).toBe('false')
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByTestId('picker-state').textContent).toBe('true')
  })

  it('clears the pending hand-off when the header unmounts', () => {
    const { unmount } = renderHeader()
    fireEvent.click(screen.getByTestId('header-settings-trigger'))
    // Record only the timers the click itself starts (React and the menu keep timers of their own).
    const started: unknown[] = []
    const realSet = globalThis.setTimeout
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const handle = realSet(...args)
      started.push(handle)
      return handle
    }) as typeof setTimeout)
    fireEvent.click(screen.getByTestId('menu-model'))
    setSpy.mockRestore()
    expect(started.length).toBeGreaterThan(0)
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    unmount()
    const cleared = clearSpy.mock.calls.map(c => c[0])
    expect(started.some(h => cleared.includes(h as never))).toBe(true)
    // And nothing fires into the unmounted header afterwards.
    expect(() => act(() => { vi.advanceTimersByTime(10) })).not.toThrow()
  })
})
