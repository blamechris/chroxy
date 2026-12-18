/** The strip's markup contract (#9808 layout fix): text, tooltip and name stay complete. */
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { DeclaredStatusStrip } from './DeclaredStatusStrip'

afterEach(() => { cleanup() })

const NOW = Date.now()
const declared = (over: Record<string, unknown> = {}) =>
  ({ state: 'running', summary: 'waiting on review', next: 'merge when green', updatedAt: NOW - 12 * 60_000, source: 'api', ...over }) as never

describe('DeclaredStatusStrip free-text body', () => {
  it('holds summary then next, in that order, inside one wrapper', () => {
    render(<DeclaredStatusStrip declaredStatus={declared()} lastActivityAt={NOW} clientActivityAt={NOW} />)
    const body = screen.getByTestId('declared-status-body')
    const kids = Array.from(body.children).map((c) => c.getAttribute('data-testid'))
    expect(kids).toEqual(['declared-status-summary', 'declared-status-next'])
    expect(screen.getByTestId('declared-status-summary').textContent).toBe('waiting on review')
    expect(screen.getByTestId('declared-status-next').textContent).toBe('next: merge when green')
  })

  it('renders no wrapper with neither summary nor next, and keeps the label and ages', () => {
    render(<DeclaredStatusStrip declaredStatus={declared({ summary: '', next: undefined })} lastActivityAt={NOW} clientActivityAt={NOW} />)
    expect(screen.queryByTestId('declared-status-body')).toBeNull()
    expect(screen.getByTestId('declared-status-strip').textContent!.includes('RUNNING')).toBe(true)
    expect(screen.getByTestId('declared-status-ages').textContent!.includes('declared 12 min ago')).toBe(true)
  })

  it('a wrapper with only one of them holds just that one', () => {
    render(<DeclaredStatusStrip declaredStatus={declared({ next: undefined })} lastActivityAt={NOW} />)
    expect(screen.getByTestId('declared-status-body').children.length).toBe(1)
    expect(screen.queryByTestId('declared-status-next')).toBeNull()
  })

  it('keeps the whole summary and next in the tooltip and the accessible name, and the stopped label', () => {
    const long = 'x'.repeat(200)
    const next = 'y'.repeat(120)
    render(<DeclaredStatusStrip declaredStatus={declared({ summary: long, next })} lastActivityAt={NOW} clientActivityAt={NOW} backgroundStopped />)
    const strip = screen.getByTestId('declared-status-strip')
    for (const attr of ['title', 'aria-label']) {
      const value = strip.getAttribute(attr)!
      expect(value.includes(long), `${attr} carries the full summary`).toBe(true)
      expect(value.includes(`next: ${next}`), `${attr} carries the full next`).toBe(true)
      expect(value.includes('BACKGROUND WORK STOPPED'), `${attr} carries the stopped label`).toBe(true)
    }
    expect(strip.textContent!.includes('BACKGROUND WORK STOPPED')).toBe(true)
    expect(screen.getByTestId('declared-status-summary').textContent).toBe(long)
  })
})
