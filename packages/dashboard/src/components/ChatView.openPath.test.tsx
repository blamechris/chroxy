/**
 * #7363 (part 2) — Cmd/Ctrl+click on a path in chat, and the menu's "Open in
 * Files", open it in the Files viewer through the store's `openFileInBrowser`
 * (the Cmd+P route). The pointer->text lookup is replaced; the click handling,
 * the menu and the store are real.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { ChatView, type ChatViewMessage } from './ChatView'
import { FileBrowserPanel, _resetActedPendingOpen } from './FileBrowserPanel'
import { caretProbe, geometryProbe } from '../lib/chatCopyTargets'
import { useConnectionStore } from '../store/connection'
import { handleMessage } from '../store/message-handler'
import { useFollowModeStore } from '../store/follow-mode'
import { createEmptyConnectionReadings, createEmptySessionState } from '../store/utils'

vi.mock('../utils/clipboard', () => ({ writeText: vi.fn().mockResolvedValue(true) }))

const CWD = '/work/app'
const openSpy = vi.fn()
let realOpen: ReturnType<typeof useConnectionStore.getState>['openFileFromChat']

function setStore(over: { ide?: boolean; cwd?: string | null } = {}) {
  const cwd = over.cwd === undefined ? CWD : over.cwd
  useConnectionStore.setState({
    ...createEmptyConnectionReadings(),
    activeSessionId: 's1',
    sessionStates: { s1: createEmptySessionState() },
    sessions: cwd === null ? [] : ([{ sessionId: 's1', name: 'one', cwd }] as never),
    serverCapabilities: { ...useConnectionStore.getState().serverCapabilities, ide: over.ide ?? true },
    serverErrors: [],
    openFileFromChat: openSpy,
  })
}

beforeEach(() => {
  realOpen = useConnectionStore.getState().openFileFromChat
  openSpy.mockReset()
  vi.spyOn(geometryProbe, 'pointInRange').mockReturnValue(true)
  _resetActedPendingOpen()
  setStore()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useConnectionStore.setState({ openFileFromChat: realOpen })
  useFollowModeStore.setState({ enabled: false, paused: false })
  window.getSelection()?.removeAllRanges()
})

const reply = (content: string, type: ChatViewMessage['type'] = 'response'): ChatViewMessage => ({
  id: 'm1', type, content, timestamp: 1000,
})

function show(markdown: string) {
  return render(<ChatView isStreaming={false} messages={[reply(markdown)]} />)
}

function pointAt(needle: string, within = 0): Text {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = walker.nextNode())) {
    const idx = (n as Text).data.indexOf(needle)
    if (idx >= 0 && n.parentElement?.closest('.msg')) {
      vi.spyOn(caretProbe, 'at').mockReturnValue({ node: n as Text, offset: idx + within })
      return n as Text
    }
  }
  throw new Error(`text not found: ${needle}`)
}

const mac = () => vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
const linux = () => vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)')

/** Press and release one button on `el`; returns whether each event was cancelled. */
function press(el: Element, mods: MouseEventInit = {}) {
  const init = { button: 0, clientX: 40, clientY: 50, ...mods }
  const downNotCancelled = fireEvent.mouseDown(el, init)
  const clickNotCancelled = fireEvent.click(el, init)
  return { downPrevented: !downNotCancelled, clickPrevented: !clickNotCancelled }
}

function rightClick(el: Element) {
  act(() => { el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })) })
}

const items = () => screen.queryAllByRole('menuitem').map((li) => li.textContent)

describe('Cmd/Ctrl+click opens a chat path in the Files viewer (#7363 part 2)', () => {
  it('Cmd+click on macOS opens the resolved path at the line', () => {
    mac()
    show('Fails at src/a.ts:12:3 today')
    const t = pointAt('src/a.ts', 2)
    const r = press(t.parentElement!, { metaKey: true })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', 12, 'src/a.ts')
    expect(r.downPrevented, 'no text selection starts').toBe(true)
    expect(r.clickPrevented).toBe(true)
  })

  it('Ctrl+click elsewhere opens it', () => {
    linux()
    show('Fails at src/a.ts today')
    const t = pointAt('src/a.ts', 2)
    press(t.parentElement!, { ctrlKey: true })
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', undefined, 'src/a.ts')
  })

  it('an absolute path inside the folder opens as itself', () => {
    linux()
    show('see /work/app/docs/guide.md here')
    press(pointAt('/work/app', 3).parentElement!, { ctrlKey: true })
    expect(openSpy).toHaveBeenCalledWith('/work/app/docs/guide.md', undefined, '/work/app/docs/guide.md')
  })

  it('inline code that is exactly a path, and a path in a code block, open too', () => {
    linux()
    show('Use `src/a.ts` and\n\n```\ncat lib/b.ts\n```\n')
    press(pointAt('src/a', 1).parentElement!, { ctrlKey: true })
    expect(openSpy).toHaveBeenLastCalledWith('/work/app/src/a.ts', undefined, 'src/a.ts')
    press(pointAt('lib/b', 1).parentElement!, { ctrlKey: true })
    expect(openSpy).toHaveBeenLastCalledWith('/work/app/lib/b.ts', undefined, 'lib/b.ts')
    expect(openSpy).toHaveBeenCalledTimes(2)
  })

  it('on macOS Ctrl+click stays a right-click: no open, the press is not claimed', () => {
    mac()
    show('Fails at src/a.ts today')
    const r = press(pointAt('src/a.ts', 2).parentElement!, { ctrlKey: true })
    expect(openSpy).not.toHaveBeenCalled()
    expect(r.downPrevented).toBe(false)
  })

  it('off macOS the Meta key does not open', () => {
    linux()
    show('Fails at src/a.ts today')
    press(pointAt('src/a.ts', 2).parentElement!, { metaKey: true })
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a plain click, Shift+click and Alt+click do nothing and leave the press alone', () => {
    linux()
    show('Fails at src/a.ts today')
    const el = pointAt('src/a.ts', 2).parentElement!
    for (const mods of [{}, { shiftKey: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }]) {
      const r = press(el, mods)
      expect(r.downPrevented).toBe(false)
      expect(r.clickPrevented).toBe(false)
    }
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a click with no matching press does nothing', () => {
    linux()
    show('Fails at src/a.ts today')
    const el = pointAt('src/a.ts', 2).parentElement!
    fireEvent.click(el, { button: 0, ctrlKey: true, clientX: 40, clientY: 50 })
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a press that is dragged away before release does not open', () => {
    linux()
    show('Fails at src/a.ts today')
    const el = pointAt('src/a.ts', 2).parentElement!
    fireEvent.mouseDown(el, { button: 0, ctrlKey: true, clientX: 40, clientY: 50 })
    fireEvent.click(el, { button: 0, ctrlKey: true, clientX: 140, clientY: 50 })
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a click inside the person\'s own selection behaves as today', () => {
    linux()
    show('Fails at src/a.ts today')
    const t = pointAt('src/a.ts', 2)
    const range = document.createRange()
    range.selectNodeContents(t)
    window.getSelection()!.addRange(range)
    const r = press(t.parentElement!, { ctrlKey: true })
    expect(openSpy).not.toHaveBeenCalled()
    expect(r.downPrevented).toBe(false)
  })

  it('a real link keeps its own behaviour with the modifier', () => {
    linux()
    show('Read [src/a.ts](https://example.com/a/b) now')
    const a = document.querySelector('.msg a[href]')!
    // The caret is INSIDE the link text, on a token that classifies as a path:
    // only the link rule in resolveChatTarget keeps it from being opened.
    const t = pointAt('src/a.ts', 2)
    expect(t.parentElement).toBe(a)
    // The app's own link handler decides what a click on a link does; the
    // modifier must change nothing about it.
    const plain = press(a)
    const r = press(a, { ctrlKey: true })
    expect(openSpy).not.toHaveBeenCalled()
    expect(r.downPrevented).toBe(false)
    expect(r).toEqual(plain)
    rightClick(a)
    expect(items()).toEqual(['Copy link'])
  })

  it('the 1.5 s window: a release after it does not open, one inside it does', () => {
    linux()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      show('Fails at src/a.ts today')
      const el = pointAt('src/a.ts', 2).parentElement!
      const init = { button: 0, ctrlKey: true, clientX: 40, clientY: 50 }
      fireEvent.mouseDown(el, init)
      vi.advanceTimersByTime(1501)
      fireEvent.click(el, init)
      expect(openSpy).not.toHaveBeenCalled()
      fireEvent.mouseDown(el, init)
      vi.advanceTimersByTime(1500)
      fireEvent.click(el, init)
      expect(openSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the IDE surface switched off between the press and the click opens nothing', () => {
    linux()
    show('Fails at src/a.ts today')
    const el = pointAt('src/a.ts', 2).parentElement!
    const init = { button: 0, ctrlKey: true, clientX: 40, clientY: 50 }
    fireEvent.mouseDown(el, init)
    useConnectionStore.setState({ serverCapabilities: { ...useConnectionStore.getState().serverCapabilities, ide: false } })
    fireEvent.click(el, init)
    expect(openSpy).not.toHaveBeenCalled()
  })

  describe('never offered, never an error', () => {
    it.each([
      ['an absolute path outside the folder', 'see /etc/hosts here', '/etc/hosts'],
      ['a path that leaves the folder through ..', 'see ../other/x.md here', '../other'],
      ['a ~ path', 'see ~/notes/a.md here', '~/notes'],
      ['a sibling sharing the folder name prefix', 'see /work/app-two/x.ts here', '/work/app-two'],
    ])('%s', (_name, text, needle) => {
      linux()
      show(text)
      const el = pointAt(needle, 2).parentElement!
      const r = press(el, { ctrlKey: true })
      expect(openSpy).not.toHaveBeenCalled()
      expect(r.downPrevented).toBe(false)
      expect(r.clickPrevented).toBe(false)
      rightClick(el)
      expect(items()).toEqual(['Copy path'])
      expect(useConnectionStore.getState().serverErrors).toHaveLength(0)
    })

    it('no working folder known', () => {
      linux()
      setStore({ cwd: null })
      show('Fails at src/a.ts today')
      const el = pointAt('src/a.ts', 2).parentElement!
      press(el, { ctrlKey: true })
      expect(openSpy).not.toHaveBeenCalled()
      rightClick(el)
      expect(items()).toEqual(['Copy path'])
    })

    it('IDE surface off: no click, no entry, the copy entries are unchanged', () => {
      linux()
      setStore({ ide: false })
      show('Fails at src/a.ts:12 today')
      const el = pointAt('src/a.ts', 2).parentElement!
      const r = press(el, { ctrlKey: true })
      expect(openSpy).not.toHaveBeenCalled()
      expect(r.downPrevented).toBe(false)
      rightClick(el)
      expect(items()).toEqual(['Copy path', 'Copy path with line'])
    })
  })
})

describe('"Open in Files" in the right-click menu (#7363 part 2)', () => {
  it('is the first entry, with the gesture as a hint, and opens at the line', () => {
    mac()
    show('Fails at src/a.ts:12 today')
    rightClick(pointAt('src/a.ts', 2).parentElement!)
    expect(items()).toEqual(['Open in Files', 'Copy path', 'Copy path with line'])
    expect(screen.getByTestId('session-context-menu-item-open-in-files').getAttribute('data-hint')).toBe('⌘-click')
    fireEvent.click(screen.getByText('Open in Files'))
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', 12, 'src/a.ts')
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })

  it('the hint names Ctrl+click off macOS', () => {
    linux()
    show('Fails at src/a.ts today')
    rightClick(pointAt('src/a.ts', 2).parentElement!)
    expect(screen.getByTestId('session-context-menu-item-open-in-files').getAttribute('data-hint')).toBe('Ctrl+click')
  })

  it('is reachable by keyboard: it holds focus first, Enter opens, the arrows reach the copy entries', () => {
    linux()
    show('Fails at src/a.ts today')
    rightClick(pointAt('src/a.ts', 2).parentElement!)
    const first = screen.getByTestId('session-context-menu-item-open-in-files')
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('session-context-menu-item-copy-path'))
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(openSpy).toHaveBeenCalledWith('/work/app/src/a.ts', undefined, 'src/a.ts')
  })

  it('also leads the menu for inline code that is exactly a path and for a code block path', () => {
    linux()
    show('Use `src/a.ts` and\n\n```\ncat lib/b.ts\n```\n')
    rightClick(pointAt('src/a', 1).parentElement!)
    expect(items()).toEqual(['Open in Files', 'Copy code'])
    cleanup()
    show('```\ncat lib/b.ts\n```\n')
    rightClick(pointAt('lib/b', 1).parentElement!)
    expect(items()).toEqual(['Open in Files', 'Copy path', 'Copy block'])
  })

  it('is absent when the IDE surface is off or the path is not openable', () => {
    linux()
    setStore({ ide: false })
    show('Fails at src/a.ts today and /etc/hosts too')
    rightClick(pointAt('src/a.ts', 2).parentElement!)
    expect(items()).toEqual(['Copy path'])
    cleanup()
    setStore()
    show('Fails at /etc/hosts today')
    rightClick(pointAt('/etc/hosts', 2).parentElement!)
    expect(items()).toEqual(['Copy path'])
  })

  it('does nothing if the IDE surface went off while the menu was open', () => {
    linux()
    show('Fails at src/a.ts today')
    rightClick(pointAt('src/a.ts', 2).parentElement!)
    useConnectionStore.setState({ serverCapabilities: { ...useConnectionStore.getState().serverCapabilities, ide: false } })
    fireEvent.click(screen.getByText('Open in Files'))
    expect(openSpy).not.toHaveBeenCalled()
  })
})

describe('what happens in the viewer after an open from chat (#7363 part 2)', () => {
  it.each([
    { retryAfterMs: 2501, hint: ' Retry in 3s.' },
    { retryAfterMs: 3_600_000, hint: ' Retry in 3600s.' },
    { retryAfterMs: 3_600_001, hint: '' },
    { retryAfterMs: Number.MAX_VALUE, hint: '' },
  ])('shows only usable retry guidance for a rate-limited chat open ($retryAfterMs ms)', ({ retryAfterMs, hint }) => {
    linux()
    const sent: Array<Record<string, unknown>> = []
    useConnectionStore.setState({
      openFileFromChat: realOpen,
      socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)), close: vi.fn() } as never,
    })
    show('See src/a.ts today')
    press(pointAt('src/a.ts', 2).parentElement!, { ctrlKey: true })
    const probe = sent.find((f) => f.type === 'read_file')!
    expect(probe.path).toBe('/work/app/src/a.ts')
    act(() => {
      handleMessage({ type: 'rate_limited', requestId: probe.requestId, retryAfterMs, message: 'Slow down' },
        { url: 'wss://t', token: '', socket: null, isReconnect: false, silent: false } as never)
    })
    expect(useConnectionStore.getState().viewMode).not.toBe('files')
    expect(useConnectionStore.getState().serverErrors).toMatchObject([
      { severity: 'warning', message: 'Could not open "src/a.ts": the server refused it.' + hint },
    ])
  })

  it('asks first, then goes to Files and pauses Follow; a refused read changes nothing', () => {
    linux()
    const sent: Array<Record<string, unknown>> = []
    const hctx = { url: 'wss://t', token: 't', socket: null, isReconnect: false, silent: false } as never
    useConnectionStore.setState({
      openFileFromChat: realOpen,
      socket: { readyState: WebSocket.OPEN, send: (d: string) => { sent.push(JSON.parse(d)) }, close: vi.fn() } as never,
    })
    const requestFileContent = vi.fn()
    let onContent: ((c: unknown) => void) | null = null
    useConnectionStore.setState({
      requestFileContent,
      setFileContentCallback: ((cb: ((c: unknown) => void) | null) => { onContent = cb }) as never,
    })
    useFollowModeStore.setState({ enabled: true, paused: false })

    const chat = show('Fails at src/gone.ts:9 today and src/there.ts:4')
    // a path the server refuses: a notice, nothing moves
    press(pointAt('src/gone.ts', 2).parentElement!, { ctrlKey: true })
    const probe = sent.find((f) => f.type === 'read_file')!
    expect(probe.path).toBe('/work/app/src/gone.ts')
    expect(useConnectionStore.getState().viewMode).not.toBe('files')
    act(() => {
      handleMessage({ type: 'file_content', path: probe.path, content: null, language: null, size: null, truncated: false, error: 'File not found', requestId: probe.requestId } as never, hctx)
    })
    expect(useConnectionStore.getState().viewMode).not.toBe('files')
    expect(useConnectionStore.getState().serverErrors.map((e) => e.message)).toEqual(['Could not open "src/gone.ts": file not found.'])
    expect(useConnectionStore.getState().sessionStates.s1?.selectedFilePath ?? null).toBeNull()

    // a path the server can read: Files opens
    press(pointAt('src/there.ts', 2).parentElement!, { ctrlKey: true })
    const probe2 = sent.filter((f) => f.type === 'read_file')[1]!
    act(() => {
      handleMessage({ type: 'file_content', path: probe2.path, content: 'const fromChat = true', language: 'typescript', size: 21, truncated: false, error: null, requestId: probe2.requestId } as never, hctx)
    })
    expect(useConnectionStore.getState().viewMode).toBe('files')
    expect(useConnectionStore.getState().sessionStates.s1?.selectedFilePath).toBe('/work/app/src/there.ts')
    chat.unmount()

    render(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state'), 'a manual open pauses Follow').toBe('paused')
    expect(requestFileContent).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('const fromChat = true')
    expect(sent.filter((f) => f.type === 'read_file')).toHaveLength(2)
    expect(onContent).not.toBeNull()
  })
})
