/**
 * #9751: keyboard dismissal of a toast keeps focus; an open context menu is
 * drawn above the toast stack.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { useState } from 'react'
import { Toast, type ToastItem } from './Toast'
import { SessionContextMenu } from './SessionContextMenu'
import { declaredZIndex } from '../hooks/overlayRoster.testSupport'

afterEach(cleanup)

function Harness({ initial }: { initial: string[] }) {
  const [items, setItems] = useState<ToastItem[]>(initial.map(id => ({ id, message: id })))
  return (
    <>
      <button data-testid="opener">opener</button>
      <div className="input-bar"><textarea data-testid="composer" /></div>
      <Toast items={items} onDismiss={id => setItems(cur => cur.filter(i => i.id !== id))} />
    </>
  )
}

const dismissViaKeyboard = (id: string) => {
  const close = screen.getByTestId(`toast-close-${id}`)
  close.focus()
  fireEvent.click(close)
}

describe('toast keyboard dismissal focus (#9751)', () => {
  it('moves focus to the next notification close button', () => {
    render(<Harness initial={['a', 'b']} />)
    dismissViaKeyboard('a')
    expect(screen.queryByTestId('toast-a')).toBeNull()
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
    screen.getByTestId('toast-close-a').focus()
    fireEvent.focus(screen.getByTestId('toast-close-a'), { relatedTarget: opener })
    fireEvent.click(screen.getByTestId('toast-close-a'))
    expect(document.activeElement).toBe(opener)
  })

  it('falls back to the composer when there is no earlier focus', () => {
    render(<Harness initial={['a']} />)
    dismissViaKeyboard('a')
    expect(document.activeElement).toBe(screen.getByTestId('composer'))
  })

  it('does not steal focus when the dismissed toast did not hold it', () => {
    render(<Harness initial={['a', 'b']} />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    fireEvent.click(screen.getByTestId('toast-close-a'))
    expect(document.activeElement).toBe(opener)
  })
})

describe('context menu vs toast stack (#9751)', () => {
  it('the open context menu stacks above the toast container', () => {
    render(<SessionContextMenu x={0} y={0} items={[{ id: 'x', label: 'X', onClick: vi.fn() }]} onDismiss={vi.fn()} />)
    const z = Number(screen.getByTestId('session-context-menu').style.zIndex)
    expect(z).toBeGreaterThan(declaredZIndex('.toast-container'))
  })
})
