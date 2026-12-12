/**
 * #9708 — the composer's Stop button while the dashboard is not connected: disabled,
 * described by a visible sentence worded for Stop, and Escape does not interrupt either.
 * The wiring from the connection phase is covered with the real App in
 * App.stop-not-connected.test.tsx.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { InputBar } from './InputBar'

afterEach(cleanup)

const LINE = 'Reconnecting — your draft is kept.'
const STOP = 'Stop cannot reach the server: reconnecting. The turn may still be running.'

function bar(props: Partial<React.ComponentProps<typeof InputBar>> = {}) {
  return <InputBar onSend={vi.fn()} onInterrupt={vi.fn()} isBusy onValueChange={vi.fn()} {...props} />
}
const described = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? `<missing ${id}>`)

describe('Stop while disabled (#9708)', () => {
  it('is disabled and points at its own visible sentence and at the connection line', () => {
    render(bar({ disabled: true, sendStatus: LINE, interruptStatus: STOP }))
    const stop = screen.getByTestId('interrupt-button') as HTMLButtonElement
    expect(stop.disabled).toBe(true)
    expect(described(stop)).toEqual([STOP, LINE])
    expect(screen.getByTestId('input-bar-stop-status').textContent).toBe(STOP)
  })

  it('a click does not interrupt', () => {
    const onInterrupt = vi.fn()
    render(bar({ disabled: true, sendStatus: LINE, interruptStatus: STOP, onInterrupt }))
    fireEvent.click(screen.getByTestId('interrupt-button'))
    expect(onInterrupt).not.toHaveBeenCalled()
  })

  it('Escape in the composer does not interrupt while disabled', () => {
    const onInterrupt = vi.fn()
    render(bar({ disabled: true, sendStatus: LINE, interruptStatus: STOP, onInterrupt }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message input' }), { key: 'Escape' })
    expect(onInterrupt).not.toHaveBeenCalled()
  })

  it('with no Stop sentence it points only at the connection line and leaves no dangling id', () => {
    render(bar({ disabled: true, sendStatus: LINE }))
    const stop = screen.getByTestId('interrupt-button')
    expect(described(stop)).toEqual([LINE])
    expect(screen.queryByTestId('input-bar-stop-status')).toBeNull()
  })

  it('enabled: no description, no Stop line, a click and Escape interrupt', () => {
    const onInterrupt = vi.fn()
    render(bar({ onInterrupt, interruptStatus: STOP }))
    const stop = screen.getByTestId('interrupt-button') as HTMLButtonElement
    expect(stop.disabled).toBe(false)
    expect(stop.hasAttribute('aria-describedby')).toBe(false)
    expect(screen.queryByTestId('input-bar-stop-status')).toBeNull()
    fireEvent.click(stop)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message input' }), { key: 'Escape' })
    expect(onInterrupt).toHaveBeenCalledTimes(2)
  })

  it('no Stop line when no turn is running', () => {
    render(bar({ disabled: true, isBusy: false, sendStatus: LINE, interruptStatus: STOP }))
    expect(screen.queryByTestId('interrupt-button')).toBeNull()
    expect(screen.queryByTestId('input-bar-stop-status')).toBeNull()
  })
})
