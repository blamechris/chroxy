/**
 * DiagnosticsSection (#6786) — the Control Room Diagnostics tab body.
 *
 * Covers: the fetch (route, headers), every section from a realistic snapshot,
 * zero sessions, a session with two pending permissions, each log state, every
 * failure sentence, Refresh, Copy report (Accept header, clipboard write and its
 * failure), the which-daemon note, that the token is never rendered, and that the
 * tab never fetches on a timer.
 *
 * The connection store is stubbed (the component reads one field from it) and
 * every stub is restored in this file: dashboard tests have no auto-cleanup.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

let storeState: Record<string, unknown> = {}
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector?: (s: Record<string, unknown>) => unknown) =>
    typeof selector === 'function' ? selector(storeState) : storeState,
}))

import { DiagnosticsSection } from './DiagnosticsSection'

// Built at run time so no credential-looking literal sits in the file.
const TOKEN = ['fixture', 'bearer', 'value'].join('-')
const NOW = Date.parse('2026-01-02T12:00:00.000Z')

function snapshot(over: Record<string, unknown> = {}) {
  return {
    server: {
      version: '9.8.7',
      mode: 'cli',
      uptime: 3725,
      pid: 4242,
      nodeVersion: 'v22.1.0',
      memory: { rss: 187904000, heapUsed: 96534528, heapTotal: 134217728 },
    },
    clients: { connected: 3, authenticated: 2 },
    counters: { 'ws.messages.received': 120, 'push.failures': 2, _uptimeSeconds: 3725 },
    rateLimiters: [
      { name: 'ws', evictionCount: 0, lastEvictionAt: null, mapSize: 3, maxEntries: 10000, evictionsInWindow: 0, evictionWindowMs: 60000, evictionWindowSaturated: false },
      { name: 'diagnostics', evictionCount: 7, lastEvictionAt: NOW - 1000, mapSize: 10000, maxEntries: 10000, evictionsInWindow: 5, evictionWindowMs: 60000, evictionWindowSaturated: true },
    ],
    sessions: [
      {
        id: 'sess-1',
        name: 'main',
        provider: 'claude-sdk',
        cwd: '/work/example-repo',
        isBusy: true,
        permissionMode: 'default',
        currentMessageId: 'msg-1',
        resultTimeoutPaused: true,
        permissionPauseCount: 1,
        pendingPermissions: [
          { requestId: 'req-1', tool: 'Bash', description: 'run the build script', createdAt: NOW - 184000, ageMs: 184000 },
        ],
        lastActivityAt: NOW - 180000,
      },
    ],
    logs: { source: 'file', path: '/logs/chroxy.log', lines: ['first line', 'second line'] },
    ...over,
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

function stubFetch(impl: FetchFn) {
  return vi.fn(impl)
}

function renderSection(
  fetchImpl: ReturnType<typeof stubFetch>,
  extra: { copyImpl?: (text: string) => Promise<boolean>; getToken?: () => string | null } = {},
) {
  return render(
    <DiagnosticsSection
      fetchImpl={fetchImpl as unknown as typeof fetch}
      getToken={extra.getToken ?? (() => TOKEN)}
      copyImpl={extra.copyImpl}
      now={() => NOW}
    />,
  )
}

function headersOf(call: unknown[]): Record<string, string> {
  return ((call[1] as RequestInit).headers ?? {}) as Record<string, string>
}

beforeEach(() => {
  storeState = { wsUrl: null }
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('DiagnosticsSection — fetch and sections', () => {
  it('fetches /diagnostics once on mount with the bearer token and a JSON Accept header', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe('/diagnostics')
    const headers = headersOf(fetchImpl.mock.calls[0]!)
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(headers.Accept).toBe('application/json')
  })

  it('sends no Authorization header when the page has no token', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl, { getToken: () => null })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect('Authorization' in headersOf(fetchImpl.mock.calls[0]!)).toBe(false)
  })

  it('renders the Server, Clients, Sessions, Rate limiters, Counters and Log tail sections', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())

    // Server, in human units.
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
    expect(screen.getByTestId('diagnostics-mode').textContent).toBe('cli')
    expect(screen.getByTestId('diagnostics-uptime').textContent).toBe('1h 2m')
    expect(screen.getByTestId('diagnostics-pid').textContent).toBe('4242')
    expect(screen.getByTestId('diagnostics-node').textContent).toBe('v22.1.0')
    expect(screen.getByTestId('diagnostics-memory-rss').textContent).toBe('179.2 MB')
    expect(screen.getByTestId('diagnostics-memory-heap').textContent).toBe('92.1 MB / 128.0 MB')

    // Clients.
    expect(screen.getByTestId('diagnostics-clients-connected').textContent).toBe('3')
    expect(screen.getByTestId('diagnostics-clients-authenticated').textContent).toBe('2')

    // Sessions: one row with every field.
    const row = screen.getByTestId('diagnostics-session-sess-1')
    expect(row.textContent).toContain('main')
    expect(row.textContent).toContain('claude-sdk')
    expect(row.textContent).toContain('/work/example-repo')
    expect(row.textContent).toContain('default')
    expect(screen.getByTestId('diagnostics-state-sess-1').textContent).toBe('Busy')
    const pending = screen.getByTestId('diagnostics-pending-item-sess-1-0')
    expect(pending.textContent).toContain('Bash')
    expect(pending.textContent).toContain('run the build script')
    expect(pending.textContent).toContain('waiting 3m 4s')
    expect(screen.getByTestId('diagnostics-timeout-sess-1').textContent).toContain('Paused (1 holding it)')
    expect(row.textContent).toContain('3m 0s ago')

    // Rate limiters.
    expect(screen.getByTestId('diagnostics-limiter-ws').textContent).toContain('3 / 10000')
    const diag = screen.getByTestId('diagnostics-limiter-diagnostics')
    expect(diag.textContent).toContain('7')
    expect(diag.textContent).toContain('5 in 1m 0s')
    expect(diag.textContent).toContain('a floor')

    // Counters: sorted, meta uptime field not repeated.
    expect(screen.getByTestId('diagnostics-counter-ws.messages.received').textContent).toBe('120')
    expect(screen.getByTestId('diagnostics-counter-push.failures').textContent).toBe('2')
    expect(screen.queryByTestId('diagnostics-counter-_uptimeSeconds')).toBeNull()

    // Log tail.
    expect(screen.getByTestId('diagnostics-log-lines').textContent).toBe('first line\nsecond line')
  })

  it('says so when the daemon has no sessions', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot({ sessions: [] }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-no-sessions')).toBeTruthy())
    expect(screen.queryByTestId('diagnostics-sessions-table')).toBeNull()
  })

  it('lists both pending permissions of one session', async () => {
    const base = snapshot().sessions[0]!
    const two = {
      ...base,
      permissionPauseCount: 2,
      pendingPermissions: [
        { requestId: 'req-1', tool: 'Bash', description: 'first request', createdAt: NOW - 1000, ageMs: 1000 },
        { requestId: 'req-2', tool: 'Edit', description: null, createdAt: NOW - 61000, ageMs: 61000 },
      ],
    }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ sessions: [two] }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-pending-sess-1')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-pending-item-sess-1-0').textContent).toContain('first request')
    expect(screen.getByTestId('diagnostics-pending-item-sess-1-1').textContent).toContain('Edit')
    expect(screen.getByTestId('diagnostics-pending-item-sess-1-1').textContent).toContain('waiting 1m 1s')
    expect(screen.getByTestId('diagnostics-timeout-sess-1').textContent).toContain('Paused (2 holding it)')
  })

  it('flags a paused timer with no pending permission, and shows an idle session as Idle and Running', async () => {
    const leaked = { ...snapshot().sessions[0]!, id: 'sess-leak', isBusy: false, permissionPauseCount: 1, pendingPermissions: [] }
    const calm = { ...snapshot().sessions[0]!, id: 'sess-calm', isBusy: false, resultTimeoutPaused: false, permissionPauseCount: 0, pendingPermissions: [], lastActivityAt: null }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ sessions: [leaked, calm] }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-timeout-sess-leak')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-timeout-sess-leak').textContent).toContain('may have leaked')
    expect(screen.getByTestId('diagnostics-timeout-sess-calm').textContent).toBe('Running')
    expect(screen.getByTestId('diagnostics-state-sess-calm').textContent).toBe('Idle')
    expect(screen.getByTestId('diagnostics-session-sess-calm').textContent).toContain('No activity recorded')
  })

  it('says there are no counters when none were recorded', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot({ counters: { _uptimeSeconds: 5 } }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-no-counters')).toBeTruthy())
  })
})

describe('DiagnosticsSection — log tail states', () => {
  it('file logging off', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs: { source: 'disabled', path: null, lines: [] } }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-disabled')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-log-disabled').textContent).toContain('File logging is off')
    expect(screen.queryByTestId('diagnostics-log-lines')).toBeNull()
  })

  it('log file not written yet', async () => {
    const logs = { source: 'file', path: '/logs/chroxy.log', lines: [], note: 'log file not yet written' }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-note')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-log-note').textContent).toContain('not written yet')
  })

  it('log read failed, with the reason', async () => {
    const logs = { source: 'file', path: '/logs/chroxy.log', lines: [], error: 'EACCES: permission denied' }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-error')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-log-error').textContent).toContain('EACCES: permission denied')
  })

  it('empty log window', async () => {
    const logs = { source: 'file', path: '/logs/chroxy.log', lines: [] }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-empty')).toBeTruthy())
  })

  it('renders log lines as text nodes, never as markup', async () => {
    const hostile = '<img src=x data-probe="1"> <script>window.__probe = 1</script>'
    const logs = { source: 'file', path: '/logs/chroxy.log', lines: [hostile] }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-lines')).toBeTruthy())
    const block = screen.getByTestId('diagnostics-log-lines')
    expect(block.textContent === hostile).toBe(true)
    expect(block.querySelector('img')).toBeNull()
    expect(block.querySelector('script')).toBeNull()
    expect(document.querySelector('[data-probe]')).toBeNull()
  })
})

describe('DiagnosticsSection — failures', () => {
  it('429 with Retry-After: says when Refresh works again, and keeps both buttons unavailable with that reason', async () => {
    vi.useFakeTimers()
    const fetchImpl = stubFetch(async () => jsonResponse({ error: 'rate limited', retryAfterMs: 9000 }, 429, { 'Retry-After': '7' }))
    renderSection(fetchImpl)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    const error = screen.getByTestId('diagnostics-error')
    expect(error.textContent).toContain('about 7 seconds')
    const refresh = screen.getByTestId('diagnostics-refresh') as HTMLButtonElement
    const copy = screen.getByTestId('diagnostics-copy') as HTMLButtonElement
    expect(refresh.disabled).toBe(true)
    expect(copy.disabled).toBe(true)
    // The control is described by the visible reason.
    const reason = screen.getByTestId('diagnostics-disabled-reason')
    expect(refresh.getAttribute('aria-describedby')).toBe(reason.id)
    expect(reason.textContent).toContain('about 7 seconds')

    // Not yet: still blocked just before the wait ends.
    await act(async () => { await vi.advanceTimersByTimeAsync(6900) })
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(true)
    // After the wait the buttons are available again and the message stops saying to wait.
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('works again now')
    // Waiting never fetched.
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('429 without Retry-After uses the body, then one minute', async () => {
    vi.useFakeTimers()
    renderSection(stubFetch(async () => jsonResponse({ error: 'rate limited', retryAfterMs: 2500 }, 429)))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('about 3 seconds')
    cleanup()

    renderSection(stubFetch(async () => new Response('slow down', { status: 429 })))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('about 60 seconds')
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(true)
  })

  it('a refused session-scoped token says it cannot read host-wide diagnostics', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'session_scoped_token' }, 403)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('limited to one session')
    expect(text).toContain('host-wide diagnostics')
    expect(text).toContain('session_scoped_token')
    // Not a rate limit: Refresh stays available.
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a refused token (403 unauthorized) says the token may be stale', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'unauthorized' }, 403)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('refused this page')
    expect(text).toContain('unauthorized')
    expect(text).toContain('pair again')
  })

  it('a 401 is worded the same way, and a missing token is said to be missing', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'unauthorized' }, 401)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error').textContent).toContain('refused this page'))
    cleanup()

    renderSection(stubFetch(async () => jsonResponse({ error: 'unauthorized' }, 403)), { getToken: () => null })
    await waitFor(() => expect(screen.getByTestId('diagnostics-error').textContent).toContain('no token to send'))
  })

  it('another HTTP status is named with what to do', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'boom' }, 500)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('HTTP 500')
    expect(text).toContain('boom')
    expect(text).toContain('Press Refresh')
  })

  it('a thrown network error says the daemon could not be reached', async () => {
    renderSection(stubFetch(async () => { throw new TypeError('Failed to fetch') }))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('Could not reach the daemon')
    // Never an empty panel: the loading placeholder is gone and the error is visible.
    expect(screen.queryByTestId('diagnostics-loading')).toBeNull()
  })

  it('a 200 whose body is not a snapshot says the report was not in the expected form', async () => {
    renderSection(stubFetch(async () => jsonResponse({ ok: true })))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('not in the expected form')
    expect(screen.queryByTestId('diagnostics-version')).toBeNull()
    cleanup()

    renderSection(stubFetch(async () => new Response('<html>not json</html>', { status: 200 })))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error').textContent).toContain('not in the expected form'))
  })

  it('keeps the last report visible when a later Refresh fails', async () => {
    let n = 0
    const fetchImpl = stubFetch(async () => (n++ === 0 ? jsonResponse(snapshot()) : jsonResponse({ error: 'boom' }, 500)))
    renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
    expect(screen.getByTestId('diagnostics-fetched').textContent).toContain('Showing the last report')
  })
})

describe('DiagnosticsSection — Refresh and Copy report', () => {
  it('Refresh fetches again', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    await waitFor(() => expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(false))
  })

  it('Copy report requests text/plain and writes the server\'s own text to the clipboard', async () => {
    const reportText = 'chroxy server v9.8.7 (cli)\nsessions (1):\n'
    const fetchImpl = stubFetch(async (_input, init) => {
      const accept = (init?.headers as Record<string, string> | undefined)?.Accept
      return accept === 'text/plain'
        ? new Response(reportText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
        : jsonResponse(snapshot())
    })
    const copyImpl = vi.fn(async (_text: string) => true)
    renderSection(fetchImpl, { copyImpl })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())

    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(copyImpl).toHaveBeenCalledTimes(1))
    expect(copyImpl.mock.calls[0]![0] === reportText).toBe(true)
    const copyCall = fetchImpl.mock.calls[1]!
    expect(copyCall[0]).toBe('/diagnostics')
    expect(headersOf(copyCall).Accept).toBe('text/plain')
    expect(headersOf(copyCall).Authorization).toBe(`Bearer ${TOKEN}`)
    await waitFor(() => expect(screen.getByTestId('diagnostics-copy-status').textContent).toContain('copied to the clipboard'))
  })

  it('reports a clipboard failure next to the button', async () => {
    const fetchImpl = stubFetch(async (_input, init) =>
      (init?.headers as Record<string, string>).Accept === 'text/plain' ? new Response('text report') : jsonResponse(snapshot()),
    )
    const copyImpl = vi.fn(async (_text: string) => false)
    renderSection(fetchImpl, { copyImpl })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-copy-status')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-copy-status').textContent ?? ''
    expect(text).toContain('Could not copy')
    expect(text).not.toContain('copied to the clipboard')
  })

  it('reports a failed fetch of the text report, with the failure sentence', async () => {
    const fetchImpl = stubFetch(async (_input, init) =>
      (init?.headers as Record<string, string>).Accept === 'text/plain'
        ? jsonResponse({ error: 'session_scoped_token' }, 403)
        : jsonResponse(snapshot()),
    )
    const copyImpl = vi.fn(async (_text: string) => true)
    renderSection(fetchImpl, { copyImpl })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-copy-status')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-copy-status').textContent).toContain('limited to one session')
    expect(copyImpl).not.toHaveBeenCalled()
  })

  it('a rate-limited Copy report also holds Refresh back until the wait is over', async () => {
    vi.useFakeTimers()
    const fetchImpl = stubFetch(async (_input, init) =>
      (init?.headers as Record<string, string>).Accept === 'text/plain'
        ? jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '5' })
        : jsonResponse(snapshot()),
    )
    renderSection(fetchImpl, { copyImpl: vi.fn(async (_text: string) => true) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('diagnostics-copy-status').textContent).toContain('about 5 seconds')
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    expect((screen.getByTestId('diagnostics-refresh') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('DiagnosticsSection — which daemon, and what is never shown', () => {
  it('says which daemon it reports when the dashboard is connected to another server', async () => {
    storeState = { wsUrl: 'wss://other-host.example:9443/ws' }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-other-server')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-other-server').textContent ?? ''
    expect(text).toContain('daemon that served this page')
    expect(text).toContain('other-host.example:9443')
  })

  it('stays silent when connected to the daemon that served the page, or to none', async () => {
    storeState = { wsUrl: window.location.origin.replace(/^http/, 'ws') }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect(screen.queryByTestId('diagnostics-other-server')).toBeNull()
    cleanup()

    storeState = { wsUrl: null }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect(screen.queryByTestId('diagnostics-other-server')).toBeNull()
  })

  it('never puts a token from the connected server\'s URL on the page', async () => {
    storeState = { wsUrl: `wss://other-host.example/ws?token=${TOKEN}` }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-other-server')).toBeTruthy())
    expect((document.body.textContent ?? '').includes(TOKEN)).toBe(false)
  })

  it('never renders the bearer token, in a report or in an error', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect((document.body.textContent ?? '').includes(TOKEN)).toBe(false)
    cleanup()
    renderSection(stubFetch(async () => jsonResponse({ error: 'unauthorized' }, 403)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect((document.body.textContent ?? '').includes(TOKEN)).toBe(false)
  })

  it('does not fetch on a timer: ten minutes pass and the route was read once', async () => {
    vi.useFakeTimers()
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000) })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not set a repeating timer at all', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    // Flush the fetch without waitFor, which sets an interval of its own.
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)) })
    expect(screen.getByTestId('diagnostics-version')).toBeTruthy()
    expect(spy).not.toHaveBeenCalled()
  })

  it('does not spend a second request when React re-runs the mount effect', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    const { StrictMode } = await import('react')
    render(
      <StrictMode>
        <DiagnosticsSection fetchImpl={fetchImpl as unknown as typeof fetch} getToken={() => TOKEN} now={() => NOW} />
      </StrictMode>,
    )
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
