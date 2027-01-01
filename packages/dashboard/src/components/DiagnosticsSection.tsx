/**
 * DiagnosticsSection (#6786) — the Control Room "Diagnostics" tab.
 *
 * Renders the daemon's own runtime snapshot, `GET /diagnostics`, so a hung
 * session can be triaged without `curl` and a token in a terminal: which session
 * is busy, which permission is pending and for how long, whether the result
 * timeout is paused, the rate limiters, the counters and the log tail. The field
 * names and what they mean are the ones docs/troubleshooting.md section 0 uses.
 *
 * Data flow. This is an HTTP route, not a WS survey, so the tab does not use the
 * Control Room's store-backed survey flow. It is built the way PoolStatsPanel,
 * SnapshotsPanel and PagesPanel are: a relative fetch with the page's bearer
 * token, `fetchImpl` / `getToken` injectable for tests. It fetches once when the
 * tab opens and again on Refresh. There is NO polling timer: the route is
 * rate-limited per address and a tab left open must not spend that budget.
 *
 * Copy report fetches the same route with `Accept: text/plain` and puts the
 * server's own text on the clipboard, which is the block the troubleshooting
 * guide asks bug reporters to paste.
 *
 * Which daemon. Like the sibling panels, the fetch goes to the daemon that served
 * this page. When the dashboard is connected to a different server (server
 * registry, direct connection) the tab says so in words instead of silently
 * reporting the page's own daemon.
 *
 * Nothing sensitive is added: the token is only ever placed in the Authorization
 * header, never rendered or put in a URL; the route itself leaves tool inputs
 * out; every value, including each log line, is rendered as a text node.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getAuthToken } from '../utils/auth'
import { writeText } from '../utils/clipboard'
import { isOwnDaemonUrl } from '../utils/daemon-origin'
import { useConnectionStore } from '../store/connection'

/**
 * The default fetch, allocated ONCE at module scope so its identity is stable
 * across renders (#7466: an inline fallback re-fires a mount effect forever).
 */
const WINDOW_FETCH: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) =>
  window.fetch(input, init)

const DIAGNOSTICS_PATH = '/diagnostics'

/** Fallback wait when a 429 names none: the diagnostics limiter's window is one minute. */
const DEFAULT_RETRY_SECONDS = 60
const MAX_RETRY_SECONDS = 3600

export interface DiagnosticsPendingPermission {
  requestId?: string | null
  tool?: string | null
  description?: string | null
  createdAt?: number | null
  ageMs?: number | null
}

export interface DiagnosticsSession {
  id: string
  name?: string | null
  provider?: string | null
  cwd?: string | null
  isBusy?: boolean
  permissionMode?: string | null
  resultTimeoutPaused?: boolean
  permissionPauseCount?: number
  pendingPermissions?: DiagnosticsPendingPermission[]
  lastActivityAt?: number | null
}

export interface DiagnosticsRateLimiter {
  name?: string
  evictionCount?: number
  mapSize?: number
  maxEntries?: number
  evictionsInWindow?: number
  evictionWindowMs?: number
  evictionWindowSaturated?: boolean
}

export interface DiagnosticsLogs {
  source?: string
  path?: string | null
  lines?: string[]
  note?: string
  error?: string
}

export interface DiagnosticsSnapshot {
  server: {
    version?: string | null
    mode?: string | null
    uptime?: number
    pid?: number
    nodeVersion?: string
    memory?: { rss?: number; heapUsed?: number; heapTotal?: number }
  }
  clients: { connected?: number; authenticated?: number }
  counters?: Record<string, number>
  rateLimiters?: DiagnosticsRateLimiter[]
  sessions: DiagnosticsSession[]
  logs: DiagnosticsLogs
}

interface DiagnosticsSectionProps {
  /** Override the fetch impl. Tests inject a stub; production gets window.fetch. */
  fetchImpl?: typeof fetch
  /** Override the auth-token resolver. Tests pass a fixed string. */
  getToken?: () => string | null
  /** Override the clipboard writer. Tests inject a spy; production gets writeText. */
  copyImpl?: (text: string) => Promise<boolean>
  /** Injectable clock (epoch ms) for ages and the retry wait. */
  now?: () => number
}

/** Why a request did not produce a report, in a sentence that says what to do. */
interface Failure {
  message: string
  /** Set for a 429: seconds until the route accepts a request again. */
  retrySeconds?: number
}

type FetchResult<T> = { ok: true; value: T } | { ok: false; failure: Failure }

/**
 * State that must outlive this component: the Control Room unmounts a tab's body
 * when another tab opens, and a rate-limit wait (and the last good report) must
 * survive that, or coming back inside the wait would spend a request the daemon
 * just said to hold back.
 *
 * It needs no key: one page load talks to one daemon with one token (the fetch
 * is relative to the page and the token is bound to the page load), and
 * whatever is shown from it is always labelled with its fetch time.
 */
const holder: {
  blockedUntil: number | null
  report: DiagnosticsSnapshot | null
  fetchedAt: number | null
} = { blockedUntil: null, report: null, fetchedAt: null }

/** Record the end of a rate-limit wait, whether or not the tab is still open. */
function recordWait(seconds: number): void {
  holder.blockedUntil = Date.now() + seconds * 1000
}

/** Tests only: forget the wait and the last report between tests. */
export function resetDiagnosticsHolderForTests(): void {
  holder.blockedUntil = null
  holder.report = null
  holder.fetchedAt = null
}

/** Longest daemon-written text put into one of our sentences. */
const MAX_DAEMON_TEXT = 200

function clip(text: string): string {
  if (text.length <= MAX_DAEMON_TEXT) return text
  let cut = text.slice(0, MAX_DAEMON_TEXT - 1)
  // utf16Prefix only protects valid pairs. Diagnostics also drops a lone
  // high surrogate at the cut in malformed daemon text, before trimming.
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

/** The first words of the daemon's text report (`formatDiagnosticsText`). */
const TEXT_REPORT_PREFIX = 'chroxy server v'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The shape the rest of the component relies on; anything else is "not the expected form". */
function isSnapshot(value: unknown): value is DiagnosticsSnapshot {
  if (!isRecord(value)) return false
  return (
    isRecord(value.server) &&
    isRecord(value.clients) &&
    Array.isArray(value.sessions) &&
    isRecord(value.logs)
  )
}

/** The object elements of an array; a null or non-object element is skipped, not dereferenced. */
function recordsOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter(isRecord) as unknown as T[]) : []
}

function formatBytes(n: number | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'unknown'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Seconds as `2d 3h`, `1h 4m`, `5m 12s` or `9s`. */
function formatDuration(totalSeconds: number | undefined): string {
  if (typeof totalSeconds !== 'number' || !Number.isFinite(totalSeconds) || totalSeconds < 0) return 'unknown'
  const s = Math.floor(totalSeconds)
  const days = Math.floor(s / 86400)
  const hours = Math.floor((s % 86400) / 3600)
  const minutes = Math.floor((s % 3600) / 60)
  const seconds = s % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

function formatAgeMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'unknown'
  return formatDuration(ms / 1000)
}

/** Age of `at` against the time of the read (not the time of this render). */
function formatLastActivity(at: number | null | undefined, readMs: number): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) return 'No activity recorded'
  const delta = readMs - at
  if (delta < -5000) return 'later than this browser\u2019s clock at the read'
  if (delta < 5000) return 'at the time of the read'
  return `${formatDuration(delta / 1000)} before the read`
}

function safeIso(ms: number | null | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

/** `host[:port]` of a URL, or null. Never the path or query, which can carry a token. */
function hostOf(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    return new URL(raw).host || null
  } catch {
    return null
  }
}

function pageOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : ''
}

/** Seconds to wait from a 429: the Retry-After header, else the body, else one minute. */
function retrySecondsFrom(res: Response, body: unknown): number {
  const header = res.headers?.get?.('Retry-After')
  if (header != null && /^\d+$/.test(header.trim())) {
    return clampSeconds(parseInt(header.trim(), 10))
  }
  if (isRecord(body) && typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs)) {
    return clampSeconds(Math.ceil(body.retryAfterMs / 1000))
  }
  return DEFAULT_RETRY_SECONDS
}

function clampSeconds(n: number): number {
  return Math.min(Math.max(n, 1), MAX_RETRY_SECONDS)
}

function rateLimitedMessage(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  const wait = seconds >= 60 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${seconds} second${seconds === 1 ? '' : 's'}`
  return `The daemon limits how often this report can be read, and that limit was reached. Refresh works again in about ${wait}.`
}

/** What a rate-limit failure says once the wait is over. */
const RATE_LIMIT_OVER_MESSAGE = 'The daemon limited the last request. Refresh works again now.'

/** Map a non-200 answer to a sentence that says what happened and what to do. */
async function failureFromResponse(res: Response, hadToken: boolean): Promise<Failure> {
  const body: unknown = await res.json().catch(() => null)
  const serverError = isRecord(body) && typeof body.error === 'string' ? clip(body.error) : null

  if (res.status === 429) {
    const seconds = retrySecondsFrom(res, body)
    return { message: rateLimitedMessage(seconds), retrySeconds: seconds }
  }
  if (serverError === 'session_scoped_token') {
    return {
      message:
        'This token is limited to one session, so the daemon will not share host-wide diagnostics with it (session_scoped_token). Open the dashboard with the host’s own token, or run the curl command from the troubleshooting guide on the host.',
    }
  }
  if (res.status === 401 || res.status === 403) {
    return {
      message: hadToken
        ? `The daemon refused this page’s token${serverError ? ` (${serverError})` : ''}. The token may be stale: reload the dashboard from the daemon’s own link, or pair again, then press Refresh.`
        : `This page has no token to send and the daemon requires one${serverError ? ` (${serverError})` : ''}. Reload the dashboard from the daemon’s own link, then press Refresh.`,
    }
  }
  return {
    message: `The daemon answered with HTTP ${res.status}${serverError ? ` (${serverError})` : ''} instead of a report. Press Refresh to try again; if it keeps happening, read the daemon’s log on the host.`,
  }
}

function unreachableFailure(): Failure {
  const origin = pageOrigin()
  return {
    message: `Could not reach the daemon${origin ? ` at ${origin}` : ''}. Check that it is running and that this page still has a network connection, then press Refresh.`,
  }
}

function unexpectedShapeFailure(): Failure {
  return {
    message:
      'The daemon answered, but the report was not in the expected form. This dashboard and the daemon may be different versions: update them to match, then press Refresh.',
  }
}

function SectionTitle({ id, children }: { id: string; children: string }) {
  return (
    <h2 className="cr-subtitle" id={id} data-testid={`${id}-title`}>
      {children}
    </h2>
  )
}

function KeyValueRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <tr>
      <th scope="row" className="cr-diag-key">{label}</th>
      <td className="cr-mono" data-testid={testId}>{value}</td>
    </tr>
  )
}

function PendingPermissionList({ session }: { session: DiagnosticsSession }) {
  const pending = recordsOf<DiagnosticsPendingPermission>(session.pendingPermissions)
  if (pending.length === 0) return <span className="cr-dim">None</span>
  return (
    <ul className="cr-diag-pending" data-testid={`diagnostics-pending-${session.id}`}>
      {pending.map((p, i) => (
        <li key={p.requestId ?? i} data-testid={`diagnostics-pending-item-${session.id}-${i}`}>
          <b>{p.tool ?? 'Unknown tool'}</b>
          {p.description ? <> — {p.description}</> : null}
          <div className="cr-dim">waiting {formatAgeMs(p.ageMs)}</div>
        </li>
      ))}
    </ul>
  )
}

function ResultTimeout({ session }: { session: DiagnosticsSession }) {
  const count = typeof session.permissionPauseCount === 'number' ? session.permissionPauseCount : 0
  const pendingCount = recordsOf<DiagnosticsPendingPermission>(session.pendingPermissions).length
  if (!session.resultTimeoutPaused && count === 0) {
    return <span data-testid={`diagnostics-timeout-${session.id}`}>Running</span>
  }
  // The guide: the pause count should equal the pending-permission count. A pause
  // with nothing pending is a leaked timer, the one thing worth a bug report.
  const leaked = count > 0 && pendingCount === 0
  return (
    <span data-testid={`diagnostics-timeout-${session.id}`} className={leaked ? 'cr-warn' : undefined}>
      Paused ({count} holding it)
      {leaked ? <div>No permission is pending, so the timer may have leaked. Capture this report before restarting.</div> : null}
    </span>
  )
}

function SessionRow({ session, nowMs }: { session: DiagnosticsSession; nowMs: number }) {
  return (
    <tr data-testid={`diagnostics-session-${session.id}`}>
      <td>
        <b data-testid={`diagnostics-session-name-${session.id}`}>{session.name ?? '(unnamed)'}</b>
        <div className="cr-dim cr-mono cr-branch">{session.id}</div>
      </td>
      <td>{session.provider ?? 'unknown'}</td>
      <td className="cr-mono cr-diag-cwd">{session.cwd ?? 'unknown'}</td>
      <td>
        {session.isBusy ? (
          <span className="cr-warn" data-testid={`diagnostics-state-${session.id}`}>Busy</span>
        ) : (
          <span className="cr-ok" data-testid={`diagnostics-state-${session.id}`}>Idle</span>
        )}
      </td>
      <td>{session.permissionMode ?? 'unknown'}</td>
      <td><PendingPermissionList session={session} /></td>
      <td><ResultTimeout session={session} /></td>
      <td title={safeIso(session.lastActivityAt)}>{formatLastActivity(session.lastActivityAt, nowMs)}</td>
    </tr>
  )
}

function LogTail({ logs }: { logs: DiagnosticsLogs }) {
  const lines = Array.isArray(logs.lines) ? logs.lines.filter((l): l is string => typeof l === 'string') : []
  if (logs.source === 'disabled') {
    return (
      <p className="cr-dim" data-testid="diagnostics-log-disabled">
        File logging is off, so there is no log to show. Restart the daemon with CHROXY_LOG_LEVEL=debug (or set logLevel and logDir in its config), then reproduce the problem.
      </p>
    )
  }
  if (logs.error) {
    return (
      <p className="cr-warn" data-testid="diagnostics-log-error" role="alert">
        Reading the log file failed: {clip(String(logs.error))}
        {logs.path ? <span className="cr-dim cr-mono"> ({logs.path})</span> : null}
      </p>
    )
  }
  if (logs.note && lines.length === 0) {
    return (
      <p className="cr-dim" data-testid="diagnostics-log-note">
        The log file is not written yet{logs.path ? <> (<span className="cr-mono">{logs.path}</span>)</> : null}. It appears once the daemon logs something.
      </p>
    )
  }
  if (lines.length === 0) {
    return (
      <p className="cr-dim" data-testid="diagnostics-log-empty">
        The log file has no lines in the window that was read.
      </p>
    )
  }
  return (
    <>
      <p className="cr-dim" data-testid="diagnostics-log-source">
        Last {lines.length} line{lines.length === 1 ? '' : 's'}{logs.path ? <> of <span className="cr-mono">{logs.path}</span></> : null}.
      </p>
      <pre className="cr-diag-log" tabIndex={0} aria-label="Log tail" data-testid="diagnostics-log-lines">
        {lines.join('\n')}
      </pre>
    </>
  )
}

export function DiagnosticsSection({ fetchImpl, getToken, copyImpl, now = Date.now }: DiagnosticsSectionProps = {}) {
  const connectedWsUrl = useConnectionStore((s) => s.wsUrl)

  const [report, setReport] = useState<DiagnosticsSnapshot | null>(null)
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [failure, setFailure] = useState<Failure | null>(null)
  // True while the daemon's rate limit still applies. Cleared by ONE timeout that
  // re-enables the buttons; that timeout never fetches.
  const [blockedSeconds, setBlockedSeconds] = useState<number | null>(null)
  const [copying, setCopying] = useState<boolean>(false)
  const [copyStatus, setCopyStatus] = useState<{ ok: boolean; text: string; rateLimited?: boolean } | null>(null)

  const resolvedFetch = fetchImpl ?? WINDOW_FETCH
  const resolvedGetToken = getToken ?? getAuthToken
  const resolvedCopy = copyImpl ?? writeText

  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  const blockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const armBlock = useCallback((seconds: number) => {
    if (blockTimerRef.current) clearTimeout(blockTimerRef.current)
    setBlockedSeconds(seconds)
    blockTimerRef.current = setTimeout(() => {
      blockTimerRef.current = null
      if (!mountedRef.current) return
      setBlockedSeconds(null)
      // The wait is over: stop telling the reader to wait.
      setFailure((f) => (f && f.retrySeconds !== undefined ? { message: RATE_LIMIT_OVER_MESSAGE } : f))
      setCopyStatus((c) => (c && c.rateLimited ? { ok: false, text: `Could not fetch the text report. ${RATE_LIMIT_OVER_MESSAGE}` } : c))
    }, seconds * 1000)
  }, [])


  /** One GET of the route in the requested form, mapped to a value or a failure. */
  const request = useCallback(
    async <T,>(accept: 'application/json' | 'text/plain', read: (res: Response) => Promise<T | null>): Promise<FetchResult<T>> => {
      const token = resolvedGetToken()
      const headers: Record<string, string> = { Accept: accept }
      if (token) headers.Authorization = `Bearer ${token}`
      let res: Response
      try {
        res = await resolvedFetch(DIAGNOSTICS_PATH, { headers })
      } catch {
        return { ok: false, failure: unreachableFailure() }
      }
      if (!res.ok) {
        return { ok: false, failure: await failureFromResponse(res, !!token) }
      }
      let value: T | null = null
      try {
        value = await read(res)
      } catch {
        value = null
      }
      if (value === null) return { ok: false, failure: unexpectedShapeFailure() }
      return { ok: true, value }
    },
    [resolvedFetch, resolvedGetToken],
  )

  const load = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = true
    setLoading(true)
    setFailure(null)
    setCopyStatus(null)
    let result: FetchResult<DiagnosticsSnapshot>
    try {
      result = await request<DiagnosticsSnapshot>('application/json', async (res) => {
        const body: unknown = await res.json()
        return isSnapshot(body) ? body : null
      })
    } catch {
      result = { ok: false, failure: unreachableFailure() }
    } finally {
      busyRef.current = false
    }
    // Record what the daemon answered even when the tab was closed meanwhile,
    // so a return inside the wait neither reads again nor loses the report.
    const at = now()
    if (result.ok) {
      holder.report = result.value
      holder.fetchedAt = at
    } else if (result.failure.retrySeconds !== undefined) {
      recordWait(result.failure.retrySeconds)
    }
    if (!mountedRef.current) return
    if (result.ok) {
      setReport(result.value)
      setFetchedAt(at)
    } else {
      setFailure(result.failure)
      // Whatever the failure, the last good report stays on screen under it
      // (labelled with its fetch time): on a mounted tab it is already there, and
      // on a fresh mount it comes from the holder.
      setReport((prev) => prev ?? holder.report)
      setFetchedAt((prev) => prev ?? holder.fetchedAt)
      if (result.failure.retrySeconds !== undefined) armBlock(result.failure.retrySeconds)
    }
    setLoading(false)
  }, [request, armBlock, now])

  const copyReport = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = true
    setCopying(true)
    setCopyStatus(null)
    let result: FetchResult<string>
    try {
      result = await request<string>('text/plain', async (res) => {
        const text = await res.text()
        // Only the daemon's own report is copied: an HTML page from a proxy
        // or an older daemon is not.
        return text.startsWith(TEXT_REPORT_PREFIX) ? text : null
      })
    } catch {
      result = { ok: false, failure: unreachableFailure() }
    } finally {
      busyRef.current = false
    }
    let status: { ok: boolean; text: string; rateLimited?: boolean }
    if (result.ok) {
      // A read that worked ends the "wait is over" sentence of an earlier 429.
      setFailure((f) => (f && f.message === RATE_LIMIT_OVER_MESSAGE ? null : f))
    }
    if (!result.ok) {
      status = { ok: false, text: `Could not fetch the text report. ${result.failure.message}`, rateLimited: result.failure.retrySeconds !== undefined }
      if (result.failure.retrySeconds !== undefined) {
        recordWait(result.failure.retrySeconds)
        if (mountedRef.current) armBlock(result.failure.retrySeconds)
      }
    } else {
      const copied = await resolvedCopy(result.value).catch(() => false)
      status = copied
        ? { ok: true, text: 'Report copied to the clipboard.' }
        : { ok: false, text: 'Could not copy: the browser refused clipboard access. Use the curl command in the troubleshooting guide, or try again from a secure (https or localhost) page.' }
    }
    if (!mountedRef.current) return
    setCopyStatus(status)
    setCopying(false)
  }, [request, resolvedCopy, armBlock])

  // The mount effect has no dependencies so a changing `fetchImpl` / `now` prop
  // can never tear down the rate-limit timer; it calls the latest `load`.
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    mountedRef.current = true
    let remainingMs = holder.blockedUntil === null ? 0 : holder.blockedUntil - Date.now()
    if (remainingMs > MAX_RETRY_SECONDS * 1000) {
      // A clock that moved back inside the wait: never wait longer than a fresh
      // 429 could ask for.
      remainingMs = MAX_RETRY_SECONDS * 1000
      holder.blockedUntil = Date.now() + remainingMs
    }
    if (remainingMs > 0) {
      // Back inside a rate-limit wait: show it, with the last good report, and
      // read nothing. Only a press of Refresh after the wait reads again.
      const seconds = Math.ceil(remainingMs / 1000)
      setReport(holder.report)
      setFetchedAt(holder.fetchedAt)
      setFailure({ message: rateLimitedMessage(seconds), retrySeconds: seconds })
      setLoading(false)
      armBlock(seconds)
    } else {
      holder.blockedUntil = null
      // StrictMode re-runs this effect once in dev; load ignores a call made
      // while a request is in flight, so that does not spend a second request of
      // the route's per-address budget.
      void loadRef.current()
    }
    return () => {
      mountedRef.current = false
      if (blockTimerRef.current) {
        clearTimeout(blockTimerRef.current)
        blockTimerRef.current = null
      }
    }
  }, [])

  // Ages are judged at the time of the read, so unrelated re-renders do not move them.
  const nowMs = fetchedAt ?? now()
  const working = loading || copying
  const blocked = blockedSeconds !== null
  const disabledReason = blockedSeconds !== null
    ? rateLimitedMessage(blockedSeconds)
    : working
      ? loading ? 'Fetching the report from the daemon.' : 'Fetching the text report from the daemon.'
      : null
  const buttonsDisabled = working || blocked
  const reasonId = 'diagnostics-disabled-reason'

  const sessions = recordsOf<DiagnosticsSession>(report?.sessions).filter((x) => typeof x.id === 'string')
  const limiters = recordsOf<DiagnosticsRateLimiter>(report?.rateLimiters)

  const pageHost = hostOf(pageOrigin())
  const connectedHost = hostOf(connectedWsUrl ?? null)
  const otherServer = !!connectedWsUrl && !isOwnDaemonUrl(connectedWsUrl)

  return (
    <div className="cr-section cr-diag" data-testid="diagnostics-section">
      <header className="cr-header">
        <div className="cr-eyebrow">host · diagnostics</div>
        <div className="cr-titlerow cr-diag-titlerow">
          <h1 className="cr-title">Diagnostics</h1>
          <div className="cr-diag-actions">
            <button
              type="button"
              className="cr-refresh cr-diag-button"
              data-testid="diagnostics-refresh"
              onClick={() => { if (!buttonsDisabled) void load() }}
              aria-disabled={buttonsDisabled}
              aria-busy={loading}
              aria-describedby={disabledReason ? reasonId : undefined}
            >
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="cr-refresh cr-diag-button"
              data-testid="diagnostics-copy"
              onClick={() => { if (!buttonsDisabled) void copyReport() }}
              aria-disabled={buttonsDisabled}
              aria-describedby={disabledReason ? reasonId : undefined}
            >
              {copying ? 'Copying…' : 'Copy report'}
            </button>
          </div>
        </div>
        <p className="cr-sub" data-testid="diagnostics-sub">
          The daemon&rsquo;s own view of its sessions, pending permissions, rate limiters and log. Read-only. It is fetched when this tab opens and when you press Refresh, and does not update by itself. Copy report puts the same text on the clipboard that the troubleshooting guide asks you to paste into a bug report.
        </p>
        {disabledReason && (
          <p className="cr-dim" id={reasonId} data-testid="diagnostics-disabled-reason">
            {disabledReason}
          </p>
        )}
        {copyStatus && (
          <p
            className={copyStatus.ok ? 'cr-ok' : 'cr-warn'}
            data-testid="diagnostics-copy-status"
            role="status"
          >
            {copyStatus.text}
          </p>
        )}
        {otherServer && (
          <p className="cr-callout" data-testid="diagnostics-other-server">
            <b>This report is for the daemon that served this page{pageHost ? ` (${pageHost})` : ''}</b>, not for the server this dashboard is connected to{connectedHost ? ` (${connectedHost})` : ''}. To read the other server&rsquo;s diagnostics, open that server&rsquo;s own dashboard.
          </p>
        )}
        {failure && (
          <p className="cr-callout cr-callout-bad" data-testid="diagnostics-error" role="alert">
            {failure.message}
          </p>
        )}
        {fetchedAt !== null && (
          <p className="cr-generated" data-testid="diagnostics-fetched" role="status">
            {failure ? 'Showing the last report, fetched' : 'Fetched'} at {new Date(fetchedAt).toLocaleTimeString()}
          </p>
        )}
      </header>

      {!report && !failure && (
        <div className="cr-empty" data-testid="diagnostics-loading">
          <span>Fetching the diagnostics report…</span>
        </div>
      )}

      {report && (
        <>
          <section className="cr-table-wrap" aria-labelledby="diagnostics-server">
            <SectionTitle id="diagnostics-server">Server</SectionTitle>
            <table className="cr-table" data-testid="diagnostics-server-table">
              <tbody>
                <KeyValueRow label="Version" value={report.server.version ?? 'unknown'} testId="diagnostics-version" />
                <KeyValueRow label="Mode" value={report.server.mode ?? 'unknown'} testId="diagnostics-mode" />
                <KeyValueRow label="Uptime" value={formatDuration(report.server.uptime)} testId="diagnostics-uptime" />
                <KeyValueRow label="Process id" value={typeof report.server.pid === 'number' ? String(report.server.pid) : 'unknown'} testId="diagnostics-pid" />
                <KeyValueRow label="Node version" value={report.server.nodeVersion ?? 'unknown'} testId="diagnostics-node" />
                <KeyValueRow label="Memory in use (rss)" value={formatBytes(report.server.memory?.rss)} testId="diagnostics-memory-rss" />
                <KeyValueRow
                  label="Heap used / total"
                  value={`${formatBytes(report.server.memory?.heapUsed)} / ${formatBytes(report.server.memory?.heapTotal)}`}
                  testId="diagnostics-memory-heap"
                />
              </tbody>
            </table>
          </section>

          <section className="cr-table-wrap" aria-labelledby="diagnostics-clients">
            <SectionTitle id="diagnostics-clients">Clients</SectionTitle>
            <table className="cr-table" data-testid="diagnostics-clients-table">
              <tbody>
                <KeyValueRow label="Connected" value={String(report.clients.connected ?? 0)} testId="diagnostics-clients-connected" />
                <KeyValueRow label="Authenticated" value={String(report.clients.authenticated ?? 0)} testId="diagnostics-clients-authenticated" />
              </tbody>
            </table>
          </section>

          <section className="cr-table-wrap" aria-labelledby="diagnostics-sessions">
            <SectionTitle id="diagnostics-sessions">{`Sessions (${sessions.length})`}</SectionTitle>
            {sessions.length === 0 ? (
              <p className="cr-dim cr-diag-note" data-testid="diagnostics-no-sessions">
                The daemon has no sessions right now.
              </p>
            ) : (
              <table className="cr-table" data-testid="diagnostics-sessions-table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Provider</th>
                    <th>Working directory</th>
                    <th>State</th>
                    <th>Permission mode</th>
                    <th>Pending permissions</th>
                    <th>Result timeout</th>
                    <th>Last activity (at the read)</th>
                  </tr>
                </thead>
                <tbody>
                  {sessions.map((s) => (
                    <SessionRow key={s.id} session={s} nowMs={nowMs} />
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="cr-table-wrap" aria-labelledby="diagnostics-limiters">
            <SectionTitle id="diagnostics-limiters">Rate limiters</SectionTitle>
            {limiters.length > 0 ? (
              <>
                <p className="cr-dim cr-diag-note">
                  Evictions are entries a limiter dropped to stay within its cap. A non-zero count in the recent window means it is happening now.
                </p>
                <table className="cr-table" data-testid="diagnostics-limiters-table">
                  <thead>
                    <tr>
                      <th>Limiter</th>
                      <th>Entries held</th>
                      <th>Evicted since start</th>
                      <th>Evicted in the recent window</th>
                    </tr>
                  </thead>
                  <tbody>
                    {limiters.map((l, i) => (
                      <tr key={l.name ?? i} data-testid={`diagnostics-limiter-${l.name ?? i}`}>
                        <td><b>{l.name ?? 'unnamed'}</b></td>
                        <td className="cr-mono">{l.mapSize ?? 0} / {l.maxEntries ?? 'unknown'}</td>
                        <td className="cr-mono">{l.evictionCount ?? 0}</td>
                        <td className={`cr-mono${(l.evictionsInWindow ?? 0) > 0 ? ' cr-warn' : ''}`}>
                          {l.evictionsInWindow ?? 0}
                          {typeof l.evictionWindowMs === 'number' ? ` in ${formatDuration(l.evictionWindowMs / 1000)}` : ''}
                          {l.evictionWindowSaturated ? ' (a floor: the window buffer is full)' : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : (
              <p className="cr-dim cr-diag-note" data-testid="diagnostics-no-limiters">The daemon reported no rate limiters.</p>
            )}
          </section>

          <section className="cr-table-wrap" aria-labelledby="diagnostics-counters">
            <SectionTitle id="diagnostics-counters">Counters</SectionTitle>
            <CounterTable counters={report.counters} />
          </section>

          <section className="cr-table-wrap" aria-labelledby="diagnostics-log">
            <SectionTitle id="diagnostics-log">Log tail</SectionTitle>
            <div className="cr-diag-note">
              <LogTail logs={report.logs} />
            </div>
          </section>
        </>
      )}
    </div>
  )
}

function CounterTable({ counters }: { counters: Record<string, number> | undefined }) {
  // `_uptimeSeconds` is a meta field that repeats the Server section's uptime.
  const entries = Object.entries(isRecord(counters) ? counters : {})
    .filter(([key, value]) => key !== '_uptimeSeconds' && typeof value === 'number')
    .sort((a, b) => a[0].localeCompare(b[0]))
  if (entries.length === 0) {
    return <p className="cr-dim cr-diag-note" data-testid="diagnostics-no-counters">No counters have been recorded since the daemon started.</p>
  }
  return (
    <table className="cr-table" data-testid="diagnostics-counters-table">
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th scope="row" className="cr-diag-key cr-mono">{key}</th>
            <td className="cr-mono" data-testid={`diagnostics-counter-${key}`}>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
