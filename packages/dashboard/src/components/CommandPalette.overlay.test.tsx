/**
 * #9198: CommandPalette registers as a modal overlay, and Escape over an open
 * Modal closes only the palette (the Modal's topmost-overlay check must see the
 * palette, which is later in the DOM).
 */
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { CommandPalette, type Command } from './CommandPalette'
import { Modal } from './Modal'
import { useChatKeyboard } from '../hooks/useChatKeyboard'
import type { ChatMessage } from '@chroxy/store-core'
import { getModalOverlayCount } from '../hooks/useModalOverlay'

afterEach(cleanup)

const commands: Command[] = [{ id: 'a', name: 'Alpha', category: 'Cat', action: vi.fn() }]

describe('CommandPalette overlay registration (#9198)', () => {
  it('registers while open, carries the overlay attribute, and unregisters on close and unmount', () => {
    expect(getModalOverlayCount()).toBe(0)
    const { rerender, unmount } = render(<CommandPalette commands={commands} isOpen onClose={vi.fn()} />)
    expect(getModalOverlayCount()).toBe(1)
    expect(screen.getByTestId('command-palette').hasAttribute('data-modal-overlay')).toBe(true)
    rerender(<CommandPalette commands={commands} isOpen={false} onClose={vi.fn()} />)
    expect(getModalOverlayCount()).toBe(0)
    rerender(<CommandPalette commands={commands} isOpen onClose={vi.fn()} />)
    expect(getModalOverlayCount()).toBe(1)
    unmount()
    expect(getModalOverlayCount()).toBe(0)
  })
})

describe('Escape with a palette open over a Modal (#9198)', () => {
  it('closes only the palette; the Modal stays open', () => {
    const onModalClose = vi.fn()
    const onPaletteClose = vi.fn()
    render(
      <>
        <Modal open onClose={onModalClose} title="M"><p>body</p></Modal>
        <CommandPalette commands={commands} isOpen onClose={onPaletteClose} />
      </>,
    )
    expect(getModalOverlayCount()).toBe(2)
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(onPaletteClose).toHaveBeenCalledTimes(1)
    expect(onModalClose).not.toHaveBeenCalled()
  })

  it('once the palette is gone, Escape closes the Modal', () => {
    const onModalClose = vi.fn()
    const { rerender } = render(
      <>
        <Modal open onClose={onModalClose} title="M"><p>body</p></Modal>
        <CommandPalette commands={commands} isOpen onClose={vi.fn()} />
      </>,
    )
    rerender(
      <>
        <Modal open onClose={onModalClose} title="M"><p>body</p></Modal>
        <CommandPalette commands={commands} isOpen={false} onClose={vi.fn()} />
      </>,
    )
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onModalClose).toHaveBeenCalledTimes(1)
  })
})

describe('focus after the palette closes over a Modal (#9206)', () => {
  function Harness({ paletteOpen, onModalClose = vi.fn(), cmds = commands, onPaletteClose = vi.fn(), modalOpen = true }: {
    paletteOpen: boolean; onModalClose?: () => void; cmds?: Command[]; onPaletteClose?: () => void; modalOpen?: boolean
  }) {
    return (
      <>
        <Modal open={modalOpen} onClose={onModalClose} title="M">
          <input data-testid="first" />
          <input data-testid="second" />
        </Modal>
        <CommandPalette commands={cmds} isOpen={paletteOpen} onClose={onPaletteClose} />
      </>
    )
  }

  async function openOver(second = true) {
    const utils = render(<Harness paletteOpen={false} />)
    if (second) screen.getByTestId('second').focus()
    utils.rerender(<Harness paletteOpen />)
    // let the palette's own input take focus, as it does in the app
    await new Promise(r => requestAnimationFrame(() => r(null)))
    expect(document.activeElement).toBe(screen.getByRole('combobox'))
    return utils
  }

  it('Escape restores the field that held focus and Tab stays in the modal', async () => {
    const { rerender } = await openOver()
    rerender(<Harness paletteOpen={false} />)
    expect(document.activeElement).toBe(screen.getByTestId('second'))
    fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' })
    expect(screen.getByTestId('modal-overlay').contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(screen.getByTestId('first'))
  })

  it('selecting an action restores focus after it runs', async () => {
    const action = vi.fn()
    const cmds: Command[] = [{ id: 'a', name: 'Alpha', category: 'Cat', action }]
    const { rerender } = render(<Harness paletteOpen={false} cmds={cmds} />)
    screen.getByTestId('second').focus()
    rerender(<Harness paletteOpen cmds={cmds} onPaletteClose={() => rerender(<Harness paletteOpen={false} cmds={cmds} />)} />)
    fireEvent.click(screen.getByText('Alpha'))
    expect(action).toHaveBeenCalled()
    expect(document.activeElement).toBe(screen.getByTestId('second'))
  })

  it('clicking outside (backdrop) restores focus', async () => {
    const { rerender } = render(<Harness paletteOpen={false} />)
    screen.getByTestId('second').focus()
    const close = () => rerender(<Harness paletteOpen={false} />)
    rerender(<Harness paletteOpen onPaletteClose={close} />)
    fireEvent.click(screen.getByTestId('command-palette-backdrop'))
    expect(document.activeElement).toBe(screen.getByTestId('second'))
  })

  it('falls back to the topmost modal first focusable when the saved element is gone', async () => {
    function Swap({ show, paletteOpen }: { show: boolean; paletteOpen: boolean }) {
      return (
        <>
          <Modal open onClose={vi.fn()} title="M">
            <input data-testid="first" />
            {show && <input data-testid="gone" />}
          </Modal>
          <CommandPalette commands={commands} isOpen={paletteOpen} onClose={vi.fn()} />
        </>
      )
    }
    const { rerender } = render(<Swap show paletteOpen={false} />)
    screen.getByTestId('gone').focus()
    rerender(<Swap show paletteOpen />)
    rerender(<Swap show={false} paletteOpen={false} />)
    expect(document.activeElement).toBe(screen.getByTestId('first'))
  })

  it('does not steal focus from an element the action focused elsewhere', async () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    const { rerender } = render(<Harness paletteOpen={false} />)
    screen.getByTestId('second').focus()
    rerender(<Harness paletteOpen />)
    outside.focus()
    rerender(<Harness paletteOpen={false} />)
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('a modal that closes with the palette is not refocused', async () => {
    const { rerender } = render(<Harness paletteOpen={false} />)
    screen.getByTestId('second').focus()
    rerender(<Harness paletteOpen />)
    rerender(<Harness paletteOpen={false} modalOpen={false} />)
    expect(screen.queryByTestId('second')).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('with no modal underneath, focus returns to the control the palette was opened from (#9775)', async () => {
    const btn = document.createElement('button')
    document.body.appendChild(btn)
    btn.focus()
    const { rerender } = render(<CommandPalette commands={commands} isOpen onClose={vi.fn()} />)
    await new Promise(r => requestAnimationFrame(() => r(null)))
    rerender(<CommandPalette commands={commands} isOpen={false} onClose={vi.fn()} />)
    expect(document.activeElement).toBe(btn)
    btn.remove()
  })
})

describe('Escape in the palette must not also close the Modal beneath (#9206)', () => {
  // React flushes a discrete event's update before the event reaches `document`,
  // unmounting the palette first. flushSync in onClose reproduces that ordering,
  // which a plain fireEvent + batched act() hides.
  let openPalette: () => void = () => {}
  function App({ onModalClose }: { onModalClose: () => void }) {
    const [palette, setPalette] = useState(false)
    openPalette = () => setPalette(true)
    return (
      <>
        <Modal open onClose={onModalClose} title="M">
          <input data-testid="first" />
          <input data-testid="second" />
        </Modal>
        <CommandPalette commands={commands} isOpen={palette} onClose={() => flushSync(() => setPalette(false))} />
      </>
    )
  }

  it('keeps the Modal open and returns focus to its field', async () => {
    const onModalClose = vi.fn()
    render(<App onModalClose={onModalClose} />)
    const field = screen.getByTestId('second')
    field.focus()
    act(() => openPalette())
    await act(async () => { await new Promise(r => requestAnimationFrame(() => r(null))) })
    const input = screen.getByRole('combobox')
    expect(document.activeElement).toBe(input)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(onModalClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('modal-overlay')).toBeTruthy()
    expect(document.activeElement).toBe(field)
  })
})

describe('Escape closing the palette with a pending permission (#9639)', () => {
  const pending = [{
    id: 'm1', type: 'prompt', content: 'Bash permission', timestamp: 0,
    requestId: 'req-1', tool: 'Bash', expiresAt: Date.now() + 60_000,
  }] as ChatMessage[]
  function Harness({ send }: { send: () => void }) {
    const [open, setOpen] = useState(true)
    useChatKeyboard({
      storeMessages: pending, resolvedPermissions: {}, sendPermissionResponse: send,
      activeSessionProvider: 'claude-sdk', availableProviders: [], connected: true,
    })
    // flushSync mirrors a real browser, where a discrete event's update is
    // flushed (palette unmounted) before the event reaches `document`.
    return <CommandPalette commands={commands} isOpen={open} onClose={() => flushSync(() => setOpen(false))} />
  }

  // The palette's Escape normally originates in its input, which the hook
  // already skips; dispatch from a non-input target so only the consumed-Escape
  // guard stands between the palette's Escape and a deny.
  it('closes the palette and sends no deny when the Escape target is not an input', () => {
    const send = vi.fn()
    render(<Harness send={send} />)
    const input = screen.getByRole('combobox')
    Object.defineProperty(input, 'tagName', { value: 'DIV' })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})
