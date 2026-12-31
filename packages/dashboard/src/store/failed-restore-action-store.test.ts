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
const result = (over: Record<string, unknown> = {}) => handleMessage({ type: 'failed_restore_action_result', action: 'discard', ok: true, count: 20, kept: 0, remaining: 1, ...over } as never, ctx() as never)

beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  sent = []
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)), close: vi.fn() } as unknown as WebSocket,
    connectionPhase: 'connected', serverCapabilities: { failedRestoreActions: true },
    failedRestoreActionPending: null, failedRestoreActionResult: null,
  })
})
afterEach(() => { vi.useRealTimers(); stopHeartbeat(); useConnectionStore.setState({ socket: null, failedRestoreActionPending: null }) })

it('sends row actions only with the capability and a live socket; serializes requests', () => {
  const send = useConnectionStore.getState().sendFailedRestoreAction
  useConnectionStore.setState({ serverCapabilities: {} })
  expect(send('discard', { sessionId: A })).toBe(false)
  expect(sent).toEqual([])
  useConnectionStore.setState({ serverCapabilities: { failedRestoreActions: true } })
  expect(send('acknowledge', { sessionId: A })).toBe(true)
  expect(sent).toEqual([{ type: 'failed_restore_action', action: 'acknowledge', sessionId: A, requestId: expect.any(String) }])
  expect(send('discard', { all: true })).toBe(false)
  result({ action: 'acknowledge', count: 1, remaining: undefined })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent[sent.length - 1]?.type).toBe('list_failed_restores')
  useConnectionStore.setState({ socket: null })
  expect(send('discard', { all: true })).toBe(false)
})

it('repeats a confirmed bulk discard while ok and remaining > 0, and stops at zero', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  result()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
  result({ count: 11, remaining: 0 })
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'list_failed_restores')).toHaveLength(2)
})

it('stops bulk on failure and preserves kept codes and server detail', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  result({ ok: false, count: 1, kept: 2, remaining: 30, code: 'FAILED_RESTORE_ARCHIVE_SKIPPED', message: 'History exceeds archive limit' })
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: false, kept: 2, code: 'FAILED_RESTORE_ARCHIVE_SKIPPED', message: 'History exceeds archive limit' })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
})

it('never turns a row result or unsolicited result into a bulk archive', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { sessionId: A })
  result({ sessionId: A })
  result()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
})

it('disconnect cancels the bulk continuation so a later result cannot archive more', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  useConnectionStore.getState().disconnect()
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  result()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
})

it('accumulates bulk totals across batches, retains kept entries, and stops on an error', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  result({ count: 20, kept: 1, remaining: 10 })
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ count: 20, kept: 1, failed: 0 })
  expect(useConnectionStore.getState().failedRestoreActionPending?.all).toBe(true)
  // The next response includes the previous kept entry plus two newly kept ones.
  result({ ok: false, count: 7, kept: 3, remaining: 2, code: 'FAILED_RESTORE_ARCHIVE_FAILED' })
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: false, count: 27, kept: 3, failed: 1, remaining: 2, code: 'FAILED_RESTORE_ARCHIVE_FAILED' })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
})

it('returns false and clears pending when socket.send throws', () => {
  useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send: () => { throw new Error('fixture socket closed') } } as unknown as WebSocket })
  expect(useConnectionStore.getState().sendFailedRestoreAction('acknowledge', { ids: [A] })).toBe(false)
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(0)
})

for (const type of ['rate_limited', 'error', 'server_error']) {
  it(`clears pending on a correlated ${type}, refreshes, and ignores other requests`, () => {
    useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
    const requestId = useConnectionStore.getState().failedRestoreActionPending!.requestId
    handleMessage({ type, requestId: 'another-request', code: 'FIXTURE_ERROR', message: 'fixture refusal', retryAfterMs: 1 } as never, ctx() as never)
    expect(useConnectionStore.getState().failedRestoreActionPending?.requestId).toBe(requestId)
    handleMessage({ type, requestId, code: 'FIXTURE_ERROR', message: 'fixture refusal', retryAfterMs: 1 } as never, ctx() as never)
    expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
    expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: false, count: 0, failed: 1 })
    expect(sent[sent.length - 1]?.type).toBe('list_failed_restores')
  })
}

it('times out after 30 seconds, refreshes, and ignores a late reply to an older request', () => {
  vi.useFakeTimers()
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  const requestId = useConnectionStore.getState().failedRestoreActionPending!.requestId
  vi.advanceTimersByTime(29_999)
  expect(useConnectionStore.getState().failedRestoreActionPending).not.toBeNull()
  vi.advanceTimersByTime(1)
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(useConnectionStore.getState().failedRestoreActionResult?.code).toBe('FAILED_RESTORE_ACTION_TIMEOUT')
  expect(sent[sent.length - 1]?.type).toBe('list_failed_restores')
  useConnectionStore.getState().sendFailedRestoreAction('acknowledge', { ids: [A] })
  result({ requestId })
  expect(useConnectionStore.getState().failedRestoreActionPending?.action).toBe('acknowledge')
})

it('cancels the timeout when an action settles', () => {
  vi.useFakeTimers()
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  result({ remaining: 0, count: 1 })
  const length = sent.length
  vi.advanceTimersByTime(30_000)
  expect(sent).toHaveLength(length)
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: true, count: 1 })
})
