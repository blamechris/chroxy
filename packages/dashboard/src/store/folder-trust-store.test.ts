/**
 * Per-folder trust: the store actions and the two server frames, driven through
 * the REAL store and message handler.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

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

type State = ReturnType<typeof useConnectionStore.getState>

const get = () => useConnectionStore.getState()
const ctx = () => ({ url: 'wss://t', token: 'tok', socket: null, isReconnect: false, silent: false })
const receive = (msg: Record<string, unknown>) => handleMessage(msg as never, ctx() as never)
let sent: Array<Record<string, unknown>>

const summary = {
  files: [{ path: '/p/.mcp.json' }], mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [],
  counts: { agents: 0, skills: 0, commands: 0 }, warnings: [], hasCommandBearingFiles: true, untrustable: false,
}
const digest = 'b'.repeat(64)

function resetSlice(socket: unknown = null) {
  useConnectionStore.setState({
    folderTrust: {},
    folderTrustPending: {},
    folderTrustError: {},
    folderTrustNotice: {},
    sessions: [],
    activeSessionId: null,
    sessionStates: {},
    connectionPhase: 'connected',
    socket,
  } as unknown as Partial<State>)
}

beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  sent = []
  resetSlice({ readyState: WebSocket.OPEN, send: (d: string) => { sent.push(JSON.parse(d)) }, close: vi.fn() })
})
afterEach(() => { stopHeartbeat(); resetSlice() })

describe('folder_trust_state', () => {
  it('is kept per session, replaced wholesale, and without its type or sessionId', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    expect(get().folderTrust.s1).toEqual({ status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'trusted', summary, appliesFrom: 'restart' })
    expect(get().folderTrust.s1!.status).toBe('trusted')
    receive({ type: 'folder_trust_state', sessionId: 's2', status: 'untrusted', appliesFrom: 'next_turn' })
    expect(get().folderTrust.s2).toEqual({ status: 'untrusted', appliesFrom: 'next_turn' })
    expect(get().folderTrust.s1!.status).toBe('trusted')
  })

  it('a frame without a session id changes nothing', () => {
    receive({ type: 'folder_trust_state', status: 'trusted', appliesFrom: 'restart' })
    expect(get().folderTrust).toEqual({})
  })
})

describe('trustFolder / untrustFolder', () => {
  const reviewed = () => receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })

  it('trust sends the session id and the REVIEWED digest, with a requestId, and marks the session pending', () => {
    reviewed()
    expect(get().trustFolder('s1')).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'trust_folder', sessionId: 's1', digest })
    expect(Object.keys(sent[0]!).sort()).toEqual(['digest', 'requestId', 'sessionId', 'type'])
    expect(get().folderTrustPending.s1).toBe(sent[0]!.requestId)
  })

  it('trust is not sent without a reviewed digest (a bound client never saw one)', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', appliesFrom: 'restart' })
    expect(get().trustFolder('s1')).toBe(false)
    expect(get().trustFolder('unknown')).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('untrust sends untrust_folder (no digest needed)', () => {
    expect(get().untrustFolder('s1')).toBe(true)
    expect(sent[0]).toMatchObject({ type: 'untrust_folder', sessionId: 's1' })
  })

  it('refuses a second change for the same session while one is in flight, and does nothing without a socket', () => {
    reviewed()
    get().trustFolder('s1')
    expect(get().trustFolder('s1')).toBe(false)
    expect(sent).toHaveLength(1)
    resetSlice(null)
    expect(get().trustFolder('s1')).toBe(false)
  })
})

describe('folder_trust_result', () => {
  it('settles the pending marker and clears the error on success', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    expect(get().trustFolder('s1')).toBe(true)
    expect(get().folderTrustPending.s1, 'a pending state really exists before the reply').toBeTruthy()
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'trusted' })
    expect(get().folderTrustPending.s1).toBeUndefined()
    expect(get().folderTrustError.s1).toBeUndefined()
  })

  it('settles by requestId: a reply to another request leaves the pending one alone, and the reason lands on the requesting session', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    receive({ type: 'folder_trust_state', sessionId: 's2', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    get().trustFolder('s1')
    get().trustFolder('s2')
    const [s1Request, s2Request] = [get().folderTrustPending.s1, get().folderTrustPending.s2]
    expect(s1Request).toBeTruthy()
    // A late reply for a request that is no longer pending settles nothing, whatever session it names.
    receive({ type: 'folder_trust_result', sessionId: 's1', requestId: 'folder-trust-old', ok: false, status: 'untrusted', error: 'old' })
    expect(get().folderTrustPending.s1).toBe(s1Request)
    expect(get().folderTrustError.s1).toBeUndefined()
    // A reply names its request: it settles that request's session.
    receive({ type: 'folder_trust_result', sessionId: 's1', requestId: s2Request, ok: false, status: 'untrusted', error: 'nope' })
    expect(get().folderTrustPending.s2).toBeUndefined()
    expect(get().folderTrustError.s2).toBe('nope')
    expect(get().folderTrustPending.s1).toBe(s1Request)
    // A reply without a requestId falls back to the session it names.
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'trusted' })
    expect(get().folderTrustPending.s1).toBeUndefined()
  })

  it('settles the marker on a failure and keeps the reason; the next attempt clears it', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    get().trustFolder('s1')
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: false, status: 'untrusted', error: 'could not be saved' })
    expect(get().folderTrustPending.s1).toBeUndefined()
    expect(get().folderTrustError.s1).toBe('could not be saved')
    get().trustFolder('s1')
    expect(get().folderTrustError.s1).toBeUndefined()
  })

  it('trust sends the digest it was GIVEN (the reviewed snapshot), not the latest state\'s', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest: 'c'.repeat(64), appliesFrom: 'restart' })
    expect(get().trustFolder('s1', digest)).toBe(true)
    expect(sent[0]).toMatchObject({ type: 'trust_folder', digest })
  })

  it('any error tied to the request (INVALID_MESSAGE included) settles it, by requestId', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    get().trustFolder('s1')
    const requestId = sent[0]!.requestId as string
    receive({ type: 'error', code: 'INVALID_MESSAGE', message: 'bad frame', requestId })
    expect(get().folderTrustPending.s1).toBeUndefined()
    expect(get().folderTrustError.s1).toBe('bad frame')
  })

  it('an error for another request does not touch a pending one', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    get().trustFolder('s1')
    receive({ type: 'error', code: 'INVALID_MESSAGE', message: 'other', requestId: 'someone-else' })
    expect(get().folderTrustPending.s1).toBeTruthy()
  })

  it('an error envelope attaches to the session it names, and only that session', () => {
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    receive({ type: 'folder_trust_state', sessionId: 's2', status: 'untrusted', summary, digest, appliesFrom: 'restart' })
    get().trustFolder('s1')
    get().trustFolder('s2')
    receive({ type: 'error', code: 'FOLDER_TRUST_CHANGED', message: 'The folder changed since it was reviewed', sessionId: 's1', requestId: 'x' })
    expect(get().folderTrustPending.s1).toBeUndefined()
    expect(get().folderTrustError.s1).toBe('The folder changed since it was reviewed')
    expect(get().folderTrustPending.s2).toBeTruthy()
    expect(get().folderTrustError.s2).toBeUndefined()
  })
})

describe('worktree trust requests (#10311)', () => {
  const copyDigest = 'c'.repeat(64)
  const mainDigest = 'd'.repeat(64)
  const mainCopyDigest = 'e'.repeat(64)
  const worktreeFrame = () => receive({
    type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', summary, digest, copyDigest, appliesFrom: 'restart',
    copyOf: '/repo/main', copyMismatch: { reason: 'approval_stale', files: [], count: 0 },
    mainReview: { path: '/repo/main', digest: mainDigest, copyDigest: mainCopyDigest, summary, copySummary: { counts: {}, copyRefusals: [] } },
  })

  it('keeps the new fields on the entry', () => {
    worktreeFrame()
    expect(get().folderTrust.s1).toMatchObject({ copyDigest, copyOf: '/repo/main', copyMismatch: { reason: 'approval_stale' } })
  })

  it('sends the reviewed digest with the reviewed copy digest, and no path', () => {
    worktreeFrame()
    expect(get().trustFolder('s1', digest, { copyDigest })).toBe(true)
    expect(sent[0]).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: sent[0]!.requestId, digest, copyDigest })
  })

  it('never pairs a reviewed digest with the LATEST copy digest', () => {
    worktreeFrame()
    expect(get().trustFolder('s1', digest)).toBe(true)
    expect(sent[0]).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: sent[0]!.requestId, digest })
  })

  it('approves main with main\'s own pair and the main target', () => {
    worktreeFrame()
    expect(get().trustFolder('s1', mainDigest, { copyDigest: mainCopyDigest, target: 'main' })).toBe(true)
    expect(sent[0]).toEqual({ type: 'trust_folder', sessionId: 's1', requestId: sent[0]!.requestId, digest: mainDigest, copyDigest: mainCopyDigest, target: 'main' })
  })

  it('untrust sends the scope: copy for the worktree, main (with target main) for the main folder', () => {
    expect(get().untrustFolder('s1', 'copy')).toBe(true)
    expect(sent[0]).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: sent[0]!.requestId, scope: 'copy' })
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'untrusted', requestId: sent[0]!.requestId })
    expect(get().untrustFolder('s1', 'main')).toBe(true)
    expect(sent[1]).toEqual({ type: 'untrust_folder', sessionId: 's1', requestId: sent[1]!.requestId, scope: 'main', target: 'main' })
  })

  it('an untrust without a scope is exactly what an older server expects', () => {
    expect(get().untrustFolder('s1')).toBe(true)
    expect(Object.keys(sent[0]!).sort()).toEqual(['requestId', 'sessionId', 'type'])
  })

  it('keeps the worktrees that stay approved (one per line) after stopping trust in main, until the next attempt', () => {
    expect(get().untrustFolder('s1', 'main')).toBe(true)
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'untrusted', directWorktrees: ['/w/a', '/w/b'], requestId: sent[0]!.requestId })
    expect(get().folderTrustNotice.s1!.text).toBe('2 worktrees keep their own approval:\n/w/a\n/w/b')
    // The frame that follows the reply (the state change itself) does not end it.
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', appliesFrom: 'restart' })
    receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', appliesFrom: 'restart' })
    expect(get().folderTrustNotice.s1).toBeDefined()
    expect(get().untrustFolder('s1')).toBe(true)
    expect(get().folderTrustNotice.s1).toBeUndefined()
  })

  it('a later frame that changes the session\'s status or via ends the note', () => {
    for (const next of [{ status: 'trusted' }, { status: 'untrusted', via: 'copy' }]) {
      useConnectionStore.setState({ folderTrustNotice: {} } as never)
      receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', appliesFrom: 'restart' })
      get().untrustFolder('s1', 'main')
      receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'untrusted', directWorktrees: ['/w/a'], requestId: sent[sent.length - 1]!.requestId })
      receive({ type: 'folder_trust_state', sessionId: 's1', status: 'untrusted', appliesFrom: 'restart' })
      expect(get().folderTrustNotice.s1).toBeDefined()
      receive({ type: 'folder_trust_state', sessionId: 's1', appliesFrom: 'restart', ...next })
      expect(get().folderTrustNotice.s1).toBeUndefined()
    }
  })

  it('says nothing about worktrees when none are listed or the reply failed', () => {
    expect(get().untrustFolder('s1', 'main')).toBe(true)
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: true, status: 'untrusted', directWorktrees: [], requestId: sent[0]!.requestId })
    expect(get().folderTrustNotice.s1).toBeUndefined()
    expect(get().untrustFolder('s1', 'main')).toBe(true)
    receive({ type: 'folder_trust_result', sessionId: 's1', ok: false, status: 'trusted', directWorktrees: ['/w/a'], error: 'nope', requestId: sent[1]!.requestId })
    expect(get().folderTrustNotice.s1).toBeUndefined()
  })
})
