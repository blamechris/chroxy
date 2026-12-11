/**
 * "Send to agent" over a terminal selection (#8312, epic #8306).
 *
 * The REAL MultiTerminalView and TerminalSendToAgent; only TerminalView (xterm) and
 * the store are faked. jsdom cannot produce a real xterm selection, so the one seam
 * the action reads it through (`TerminalHandle.getSelection`) is stubbed here: what
 * these tests cannot show is a real mouse selection, which the browser smoke covers.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react'
import { useEffect } from 'react'
import fs from 'node:fs'
import path from 'node:path'
import { MultiTerminalView, type MultiTerminalViewProps, type SendSelectionResult } from './MultiTerminalView'
import { createShortcutRegistry } from '../shortcuts/registry'
import { DEFAULT_SHORTCUTS } from '../shortcuts/defaults'
import { __setSharedRegistryForTesting } from '../shortcuts/useShortcutRegistry'

// What each mocked terminal reports as selected, and the props its owner passed.
const selections: Record<string, string> = {}
const terminalProps: Record<string, { onSelectionChange?: (has: boolean) => void; swallowKey?: (e: KeyboardEvent) => boolean }> = {}

vi.mock('./TerminalView', () => ({
  TerminalView: (props: {
    initialData?: string
    onReady?: (h: Record<string, unknown>) => void
    onSelectionChange?: (has: boolean) => void
    swallowKey?: (e: KeyboardEvent) => boolean
  }) => {
    // initialData is `buf-<sessionId>` (see the store state below): how this mock knows who it is.
    const id = (props.initialData ?? '').replace('buf-', '')
    terminalProps[id] = { onSelectionChange: props.onSelectionChange, swallowKey: props.swallowKey }
    useEffect(() => {
      props.onReady?.({ write: vi.fn(), clear: vi.fn(), fit: vi.fn(), getSelection: () => selections[id] ?? '' })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return <div data-testid="mock-terminal" />
  },
}))

const mockSendTerminalInput = vi.fn()
const mockRequestTerminalResize = vi.fn()
const mockSetTerminalWriteCallback = vi.fn()
let sessionStates: Record<string, unknown> = {}

vi.mock('../store/connection', () => ({
  useConnectionStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector({
      setTerminalWriteCallback: mockSetTerminalWriteCallback,
      requestTerminalResize: mockRequestTerminalResize,
      requestTerminalResync: vi.fn(),
      sendTerminalInput: mockSendTerminalInput,
      sessionStates,
      connectionPhase: 'connected',
    }),
    { getState: () => ({ activeSessionId: activeId, sessionStates }) },
  ),
}))

let activeId = 'tui'

const SHELL = 'user-shell'
const sessionsFixture = [
  { sessionId: 'sh', name: 'Shell', provider: SHELL, createdAt: 1 },
  { sessionId: 'tui', name: 'Claude TUI', provider: 'claude-tui', createdAt: 2, lastActivityAt: 50 },
  { sessionId: 'sdk', name: 'Chat SDK', provider: 'claude-sdk', createdAt: 3, lastActivityAt: 900 },
  { sessionId: 'cdx', name: 'Chat Codex', provider: 'codex', createdAt: 4, lastActivityAt: 500 },
]

function setup(props: Partial<MultiTerminalViewProps> & { activeSessionId: string }) {
  activeId = props.activeSessionId
  const onSendSelection = vi.fn<NonNullable<MultiTerminalViewProps['onSendSelection']>>(
    (): SendSelectionResult => ({ ok: true }),
  )
  const utils = render(
    <MultiTerminalView
      sessions={sessionsFixture}
      onSendSelection={onSendSelection}
      {...props}
    />,
  )
  return { onSendSelection, ...utils }
}

function select(id: string, text: string) {
  selections[id] = text
  act(() => { terminalProps[id]!.onSelectionChange?.(text.length > 0) })
}

beforeEach(() => {
  for (const k of Object.keys(selections)) delete selections[k]
  for (const k of Object.keys(terminalProps)) delete terminalProps[k]
  sessionStates = Object.fromEntries(sessionsFixture.map(s => [s.sessionId, { terminalRawBuffer: `buf-${s.sessionId}` }]))
  __setSharedRegistryForTesting(createShortcutRegistry(DEFAULT_SHORTCUTS))
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const BUTTON = 'terminal-send-to-agent-button'

describe('the Send to agent button', () => {
  it('shows only while the terminal has non-blank selected text', () => {
    setup({ activeSessionId: 'tui' })
    expect(screen.queryByTestId(BUTTON)).toBeNull()
    select('tui', 'error: boom')
    expect(screen.getByTestId(BUTTON)).toBeInTheDocument()
    select('tui', '   \n\t ')
    expect(screen.queryByTestId(BUTTON)).toBeNull()
    select('tui', 'again')
    expect(screen.getByTestId(BUTTON)).toBeInTheDocument()
    select('tui', '')
    expect(screen.queryByTestId(BUTTON)).toBeNull()
  })

  it('belongs to the session the selection was made in', () => {
    const { rerender, onSendSelection } = setup({ activeSessionId: 'tui' })
    select('tui', 'in tui')
    rerender(<MultiTerminalView sessions={sessionsFixture} activeSessionId="sh" onSendSelection={onSendSelection} />)
    expect(screen.queryByTestId(BUTTON)).toBeNull()
  })

  it('is absent without a handler, and while the Output tab is not on screen', () => {
    const { rerender } = setup({ activeSessionId: 'tui', onSendSelection: undefined })
    select('tui', 'x')
    expect(screen.queryByTestId(BUTTON)).toBeNull()
    rerender(<MultiTerminalView sessions={sessionsFixture} activeSessionId="tui" onSendSelection={vi.fn()} visible={false} />)
    expect(screen.queryByTestId(BUTTON)).toBeNull()
  })

  it('has an accessible name that includes the shortcut', () => {
    setup({ activeSessionId: 'tui' })
    select('tui', 'x')
    const label = screen.getByTestId(BUTTON).getAttribute('aria-label') ?? ''
    expect(label).toContain('Send selection to agent')
    expect(label.toLowerCase()).toContain('shift+e')
  })
})

describe('where the excerpt goes', () => {
  it('a session with its own composer sends to itself, no menu, and passes the selection and terminal name', () => {
    const { onSendSelection } = setup({ activeSessionId: 'tui' })
    select('tui', 'error: boom')
    fireEvent.click(screen.getByTestId(BUTTON))
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection).toHaveBeenCalledWith({
      sourceSessionId: 'tui', targetSessionId: 'tui', selection: 'error: boom', terminalName: 'Claude TUI',
    })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
  })

  it('a user shell with exactly one chat session goes straight to it', () => {
    const { onSendSelection } = setup({
      activeSessionId: 'sh',
      sessions: [sessionsFixture[0]!, sessionsFixture[2]!],
    })
    select('sh', 'ls: cannot access')
    fireEvent.click(screen.getByTestId(BUTTON))
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection.mock.calls[0]![0]).toMatchObject({ sourceSessionId: 'sh', targetSessionId: 'sdk', terminalName: 'Shell' })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
  })

  it('a user shell with several chat sessions lists them most recent first, by tab name, and sends to the pick', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    select('sh', 'ls: cannot access')
    fireEvent.click(screen.getByTestId(BUTTON))
    const menu = screen.getByTestId('terminal-send-to-agent-menu')
    expect(menu).toHaveAttribute('role', 'menu')
    const items = within(menu).getAllByRole('menuitem')
    expect(items.map(i => i.textContent)).toEqual(['Chat SDK', 'Chat Codex', 'Claude TUI'])
    expect(onSendSelection).not.toHaveBeenCalled()
    fireEvent.click(items[1]!)
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection.mock.calls[0]![0]).toMatchObject({ sourceSessionId: 'sh', targetSessionId: 'cdx' })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
  })

  it('a user shell with no chat session: disabled, with the reason visible, and nothing is sent', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh', sessions: [sessionsFixture[0]!] })
    select('sh', 'ls: cannot access')
    const btn = screen.getByTestId(BUTTON)
    expect(btn).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('terminal-send-to-agent-status')).toHaveTextContent('Open a chat session to send this to')
    fireEvent.click(btn)
    expect(onSendSelection).not.toHaveBeenCalled()
  })

  it('shows the reason when the composer side refuses (nothing was added)', () => {
    const { onSendSelection } = setup({ activeSessionId: 'tui' })
    onSendSelection.mockReturnValue({ ok: false, reason: 'Selection is too large to send' })
    select('tui', 'x'.repeat(10))
    fireEvent.click(screen.getByTestId(BUTTON))
    expect(screen.getByTestId('terminal-send-to-agent-status')).toHaveTextContent('Selection is too large to send')
    // a new selection clears the stale refusal
    select('tui', 'something else')
    expect(screen.queryByTestId('terminal-send-to-agent-status')).toBeNull()
  })

  it('reads the selection again at send time: a selection cleared since is not sent', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    select('sh', 'first')
    fireEvent.click(screen.getByTestId(BUTTON))
    selections.sh = ''
    fireEvent.click(screen.getAllByRole('menuitem')[0]!)
    expect(onSendSelection).not.toHaveBeenCalled()
  })
})

describe('keyboard', () => {
  it('the menu is operable from the keyboard: focus lands in it, arrows move, Escape closes and returns focus', () => {
    setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    const btn = screen.getByTestId(BUTTON)
    expect(btn).toHaveAttribute('aria-haspopup', 'menu')
    btn.focus()
    fireEvent.click(btn)
    const items = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(items[1]!, { key: 'ArrowUp' })
    fireEvent.keyDown(items[0]!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 1])
    fireEvent.keyDown(items[items.length - 1]!, { key: 'Escape' })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
    expect(document.activeElement).toBe(btn)
    expect(btn).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes on a press outside, without running the action or touching the PTY', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
    expect(onSendSelection).not.toHaveBeenCalled()
    expect(mockSendTerminalInput).not.toHaveBeenCalled()
  })

  it('a press inside the button or menu does not close it', () => {
    setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    fireEvent.mouseDown(screen.getAllByRole('menuitem')[0]!)
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByTestId(BUTTON))
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
  })

  it('closes when focus leaves the button-and-menu group, and not while it moves inside', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    try {
      select('sh', 'text')
      fireEvent.click(screen.getByTestId(BUTTON))
      const items = screen.getAllByRole('menuitem')
      act(() => { items[0]!.focus() })
      act(() => { items[1]!.focus() })
      expect(document.activeElement).toBe(items[1])
      expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
      act(() => { outside.focus() })
      expect(document.activeElement).toBe(outside)
      expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
      expect(onSendSelection).not.toHaveBeenCalled()
      expect(mockSendTerminalInput).not.toHaveBeenCalled()
    } finally {
      outside.remove()
    }
  })

  // WebKit: pressing a button does not focus it, so the focused item blurs with a
  // null relatedTarget while the press is still in progress.
  it('a WebKit-shaped click on an item is not cancelled by the blur that precedes it', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    const items = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(items[0])
    fireEvent.mouseDown(items[1]!)
    fireEvent.blur(items[0]!, { relatedTarget: null })
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
    fireEvent.mouseUp(items[1]!)
    fireEvent.click(items[1]!)
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection.mock.calls[0]![0]).toMatchObject({ targetSessionId: 'cdx' })
  })

  it('once that press has completed, a null-relatedTarget blur closes the menu again', () => {
    setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    const items = screen.getAllByRole('menuitem')
    fireEvent.mouseDown(items[1]!)
    fireEvent.mouseUp(items[1]!)
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
    fireEvent.blur(items[0]!, { relatedTarget: null })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
  })

  it('a press that starts inside and is released outside does not leave the press stuck', () => {
    setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    const items = screen.getAllByRole('menuitem')
    fireEvent.mouseDown(items[1]!)
    fireEvent.mouseUp(document.body)
    fireEvent.blur(items[0]!, { relatedTarget: null })
    expect(screen.queryByTestId('terminal-send-to-agent-menu')).toBeNull()
  })

  it('choosing an item still sends to it', () => {
    const { onSendSelection } = setup({ activeSessionId: 'sh' })
    select('sh', 'text')
    fireEvent.click(screen.getByTestId(BUTTON))
    const items = screen.getAllByRole('menuitem')
    items[0]!.focus()
    fireEvent.mouseDown(items[2]!)
    fireEvent.click(items[2]!)
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection.mock.calls[0]![0]).toMatchObject({ targetSessionId: 'tui' })
  })

  it('the shortcut runs the same decision as the button', () => {
    let run: (() => boolean) | null = null
    const registerSendSelection = vi.fn((fn: (() => boolean) | null) => { run = fn })
    const { onSendSelection } = setup({ activeSessionId: 'tui', registerSendSelection })
    expect(run).toBeTypeOf('function')
    // nothing selected: not handled, so the key keeps its normal meaning
    expect(run!()).toBe(false)
    expect(onSendSelection).not.toHaveBeenCalled()
    select('tui', 'error: boom')
    let handled = false
    act(() => { handled = run!() })
    expect(handled).toBe(true)
    expect(onSendSelection).toHaveBeenCalledTimes(1)
    expect(onSendSelection.mock.calls[0]![0]).toMatchObject({ targetSessionId: 'tui', selection: 'error: boom' })
  })

  it('the shortcut opens the menu when a user shell could send to several sessions', () => {
    let run: (() => boolean) | null = null
    const { onSendSelection } = setup({ activeSessionId: 'sh', registerSendSelection: (fn) => { run = fn } })
    select('sh', 'text')
    act(() => { run!() })
    expect(screen.getByTestId('terminal-send-to-agent-menu')).toBeInTheDocument()
    expect(onSendSelection).not.toHaveBeenCalled()
  })

  it('the shortcut with nowhere to send shows the reason and sends nothing', () => {
    let run: (() => boolean) | null = null
    const { onSendSelection } = setup({
      activeSessionId: 'sh', sessions: [sessionsFixture[0]!], registerSendSelection: (fn) => { run = fn },
    })
    select('sh', 'text')
    let handled = false
    act(() => { handled = run!() })
    expect(handled).toBe(true)
    expect(onSendSelection).not.toHaveBeenCalled()
    expect(screen.getByTestId('terminal-send-to-agent-status')).toHaveTextContent('Open a chat session')
  })

  it('unregisters the shortcut action on unmount', () => {
    const registerSendSelection = vi.fn()
    const { unmount } = setup({ activeSessionId: 'tui', registerSendSelection })
    unmount()
    expect(registerSendSelection).toHaveBeenLastCalledWith(null)
  })

  it('withholds the shortcut from xterm only while there is a selection to send', () => {
    setup({ activeSessionId: 'tui' })
    const key = (over: Partial<KeyboardEventInit> = {}) =>
      new KeyboardEvent('keydown', { key: 'E', metaKey: true, shiftKey: true, ...over })
    // no selection yet: the key reaches the shell as usual
    expect(terminalProps.tui!.swallowKey!(key())).toBe(false)
    select('tui', 'error: boom')
    expect(terminalProps.tui!.swallowKey!(key())).toBe(true)
    // other keys, and other chords, are never swallowed
    expect(terminalProps.tui!.swallowKey!(key({ key: 'a' }))).toBe(false)
    expect(terminalProps.tui!.swallowKey!(key({ shiftKey: false }))).toBe(false)
    expect(terminalProps.tui!.swallowKey!(key({ metaKey: false }))).toBe(false)
  })

  it('a shortcut rebound to a plain key never withholds that key from the terminal', () => {
    const registry = createShortcutRegistry(DEFAULT_SHORTCUTS)
    registry.setBinding('terminal.sendSelection', 'e')
    __setSharedRegistryForTesting(registry)
    setup({ activeSessionId: 'tui' })
    select('tui', 'error: boom')
    expect(terminalProps.tui!.swallowKey!(new KeyboardEvent('keydown', { key: 'e' }))).toBe(false)
    expect(mockSendTerminalInput).not.toHaveBeenCalled()
  })
})

describe('writes nothing to any PTY', () => {
  it('button, menu and shortcut together never call sendTerminalInput or resize the PTY', () => {
    let run: (() => boolean) | null = null
    setup({ activeSessionId: 'sh', registerSendSelection: (fn) => { run = fn } })
    select('sh', 'ls: cannot access')
    mockRequestTerminalResize.mockClear()
    fireEvent.click(screen.getByTestId(BUTTON))
    fireEvent.click(screen.getAllByRole('menuitem')[0]!)
    select('sh', 'again')
    act(() => { run!() })
    fireEvent.click(screen.getAllByRole('menuitem')[1]!)
    expect(mockSendTerminalInput).not.toHaveBeenCalled()
    expect(mockRequestTerminalResize).not.toHaveBeenCalled()
  })

  it('the same holds for a session that is its own target', () => {
    setup({ activeSessionId: 'tui' })
    select('tui', 'error: boom')
    fireEvent.click(screen.getByTestId(BUTTON))
    expect(mockSendTerminalInput).not.toHaveBeenCalled()
  })
})

describe('tap targets (44px floor)', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf8')
  const rule = (selector: string): string => {
    const start = css.indexOf(`${selector} {`)
    if (start < 0) return ''
    return css.slice(start, css.indexOf('}', start))
  }

  it('the button and every menu item are at least 44 by 44', () => {
    const rules = rule('.terminal-send-to-agent-button,\n.terminal-send-to-agent-item')
    expect(rules.includes('min-height: 44px'), 'min-height 44px').toBe(true)
    expect(rules.includes('min-width: 44px'), 'min-width 44px').toBe(true)
  })
})
