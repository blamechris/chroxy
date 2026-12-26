/**
 * #9708 — Stop while the dashboard is not connected: the REAL App on the REAL store.
 *
 * An interrupt cannot reach the daemon without a connection, and it is never held for a
 * reconnect, so in every not-connected phase Stop is disabled and says why, a press or
 * Escape sends and queues nothing, and the running turn (and its queued follow-ups) keep
 * looking like what they are on the daemon. When the connection returns while the turn is
 * still running, Stop is live again without a reload.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, renderHook } from '@testing-library/react'
import { COMPOSER_DISABLED_REASONS, STOP_DISABLED_REASONS } from '@chroxy/store-core'
import type { ChatMessage, ConnectionPhase } from '@chroxy/store-core'
import { App } from './App'
import { useConnectionStore, createEmptySessionState } from './store/connection'
import { handleMessage, setStore, drainMessageQueue, clearMessageQueue, _testQueueInternals } from './store/message-handler'
import type { SessionState } from './store/types'
import { useCommands } from './store/commands'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none' as const, start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: () => <div data-testid="multi-terminal-view-mock" />,
}))

let sent: { type: string; sessionId?: string }[]
const msg = (id: string, type: ChatMessage['type'], content = 'x'): ChatMessage =>
  ({ id, type, content, timestamp: 1 }) as ChatMessage

const makeSocket = (readyState: number) => ({
  send: vi.fn((raw: string) => { try { sent.push(JSON.parse(raw)) } catch { /* noop */ } }),
  close: vi.fn(), readyState, addEventListener: vi.fn(), removeEventListener: vi.fn(),
}) as unknown as WebSocket

// A running turn with output already streaming (so Stop would send straight away when
// connected) and one queued follow-up whose bubble is on screen.
function seed(phase: ConnectionPhase, socket: WebSocket | null, extra: Partial<SessionState> = {}) {
  useConnectionStore.setState({
    connectionPhase: phase,
    socket,
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: true, createdAt: 1, conversationId: null }],
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r1',
        messages: [msg('u1', 'user_input'), msg('r1', 'response', 'hello'), msg('q1', 'user_input', 'later')],
        queuedMessages: [{ clientMessageId: 'q1', text: 'later', queuedAt: 1, status: 'confirmed' }],
        ...extra,
      } as unknown as SessionState,
    },
    pendingInterruptConfirm: null,
  } as never)
}
const stop = () => screen.getByTestId('interrupt-button') as HTMLButtonElement
const composer = () => screen.getByTestId('input-bar').querySelector('textarea') as HTMLTextAreaElement
const interrupts = () => sent.filter((f) => f.type === 'interrupt')
const describedTexts = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? `<missing ${id}>`)
const queued = () => useConnectionStore.getState().sessionStates.s1!.queuedMessages.map((q) => q.clientMessageId)
const bubbles = () => useConnectionStore.getState().sessionStates.s1!.messages.map((m) => m.id)

// Every phase but `connected`, from the table the composer's own sentences are keyed by
// (a Record over the type), not a hand-picked list.
const PHASES = Object.keys(COMPOSER_DISABLED_REASONS) as Array<keyof typeof STOP_DISABLED_REASONS>

beforeEach(() => { sent = []; clearMessageQueue(); setStore(useConnectionStore as never); useConnectionStore.setState({ serverErrors: [] } as never) })
afterEach(() => {
  cleanup()
  clearMessageQueue()
  useConnectionStore.setState({ pendingInterruptConfirm: null, socket: null, sessionStates: {}, sessions: [], activeSessionId: null, connectionPhase: 'disconnected', serverErrors: [] } as never)
})

describe('Stop while not connected (#9708)', () => {
  it('covers every not-connected phase the connection type has', () => {
    expect([...PHASES].sort()).toEqual(['connecting', 'disconnected', 'reconnecting', 'server_down', 'server_restarting'])
  })

  for (const phase of PHASES) {
    // A closed socket is what a dropped connection leaves behind; null is before any socket exists.
    for (const [socketName, socket] of [['a closed socket', () => makeSocket(WebSocket.CLOSED)], ['no socket', () => null]] as const) {
      describe(`${phase}, ${socketName}`, () => {
        it('Stop is disabled and described by a visible sentence worded for Stop', () => {
          seed(phase, socket())
          render(<App />)
          expect(stop().disabled).toBe(true)
          const texts = describedTexts(stop())
          expect(texts).toContain(STOP_DISABLED_REASONS[phase])
          // The visible line is in the page, and the connection line the other controls use is there too.
          expect(screen.getByTestId('input-bar-stop-status').textContent).toBe(STOP_DISABLED_REASONS[phase])
          expect(texts.some((t) => t === screen.getByTestId('input-bar-send-status').textContent)).toBe(true)
          expect(texts.every((t) => !t.startsWith('<missing'))).toBe(true)
        })

        it('a click and Escape send nothing, queue nothing and leave the turn and its follow-up as they were', () => {
          const s = socket()
          seed(phase, s)
          render(<App />)
          fireEvent.click(stop())
          fireEvent.keyDown(composer(), { key: 'Escape' })
          expect(interrupts()).toHaveLength(0)
          expect(_testQueueInternals.getQueue()).toHaveLength(0)
          expect(queued()).toEqual(['q1'])
          expect(bubbles()).toEqual(['u1', 'r1', 'q1'])
          expect(useConnectionStore.getState().sessionStates.s1!.streamingMessageId).toBe('r1')
          expect(screen.queryByText('Stop this turn?')).toBeNull()
          // Reconnect: whatever the queue holds is delivered, and it holds no interrupt.
          const reopened = makeSocket(WebSocket.OPEN)
          drainMessageQueue(reopened)
          expect(interrupts()).toHaveLength(0)
        })

        it('the store door refuses with false, changes nothing and queues nothing (Cmd+., the palette, the Control Room)', () => {
          seed(phase, socket())
          expect(useConnectionStore.getState().sendInterrupt()).toBe(false)
          expect(useConnectionStore.getState().sendInterrupt('s1', { confirmed: true })).toBe(false)
          expect(_testQueueInternals.getQueue()).toHaveLength(0)
          expect(queued()).toEqual(['q1'])
          expect(bubbles()).toEqual(['u1', 'r1', 'q1'])
        })
      })
    }
  }

  it('a Stop before the first output does not open the confirm dialog while not connected, and closes one left open', () => {
    seed('reconnecting', makeSocket(WebSocket.CLOSED), { streamingMessageId: null, messages: [msg('u1', 'user_input'), msg('thinking', 'thinking', '')], queuedMessages: [] })
    expect(useConnectionStore.getState().sendInterrupt()).toBe(false)
    expect(useConnectionStore.getState().pendingInterruptConfirm).toBeNull()
    useConnectionStore.setState({ pendingInterruptConfirm: { sessionId: 's1' } } as never)
    expect(useConnectionStore.getState().sendInterrupt('s1', { confirmed: true })).toBe(false)
    expect(useConnectionStore.getState().pendingInterruptConfirm).toBeNull()
  })

  it('an open socket that refuses the frame still sends nothing later and leaves the turn alone', () => {
    const socket = makeSocket(WebSocket.OPEN)
    ;(socket.send as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('closing') })
    seed('connected', socket)
    expect(useConnectionStore.getState().sendInterrupt()).toBe(false)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    expect(queued()).toEqual(['q1'])
    expect(bubbles()).toEqual(['u1', 'r1', 'q1'])
  })

  it('connected: Stop is live, has no Stop reason, and sends one interrupt', () => {
    seed('connected', makeSocket(WebSocket.OPEN))
    render(<App />)
    expect(stop().disabled).toBe(false)
    expect(stop().hasAttribute('aria-describedby')).toBe(false)
    expect(screen.queryByTestId('input-bar-stop-status')).toBeNull()
    fireEvent.click(stop())
    expect(interrupts()).toEqual([{ type: 'interrupt', sessionId: 's1' }])
    // #9795: the pressing page touches nothing locally, exactly like a page that is only
    // watching. The queue and the follow-up's bubble wait for the daemon's own frame.
    expect(queued()).toEqual(['q1'])
    expect(bubbles()).toEqual(['u1', 'r1', 'q1'])
    // The daemon reports the discard: the follow-up leaves the queue, its bubble stays and
    // is marked not sent, and the one notice names it.
    handleMessage({ type: 'message_dequeued', sessionId: 's1', clientMessageId: 'q1', queueLength: 0, reason: 'interrupted' }, { url: 'wss://t' } as never)
    expect(queued()).toEqual([])
    const after = useConnectionStore.getState().sessionStates.s1!.messages
    expect(after.filter((m) => m.type === 'user_input').map((m) => [m.id, m.notSent])).toEqual([['u1', undefined], ['q1', 'interrupted']])
    expect(after.filter((m) => m.id.startsWith('queue-discarded-'))).toHaveLength(1)
  })

  it('the connection returns while the turn is still running: Stop is live again without a reload', () => {
    seed('reconnecting', makeSocket(WebSocket.CLOSED))
    const { rerender } = render(<App />)
    expect(stop().disabled).toBe(true)
    fireEvent.click(stop())
    expect(interrupts()).toHaveLength(0)
    const open = makeSocket(WebSocket.OPEN)
    useConnectionStore.setState({ connectionPhase: 'connected', socket: open } as never)
    rerender(<App />)
    expect(stop().disabled).toBe(false)
    expect(screen.queryByTestId('input-bar-stop-status')).toBeNull()
    expect(describedTexts(stop())).toEqual([])
    fireEvent.click(stop())
    expect(interrupts()).toEqual([{ type: 'interrupt', sessionId: 's1' }])
  })
})

// ---------------------------------------------------------------------------
// One visible answer for a Stop that was not sent, from every door (#9708).
// ---------------------------------------------------------------------------
describe('a Stop that was not sent says so, from every door (#9708)', () => {
  const errors = () => useConnectionStore.getState().serverErrors.map((e) => e.message)
  // A turn that has produced no output yet, so a Stop from a connected page opens the confirm dialog.
  const awaitingFirstOutput = { streamingMessageId: null, messages: [msg('u1', 'user_input'), msg('thinking', 'thinking', '')], queuedMessages: [] }
  const refusingSocket = () => {
    const socket = makeSocket(WebSocket.OPEN)
    ;(socket.send as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('closing') })
    return socket
  }

  for (const phase of PHASES) {
    it(`${phase}: the store door shows the Stop sentence for the phase once, and sends and queues nothing`, () => {
      seed(phase, makeSocket(WebSocket.CLOSED))
      expect(useConnectionStore.getState().sendInterrupt()).toBe(false)
      expect(errors()).toEqual([STOP_DISABLED_REASONS[phase]])
      expect(useConnectionStore.getState().serverErrors[0]!.severity).toBe('warning')
      expect(interrupts()).toHaveLength(0)
      expect(_testQueueInternals.getQueue()).toHaveLength(0)
    })

    it(`${phase}: the palette's Interrupt entry and Cmd+. give the same answer`, () => {
      seed(phase, makeSocket(WebSocket.CLOSED))
      const { result } = renderHook(() => useCommands())
      result.current.find((c) => c.id === 'interrupt')!.action()
      expect(errors()).toEqual([STOP_DISABLED_REASONS[phase]])
      // Dismissed, so the shortcut's own answer is what shows next.
      useConnectionStore.setState({ serverErrors: [] } as never)
      render(<App />)
      fireEvent.keyDown(document, { key: '.', metaKey: true })
      // The first press's notice is still the newest, so the second press adds none: exactly one.
      fireEvent.keyDown(document, { key: '.', ctrlKey: true })
      expect(errors()).toEqual([STOP_DISABLED_REASONS[phase]])
      expect(interrupts()).toHaveLength(0)
    })
  }

  it('five presses while not connected show one notice, and a different sentence (the phase changed) still shows', () => {
    seed('reconnecting', makeSocket(WebSocket.CLOSED))
    for (let i = 0; i < 5; i++) useConnectionStore.getState().sendInterrupt()
    expect(errors()).toEqual([STOP_DISABLED_REASONS.reconnecting])
    useConnectionStore.setState({ connectionPhase: 'server_down' } as never)
    useConnectionStore.getState().sendInterrupt()
    useConnectionStore.getState().sendInterrupt()
    expect(errors()).toEqual([STOP_DISABLED_REASONS.reconnecting, STOP_DISABLED_REASONS.server_down])
  })

  it('the notice goes when the connection comes back, and no other notice does (#9844)', () => {
    seed('reconnecting', makeSocket(WebSocket.CLOSED))
    useConnectionStore.getState().addServerError('Something else happened', undefined, 'warning')
    useConnectionStore.getState().sendInterrupt()
    expect(errors()).toEqual(['Something else happened', STOP_DISABLED_REASONS.reconnecting])
    // Still down in another phase: the notice describes the outage, so it stays through the outage.
    useConnectionStore.setState({ connectionPhase: 'server_down' } as never)
    expect(errors()).toEqual(['Something else happened', STOP_DISABLED_REASONS.reconnecting])
    useConnectionStore.setState({ connectionPhase: 'connected', socket: makeSocket(WebSocket.OPEN) } as never)
    expect(errors()).toEqual(['Something else happened'])
  })

  it('the refused-frame notice goes on reconnect too, and a notice raised after the return stays (#9844)', () => {
    seed('connected', refusingSocket())
    useConnectionStore.getState().sendInterrupt()
    expect(errors()).toEqual(['Stop was not sent. The turn may still be running.'])
    useConnectionStore.setState({ connectionPhase: 'reconnecting' } as never)
    useConnectionStore.setState({ connectionPhase: 'connected' } as never)
    expect(errors()).toEqual([])
    useConnectionStore.getState().sendInterrupt()
    expect(errors()).toEqual(['Stop was not sent. The turn may still be running.'])
  })

  it('a Stop with no turn running stays silent while not connected', () => {
    seed('reconnecting', makeSocket(WebSocket.CLOSED), { isIdle: true, streamingMessageId: null, messages: [msg('u1', 'user_input'), msg('r1', 'response', 'done')], queuedMessages: [] })
    expect(useConnectionStore.getState().sendInterrupt()).toBe(false)
    expect(errors()).toEqual([])
  })

  it('the composer\'s Stop in the window where the phase still says connected but the socket is not open says it was not sent', () => {
    seed('connected', makeSocket(WebSocket.CLOSED))
    render(<App />)
    expect(stop().disabled).toBe(false)
    fireEvent.click(stop())
    expect(errors()).toEqual(['Stop was not sent. The turn may still be running.'])
    expect(interrupts()).toHaveLength(0)
    expect(queued()).toEqual(['q1'])
    expect(screen.getByText('Stop was not sent. The turn may still be running.')).toBeInTheDocument()
  })

  it('the "Stop this turn?" dialog closes by itself when the connection drops, and nothing is sent or queued', () => {
    seed('connected', makeSocket(WebSocket.OPEN), awaitingFirstOutput)
    const { rerender } = render(<App />)
    fireEvent.click(stop())
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    useConnectionStore.setState({ connectionPhase: 'reconnecting', socket: makeSocket(WebSocket.CLOSED) } as never)
    rerender(<App />)
    expect(screen.queryByText('Stop this turn?')).toBeNull()
    expect(useConnectionStore.getState().pendingInterruptConfirm).toBeNull()
    expect(interrupts()).toHaveLength(0)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    // The composer says why Stop cannot be pressed now.
    expect(stop().disabled).toBe(true)
    expect(screen.getByTestId('input-bar-stop-status').textContent).toBe(STOP_DISABLED_REASONS.reconnecting)
  })

  it('the dialog\'s Stop on an open socket that refuses the frame tells the person it was not sent', () => {
    seed('connected', refusingSocket(), awaitingFirstOutput)
    render(<App />)
    fireEvent.click(stop())
    expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop turn' }))
    expect(screen.queryByText('Stop this turn?')).toBeNull()
    expect(errors()).toEqual(['Stop was not sent. The turn may still be running.'])
    expect(screen.getByText('Stop was not sent. The turn may still be running.')).toBeInTheDocument()
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    expect(useConnectionStore.getState().sessionStates.s1!.streamingMessageId).toBeNull()
  })

  it('the dialog\'s Stop sends one interrupt and shows nothing when the socket is open', () => {
    const socket = makeSocket(WebSocket.OPEN)
    seed('connected', socket, awaitingFirstOutput)
    render(<App />)
    fireEvent.click(stop())
    fireEvent.click(screen.getByRole('button', { name: 'Stop turn' }))
    expect(interrupts()).toEqual([{ type: 'interrupt', sessionId: 's1' }])
    expect(errors()).toEqual([])
  })
})
