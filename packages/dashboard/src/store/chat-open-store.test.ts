/**
 * #7363 (part 2) — an open from chat asks the server first. Real store, real
 * message handler. The read has its own request id and only becomes the
 * viewer's latest read on success, when its content is handed off; its reply
 * never reaches the viewer's callback.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useConnectionStore } from './connection'
import { handleMessage, stopHeartbeat } from './message-handler'
import { FILE_READ_ERRORS } from '@chroxy/protocol'
import { createEmptyConnectionReadings, createEmptySessionState } from './utils'

type Frame = Record<string, unknown>
let sent: Frame[]
const openSpy = vi.fn()
let realOpen: ReturnType<typeof useConnectionStore.getState>['openFileInBrowser']

const ctx = () => ({ url: 'wss://t', token: 'tok', socket: null, isReconnect: false, silent: false })
const get = () => useConnectionStore.getState()
const reply = (requestId: string | undefined, error: string | null = null) =>
  handleMessage({
    type: 'file_content', path: '/work/app/src/a.ts', content: error ? null : 'x', language: 'typescript',
    size: 1, truncated: false, error, ...(requestId === undefined ? {} : { requestId }),
  } as never, ctx() as never)
const probeId = (i = sent.length - 1) => sent[i]!.requestId as string
const notices = () => get().serverErrors.map((e) => e.message)

function connect(socket: unknown) {
  useConnectionStore.setState({
    ...createEmptyConnectionReadings(),
    connectionPhase: 'connected',
    socket,
    activeSessionId: 's1',
    sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() },
    serverErrors: [],
    openFileInBrowser: openSpy,
  } as never)
}

beforeEach(() => {
  realOpen = get().openFileInBrowser
  sent = []
  openSpy.mockReset()
  connect({ readyState: WebSocket.OPEN, send: (d: string) => { sent.push(JSON.parse(d)) }, close: vi.fn() })
})

afterEach(() => {
  // Settle any pending open (and its real timer) so nothing leaks into the next
  // test: an open against a closed socket clears the pending one and sends nothing.
  useConnectionStore.setState({ socket: null } as never)
  get().openFileFromChat('/settle', undefined, 'settle')
  stopHeartbeat()
  vi.useRealTimers()
  useConnectionStore.setState({ openFileInBrowser: realOpen, _fileContentCallback: null, lastFileContentRequestId: null } as never)
})

describe('openFileFromChat (#7363 part 2)', () => {
  it('sends one read_file with its own id and opens only when the reply is a success', () => {
    get().openFileFromChat('/work/app/src/a.ts', 12, 'src/a.ts')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'read_file', path: '/work/app/src/a.ts' })
    expect(Number.isNaN(Number(probeId()))).toBe(true) // never a viewer id
    expect(openSpy).not.toHaveBeenCalled()
    reply(probeId())
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', 12, expect.objectContaining({ content: 'x', requestId: probeId() }))
    expect(notices()).toEqual([])
  })

  it('a success moves the view to Files for real', () => {
    useConnectionStore.setState({ openFileInBrowser: realOpen } as never)
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    expect(get().viewMode).not.toBe('files')
    reply(probeId())
    expect(get().viewMode).toBe('files')
    expect(get().sessionStates.s1?.selectedFilePath).toBe('/work/app/src/a.ts')
  })

  describe('a failed read: one warning, the view and the open file untouched', () => {
    it.each([
      [FILE_READ_ERRORS.NOT_FOUND, 'Could not open "docs/missing.md": file not found.'],
      [FILE_READ_ERRORS.DIRECTORY, 'Could not open "docs/missing.md": it is a folder, not a file.'],
      [FILE_READ_ERRORS.OUTSIDE_PROJECT, 'Could not open "docs/missing.md": the server refused it (file reading is restricted to the project directory).'],
      ['File too large (max 512KB)', 'Could not open "docs/missing.md": File too large (max 512KB).'],
    ])('%s', (serverError, message) => {
      useConnectionStore.setState({
        viewMode: 'chat',
        sessionStates: { s1: { ...createEmptySessionState(), selectedFilePath: '/work/app/keep.txt' }, s2: createEmptySessionState() },
      } as never)
      get().openFileFromChat('/work/app/docs/missing.md', undefined, 'docs/missing.md')
      reply(probeId(), serverError)
      expect(openSpy).not.toHaveBeenCalled()
      expect(notices()).toEqual([message])
      expect(get().serverErrors[0]?.severity).toBe('warning')
      expect(get().viewMode).toBe('chat')
      expect(get().sessionStates.s1?.selectedFilePath).toBe('/work/app/keep.txt')
    })

    it('the config-directory refusal is "refused" and nothing is invented', () => {
      get().openFileFromChat('/work/app/.chroxy/x', undefined, '.chroxy/x')
      reply(probeId(), 'Access denied: the chroxy config directory is managed by the daemon')
      expect(notices()).toEqual(['Could not open ".chroxy/x": the server refused it.'])
    })

    it('an Access denied with no stated reason is "refused" and nothing more', () => {
      get().openFileFromChat('/work/app/x.ts', undefined, 'x.ts')
      reply(probeId(), 'Access denied')
      expect(notices()).toEqual(['Could not open "x.ts": the server refused it.'])
    })

    it('server text that names a path is never printed', () => {
      get().openFileFromChat('/work/app/a.ts', undefined, 'a/b.ts')
      reply(probeId(), 'EACCES: permission denied, open /home/someone/private/a.ts')
      expect(notices()).toEqual(['Could not open "a/b.ts": the server could not read it.'])
    })
  })

  it('not connected: a notice at once, nothing sent, nothing queued', () => {
    connect(null)
    get().openFileFromChat('/work/app/src/a.ts', 3, 'src/a.ts')
    expect(notices()).toEqual(['Could not open "src/a.ts": not connected.'])
    expect(sent).toEqual([])
    connect({ readyState: WebSocket.OPEN, send: (d: string) => { sent.push(JSON.parse(d)) }, close: vi.fn() })
    expect(sent).toEqual([])
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('no reply within 8 seconds gives a notice, and the late reply is ignored', () => {
    vi.useFakeTimers()
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    const id = probeId()
    vi.advanceTimersByTime(7999)
    expect(notices()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(notices()).toEqual(['Could not open "src/a.ts": the server did not answer.'])
    reply(id)
    expect(openSpy).not.toHaveBeenCalled()
    expect(notices()).toHaveLength(1)
  })

  it('a reply in time cancels the timeout', () => {
    vi.useFakeTimers()
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    expect(vi.getTimerCount()).toBe(1)
    reply(probeId())
    expect(vi.getTimerCount(), 'the timeout timer is cleared').toBe(0)
    vi.advanceTimersByTime(20000)
    expect(notices()).toEqual([])
    expect(openSpy).toHaveBeenCalledTimes(1)
  })

  it('a second open replaces the first: the first reply is ignored', () => {
    get().openFileFromChat('/work/app/one.ts', undefined, 'one.ts')
    get().openFileFromChat('/work/app/two.ts', undefined, 'two.ts')
    const [first, second] = [probeId(0), probeId(1)]
    expect(first).not.toBe(second)
    reply(first)
    expect(openSpy).not.toHaveBeenCalled()
    reply(second)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('/work/app/two.ts', undefined, expect.objectContaining({ content: 'x' }))
  })

  it('a session switch drops the pending open: its reply opens nothing and says nothing', () => {
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    const id = probeId()
    useConnectionStore.setState({ activeSessionId: 's2' } as never)
    reply(id)
    expect(openSpy).not.toHaveBeenCalled()
    expect(notices()).toEqual([])
    useConnectionStore.setState({ activeSessionId: 's1' } as never)
    reply(id) // consumed already: nothing opens even after switching back
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a switch away and back before the reply still opens the file, in the same session', () => {
    get().openFileFromChat('/work/app/src/a.ts', 5, 'src/a.ts')
    const id = probeId()
    useConnectionStore.setState({ activeSessionId: 's2' } as never)
    useConnectionStore.setState({ activeSessionId: 's1' } as never)
    reply(id)
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', 5, expect.objectContaining({ content: 'x' }))
  })

  it('a failure reply after a session switch gives no notice either', () => {
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    const id = probeId()
    useConnectionStore.setState({ activeSessionId: 's2' } as never)
    reply(id, 'File not found')
    expect(notices()).toEqual([])
  })

  it('a successful probe becomes the latest read without reaching the viewer callback', () => {
    const viewer = vi.fn()
    useConnectionStore.setState({ _fileContentCallback: viewer, lastFileContentRequestId: '41' } as never)
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    expect(get().lastFileContentRequestId).toBe('41')
    reply(probeId())
    expect(viewer).not.toHaveBeenCalled()
    get().openFileFromChat('/work/app/src/b.ts', undefined, 'src/b.ts')
    reply(probeId(), 'File not found')
    expect(viewer).not.toHaveBeenCalled()
    // control: the viewer's own reply still gets through
    reply('41')
    expect(viewer).toHaveBeenCalledTimes(1)
    expect(get().lastFileContentRequestId).toMatch(/^chat-open-/)
  })

  it('a superseded probe reply also stays away from the viewer', () => {
    const viewer = vi.fn()
    useConnectionStore.setState({ _fileContentCallback: viewer } as never)
    get().openFileFromChat('/work/app/one.ts', undefined, 'one.ts')
    get().openFileFromChat('/work/app/two.ts', undefined, 'two.ts')
    reply(probeId(0))
    expect(viewer).not.toHaveBeenCalled()
  })

  it('five rapid clicks on one path: only the last probe is live, so one reply and one notice', () => {
    for (let i = 0; i < 5; i++) get().openFileFromChat('/work/app/dead.ts', undefined, 'dead.ts')
    expect(sent).toHaveLength(5)
    for (let i = 0; i < 5; i++) reply(probeId(i), 'File not found')
    expect(notices()).toEqual(['Could not open "dead.ts": file not found.'])
  })

  it('five answered clicks on the same dead path give one notice (the dedupe)', () => {
    for (let i = 0; i < 5; i++) {
      get().openFileFromChat('/work/app/dead.ts', undefined, 'dead.ts')
      reply(probeId(), 'File not found')
    }
    expect(sent).toHaveLength(5)
    expect(notices()).toEqual(['Could not open "dead.ts": file not found.'])
    // a different failure is a different notice
    get().openFileFromChat('/work/app/other.ts', undefined, 'other.ts')
    reply(probeId(), 'File not found')
    expect(notices()).toHaveLength(2)
  })
})


describe('correlated chat-open refusals (#9749)', () => {
  it.each(['error', 'session_error', 'rate_limited', 'server_error'])(
    '%s ends the open immediately with one refusal notice and no timeout', (type) => {
      vi.useFakeTimers()
      get().openFileFromChat('/work/app/a.ts', undefined, 'a.ts')
      const id = probeId()
      handleMessage({ type, requestId: id, code: 'INVALID_MESSAGE', message: 'refused /private/path', recoverable: true, retryAfterMs: 1 }, ctx() as never)
      const hint = type === 'rate_limited' ? ' Retry in 1s.' : ''
      expect(notices()).toEqual(['Could not open "a.ts": the server refused it.' + hint])
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(20000)
      reply(id)
      expect(notices()).toHaveLength(1)
      expect(openSpy).not.toHaveBeenCalled()
    },
  )

  it.each([undefined, 0, -1, '2500', Infinity])('omits unusable retry delays (%s)', (retryAfterMs) => {
    get().openFileFromChat('/work/app/a.ts', undefined, 'a.ts')
    handleMessage({ type: 'rate_limited', requestId: probeId(), retryAfterMs }, ctx() as never)
    expect(notices()).toEqual(['Could not open "a.ts": the server refused it.'])
  })

  it('leaves unrelated errors visible and keeps waiting for its own reply', () => {
    vi.useFakeTimers()
    get().openFileFromChat('/work/app/a.ts', undefined, 'a.ts')
    handleMessage({ type: 'error', requestId: 'other', code: 'OTHER', message: 'Other request failed' }, ctx() as never)
    expect(notices()).toEqual(['Other request failed'])
    expect(vi.getTimerCount()).toBe(1)
    reply(probeId())
    expect(openSpy).toHaveBeenCalledTimes(1)
  })

  it('ignores a late retry hint for the first open while the second still succeeds', () => {
    vi.useFakeTimers()
    get().openFileFromChat('/work/app/first.ts', undefined, 'first.ts')
    const first = probeId()
    get().openFileFromChat('/work/app/src/a.ts', 7, 'src/a.ts')
    const second = probeId()
    handleMessage({ type: 'rate_limited', requestId: first, retryAfterMs: 2501 }, ctx() as never)
    expect(notices()).toEqual([])
    expect(vi.getTimerCount()).toBe(1)
    reply(second)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', 7, expect.objectContaining({ requestId: second }))
    expect(vi.getTimerCount()).toBe(0)
    expect(sent).toHaveLength(2)
  })

  it('drops superseded refusals and refusals after a session switch', () => {
    vi.useFakeTimers()
    get().openFileFromChat('/work/app/a.ts', undefined, 'a.ts')
    const first = probeId()
    get().openFileFromChat('/work/app/b.ts', undefined, 'b.ts')
    handleMessage({ type: 'error', requestId: first, message: 'refused' }, ctx() as never)
    expect(notices()).toEqual([])
    expect(vi.getTimerCount()).toBe(1)
    useConnectionStore.setState({ activeSessionId: 's2' })
    handleMessage({ type: 'rate_limited', requestId: probeId(), message: 'slow down', retryAfterMs: 1000 }, ctx() as never)
    expect(notices()).toEqual([])
    useConnectionStore.setState({ activeSessionId: 's1' })
    reply(probeId())
    expect(openSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['not_found', 'file not found.'],
    ['is_directory', 'it is a folder, not a file.'],
    ['outside_project', 'the server refused it (file reading is restricted to the project directory).'],
    ['access_denied', 'the server refused it.'],
  ])('uses the server reason code %s independently of its prose', (errorCode, reason) => {
    get().openFileFromChat('/work/app/a.ts', undefined, 'a.ts')
    handleMessage({ type: 'file_content', requestId: probeId(), error: 'Changed server wording', errorCode }, ctx() as never)
    expect(notices()).toEqual([`Could not open "a.ts": ${reason}`])
  })
})

describe('a Quick Open supersedes a pending open from chat (#9750)', () => {
  const B = '/work/app/src/deep/nested/b.ts'
  const startRace = () => {
    useConnectionStore.setState({ openFileInBrowser: realOpen, viewMode: 'chat' } as never)
    get().openFileFromChat('/work/app/src/a.ts', 3, 'src/a.ts')
    const idA = probeId()
    get().openFileInBrowser(B) // what FileOpenPalette does
    return idA
  }

  it('a late success for the chat open leaves the Quick Open file selected, with no notice or second open', () => {
    const idA = startRace()
    const nonce = get().fileBrowserPendingOpen?.nonce
    reply(idA)
    expect(get().sessionStates.s1?.selectedFilePath).toBe(B)
    expect(get().fileBrowserPendingOpen).toMatchObject({ path: B, nonce })
    expect(get().lastFileContentRequestId).not.toBe(idA)
    expect(get().viewMode).toBe('files')
    expect(notices()).toEqual([])
  })

  it('a late failure for the chat open gives no stale error', () => {
    const idA = startRace()
    reply(idA, 'File not found')
    expect(get().sessionStates.s1?.selectedFilePath).toBe(B)
    expect(notices()).toEqual([])
  })

  it('a late refusal for the chat open gives no stale error', () => {
    const idA = startRace()
    get().settleChatOpenError(idA)
    expect(notices()).toEqual([])
  })

  it('without a competing open the chat open still settles as before', () => {
    useConnectionStore.setState({ openFileInBrowser: realOpen } as never)
    get().openFileFromChat('/work/app/src/a.ts', undefined, 'src/a.ts')
    reply(probeId())
    expect(get().sessionStates.s1?.selectedFilePath).toBe('/work/app/src/a.ts')
  })
})
