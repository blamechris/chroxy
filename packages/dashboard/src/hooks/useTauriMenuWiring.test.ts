/**
 * useTauriMenuWiring — the "Cycle Permission Mode" menu item (#6761).
 *
 * The menu item (`Shift+Alt+P` accelerator, event
 * `menu://view-toggle-plan-mode`) and the keyboard shortcut of the same chord
 * both call `cyclePermissionMode`, so the desktop app does the same thing
 * whichever one the key press reaches: it advances through the modes the
 * header select offers, through the select's own `setPermissionMode`.
 *
 * Uses the real Tauri v2 event-bridge mock (mirrors useTauriMenuEvents.test.ts)
 * rather than mocking `useTauriMenuEvents`, so the whole chain from event to
 * `setPermissionMode` is exercised.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, cleanup } from '@testing-library/react'
import { useTauriMenuWiring, type UseTauriMenuWiringArgs } from './useTauriMenuWiring'
import { useConnectionStore } from '../store/connection'

type Handler = (event: { payload: unknown }) => void
let listeners: Map<string, Handler[]>

function setupTauriMock() {
  listeners = new Map()
  const mockListen = vi.fn(async (event: string, handler: Handler) => {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event)!.push(handler)
    return vi.fn()
  })
  Object.defineProperty(window, '__TAURI__', {
    value: { event: { listen: mockListen } },
    writable: true,
    configurable: true,
  })
}

function clearTauriMock() {
  delete (window as unknown as Record<string, unknown>).__TAURI__
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
}

function emitCycle() {
  const handlers = listeners.get('menu://view-toggle-plan-mode') || []
  handlers.forEach(h => h({ payload: undefined }))
}

const ROSTER = [
  { id: 'approve', label: 'Approve' },
  { id: 'acceptEdits', label: 'Accept edits' },
  { id: 'plan', label: 'Plan' },
]

function makeProps(overrides: Partial<UseTauriMenuWiringArgs> = {}): UseTauriMenuWiringArgs {
  return {
    onNewSession: vi.fn(),
    onShowQr: vi.fn(),
    openSettings: vi.fn(),
    setSidebarOpen: vi.fn(),
    setPermissionMode: vi.fn(),
    permissionModes: ROSTER,
    permissionModeCycleEnabled: true,
    ...overrides,
  }
}

describe('useTauriMenuWiring — Cycle Permission Mode menu item (#6761)', () => {
  beforeEach(() => {
    setupTauriMock()
  })

  afterEach(() => {
    clearTauriMock()
    cleanup()
    vi.restoreAllMocks()
  })

  it('advances to the next mode the select offers', () => {
    const props = makeProps()
    vi.spyOn(useConnectionStore, 'getState').mockReturnValue({ permissionMode: 'approve' } as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('acceptEdits')
  })

  it('skips a mode the provider cannot honour', () => {
    const roster = [ROSTER[0]!, { ...ROSTER[1]!, supported: false }, ROSTER[2]!]
    const props = makeProps({ permissionModes: roster })
    vi.spyOn(useConnectionStore, 'getState').mockReturnValue({ permissionMode: 'approve' } as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('plan')
  })

  it('sends nothing when the select is not usable', () => {
    const props = makeProps({ permissionModeCycleEnabled: false })
    vi.spyOn(useConnectionStore, 'getState').mockReturnValue({ permissionMode: 'approve' } as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).not.toHaveBeenCalled()
  })
})
