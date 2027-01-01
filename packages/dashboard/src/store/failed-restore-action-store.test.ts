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
const result = (over: Record<string, unknown> = {}) => handleMessage({ type: 'failed_restore_action_result', requestId: useConnectionStore.getState().failedRestoreActionPending?.requestId, action: 'discard', ok: true, count: 20, kept: 0, remaining: 1, ...over } as never, ctx() as never)

beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  sent = []
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)), close: vi.fn() } as unknown as WebSocket,
    connectionPhase: 'connected', serverCapabilities: { failedRestoreActions: true, failedRestoreActionRequestIdV1: true },
    failedRestoreActionPending: null, failedRestoreActionResult: null, failedRestoreActionAmbiguous: false, failedRestoresRetryAt: 0, failedRestoresLoading: false,
  })
})
afterEach(() => { vi.useRealTimers(); stopHeartbeat(); useConnectionStore.setState({ socket: null, failedRestoreActionPending: null }) })

it('sends row actions only with the capability and a live socket; serializes requests', () => {
  const send = useConnectionStore.getState().sendFailedRestoreAction
  useConnectionStore.setState({ serverCapabilities: {} })
  expect(send('discard', { sessionId: A })).toBe(false)
  expect(sent).toEqual([])
  useConnectionStore.setState({ serverCapabilities: { failedRestoreActions: true, failedRestoreActionRequestIdV1: true } })
  expect(send('acknowledge', { sessionId: A })).toBe(true)
  expect(sent).toEqual([{ type: 'failed_restore_action', action: 'acknowledge', sessionId: A, requestId: expect.any(String) }])
  expect(send('discard', { all: true })).toBe(false)
  result({ action: 'acknowledge', sessionId: A, count: 1, remaining: undefined })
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
  result({ count: 20, kept: 0, remaining: 10 })
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ count: 20, kept: 0, failed: 0 })
  expect(useConnectionStore.getState().failedRestoreActionPending?.all).toBe(true)
  // The next response includes the previous kept entry plus two newly kept ones.
  result({ ok: false, count: 7, kept: 3, remaining: 2, code: 'FAILED_RESTORE_ARCHIVE_FAILED' })
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: false, count: 27, kept: 3, failed: 1, remaining: 2, code: 'FAILED_RESTORE_ARCHIVE_FAILED' })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
})

it('returns false and clears pending when socket.send throws', () => {
  useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send: () => { throw new Error('fixture socket closed') } } as unknown as WebSocket })
  expect(useConnectionStore.getState().sendFailedRestoreAction('acknowledge', { targets: [{ sessionId: A, failureId: 'generation' }] })).toBe(false)
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(0)
})

for (const type of ['rate_limited', 'error', 'server_error']) {
  it(`clears pending on a correlated ${type}, refreshes, and ignores other requests`, () => {
    vi.useFakeTimers()
    useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
    const requestId = useConnectionStore.getState().failedRestoreActionPending!.requestId
    handleMessage({ type, requestId: 'another-request', code: 'FIXTURE_ERROR', message: 'fixture refusal', retryAfterMs: 1 } as never, ctx() as never)
    expect(useConnectionStore.getState().failedRestoreActionPending?.requestId).toBe(requestId)
    handleMessage({ type, requestId, code: 'FIXTURE_ERROR', message: 'fixture refusal', retryAfterMs: 1 } as never, ctx() as never)
    expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
    expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ ok: false, count: 0, failed: 1 })
    if (type === 'rate_limited') {
      expect(sent[sent.length - 1]?.type).toBe('failed_restore_action')
      expect(useConnectionStore.getState().requestFailedRestores()).toBe(false)
      vi.advanceTimersByTime(1)
    }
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
  useConnectionStore.getState().sendFailedRestoreAction('acknowledge', { targets: [{ sessionId: A, failureId: 'generation' }] })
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

it('rejects missing or stale request ids and wrong action or target without continuing bulk', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  const pending = useConnectionStore.getState().failedRestoreActionPending
  for (const bad of [{ requestId: undefined }, { requestId: 'old' }, { action: 'acknowledge' }, { sessionId: A }]) {
    result(bad)
    expect(useConnectionStore.getState().failedRestoreActionPending).toBe(pending)
    expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
  }
  result({ kept: 1, reason: 'archive_full' })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
})

it('a legacy timeout disables actions until a successful roster refresh; late replies cannot continue bulk', () => {
  vi.useFakeTimers()
  useConnectionStore.setState({ serverCapabilities: { failedRestoreActions: true } })
  const send = useConnectionStore.getState().sendFailedRestoreAction
  send('discard', { all: true })
  result({ requestId: undefined })
  expect(useConnectionStore.getState().failedRestoreActionPending).not.toBeNull()
  vi.advanceTimersByTime(30_000)
  expect(useConnectionStore.getState().failedRestoreActionAmbiguous).toBe(true)
  expect(send('discard', { all: true })).toBe(false)
  result({ requestId: undefined })
  handleMessage({ type: 'failed_restores_list', generatedAt: 'now', restores: [], refused: true } as never, ctx() as never)
  expect(send('discard', { all: true })).toBe(false)
  handleMessage({ type: 'failed_restores_list', generatedAt: 'now', restores: [] } as never, ctx() as never)
  expect(send('discard', { all: true })).toBe(true)
  // An id from the old request must not settle the new request.
  result({ requestId: 'old' })
  result({ requestId: undefined })
  expect(useConnectionStore.getState().failedRestoreActionPending).not.toBeNull()
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
})

it('batches 401 generation targets into requests of at most 200', () => {
  const targets = Array.from({ length: 401 }, (_, i) => ({ sessionId: String(i), failureId: `generation-${i}` }))
  expect(useConnectionStore.getState().sendFailedRestoreAction('acknowledge', { targets })).toBe(true)
  result({ action: 'acknowledge', count: 200, remaining: undefined })
  result({ action: 'acknowledge', count: 200, remaining: undefined })
  result({ action: 'acknowledge', count: 1, remaining: undefined })
  expect(sent.filter(m => m.type === 'failed_restore_action').map(m => (m.targets as unknown[]).length)).toEqual([200, 200, 1])
  expect(useConnectionStore.getState().failedRestoreActionResult?.count).toBe(401)
})

it('roster loading settles on a failed send, refusal, timeout, and early refusal', () => {
  vi.useFakeTimers()
  const refresh = useConnectionStore.getState().requestFailedRestores
  expect(refresh()).toBe(true)
  expect(useConnectionStore.getState().failedRestoresLoading).toBe(true)
  vi.advanceTimersByTime(30_000)
  expect(useConnectionStore.getState().failedRestoresLoading).toBe(false)
  refresh()
  handleMessage({ type: 'failed_restores_list', generatedAt: 'now', restores: [], refused: true } as never, ctx() as never)
  expect(useConnectionStore.getState().failedRestoresLoading).toBe(false)
  refresh()
  handleMessage({ type: 'rate_limited', retryAfterMs: 1000 } as never, ctx() as never)
  expect(useConnectionStore.getState().failedRestoresLoading).toBe(false)
  expect(refresh()).toBe(false)
  vi.advanceTimersByTime(1000)
  expect(sent[sent.length - 1]?.type).toBe('list_failed_restores')
  useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send: () => { throw new Error('fixture') } } as unknown as WebSocket })
  expect(refresh()).toBe(false)
  expect(useConnectionStore.getState().failedRestoresLoading).toBe(false)
})

for (const change of ['close', 'replace', 'reconnect']) {
  it(`clears pending recovery actions and their timeout on socket ${change}`, () => {
    vi.useFakeTimers()
    useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
    const requestId = useConnectionStore.getState().failedRestoreActionPending!.requestId
    if (change === 'close') useConnectionStore.setState({ socket: null })
    else if (change === 'replace') useConnectionStore.setState({ socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)) } as unknown as WebSocket })
    else useConnectionStore.setState({ connectionPhase: 'reconnecting' })
    expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
    const length = sent.length
    vi.advanceTimersByTime(30_000)
    expect(sent).toHaveLength(length)
    expect(useConnectionStore.getState().failedRestoreActionResult).toBeNull()
    result({ requestId })
    expect(sent).toHaveLength(length)
  })
}

it('continues past one protected worktree and archives 26 ordinary rows across batches', () => {
  useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
  result({ count: 25, kept: 1, remaining: 1 })
  expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(2)
  result({ count: 1, kept: 1, remaining: 0 })
  expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  expect(useConnectionStore.getState().failedRestoreActionResult).toMatchObject({ count: 26, kept: 1, failed: 0 })
})

for (const reason of ['archive_full', 'archive_busy', 'archive_copy_mismatch', 'archive_record_too_large']) {
  it(`stops bulk on ${reason} even if a reply says ok`, () => {
    useConnectionStore.getState().sendFailedRestoreAction('discard', { all: true })
    result({ kept: 0, reason })
    expect(sent.filter(m => m.type === 'failed_restore_action')).toHaveLength(1)
    expect(useConnectionStore.getState().failedRestoreActionPending).toBeNull()
  })
}
