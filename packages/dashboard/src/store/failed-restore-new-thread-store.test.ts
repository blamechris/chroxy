import { it, expect, vi, beforeEach, afterEach } from 'vitest'

const lsStore: Record<string, string> = {}
const localStorageMock = {
  getItem: vi.fn((key: string) => lsStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { lsStore[key] = value }),
  removeItem: vi.fn((key: string) => { delete lsStore[key] }),
  clear: vi.fn(() => { for (const k of Object.keys(lsStore)) delete lsStore[k] }),
  get length() { return Object.keys(lsStore).length },
  key: vi.fn((i: number) => Object.keys(lsStore)[i] ?? null),
}
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

vi.mock('../utils/auth', () => ({ getAuthToken: () => 'local-token' }))

const { useConnectionStore } = await import('./connection')
const { handleMessage, stopHeartbeat, clearDeltaBuffers, clearPermissionSplits, resetReplayFlags } =
  await import('./message-handler')



const A = 'a'.repeat(32)
let sent: Array<Record<string, unknown>>
const ctx = () => ({ url: 'wss://fixture', token: 'fixture', socket: null, isReconnect: false, silent: false })

beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  sent = []
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)), close: vi.fn() } as unknown as WebSocket,
    connectionPhase: 'connected', serverCapabilities: { failedRestoreNewThreadV1: true },
    failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: null,
    failedRestoreActionPending: null, failedRestoreActionResult: null, failedRestoreActionAmbiguous: false, failedRestoresRetryAt: 0, failedRestoresLoading: false,
  })
})
afterEach(() => { vi.useRealTimers(); stopHeartbeat(); useConnectionStore.setState({ socket: null, failedRestoreNewThreadPending: null, failedRestoreActionPending: null }) })

const send = (includeTranscript = false) => useConnectionStore.getState().sendFailedRestoreNewThread(A, 'failure-1', includeTranscript)
const reply = (over: Record<string, unknown> = {}) => handleMessage({ type: 'failed_restore_new_thread_result', sourceSessionId: A, requestId: useConnectionStore.getState().failedRestoreNewThreadPending?.requestId, ok: true, sessionId: 'new-id', ...over } as never, ctx() as never)

for (const includeTranscript of [false, true]) {
  it(`sends includeTranscript ${includeTranscript} with request correlation and serializes clicks`, () => {
    expect(send(includeTranscript)).toBe(true)
    expect(sent).toEqual([{ type: 'failed_restore_new_thread', sessionId: A, failureId: 'failure-1', includeTranscript, requestId: expect.any(String) }])
    expect(send()).toBe(false)
    reply({ ok: false, sessionId: undefined, code: 'ARCHIVE_RESTORE_CWD_MISSING', message: 'Folder is missing' })
    expect(useConnectionStore.getState().failedRestoreNewThreadPending).toBeNull()
    expect(useConnectionStore.getState().failedRestoreNewThreadResult).toMatchObject({ ok: false, message: 'Folder is missing' })
  })
}
it('requires the capability and a live connection', () => {
  useConnectionStore.setState({ serverCapabilities: {} })
  expect(send()).toBe(false)
  useConnectionStore.setState({ serverCapabilities: { failedRestoreNewThreadV1: true }, socket: null })
  expect(send()).toBe(false)
  expect(sent).toEqual([])
})
it('switches to the new session on a correlated success', () => {
  const original = useConnectionStore.getState().switchSession
  const switchSession = vi.fn()
  useConnectionStore.setState({ switchSession })
  try {
    send()
    reply({ requestId: 'stale' })
    expect(switchSession).not.toHaveBeenCalled()
    expect(useConnectionStore.getState().failedRestoreNewThreadPending).not.toBeNull()
    reply({ sourceSessionId: 'wrong-source' })
    expect(switchSession).not.toHaveBeenCalled()
    reply()
    expect(switchSession).toHaveBeenCalledWith('new-id', { allowUnlisted: true, allowStarting: true })
    expect(useConnectionStore.getState().failedRestoreNewThreadPending).toBeNull()
  } finally { useConnectionStore.setState({ switchSession: original }) }
})
it('settles correlated pre-handler errors only', () => {
  send()
  const pending = useConnectionStore.getState().failedRestoreNewThreadPending!
  handleMessage({ type: 'error', requestId: 'other', message: 'Unrelated' } as never, ctx() as never)
  expect(useConnectionStore.getState().failedRestoreNewThreadPending).toEqual(pending)
  handleMessage({ type: 'rate_limited', requestId: pending.requestId, message: 'Try later' } as never, ctx() as never)
  expect(useConnectionStore.getState().failedRestoreNewThreadPending).toBeNull()
  expect(useConnectionStore.getState().failedRestoreNewThreadResult).toMatchObject({ ok: false, message: 'Try later' })
})
it('accepts a normal slow-start success after the server settle window', () => {
  vi.useFakeTimers()
  const original = useConnectionStore.getState().switchSession
  const switchSession = vi.fn()
  useConnectionStore.setState({ switchSession })
  try {
    send()
    vi.advanceTimersByTime(30_500)
    expect(useConnectionStore.getState().failedRestoreNewThreadPending).not.toBeNull()
    reply()
    expect(switchSession).toHaveBeenCalledWith('new-id', { allowUnlisted: true, allowStarting: true })
  } finally { useConnectionStore.setState({ switchSession: original }) }
})
it('times out without automatically repeating creation, and ignores late replies', () => {
  vi.useFakeTimers()
  send()
  const requestId = useConnectionStore.getState().failedRestoreNewThreadPending!.requestId
  vi.advanceTimersByTime(60_000)
  expect(useConnectionStore.getState().failedRestoreNewThreadPending).toBeNull()
  expect(useConnectionStore.getState().failedRestoreNewThreadResult?.code).toBe('FAILED_RESTORE_NEW_THREAD_TIMEOUT')
  expect(sent).toHaveLength(1)
  reply({ requestId })
  expect(useConnectionStore.getState().failedRestoreNewThreadResult?.code).toBe('FAILED_RESTORE_NEW_THREAD_TIMEOUT')
})
it('clears pending creation on socket replacement', () => {
  send()
  useConnectionStore.setState({ socket: null })
  expect(useConnectionStore.getState().failedRestoreNewThreadPending).toBeNull()
})
