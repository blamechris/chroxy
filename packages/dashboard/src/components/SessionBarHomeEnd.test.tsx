import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { SessionBar, type ControlRoomTabState, type SessionTabData } from './SessionBar'

afterEach(cleanup)

const sessions: SessionTabData[] = [
  { sessionId: 'first', name: 'First', isBusy: false, isActive: false },
  { sessionId: 'middle', name: 'Middle', isBusy: false, isActive: true },
  { sessionId: 'last', name: 'Last', isBusy: false, isActive: false },
]

function renderBar(controlRoom?: ControlRoomTabState) {
  const callbacks = { onSwitch: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onNewSession: vi.fn(), onReorder: vi.fn() }
  render(<SessionBar sessions={sessions} {...callbacks} controlRoom={controlRoom} />)
  return callbacks
}

describe('SessionBar Home/End navigation (#9790)', () => {
  it.each([
    ['Home', 'first'],
    ['End', 'last'],
  ])('%s focuses the %s tab without activating it, just like arrows', (key, destination) => {
    const { onSwitch } = renderBar()
    const middle = screen.getByTestId('session-tab-middle')
    middle.focus()
    const event = createEvent.keyDown(middle, { key })
    fireEvent(middle, event)
    expect(screen.getByTestId(`session-tab-${destination}`)).toHaveFocus()
    expect(event.defaultPrevented).toBe(true)
    expect(onSwitch).not.toHaveBeenCalled()
    expect(middle).toHaveAttribute('aria-selected', 'true')
  })

  it.each(['Home', 'End'])('%s uses the whole tab bar when Control Room is open', key => {
    const controlRoom = { open: true, active: false, onActivate: vi.fn(), onClose: vi.fn() }
    const { onSwitch } = renderBar(controlRoom)
    const middle = screen.getByTestId('session-tab-middle')
    middle.focus()
    fireEvent.keyDown(middle, { key })
    expect(screen.getByTestId(key === 'Home' ? 'control-room-tab' : 'session-tab-last')).toHaveFocus()
    expect(onSwitch).not.toHaveBeenCalled()
    expect(controlRoom.onActivate).not.toHaveBeenCalled()
  })

  it.each(['Home', 'End'])('%s stays native in the rename input', key => {
    const { onSwitch, onRename, onReorder } = renderBar()
    fireEvent.doubleClick(screen.getByTestId('session-tab-middle'))
    const input = screen.getByDisplayValue('Middle')
    expect(input).toHaveFocus()
    const event = createEvent.keyDown(input, { key })
    fireEvent(input, event)
    expect(input).toHaveFocus()
    expect(event.defaultPrevented).toBe(false)
    expect(onSwitch).not.toHaveBeenCalled()
    expect(onRename).not.toHaveBeenCalled()
    expect(onReorder).not.toHaveBeenCalled()
  })

  it.each(['Home', 'End'])('%s does nothing while the tab is lifted', key => {
    const { onSwitch, onReorder } = renderBar()
    const middle = screen.getByTestId('session-tab-middle')
    middle.focus()
    fireEvent.keyDown(middle, { key: ' ' })
    expect(middle).toHaveClass('lifted')
    fireEvent.keyDown(middle, { key })
    expect(middle).toHaveFocus()
    expect(middle).toHaveClass('lifted')
    expect(onSwitch).not.toHaveBeenCalled()
    expect(onReorder).not.toHaveBeenCalled()
  })
})
