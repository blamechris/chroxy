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
const { armPermissionModeNotice, cancelPermissionModeNotice, _testPermissionModeNoticePending, PERMISSION_MODE_NOTICE_BOUND_MS } =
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
  })
}

const notices = () => get().infoNotifications.map(n => n.message)
const modeFrames = () => sent.filter(f => f.type === 'set_permission_mode')

function accept(index: number) {
  const frame = modeFrames()[index]!
  receive({ type: 'permission_mode_changed', sessionId: 's1', mode: frame.mode })
  receive({ type: 'session_action_ack', sessionId: 's1', requestId: frame.requestId })
}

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
    accept(0)
    expect(notices()).toEqual(['Permission mode: Accept edits'])
    accept(0)
    expect(notices()).toEqual(['Permission mode: Accept edits'])
  })

  it('a refused change shows no success notice at any point and the mode is rolled back', () => {
    press()
    const requestId = modeFrames()[0]!.requestId
    receive({ type: 'error', requestId, code: 'PERMISSION_MODE_NOT_APPLIED', message: 'busy' })
    expect(get().permissionMode).toBe('approve')
    expect(notices()).toEqual([])
    // A later unrelated acceptance of the same mode must not resurrect it.
    accept(0)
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
    accept(0)
    expect(notices()).toEqual([])
  })

  it('is dropped when the connection ends', () => {
    press()
    get().disconnect()
    // Reconnected on the same session before the frame lands.
    seed('acceptEdits')
    accept(0)
    expect(notices()).toEqual([])
  })

  it('is dropped after the bound', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    press()
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + PERMISSION_MODE_NOTICE_BOUND_MS + 1)
    accept(0)
    expect(notices()).toEqual([])
  })

  it('a later accepted press replaces the earlier notice instead of stacking', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false) // the second press passes over Auto
    press()
    accept(0)
    press()
    accept(1)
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
    accept(0)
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

describe('#9737 — request-scoped notices and send outcomes', () => {
  it.each([
    'PERMISSION_MODE_NOT_APPLIED', 'AUTO_MODE_DISABLED_BY_CONFIG',
    'AUTO_MODE_FORBIDDEN_BOUND_CLIENT', 'INVALID_PERMISSION_MODE', 'CAPABILITY_NOT_SUPPORTED',
  ])('clears only the refused request for %s', (code) => {
    press()
    receive({ type: 'error', requestId: modeFrames()[0]!.requestId, code, message: 'refused' })
    expect(_testPermissionModeNoticePending()).toBe(false)
    accept(0)
    expect(notices()).toEqual([])
  })

  it.each([true, false])('keeps the accepted first press when refusal arrives first: %s', (refusalFirst) => {
    press(false) // acceptEdits
    press(false) // plan, before the first reply
    const refuse = () => receive({ type: 'error', requestId: modeFrames()[1]!.requestId, code: 'PERMISSION_MODE_NOT_APPLIED', message: 'busy' })
    if (refusalFirst) refuse()
    accept(0)
    if (!refusalFirst) refuse()
    expect(notices()).toEqual(['Permission mode: Accept edits'])
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it.each([true, false])('keeps the accepted second press when refusal arrives first: %s', (refusalFirst) => {
    press(false)
    press(false)
    const refuse = () => receive({ type: 'error', requestId: modeFrames()[0]!.requestId, code: 'INVALID_PERMISSION_MODE', message: 'refused' })
    if (refusalFirst) refuse()
    accept(1)
    if (!refusalFirst) refuse()
    expect(notices()).toEqual(['Permission mode: Plan'])
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it.each([[0, 1], [1, 0]])('shows the last accepted press in reply order %s then %s', (first, last) => {
    press(false)
    press(false)
    accept(first)
    accept(last)
    expect(notices()).toEqual([last === 0 ? 'Permission mode: Accept edits' : 'Permission mode: Plan'])
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it('does not mistake another client changing to the same mode for this request succeeding', () => {
    press()
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    expect(notices()).toEqual([])
    accept(0)
    expect(notices()).toEqual(['Permission mode: Accept edits'])
  })

  it('keeps an accepted notice when a second press lands between its broadcast and acknowledgment', () => {
    press(false)
    receive({ type: 'permission_mode_changed', sessionId: 's1', mode: 'acceptEdits' })
    press(false)
    receive({ type: 'session_action_ack', sessionId: 's1', requestId: modeFrames()[0]!.requestId })
    receive({ type: 'error', requestId: modeFrames()[1]!.requestId, code: 'PERMISSION_MODE_NOT_APPLIED', message: 'busy' })
    expect(notices()).toEqual(['Permission mode: Accept edits'])
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it('ignores unrelated acknowledgments and refusals while its request is pending', () => {
    press()
    receive({ type: 'error', requestId: 'unrelated', code: 'PERMISSION_MODE_NOT_APPLIED', message: 'busy' })
    receive({ type: 'session_action_ack', requestId: 'unrelated', sessionId: 's1' })
    expect(_testPermissionModeNoticePending()).toBe(true)
    expect(notices()).toEqual([])
    accept(0)
    expect(notices()).toEqual(['Permission mode: Accept edits'])
  })

  it('does not try another mode or leave a notice when an open socket send fails', () => {
    const send = vi.fn(() => { throw new Error('socket closed during send') })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send } as unknown as WebSocket })
    press(false)
    expect(send).toHaveBeenCalledOnce()
    expect(get().permissionMode).toBe('approve')
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it('leaves no notice when the setter throws', () => {
    expect(() => cyclePermissionMode({
      roster: ROSTER, autoPermissionModeAllowed: false, enabled: true,
      getCurrentMode: () => 'approve',
      setPermissionMode: () => { throw new Error('setter failed') },
      armNotice: armPermissionModeNotice,
    })).toThrow('setter failed')
    expect(_testPermissionModeNoticePending()).toBe(false)
  })

  it('returns distinct sent, declined and failed outcomes from the setter', () => {
    expect(get().setPermissionMode('plan')).toEqual({ status: 'sent', requestId: modeFrames()[0]!.requestId })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    expect(get().setPermissionMode('auto')).toEqual({ status: 'declined' })
    confirm.mockReturnValue(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send: () => { throw new Error('closed') } } as unknown as WebSocket })
    expect(get().setPermissionMode('auto')).toEqual({ status: 'failed' })
    useConnectionStore.setState({ socket: null })
    expect(get().setPermissionMode('approve')).toEqual({ status: 'failed' })
  })
})
