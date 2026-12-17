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
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { SessionBar, type SessionTabData } from './SessionBar'

afterEach(cleanup)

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

  it('ignores Delete pressed in a control inside the tab', () => {
    const { onClose } = setup()
    fireEvent.keyDown(within(screen.getByTestId('session-tab-b')).getByTestId('tab-close'), { key: 'Delete' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('moves focus to the tab that becomes active once the closed session is gone', () => {
    const onClose = vi.fn()
    const props = { onSwitch: vi.fn(), onClose, onRename: vi.fn(), onNewSession: vi.fn() }
    const { rerender } = render(<SessionBar sessions={makeSessions()} {...props} />)
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    // Closed: the tab unmounts (focus falls to the body) and Alpha stays active.
    tabB.blur()
    rerender(<SessionBar sessions={makeSessions().filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('session-tab-a'))
  })

  it('does not steal focus from a control the user moved to', () => {
    const onClose = vi.fn()
    const props = { onSwitch: vi.fn(), onClose, onRename: vi.fn(), onNewSession: vi.fn() }
    const { rerender } = render(<SessionBar sessions={makeSessions()} {...props} />)
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    screen.getByTestId('new-session-btn').focus()
    rerender(<SessionBar sessions={makeSessions().filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(screen.getByTestId('new-session-btn'))
  })

  it('a cancelled close (tab regains focus, session stays) leaves later closes alone', () => {
    const onClose = vi.fn()
    const props = { onSwitch: vi.fn(), onClose, onRename: vi.fn(), onNewSession: vi.fn() }
    const { rerender } = render(<SessionBar sessions={makeSessions()} {...props} />)
    const tabB = screen.getByTestId('session-tab-b')
    tabB.focus()
    fireEvent.keyDown(tabB, { key: 'Delete' })
    // dialog dismissed: focus returns to the tab, session still present
    screen.getByTestId('new-session-btn').focus()
    tabB.focus()
    expect(document.activeElement).toBe(tabB)
    // later the session disappears by some other route while focus is on body
    tabB.blur()
    rerender(<SessionBar sessions={makeSessions().filter(s => s.sessionId !== 'b')} {...props} />)
    expect(document.activeElement).toBe(document.body)
  })
})
