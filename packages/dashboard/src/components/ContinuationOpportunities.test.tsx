import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ContinuationOpportunities } from './ContinuationOpportunities'

const storeState = { apiToken: 'fixture-primary' as string | null, wsUrl: null }
vi.mock('../store/connection', () => ({
  useConnectionStore: (select: (state: object) => unknown) => select(storeState),
}))
const item = { id: 'seed-1', seedPath: '/vault/NEXT-demo.md', cwd: '/projects/demo', ts: Date.now(), available: true, unavailable: null as string | null }
const response = (items = [item]) => new Response(JSON.stringify({ continuations: items }))
afterEach(() => { storeState.apiToken = 'fixture-primary'; cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('ContinuationOpportunities', () => {
  it('rechecks before opening the editable seed flow and deduplicates local activation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response())
    // Each fetch consumes a Response body, so give it a fresh instance.
    fetchMock.mockImplementation(async () => response())
    vi.stubGlobal('fetch', fetchMock)
    const onContinue = vi.fn()
    render(<ContinuationOpportunities connected onContinue={onContinue} />)
    const button = await screen.findByRole('button', { name: 'Continue from seed' })
    expect(onContinue).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls[0]?.[1]?.headers.Authorization).toBe('Bearer fixture-primary')
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(onContinue).toHaveBeenCalledExactlyOnceWith({ cwd: item.cwd, seed: item.seedPath }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Continue from seed' })).not.toBeInTheDocument()
    fireEvent.focus(window)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(screen.queryByRole('button', { name: 'Continue from seed' })).not.toBeInTheDocument()
  })
  it('reads a seed still being checked as transient, and looks again soon', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(async () => response([{ ...item, available: false, unavailable: 'checking metadata' }]))
      .mockImplementation(async () => response())
    vi.stubGlobal('fetch', fetchMock)
    render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
    expect((await screen.findByRole('status')).textContent).toBe('Checking the seed…')
    expect(screen.queryByText(/continue manually/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue from seed' })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue from seed' })).toBeEnabled(), { timeout: 4000 })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
  it('re-polls a still-checking seed at most 3 times per episode, then leaves it to the 15 s poll', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => response([{ ...item, available: false, unavailable: 'checking metadata' }]))
    vi.stubGlobal('fetch', fetchMock)
    render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(fetchMock).toHaveBeenCalledTimes(5) // the 15 s interval poll at t=15 s
  })
  it('gives a new checking episode its own 3 re-polls after the seed became available in between', async () => {
    vi.useFakeTimers()
    let phase: 'checking' | 'available' = 'checking'
    const fetchMock = vi.fn().mockImplementation(async () => response([phase === 'checking' ? { ...item, available: false, unavailable: 'checking metadata' } : item]))
    vi.stubGlobal('fetch', fetchMock)
    render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    for (let i = 0; i < 4; i++) await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(fetchMock).toHaveBeenCalledTimes(4) // first episode: initial + 3 re-polls
    phase = 'available'
    await act(async () => { await vi.advanceTimersByTimeAsync(7000) }) // t=15 s interval poll sees it available
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    phase = 'checking'
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) }) // t=30 s poll starts a new episode
    const before = fetchMock.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(fetchMock.mock.calls.length).toBe(before + 1)
  })
  it('shows unavailable manual paths and refuses a seed replaced after rendering', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(async () => response())
      .mockImplementation(async () => response([{ ...item, available: false, unavailable: 'changed' }]))
    vi.stubGlobal('fetch', fetchMock)
    const onContinue = vi.fn()
    render(<ContinuationOpportunities connected onContinue={onContinue} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
    await screen.findByRole('status')
    expect(screen.getByText(item.seedPath)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue from seed' })).toBeDisabled()
    expect(onContinue).not.toHaveBeenCalled()
  })
  it('preserves a manual fallback after failed recheck and aborts on disconnect', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(async () => response()).mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)
    const onContinue = vi.fn()
    const { rerender } = render(<ContinuationOpportunities connected onContinue={onContinue} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
    await screen.findByRole('status')
    expect(onContinue).not.toHaveBeenCalled()
    expect(screen.getByText(item.seedPath)).toBeInTheDocument()
    rerender(<ContinuationOpportunities connected={false} onContinue={onContinue} />)
    expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1].signal.aborted).toBe(true)
    expect(screen.queryByText(item.seedPath)).not.toBeInTheDocument()
  })
  it('loads with the empty token of a --no-auth connection (#9046)', async () => {
    storeState.apiToken = ''
    const fetchMock = vi.fn().mockImplementation(async () => response())
    vi.stubGlobal('fetch', fetchMock)
    render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
    await screen.findByRole('button', { name: 'Continue from seed' })
    expect(fetchMock).toHaveBeenCalled()
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toBeUndefined()
  })
  it('stays inert with no token at all', async () => {
    storeState.apiToken = null
    const fetchMock = vi.fn().mockImplementation(async () => response())
    vi.stubGlobal('fetch', fetchMock)
    render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
    await new Promise(r => setTimeout(r, 20))
    expect(fetchMock).not.toHaveBeenCalled()
  })
  describe('notice list (#9407)', () => {
    const many = (n: number, over: Partial<typeof item> = {}, prefix = 'n') =>
      Array.from({ length: n }, (_, i) => ({ ...item, id: `${prefix}-${i}`, seedPath: `/vault/${prefix}-${i}.md`, ...over }))
    const expired = { available: false, unavailable: 'expired' as string | null }
    const serve = (items: ReturnType<typeof many>) =>
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response(items)))
    const cards = () => screen.queryAllByTestId('continuation-card')

    it('collapses 50 expired notices into one summary row, with bulk dismiss', async () => {
      serve(many(50, expired))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      const row = await screen.findByTestId('continuation-summary')
      expect(row.textContent).toContain('50 earlier notices are no longer available')
      expect(screen.getAllByTestId('continuation-summary')).toHaveLength(1)
      expect(cards()).toHaveLength(0)
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss these' }))
      expect(screen.queryByTestId('continuation-summary')).not.toBeInTheDocument()
      expect(cards()).toHaveLength(0)
    })
    it('expands the collapsed notices into a bounded scroll region with per-card Dismiss', async () => {
      serve(many(4, expired))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      const toggle = await screen.findByTestId('continuation-toggle-unavailable')
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(cards()).toHaveLength(4)
      expect(screen.getByTestId('continuation-unavailable-list')).toBeInTheDocument()
      fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!)
      expect(cards()).toHaveLength(3)
      expect(screen.getByTestId('continuation-summary').textContent).toContain('3 earlier notices')
    })
    it('Dismiss all clears 50 expired notices', async () => {
      serve(many(50, expired))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }))
      expect(screen.queryByRole('region', { name: 'Continue from seed' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('continuation-summary')).not.toBeInTheDocument()
    })
    it('keeps one available notice as a full card among 49 expired', async () => {
      serve([...many(1, {}, 'live'), ...many(49, expired)])
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByTestId('continuation-summary')
      expect(cards()).toHaveLength(1)
      expect(screen.getByText('Wave complete — next session ready')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue from seed' })).toBeEnabled()
      expect(screen.getByTestId('continuation-summary').textContent).toContain('49 earlier notices')
    })
    it.each([
      ['available', {}, 'Wave complete — next session ready'],
      ['checking', { available: false, unavailable: 'checking metadata' }, 'Wave complete — checking the seed'],
      ['expired', expired, 'Wave complete — seed expired'],
      ['other reason', { available: false, unavailable: 'changed' }, 'Wave complete — seed unavailable'],
    ])('headline for %s', async (_name, over, text) => {
      serve(many(1, over))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByRole('region', { name: 'Continue from seed' })
      if (text.endsWith('ready') || text.endsWith('the seed')) {
        expect(screen.queryByRole('button', { name: 'Show' })).not.toBeInTheDocument()
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Show' }))
      }
      expect(screen.getByText(text)).toBeInTheDocument()
    })
    it('bounds live notices to 3 with a Show more / Show fewer control', async () => {
      serve(many(5))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByRole('button', { name: 'Show 2 more' })
      expect(cards()).toHaveLength(3)
      expect(screen.getByText('/vault/n-0.md')).toBeInTheDocument()
      expect(screen.queryByText('/vault/n-3.md')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
      expect(cards()).toHaveLength(5)
      fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
      expect(cards()).toHaveLength(3)
    })
    it('offers Dismiss all only when more than one notice is visible', async () => {
      serve(many(1))
      const { unmount } = render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByTestId('continuation-card')
      expect(screen.queryByRole('button', { name: 'Dismiss all' })).not.toBeInTheDocument()
      unmount()
      serve(many(2))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }))
      expect(cards()).toHaveLength(0)
    })
    it('keeps a notice whose own Continue just failed as a full card', async () => {
      const fetchMock = vi.fn().mockImplementationOnce(async () => response())
        .mockImplementation(async () => response([{ ...item, available: false, unavailable: 'changed' }]))
      vi.stubGlobal('fetch', fetchMock)
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
      await screen.findByRole('status')
      expect(cards()).toHaveLength(1)
      expect(screen.getByText(item.seedPath)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue from seed' })).toBeDisabled()
      expect(screen.queryByTestId('continuation-summary')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(cards()).toHaveLength(0)
    })
    it('shows a refresh failure once at section level, even while every notice is collapsed', async () => {
      let fail = false
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
        if (fail) throw new Error('offline')
        return response(many(2, expired))
      }))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByTestId('continuation-summary')
      expect(screen.queryByTestId('continuation-error')).not.toBeInTheDocument()
      fail = true
      fireEvent.focus(window)
      const err = await screen.findByTestId('continuation-error')
      expect(err.textContent).toContain('Unable to check this seed')
      expect(cards()).toHaveLength(0)
      fireEvent.click(screen.getByRole('button', { name: 'Show' }))
      expect(screen.getAllByText(/Unable to check this seed/)).toHaveLength(1)
    })
    it('resets the unavailable expansion once that group empties', async () => {
      let batch = 'a'
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response(many(2, expired, batch))))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByTestId('continuation-toggle-unavailable'))
      expect(cards()).toHaveLength(2)
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss these' }))
      expect(screen.queryByTestId('continuation-summary')).not.toBeInTheDocument()
      batch = 'b'
      fireEvent.focus(window)
      const toggle = await screen.findByTestId('continuation-toggle-unavailable')
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      expect(cards()).toHaveLength(0)
    })
    it('resets Show fewer once the live group is back within the bound', async () => {
      let current = many(5, {}, 'a')
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response(current)))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Show 2 more' }))
      expect(cards()).toHaveLength(5)
      current = many(1, {}, 'b')
      fireEvent.focus(window)
      await waitFor(() => expect(cards()).toHaveLength(1))
      current = many(5, {}, 'c')
      fireEvent.focus(window)
      await screen.findByRole('button', { name: 'Show 2 more' })
      expect(cards()).toHaveLength(3)
    })
  })
  describe('keyboard focus after a dismiss (#9408)', () => {
    const many = (n: number, over: Partial<typeof item> = {}, prefix = 'n') =>
      Array.from({ length: n }, (_, i) => ({ ...item, id: `${prefix}-${i}`, seedPath: `/vault/${prefix}-${i}.md`, ...over }))
    const expired = { available: false, unavailable: 'expired' as string | null }
    const serve = (items: ReturnType<typeof many>) =>
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response(items)))
    const focusAndClick = (button: HTMLElement) => { button.focus(); fireEvent.click(button) }
    const cardEl = (id: string) => document.querySelector(`[data-continuation-id="${id}"]`) as HTMLElement

    it('per-card Dismiss moves focus to the next card\'s Dismiss, not its Continue', async () => {
      serve(many(3))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findAllByTestId('continuation-card')
      focusAndClick(within(cardEl('n-0')).getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).toBe(within(cardEl('n-1')).getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).not.toBe(within(cardEl('n-1')).getByRole('button', { name: 'Continue from seed' }))
    })
    it('per-card Dismiss of the last card moves focus to the previous card', async () => {
      serve(many(3))
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findAllByTestId('continuation-card')
      focusAndClick(within(cardEl('n-2')).getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).toBe(within(cardEl('n-1')).getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).not.toBe(within(cardEl('n-1')).getByRole('button', { name: 'Continue from seed' }))
    })
    it('falls back to the summary toggle when the last live card is dismissed', async () => {
      serve([...many(1, {}, 'live'), ...many(2, expired, 'old')])
      const onEmptied = vi.fn()
      render(<ContinuationOpportunities connected onContinue={vi.fn()} onEmptied={onEmptied} />)
      await screen.findByTestId('continuation-summary')
      focusAndClick(screen.getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).toBe(screen.getByTestId('continuation-toggle-unavailable'))
      expect(onEmptied).not.toHaveBeenCalled()
    })
    it('Dismiss these lands focus on the first remaining live card', async () => {
      serve([...many(2, {}, 'live'), ...many(3, expired, 'old')])
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByTestId('continuation-summary')
      focusAndClick(screen.getByRole('button', { name: 'Dismiss these' }))
      expect(document.activeElement).toBe(within(cardEl('live-0')).getByRole('button', { name: 'Dismiss' }))
    })
    it('Dismiss these lands on the one remaining live card\'s Dismiss', async () => {
      serve([...many(1, {}, 'live'), ...many(3, expired, 'old')])
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findByTestId('continuation-summary')
      focusAndClick(screen.getByRole('button', { name: 'Dismiss these' }))
      expect(document.activeElement).toBe(within(cardEl('live-0')).getByRole('button', { name: 'Dismiss' }))
    })
    it('Dismiss all calls onEmptied exactly once', async () => {
      serve(many(3))
      const onEmptied = vi.fn()
      render(<ContinuationOpportunities connected onContinue={vi.fn()} onEmptied={onEmptied} />)
      focusAndClick(await screen.findByRole('button', { name: 'Dismiss all' }))
      expect(screen.queryByRole('region', { name: 'Continue from seed' })).not.toBeInTheDocument()
      expect(onEmptied).toHaveBeenCalledTimes(1)
    })
    it('a per-card Dismiss that empties the section calls onEmptied', async () => {
      serve(many(1))
      const onEmptied = vi.fn()
      render(<ContinuationOpportunities connected onContinue={vi.fn()} onEmptied={onEmptied} />)
      focusAndClick(await screen.findByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByTestId('continuation-card')).not.toBeInTheDocument()
      expect(onEmptied).toHaveBeenCalledTimes(1)
    })
    it('a mouse-style dismiss that never held focus does not move focus', async () => {
      serve(many(3))
      const onEmptied = vi.fn()
      render(<ContinuationOpportunities connected onContinue={vi.fn()} onEmptied={onEmptied} />)
      await screen.findAllByTestId('continuation-card')
      const elsewhere = document.createElement('input')
      document.body.appendChild(elsewhere)
      elsewhere.focus()
      fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!)
      expect(screen.getAllByTestId('continuation-card')).toHaveLength(2)
      expect(document.activeElement).toBe(elsewhere)
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }))
      expect(document.activeElement).toBe(elsewhere)
      expect(onEmptied).not.toHaveBeenCalled()
      elsewhere.remove()
    })
    it('with the unavailable list expanded, dismissing the last live card lands on the first expanded card\'s Dismiss', async () => {
      serve([...many(1, {}, 'live'), ...many(2, expired, 'old')])
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      fireEvent.click(await screen.findByTestId('continuation-toggle-unavailable'))
      focusAndClick(within(cardEl('live-0')).getByRole('button', { name: 'Dismiss' }))
      expect(document.activeElement).toBe(within(cardEl('old-0')).getByRole('button', { name: 'Dismiss' }))
    })
    it('a later background refresh does not pull focus back from an input the user moved to (#9415)', async () => {
      let refreshed = false
      const fetchMock = vi.fn().mockImplementation(async () => response(many(3, refreshed ? { cwd: '/projects/refreshed' } : {})))
      vi.stubGlobal('fetch', fetchMock)
      render(<ContinuationOpportunities connected onContinue={vi.fn()} />)
      await screen.findAllByTestId('continuation-card')
      focusAndClick(within(cardEl('n-0')).getByRole('button', { name: 'Dismiss' }))
      // The dismiss resolved its pending target onto the next card; the user then types elsewhere.
      expect(document.activeElement).toBe(within(cardEl('n-1')).getByRole('button', { name: 'Dismiss' }))
      const elsewhere = document.createElement('input')
      document.body.appendChild(elsewhere)
      try {
        elsewhere.focus()
        refreshed = true
        fireEvent.focus(window)
        // Only a committed refresh can show the new cwd on the two remaining cards, so the
        // layout effect has demonstrably re-run by the time focus is checked.
        await waitFor(() => expect(screen.getAllByText('/projects/refreshed')).toHaveLength(2))
        expect(document.activeElement).toBe(elsewhere)
      } finally {
        elsewhere.remove()
      }
    })
    it('a background refresh that empties the section neither calls onEmptied nor moves focus', async () => {
      let current = many(2)
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response(current)))
      const onEmptied = vi.fn()
      render(<ContinuationOpportunities connected onContinue={vi.fn()} onEmptied={onEmptied} />)
      await screen.findAllByTestId('continuation-card')
      const elsewhere = document.createElement('input')
      document.body.appendChild(elsewhere)
      elsewhere.focus()
      current = []
      fireEvent.focus(window)
      await waitFor(() => expect(screen.queryByTestId('continuation-card')).not.toBeInTheDocument())
      expect(onEmptied).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(elsewhere)
      elsewhere.remove()
    })
  })
})
