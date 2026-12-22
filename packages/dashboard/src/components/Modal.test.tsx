/**
 * Modal and CreateSessionModal tests (#1164)
 * Toast tests are in Toast.test.tsx
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ defaultProvider: 'claude-sdk', availableProviders: [], requestDirectoryListing: () => {}, setDirectoryListingCallback: () => {}, defaultCwd: null }),
}))

import { Modal } from './Modal'
import { CreateSessionModal } from './CreateSessionModal'

afterEach(cleanup)

describe('Modal', () => {
  it('renders children when open', () => {
    render(
      <Modal open onClose={vi.fn()} title="Test Modal">
        <p>Modal content</p>
      </Modal>
    )
    expect(screen.getByText('Test Modal')).toBeInTheDocument()
    expect(screen.getByText('Modal content')).toBeInTheDocument()
  })

  it('does not render when closed', () => {
    render(
      <Modal open={false} onClose={vi.fn()} title="Hidden">
        <p>Hidden content</p>
      </Modal>
    )
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument()
  })

  it('has role=dialog and aria-modal on content (#1186)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Accessible Modal">
        <p>Content</p>
      </Modal>
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('aria-modal', 'true')
  })

  it('has aria-labelledby pointing at modal title (#1186)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Labeled Modal">
        <p>Content</p>
      </Modal>
    )
    const dialog = screen.getByRole('dialog')
    const labelId = dialog.getAttribute('aria-labelledby')
    expect(labelId).toBeTruthy()
    const title = document.getElementById(labelId!)
    expect(title).toHaveTextContent('Labeled Modal')
  })

  it('calls onClose when backdrop clicked', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Closable">
        <p>Content</p>
      </Modal>
    )
    fireEvent.click(screen.getByTestId('modal-overlay'))
    expect(onClose).toHaveBeenCalled()
  })

  it('does not close on backdrop click when closeOnBackdrop is false (#5779)', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Sticky" closeOnBackdrop={false}>
        <p>Content</p>
      </Modal>
    )
    fireEvent.click(screen.getByTestId('modal-overlay'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('still closes on Escape when closeOnBackdrop is false (#5779)', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Sticky" closeOnBackdrop={false}>
        <p>Content</p>
      </Modal>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('does not close when modal content clicked', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Closable">
        <p>Content</p>
      </Modal>
    )
    fireEvent.click(screen.getByText('Content'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('ignores an Escape already in flight when it opened, then handles a fresh one (#8703)', () => {
    const onClose = vi.fn()
    // Created BEFORE the modal mounts: its timeStamp precedes the listener's attach.
    const inFlight = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    // Guarantee the clock has advanced so the comparison is not a same-tick tie.
    const t0 = performance.now(); while (performance.now() - t0 < 5) { /* spin */ }
    render(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
    document.dispatchEvent(inFlight)
    expect(onClose).not.toHaveBeenCalled()
    const t1 = performance.now(); while (performance.now() - t1 < 5) { /* spin */ }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // #9374: jsdom stamps events from Date.now(); that clock drifts against
  // performance.timeOrigin + performance.now() over a long-lived worker. A fresh
  // Escape fired right after open must close the modal whichever way it drifts,
  // and an event stamped before the open must still be ignored.
  describe.each([
    ['3ms behind', -3],
    ['10ms behind', -10],
    ['3ms ahead', 3],
  ])('with Date.now() %s the real clock (#9374)', (_label, skew) => {
    afterEach(() => { vi.restoreAllMocks() })

    it('closes on a fresh Escape fired immediately after open', () => {
      const realNow = Date.now.bind(Date)
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew)
      const onClose = vi.fn()
      render(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('still ignores an Escape stamped before the open', () => {
      const realNow = Date.now.bind(Date)
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew)
      const onClose = vi.fn()
      const inFlight = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      const t0 = performance.now(); while (performance.now() - t0 < 5) { /* spin */ }
      render(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
      document.dispatchEvent(inFlight)
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  it('a repeat Escape does not close, a fresh press does (#9243)', () => {
    const onClose = vi.fn()
    render(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
    const t0 = performance.now(); while (performance.now() - t0 < 5) { /* spin */ }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true }))
    expect(onClose).not.toHaveBeenCalled()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('a new onClose identity does not re-stamp the open time (#8703)', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = render(<Modal open onClose={first} title="T"><div>c</div></Modal>)
    const t0 = performance.now(); while (performance.now() - t0 < 5) { /* spin */ }
    // Created after the open, before the re-render.
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    const t1 = performance.now(); while (performance.now() - t1 < 5) { /* spin */ }
    rerender(<Modal open onClose={second} title="T"><div>c</div></Modal>)
    document.dispatchEvent(ev)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('closing then re-opening re-stamps: an Escape created before the re-open is ignored (#8703)', () => {
    const onClose = vi.fn()
    const { rerender } = render(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
    rerender(<Modal open={false} onClose={onClose} title="T"><div>c</div></Modal>)
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    const t0 = performance.now(); while (performance.now() - t0 < 5) { /* spin */ }
    rerender(<Modal open onClose={onClose} title="T"><div>c</div></Modal>)
    document.dispatchEvent(ev)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes on Escape key', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Escapable">
        <p>Content</p>
      </Modal>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('only closes the topmost modal on Escape when nested (#1179)', () => {
    const onCloseOuter = vi.fn()
    const onCloseInner = vi.fn()
    render(
      <Modal open onClose={onCloseOuter} title="Outer">
        <Modal open onClose={onCloseInner} title="Inner">
          <p>Nested content</p>
        </Modal>
      </Modal>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCloseInner).toHaveBeenCalledTimes(1)
    expect(onCloseOuter).not.toHaveBeenCalled()
  })

  it('overlay element has data-modal-overlay attribute (#1242)', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Data Attr">
        <p>Content</p>
      </Modal>
    )
    const overlay = screen.getByTestId('modal-overlay')
    expect(overlay).toHaveAttribute('data-modal-overlay')
  })

  it('focuses first focusable element when opened (#2659)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Focus Trap">
        <button>First</button>
        <button>Second</button>
      </Modal>
    )
    expect(document.activeElement).toBe(screen.getByText('First'))
  })

  it('Tab from last focusable wraps to first (#2659)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Focus Trap">
        <button>First</button>
        <button>Last</button>
      </Modal>
    )
    const last = screen.getByText('Last')
    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByText('First'))
  })

  it('Shift+Tab from first focusable wraps to last (#2659)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Focus Trap">
        <button>First</button>
        <button>Last</button>
      </Modal>
    )
    const first = screen.getByText('First')
    first.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText('Last'))
  })

  it('a <details> summary that is the last focusable element is part of the trap (#9516)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Focus Trap">
        <button>First</button>
        <details>
          <summary>Last</summary>
          <p>body</p>
        </details>
      </Modal>
    )
    const first = screen.getByText('First')
    const last = screen.getByText('Last')
    last.focus()
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    first.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('restores focus to previously-focused element on close (#2659)', () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'Trigger'
    document.body.appendChild(trigger)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    const { rerender } = render(
      <Modal open onClose={vi.fn()} title="Restore">
        <button>Inside</button>
      </Modal>
    )
    expect(document.activeElement).toBe(screen.getByText('Inside'))
    rerender(
      <Modal open={false} onClose={vi.fn()} title="Restore">
        <button>Inside</button>
      </Modal>
    )
    expect(document.activeElement).toBe(trigger)
    document.body.removeChild(trigger)
  })

  it('single modal Escape behavior unchanged after nested fix (#1179)', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="Solo">
        <p>Content</p>
      </Modal>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('Modal focus trap moves focus itself (#9766)', () => {
  const tab = (shiftKey = false) => fireEvent.keyDown(document, { key: 'Tab', shiftKey })

  it('Tab and Shift+Tab from a middle control move to the neighbour and wrap at the ends', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button>Two</button>
        <button>Three</button>
      </Modal>
    )
    const [one, two, three] = ['One', 'Two', 'Three'].map(t => screen.getByText(t))
    two!.focus()
    tab()
    expect(document.activeElement).toBe(three)
    tab()
    expect(document.activeElement).toBe(one)
    tab(true)
    expect(document.activeElement).toBe(three)
    tab(true)
    expect(document.activeElement).toBe(two)
  })

  it('prevents the browser default for every Tab it handles', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button>Two</button>
      </Modal>
    )
    screen.getByText('One').focus()
    // fireEvent returns false when the event was default-prevented.
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false)
  })

  it('skips disabled, hidden and tabindex=-1 controls and includes a tabindex=0 region', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button disabled>Off</button>
        <button hidden>Gone</button>
        <div style={{ display: 'none' }}><button>Hidden parent</button></div>
        <button tabIndex={-1}>Skipped</button>
        <div tabIndex={0} aria-label="Scroll region">region</div>
        <button>Last</button>
      </Modal>
    )
    screen.getByText('One').focus()
    tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Scroll region'))
    tab()
    expect(document.activeElement).toBe(screen.getByText('Last'))
    tab()
    expect(document.activeElement).toBe(screen.getByText('One'))
  })

  it('treats a radio group as one Tab stop: the checked radio, or the first when none is', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <input type="radio" name="g" aria-label="A" defaultChecked />
        <input type="radio" name="g" aria-label="B" />
        <input type="radio" name="h" aria-label="X" />
        <input type="radio" name="h" aria-label="Y" />
        <button>Last</button>
      </Modal>
    )
    screen.getByText('One').focus()
    tab()
    expect(document.activeElement).toBe(screen.getByLabelText('A'))
    tab()
    expect(document.activeElement).toBe(screen.getByLabelText('X'))
    tab()
    expect(document.activeElement).toBe(screen.getByText('Last'))
  })

  it('moves on from a control the list leaves out (tabindex=-1) by DOM order', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button tabIndex={-1}>Skipped</button>
        <button>Three</button>
      </Modal>
    )
    screen.getByText('Skipped').focus()
    tab()
    expect(document.activeElement).toBe(screen.getByText('Three'))
    screen.getByText('Skipped').focus()
    tab(true)
    expect(document.activeElement).toBe(screen.getByText('One'))
  })

  it('leaves a Tab another handler already prevented alone', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <input aria-label="Own Tab" onKeyDown={e => { if (e.key === 'Tab') e.preventDefault() }} />
        <button>Three</button>
      </Modal>
    )
    const own = screen.getByLabelText('Own Tab')
    own.focus()
    fireEvent.keyDown(own, { key: 'Tab' })
    expect(document.activeElement).toBe(own)
  })

  it('leaves a Tab that belongs to text composition alone (keyCode 229 and isComposing)', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button>Two</button>
      </Modal>
    )
    const one = screen.getByText('One')
    one.focus()
    expect(fireEvent.keyDown(document, { key: 'Tab', keyCode: 229 })).toBe(true)
    expect(document.activeElement).toBe(one)
    expect(fireEvent.keyDown(document, { key: 'Tab', isComposing: true })).toBe(true)
    expect(document.activeElement).toBe(one)
  })

  it('leaves Shift+Ctrl+Tab and Shift+Meta+Tab alone', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <button>One</button>
        <button>Two</button>
      </Modal>
    )
    const one = screen.getByText('One')
    one.focus()
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true, ctrlKey: true })).toBe(true)
    expect(document.activeElement).toBe(one)
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true, metaKey: true })).toBe(true)
    expect(document.activeElement).toBe(one)
  })

  it('treats same-named radios in two different forms as two groups', () => {
    render(
      <Modal open onClose={vi.fn()} title="Trap">
        <form><input type="radio" name="g" aria-label="F1 A" defaultChecked /><input type="radio" name="g" aria-label="F1 B" /></form>
        <form><input type="radio" name="g" aria-label="F2 A" defaultChecked /><input type="radio" name="g" aria-label="F2 B" /></form>
      </Modal>
    )
    screen.getByLabelText('F1 A').focus()
    tab()
    expect(document.activeElement).toBe(screen.getByLabelText('F2 A'))
    tab()
    expect(document.activeElement).toBe(screen.getByLabelText('F1 A'))
  })

  it('a dialog opened by a click inside another returns focus to that button, and Tab then cycles in the outer dialog', () => {
    function Outer() {
      const [inner, setInner] = useState(false)
      return (
        <Modal open onClose={vi.fn()} title="Outer">
          <button>First</button>
          <button onClick={() => setInner(true)}>Open inner</button>
          <button>Last</button>
          <Modal open={inner} onClose={() => setInner(false)} title="Inner"><button>Inside</button></Modal>
        </Modal>
      )
    }
    render(<Outer />)
    const openInner = screen.getByText('Open inner')
    // WebKit: the press does not focus the button, the body is active.
    openInner.focus()
    openInner.blur()
    fireEvent.mouseDown(openInner)
    fireEvent.click(openInner)
    expect(document.activeElement).toBe(screen.getByText('Inside'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('Inside')).toBeNull()
    expect(document.activeElement).toBe(openInner)
    tab()
    expect(document.activeElement).toBe(screen.getByText('Last'))
    tab()
    expect(document.activeElement).toBe(screen.getByText('First'))
  })

  it('keeps focus on the dialog container when it has no focusable control', () => {
    render(
      <Modal open onClose={vi.fn()} title="Empty">
        <p>Nothing to press</p>
      </Modal>
    )
    const dialog = screen.getByRole('dialog')
    expect(document.activeElement).toBe(dialog)
    tab()
    expect(document.activeElement).toBe(dialog)
    tab(true)
    expect(document.activeElement).toBe(dialog)
  })

  it('only the topmost of two stacked dialogs acts', () => {
    const outerFocus = vi.fn()
    render(
      <>
        <Modal open onClose={vi.fn()} title="Outer">
          <button onFocus={outerFocus}>Outer one</button>
          <button onFocus={outerFocus}>Outer two</button>
        </Modal>
        <Modal open onClose={vi.fn()} title="Inner">
          <button>Inner one</button>
          <button>Inner two</button>
          <button>Inner three</button>
        </Modal>
      </>
    )
    outerFocus.mockClear()
    screen.getByText('Inner one').focus()
    tab()
    expect(document.activeElement).toBe(screen.getByText('Inner two'))
    tab(true)
    tab(true)
    expect(document.activeElement).toBe(screen.getByText('Inner three'))
    expect(outerFocus).not.toHaveBeenCalled()
  })
})

describe('Modal returns focus to the control a mouse press opened it from (#9766)', () => {
  const made: HTMLElement[] = []
  afterEach(() => {
    for (const el of made.splice(0)) el.remove()
  })
  const opener = (label: string) => {
    const b = document.createElement('button')
    b.textContent = label
    document.body.appendChild(b)
    made.push(b)
    return b
  }

  it('returns to the pressed control when the active element is the page body', () => {
    const b = opener('Open')
    // A mouse press in WebKit does not focus the button: the body stays active.
    fireEvent.mouseDown(b)
    expect(document.activeElement).toBe(document.body)
    const { rerender } = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).toBe(screen.getByText('Inside'))
    rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).toBe(b)
  })

  it('does not return to a pressed control that has left the document', () => {
    const b = opener('Open')
    fireEvent.mouseDown(b)
    b.remove()
    const { rerender } = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).not.toBe(b)
    expect(document.activeElement).toBe(document.body)
  })

  it('does not return to a pressed control that is now disabled', () => {
    const b = opener('Open')
    fireEvent.mouseDown(b)
    b.disabled = true
    const { rerender } = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).toBe(document.body)
  })

  describe('the press must be recent (1000 ms)', () => {
    afterEach(() => { vi.useRealTimers() })
    const openAndClose = () => {
      const r = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
      r.rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    }

    it('uses a press 999 ms before the dialog opened', () => {
      vi.useFakeTimers()
      const b = opener('Open')
      fireEvent.mouseDown(b)
      vi.advanceTimersByTime(999)
      openAndClose()
      expect(document.activeElement).toBe(b)
    })

    it('ignores a press 1001 ms before the dialog opened', () => {
      vi.useFakeTimers()
      const b = opener('Open')
      fireEvent.mouseDown(b)
      vi.advanceTimersByTime(1001)
      openAndClose()
      expect(document.activeElement).toBe(document.body)
    })

    it('ignores a press when the clock has stepped back since', () => {
      vi.useFakeTimers()
      const b = opener('Open')
      fireEvent.mouseDown(b)
      vi.setSystemTime(Date.now() - 10 * 60 * 1000)
      openAndClose()
      expect(document.activeElement).toBe(document.body)
    })

    it('uses a long press released just before the dialog opened', () => {
      vi.useFakeTimers()
      const b = opener('Open')
      fireEvent.mouseDown(b)
      vi.advanceTimersByTime(5000)
      fireEvent.click(b)
      vi.advanceTimersByTime(500)
      openAndClose()
      expect(document.activeElement).toBe(b)
    })
  })

  it('prefers the focused element to an earlier press, and a key press forgets it', () => {
    const pressed = opener('Pressed')
    const focused = opener('Focused')
    fireEvent.mouseDown(pressed)
    focused.focus()
    const first = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    first.rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).toBe(focused)
    first.unmount()

    fireEvent.mouseDown(pressed)
    fireEvent.keyDown(document, { key: 'a' })
    ;(document.activeElement as HTMLElement).blur()
    const second = render(<Modal open onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    second.rerender(<Modal open={false} onClose={vi.fn()} title="T"><button>Inside</button></Modal>)
    expect(document.activeElement).not.toBe(pressed)
  })
})

describe('CreateSessionModal', () => {
  it('renders form fields', () => {
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    expect(screen.getByPlaceholderText('Session name')).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/working directory/i)).toBeInTheDocument()
  })

  it('has explicit aria-label on each input (#1185)', () => {
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    expect(screen.getByLabelText('Session name')).toBeInTheDocument()
    expect(screen.getByLabelText('Working directory')).toBeInTheDocument()
  })

  it('calls onCreate with name and cwd on submit', () => {
    const onCreate = vi.fn()
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} />
    )
    fireEvent.change(screen.getByPlaceholderText('Session name'), { target: { value: 'My Session' } })
    fireEvent.change(screen.getByPlaceholderText(/working directory/i), { target: { value: '/home/user' } })
    fireEvent.click(screen.getByText('Create'))
    expect(onCreate).toHaveBeenCalledWith({ name: 'My Session', nameExplicit: true, cwd: '/home/user', provider: 'claude-sdk' })
  })

  it('does not submit with empty name', () => {
    const onCreate = vi.fn()
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} />
    )
    fireEvent.click(screen.getByText('Create'))
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('shows validation error when submitting empty name (#1184)', () => {
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    fireEvent.click(screen.getByText('Create'))
    expect(screen.getByText('Session name is required')).toBeInTheDocument()
  })

  it('sets aria-invalid on name input when validation fails (#1184)', () => {
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    fireEvent.click(screen.getByText('Create'))
    const nameInput = screen.getByPlaceholderText('Session name')
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(nameInput).toHaveAttribute('aria-describedby', 'session-name-error')
  })

  it('clears validation error when user types (#1184)', () => {
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    fireEvent.click(screen.getByText('Create'))
    expect(screen.getByText('Session name is required')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('Session name'), { target: { value: 'a' } })
    expect(screen.queryByText('Session name is required')).not.toBeInTheDocument()
  })

  it('clears validation error when modal reopens (#1184)', () => {
    const { rerender } = render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    fireEvent.click(screen.getByText('Create'))
    expect(screen.getByText('Session name is required')).toBeInTheDocument()
    rerender(<CreateSessionModal open={false} onClose={vi.fn()} onCreate={vi.fn()} />)
    rerender(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />)
    expect(screen.queryByText('Session name is required')).not.toBeInTheDocument()
  })

  it('submits on Enter key', () => {
    const onCreate = vi.fn()
    render(
      <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} />
    )
    const nameInput = screen.getByPlaceholderText('Session name')
    fireEvent.change(nameInput, { target: { value: 'Quick' } })
    fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(onCreate).toHaveBeenCalledWith({ name: 'Quick', nameExplicit: true, cwd: '', provider: 'claude-sdk' })
  })

  it('calls onClose when Cancel clicked', () => {
    const onClose = vi.fn()
    render(
      <CreateSessionModal open onClose={onClose} onCreate={vi.fn()} />
    )
    fireEvent.click(screen.getByText('Cancel'))
    expect(onClose).toHaveBeenCalled()
  })

  it('does not close (or discard input) on backdrop click (#5779)', () => {
    const onClose = vi.fn()
    render(
      <CreateSessionModal open onClose={onClose} onCreate={vi.fn()} />
    )
    fireEvent.change(screen.getByPlaceholderText('Session name'), { target: { value: 'In progress' } })
    fireEvent.click(screen.getByTestId('modal-overlay'))
    expect(onClose).not.toHaveBeenCalled()
    // The typed value survives the stray outside click.
    const nameInput = screen.getByPlaceholderText('Session name') as HTMLInputElement
    expect(nameInput.value).toBe('In progress')
  })

  it('clears fields when opened', () => {
    const { rerender } = render(
      <CreateSessionModal open={false} onClose={vi.fn()} onCreate={vi.fn()} />
    )
    rerender(
      <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} />
    )
    const nameInput = screen.getByPlaceholderText('Session name') as HTMLInputElement
    expect(nameInput.value).toBe('')
  })
})
