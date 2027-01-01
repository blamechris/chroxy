/**
 * #8703 — the REAL App on the REAL store: the Stop button / Escape reach the
 * store's gate through App's own wiring (App.test.tsx mocks the store, and
 * store/interrupt-confirm.test.tsx supplies its own `onInterrupt`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import type { ChatMessage } from '@chroxy/store-core'
import { App } from './App'
import { useConnectionStore, createEmptySessionState } from './store/connection'
import { handleMessage, setStore } from './store/message-handler'
import type { SessionState } from './store/types'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none' as const, start: vi.fn(), stop: vi.fn() }),
}))

// xterm's Terminal.open() needs matchMedia, which jsdom lacks (same stub as App.test.tsx).
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: () => <div data-testid="multi-terminal-view-mock" />,
}))

let sent: { type: string; sessionId?: string }[]
const msg = (id: string, type: ChatMessage['type'], content = 'x'): ChatMessage =>
  ({ id, type, content, timestamp: 1 }) as ChatMessage

function seed(messages: ChatMessage[], streamingMessageId: string | null = null) {
  const socket = {
    send: vi.fn((raw: string) => { try { sent.push(JSON.parse(raw)) } catch { /* noop */ } }),
    close: vi.fn(), readyState: WebSocket.OPEN, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as WebSocket
  useConnectionStore.setState({
    connectionPhase: 'connected',
    socket,
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: false, model: null, permissionMode: null, isBusy: true, createdAt: 1, conversationId: null }],
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId, messages } as unknown as SessionState },
    pendingInterruptConfirm: null,
  } as never)
}
const composer = () => screen.getByTestId('input-bar').querySelector('textarea') as HTMLTextAreaElement
const interrupts = () => sent.filter((f) => f.type === 'interrupt')

beforeEach(() => { sent = []; setStore(useConnectionStore as never) })
afterEach(() => {
  cleanup()
  useConnectionStore.setState({ pendingInterruptConfirm: null, socket: null, sessionStates: {}, sessions: [], activeSessionId: null, connectionPhase: 'disconnected' } as never)
})

describe('App wiring of the early-interrupt gate (#8703)', () => {
  it('the real Stop button opens the dialog and sends no interrupt frame', () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    fireEvent.click(screen.getByTestId('interrupt-button'))
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    expect(screen.getByText('Nothing has come back yet. Stop ends this turn here and asks the provider to stop it if it has already started.')).toBeInTheDocument()
    expect(interrupts()).toHaveLength(0)
  })

  it('Stop sends straight away once output has arrived (no dialog)', () => {
    seed([msg('u1', 'user_input'), msg('r1', 'response', 'hello')], 'r1')
    render(<App />)
    fireEvent.click(screen.getByTestId('interrupt-button'))
    expect(screen.queryByText('Stop this turn?')).toBeNull()
    expect(interrupts()).toHaveLength(1)
  })

  it('the first Escape opens the dialog (jsdom, synchronous dispatch; does NOT model browser ordering, see Modal.test.tsx)', () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    expect(interrupts()).toHaveLength(0)
  })

  it('the first Escape dispatched outside act opens the dialog (jsdom only; the in-flight-event race is guarded in Modal.test.tsx)', async () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const prev = g.IS_REACT_ACT_ENVIRONMENT
    g.IS_REACT_ACT_ENVIRONMENT = false
    try {
      composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 50))
    } finally {
      g.IS_REACT_ACT_ENVIRONMENT = prev
    }
    expect(screen.queryByText('Stop this turn?')).not.toBeNull()
    expect(interrupts()).toHaveLength(0)
  })

  it('a second Escape cancels the dialog and still sends nothing', () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByText('Stop this turn?')).toBeNull()
    expect(interrupts()).toHaveLength(0)
  })

  it('claude-tui: a real stream_start frame (empty response slot) still gates Stop', () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')], 'pending')
    render(<App />)
    act(() => {
      handleMessage({ type: 'stream_start', messageId: 'r1', sessionId: 's1' }, { url: 'wss://t', token: 'tok', socket: useConnectionStore.getState().socket, isReconnect: false, silent: false } as never)
    })
    const ss = useConnectionStore.getState().sessionStates.s1
    expect(ss?.messages.some((m) => m.type === 'response' && m.content === '')).toBe(true)
    fireEvent.click(screen.getByTestId('interrupt-button'))
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    expect(interrupts()).toHaveLength(0)
  })
})

describe('one press, one Stop (#9243)', () => {
  const withOutput = () => seed([msg('u1', 'user_input'), msg('r1', 'response', 'hello')], 'r1')
  const cmdDotEvent = (repeat: boolean) => {
    const ev = new KeyboardEvent('keydown', { key: '.', metaKey: true, repeat, bubbles: true, cancelable: true })
    act(() => { window.dispatchEvent(ev) })
    return ev
  }

  it('one Escape on the composer sends one frame', () => {
    withOutput()
    render(<App />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    expect(interrupts()).toHaveLength(1)
  })

  it('one Cmd+. sends one frame', () => {
    withOutput()
    render(<App />)
    cmdDotEvent(false)
    expect(interrupts()).toHaveLength(1)
  })

  it('a held Escape sends one frame', () => {
    withOutput()
    render(<App />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    fireEvent.keyDown(composer(), { key: 'Escape', repeat: true })
    fireEvent.keyDown(composer(), { key: 'Escape', repeat: true })
    expect(interrupts()).toHaveLength(1)
  })

  it('a held Cmd+. sends one frame', () => {
    withOutput()
    render(<App />)
    cmdDotEvent(false)
    cmdDotEvent(true)
    cmdDotEvent(true)
    expect(interrupts()).toHaveLength(1)
  })

  it('a repeat Escape does not dismiss the confirm dialog; a fresh one does', async () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    // Let the Modal's open stamp pass so the repeat is not swallowed by the in-flight guard.
    await new Promise((r) => setTimeout(r, 20))
    const target = (document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : screen.getByRole('dialog').querySelector('button')) as HTMLElement
    fireEvent.keyDown(target, { key: 'Escape', repeat: true })
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    expect(interrupts()).toHaveLength(0)
    fireEvent.keyDown(target, { key: 'Escape' })
    expect(screen.queryByText('Stop this turn?')).toBeNull()
    expect(interrupts()).toHaveLength(0)
  })

  it('a repeated Enter on the focused Keep running / Stop turn buttons does not answer the confirm dialog (#9271)', async () => {
    seed([msg('u1', 'user_input'), msg('thinking', 'thinking', '')])
    render(<App />)
    fireEvent.click(screen.getByTestId('interrupt-button'))
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 20))
    for (const id of ['confirm-dialog-cancel', 'confirm-dialog-confirm']) {
      // jsdom does not click on keydown; the prevented default is what stops the browser's click.
      expect(fireEvent.keyDown(screen.getByTestId(id), { key: 'Enter', repeat: true })).toBe(false)
    }
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    expect(interrupts()).toHaveLength(0)
  })
})
