import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { bearerHeaders, getLocalConnectionToken } from '../utils/local-auth'
import { useConnectionStore } from '../store/connection'
import './ContinuationOpportunities.css'

interface Opportunity {
  id: string
  seedPath: string
  cwd: string
  ts: number
  available: boolean
  unavailable: string | null
}

const CHECKING = 'checking metadata'
const MAX_CHECKING_REPOLLS = 3
const MAX_LIVE_SHOWN = 3

function headline(item: Opportunity): string {
  if (item.available) return 'Wave complete — next session ready'
  if (item.unavailable === CHECKING) return 'Wave complete — checking the seed'
  if (item.unavailable === 'expired') return 'Wave complete — seed expired'
  return 'Wave complete — seed unavailable'
}

/** A path-only announcement never creates a session until Continue is pressed. */
type PendingFocus =
  | { kind: 'card'; neighborId: string | null }
  | { kind: 'group' }
  | { kind: 'all' }

// Focus lands on Dismiss, never Continue: repeated Enter must not activate a notice.
const DISMISS = '[data-testid="continuation-dismiss"]'

export function ContinuationOpportunities({ connected, onContinue, onEmptied }: {
  connected: boolean
  onContinue: (options: { cwd: string; seed: string }) => void
  /** Called after a dismiss that held focus emptied the section, which unmounts its own focus target. */
  onEmptied?: () => void
}) {
  const apiToken = useConnectionStore((state) => state.apiToken)
  const wsUrl = useConnectionStore((state) => state.wsUrl)
  const [items, setItems] = useState<Opportunity[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const dismissed = useRef(new Map<string, number>())
  // A notice whose own Continue just failed stays a full card so its manual path remains visible.
  const [pinned, setPinned] = useState<ReadonlyMap<string, number>>(() => new Map())
  const controller = useRef<AbortController | null>(null)
  const continuing = useRef(false)
  const [showAllLive, setShowAllLive] = useState(false)
  const [showUnavailable, setShowUnavailable] = useState(false)
  const sectionRef = useRef<HTMLElement | null>(null)
  // Set by a Dismiss that held keyboard focus; resolved after React commits the removal.
  const pendingFocus = useRef<PendingFocus | null>(null)

  const refresh = useCallback(async () => {
    const token = apiToken ?? getLocalConnectionToken()
    if (!connected || token === null) return null
    controller.current?.abort()
    const request = new AbortController()
    controller.current = request
    const timeout = setTimeout(() => request.abort(), 5000)
    try {
      const endpoint = wsUrl ? new URL('/api/continuations', wsUrl.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:')).href : '/api/continuations'
      const response = await fetch(endpoint, {
        headers: bearerHeaders(token),
        signal: request.signal,
        cache: 'no-store',
      })
      // Old servers and session-bound clients have no global continuation view.
      if (response.status === 404 || response.status === 403) {
        setItems([])
        return null
      }
      if (!response.ok) throw new Error('unavailable')
      const body = await response.json()
      if (request.signal.aborted) return null
      if (!Array.isArray(body.continuations)) throw new Error('invalid response')
      const next: Opportunity[] = body.continuations.filter((item: Opportunity) =>
        typeof item.id === 'string' && typeof item.seedPath === 'string' && typeof item.cwd === 'string' &&
        typeof item.ts === 'number' && typeof item.available === 'boolean')
      setItems(next)
      setError(null)
      return next
    } catch {
      if (!request.signal.aborted) setError('Unable to check this seed. Copy the path below and continue manually.')
      return null
    } finally { clearTimeout(timeout) }
  }, [connected, apiToken, wsUrl])

  useEffect(() => {
    setItems([])
    setError(null)
    dismissed.current.clear()
    setPinned(new Map())
    setShowAllLive(false)
    setShowUnavailable(false)
    if (!connected) { setItems([]); return }
    const check = () => { if (!document.hidden && !continuing.current) void refresh() }
    check()
    const timer = setInterval(check, 15_000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(timer)
      controller.current?.abort()
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [connected, refresh])

  // A seed still being fingerprinted is transient: look again soon instead of
  // waiting for the next 15 s poll, at most MAX_CHECKING_REPOLLS times per
  // checking episode (the normal 15 s poll carries on after that).
  const checking = items.some((item) => item.unavailable === CHECKING)
  const [repolls, setRepolls] = useState(0)
  useEffect(() => {
    if (!checking) { setRepolls(0); return }
    if (!connected || repolls >= MAX_CHECKING_REPOLLS) return
    const timer = setTimeout(() => {
      setRepolls((count) => count + 1)
      if (!document.hidden && !continuing.current) void refresh()
    }, 2000)
    return () => clearTimeout(timer)
  }, [connected, checking, repolls, refresh])

  const dismiss = (list: Opportunity[], trigger: HTMLElement, pending: (rendered: string[]) => PendingFocus) => {
    // Only a control that actually holds focus is replaced: mouse users keep their place.
    if (document.activeElement === trigger) {
      const rendered = Array.from(sectionRef.current?.querySelectorAll<HTMLElement>('[data-continuation-id]') ?? [])
        .map((el) => el.dataset.continuationId as string)
      pendingFocus.current = pending(rendered)
    }
    for (const entry of list) dismissed.current.set(entry.id, entry.ts)
    setPinned((current) => {
      const next = new Map(current)
      for (const entry of list) next.delete(entry.id)
      return next
    })
    setItems((current) => [...current])
  }
  const visible = items.filter((item) => dismissed.current.get(item.id) !== item.ts)
  // Live = available or still being fingerprinted; the daemon's newest-first order is kept in each group.
  const isLive = (item: Opportunity) => item.available || item.unavailable === CHECKING || pinned.get(item.id) === item.ts
  const live = visible.filter(isLive)
  const gone = visible.filter((item) => !isLive(item))
  const shownLive = showAllLive ? live : live.slice(0, MAX_LIVE_SHOWN)
  const hiddenLive = live.length - shownLive.length
  // An expand toggle must not outlive the group it expands.
  const liveCount = live.length
  const goneCount = gone.length
  const visibleCount = visible.length
  useLayoutEffect(() => {
    const target = pendingFocus.current
    if (!target) return
    pendingFocus.current = null
    if (!connected || visibleCount === 0) { onEmptied?.(); return }
    const section = sectionRef.current
    if (!section) return
    const candidates: Array<HTMLElement | null> = []
    if (target.kind === 'card' && target.neighborId !== null) {
      const cards = Array.from(section.querySelectorAll<HTMLElement>('[data-continuation-id]'))
      candidates.push(cards.find((el) => el.dataset.continuationId === target.neighborId)?.querySelector<HTMLElement>(DISMISS) ?? null)
    }
    if (target.kind === 'group') candidates.push(section.querySelector<HTMLElement>(`[data-testid="continuation-card"] ${DISMISS}`))
    if (target.kind === 'card') candidates.push(section.querySelector<HTMLElement>('[data-testid="continuation-toggle-unavailable"]'))
    candidates.push(section.querySelector<HTMLElement>('[data-testid="continuation-dismiss-all"]'))
    candidates.push(section)
    candidates.find((el) => el && (el.focus(), document.activeElement === el))
  })
  useEffect(() => { if (liveCount <= MAX_LIVE_SHOWN) setShowAllLive(false) }, [liveCount])
  useEffect(() => { if (goneCount === 0) setShowUnavailable(false) }, [goneCount])
  if (!connected || visible.length === 0) return null
  const renderCard = (item: Opportunity) => <div key={item.id} className="continuation-opportunity" data-testid="continuation-card" data-continuation-id={item.id}>
      <strong>{headline(item)}</strong>
      <div className="continuation-path">{item.seedPath}</div>
      <div className="continuation-path">{item.cwd}</div>
      {!item.available && <p role="status">{pinned.get(item.id) === item.ts
        ? 'Seed unavailable or changed. Copy the path above and continue manually.'
        : item.unavailable === CHECKING
          ? 'Checking the seed…'
          : `Seed unavailable (${item.unavailable || 'unknown'}). Copy the path above and continue manually.`}</p>}
      <button type="button" className="notification-banner-btn continuation-continue" disabled={busy || !item.available} onClick={async () => {
        if (continuing.current) return
        continuing.current = true
        setBusy(true)
        try {
          const fresh = (await refresh())?.find((next) => next.id === item.id && next.ts === item.ts)
          if (!fresh?.available) {
            setPinned((current) => new Map(current).set(item.id, item.ts))
            return
          }
          onContinue({ cwd: fresh.cwd, seed: fresh.seedPath })
          dismissed.current.set(item.id, item.ts)
          setItems((current) => [...current])
        } finally { continuing.current = false; setBusy(false) }
      }}>Continue from seed</button>
      <button type="button" className="notification-banner-btn notification-banner-btn--dismiss" data-testid="continuation-dismiss" onClick={(event) => {
        dismiss([item], event.currentTarget, (rendered) => {
          const at = rendered.indexOf(item.id)
          return { kind: 'card', neighborId: rendered[at + 1] ?? (at > 0 ? rendered[at - 1]! : null) }
        })
      }}>Dismiss</button>
    </div>
  return <section ref={sectionRef} tabIndex={-1} aria-label="Continue from seed" className="continuation-opportunities">
    {error && <p role="status" data-testid="continuation-error">{error}</p>}
    {visible.length > 1 && <div className="continuation-controls continuation-controls--sticky">
      <button type="button" className="notification-banner-btn notification-banner-btn--dismiss" data-testid="continuation-dismiss-all" onClick={(event) => dismiss(visible, event.currentTarget, () => ({ kind: 'all' }))}>Dismiss all</button>
    </div>}
    {shownLive.map(renderCard)}
    {(hiddenLive > 0 || (showAllLive && live.length > MAX_LIVE_SHOWN)) && <div className="continuation-controls">
      <button type="button" className="notification-banner-btn notification-banner-btn--dismiss" data-testid="continuation-show-more" onClick={() => setShowAllLive((open) => !open)}>
        {showAllLive ? 'Show fewer' : `Show ${hiddenLive} more`}
      </button>
    </div>}
    {gone.length > 0 && <div className="continuation-summary" data-testid="continuation-summary">
      <span>{gone.length === 1 ? '1 earlier notice is no longer available' : `${gone.length} earlier notices are no longer available`}</span>
      <div className="continuation-controls">
        <button type="button" className="notification-banner-btn notification-banner-btn--dismiss" data-testid="continuation-toggle-unavailable" aria-expanded={showUnavailable} onClick={() => setShowUnavailable((open) => !open)}>
          {showUnavailable ? 'Hide' : 'Show'}
        </button>
        <button type="button" className="notification-banner-btn notification-banner-btn--dismiss" data-testid="continuation-dismiss-unavailable" onClick={(event) => dismiss(gone, event.currentTarget, () => ({ kind: 'group' }))}>Dismiss these</button>
      </div>
      {showUnavailable && <div className="continuation-unavailable-list" data-testid="continuation-unavailable-list">{gone.map(renderCard)}</div>}
    </div>}
  </section>
}
