import { useRef } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { usePopoverDismissOutside } from './usePopoverDismissOutside'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function Popover({ active, onDismiss }: { active: boolean; onDismiss: () => void }) {
  const popoverRef = useRef<HTMLDivElement>(null)
  usePopoverDismissOutside(active, popoverRef, () => onDismiss())
  return <div ref={popoverRef} data-testid="popover">content</div>
}

describe('usePopoverDismissOutside (#9834)', () => {
  it('keeps one listener pair per open while calling the latest inline callback', () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const original = vi.fn()
    const latest = vi.fn()
    const { rerender, unmount } = render(<Popover active onDismiss={original} />)
    const events = ['mousedown', 'focusin']
    const added = () => add.mock.calls.filter(([type]) => events.includes(type))
    const removed = () => remove.mock.calls.filter(([type]) => events.includes(type))
    expect(added().map(([type]) => type).sort()).toEqual([...events].sort())

    rerender(<Popover active onDismiss={latest} />)
    fireEvent.mouseDown(screen.getByTestId('popover'))
    expect(original).not.toHaveBeenCalled()
    expect(latest).not.toHaveBeenCalled()
    fireEvent.mouseDown(document.body)
    fireEvent.focusIn(document.body)
    expect(original).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledTimes(2)
    expect(added()).toHaveLength(2)
    expect(removed()).toHaveLength(0)

    rerender(<Popover active={false} onDismiss={latest} />)
    expect(removed()).toHaveLength(2)
    fireEvent.mouseDown(document.body)
    fireEvent.focusIn(document.body)
    expect(latest).toHaveBeenCalledTimes(2)

    rerender(<Popover active onDismiss={latest} />)
    expect(added()).toHaveLength(4)
    fireEvent.mouseDown(document.body)
    expect(latest).toHaveBeenCalledTimes(3)
    unmount()
    expect(removed()).toHaveLength(4)
    fireEvent.mouseDown(document.body)
    fireEvent.focusIn(document.body)
    expect(latest).toHaveBeenCalledTimes(3)
  })
})
