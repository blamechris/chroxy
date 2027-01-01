import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useModalOverlay } from '../hooks/useModalOverlay'
import { useConnectionStore } from '../store/connection'
import { Toast } from './Toast'

function Stack({ modal = false }: { modal?: boolean }) {
  const items = useConnectionStore(s => s.serverErrors)
  const dismiss = useConnectionStore(s => s.dismissServerError)
  const { overlayProps } = useModalOverlay()
  return (
    <>
      <button data-testid="opener">Opener</button>
      <div className="input-bar"><textarea data-testid="composer" /></div>
      <Toast items={items} onDismiss={dismiss} />
      {modal && <div {...overlayProps}><button data-testid="modal">Modal</button></div>}
    </>
  )
}

const store = useConnectionStore.getState
const close = (id: string) => screen.getByTestId(`toast-close-${id}`)
const remove = (id: string) => act(() => store().dismissServerError(id))

function seed(count: number) {
  for (let i = 0; i < count; i++) store().addServerError(`Notice ${i}`)
  return store().serverErrors.map(item => item.id)
}

describe('focus when notifications leave the store (#10332)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    cleanup()
    useConnectionStore.setState({ serverErrors: [] })
    vi.useRealTimers()
  })

  it('hands the evicted oldest toast to the next close button and pauses its timer', () => {
    const ids = seed(10)
    render(<Stack />)
    const first = close(ids[0]!)
    const next = close(ids[1]!)
    first.focus()
    act(() => store().addServerError('Eleventh'))
    expect(store().serverErrors).toHaveLength(10)
    expect(first).not.toBeInTheDocument()
    expect(next).toHaveFocus()
    act(() => { vi.advanceTimersByTime(6000) })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(next).toHaveFocus()
  })

  it('keeps the opener through store removals, including a focused action and a previous sibling', () => {
    store().addServerError('First')
    store().addServerError('Second', { label: 'Retry', onClick: vi.fn() })
    store().addServerError('Third')
    const ids = store().serverErrors.map(item => item.id)
    render(<Stack />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    screen.getByRole('button', { name: 'Retry' }).focus()
    remove(ids[1]!)
    expect(close(ids[2]!)).toHaveFocus()
    remove(ids[2]!)
    expect(close(ids[0]!)).toHaveFocus()
    remove(ids[0]!)
    expect(opener).toHaveFocus()
  })

  it('uses the composer when the store clears the stack and the opener cannot take focus', () => {
    const ids = seed(2)
    render(<Stack />)
    const opener = screen.getByTestId('opener') as HTMLButtonElement
    opener.focus()
    close(ids[1]!).focus()
    opener.disabled = true
    act(() => useConnectionStore.setState({ serverErrors: [] }))
    expect(screen.getByTestId('composer')).toHaveFocus()
  })

  it('leaves a surviving toast and an intentional move out of the stack alone', () => {
    const ids = seed(3)
    render(<Stack />)
    close(ids[1]!).focus()
    remove(ids[0]!)
    expect(close(ids[1]!)).toHaveFocus()
    const opener = screen.getByTestId('opener')
    act(() => {
      store().dismissServerError(ids[1]!)
      opener.focus()
    })
    expect(opener).toHaveFocus()
    close(ids[2]!).focus()
    close(ids[2]!).blur()
    remove(ids[2]!)
    expect(document.activeElement).toBe(document.body)
  })

  it('does not transfer pointer focus or pause another notification', () => {
    const ids = seed(2)
    render(<Stack />)
    const first = close(ids[0]!)
    fireEvent.mouseDown(first)
    first.focus()
    remove(ids[0]!)
    expect(close(ids[1]!)).not.toHaveFocus()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(store().serverErrors).toEqual([])
  })

  it('leaves focus alone when a pointer click does not focus the clicked button', () => {
    store().addServerError('First', { label: 'Retry', onClick: vi.fn() })
    store().addServerError('Second')
    const ids = store().serverErrors.map(item => item.id)
    render(<Stack />)
    screen.getByRole('button', { name: 'Retry' }).focus()
    // A click can leave focus on the action until its row disappears.
    const button = close(ids[0]!)
    fireEvent.mouseDown(button)
    fireEvent.click(button)
    expect(button).not.toBeInTheDocument()
    expect(close(ids[1]!)).not.toHaveFocus()
  })

  it('never focuses behind a modal, including while its own control is still taking focus', () => {
    const ids = seed(2)
    const { rerender } = render(<Stack />)
    close(ids[0]!).focus()
    rerender(<Stack modal />)
    remove(ids[0]!)
    expect(close(ids[1]!)).not.toHaveFocus()
    const modal = screen.getByTestId('modal')
    modal.focus()
    remove(ids[1]!)
    expect(modal).toHaveFocus()
  })
})
