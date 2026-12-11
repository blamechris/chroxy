/**
 * CheckInChip: while the button is disabled (client not connected) the chip
 * says why, in its label and in the status text, and the button points at it
 * (#8222).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { CHECK_IN_DISCONNECTED_REASON, CHECK_IN_RECONNECTING_REASON } from '@chroxy/store-core'
import { CheckInChip } from './CheckInChip'

let phase = 'connected'

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      activeSessionId: 'sess-1',
      sessionStates: {
        'sess-1': { inactivityWarning: { idleMs: 240_000, prefab: 'Status update?', receivedAt: Date.now() } },
      },
      sendInput: vi.fn(),
      connectionPhase: phase,
    }),
}))

afterEach(cleanup)
beforeEach(() => { phase = 'connected' })

function parts() {
  render(<CheckInChip />)
  const button = screen.getByRole('button') as HTMLButtonElement
  const label = document.querySelector('.check-in-chip__label') as HTMLElement
  const status = screen.getByRole('status')
  return { button, label, status }
}

describe('CheckInChip disabled reason (#8222)', () => {
  it('enabled: normal label, prefab status text, no describedby', () => {
    const { button, label, status } = parts()
    expect(button.disabled).toBe(false)
    expect(label.textContent).toMatch(/^Agent quiet for /)
    expect(label.textContent).not.toContain('reconnect')
    expect(status.textContent).toBe('Agent has gone quiet. Status update?')
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  for (const [p, reason] of [
    ['disconnected', CHECK_IN_DISCONNECTED_REASON],
    ['server_down', CHECK_IN_DISCONNECTED_REASON],
    ['reconnecting', CHECK_IN_RECONNECTING_REASON],
    ['server_restarting', CHECK_IN_RECONNECTING_REASON],
    ['connecting', CHECK_IN_RECONNECTING_REASON],
  ] as const) {
    it(`${p}: the label and the status text say why, and the button is tied to it`, () => {
      phase = p
      const { button, label, status } = parts()
      expect(button.disabled).toBe(true)
      expect(label.textContent).toContain(reason)
      expect(label.textContent).toMatch(/^Agent quiet for /)
      expect(status.textContent).toContain(reason)
      const described = document.getElementById(button.getAttribute('aria-describedby') ?? '')
      expect(described).not.toBeNull()
      expect(described?.textContent).toContain(reason)
    })
  }
})
