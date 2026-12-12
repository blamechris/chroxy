/**
 * The permission-mode cycle driven through the REAL store, the REAL message
 * handler and a mocked socket (#6761): when its status line may appear, and what
 * a declined Auto confirmation does to the cycle.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const lsStore: Record<string, string> = {}
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => lsStore[k] ?? null,
    setItem: (k: string, v: string) => { lsStore[k] = v },
    removeItem: (k: string) => { delete lsStore[k] },
    clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k] },
    get length() { return Object.keys(lsStore).length },
    key: (i: number) => Object.keys(lsStore)[i] ?? null,
  },
  writable: true,
})

vi.mock('../utils/auth', () => ({ getAuthToken: () => 'local-token' }))

const { useConnectionStore, createEmptySessionState } = await import('./connection')
const { handleMessage, stopHeartbeat, clearDeltaBuffers, clearPermissionSplits, resetReplayFlags } =
  await import('./message-handler')
const { cyclePermissionMode } = await import('../lib/permission-mode-cycle')
const { armPermissionModeNotice, cancelPermissionModeNotice, PERMISSION_MODE_NOTICE_BOUND_MS } =
  await import('./permission-mode-notice')

type State = ReturnType<typeof useConnectionStore.getState>
const get = () => useConnectionStore.getState()
const ctx = () => ({ url: 'wss://t', token: 'tok', socket: null, isReconnect: false, silent: false })
const receive = (msg: Record<string, unknown>) => handleMessage(msg as never, ctx() as never)

const ROSTER = [
  { id: 'approve', label: 'Approve' },
  { id: 'acceptEdits', label: 'Accept edits' },
  { id: 'auto', label: 'Auto' },
  { id: 'plan', label: 'Plan' },
]
let sent: Array<Record<string, unknown>>

function seed(mode: string) {
  useConnectionStore.setState({
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }, { sessionId: 's2', name: 's2', provider: 'claude-sdk' }],
    activeSessionId: 's1',
    sessionStates: {
      s1: { ...createEmptySessionState(), permissionMode: mode },
      s2: { ...createEmptySessionState(), permissionMode: 'approve' },
    },
    permissionMode: mode,
    connectionPhase: 'connected',
    infoNotifications: [],
    socket: { readyState: WebSocket.OPEN, send: (d: string) => { sent.push(JSON.parse(d)) }, close: vi.fn() },
  } as unknown as Partial<State>)
}

function press(allowAuto = true) {
  cyclePermissionMode({
    roster: ROSTER,
    autoPermissionModeAllowed: allowAuto,
    enabled: true,
    getCurrentMode: () => get().permissionMode,
    setPermissionMode: (m) => get().setPermissionMode(m),
    armNotice: armPermissionModeNotice,
    cancelNotice: cancelPermissionModeNotice,
  })
}

const notices = () => get().infoNotifications.map(n => n.message)
const modeFrames = () => sent.filter(f => f.type === 'set_permission_mode')

beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  sent = []
  cancelPermissionModeNotice()
  seed('approve')
})
afterEach(() => {
  vi.restoreAllMocks()
  cancelPermissionModeNotice()
  stopHeartbeat()
})

describe('cycle status line follows the daemon, not the optimistic write', () => {
  it('shows nothing at press time, and once when the daemon accepts', () => {
    press()
    expect(modeFrames()).toHaveLength(1)
    expect(modeFrames()[0]!.mode).toBe('acceptEdits')
    expect(get().permissionMode).toBe('acceptEdits') // optimistic
    expect(notices()).toEqual([])
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual(['Permission mode: Accept edits'])
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual(['Permission mode: Accept edits'])
  })

  it('a refused change shows no success notice at any point and the mode is rolled back', () => {
    press()
    const requestId = modeFrames()[0]!.requestId
    receive({ type: 'error', requestId, code: 'PERMISSION_MODE_NOT_APPLIED', message: 'busy' })
    expect(get().permissionMode).toBe('approve')
    expect(notices()).toEqual([])
    // A later unrelated acceptance of the same mode must not resurrect it.
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual([])
  })

  it('a change that did not come from this press never shows the notice', () => {
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'plan' })
    expect(notices()).toEqual([])
    press() // armed for acceptEdits; another client sets plan meanwhile
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'plan' })
    expect(notices()).toEqual([])
  })

  it('is dropped by a session switch', () => {
    press()
    get().switchSession('s2')
    expect(get().activeSessionId).toBe('s2')
    get().switchSession('s1') // back on the pressed session before the frame lands
    expect(get().activeSessionId).toBe('s1')
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual([])
  })

  it('is dropped when the connection ends', () => {
    press()
    get().disconnect()
    // Reconnected on the same session before the frame lands.
    seed('acceptEdits')
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual([])
  })

  it('is dropped after the bound', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    press()
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + PERMISSION_MODE_NOTICE_BOUND_MS + 1)
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual([])
  })

  it('a later accepted press replaces the earlier notice instead of stacking', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false) // the second press passes over Auto
    press()
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    press()
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'plan' })
    expect(notices()).toEqual(['Permission mode: Plan'])
  })
})

describe('a declined Auto confirmation does not trap the cycle', () => {
  it('moves on to Plan in the same press, asks once, and never names Auto', () => {
    seed('acceptEdits')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    press()
    expect(confirm).toHaveBeenCalledOnce()
    expect(modeFrames().map(f => f.mode)).toEqual(['plan'])
    expect(get().permissionMode).toBe('plan')
    // Repeated presses reach the remaining modes.
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'plan' })
    press()
    expect(modeFrames().map(f => f.mode)).toEqual(['plan', 'approve'])
    press()
    expect(modeFrames().map(f => f.mode)).toEqual(['plan', 'approve', 'acceptEdits'])
  })

  it('sends Auto, confirmed, when the confirmation is accepted', () => {
    seed('acceptEdits')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    press()
    expect(confirm).toHaveBeenCalledOnce()
    expect(modeFrames()).toHaveLength(1)
    expect(modeFrames()[0]).toMatchObject({ mode: 'auto', confirmed: true })
  })

  it('sends nothing at all when the select is unusable', () => {
    seed('acceptEdits')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    cyclePermissionMode({
      roster: ROSTER, autoPermissionModeAllowed: true, enabled: false,
      getCurrentMode: () => get().permissionMode, setPermissionMode: (m) => get().setPermissionMode(m),
    })
    expect(confirm).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })
})
