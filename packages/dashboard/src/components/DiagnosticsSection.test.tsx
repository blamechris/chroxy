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

import { DiagnosticsSection, resetDiagnosticsHolderForTests } from './DiagnosticsSection'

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
  resetDiagnosticsHolderForTests()
})
afterEach(() => {
  cleanup()
  resetDiagnosticsHolderForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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
    expect(row.textContent).toContain('3m 0s before the read')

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

  it('distinguishes a never-used session from activity at creation (#9724)', async () => {
    const base = { ...snapshot().sessions[0]!, createdAt: NOW - 180000 }
    const unused = { ...base, id: 'unused', lastActivityAt: null }
    const used = { ...base, id: 'used', lastActivityAt: base.createdAt }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ sessions: [unused, used] }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-session-unused')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-session-unused').textContent).toContain('No activity recorded')
    const usedRow = screen.getByTestId('diagnostics-session-used')
    expect(usedRow.textContent).toContain('3m 0s before the read')
    expect(usedRow.textContent).not.toContain('No activity recorded')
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
    const refresh = screen.getByTestId('diagnostics-refresh')
    const copy = screen.getByTestId('diagnostics-copy')
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(copy.getAttribute('aria-disabled')).toBe('true')
    // The control is described by the visible reason.
    const reason = screen.getByTestId('diagnostics-disabled-reason')
    expect(refresh.getAttribute('aria-describedby')).toBe(reason.id)
    expect(reason.textContent).toContain('about 7 seconds')

    // Not yet: still blocked just before the wait ends.
    await act(async () => { await vi.advanceTimersByTimeAsync(6900) })
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
    // After the wait the buttons are available again and the message stops saying to wait.
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false')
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
    resetDiagnosticsHolderForTests()

    renderSection(stubFetch(async () => new Response('slow down', { status: 429 })))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('about 1 minute')
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
  })

  it('a refused session-scoped token says it cannot read host-wide diagnostics', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'session_scoped_token' }, 403)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('limited to one session')
    expect(text).toContain('host-wide diagnostics')
    expect(text).toContain('session_scoped_token')
    // Not a rate limit: Refresh stays available.
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false')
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
    await waitFor(() => expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false'))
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
      (init?.headers as Record<string, string>).Accept === 'text/plain' ? new Response('chroxy server v9.8.7 (cli)') : jsonResponse(snapshot()),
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
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false')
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

  it.each([
    ['127.0.0.1', '[::1]'],
    ['[::1]', '127.0.0.1'],
  ])('warns when page host %s is connected to loopback listener %s', async (pageHost, otherHost) => {
    vi.stubGlobal('window', new Proxy(window, {
      get: (target, key) => key === 'location'
        ? new URL(`http://${pageHost}:3000/dashboard`)
        : Reflect.get(target, key),
    }))
    storeState = { wsUrl: `ws://${otherHost}:3000/ws` }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    const warning = screen.getByTestId('diagnostics-other-server')
    expect(warning.textContent).toContain('daemon that served this page')
    expect(warning.textContent).toContain(`${otherHost}:3000`)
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

describe('DiagnosticsSection — corrections (#6786)', () => {
  const reportText = 'chroxy server v9.8.7 (cli) — pid 1, node v22\nuptime: 5s\n'
  const textFetch = (textBody: string, status = 200) =>
    stubFetch(async (_input, init) =>
      (init?.headers as Record<string, string>).Accept === 'text/plain'
        ? new Response(textBody, { status })
        : jsonResponse(snapshot()),
    )

  it('does not copy an HTML 200 body and says the report was not in the expected form', async () => {
    const copyImpl = vi.fn(async (_text: string) => true)
    renderSection(textFetch('<html><body>proxy page</body></html>'), { copyImpl })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-copy-status')).toBeTruthy())
    expect(copyImpl).not.toHaveBeenCalled()
    expect(screen.getByTestId('diagnostics-copy-status').textContent).toContain('not in the expected form')
  })

  it('copies a text report that starts the way the daemon writes it', async () => {
    const copyImpl = vi.fn(async (_text: string) => true)
    renderSection(textFetch(reportText), { copyImpl })
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(copyImpl).toHaveBeenCalledTimes(1))
  })

  it('a 429 wait survives leaving the tab: a remount inside it reads nothing and shows the wait and the last report', async () => {
    vi.useFakeTimers()
    let n = 0
    const fetchImpl = stubFetch(async () => (n++ === 0 ? jsonResponse(snapshot()) : jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' })))
    const first = renderSection(fetchImpl)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // Refresh into the 429.
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    first.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })

    renderSection(fetchImpl)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('about 20 seconds')
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
    expect(screen.getByTestId('diagnostics-fetched').textContent).toContain('Showing the last report')

    // After the wait nothing reads by itself; one press reads once.
    await act(async () => { await vi.advanceTimersByTimeAsync(21000) })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false')
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('a remount outside a wait reads again, as before', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    const first = renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    first.unmount()
    renderSection(fetchImpl)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
  })

  it('cuts the daemon\'s error text and the log read-failure reason at about 200 characters', async () => {
    const long = 'x'.repeat(5000)
    renderSection(stubFetch(async () => jsonResponse({ error: long }, 502)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text.length < 600).toBe(true)
    expect(text.includes('…')).toBe(true)
    cleanup()

    const logs = { source: 'file', path: '/logs/chroxy.log', lines: [], error: long }
    renderSection(stubFetch(async () => jsonResponse(snapshot({ logs }))))
    await waitFor(() => expect(screen.getByTestId('diagnostics-log-error')).toBeTruthy())
    expect((screen.getByTestId('diagnostics-log-error').textContent ?? '').length < 600).toBe(true)
  })

  it('skips null and non-object items in sessions, pendingPermissions and rateLimiters', async () => {
    const goodSession = { ...snapshot().sessions[0]!, pendingPermissions: [null, 7, { requestId: 'r', tool: 'Bash', description: 'ok', ageMs: 1000 }] }
    const body = snapshot({
      sessions: [null, 'x', goodSession],
      rateLimiters: [null, { name: 'ws', mapSize: 1, maxEntries: 5 }],
    })
    renderSection(stubFetch(async () => jsonResponse(body)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-session-sess-1')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-sessions-title').textContent).toBe('Sessions (1)')
    expect(screen.getByTestId('diagnostics-pending-item-sess-1-0').textContent).toContain('Bash')
    expect(screen.getByTestId('diagnostics-limiter-ws')).toBeTruthy()
  })

  it('shows host and port only for a connected URL with credentials', async () => {
    const cred = ['user', 'secret'].join(':')
    storeState = { wsUrl: `wss://${cred}@other-host.example:9443/ws` }
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-other-server')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-other-server').textContent ?? ''
    expect(text).toContain('other-host.example:9443')
    expect(text.includes(cred)).toBe(false)
    expect(text.includes('secret')).toBe(false)
  })

  it('reads a wait of a minute or more in minutes', async () => {
    renderSection(stubFetch(async () => jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '3600' })))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('about 60 minutes')
    expect(text.includes('3600')).toBe(false)
  })

  it('keeps keyboard focus on a button pressed while the request runs, and ignores a press while unavailable', async () => {
    let release: (r: Response) => void = () => {}
    let n = 0
    const fetchImpl = stubFetch(() => (n++ === 0 ? Promise.resolve(jsonResponse(snapshot())) : new Promise<Response>((r) => { release = r })))
    renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    const refresh = screen.getByTestId('diagnostics-refresh')
    refresh.focus()
    fireEvent.click(refresh)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement === refresh).toBe(true)
    // A press while the request runs sends nothing.
    fireEvent.click(refresh)
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await act(async () => { release(jsonResponse(snapshot())) })
    await waitFor(() => expect(refresh.getAttribute('aria-disabled')).toBe('false'))
    expect(document.activeElement === refresh).toBe(true)
  })

  it('keeps focus on the pressed button through a rate-limit wait', async () => {
    let n = 0
    const fetchImpl = stubFetch(async () => (n++ === 0 ? jsonResponse(snapshot()) : jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' })))
    renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    const refresh = screen.getByTestId('diagnostics-refresh')
    refresh.focus()
    fireEvent.click(refresh)
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement === refresh).toBe(true)
    fireEvent.click(refresh)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('judges last activity at the time of the read, so a later clock does not move it, and flags a future timestamp', async () => {
    let clock = NOW
    const future = { ...snapshot().sessions[0]!, id: 'sess-future', lastActivityAt: NOW + 3600_000 }
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot({ sessions: [snapshot().sessions[0]!, future] })))
    const { rerender } = render(
      <DiagnosticsSection fetchImpl={fetchImpl as unknown as typeof fetch} getToken={() => TOKEN} now={() => clock} />,
    )
    await waitFor(() => expect(screen.getByTestId('diagnostics-session-sess-1')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-session-sess-1').textContent).toContain('3m 0s before the read')
    clock = NOW + 10 * 60_000
    rerender(<DiagnosticsSection fetchImpl={fetchImpl as unknown as typeof fetch} getToken={() => TOKEN} now={() => clock} />)
    expect(screen.getByTestId('diagnostics-session-sess-1').textContent).toContain('3m 0s before the read')
    expect(screen.getByTestId('diagnostics-session-sess-1').textContent?.includes('13m')).toBe(false)
    expect(screen.getByTestId('diagnostics-session-sess-future').textContent).toContain('later than this browser')
    expect(screen.getByTestId('diagnostics-session-sess-future').textContent?.includes('just now')).toBe(false)
  })

  it('announces the fetch time in a polite live region', async () => {
    renderSection(stubFetch(async () => jsonResponse(snapshot())))
    await waitFor(() => expect(screen.getByTestId('diagnostics-fetched')).toBeTruthy())
    expect(screen.getByTestId('diagnostics-fetched').getAttribute('role')).toBe('status')
  })

  it('releases the busy guard when reading the token throws, so Refresh works afterwards', async () => {
    let calls = 0
    const getToken = () => {
      if (calls++ === 0) throw new Error('storage unavailable')
      return TOKEN
    }
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl, { getToken })
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    expect(fetchImpl).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
  })

  it('caps a restored wait at the fresh maximum: a holder end a day ahead shows 60 minutes and comes back after it', async () => {
    vi.useFakeTimers()
    // Wait of 24 h recorded by a clock that later moved back.
    const first = renderSection(stubFetch(async () => jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '3600' })))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    first.unmount()
    vi.setSystemTime(Date.now() - 23 * 3600_000)
    const fetchImpl = stubFetch(async () => jsonResponse(snapshot()))
    renderSection(fetchImpl)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchImpl).not.toHaveBeenCalled()
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text).toContain('about 60 minutes')
    expect(text.includes('1440')).toBe(false)
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
    await act(async () => { await vi.advanceTimersByTimeAsync(3601_000) })
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('false')
  })

  it('records a 429 that lands after the tab closed: a return reads nothing and shows the wait', async () => {
    let release: (r: Response) => void = () => {}
    let n = 0
    const fetchImpl = stubFetch(() => (n++ === 0 ? Promise.resolve(jsonResponse(snapshot())) : new Promise<Response>((r) => { release = r })))
    const first = renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-refresh'))
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    first.unmount()
    await act(async () => { release(jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' })); await Promise.resolve() })
    renderSection(fetchImpl)
    await act(async () => { await Promise.resolve() })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('Refresh works again in about')
    expect(screen.getByTestId('diagnostics-refresh').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
  })

  it('records a 429 to Copy report that lands after the tab closed', async () => {
    let release: (r: Response) => void = () => {}
    const fetchImpl = stubFetch((_input, init) =>
      (init?.headers as Record<string, string>).Accept === 'text/plain'
        ? new Promise<Response>((r) => { release = r })
        : Promise.resolve(jsonResponse(snapshot())),
    )
    const first = renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
    fireEvent.click(screen.getByTestId('diagnostics-copy'))
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))
    first.unmount()
    await act(async () => { release(jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' })); await Promise.resolve() })
    renderSection(fetchImpl)
    await act(async () => { await Promise.resolve() })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('Refresh works again in about')
    expect(screen.getByTestId('diagnostics-copy').getAttribute('aria-disabled')).toBe('true')
  })

  it('keeps a report that lands after the tab closed, and shows it on a return inside a later wait', async () => {
    let release: (r: Response) => void = () => {}
    let n = 0
    const fetchImpl = stubFetch(() => {
      n++
      if (n === 1) return new Promise<Response>((r) => { release = r })
      return Promise.resolve(jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' }))
    })
    const a = renderSection(fetchImpl)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    a.unmount()
    await act(async () => { release(jsonResponse(snapshot())); await Promise.resolve() })
    // The next visit reads and is rate limited ...
    const b = renderSection(fetchImpl)
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    b.unmount()
    // ... and the one after it, inside the wait, still has the report that landed late.
    renderSection(fetchImpl)
    await act(async () => { await Promise.resolve() })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
    expect(screen.getByTestId('diagnostics-fetched').textContent).toContain('Showing the last report')
  })

  it('cuts text on a code point boundary: no lone surrogate before the ellipsis', async () => {
    const tricky = 'a'.repeat(198) + '\u{1F600}' + 'b'.repeat(10)
    renderSection(stubFetch(async () => jsonResponse({ error: tricky }, 502)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false)
    expect(text.includes('a'.repeat(198) + '\u2026')).toBe(true)
  })

  it('adds no ellipsis to text of 200 characters or fewer', async () => {
    const exact = 'c'.repeat(200)
    renderSection(stubFetch(async () => jsonResponse({ error: exact }, 502)))
    await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
    const text = screen.getByTestId('diagnostics-error').textContent ?? ''
    expect(text.includes(exact)).toBe(true)
    expect(text.includes('c\u2026')).toBe(false)
  })

  describe('opening read fails on a fresh mount (correction 3)', () => {
    const FETCHED = NOW - 90_000
    // A report landed earlier in this page load: read it once, then close the tab.
    async function seedAndClose() {
      const first = render(
        <DiagnosticsSection fetchImpl={(async () => jsonResponse(snapshot())) as unknown as typeof fetch} getToken={() => TOKEN} now={() => FETCHED} />,
      )
      await waitFor(() => expect(screen.getByTestId('diagnostics-version')).toBeTruthy())
      first.unmount()
    }

    it('(a) a 429 on the opening read keeps the earlier report under the wait sentence, fetched time shown', async () => {
      await seedAndClose()
      const fetchImpl = stubFetch(async () => jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' }))
      renderSection(fetchImpl)
      await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('diagnostics-error').textContent).toContain('about 30 seconds')
      expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
      const line = screen.getByTestId('diagnostics-fetched').textContent ?? ''
      expect(line).toContain('Showing the last report, fetched at')
      expect(line).toContain(new Date(FETCHED).toLocaleTimeString())
    })

    it('(b) a 502 on the opening read keeps the earlier report too', async () => {
      await seedAndClose()
      const fetchImpl = stubFetch(async () => jsonResponse({ error: 'bad gateway' }, 502))
      renderSection(fetchImpl)
      await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('diagnostics-error').textContent).toContain('HTTP 502')
      expect(screen.getByTestId('diagnostics-version').textContent).toBe('9.8.7')
      expect(screen.getByTestId('diagnostics-fetched').textContent).toContain('Showing the last report')
    })

    it('(c) control: with nothing held, a 429 on the opening read shows the wait and no report', async () => {
      const fetchImpl = stubFetch(async () => jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' }))
      renderSection(fetchImpl)
      await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
      expect(screen.queryByTestId('diagnostics-version')).toBeNull()
      expect(screen.queryByTestId('diagnostics-fetched')).toBeNull()
    })

    it('(d) a report that landed after the tab closed is the one shown when the next opening read gets a 429', async () => {
      let release: (r: Response) => void = () => {}
      let n = 0
      let clock = NOW
      const fetchImpl = stubFetch(() => {
        n++
        if (n === 1) return new Promise<Response>((r) => { release = r })
        return Promise.resolve(jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' }))
      })
      const a = render(<DiagnosticsSection fetchImpl={fetchImpl as unknown as typeof fetch} getToken={() => TOKEN} now={() => clock} />)
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
      a.unmount()
      clock = NOW + 3000
      await act(async () => { release(jsonResponse(snapshot({ server: { ...snapshot().server, version: '4.5.6' } }))); await Promise.resolve() })
      clock = NOW + 60_000
      render(<DiagnosticsSection fetchImpl={fetchImpl as unknown as typeof fetch} getToken={() => TOKEN} now={() => clock} />)
      await waitFor(() => expect(screen.getByTestId('diagnostics-error')).toBeTruthy())
      expect(screen.getByTestId('diagnostics-version').textContent).toBe('4.5.6')
      expect(screen.getByTestId('diagnostics-fetched').textContent).toContain(new Date(NOW + 3000).toLocaleTimeString())
    })

    it('a successful Copy report clears the "works again now" sentence left by an earlier 429', async () => {
      vi.useFakeTimers()
      let n = 0
      const fetchImpl = stubFetch(async (_input, init) => {
        if ((init?.headers as Record<string, string>).Accept === 'text/plain') return new Response('chroxy server v9.8.7 (cli)')
        return n++ === 0 ? jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '5' }) : jsonResponse(snapshot())
      })
      renderSection(fetchImpl, { copyImpl: vi.fn(async (_text: string) => true) })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
      expect(screen.getByTestId('diagnostics-error').textContent).toContain('works again now')
      fireEvent.click(screen.getByTestId('diagnostics-copy'))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(screen.getByTestId('diagnostics-copy-status').textContent).toContain('copied')
      expect(screen.queryByTestId('diagnostics-error')).toBeNull()
    })
  })
})
