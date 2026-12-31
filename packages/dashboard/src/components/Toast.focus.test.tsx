/**
 * #9751: keyboard dismissal of a toast keeps focus; an open context menu is
 * drawn above the toast stack.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { useState } from 'react'
import { Toast, type ToastItem } from './Toast'
import { SessionContextMenu } from './SessionContextMenu'
import { useModalOverlay } from '../hooks/useModalOverlay'
import { declaredZIndex } from '../hooks/overlayRoster.testSupport'

afterEach(cleanup)

function Harness({ initial, withAction }: { initial: string[]; withAction?: ToastItem['action'] }) {
  const [items, setItems] = useState<ToastItem[]>(initial.map(id => ({ id, message: id, action: withAction })))
  return (
    <>
      <button data-testid="opener">opener</button>
      <div className="input-bar"><textarea data-testid="composer" /></div>
      <Toast items={items} onDismiss={id => setItems(cur => cur.filter(i => i.id !== id))} />
    </>
  )
}

// Keyboard activation: Enter/Space keydown on the focused button, then the
// click the browser synthesizes from it.
const activateViaKeyboard = (el: HTMLElement, key: 'Enter' | ' ' = 'Enter') => {
  el.focus()
  fireEvent.keyDown(el, { key })
  fireEvent.click(el)
}
const dismissViaKeyboard = (id: string) => activateViaKeyboard(screen.getByTestId(`toast-close-${id}`))
// Pointer activation: Chrome focuses the button on mousedown.
const dismissViaMouse = (id: string) => {
  const close = screen.getByTestId(`toast-close-${id}`)
  fireEvent.mouseDown(close)
  close.focus()
  fireEvent.click(close)
}

describe('toast keyboard dismissal focus (#9751)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('moves focus to the next notification close button', () => {
    render(<Harness initial={['a', 'b']} />)
    dismissViaKeyboard('a')
    expect(screen.queryByTestId('toast-a')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('toast-close-b'))
  })

  it('works for Space as well as Enter', () => {
    render(<Harness initial={['a', 'b']} />)
    activateViaKeyboard(screen.getByTestId('toast-close-a'), ' ')
    expect(document.activeElement).toBe(screen.getByTestId('toast-close-b'))
  })

  it('falls back to the previous close button when dismissing the last one', () => {
    render(<Harness initial={['a', 'b']} />)
    dismissViaKeyboard('b')
    expect(document.activeElement).toBe(screen.getByTestId('toast-close-a'))
  })

  it('returns focus to the pre-stack element when the last toast goes', () => {
    render(<Harness initial={['a']} />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    const close = screen.getByTestId('toast-close-a')
    close.focus()
    fireEvent.focus(close, { relatedTarget: opener })
    fireEvent.keyDown(close, { key: 'Enter' })
    fireEvent.click(close)
    expect(document.activeElement).toBe(opener)
  })

  it('falls back to the composer when there is no earlier focus', () => {
    render(<Harness initial={['a']} />)
    dismissViaKeyboard('a')
    expect(document.activeElement).toBe(screen.getByTestId('composer'))
  })

  it('does not reuse a stale opener when focus later enters from body', () => {
    render(<Harness initial={['a', 'b']} />)
    const opener = screen.getByTestId('opener')
    const a = screen.getByTestId('toast-close-a')
    a.focus()
    fireEvent.focus(a, { relatedTarget: opener })
    // Leave to body, then re-enter with no relatedTarget.
    a.blur()
    fireEvent.focus(a, { relatedTarget: null })
    dismissViaKeyboard('b')
    dismissViaKeyboard('a')
    expect(document.activeElement).toBe(screen.getByTestId('composer'))
  })

  it('falls back to the composer when the opener refuses focus', () => {
    render(<Harness initial={['a']} />)
    const opener = screen.getByTestId('opener') as HTMLButtonElement
    const close = screen.getByTestId('toast-close-a')
    close.focus()
    fireEvent.focus(close, { relatedTarget: opener })
    opener.disabled = true
    fireEvent.keyDown(close, { key: 'Enter' })
    fireEvent.click(close)
    expect(document.activeElement).toBe(screen.getByTestId('composer'))
  })

  it('does not steal focus when the dismissed toast did not hold it', () => {
    render(<Harness initial={['a', 'b']} />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    fireEvent.click(screen.getByTestId('toast-close-a'))
    expect(document.activeElement).toBe(opener)
  })

  it('a mouse dismissal moves no focus, so the sibling timer keeps running', () => {
    render(<Harness initial={['a', 'b']} />)
    dismissViaMouse('a')
    expect(document.activeElement).not.toBe(screen.getByTestId('toast-close-b'))
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.queryByTestId('toast-b')).toBeNull()
  })

  it('a keyboard dismissal pauses the sibling timer through its focus', () => {
    render(<Harness initial={['a', 'b']} />)
    dismissViaKeyboard('a')
    act(() => { vi.advanceTimersByTime(6000) })
    expect(screen.queryByTestId('toast-b')).not.toBeNull()
  })

  it('keeps focus the action handler moved itself', () => {
    const Wrapper = () => (
      <Harness
        initial={['a', 'b']}
        withAction={{ label: 'Go', onClick: () => screen.getByTestId('opener').focus() }}
      />
    )
    render(<Wrapper />)
    const go = screen.getAllByRole('button', { name: 'Go' })[0]!
    activateViaKeyboard(go)
    expect(screen.queryByTestId('toast-a')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('opener'))
  })

  it('an action button activated by keyboard hands focus on when it moved none', () => {
    render(<Harness initial={['a', 'b']} withAction={{ label: 'Go', onClick: () => {} }} />)
    activateViaKeyboard(screen.getAllByRole('button', { name: 'Go' })[0]!)
    expect(document.activeElement).toBe(screen.getByTestId('toast-close-b'))
  })
})

function ModalStub() {
  const { overlayProps } = useModalOverlay()
  return <div {...overlayProps} data-testid="modal-stub" />
}

describe('context menu vs toast stack and modals (#9751)', () => {
  it('stacks above the toast container', () => {
    render(<SessionContextMenu x={0} y={0} items={[{ id: 'x', label: 'X', onClick: vi.fn() }]} onDismiss={vi.fn()} />)
    const z = Number(screen.getByTestId('session-context-menu').style.zIndex)
    expect(z).toBeGreaterThan(declaredZIndex('.toast-container'))
  })

  it('dismisses itself when a modal opens, so it never covers one', () => {
    const onDismiss = vi.fn()
    const items = [{ id: 'x', label: 'X', onClick: vi.fn() }]
    const { rerender } = render(<SessionContextMenu x={0} y={0} items={items} onDismiss={onDismiss} />)
    expect(onDismiss).not.toHaveBeenCalled()
    rerender(<><SessionContextMenu x={0} y={0} items={items} onDismiss={onDismiss} /><ModalStub /></>)
    expect(onDismiss).toHaveBeenCalled()
  })

  it('stays open when it was opened from inside an already-open modal', () => {
    const onDismiss = vi.fn()
    const items = [{ id: 'x', label: 'X', onClick: vi.fn() }]
    const { rerender } = render(<ModalStub />)
    rerender(<><ModalStub /><SessionContextMenu x={0} y={0} items={items} onDismiss={onDismiss} /></>)
    expect(onDismiss).not.toHaveBeenCalled()
  })
})
