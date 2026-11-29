import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
})
