/**
 * #7314 — the Follow toggle: three states told apart by text, an accessible
 * name in each, and the click wiring.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { FollowToggle } from './FollowToggle'

afterEach(() => cleanup())

describe('FollowToggle', () => {
  it('off: reads "Follow", not pressed', () => {
    render(<FollowToggle state="off" onToggle={() => {}} />)
    const btn = screen.getByRole('button', { name: 'Follow' })
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    expect(btn.getAttribute('data-follow-state')).toBe('off')
  })

  it('on: reads "Following", pressed', () => {
    render(<FollowToggle state="on" onToggle={() => {}} />)
    const btn = screen.getByRole('button', { name: 'Following' })
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    expect(btn.getAttribute('data-follow-state')).toBe('on')
  })

  it('paused: says so in text and offers Resume, mixed', () => {
    render(<FollowToggle state="paused" onToggle={() => {}} />)
    const btn = screen.getByRole('button', { name: /Follow paused/ })
    expect(btn.textContent).toContain('Resume')
    expect(btn.getAttribute('aria-pressed')).toBe('mixed')
    expect(btn.getAttribute('data-follow-state')).toBe('paused')
  })

  it('the three states have three different visible texts', () => {
    const texts = (['off', 'on', 'paused'] as const).map((state) => {
      const { unmount } = render(<FollowToggle state={state} onToggle={() => {}} />)
      const text = screen.getByTestId('follow-toggle').textContent
      unmount()
      return text
    })
    expect(new Set(texts).size).toBe(3)
  })

  it('calls onToggle on click', () => {
    const onToggle = vi.fn()
    render(<FollowToggle state="off" onToggle={onToggle} />)
    fireEvent.click(screen.getByTestId('follow-toggle'))
    expect(onToggle).toHaveBeenCalledOnce()
  })
})
