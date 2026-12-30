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
  { id: 'auto', label: 'Auto' },
  { id: 'plan', label: 'Plan' },
]

let live = { permissionMode: 'approve' as string | null }

function makeProps(overrides: Partial<UseTauriMenuWiringArgs> = {}): UseTauriMenuWiringArgs {
  return {
    onNewSession: vi.fn(),
    onShowQr: vi.fn(),
    openSettings: vi.fn(),
    setSidebarOpen: vi.fn(),
    // Like the store, the setter writes the mode once it has "sent".
    setPermissionMode: vi.fn((m: string) => { live.permissionMode = m; return { status: 'sent' as const, requestId: `menu-${m}` } }),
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
    live = { permissionMode: 'approve' }
    const props = makeProps()
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('acceptEdits')
  })

  it('skips a mode the provider cannot honour', () => {
    live = { permissionMode: 'approve' }
    const roster = [ROSTER[0]!, { ...ROSTER[1]!, supported: false }, ROSTER[3]!]
    const props = makeProps({ permissionModes: roster })
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('plan')
  })

  it('sends nothing when the select is not usable', () => {
    live = { permissionMode: 'approve' }
    const props = makeProps({ permissionModeCycleEnabled: false })
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).not.toHaveBeenCalled()
  })

  it('wraps from the last mode back to the first', () => {
    live = { permissionMode: 'plan' }
    const props = makeProps()
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('approve')
  })

  it('skips Auto when the server has gated it off', () => {
    live = { permissionMode: 'acceptEdits' }
    const props = makeProps({ autoPermissionModeAllowed: false })
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('plan')
  })

  it('reaches Auto when the server allows it', () => {
    live = { permissionMode: 'acceptEdits' }
    const props = makeProps({ autoPermissionModeAllowed: true })
    vi.spyOn(useConnectionStore, 'getState').mockImplementation(() => live as never)
    renderHook(() => useTauriMenuWiring(props))
    emitCycle()
    expect(props.setPermissionMode).toHaveBeenCalledExactlyOnceWith('auto')
  })
})
