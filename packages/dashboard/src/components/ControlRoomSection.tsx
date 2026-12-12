/**
 * ControlRoomSection (#5175, epic #5170) — the marquee Host/Repo Status surface
 * of the Control Room. Renders the wide host/fleet survey the server returns in
 * a `host_status_snapshot`: an eyebrow + title + subtitle, a row of summary
 * chips (live / onboarded / abandoned / investigate / recent), a "how to read
 * the verdict" callout, and a table of every managed repo with a colour-coded
 * verdict tag, onboarding state, tree state, worktree / PR / attribution
 * columns, a live green dot, and an annotated `↳` note sub-row.
 *
 * Lives in the dashboard's MAIN content tab bar (the wide area where Chat /
 * Output / Files / System / Envs / Snapshots live) — the fleet table is too
 * wide for the narrow sidebar.
 *
 * #5176 (epic #5170): the Control Room v1 per-session activity tree (the old
 * sidebar `ControlRoomPanel`, retired here) is folded in as a per-repo
 * drill-down. Each repo row maps its filesystem `path` to the active chroxy
 * session whose `cwd` matches (`sessionIdForRepoPath`); expanding the row
 * reveals that session's live activity tree (subagents / shells / tools) via
 * the reused `ActivityTree` + v1 `selectActivityTree`. So nothing the v1 panel
 * surfaced is lost — it just moved into the Control Room next to the verdict.
 *
 * Data flow: the Refresh button dispatches `host_status_request` via the store's
 * `requestHostStatus` action; the server replies with one `host_status_snapshot`
 * handled into `hostStatus`. There is no delta stream — each refresh replaces
 * the whole survey. Empty/loading state renders until the first snapshot lands.
 *
 * Verdict → colour (matches the brief):
 *   - live        → bad   (red)    — an agent is working now; leave it.
 *   - investigate → warn  (amber)  — worth a human look (e.g. a worktree leak).
 *   - abandoned   → warn  (amber)  — dirty tree, no live agent; review & discard.
 *   - recent      → warn  (amber)  — recent uncommitted work; eyeball before touching.
 *   - onboarded   → ok    (green)  — on the pull-model; just needs a checkout+pull.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useConnectionStore } from '../store/connection'
import type { RepoStatus, RepoVerdict, ServerHostStatusSnapshotMessage } from '@chroxy/protocol'
import type { ActivityState, SessionInfo } from '@chroxy/store-core'
import { createEmptyActivityState, deriveStopDisabledReason } from '@chroxy/store-core'
import { ActivityTree } from './ActivityTree'
import { DisabledReason, describedBy } from './DisabledReason'
import { writeText } from '../utils/clipboard'
import { suppressRepeatedActivation } from '../utils/keyboard'

// Verdict → semantic accent. The three buckets map onto the dashboard's
// ok/warn/bad theme accents (green/amber/red). A single named map keeps the tag
// colour, the chip dot colour, and the test assertions in lockstep.
type Accent = 'ok' | 'warn' | 'bad'

const VERDICT_ACCENT: Record<RepoVerdict, Accent> = {
  live: 'bad',
  investigate: 'warn',
  abandoned: 'warn',
  recent: 'warn',
  onboarded: 'ok',
}

// Human-readable verdict label shown in the tag. LIVE is upper-cased for the
// same "stop, this is hot" emphasis the brief uses.
const VERDICT_LABEL: Record<RepoVerdict, string> = {
  live: 'LIVE',
  investigate: 'Investigate',
  abandoned: 'Likely abandoned',
  recent: 'Recent / your call',
  onboarded: 'Onboarded',
}

/**
 * #5216 — repo-table filters. Each is an independent predicate the operator can
 * toggle to narrow the survey to "what needs my attention". Mirrors the brief's
 * facets: dirty · live · has-PRs · needs-triage.
 *
 *   - dirty   → working tree has uncommitted changes.
 *   - live    → a chroxy session is running in the repo right now.
 *   - prs     → the repo has at least one open PR (unknown `null` counts as 0).
 *   - triage  → the verdict is one of the amber "a human should look" buckets
 *               (investigate / abandoned / recent). LIVE (working now) and
 *               onboarded (green, fine) are deliberately excluded.
 */
export type RepoFilterKey = 'dirty' | 'live' | 'prs' | 'triage'

interface RepoFilterDef {
  key: RepoFilterKey
  label: string
  test: (repo: RepoStatus) => boolean
}

// Order here is the order the filter chips render in.
export const REPO_FILTERS: readonly RepoFilterDef[] = [
  { key: 'dirty', label: 'Dirty', test: (r) => r.tree.state === 'dirty' },
  { key: 'live', label: 'Live', test: (r) => r.live },
  { key: 'prs', label: 'Has PRs', test: (r) => (r.openPRs ?? 0) > 0 },
  {
    key: 'triage',
    label: 'Needs triage',
    test: (r) => r.verdict === 'investigate' || r.verdict === 'abandoned' || r.verdict === 'recent',
  },
]

/**
 * #5216 — sort keys for the repo table. `default` preserves the server's order
 * (the survey already returns repos in a sensible order); the rest are operator
 * overrides. Every non-default sort breaks ties on `name` so the order is
 * deterministic regardless of the incoming array order.
 */
export type RepoSortKey = 'default' | 'verdict' | 'name' | 'recent' | 'worktrees' | 'prs' | 'tree'

export interface RepoSortOption {
  key: RepoSortKey
  label: string
}

export const REPO_SORT_OPTIONS: readonly RepoSortOption[] = [
  { key: 'default', label: 'Server order' },
  { key: 'verdict', label: 'Verdict (priority)' },
  { key: 'name', label: 'Name (A–Z)' },
  { key: 'recent', label: 'Last touched' },
  { key: 'worktrees', label: 'Worktrees' },
  { key: 'prs', label: 'Open PRs' },
  { key: 'tree', label: 'Tree changes' },
]

// Verdict → sort weight (lower sorts first): the "stop, look now" buckets float
// to the top, onboarded sinks. Drives the `verdict` sort.
const VERDICT_PRIORITY: Record<RepoVerdict, number> = {
  live: 0,
  investigate: 1,
  abandoned: 2,
  recent: 3,
  onboarded: 4,
}

/** Total uncommitted changes in a repo's tree (0 when clean). */
function treeChangeCount(repo: RepoStatus): number {
  if (repo.tree.state === 'clean') return 0
  return repo.tree.untracked + repo.tree.modified + repo.tree.staged
}

/**
 * Filter repos to those matching EVERY active filter (intersection / AND). An
 * empty `active` set is the identity — all repos pass. Pure; returns a new
 * array. Exported for direct unit testing.
 */
export function filterRepos(
  repos: readonly RepoStatus[],
  active: ReadonlySet<RepoFilterKey>,
): RepoStatus[] {
  if (active.size === 0) return repos.slice()
  const predicates = REPO_FILTERS.filter((f) => active.has(f.key))
  return repos.filter((repo) => predicates.every((f) => f.test(repo)))
}

/**
 * Return a new array of repos ordered by `sortKey`. `default` keeps the server's
 * incoming order (a stable copy). Every other key sorts descending on its metric
 * with a `name` (then `path`) tiebreaker so the order is fully deterministic.
 * Pure; never mutates the input. Exported for direct unit testing.
 */
export function sortRepos(repos: readonly RepoStatus[], sortKey: RepoSortKey): RepoStatus[] {
  const copy = repos.slice()
  if (sortKey === 'default') return copy

  const byName = (a: RepoStatus, b: RepoStatus) =>
    a.name.localeCompare(b.name) || a.path.localeCompare(b.path)

  const compare: Record<Exclude<RepoSortKey, 'default'>, (a: RepoStatus, b: RepoStatus) => number> = {
    // Ascending priority (live first), then name.
    verdict: (a, b) => VERDICT_PRIORITY[a.verdict] - VERDICT_PRIORITY[b.verdict] || byName(a, b),
    // A–Z.
    name: (a, b) => byName(a, b),
    // Most-recently-touched first. Unparseable timestamps sink (treated as 0).
    recent: (a, b) => (parseTime(b.lastTouched) - parseTime(a.lastTouched)) || byName(a, b),
    // Highest worktree count first.
    worktrees: (a, b) => (b.worktrees - a.worktrees) || byName(a, b),
    // Highest open-PR count first; unknown (`null`) sinks below 0.
    prs: (a, b) => ((b.openPRs ?? -1) - (a.openPRs ?? -1)) || byName(a, b),
    // Most uncommitted changes first.
    tree: (a, b) => (treeChangeCount(b) - treeChangeCount(a)) || byName(a, b),
  }

  return copy.sort(compare[sortKey])
}

/** Parse an ISO timestamp to epoch ms, or 0 when unparseable (sinks in sorts). */
function parseTime(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * #5226 — persist the operator's table lens (filters + sort) across reloads via
 * localStorage, so a refresh doesn't drop back to the unfiltered server order.
 * Values are validated against the known keys on read, so a stale/garbage entry
 * (or one from a future build with a renamed key) degrades to the default
 * instead of throwing. All access is try/catch-guarded — localStorage can throw
 * (privacy mode, disabled storage) and a dashboard panel must never crash on it.
 */
const CR_FILTERS_STORAGE_KEY = 'chroxy_cr_filters'
const CR_SORT_STORAGE_KEY = 'chroxy_cr_sort'

const VALID_FILTER_KEYS: ReadonlySet<string> = new Set(REPO_FILTERS.map((f) => f.key))
const VALID_SORT_KEYS: ReadonlySet<string> = new Set(REPO_SORT_OPTIONS.map((o) => o.key))

function loadPersistedFilters(): ReadonlySet<RepoFilterKey> {
  try {
    const raw = localStorage.getItem(CR_FILTERS_STORAGE_KEY)
    if (!raw) return new Set()
    const keys = raw
      .split(',')
      .map((s) => s.trim())
      .filter((k): k is RepoFilterKey => VALID_FILTER_KEYS.has(k))
    return new Set(keys)
  } catch {
    return new Set()
  }
}

function persistFilters(active: ReadonlySet<RepoFilterKey>): void {
  try {
    localStorage.setItem(CR_FILTERS_STORAGE_KEY, [...active].join(','))
  } catch {
    /* noop — storage unavailable */
  }
}

function loadPersistedSort(): RepoSortKey {
  try {
    const raw = localStorage.getItem(CR_SORT_STORAGE_KEY)
    if (raw && VALID_SORT_KEYS.has(raw)) return raw as RepoSortKey
  } catch {
    /* noop — storage unavailable */
  }
  return 'default'
}

function persistSort(sortKey: RepoSortKey): void {
  try {
    localStorage.setItem(CR_SORT_STORAGE_KEY, sortKey)
  } catch {
    /* noop — storage unavailable */
  }
}

/**
 * #5202 — payload emitted when an operator clicks an actionable verdict tag.
 * The host wires this to the create-session flow: it opens the picker
 * pre-filled with `cwd` and seeds `reason` into the new session's composer.
 */
export interface RepoInvestigateRequest {
  /** Absolute path of the repo — becomes the new session's cwd. */
  cwd: string
  /** Repo display name, for labelling the action and session. */
  name: string
  /** The investigation reason (the repo's `↳` note) to seed the composer with. */
  reason: string
}

/**
 * #5507 — payload emitted when an operator clicks a repo's "Open session" row
 * action. The host wires this to the create-session flow exactly like
 * `onInvestigate` (see `:243`), minus the investigate-specific composer seeding:
 * it opens the picker pre-filled with `cwd`, and the modal's existing logic
 * suggests + dedupes a session name from the repo's basename (`name` is the
 * suggested label / contract hint). Available on every repo row, regardless of
 * verdict — unlike Investigate, this is not gated on an actionable verdict.
 */
export interface RepoOpenSessionRequest {
  /** Absolute path of the repo — becomes the new session's cwd. */
  cwd: string
  /** Repo display name, the suggested session name (modal dedupes collisions). */
  name: string
}

/**
 * #5202 — which verdicts are clickable "control actions". Start with
 * `investigate` only; extend this map per-verdict as more actions land (e.g.
 * `abandoned` → review-and-clean) so the click wiring grows in one place.
 */
const ACTIONABLE_VERDICTS: Partial<Record<RepoVerdict, true>> = {
  investigate: true,
}

/**
 * A worktree or open-PR count at or above this threshold renders in the "bad"
 * colour — the brief flags runaway worktree/PR counts (e.g. 172 worktrees =
 * leak) so the operator's eye lands on them. Kept low enough to surface a
 * genuine leak but above a normal handful of parallel worktrees.
 */
export const HIGH_COUNT_THRESHOLD = 20

/**
 * Format the age of a snapshot as a compact "generated Nm ago" relative string.
 * Exported for direct unit testing. `generatedAtMs` and `nowMs` are epoch ms.
 *
 * Buckets: < 1 min → "just now"; < 1 h → "Nm ago"; < 24 h → "Nh ago";
 * otherwise "Nd ago". Future / clock-skewed timestamps (generatedAt > now)
 * clamp to "just now" rather than rendering a negative age.
 */
export function formatGeneratedAgo(generatedAtMs: number, nowMs: number): string {
  const deltaSec = Math.floor((nowMs - generatedAtMs) / 1000)
  if (!Number.isFinite(deltaSec) || deltaSec < 60) return 'generated just now'
  const min = Math.floor(deltaSec / 60)
  if (min < 60) return `generated ${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `generated ${hr}h ago`
  const days = Math.floor(hr / 24)
  return `generated ${days}d ago`
}

/** ISO date (no time) for the eyebrow line, e.g. "2026-06-04". */
function isoDate(iso: string): string {
  // The snapshot's generatedAt is an ISO-8601 datetime; slice the date portion.
  // Defensive: if it doesn't look like an ISO date, render it verbatim.
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso)
  return m ? m[1]! : iso
}

/**
 * Normalize a filesystem path for comparison: convert backslashes to forward
 * slashes, then strip a single trailing slash (but keep root "/"). The host
 * survey's `repo.path` and a session's `cwd` come from independent sources
 * (server-side `git` walk vs. the session's launch cwd) and one may carry a
 * trailing slash the other doesn't.
 *
 * This deliberately mirrors the server's own Control Room binding normalization
 * (`pathKey` in `packages/server/src/control-room/survey.js`) so the dashboard
 * decides "this repo has a live session" on exactly the same key the server
 * used to derive the repo's `live` verdict — including the backslash → slash
 * fold that lets the drill-down resolve on Windows.
 */
function normalizePath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  if (slashed.length > 1 && slashed.endsWith('/')) return slashed.slice(0, -1)
  return slashed
}

/**
 * Map a repo (by its filesystem `path`) to the session id of the active chroxy
 * session whose `cwd` matches that path — the link that lets the Control Room
 * drill down into a repo's live activity tree.
 *
 * Match precedence:
 *   1. Exact (normalized) `cwd === repo.path`.
 *   2. A session whose `cwd` is nested under `repo.path` (e.g. a worktree or
 *      subdir launch) — closest (longest) match wins so a session in
 *      `/repo/sub` prefers `/repo/sub` over `/repo`.
 *
 * Returns null when no session maps to the repo. Exported for direct unit
 * testing of the mapping rule.
 */
export function sessionIdForRepoPath(repoPath: string, sessions: readonly SessionInfo[]): string | null {
  const target = normalizePath(repoPath)
  // Exact match first.
  for (const s of sessions) {
    if (normalizePath(s.cwd) === target) return s.sessionId
  }
  // Nested fallback: pick the session whose cwd is the deepest path under the
  // repo (a `${target}/...` prefix). Longest cwd wins the tie.
  let best: { sessionId: string; depth: number } | null = null
  const prefix = target === '/' ? '/' : `${target}/`
  for (const s of sessions) {
    const cwd = normalizePath(s.cwd)
    if (cwd.startsWith(prefix)) {
      const depth = cwd.length
      if (best === null || depth > best.depth) best = { sessionId: s.sessionId, depth }
    }
  }
  return best ? best.sessionId : null
}

interface SummaryChip {
  key: keyof ServerHostStatusSnapshotMessage['summary']
  label: string
  accent: Accent
}

// Chip order + dot accent mirrors the brief's summary row.
const SUMMARY_CHIPS: readonly SummaryChip[] = [
  { key: 'live', label: 'Live agents', accent: 'bad' },
  { key: 'onboarded', label: 'Onboarded', accent: 'ok' },
  { key: 'abandoned', label: 'Likely abandoned', accent: 'warn' },
  { key: 'investigate', label: 'Needs investigation', accent: 'warn' },
  { key: 'recent', label: 'Recent / your call', accent: 'warn' },
]

function VerdictTag({ repo }: { repo: RepoStatus }) {
  const { verdict } = repo
  const accent = VERDICT_ACCENT[verdict]
  // #5608 — verdict tags are pure status indicators. Pre-#5608 the
  // `investigate` tag was secretly a button that opened the create-session
  // modal (#5202), which read as an inconsistent affordance: one badge was
  // clickable and the others weren't, with nothing to signal which. The
  // session-creating action now lives on an explicit, discoverable "Investigate"
  // button in the row's actions cell (see RowActions) — so every badge here is
  // just a status chip again.
  return (
    <span
      className={`cr-tag cr-tag-${accent}`}
      data-testid={`cr-verdict-${verdict}`}
      data-accent={accent}
    >
      {VERDICT_LABEL[verdict]}
    </span>
  )
}

/**
 * #5216 — compact ahead/behind-upstream indicator for the branch cell. Renders
 * `↑N` (ahead) and/or `↓N` (behind) only when the branch has actually diverged;
 * an up-to-date branch (0/0) or one with no upstream (`null`) renders nothing,
 * keeping the already-wide table quiet. The whole indicator is omitted when
 * there's nothing to show.
 */
function AheadBehindBadge({ repo }: { repo: RepoStatus }) {
  const ahead = repo.ahead ?? 0
  const behind = repo.behind ?? 0
  if (ahead === 0 && behind === 0) return null
  // Spell out the divergence for assistive tech instead of leaving it to
  // announce the raw `↑2`/`↓1` glyphs (mirrors the live-dot's role=img +
  // aria-label). The glyph spans below are aria-hidden so they aren't read twice.
  const aheadLabel = ahead > 0 ? `${ahead} commit${ahead === 1 ? '' : 's'} ahead of upstream` : ''
  const behindLabel = behind > 0 ? `${behind} commit${behind === 1 ? '' : 's'} behind upstream` : ''
  const ariaLabel = [aheadLabel, behindLabel].filter(Boolean).join(', ')
  return (
    <span
      className="cr-aheadbehind"
      data-testid={`cr-aheadbehind-${repo.name}`}
      role="img"
      aria-label={ariaLabel}
    >
      {ahead > 0 && (
        <span className="cr-ahead" title={aheadLabel} aria-hidden="true">
          ↑{ahead}
        </span>
      )}
      {behind > 0 && (
        <span className="cr-behind" title={behindLabel} aria-hidden="true">
          ↓{behind}
        </span>
      )}
    </span>
  )
}

/** A right-aligned count cell that turns "bad" when alarmingly high. */
function CountCell({ value, testid }: { value: number | null; testid: string }) {
  if (value === null) {
    return (
      <td className="cr-num">
        <span className="cr-dim">—</span>
      </td>
    )
  }
  const high = value >= HIGH_COUNT_THRESHOLD
  return (
    <td className="cr-num">
      <span
        className={high ? 'cr-bad' : undefined}
        data-testid={testid}
        data-high={high ? 'true' : 'false'}
      >
        {value}
      </span>
    </td>
  )
}

/**
 * #5216 — compact CI/review rollup across a repo's open PRs, shown under the
 * open-PR count. Renders only the signals that are non-zero, so a repo whose
 * PRs are all green-and-unreviewed shows nothing extra. Hidden entirely when
 * `prChecks` is null (PR lookup skipped/failed) or all counts are zero.
 *
 *   ✗N  open PRs with failing CI        (bad)
 *   ●N  open PRs with CI in progress    (dim)
 *   ✎N  open PRs with changes requested (warn)
 *   ✓N  approved open PRs               (ok)
 */
function PrChecksBadge({ repo }: { repo: RepoStatus }) {
  const checks = repo.prChecks
  if (!checks) return null
  const { failing, pending, approved, changesRequested } = checks
  if (failing === 0 && pending === 0 && approved === 0 && changesRequested === 0) return null
  const plural = (n: number) => (n === 1 ? '' : 's')
  const failLabel = failing > 0 ? `${failing} open PR${plural(failing)} with failing CI` : ''
  const pendLabel = pending > 0 ? `${pending} open PR${plural(pending)} with CI in progress` : ''
  const changesLabel = changesRequested > 0 ? `${changesRequested} open PR${plural(changesRequested)} with changes requested` : ''
  const approvedLabel = approved > 0 ? `${approved} approved open PR${plural(approved)}` : ''
  // Spell out the rollup for assistive tech rather than leaving it to announce
  // the raw ✗/●/✎/✓ glyphs (mirrors AheadBehindBadge / the live-dot role=img +
  // aria-label). The glyph spans are aria-hidden so they aren't read twice.
  const ariaLabel = [failLabel, pendLabel, changesLabel, approvedLabel].filter(Boolean).join(', ')
  return (
    <span className="cr-prchecks" data-testid={`cr-prchecks-${repo.name}`} role="img" aria-label={ariaLabel}>
      {failing > 0 && (
        <span className="cr-pr-fail" data-testid={`cr-pr-fail-${repo.name}`} title={failLabel} aria-hidden="true">
          ✗{failing}
        </span>
      )}
      {pending > 0 && (
        <span className="cr-pr-pending" title={pendLabel} aria-hidden="true">
          ●{pending}
        </span>
      )}
      {changesRequested > 0 && (
        <span className="cr-pr-changes" title={changesLabel} aria-hidden="true">
          ✎{changesRequested}
        </span>
      )}
      {approved > 0 && (
        <span className="cr-pr-approved" data-testid={`cr-pr-approved-${repo.name}`} title={approvedLabel} aria-hidden="true">
          ✓{approved}
        </span>
      )}
    </span>
  )
}

/** The open-PR count cell, with the #5216 CI/review rollup beneath it. */
function PrCell({ repo }: { repo: RepoStatus }) {
  if (repo.openPRs === null) {
    return (
      <td className="cr-num">
        <span className="cr-dim">—</span>
      </td>
    )
  }
  const high = repo.openPRs >= HIGH_COUNT_THRESHOLD
  return (
    <td className="cr-num">
      <span className={high ? 'cr-bad' : undefined} data-testid={`cr-prs-${repo.name}`} data-high={high ? 'true' : 'false'}>
        {repo.openPRs}
      </span>
      <PrChecksBadge repo={repo} />
    </td>
  )
}

function TreeCell({ repo }: { repo: RepoStatus }) {
  if (repo.tree.state === 'clean') {
    return <td className="cr-tree" data-testid={`cr-tree-${repo.name}`}>clean</td>
  }
  const { untracked, modified, staged } = repo.tree
  const total = untracked + modified + staged
  return (
    <td className="cr-tree" data-testid={`cr-tree-${repo.name}`}>
      {total} <span className="cr-dim">({untracked}u/{modified}m/{staged}s)</span>
    </td>
  )
}

function AttributionCell({ attribution }: { attribution: boolean | null }) {
  if (attribution === null) {
    return (
      <td>
        <span className="cr-dim">—</span>
      </td>
    )
  }
  return (
    <td>
      {attribution ? <span className="cr-ok">✓</span> : <span className="cr-bad">✗</span>}
    </td>
  )
}

/**
 * #5216 — per-row safe actions: "View PRs" (opens the repo's GitHub pull-request
 * list in a new tab; shown only when `prsUrl` is known) and "Copy path" (copies
 * the absolute repo path to the clipboard). Both are side-effect-free from the
 * server's perspective — no local command execution — so they behave identically
 * in the web dashboard and the desktop app.
 *
 * #5507 — adds an "Open session" action (shown on every row when `onOpenSession`
 * is wired) that opens the create-session modal pre-filled with this repo's cwd.
 */
function RowActions({ repo, onInvestigate, onOpenSession, onConfigureRepo }: { repo: RepoStatus; onInvestigate?: (req: RepoInvestigateRequest) => void; onOpenSession?: (req: RepoOpenSessionRequest) => void; onConfigureRepo?: (req: { path: string; name: string }) => void }) {
  // #5608 — the Investigate action is shown only for actionable verdicts
  // (currently just `investigate`). Table-driven via ACTIONABLE_VERDICTS so
  // adding e.g. an `abandoned` action stays a one-line change.
  const investigable = ACTIONABLE_VERDICTS[repo.verdict] === true && !!onInvestigate
  const [copied, setCopied] = useState(false)
  const copyPath = useCallback(() => {
    // Route through the shared clipboard helper, which uses the Tauri plugin
    // under the desktop shell — navigator.clipboard.writeText resolves WITHOUT
    // writing in WKWebView (#4673), so it would lie "Copied". Only flash the
    // confirmation when the write genuinely succeeded.
    writeText(repo.path).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [repo.path])

  return (
    <td className="cr-actions">
      {repo.prsUrl && (
        <a
          className="cr-action"
          data-testid={`cr-action-prs-${repo.name}`}
          href={repo.prsUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`Open ${repo.name}'s pull requests on GitHub`}
        >
          View PRs
        </a>
      )}
      <button
        type="button"
        className="cr-action"
        data-testid={`cr-action-copy-${repo.name}`}
        onClick={copyPath}
        title={`Copy ${repo.path}`}
      >
        {copied ? 'Copied' : 'Copy path'}
      </button>
      {investigable && (
        // #5608 — explicit, discoverable session-creating affordance for an
        // actionable verdict, replacing the pre-#5608 clickable `investigate`
        // badge. Same plumbing as the badge used to have: opens the
        // create-session modal pre-filled with the repo cwd AND seeds the
        // composer with the investigation reason (the repo's `↳` note) — that
        // reason seed is what distinguishes Investigate from plain Open session.
        <button
          type="button"
          className="cr-action cr-action-investigate"
          data-testid={`cr-action-investigate-${repo.name}`}
          aria-label={`Investigate ${repo.name} — open a session in ${repo.path}`}
          title={`Investigate ${repo.name} — open a session in ${repo.path}`}
          onClick={() => onInvestigate!({ cwd: repo.path, name: repo.name, reason: repo.note ?? '' })}
        >
          Investigate
        </button>
      )}
      {onOpenSession && (
        <button
          type="button"
          className="cr-action"
          data-testid={`cr-action-open-${repo.name}`}
          // #5507 — the visible label is just "Open session", identical on every
          // row; give screen readers a per-row accessible name (the title tooltip
          // is not a reliable accessible-name source). The hint flags that opening
          // a session in a live repo runs alongside the existing one.
          aria-label={`Open a session in ${repo.name} (${repo.path})`}
          title={
            repo.live
              ? `Open another session in ${repo.path} (a live session is already running here)`
              : `Open a session in ${repo.path}`
          }
          onClick={() => onOpenSession({ cwd: repo.path, name: repo.name })}
        >
          Open session
        </button>
      )}
      {onConfigureRepo && (
        // #5553 — gear affordance opening the per-repo settings drawer (first
        // occupant: the session preset editor). The visible label is a gear
        // glyph; screen readers get a per-row accessible name.
        <button
          type="button"
          className="cr-action cr-action-gear"
          data-testid={`cr-action-configure-${repo.name}`}
          aria-label={`Configure ${repo.name} (${repo.path})`}
          title={`Per-repo settings for ${repo.path}`}
          onClick={() => onConfigureRepo({ path: repo.path, name: repo.name })}
        >
          &#9881;
        </button>
      )}
    </td>
  )
}

interface RepoRowsProps {
  repo: RepoStatus
  /** Whole-store activity state, for the drill-down tree. */
  activity: ActivityState
  /** Active sessions, used to map this repo's path → its session id. */
  sessions: readonly SessionInfo[]
  /** Whether this repo's activity drill-down is expanded. */
  expanded: boolean
  /** Toggle the drill-down for this repo (keyed by repo.path). */
  onToggleExpand: (path: string) => void
  /** Injectable clock for the activity tree's elapsed timers (tests). */
  now?: () => number
  /** #5202 — investigate action, forwarded to the verdict tag. */
  onInvestigate?: (req: RepoInvestigateRequest) => void
  /** #5507 — open-session action, forwarded to the row actions cell. */
  onOpenSession?: (req: RepoOpenSessionRequest) => void
  /** #5553 — open the per-repo settings drawer (gear), forwarded to the actions cell. */
  onConfigureRepo?: (req: { path: string; name: string }) => void
  /** #5272 — cancel a subagent in this repo's session (bound to its sessionId). */
  onCancelActivity?: (activityId: string, sessionId: string) => void
  /** #5272 — interrupt this repo's session (heading "Interrupt turn"). */
  onInterruptSession?: (sessionId: string) => void
  /**
   * #9708 — why "Interrupt turn" cannot be pressed: the dashboard is not connected, so an
   * interrupt cannot reach the server (and is never held for later). Null while it can.
   */
  interruptDisabledReason?: string | null
  /** #5277 — activity ids with an in-flight cancel (pending "Cancelling…" state). */
  cancellingActivityIds?: ReadonlySet<string>
}

function RepoRows({ repo, activity, sessions, expanded, onToggleExpand, now, onInvestigate, onOpenSession, onConfigureRepo, onCancelActivity, onInterruptSession, interruptDisabledReason = null, cancellingActivityIds }: RepoRowsProps) {
  // Map repo → its active chroxy session (by cwd). When a session is found the
  // name cell becomes a disclosure toggle that reveals that session's live
  // activity tree (subagents / shells / tools — the retired v1 panel's view).
  const sessionId = sessionIdForRepoPath(repo.path, sessions)
  const drillable = sessionId !== null
  // #5277: the store keys pending cancels by `${sessionId}:${activityId}`. Scope
  // to this drill-down's session and strip the prefix so the ActivityTree can
  // match by plain entry id (and one session's cancel never affects another's).
  const scopedCancelling = sessionId && cancellingActivityIds
    ? new Set(
        [...cancellingActivityIds]
          .filter((k) => k.startsWith(`${sessionId}:`))
          .map((k) => k.slice(sessionId.length + 1)),
      )
    : undefined

  return (
    <>
      <tr data-testid={`cr-row-${repo.name}`} className={repo.live ? 'cr-row-live' : undefined}>
        <td>
          {drillable ? (
            <button
              type="button"
              className="cr-drill-toggle"
              data-testid={`cr-drill-toggle-${repo.name}`}
              aria-expanded={expanded}
              onClick={() => onToggleExpand(repo.path)}
              title={expanded ? 'Hide live activity' : 'Show live activity'}
            >
              <span className="cr-drill-chevron" aria-hidden="true">{expanded ? '▼' : '▶'}</span>
              <b data-testid={`cr-name-${repo.name}`}>{repo.name}</b>
            </button>
          ) : (
            <b data-testid={`cr-name-${repo.name}`}>{repo.name}</b>
          )}
          {repo.live && (
            <span
              className="cr-live-dot"
              data-testid={`cr-live-dot-${repo.name}`}
              role="img"
              aria-label="Live agent"
              title="Live agent here right now"
            />
          )}
          {/* #5201: long branch names ellipsis-truncate with the full value on
              hover (title) instead of forcing the table wider / clipping. */}
          <div className="cr-branchrow">
            <span className="cr-dim cr-mono cr-branch" data-testid={`cr-branch-${repo.name}`} title={repo.branch}>{repo.branch}</span>
            <AheadBehindBadge repo={repo} />
          </div>
        </td>
        <td><VerdictTag repo={repo} /></td>
        {/* #5201: ellipsis-truncate on an inner block element, not the <td>
            itself — text-overflow on display:table-cell is unreliable and can
            still let long content widen the column. The branch cell already
            wraps its text in a div for the same reason. */}
        <td><div className="cr-onboarding" title={repo.onboarding}>{repo.onboarding}</div></td>
        <TreeCell repo={repo} />
        <CountCell value={repo.worktrees} testid={`cr-wt-${repo.name}`} />
        <PrCell repo={repo} />
        <AttributionCell attribution={repo.attribution} />
        <td className="cr-dim cr-last">{relativeLast(repo.lastTouched)}</td>
        <RowActions repo={repo} onInvestigate={onInvestigate} onOpenSession={onOpenSession} onConfigureRepo={onConfigureRepo} />
      </tr>
      {repo.note && (
        <tr className="cr-act" data-testid={`cr-note-row-${repo.name}`}>
          <td colSpan={9}>
            <span className="cr-arrow" aria-hidden="true">↳</span> {repo.note}
          </td>
        </tr>
      )}
      {drillable && expanded && (
        <tr className="cr-activity-row" data-testid={`cr-activity-row-${repo.name}`}>
          <td colSpan={9}>
            <div className="cr-activity-drill">
              <div className="cr-activity-heading" data-testid={`cr-activity-heading-${repo.name}`}>
                <span>Live activity · {repo.name}</span>
                {/* #5272: whole-turn interrupt for THIS repo's session. Subagent
                    cancel lives per-node in the tree below; this is the
                    coarse "stop the turn" lever (the only lever that reaches
                    background shells / tool calls, which aren't individually
                    cancellable). */}
                {onInterruptSession && sessionId && (
                  <>
                    <button
                      type="button"
                      className="cr-interrupt-btn"
                      data-testid={`cr-interrupt-${repo.name}`}
                      onClick={() => onInterruptSession(sessionId)}
                      onKeyDown={suppressRepeatedActivation}
                      disabled={interruptDisabledReason !== null}
                      aria-describedby={describedBy(`cr-interrupt-reason-${repo.name}`, interruptDisabledReason)}
                      title="Interrupt the current turn in this session"
                    >
                      Interrupt turn
                    </button>
                    <DisabledReason
                      id={`cr-interrupt-reason-${repo.name}`}
                      reason={interruptDisabledReason}
                      testId={`cr-interrupt-reason-${repo.name}`}
                    />
                  </>
                )}
              </div>
              <ActivityTree
                activity={activity}
                sessionId={sessionId}
                now={now}
                onCancelActivity={
                  onCancelActivity && sessionId
                    ? (activityId) => onCancelActivity(activityId, sessionId)
                    : undefined
                }
                cancellingActivityIds={scopedCancelling}
              />
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/**
 * Render the `lastTouched` ISO timestamp as a coarse relative string for the
 * "Last" column. Kept independent of the snapshot-age formatter — this is a
 * per-repo activity age, not the survey freshness. Falls back to the raw ISO
 * string if it can't be parsed.
 */
function relativeLast(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  const deltaSec = Math.floor((Date.now() - ms) / 1000)
  if (deltaSec < 60) return 'just now'
  const min = Math.floor(deltaSec / 60)
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`
  const days = Math.floor(hr / 24)
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`
  const months = Math.floor(days / 30)
  return `${months} month${months === 1 ? '' : 's'} ago`
}

export interface ControlRoomSectionProps {
  /**
   * Latest survey snapshot, or null before the first one lands. Defaults to the
   * store's `hostStatus`. Injectable for deterministic tests.
   */
  snapshot?: ServerHostStatusSnapshotMessage | null
  /** True while a refresh is in flight. Defaults to the store's flag. */
  loading?: boolean
  /**
   * Whether the WS connection is up. Defaults to the store's
   * `connectionPhase === 'connected'`. When false, the Refresh / Run survey
   * buttons are disabled (a `host_status_request` would be silently dropped by
   * `requestHostStatus` per the #4559 fail-loud contract) and a "not connected"
   * hint is shown.
   */
  connected?: boolean
  /** Refresh action. Defaults to the store's `requestHostStatus`. */
  onRefresh?: () => void
  /**
   * Whole-store activity state (one tree per session) for the per-repo
   * drill-down. Defaults to the store's `activity`. Injectable for tests.
   */
  activity?: ActivityState
  /**
   * Active sessions, used to map a repo's `path` → its session id for the
   * drill-down. Defaults to the store's `sessions`. Injectable for tests.
   */
  sessions?: readonly SessionInfo[]
  /** Injectable clock (epoch ms) for the "generated Nm ago" string. */
  now?: () => number
  /**
   * #5202 — invoked when an operator clicks an actionable verdict tag
   * (currently Investigate). The host opens the create-session picker
   * pre-filled with the repo cwd and seeds the reason into the composer.
   */
  onInvestigate?: (req: RepoInvestigateRequest) => void
  /**
   * #5507 — invoked when an operator clicks a repo's "Open session" row action.
   * The host opens the create-session picker pre-filled with the repo cwd (same
   * plumbing as `onInvestigate`, minus the composer seeding). Available on every
   * repo row regardless of verdict.
   */
  onOpenSession?: (req: RepoOpenSessionRequest) => void
  /**
   * #5553 — invoked when an operator clicks a repo row's gear. Opens the
   * per-repo settings drawer (first occupant: the session preset editor).
   */
  onConfigureRepo?: (req: { path: string; name: string }) => void
  /**
   * #5272 — cancel a subagent node in a drill-down's session. Defaults to the
   * store's `sendCancelActivity`. Injectable for tests.
   */
  onCancelActivity?: (activityId: string, sessionId: string) => void
  /**
   * #5272 — interrupt the current turn of a drill-down's session (the heading
   * "Interrupt turn" action). Defaults to the store's `sendInterrupt`.
   * Injectable for tests.
   */
  onInterruptSession?: (sessionId: string) => void
}

// Stable empty-activity default so the `activity` prop falling back to its
// default doesn't allocate a new object each render.
const EMPTY_ACTIVITY: ActivityState = createEmptyActivityState()

export function ControlRoomSection({
  snapshot: snapshotProp,
  loading: loadingProp,
  connected: connectedProp,
  onRefresh: onRefreshProp,
  activity: activityProp,
  sessions: sessionsProp,
  now = Date.now,
  onInvestigate,
  onOpenSession,
  onConfigureRepo,
  onCancelActivity: onCancelActivityProp,
  onInterruptSession: onInterruptSessionProp,
}: ControlRoomSectionProps = {}) {
  const storeSnapshot = useConnectionStore((s) => s.hostStatus)
  const storeLoading = useConnectionStore((s) => s.hostStatusLoading)
  const storeConnected = useConnectionStore((s) => s.connectionPhase === 'connected')
  const connectionPhase = useConnectionStore((s) => s.connectionPhase)
  const requestHostStatus = useConnectionStore((s) => s.requestHostStatus)
  const storeActivity = useConnectionStore((s) => s.activity)
  const storeSessions = useConnectionStore((s) => s.sessions)
  const storeSendCancelActivity = useConnectionStore((s) => s.sendCancelActivity)
  const storeSendInterrupt = useConnectionStore((s) => s.sendInterrupt)
  // #5277: in-flight cancels → "Cancelling…" pending state on the tree button.
  const cancellingActivityIds = useConnectionStore((s) => s.cancellingActivityIds)

  const snapshot = snapshotProp !== undefined ? snapshotProp : storeSnapshot
  const loading = loadingProp !== undefined ? loadingProp : storeLoading
  const connected = connectedProp !== undefined ? connectedProp : storeConnected
  const onRefresh = onRefreshProp ?? requestHostStatus
  const activity = activityProp ?? storeActivity ?? EMPTY_ACTIVITY
  const sessions = sessionsProp ?? storeSessions ?? []
  // #5272: control actions on the per-repo drill-down. Both target a specific
  // session id (the drill-down's), so they bind sessionId at the call site.
  const onCancelActivity = onCancelActivityProp ?? ((activityId: string, sessionId: string) => { storeSendCancelActivity(activityId, sessionId) })
  const onInterruptSession = onInterruptSessionProp ?? ((sessionId: string) => { storeSendInterrupt(sessionId) })
  // #9708: an interrupt is sent now or not at all, so while not connected the button is disabled and says why.
  const interruptDisabledReason = connected
    ? null
    : (deriveStopDisabledReason(connectionPhase) ?? 'Stop cannot reach the server. The turn may still be running.')

  // Per-repo drill-down expansion, keyed by repo.path. A repo's row reveals its
  // active session's live activity tree (subagents / shells / tools) when
  // toggled — the per-session view folded in from the retired v1 panel (#5176).
  const [expandedRepos, setExpandedRepos] = useState<ReadonlySet<string>>(() => new Set())
  const handleToggleRepo = useCallback((path: string) => {
    setExpandedRepos((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  // #5216 — repo-table view controls. Filters narrow the table (AND across
  // active filters); sort reorders it. #5226 — both are persisted to
  // localStorage (lazy-initialised from it, written on change) so a reload
  // keeps the operator's lens instead of snapping back to the unfiltered
  // server order.
  const [activeFilters, setActiveFilters] = useState<ReadonlySet<RepoFilterKey>>(loadPersistedFilters)
  const [sortKey, setSortKey] = useState<RepoSortKey>(loadPersistedSort)

  useEffect(() => { persistFilters(activeFilters) }, [activeFilters])
  useEffect(() => { persistSort(sortKey) }, [sortKey])

  const toggleFilter = useCallback((key: RepoFilterKey) => {
    setActiveFilters((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const clearFilters = useCallback(() => setActiveFilters(new Set()), [])

  const allRepos = snapshot ? snapshot.repos : []
  const visibleRepos = useMemo(
    () => sortRepos(filterRepos(allRepos, activeFilters), sortKey),
    [allRepos, activeFilters, sortKey],
  )

  // Gate the refresh on connection state: a dropped request would otherwise
  // spin/no-op silently. Disabled while a refresh is in flight or disconnected.
  const refreshDisabled = loading || !connected
  const handleRefresh = () => {
    if (refreshDisabled) return
    onRefresh()
  }

  const generatedAtMs = snapshot ? Date.parse(snapshot.generatedAt) : NaN

  return (
    <div className="cr-section" data-testid="control-room-section">
      <header className="cr-header">
        <div className="cr-eyebrow" data-testid="cr-eyebrow">
          host · repo status{snapshot ? ` · ${isoDate(snapshot.generatedAt)}` : ''}
        </div>
        <div className="cr-titlerow">
          <h1 className="cr-title">Project &amp; onboarding status</h1>
          <button
            type="button"
            className="cr-refresh"
            data-testid="cr-refresh"
            onClick={handleRefresh}
            disabled={refreshDisabled}
            aria-busy={loading}
            title={connected ? undefined : 'Not connected — reconnect to run the survey'}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {snapshot?.error && (
          <p className="cr-callout cr-callout-bad" data-testid="cr-error" role="alert">
            <b>Survey failed ({snapshot.error.code}):</b> {snapshot.error.message}
          </p>
        )}
        {snapshot && (
          <p className="cr-sub" data-testid="cr-sub">
            All {snapshot.repos.length} managed repo{snapshot.repos.length === 1 ? '' : 's'} under{' '}
            <span className="cr-mono">{snapshot.root}</span> — git state, pull-model onboarding, and a
            triage verdict for each. <span className="cr-live-dot cr-live-dot-inline" aria-hidden="true" /> = a live
            agent you told me about.
          </p>
        )}
        {snapshot && !Number.isNaN(generatedAtMs) && (
          <p className="cr-generated" data-testid="cr-generated">
            {formatGeneratedAgo(generatedAtMs, now())}
          </p>
        )}
      </header>

      {!snapshot && (
        <div className="cr-empty" data-testid="cr-empty">
          {loading ? (
            <span>Running the host survey…</span>
          ) : (
            <>
              <p>No host status survey yet.</p>
              <button
                type="button"
                className="cr-refresh"
                data-testid="cr-empty-refresh"
                onClick={handleRefresh}
                disabled={!connected}
                title={connected ? undefined : 'Not connected — reconnect to run the survey'}
              >
                Run survey
              </button>
              {!connected && (
                <p className="cr-dim" data-testid="cr-not-connected">Not connected to the server.</p>
              )}
            </>
          )}
        </div>
      )}

      {snapshot && (
        <>
          <div className="cr-chips" data-testid="cr-chips">
            {SUMMARY_CHIPS.map((chip) => (
              <span className="cr-chip" key={chip.key} data-testid={`cr-chip-${chip.key}`}>
                <span className={`cr-dot cr-dot-${chip.accent}`} aria-hidden="true" />
                {chip.label}: <b data-testid={`cr-chip-count-${chip.key}`}>{snapshot.summary[chip.key]}</b>
              </span>
            ))}
          </div>

          <div className="cr-callout" data-testid="cr-callout">
            <b>How to read the verdict:</b> <b>LIVE</b> = agent working now, leave it.{' '}
            <b>Likely abandoned</b> = dirty tree last touched months ago with no live agent — almost
            certainly an old/terminated session. <b>Recent / your call</b> = uncommitted work from the
            last few days. <b>Investigate</b> = a worktree leak. <b>Onboarded</b> = on the pull-model;
            local clone may just need a checkout+pull.
          </div>

          {snapshot.repos.length > 0 && (
            <div className="cr-controls" data-testid="cr-controls">
              <div className="cr-filters" role="group" aria-label="Filter repos">
                {REPO_FILTERS.map((f) => {
                  const on = activeFilters.has(f.key)
                  return (
                    <button
                      key={f.key}
                      type="button"
                      className={`cr-filter${on ? ' cr-filter-on' : ''}`}
                      data-testid={`cr-filter-${f.key}`}
                      aria-pressed={on}
                      onClick={() => toggleFilter(f.key)}
                    >
                      {f.label}
                    </button>
                  )
                })}
                {activeFilters.size > 0 && (
                  <button
                    type="button"
                    className="cr-filter-clear"
                    data-testid="cr-clear-filters"
                    onClick={clearFilters}
                  >
                    Clear
                  </button>
                )}
              </div>
              <label className="cr-sort-label">
                Sort
                <select
                  className="cr-sort"
                  data-testid="cr-sort"
                  value={sortKey}
                  onChange={(e) => setSortKey(e.target.value as RepoSortKey)}
                >
                  {REPO_SORT_OPTIONS.map((opt) => (
                    <option key={opt.key} value={opt.key}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <span className="cr-dim cr-visible-count" data-testid="cr-visible-count">
                {activeFilters.size > 0
                  ? `${visibleRepos.length} of ${snapshot.repos.length} repos`
                  : `${snapshot.repos.length} repos`}
              </span>
            </div>
          )}

          <section className="cr-table-wrap">
            <table className="cr-table" data-testid="cr-table">
              <thead>
                <tr>
                  <th>Repo / branch</th>
                  <th>Verdict</th>
                  <th>Onboarding</th>
                  <th>Tree</th>
                  <th>Wt</th>
                  <th>PRs</th>
                  <th>Attr</th>
                  <th>Last</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.repos.length === 0 ? (
                  <tr data-testid="cr-no-repos">
                    <td colSpan={9} className="cr-dim">No repos found under {snapshot.root}.</td>
                  </tr>
                ) : visibleRepos.length === 0 ? (
                  <tr data-testid="cr-no-matches">
                    <td colSpan={9} className="cr-dim">
                      No repos match the active filters.{' '}
                      <button type="button" className="cr-link-btn" data-testid="cr-no-matches-clear" onClick={clearFilters}>
                        Clear filters
                      </button>
                    </td>
                  </tr>
                ) : (
                  visibleRepos.map((repo) => (
                    <RepoRows
                      key={repo.path}
                      repo={repo}
                      activity={activity}
                      sessions={sessions}
                      expanded={expandedRepos.has(repo.path)}
                      onToggleExpand={handleToggleRepo}
                      now={now}
                      onInvestigate={onInvestigate}
                      onOpenSession={onOpenSession}
                      onConfigureRepo={onConfigureRepo}
                      onCancelActivity={onCancelActivity}
                      onInterruptSession={onInterruptSession}
                      interruptDisabledReason={interruptDisabledReason}
                      cancellingActivityIds={cancellingActivityIds}
                    />
                  ))
                )}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
