/**
 * DisabledReason (#8222): the visible "why is this greyed out" line.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { DisabledReason, describedBy, joinDescribedBy } from './DisabledReason'

afterEach(cleanup)

describe('DisabledReason', () => {
  it('renders nothing for null, undefined and an empty string', () => {
    for (const reason of [null, undefined, '']) {
      const { container, unmount } = render(<DisabledReason id="r" reason={reason} />)
      expect(container.firstChild).toBeNull()
      unmount()
    }
  })

  it('renders the reason with the id, as a muted note by default', () => {
    const { container } = render(<DisabledReason id="r1" reason="Because." />)
    const el = container.firstChild as HTMLElement
    expect(el.id).toBe('r1')
    expect(el.textContent).toBe('Because.')
    expect(el.getAttribute('role')).toBe('note')
    expect(el.classList.contains('disabled-reason')).toBe(true)
    expect(el.classList.contains('disabled-reason--muted')).toBe(true)
  })

  it('maps tone and role to the class and the role attribute', () => {
    const { container } = render(<DisabledReason id="r2" reason="Live." tone="warn" role="status" />)
    const el = container.firstChild as HTMLElement
    expect(el.getAttribute('role')).toBe('status')
    expect(el.classList.contains('disabled-reason--warn')).toBe(true)
    expect(el.classList.contains('disabled-reason--muted')).toBe(false)
  })

  it('renders markup in the reason as text, never as HTML', () => {
    const { container } = render(<DisabledReason id="r3" reason={'<img src=x onerror=alert(1)> & more'} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('<img src=x onerror=alert(1)> & more')
  })
})

describe('describedBy / joinDescribedBy', () => {
  it('gives the id only while there is a reason', () => {
    expect(describedBy('r', 'why')).toBe('r')
    expect(describedBy('r', null)).toBeUndefined()
    expect(describedBy('r', '')).toBeUndefined()
  })
  it('joins the present ids and keeps an existing description', () => {
    expect(joinDescribedBy('hint', describedBy('r', 'why'))).toBe('hint r')
    expect(joinDescribedBy('hint', describedBy('r', null))).toBe('hint')
    expect(joinDescribedBy(undefined, null, false)).toBeUndefined()
  })
})
