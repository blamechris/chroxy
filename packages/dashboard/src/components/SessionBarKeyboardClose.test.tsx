/**
 * SessionBar keyboard close (#9774).
 *
 * Enter / Space pressed on the close button must stay with the button (the
 * browser turns them into its click), so the tab's keydown handler leaves
 * events from inside the tab alone. jsdom does not synthesise a click from a
 * keydown on a button, so that step is left to the browser check; these tests
 * assert the handler's side of it: `defaultPrevented` is false and nothing
 * switched, lifted or closed.
 *
 * Delete on a focused closable tab starts the same close flow as the button.
 */
import { useState } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react'
import { SessionBar, type SessionTabData } from './SessionBar'
import { ConfirmDialog } from './ConfirmDialog'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeSessions(): SessionTabData[] {
  return [
    { sessionId: 'a', name: 'Alpha', isBusy: false, isActive: true },
    { sessionId: 'b', name: 'Beta', isBusy: false, isActive: false },
    { sessionId: 'c', name: 'Gamma', isBusy: false, isActive: false },
  ]
}

function setup(over: { sessions?: SessionTabData[]; onReorder?: (ids: string[]) => void } = {}) {
  const onSwitch = vi.fn()
  const onClose = vi.fn()
  const utils = render(
    <SessionBar
      sessions={over.sessions ?? makeSessions()}
      onSwitch={onSwitch}
      onClose={onClose}
      onRename={vi.fn()}
      onNewSession={vi.fn()}
      onReorder={over.onReorder}
    />,
  )
  return { onSwitch, onClose, ...utils }
}

describe('SessionBar keys from controls inside a tab (#9774)', () => {
  for (const key of ['Enter', ' ']) {
    const name = key === ' ' ? 'Space' : key

    it(`${name} on the close button is not handled by the tab`, () => {
      const onReorder = vi.fn()
      const { onSwitch, onClose } = setup({ onReorder })
      const tab = screen.getByTestId('session-tab-b')
      const closeBtn = within(tab).getByTestId('tab-close')
      // fireEvent returns false when a handler called preventDefault().
      const notPrevented = fireEvent.keyDown(closeBtn, { key })
      expect(notPrevented, 'the tab swallowed the key before the button could click').toBe(true)
      expect(onSwitch).not.toHaveBeenCalled()
      expect(tab.classList.contains('lifted')).toBe(false)
      // The click is the browser's job; the handler itself must not close.
      expect(onClose).not.toHaveBeenCalled()
      // And the button still does its close flow on the click the browser sends.
      fireEvent.click(closeBtn)
      expect(onClose).toHaveBeenCalledWith('b')
      expect(onSwitch).not.toHaveBeenCalled()
    })

    it(`${name} on the tab itself still switches`, () => {
      const { onSwitch } = setup()
      const notPrevented = fireEvent.keyDown(screen.getByTestId('session-tab-b'), { key })
      expect(notPrevented).toBe(false)
      expect(onSwitch).toHaveBeenCalledWith('b')
    })
  }

  it('Space on the tab still lifts it for reordering, and a Space on its close button does not', () => {
    setup({ onReorder: vi.fn() })
    const tab = screen.getByTestId('session-tab-b')
    fireEvent.keyDown(within(tab).getByTestId('tab-close'), { key: ' ' })
    expect(tab.classList.contains('lifted')).toBe(false)
    fireEvent.keyDown(tab, { key: ' ' })
    expect(tab.classList.contains('lifted')).toBe(true)
  })

  it('arrow keys on the tab still move focus', () => {
    setup()
    const tabA = screen.getByTestId('session-tab-a')
    tabA.focus()
    fireEvent.keyDown(tabA, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-b'))
  })
})

describe('SessionBar Delete on a focused tab (#9774)', () => {
  it('starts the close flow for that tab', () => {
    const { onClose, onSwitch } = setup()
    const notPrevented = fireEvent.keyDown(screen.getByTestId('session-tab-b'), { key: 'Delete' })
    expect(notPrevented).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith('b')
    expect(onSwitch).not.toHaveBeenCalled()
  })

  it('does nothing on a tab with no close button (a single session)', () => {
    const { onClose } = setup({ sessions: makeSessions().slice(0, 1) })
    expect(screen.queryByTestId('tab-close')).toBeNull()
    fireEvent.keyDown(screen.getByTestId('session-tab-a'), { key: 'Delete' })
    expect(onClose).not.toHaveBeenCalled()
  })

  for (const mod of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey'] as const) {
    it(`does nothing with ${mod} held`, () => {
      const { onClose } = setup()
      const notPrevented = fireEvent.keyDown(screen.getByTestId('session-tab-b'), { key: 'Delete', [mod]: true })
      expect(notPrevented).toBe(true)
      expect(onClose).not.toHaveBeenCalled()
    })
  }

  it('does nothing while the tab is lifted for reordering', () => {
    const { onClose } = setup({ onReorder: vi.fn() })
    const tab = screen.getByTestId('session-tab-b')
    fireEvent.keyDown(tab, { key: ' ' })
    expect(tab.classList.contains('lifted')).toBe(true)
    fireEvent.keyDown(tab, { key: 'Delete' })
    expect(onClose).not.toHaveBeenCalled()
  })
})

// The ordinary close: the bar, the REAL confirmation dialog, and a removal that
// arrives later (the daemon's reply), in that order. Confirming only closes the
// dialog; the session leaves the list when `remove()` is called.
interface HarnessControls {
  remove: (id: string) => void
  select: (id: string | null) => void
}

function Harness({ controls, initialActive = 'a', controlRoom = false }: {
  controls: HarnessControls
  initialActive?: string | null
  controlRoom?: boolean
}) {
  const [list, setList] = useState<SessionTabData[]>(makeSessions())
  const [activeId, setActiveId] = useState<string | null>(initialActive)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  controls.remove = id => setList(prev => prev.filter(s => s.sessionId !== id))
  controls.select = id => setActiveId(id)
  const sessions = list.map(s => ({ ...s, isActive: s.sessionId === activeId }))
  return (
    <>
      <SessionBar
        sessions={sessions}
        onSwitch={vi.fn()}
        onClose={id => setConfirmId(id)}
        onRename={vi.fn()}
        onNewSession={vi.fn()}
        controlRoom={controlRoom ? { open: true, active: true, onActivate: vi.fn(), onClose: vi.fn() } : undefined}
      />
      <input data-testid="elsewhere" />
      <ConfirmDialog
        open={confirmId !== null}
        title="Close session?"
        message="Close it?"
        confirmLabel="Close session"
        onConfirm={() => setConfirmId(null)}
        onCancel={() => setConfirmId(null)}
      />
    </>
  )
}

function renderHarness(opts: { initialActive?: string | null; controlRoom?: boolean } = {}) {
  const controls: HarnessControls = { remove: () => {}, select: () => {} }
  render(<Harness controls={controls} {...opts} />)
  return {
    remove: (id: string) => act(() => controls.remove(id)),
    select: (id: string | null) => act(() => controls.select(id)),
  }
}

const confirm = () => fireEvent.click(screen.getByText('Close session', { selector: 'button' }))
const cancel = () => fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))

describe('SessionBar focus after a close, through the real dialog (#9774)', () => {
  it('Delete, confirm, then the removal: focus ends on the selected tab (not the first)', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()
    expect(document.activeElement).not.toBe(tabB)
    confirm()
    // the dialog handed focus back to the tab being closed
    expect(document.activeElement).toBe(tabB)
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('Enter on the close button, confirm, removal: focus ends on the selected tab (not the first)', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.keyDown(btn, { key: 'Enter' })
    fireEvent.click(btn) // what the browser does with the Enter
    confirm()
    expect(document.activeElement).toBe(btn)
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('Space on the close button, confirm, removal: focus ends on the selected tab (not the first)', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.keyDown(btn, { key: ' ' })
    fireEvent.click(btn)
    confirm()
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('with no selected session tab at the removal, focus falls back to the first tab', () => {
    const { remove, select } = renderHarness({ initialActive: 'c' })
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    confirm()
    expect(document.activeElement).toBe(tabB)
    select(null)
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-a'))
  })

  it('with the Control Room tab selected, focus lands on the Control Room tab', () => {
    // The Control Room tab is the one aria-selected tab while it is the focused view.
    const { remove } = renderHarness({ initialActive: 'c', controlRoom: true })
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    confirm()
    remove('b')
    const crTab = screen.getByTestId('control-room-tab')
    // The Control Room tab is also the first tab, so landing on it alone would
    // pass for the first-tab fallback: it must be the SELECTED tab.
    expect(crTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(crTab)
  })

  it('a pointer close keeps the browser focus behaviour (focus is not moved)', () => {
    const { remove } = renderHarness()
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.pointerDown(btn)
    fireEvent.click(btn)
    confirm()
    remove('b')
    expect(document.activeElement).toBe(document.body)
  })

  it('cancel, then a key on a tab, then a removal: focus is not moved', () => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    cancel()
    expect(document.activeElement).toBe(tabB)
    // A non-navigation key clears the pending close without moving focus.
    fireEvent.keyDown(tabB, { key: 'Shift' })
    expect(document.activeElement).toBe(tabB)
    remove('b')
    expect(document.activeElement).toBe(document.body)
  })

  it.each([
    ['Home', 'a'],
    ['End', 'c'],
  ])('cancel, then %s, then removal keeps focus on tab %s', (key, destination) => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    cancel()
    fireEvent.keyDown(tabB, { key })
    const target = screen.getByTestId(`session-tab-${destination}`)
    expect(target).toHaveFocus()
    remove('b')
    expect(target).toHaveFocus()
  })

  it('cancel, then a pointer press in the tab bar, then a removal: focus is not moved', () => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    cancel()
    fireEvent.pointerDown(screen.getByTestId('session-tab-c'))
    remove('b')
    expect(document.activeElement).toBe(document.body)
  })

  it('cancel, then nothing, then a removal long after: focus is not moved', () => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    cancel()
    const t0 = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 60_000)
    remove('b')
    expect(document.activeElement).toBe(document.body)
  })

  it('the dialog staying open for a long time does not use up the window', () => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    const t0 = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 120_000)
    confirm() // focus returns to the tab now: the clock starts here
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 121_000)
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-a'))
  })

  it('focus is never taken from a control the person moved to', () => {
    const { remove } = renderHarness()
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    confirm()
    const input = screen.getByTestId('elsewhere')
    input.focus()
    remove('b')
    expect(document.activeElement).toBe(input)
  })
})

describe('SessionBar keys on the close button other than Enter and Space (#9774)', () => {
  it('arrow keys move focus between tabs from the close button', () => {
    setup()
    const btn = within(screen.getByTestId('session-tab-a')).getByTestId('tab-close')
    btn.focus()
    fireEvent.keyDown(btn, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-b'))
  })

  it('the context-menu key from the close button opens the tab menu', () => {
    setup()
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.keyDown(btn, { key: 'ContextMenu' })
    expect(screen.getByTestId('session-context-menu')).toBeInTheDocument()
  })

  it('Delete on the close button starts the close flow for that tab', () => {
    const { onClose } = setup()
    fireEvent.keyDown(within(screen.getByTestId('session-tab-b')).getByTestId('tab-close'), { key: 'Delete' })
    expect(onClose).toHaveBeenCalledWith('b')
  })
})

describe('SessionBar slow answer to a blocking confirm (#9774)', () => {
  // A busy session's close asks through window.confirm inside onClose, which
  // blocks; the stub below takes ten seconds to answer.
  function setupBlocking(answer: boolean, sessions: SessionTabData[]) {
    const t0 = Date.now()
    let now = t0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    vi.spyOn(window, 'confirm').mockImplementation(() => { now += 10_000; return answer })
    const props = {
      onSwitch: vi.fn(),
      onClose: () => { window.confirm('still running') },
      onRename: vi.fn(),
      onNewSession: vi.fn(),
    }
    const view = render(<SessionBar sessions={sessions} {...props} />)
    const without = (id: string) => sessions.filter(s => s.sessionId !== id)
    return { view, props, without, advance: (ms: number) => { now += ms } }
  }
  const withC = () => makeSessions().map(s => ({ ...s, isActive: s.sessionId === 'c' }))

  it('Delete, a ten second wait, accepted, removal: focus ends on the selected tab', () => {
    const { view, props, without } = setupBlocking(true, withC())
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    tabB.blur()
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('Enter on the close button, a ten second wait, accepted, removal: focus ends on the selected tab', () => {
    const { view, props, without } = setupBlocking(true, withC())
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.keyDown(btn, { key: 'Enter' })
    fireEvent.click(btn)
    btn.blur()
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('declined: nothing moves, and a later unrelated removal moves nothing', () => {
    const { view, props, without, advance } = setupBlocking(false, withC())
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    expect(document.activeElement).toBe(tabB)
    tabB.blur()
    advance(60_000)
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })

  // Declined, inside the window. SessionBar cannot tell a decline from an accept
  // (both return), so the request stays armed for the window, like the in-page
  // dialog's cancel path. These pin that choice.
  it('declined, then that session leaves within the window with focus on the body: focus lands on the selected tab', () => {
    const { view, props, without, advance } = setupBlocking(false, withC())
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    tabB.blur()
    advance(2_000)
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('declined, then that session leaves within the window with focus on another control: focus is not taken', () => {
    const { view, props, without, advance } = setupBlocking(false, withC())
    const other = render(<input data-testid="elsewhere-input" />)
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    const input = screen.getByTestId('elsewhere-input')
    input.focus()
    advance(2_000)
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(input)
    other.unmount()
  })

  it('declined, then a different session leaves within the window: nothing moves; that session leaving later still lands', () => {
    const { view, props, advance } = setupBlocking(false, withC())
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    tabB.blur()
    advance(1_000)
    const noA = makeSessions().filter(s => s.sessionId !== 'a').map(s => ({ ...s, isActive: s.sessionId === 'c' }))
    view.rerender(<SessionBar sessions={noA} {...props} />)
    expect(document.activeElement).toBe(document.body)
    advance(1_000)
    view.rerender(<SessionBar sessions={noA.filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('a mouse click on the close button leaves no request armed, even through a slow confirm', () => {
    const { view, props, without } = setupBlocking(true, withC())
    const btn = within(screen.getByTestId('session-tab-b')).getByTestId('tab-close')
    btn.focus()
    fireEvent.pointerDown(btn)
    fireEvent.click(btn)
    btn.blur()
    view.rerender(<SessionBar sessions={without('b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })
})

describe('SessionBar conditions around the close key (#9774)', () => {
  it('a key pressed in the rename input is ignored by the tab', () => {
    const onRename = vi.fn()
    const sessions = makeSessions().map(s => ({ ...s, isActive: s.sessionId === 'c' }))
    const props = { onSwitch: vi.fn(), onClose: vi.fn(), onRename, onNewSession: vi.fn() }
    const view = render(<SessionBar sessions={sessions} {...props} />)
    fireEvent.doubleClick(within(screen.getByTestId('session-tab-b')).getByText('Beta'))
    const input = screen.getByDisplayValue('Beta')
    fireEvent.keyDown(input, { key: 'Delete' })
    expect(props.onClose).not.toHaveBeenCalled()
    // Enter commits the rename; it must not also arm a close focus request
    fireEvent.change(input, { target: { value: 'Beta2' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onRename).toHaveBeenCalledWith('b', 'Beta2')
    view.rerender(<SessionBar sessions={sessions.filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })

  it('Delete on the close button of a lifted tab does nothing', () => {
    const { onClose } = setup({ onReorder: vi.fn() })
    const tab = screen.getByTestId('session-tab-b')
    fireEvent.keyDown(tab, { key: ' ' })
    expect(tab.classList.contains('lifted')).toBe(true)
    fireEvent.keyDown(within(tab).getByTestId('tab-close'), { key: 'Delete' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('focus arriving on a different tab does not re-stamp a pending request', () => {
    const t0 = Date.now()
    let now = t0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const sessions = makeSessions().map(s => ({ ...s, isActive: s.sessionId === 'c' }))
    const props = { onSwitch: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onNewSession: vi.fn() }
    const view = render(<SessionBar sessions={sessions} {...props} />)
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    now += 60_000
    const tabC = screen.getByTestId('session-tab-c')
    tabC.focus()
    tabC.blur()
    view.rerender(<SessionBar sessions={sessions.filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })
})

// #9794 — Close chosen from the tab's context menu. The menu hands focus back to
// the tab on unmount, and the tab then leaves the list, so the keyboard path needs
// the same landing as Delete; a mouse choice must not arm anything.
describe('SessionBar Close from the tab context menu (#9794)', () => {
  const openMenuWithKey = (tab: HTMLElement) => {
    tab.focus()
    fireEvent.keyDown(tab, { key: 'ContextMenu' })
    fireEvent.keyDown(screen.getByTestId('session-context-menu-item-rename'), { key: 'ArrowDown' })
    const close = screen.getByTestId('session-context-menu-item-close')
    expect(close).toHaveFocus()
    return close
  }

  it('keyboard Close, confirm, removal: focus ends on the selected tab', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const tabB = screen.getByTestId('session-tab-b')
    const item = openMenuWithKey(tabB)
    fireEvent.keyDown(item, { key: 'Enter' })
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('confirm-dialog-cancel')).toHaveFocus()
    confirm()
    expect(document.activeElement).toBe(tabB)
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('keyboard Close with Space behaves the same', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const item = openMenuWithKey(screen.getByTestId('session-tab-b'))
    fireEvent.keyDown(item, { key: ' ' })
    confirm()
    remove('b')
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('keyboard Close with no confirmation (the session leaves directly): focus ends on the selected tab', () => {
    const sessions = makeSessions().map(s => ({ ...s, isActive: s.sessionId === 'c' }))
    const props = { onSwitch: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onNewSession: vi.fn() }
    const view = render(<SessionBar sessions={sessions} {...props} />)
    const item = openMenuWithKey(screen.getByTestId('session-tab-b'))
    fireEvent.keyDown(item, { key: 'Enter' })
    expect(props.onClose).toHaveBeenCalledWith('b')
    view.rerender(<SessionBar sessions={sessions.filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-c'))
  })

  it('keyboard Close, cancel: focus returns to the tab the menu was opened on', () => {
    renderHarness({ initialActive: 'c' })
    const tabB = screen.getByTestId('session-tab-b')
    const item = openMenuWithKey(tabB)
    fireEvent.keyDown(item, { key: 'Enter' })
    expect(screen.getByTestId('confirm-dialog-cancel')).toHaveFocus()
    cancel()
    expect(document.activeElement).toBe(tabB)
  })

  it('a mouse choice of Close, confirm, removal: focus is not moved', () => {
    const { remove } = renderHarness({ initialActive: 'c' })
    const tabB = screen.getByTestId('session-tab-b')
    fireEvent.contextMenu(tabB)
    fireEvent.click(screen.getByTestId('session-context-menu-item-close'), { detail: 1 })
    confirm()
    remove('b')
    expect(document.activeElement).toBe(document.body)
  })

  it('a mouse choice of Close with no confirmation: focus is not moved', () => {
    const sessions = makeSessions().map(s => ({ ...s, isActive: s.sessionId === 'c' }))
    const props = { onSwitch: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onNewSession: vi.fn() }
    const view = render(<SessionBar sessions={sessions} {...props} />)
    fireEvent.contextMenu(screen.getByTestId('session-tab-b'))
    fireEvent.click(screen.getByTestId('session-context-menu-item-close'), { detail: 1 })
    expect(props.onClose).toHaveBeenCalledWith('b')
    view.rerender(<SessionBar sessions={sessions.filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })
})

describe('SessionBar double-click rename (#9789)', () => {
  it('a double-click on the tab itself starts the rename', () => {
    setup()
    fireEvent.doubleClick(screen.getByTestId('session-tab-b'))
    expect(screen.getByDisplayValue('Beta')).toBeInTheDocument()
  })

  it('a double-click on the close button does not start a rename', () => {
    setup()
    fireEvent.doubleClick(within(screen.getByTestId('session-tab-b')).getByTestId('tab-close'))
    expect(screen.queryByDisplayValue('Beta')).toBeNull()
  })

  it('a double-click inside the rename input does not restart the rename', () => {
    setup()
    fireEvent.doubleClick(screen.getByTestId('session-tab-b'))
    const input = screen.getByDisplayValue('Beta')
    fireEvent.change(input, { target: { value: 'Beta2' } })
    fireEvent.doubleClick(input)
    expect(screen.getByDisplayValue('Beta2')).toBeInTheDocument()
  })
})
