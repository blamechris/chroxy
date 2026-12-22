/**
 * CreateSessionModal — new session form with name and CWD picker.
 *
 * The CWD field is a combobox: shows known directories from existing sessions
 * as suggestions, but also accepts free-form typed paths.
 */
import { useState, useEffect, useCallback, useRef, useMemo, useId, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import { isDirectoryListingDenial } from '@chroxy/protocol'
import { Modal } from './Modal'
import { DisabledReason, joinDescribedBy } from './DisabledReason'
import { usePathAutocomplete } from '../hooks/usePathAutocomplete'
import { DirectoryBrowser } from './DirectoryBrowser'
import { useConnectionStore } from '../store/connection'
import { buildProviderLimitationNote, connectionBillingText, connectionReadinessText, deriveBlockedConnectionNotes, deriveCreatePermissionModeOptions, derivePermissionModeNote, deriveWorktreeSwitch, unsupportedPermissionModeLabel, findModelEntry, isRetainedModel, resolveConnectionChoice, selectOwnModelsForProvider } from '@chroxy/store-core'
import type { ModelsByProvider, PermissionMode } from '@chroxy/store-core'
import {
  CODEX_PROVIDER,
  CODEX_SANDBOX_MODE_META,
  agentConnectionOptionLabel,
  type CodexSandboxMode,
} from '@chroxy/protocol'
import type { DirectoryListing, DirectoryEntry } from '../store/types'
import { PROVIDER_LABELS, getProviderInfo } from '../lib/provider-labels'
import { resolveOfferedProvider } from '../lib/effective-provider'
import type { SessionDefaultsNotice } from '../store/session-defaults'
import { isImeComposing } from '../utils/ime'

export interface CreateSessionData {
  name?: string
  nameExplicit?: boolean
  cwd: string
  provider?: string
  connectionId?: string
  permissionMode?: string
  model?: string
  worktree?: boolean
  environmentId?: string
  // #6689/#6903: per-session Codex sandbox mode. `undefined` means "use the
  // daemon's configured sandbox" (CHROXY_CODEX_SANDBOX, else workspace-write) —
  // the picker's "Default" option. Only set when the selected provider is
  // `codex`; undefined for all other providers (the server ignores it anyway).
  // Narrowed to the wire enum so an invalid value can't compile (Copilot #6900).
  codexSandbox?: CodexSandboxMode
  // #4208: spawn the claude TUI with --dangerously-skip-permissions and
  // elide chroxy's permission hook entirely. Only the `claude-tui`
  // provider honours this — the checkbox is hidden for other providers
  // so users don't think they're configuring a flag that does nothing.
  skipPermissions?: boolean
}

export interface CreateSessionModalProps {
  open: boolean
  onClose: () => void
  onCreate: (data: CreateSessionData) => void
  initialCwd?: string | null
  knownCwds?: string[]
  existingNames?: string[]
  serverError?: string
  isCreating?: boolean
}

/** Extract the last path segment, handling both POSIX and Windows separators. */
function basename(p: string): string {
  return p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || p
}

/** Normalize a browse path for comparison: strip trailing slashes. */
function normalizeBrowsePath(p: string): string {
  if (!p || p === '/') return p
  return p.replace(/\/+$/, '')
}

/** Check if two browse paths refer to the same directory, accounting for server normalization. */
function browsePathsMatch(requested: string, response: string): boolean {
  if (!response) return true // no path to compare — accept
  if (normalizeBrowsePath(response) === normalizeBrowsePath(requested)) return true
  // Server expands ~ to home dir — if request started with ~, accept the server's canonical path
  if (requested.startsWith('~')) return true
  return false
}

/** Generate a default session name from a directory path, avoiding collisions. */
function generateDefaultName(cwdPath: string, existingNames: string[]): string {
  const base = basename(cwdPath) || 'Session'
  if (!existingNames.includes(base)) return base
  let n = 2
  while (existingNames.includes(`${base} (${n})`)) n++
  return `${base} (${n})`
}

const EMPTY_STRINGS: string[] = []
const EMPTY_MODELS_BY_PROVIDER: ModelsByProvider = {}

type PermissionModeEnforcement = NonNullable<PermissionMode['enforcement']>

type AdvancedChoices = Pick<CreateSessionData, 'permissionMode' | 'worktree' | 'environmentId' | 'skipPermissions' | 'codexSandbox'>

const PERMISSION_MODE_LABELS: Record<string, string> = {
  approve: 'Approve',
  acceptEdits: 'Accept Edits',
  auto: 'Auto',
  plan: 'Plan',
}

const PERMISSION_MODE_DESCRIPTIONS: Record<'default' | 'codex', Record<string, string>> = {
  default: {
    approve: 'Default. Tool approval requests sent by the provider are shown in the dashboard or mobile app.',
    acceptEdits: 'Auto-approve Read/Write/Edit/NotebookEdit/Glob/Grep approval requests. Other approval requests still prompt.',
    auto: 'Auto-approve ordinary tool calls without prompting.',
    plan: 'Plan mode — the provider is asked to plan before acting; tool approval requests still prompt.',
  },
  codex: {
    approve: 'Default. Approval requests sent by codex are shown in Chroxy; sandbox-authorized actions may run without a request.',
    acceptEdits: 'Auto-approve codex file-edit approval requests (apply_patch). Other native approval requests still prompt; sandbox-authorized actions may run without a request.',
    // #8619: mirrors handler-utils.js — codex keeps approvalPolicy `on-request`
    // in Auto, so every native approval request still reaches Chroxy's floor.
    auto: 'Auto-approve codex command, file-edit and connector approval requests that pass the protected-path / secret-read floor; floor hits and sandbox-scope escalation requests still prompt (codex keeps approvalPolicy `on-request`). Sandbox-authorized actions never raise a request in any mode.',
    plan: 'Not a distinct codex mode — behaves like Approve (codex has no plan enforcement).',
  },
}

function selectedProviderPermissionModeDescription(
  provider: string,
  mode: string,
  enforcement: PermissionModeEnforcement,
): string {
  if (enforcement === 'unsupported') {
    return 'Unavailable for this provider: its adapter cannot intercept protected-path or secret-read actions before execution.'
  }
  const descriptions = provider === CODEX_PROVIDER
    ? PERMISSION_MODE_DESCRIPTIONS.codex
    : PERMISSION_MODE_DESCRIPTIONS.default
  const description = descriptions[mode]
    ?? 'Uses whatever the server’s --default-permission-mode was set to (usually Approve).'
  const enforcementNote = enforcement === 'chroxy'
    ? ' Protected paths and secret reads always require a Chroxy prompt.'
    : ' Protected-path and secret-read enforcement is not reported by this provider.'
  return `${description}${enforcementNote}`
}

// #7333: the client-side mirror of the server's era boundary is GONE.
//
// It was a second implementation of one rule — a copy of
// PROGRAMMATIC_CREDIT_ERA_START plus its comparison — kept in sync by a
// comment. That was survivable while the rule was a pure date. It is not
// survivable now: the server gates the era on an OPERATOR FLAG
// (CHROXY_PROGRAMMATIC_CREDIT_ERA), because the regime Anthropic announced for
// 2026-06-15 was paused and never shipped. A client cannot observe that flag,
// so any date arithmetic here would be wrong by construction rather than
// merely at risk of drifting.
//
// The static copy below is only the pre-load fallback; the server-driven
// `auth.detail` — which does know the flag — takes precedence at the render
// site, exactly as before. The fallback now states the billing that is
// actually in force.

/** #8704: why the provider field is empty, and what to do. */
function providerNotOfferedText(saved: string, available: ReadonlyArray<{ name: string }>): string {
  const offered = available.map(p => PROVIDER_LABELS[p.name] || p.name).join(', ')
  const label = PROVIDER_LABELS[saved] || saved
  const lead = saved && !available.some(p => p.name === saved)
    ? `Your saved provider (${label}) is not offered by this server.`
    : 'The provider you had selected is no longer offered by this server.'
  return `${lead} Choose one to continue: ${offered}.`
}

/**
 * Billing context per provider — helps users understand cost implications.
 *
 * No longer date-gated (#7333): claude-cli / claude-sdk bill against the Claude
 * subscription, because the metered programmatic-credit regime announced for
 * 2026-06-15 was paused and never took effect. If it is ever revived, the
 * server's `auth.detail` reports it — an operator sets the flag there and the
 * live copy follows. This is only the STATIC pre-load fallback; the live
 * server `auth.detail` takes precedence at the render site below.
 */
function providerBillingFallback(provider: string): string | undefined {
  const STATIC: Record<string, string> = {
    'claude-sdk': 'Uses your Claude subscription',
    'claude-cli': 'Uses your Claude subscription',
    'claude-tui': 'Uses your Claude subscription (interactive TUI — bypasses programmatic credit metering)',
    'claude-byok': 'Direct Anthropic API — per-token billing with your own ANTHROPIC_API_KEY. No claude binary required.',
    'docker-cli': 'Docker-isolated — Anthropic API (your ANTHROPIC_API_KEY forwarded to the container)',
    'docker-sdk': 'Docker-isolated — Anthropic API (your ANTHROPIC_API_KEY forwarded to the container)',
    // #5026: docker-byok runs the BYOK agent loop on the host (so chroxy talks
    // to api.anthropic.com directly) while file/Bash tool execution happens
    // inside an isolated Docker container. Trade-off vs. claude-byok: same
    // billing (your ANTHROPIC_API_KEY), but tool side-effects are sandboxed.
    'docker-byok': 'Direct Anthropic API (your ANTHROPIC_API_KEY) — tool execution sandboxed in a Docker container. Same billing as claude-byok, isolated filesystem.',
    'codex': 'Uses OpenAI API credits',
    'gemini': 'Uses Google API credits',
    'gemini-byok': 'Direct Google Gemini API — per-token billing with your own GEMINI_API_KEY. No gemini binary required.',
  }
  return STATIC[provider]
}

/** Short labels for capability badges. */
const CAPABILITY_BADGES: [keyof import('../store/types').ProviderCapabilities, string][] = [
  // #5026: containerized first so the most-distinctive capability of
  // docker-* providers reads at a glance. Stays hidden for host-only
  // providers (capabilities.containerized is falsy on those).
  ['containerized', 'Containerized'],
  ['resume', 'Resume'],
  ['planMode', 'Plan'],
  ['permissions', 'Permissions'],
  ['terminal', 'Terminal'],
]

/**
 * Render a hint string with backtick-wrapped tokens promoted to `<code>` so
 * snippets like `codex login` or `OPENAI_API_KEY` format as code rather
 * than rendering as literal backticks (#4340). A pure helper so the parsed
 * tree is easy to unit-test.
 *
 * Only single-backtick code spans are recognised — that's all the server
 * hint strings use today. Backtick handling is intentionally tolerant: an
 * unmatched trailing backtick falls back to literal text so an
 * accidentally-malformed hint still renders.
 */
export function renderHintWithCode(hint: string): Array<string | { code: string }> {
  if (!hint) return []
  const out: Array<string | { code: string }> = []
  let i = 0
  while (i < hint.length) {
    const start = hint.indexOf('`', i)
    if (start === -1) {
      out.push(hint.slice(i))
      break
    }
    if (start > i) out.push(hint.slice(i, start))
    const end = hint.indexOf('`', start + 1)
    if (end === -1) {
      // Unmatched backtick — fall back to literal text, including the tick.
      out.push(hint.slice(start))
      break
    }
    out.push({ code: hint.slice(start + 1, end) })
    i = end + 1
  }
  return out
}

/**
 * #8265: the one-time notice shown after migrateSessionDefaults cleared a
 * legacy saved default. A pure helper so the copy is unit-testable.
 */
export function sessionDefaultsNoticeText(notice: SessionDefaultsNotice): string {
  const parts: string[] = []
  if (notice.provider) parts.push(`provider ${PROVIDER_LABELS[notice.provider] || notice.provider}`)
  if (notice.model) parts.push(`model ${notice.model}`)
  const follows: string[] = []
  if (notice.provider) follows.push("the server's default provider")
  if (notice.model) follows.push("the provider's own default model")
  return `A saved default from an older version was cleared (${parts.join(', ')}). New sessions now use ${follows.join(' and ')}. To keep the old choice, pick it again in Settings → Session Defaults.`
}

/**
 * #8611 / #9175: the migration notice describes a cleared Claude model pin, so
 * it only means something while the picker is on a provider that can run
 * Claude model ids.
 *
 * The signal is the server's own `capabilities.thinkingLevelLegacyFallback`,
 * which `listProviders()` derives from the provider class's `claudeFamily`
 * flag: true for claude-sdk/cli/tui/channel, claude-byok and every docker-*
 * variant; false for codex, gemini, ollama, deepseek and the config-driven
 * Anthropic-/OpenAI-compatible endpoints. When the field is absent (an older
 * daemon, or the roster has not arrived) it falls back to the name pattern.
 *
 * Limit: config-driven Anthropic-compatible providers are deliberately
 * `claudeFamily = false` server-side (strict model allowlists) and carry an
 * operator-chosen id, so the client has no field that tells them apart from
 * ollama/deepseek. They are not covered until the server ships such a signal.
 */
export function sessionDefaultsNoticeApplies(
  notice: SessionDefaultsNotice | null,
  provider: string,
  providerInfo?: { capabilities?: { thinkingLevelLegacyFallback?: boolean } } | null,
): boolean {
  if (!notice) return false
  // Server-pinned by packages/server/tests/provider-claude-family-capability.test.js;
  // explicit claudeFamily capability + Anthropic-compatible gap: #9191.
  const flag = providerInfo?.capabilities?.thinkingLevelLegacyFallback
  if (typeof flag === 'boolean') return flag
  return /^(claude|docker)(-|$)/.test(provider)
}

/**
 * The migration notice, shared by New Session and Settings (#8277). Both read
 * the same store notice and the same dismissal (store + localStorage), so
 * dismissing in either surface dismisses both.
 */
export function SessionDefaultsNoticeBanner({ provider }: { provider: string }) {
  const notice = useConnectionStore(s => s.sessionDefaultsNotice)
  const dismiss = useConnectionStore(s => s.dismissSessionDefaultsNotice)
  const providerInfo = useConnectionStore(s => s.availableProviders.find(p => p.name === provider))
  if (!notice || !sessionDefaultsNoticeApplies(notice, provider, providerInfo)) return null
  return (
    <div className="provider-fix-hint session-defaults-notice" role="status" data-testid="session-defaults-notice">
      <span className="provider-fix-hint-body">{sessionDefaultsNoticeText(notice)}</span>
      <button
        type="button"
        className="session-defaults-notice-dismiss"
        onClick={dismiss}
        data-testid="session-defaults-notice-dismiss"
      >
        Dismiss
      </button>
    </div>
  )
}

// #8611: shared with the server test that walks every descriptor, so a term the
// operator's label already says (or one that repeats) is never appended again.
const connectionOptionLabel = agentConnectionOptionLabel

// #8611: the Codex sandbox "Default" option names what this daemon resolves it
// to (reported on the provider entry); an older daemon reports nothing, so the
// text stays generic rather than guessing.
function codexSandboxDefaultText(resolved: string | undefined): string {
  const label = CODEX_SANDBOX_MODE_META.find(m => m.id === resolved)?.label
  return label ? `Default — ${label}` : 'Default (daemon setting)'
}

export function resolveCreateSessionModel(
  provider: string,
  defaultModel: string | null | undefined,
  modelsByProvider: ModelsByProvider,
): string | undefined {
  const model = typeof defaultModel === 'string' ? defaultModel.trim() : ''
  if (!model) return undefined
  // The dashboard default model is not provider-scoped. Only apply it when THAT
  // PROVIDER'S OWN catalog proves it accepts the model (#7728) — deliberately
  // `selectOwnModelsForProvider`, not the display-side selector: an untagged
  // roster from an older daemon cannot prove which provider it describes, and a
  // cannot-check must not read as a yes. Same refusal as before, now without
  // depending on which provider broadcast last.
  const own = selectOwnModelsForProvider(modelsByProvider, provider)
  if (!own) return undefined
  const entry = findModelEntry(own.models, model)
  // #9013 — a row the provider no longer offers is never applied to a new session.
  return entry && !isRetainedModel(entry)
    ? model
    : undefined
}

// The longest path the daemon accepts. It is the `.max(4096)` on the `path` of
// `list_directory` and `check_git_repo` and on the `cwd` of `session_preset_get`
// and `create_session` (packages/protocol/src/schemas/client.ts); anything longer
// is rejected, each rejection raising an error toast. Exporting the limit from
// the protocol package is #9797; until then the dialog keeps its own copy.
const MAX_CWD_LENGTH = 4096

// #8972: request ids for check_git_repo are unique across mounts (module-level
// counter + per-load random prefix), so a delayed reply from an earlier mount
// can never match a later mount's request.
const gitCheckPrefix = Math.random().toString(36).slice(2, 8)
let gitCheckSeq = 0
let browseProbeSeq = 0
function nextBrowseProbeId(): string {
  browseProbeSeq += 1
  return `browse-probe-${browseProbeSeq}`
}

// #9065: the Browse picker's own request ids, distinct from the probe's.
let browseNavSeq = 0
function nextBrowseNavId(): string {
  browseNavSeq += 1
  return `browse-nav-${browseNavSeq}`
}

function nextGitCheckRequestId(): string {
  return `gitcheck-${gitCheckPrefix}-${++gitCheckSeq}`
}

export function CreateSessionModal({ open, onClose, onCreate, initialCwd, knownCwds = EMPTY_STRINGS, existingNames = EMPTY_STRINGS, serverError, isCreating }: CreateSessionModalProps) {
  const defaultProvider = useConnectionStore(s => s.defaultProvider)
  const defaultProviderSource = useConnectionStore(s => s.defaultProviderSource)
  const defaultModel = useConnectionStore(s => s.defaultModel)
  const modelsByProvider = useConnectionStore(s => s.modelsByProvider) || EMPTY_MODELS_BY_PROVIDER
  const availableProviders = useConnectionStore(s => s.availableProviders)
  // #8619: `true` / `false` from a daemon that advertises its
  // allowAutoPermissionMode gate; `undefined` from one that predates it.
  const autoPermissionModeAllowed = useConnectionStore(s => s.serverCapabilities?.autoPermissionMode)
  // #4019: read the server's PERMISSION_MODES list (including the
  // `description` field) so the picker + hint stay in lockstep with the
  // server's source of truth. Pre-#4019 the modal hardcoded its own copy
  // of the description strings as a ternary chain, which drifted.
  const permissionModesByProvider = useConnectionStore(s => s.permissionModesByProvider)
  const [name, setName] = useState('')
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false)
  const [cwd, setCwd] = useState('')
  const [provider, setProvider] = useState(defaultProvider)
  const [connectionId, setConnectionId] = useState('')
  const [nameError, setNameError] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [permissionMode, setPermissionMode] = useState('')
  const [worktree, setWorktree] = useState(false)
  // #6689/#6903: per-session Codex sandbox mode. '' is the "Default" option — it
  // forwards no `codexSandbox`, so the daemon's CHROXY_CODEX_SANDBOX floor (else
  // workspace-write) is honored, matching the mobile app's Default-provider omit
  // path. Only surfaced/forwarded for the `codex` provider.
  const [codexSandbox, setCodexSandbox] = useState<'' | CodexSandboxMode>('')
  // #4208/#4244: TUI-only opt-in to spawn claude with
  // --dangerously-skip-permissions. Tri-state (#4244) so the modal can
  // submit an explicit `false` and override a server-wide
  // `defaultSkipPermissions: true` (#4209) on a per-session basis:
  //   - 'inherit' → emits undefined; server applies defaultSkipPermissions
  //   - 'on'      → emits true; always skip prompts
  //   - 'off'     → emits false; never skip prompts, even if server default is true
  // Reset to 'inherit' whenever the modal re-opens (alongside permissionMode
  // / worktree below) so a previous session's choice doesn't leak into the
  // next create.
  const [skipPermissions, setSkipPermissions] = useState<'inherit' | 'on' | 'off'>('inherit')
  const [environmentId, setEnvironmentId] = useState('')
  const environments = useConnectionStore(s => s.environments)
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [selectedSuggestion, setSelectedSuggestion] = useState(-1)
  const cwdInputRef = useRef<HTMLInputElement>(null)
  const listboxId = useId()

  // Directory browser state
  const [browsing, setBrowsing] = useState(false)
  const [browsePath, setBrowsePath] = useState('')
  const [browseEntries, setBrowseEntries] = useState<DirectoryEntry[]>([])
  const [browseLoading, setBrowseLoading] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const requestDirectoryListing = useConnectionStore(s => s.requestDirectoryListing)
  const setDirectoryListingCallback = useConnectionStore(s => s.setDirectoryListingCallback)
  const requestDirectoryListingFor = useConnectionStore(s => s.requestDirectoryListingFor)
  // #9065: a daemon that echoes `requestId` lets the picker route replies by id
  // instead of comparing path text, which fails when the server resolves the
  // path (`a/..`). Without it the picker keeps the path-matching fallback.
  // The daemon names an unnamed session after its project ("chroxy 7"). Only when it says so:
  // no prefilled name, none required, and a blank field sends no name. An older or remote
  // daemon that does not advertise it keeps the prefilled-and-required behaviour exactly.
  const projectNaming = useConnectionStore(s => s.serverCapabilities?.projectSessionNames === true)
  const suggestName = useCallback(
    (path: string) => (projectNaming ? '' : generateDefaultName(path, existingNames)),
    [projectNaming, existingNames],
  )
  const listingRequestIdCapable = useConnectionStore(s => s.serverCapabilities?.directoryListingRequestIdV1 === true)
  const browseCancelRef = useRef<(() => void) | null>(null)
  const cancelBrowseRequest = useCallback(() => {
    browseCancelRef.current?.()
    browseCancelRef.current = null
  }, [])
  useEffect(() => cancelBrowseRequest, [cancelBrowseRequest]) // unmount
  const defaultCwd = useConnectionStore(s => s.defaultCwd)
  // #5553: per-repo session preset disclosure. When the chosen cwd has an
  // ACTIVE preset, surface a compact, expandable indicator so the operator can
  // never be surprised by an invisibly-injected preamble. Pending presets are
  // surfaced too (so the operator knows one is awaiting approval in the drawer).
  const requestSessionPreset = useConnectionStore(s => s.requestSessionPreset)
  const sessionPresetSnapshots = useConnectionStore(s => s.sessionPresetSnapshots)
  // The cwd whose preset preview is open. Expansion is DERIVED (`presetExpanded`
  // below) so a changed cwd collapses it without an effect: the effect that did
  // (`setPresetExpanded(false)` keyed on the cwd) queued a second render of this
  // whole form on every character typed.
  const [expandedPresetCwd, setExpandedPresetCwd] = useState<string | null>(null)
  // Defensive: tests mock the store with a partial slice; treat a missing
  // action/map as "feature unavailable" rather than crashing the modal.
  const requestSessionPresetSafe = typeof requestSessionPreset === 'function' ? requestSessionPreset : undefined

  // Imperative refs for submit — React 19 resets controlled input DOM values
  // before the next event fires, so we can't read from the DOM in submit.
  const nameValRef = useRef('')
  const cwdValRef = useRef('')

  const trimmedCwd = cwd.trim()
  // #9792: a path past the daemon's limit is refused by every request that would
  // carry it. None is sent: `lookupCwd` is what the lookups below use, and it is
  // empty for such a path. The dialog says so in place and Create stays disabled.
  const cwdTooLong = trimmedCwd.length > MAX_CWD_LENGTH
  const lookupCwd = cwdTooLong ? '' : trimmedCwd

  // Autocomplete suggestions from server
  const { suggestions: autocompleteSuggestions } = usePathAutocomplete(lookupCwd)

  // Merge autocomplete with known cwds, deduplicate and sort
  const suggestions = useMemo(() => {
    const known = knownCwds.filter(p => !trimmedCwd || p.toLowerCase().includes(trimmedCwd.toLowerCase()))
    const merged = [...new Set([...autocompleteSuggestions, ...known])]
    return merged.sort()
  }, [knownCwds, autocompleteSuggestions, trimmedCwd])

  // #5553: debounced preset lookup for the chosen cwd. Requesting on every
  // keystroke would spam the server, so wait 400ms after the cwd settles. The
  // reply lands in `sessionPresetSnapshots[cwd]` and the disclosure below reads
  // from there. Only fires when the modal is open and a cwd is present.
  // #7332 (review): the worktree tick only means something while a working
  // directory is set. Both the checkbox and the submitted payload read this
  // derived value, so a cleared cwd can never submit `worktree: true` (the
  // daemon rejects that), and the tick comes back if the user re-enters a cwd,
  // preserving their choice.
  // #8972: ask the daemon whether the chosen directory is a git repo so the
  // switch is refused up front, not after Create. Only an answer that belongs
  // to the CURRENT cwd counts — a reply for a superseded path (or no reply
  // yet, or `null` = server cannot tell) leaves the switch enabled; the
  // daemon's refusal on create stays the backstop.
  const requestGitRepoCheck = useConnectionStore(s => s.requestGitRepoCheck)
  const setGitRepoCheckCallback = useConnectionStore(s => s.setGitRepoCheckCallback)
  const [gitCheck, setGitCheck] = useState<{ path: string; isGitRepo: boolean | null } | null>(null)
  // #9792: the reply callback is registered ONCE while the dialog is open and
  // reads the request it is waiting for from this ref. It used to be registered
  // and cleared by an effect keyed on the typed path, so every character wrote
  // the shared store twice (`null`, then a new function), waking every store
  // subscriber in the dashboard, on top of the extra render below. Per
  // character, the form now renders once and writes nothing to the store.
  const gitRequestRef = useRef<{ requestId: string; path: string } | null>(null)
  useEffect(() => {
    if (!open || typeof setGitRepoCheckCallback !== 'function') return
    setGitRepoCheckCallback((result) => {
      // Superseded request, or a reply for a different path than the one sent
      // (the server echoes the path verbatim).
      const waiting = gitRequestRef.current
      if (!waiting || result.requestId !== waiting.requestId || result.path !== waiting.path) return
      setGitCheck({ path: waiting.path, isGitRepo: result.isGitRepo })
    })
    return () => {
      gitRequestRef.current = null
      setGitRepoCheckCallback(null)
    }
  }, [open, setGitRepoCheckCallback])
  useEffect(() => {
    if (!open || !lookupCwd || typeof requestGitRepoCheck !== 'function' || typeof setGitRepoCheckCallback !== 'function') return
    const t = setTimeout(() => {
      const requestId = nextGitCheckRequestId()
      gitRequestRef.current = { requestId, path: lookupCwd }
      requestGitRepoCheck(lookupCwd, requestId)
    }, 300)
    return () => {
      clearTimeout(t)
      gitRequestRef.current = null
    }
  }, [open, lookupCwd, requestGitRepoCheck, setGitRepoCheckCallback])
  // #8303: ask the daemon whether Browse can list the chosen directory, with the
  // same `list_directory` the picker sends, so the daemon's one rule decides.
  // The request carries an id and its reply is routed to THIS callback only —
  // never through the shared listing slot that path autocomplete and the picker
  // use — so the probe can neither steal their replies nor be handed one. Only
  // an explicit "Access denied" refusal raises the note; a daemon that does not
  // advertise `directoryListingRequestIdV1` is never asked (the store sends
  // nothing for it, since its untagged reply would land in the shared slot), so
  // no note shows there; a dropped socket, "not found" or any other error says
  // nothing either. Informational only — it never gates Create.
  const [browseRefused, setBrowseRefused] = useState<string | null>(null)
  useEffect(() => {
    if (!open || !lookupCwd || typeof requestDirectoryListingFor !== 'function') return
    let cancel: (() => void) | null = null
    const t = setTimeout(() => {
      cancel = requestDirectoryListingFor(lookupCwd, nextBrowseProbeId(), (listing: DirectoryListing) => {
        setBrowseRefused(isDirectoryListingDenial(listing.error) ? lookupCwd : null)
      })
    }, 300)
    return () => {
      clearTimeout(t)
      cancel?.() // drops the registration, so a late reply has no callback to reach
    }
  }, [open, lookupCwd, requestDirectoryListingFor])
  const showBrowseNote = browseRefused !== null && browseRefused === trimmedCwd
  const knownIsGitRepo = gitCheck && gitCheck.path === trimmedCwd ? gitCheck.isGitRepo : null
  const worktreeSwitch = deriveWorktreeSwitch(trimmedCwd, worktree, knownIsGitRepo)
  const effectiveWorktree = worktreeSwitch.effectiveWorktree
  useEffect(() => {
    if (!open || !lookupCwd || !requestSessionPresetSafe) return
    const t = setTimeout(() => { requestSessionPresetSafe(lookupCwd) }, 400)
    return () => clearTimeout(t)
  }, [open, lookupCwd, requestSessionPresetSafe])

  // The resolved preset for the current cwd (undefined = not fetched; null = no
  // preset). Collapse the expanded preview whenever the cwd changes.
  const currentPreset = lookupCwd ? sessionPresetSnapshots?.[lookupCwd] : undefined
  const presetExpanded = expandedPresetCwd !== null && expandedPresetCwd === lookupCwd

  const prevOpenRef = useRef(false)
  useEffect(() => {
    // Only reset form state on fresh open (closed → open transition).
    // Without this guard, store updates to existingNames or availableProviders
    // while the modal is already open would wipe the user's in-progress edits.
    const freshOpen = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!freshOpen) return

    const cwdValue = initialCwd || ''
    setCwd(cwdValue)
    cwdValRef.current = cwdValue
    setNameManuallyEdited(false)
    setNameError('')
    // #8704: if the server has responded with its providers and the saved default
    // is not among them, select nothing (the notice asks the user to choose)
    // instead of silently substituting another provider.
    const resolvedProvider = resolveOfferedProvider(defaultProvider, availableProviders)
    setProvider(resolvedProvider)
    setShowAdvanced(false)
    const initialProvider = availableProviders.find(p => p.name === resolvedProvider)
    setConnectionId(initialProvider?.connections?.[0]?.id || '')
    setPermissionMode('')
    setWorktree(false)
    setCodexSandbox('')
    setSkipPermissions('inherit')
    // #9145: a stale environment id would otherwise be submitted after reopen.
    setEnvironmentId('')
    setShowSuggestions(false)
    setSelectedSuggestion(-1)
    returnFocusToBrowseRef.current = false
    setExpandedPresetCwd(null)
    setBrowsing(false)
    setBrowseEntries([])
    setDirectoryListingCallback(null)
    cancelBrowseRequest()
    if (cwdValue) {
      const generated = suggestName(cwdValue)
      setName(generated)
      nameValRef.current = generated
    } else {
      setName('')
      nameValRef.current = ''
    }
  }, [open, initialCwd, existingNames, availableProviders, defaultProvider, projectNaming])

  // Keep provider in sync while modal is open: if availableProviders changes
  // and the current provider is no longer offered, clear it (#8704) so the user
  // chooses; never swap in another provider silently.
  // This runs independently of the fresh-open guard above (#2679).
  useEffect(() => {
    if (!open || availableProviders.length === 0) return
    // Functional update: it applies on top of a fresh-open resolution queued in
    // the same commit instead of overriding it with the stale `provider` (#9181).
    setProvider(current => (current === '' ? current : resolveOfferedProvider(current, availableProviders)))
  }, [open, availableProviders])

  // #9747: the connection decides who pays, so only a provider change picks a
  // new one. A provider list that empties on a reconnect, or comes back without
  // the choice, keeps the choice and blocks Create instead.
  const connectionProviderRef = useRef(provider)
  useEffect(() => {
    const providerChanged = connectionProviderRef.current !== provider
    connectionProviderRef.current = provider
    const connections = availableProviders.find(p => p.name === provider)?.connections
    setConnectionId(current => resolveConnectionChoice(current, connections, providerChanged))
  }, [availableProviders, provider])

  // #4245: reset skipPermissions whenever the provider changes. The
  // checkbox is hidden for non-TUI providers, but the underlying state
  // survives a provider switch — so a user who ticks the box for
  // claude-tui, tabs to claude-sdk, then tabs back to claude-tui would
  // see the checkbox pre-checked with no fresh warning. Force a
  // re-confirmation by clearing the state on every provider change. The
  // submit-time guard (`provider === 'claude-tui' && skipPermissions`)
  // still acts as belt + braces in case this reset races a submit.
  useEffect(() => {
    setSkipPermissions('inherit')
    // #6689: reset the codex sandbox to the default on every provider change so
    // a stale (e.g. danger-full-access) selection can't survive a provider
    // round-trip and silently apply to a fresh codex session.
    setCodexSandbox('')
  }, [provider])

  // #4340: gate the Create button on the selected provider being ready.
  // Pre-#4340 the dropdown disabled unready options so they couldn't be
  // selected; now we let the user navigate to any provider to read its
  // fix-hint, but still refuse to submit until auth.ready === true. We
  // resolve `selectedProviderUnready` once and reuse it for the panel +
  // submit gate + button disabled state.
  const selectedProviderInfo = availableProviders.find(p => p.name === provider)
  // #8704: the saved/previous provider is not offered by this server and the
  // user has not chosen another one yet. Create stays disabled until they do.
  const providerNotChosen = availableProviders.length > 0 && provider === ''
  const codexSandboxDefaultLabel = codexSandboxDefaultText(selectedProviderInfo?.codexSandboxDefault)
  const selectedConnection = selectedProviderInfo?.connections?.find(connection => connection.id === connectionId)
  const connectionMissing = connectionId !== '' && !selectedConnection
  const selectedConnectionUnready = selectedConnection?.readiness.state === 'blocked' || selectedConnection?.readiness.state === 'unsupported'
  const selectedProviderUnready = selectedConnection
    ? selectedConnectionUnready
    : selectedProviderInfo?.auth?.ready === false
  const selectedProviderAutoUnsupported = selectedProviderInfo?.capabilities?.autoPermissionMode === false
  // #8619: the server's `allowAutoPermissionMode` opt-in, advertised in
  // auth_ok.capabilities.autoPermissionMode. `false` means the gate is off and
  // a switch to Auto would be refused (AUTO_MODE_DISABLED_BY_CONFIG);
  // `undefined` is an older daemon that does not advertise it, which leaves
  // the picker exactly as it was (the server still enforces the gate itself).
  const autoPermissionModeGateOff = autoPermissionModeAllowed === false
  const selectedProviderAutoBlocked = selectedProviderAutoUnsupported || autoPermissionModeGateOff
  // The REASON a mode cannot be picked, rendered in the Permissions section
  // itself (not only as a disabled option's tooltip), so a user sees why
  // before they create the session. The adapter reason wins: a provider with
  // no Auto at all stays unavailable however the server is configured. #8222:
  // the same note also names any other mode this provider cannot honour (Plan
  // on claude-tui), which used to show only as an "(unavailable)" suffix.
  // #9729: the list describes the provider chosen HERE. The client holds a
  // roster only for the active session's provider, so the options come from one
  // store-core function: the chosen provider's own roster (or the standard four
  // modes), each marked selectable from the chosen provider's capabilities.
  const permissionOptions = deriveCreatePermissionModeOptions({
    byProvider: permissionModesByProvider,
    provider,
    capabilities: selectedProviderInfo?.capabilities,
    autoGateOff: autoPermissionModeGateOff,
  })
  const otherUnsupportedModeLabels = permissionOptions
    .filter(m => m.id !== 'auto' && !m.supported)
    .map(m => PERMISSION_MODE_LABELS[m.id] ?? m.label)
  const selectedProviderName = PROVIDER_LABELS[provider] || provider
  const autoUnavailableNote: string | null = derivePermissionModeNote({
    providerLabel: selectedProviderName,
    autoAdapterUnsupported: selectedProviderAutoUnsupported,
    autoGateOff: autoPermissionModeGateOff,
    otherUnsupportedLabels: otherUnsupportedModeLabels,
  })
  // #8222: connections that cannot be picked, with the daemon's reason.
  const blockedConnectionNotes = deriveBlockedConnectionNotes(selectedProviderInfo?.connections, connectionId)
  const blockedConnectionIds = blockedConnectionNotes.map((_, i) => `connection-blocked-${i}`)
  // The selected connection's route line carries its readiness message. When
  // that connection is blocked it is the reason, so the select points at it, and
  // an empty message gets the same fallback the notes above use.
  const selectedRouteMessage = selectedConnection && selectedConnectionUnready && !selectedConnection.readiness.message?.trim()
    ? connectionReadinessText(selectedConnection.readiness.state, null)
    : selectedConnection?.readiness.message

  // A mode selected for the previous provider must not survive a provider
  // switch when the new adapter cannot enforce it, or the server's gate is off.
  // Auto falls back to Approve as it always has; any other unselectable mode
  // (Plan on a provider with no plan mode, #9729) falls back to the server
  // default, which the select then shows.
  const pickedPermissionOption = permissionOptions.find(m => m.id === permissionMode)
  const pickedPermissionUnselectable = pickedPermissionOption !== undefined && !pickedPermissionOption.selectable
  useEffect(() => {
    if (permissionMode === 'auto' && selectedProviderAutoBlocked) setPermissionMode('approve')
    else if (pickedPermissionUnselectable) setPermissionMode('')
  }, [permissionMode, selectedProviderAutoBlocked, pickedPermissionUnselectable])

  // #9145: the ONE source for what the Advanced section submits. `submit` spreads
  // it into onCreate and the collapsed toggle's summary is derived from it, so
  // the disclosure cannot drift from the payload.
  const advancedChoices = useMemo<AdvancedChoices>(() => ({
    permissionMode: permissionMode || undefined,
    worktree: effectiveWorktree || undefined,
    environmentId: environmentId || undefined,
    // #4208/#4244: only the TUI provider forwards skipPermissions. Tri-state:
    // 'inherit' -> undefined (server default wins), 'on' -> true, 'off' -> false
    // (overrides a server launched with --dangerously-skip-permissions).
    skipPermissions: provider === 'claude-tui'
      ? (skipPermissions === 'on' ? true : skipPermissions === 'off' ? false : undefined)
      : undefined,
    // #6689/#6903: codex only, and only when explicitly picked ('' = Default -> omit).
    codexSandbox: provider === CODEX_PROVIDER && codexSandbox ? codexSandbox : undefined,
  }), [permissionMode, effectiveWorktree, environmentId, skipPermissions, codexSandbox, provider])
  const advancedSummary = useMemo(() => {
    const parts: string[] = []
    if (advancedChoices.permissionMode) parts.push(`permission mode: ${PERMISSION_MODE_LABELS[advancedChoices.permissionMode] ?? advancedChoices.permissionMode}`)
    if (advancedChoices.codexSandbox) parts.push(`Codex sandbox: ${CODEX_SANDBOX_MODE_META.find(m => m.id === advancedChoices.codexSandbox)?.label ?? advancedChoices.codexSandbox}`)
    if (advancedChoices.skipPermissions !== undefined) parts.push(advancedChoices.skipPermissions ? 'permission prompts: skipped' : 'permission prompts: required')
    if (advancedChoices.environmentId) parts.push(`environment: ${environments.find(e => e.id === advancedChoices.environmentId)?.name ?? advancedChoices.environmentId}`)
    if (advancedChoices.worktree) parts.push('worktree isolation')
    return parts.join(', ')
  }, [advancedChoices, environments])

  const submit = useCallback(() => {
    // #9792: the daemon refuses a path this long, so do not send one.
    if (cwdValRef.current.trim().length > MAX_CWD_LENGTH) return
    const trimmed = nameValRef.current.trim()
    if (!trimmed && !projectNaming) {
      flushSync(() => setNameError('Session name is required'))
      return
    }
    // #4340: refuse to create a session against an unready provider. The
    // fix-hint panel tells the user what to do; the Create button is also
    // visually disabled, but the click path checks here for defence in
    // depth (e.g. keyboard activation racing a store update).
    if (selectedProviderUnready || connectionMissing) return
    // #8704: no provider chosen (the saved one is not offered): never guess.
    if (!provider) return
    if (permissionMode === 'auto' && selectedProviderAutoBlocked) return
    // Backstop behind the reset effect above: a click cannot normally reach this.
    if (pickedPermissionUnselectable) return
    const model = resolveCreateSessionModel(provider, defaultModel, modelsByProvider)
    onCreate({
      name: trimmed || undefined,
      ...(trimmed && nameManuallyEdited ? { nameExplicit: true } : {}),
      cwd: cwdValRef.current.trim(),
      provider, connectionId: connectionId || undefined, model, ...advancedChoices,
    })
  }, [onCreate, provider, connectionId, defaultModel, modelsByProvider, advancedChoices, selectedProviderUnready, connectionMissing, selectedProviderAutoBlocked, pickedPermissionUnselectable, projectNaming, nameManuallyEdited])

  const selectSuggestion = useCallback((path: string) => {
    setCwd(path)
    cwdValRef.current = path
    setShowSuggestions(false)
    setSelectedSuggestion(-1)
    if (!nameManuallyEdited) {
      const generated = suggestName(path)
      setName(generated)
      nameValRef.current = generated
    }
  }, [nameManuallyEdited, suggestName])

  const applyBrowseListing = useCallback((listing: DirectoryListing, requestedPath: string) => {
    const responsePath = listing.path || listing.parentPath || ''
    // Update browsePath to the server's canonical path when it differs
    if (responsePath && responsePath !== requestedPath) {
      setBrowsePath(responsePath)
    }
    setBrowseLoading(false)
    if (listing.error) {
      setBrowseError(listing.error)
      setBrowseEntries([])
    } else if (!listing.entries) {
      setBrowseEntries([])
    } else {
      setBrowseError(null)
      setBrowseEntries(listing.entries)
    }
  }, [])

  const handleBrowseNavigate = useCallback((path: string) => {
    setBrowsePath(path)
    setBrowseLoading(true)
    setBrowseEntries([])
    setBrowseError(null)
    const requestedPath = path
    // Any earlier navigation's registration is dropped, so its late reply has
    // no callback to reach.
    cancelBrowseRequest()
    if (listingRequestIdCapable && typeof requestDirectoryListingFor === 'function') {
      // The echoed id identifies this request, so the reply is ours whatever its
      // `path` says (the server answers with the resolved directory).
      browseCancelRef.current = requestDirectoryListingFor(path, nextBrowseNavId(), (listing: DirectoryListing) => {
        applyBrowseListing(listing, requestedPath)
      }, () => {
        // Nothing went out (socket closed / send failed): say so instead of
        // leaving "Loading..." for a reply that cannot come.
        setBrowseLoading(false)
        setBrowseEntries([])
        setBrowseError(`Could not list ${requestedPath}: not connected to the server`)
      })
      return
    }
    setDirectoryListingCallback((listing: DirectoryListing) => {
      // Guard: ignore stale responses from previous navigations (#1584)
      // Normalize paths before comparing — server may expand ~ or add/strip slashes (#1592)
      const responsePath = listing.path || listing.parentPath || ''
      if (!browsePathsMatch(requestedPath, responsePath)) return // stale
      applyBrowseListing(listing, requestedPath)
    })
    requestDirectoryListing(path)
  }, [requestDirectoryListing, setDirectoryListingCallback, requestDirectoryListingFor, listingRequestIdCapable, cancelBrowseRequest, applyBrowseListing])

  const handleBrowseOpen = useCallback(async () => {
    // In Tauri context, use native OS folder picker via IPC command.
    // Detect via __TAURI_INTERNALS__ (consistent with useTauriIPC.ts) rather than
    // __TAURI__ (useTauriEvents.ts) since we need the internals for invoke.
    const tauriInternals = typeof window !== 'undefined'
      ? (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ as
        { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } | undefined
      : undefined
    if (tauriInternals) {
      try {
        const selected = await tauriInternals.invoke('pick_directory', {
          defaultPath: trimmedCwd || initialCwd || defaultCwd || undefined,
        }) as string | null
        if (selected) {
          setCwd(selected)
          cwdValRef.current = selected
          if (!nameManuallyEdited) {
            const generated = suggestName(selected)
            setName(generated)
            nameValRef.current = generated
          }
        }
        return
      } catch {
        // Fall through to server-based browser on error
      }
    }
    // Web context (or Tauri fallback): use server-based directory browser
    const startPath = lookupCwd || initialCwd || defaultCwd || '/'
    // #9776: the browser replaces the Browse button; when it closes, focus goes back
    // to Browse (see the effect on `browsing`).
    returnFocusToBrowseRef.current = true
    setBrowsing(true)
    handleBrowseNavigate(startPath)
  }, [trimmedCwd, lookupCwd, initialCwd, defaultCwd, handleBrowseNavigate, nameManuallyEdited, suggestName])

  // #9776: Browse is unmounted while the folder browser is open, so closing the
  // browser (Select or Cancel) remounts it and focus is put back on it. Browse, not
  // the Working directory field: it is the control the person pressed, so Tab
  // continues from where they were, and Select has just filled the field in.
  const browseButtonRef = useRef<HTMLButtonElement>(null)
  const returnFocusToBrowseRef = useRef(false)
  useEffect(() => {
    if (browsing || !returnFocusToBrowseRef.current) return
    returnFocusToBrowseRef.current = false
    browseButtonRef.current?.focus()
  }, [browsing])

  const handleBrowseSelect = useCallback((path: string) => {
    setCwd(path)
    cwdValRef.current = path
    setBrowsing(false)
    setDirectoryListingCallback(null)
    cancelBrowseRequest()
    if (!nameManuallyEdited) {
      const generated = suggestName(path)
      setName(generated)
      nameValRef.current = generated
    }
  }, [nameManuallyEdited, suggestName, setDirectoryListingCallback, cancelBrowseRequest])

  const handleBrowseCancel = useCallback(() => {
    setBrowsing(false)
    setDirectoryListingCallback(null)
    cancelBrowseRequest()
  }, [setDirectoryListingCallback, cancelBrowseRequest])

  const handleCwdKeyDown = useCallback((e: KeyboardEvent) => {
    // #8064 — don't let an IME composition's commit key (usually Enter, but
    // Tab-completion lives here too) get read as "complete/submit the path".
    // `keyCode === 229` is the Safari fallback for browsers that don't set
    // `isComposing` reliably.
    if (isImeComposing(e)) return
    const listOpen = showSuggestions && suggestions.length > 0
    // The highlight index is not clamped when the list changes without typing
    // (async autocomplete / knownCwds), so it can point past the end: treat
    // that as "nothing highlighted" rather than reading `undefined`.
    const highlighted = selectedSuggestion >= 0 ? suggestions[selectedSuggestion] : undefined
    // Tab completion — only when the dropdown is visible AND the user has
    // explicitly highlighted a still-valid suggestion (ArrowDown/ArrowUp).
    // #8227: an unhighlighted (or stale-highlight) Tab is navigation, not
    // completion — it used to take the first suggestion, so tabbing past this
    // optional field set a cwd unintentionally. Tab is then left alone and
    // focus moves normally. #8084: Shift+Tab is excluded so it keeps moving
    // focus backward (never completes) — mirrors InputBar.tsx's pickers (#7370).
    if (e.key === 'Tab' && !e.shiftKey && listOpen && highlighted !== undefined) {
      e.preventDefault()
      const completed = highlighted.endsWith('/') ? highlighted : highlighted + '/'
      selectSuggestion(completed)
      return
    }
    if (listOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedSuggestion(i => Math.min(i + 1, suggestions.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedSuggestion(i => Math.max(i - 1, -1))
        return
      }
      if (e.key === 'Enter' && selectedSuggestion >= 0) {
        e.preventDefault()
        // Stale highlight (list shrank): nothing valid was picked, so neither
        // submit nor change the cwd — just drop the highlight.
        if (highlighted === undefined) setSelectedSuggestion(-1)
        else selectSuggestion(highlighted)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setShowSuggestions(false)
        return
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      submit()
    }
  }, [showSuggestions, suggestions, selectedSuggestion, selectSuggestion, submit])

  const handleNameKeyDown = useCallback((e: KeyboardEvent) => {
    // #8064 — don't let an IME composition's commit key (usually Enter) get
    // read as "submit the session name". `keyCode === 229` is the Safari
    // fallback for browsers that don't set `isComposing` reliably.
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      submit()
    }
  }, [submit])

  return (
    <Modal open={open} onClose={onClose} title="New Session" closeOnBackdrop={false} contentClassName="modal-content--session-form">
      <input
        type="text"
        placeholder={projectNaming ? 'Leave blank to name it after the project (e.g. chroxy 7)' : 'Session name'}
        aria-label="Session name"
        value={name}
        onChange={e => {
          const val = e.target.value
          setName(val)
          nameValRef.current = val
          setNameManuallyEdited(true)
          setNameError('')
        }}
        onKeyDown={handleNameKeyDown}
        autoComplete="off"
        aria-invalid={nameError ? true : undefined}
        aria-describedby={nameError ? 'session-name-error' : undefined}
      />
      {nameError && (
        <span id="session-name-error" className="form-error" role="alert">
          {nameError}
        </span>
      )}
      {browsing ? (
        <DirectoryBrowser
          entries={browseEntries}
          currentPath={browsePath}
          loading={browseLoading}
          error={browseError}
          onNavigate={handleBrowseNavigate}
          onSelect={handleBrowseSelect}
          onCancel={handleBrowseCancel}
        />
      ) : (
        <>
          <div className="cwd-input-row">
            <div className="cwd-combobox">
              <input
                ref={cwdInputRef}
                type="text"
                placeholder="Working directory (optional)"
                aria-label="Working directory"
                value={cwd}
                onChange={e => {
                  const val = e.target.value
                  setCwd(val)
                  cwdValRef.current = val
                  setShowSuggestions(true)
                  setSelectedSuggestion(-1)
                }}
                onFocus={() => setShowSuggestions(true)}
                onBlur={() => {
                  // Delay to allow click on suggestion
                  setTimeout(() => setShowSuggestions(false), 150)
                }}
                onKeyDown={handleCwdKeyDown}
                autoComplete="off"
                role="combobox"
                aria-expanded={showSuggestions && suggestions.length > 0}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={showSuggestions && selectedSuggestion >= 0 ? `${listboxId}-opt-${selectedSuggestion}` : undefined}
                aria-invalid={cwdTooLong ? true : undefined}
                aria-describedby={cwdTooLong ? 'cwd-too-long' : undefined}
              />
              {suggestions.length > 0 && (
                <button
                  type="button"
                  className="cwd-dropdown-toggle"
                  tabIndex={-1}
                  aria-label="Show directory suggestions"
                  onClick={() => {
                    setShowSuggestions(!showSuggestions)
                    cwdInputRef.current?.focus()
                  }}
                >
                  <span className="cwd-dropdown-arrow" />
                </button>
              )}
              {showSuggestions && suggestions.length > 0 && (
                <ul id={listboxId} className="cwd-suggestions" role="listbox">
                  {suggestions.map((path, i) => {
                    const label = basename(path)
                    return (
                      <li
                        key={path}
                        id={`${listboxId}-opt-${i}`}
                        role="option"
                        aria-selected={i === selectedSuggestion}
                        className={`cwd-suggestion${i === selectedSuggestion ? ' selected' : ''}`}
                        onMouseDown={e => {
                          e.preventDefault()
                          selectSuggestion(path)
                        }}
                      >
                        <span className="cwd-suggestion-name">{label}</span>
                        <span className="cwd-suggestion-path">{path}</span>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
            <button
              ref={browseButtonRef}
              type="button"
              className="cwd-browse-btn"
              onClick={handleBrowseOpen}
              aria-label="Browse directories"
            >
              Browse...
            </button>
          </div>
          {trimmedCwd && !cwdTooLong && !suggestions.includes(trimmedCwd) && (
            <span className="cwd-hint">New directory — session will start here</span>
          )}
          {showBrowseNote && (
            <span className="cwd-browse-note" data-testid="cwd-not-browsable">
              Browse can't list this directory (it is outside your home folder and any workspace roots). You can still try to create a session here, or pick a directory inside your home folder or a workspace root.
            </span>
          )}
          {currentPreset && (
            <div className="repo-preset-disclosure" data-testid="repo-preset-disclosure">
              <button
                type="button"
                className="repo-preset-summary"
                data-testid="repo-preset-summary"
                onClick={() => setExpandedPresetCwd(v => (v === lookupCwd ? null : lookupCwd))}
                aria-expanded={presetExpanded}
              >
                {currentPreset.trustState === 'pending' ? (
                  <span>Repo preset pending review — approve it in the repo drawer to apply</span>
                ) : currentPreset.active ? (
                  <span>
                    Repo preset applies: preamble {currentPreset.preambleLength} chars
                    {currentPreset.seedLength > 0 ? ` · seed ${currentPreset.seedLength} chars` : ' · no seed'}
                    {currentPreset.capped ? ' · capped' : ''} — view
                  </span>
                ) : (
                  <span>Repo preset present but disabled</span>
                )}
              </button>
              {presetExpanded && (
                <div className="repo-preset-detail" data-testid="repo-preset-detail">
                  {currentPreset.preamble && (
                    <div className="repo-preset-field">
                      <div className="repo-preset-label">Preamble (system prompt, every turn)</div>
                      <pre className="repo-preset-text" data-testid="repo-preset-preamble">{currentPreset.preamble}</pre>
                    </div>
                  )}
                  {currentPreset.seed && (
                    <div className="repo-preset-field">
                      <div className="repo-preset-label">Seed (staged editable into the composer)</div>
                      <pre className="repo-preset-text" data-testid="repo-preset-seed">{currentPreset.seed}</pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {/* Outside the browsing switch: while the folder browser replaces the field, the
          stored path is still too long and Create is still refused, so the reason stays. */}
      {cwdTooLong && (
        <span id="cwd-too-long" className="form-error" role="alert">
          That path is too long: the daemon accepts at most {MAX_CWD_LENGTH} characters.
        </span>
      )}
      <div className="provider-section">
        <div className="provider-select">
          <label htmlFor="provider-select">Provider</label>
          <select
            id="provider-select"
            title={PROVIDER_LABELS[provider] || provider}
            value={provider}
            onChange={e => setProvider(e.target.value)}
            aria-label="Select provider"
          >
            {provider === '' && <option value="" disabled>Choose a provider</option>}
            {availableProviders.length > 0
              ? availableProviders.map(p => {
                  // #9747: a connection with its own credential is enough.
                  const unready = p.auth?.ready === false && !p.connections?.some(c => c.readiness.state === 'ready')
                  // #4340: keep <option> labels short. Pre-#4340 the full
                  // auth.hint was inlined here ("Codex (CLI) — set
                  // OPENAI_API_KEY or run `codex login`"); native <select>
                  // rendering truncated long labels in some browser/OS
                  // combos and backticks rendered as literal characters.
                  // The hint now surfaces in the help panel below the
                  // dropdown — see provider-fix-hint. We keep the option
                  // enabled (vs the pre-#4340 disabled=true) so the user
                  // can navigate to any provider to read its fix-hint;
                  // submit is gated separately on auth.ready.
                  const baseLabel = PROVIDER_LABELS[p.name] || p.name
                  const optionLabel = unready ? `${baseLabel} (unavailable)` : baseLabel
                  // Mirror the live detail via title= so desktop hover
                  // tooltips still work for users who don't navigate to
                  // the option. Mobile/touch users see the panel instead.
                  const tooltip = unready ? (p.auth?.detail || p.auth?.hint || 'credentials missing') : getProviderInfo(p.name).tooltip
                  return (
                    <option
                      key={p.name}
                      value={p.name}
                      title={tooltip}
                    >
                      {optionLabel}
                    </option>
                  )
                })
              : <>
                  <option value="claude-sdk" title="Claude Code (SDK)">Claude Code (SDK)</option>
                  <option value="claude-cli" title="Claude Code (CLI)">Claude Code (CLI)</option>
                </>
            }
          </select>
          {providerNotChosen && (
            <span id="provider-not-offered-notice" className="provider-fix-hint" role="alert" data-testid="provider-not-offered-notice">
              <span className="provider-fix-hint-body">
                {providerNotOfferedText(defaultProvider, availableProviders)}
              </span>
            </span>
          )}
          {/* #8265: say where the preselection came from, so a saved
              override is never mistaken for the daemon's default. */}
          {provider === defaultProvider && defaultProviderSource !== 'builtin' ? (
            <span className="provider-billing-hint" data-testid="provider-default-source">
              {defaultProviderSource === 'user'
                ? 'Your default, from Settings → Session Defaults'
                : 'Server default'}
            </span>
          ) : null}
          {provider === 'claude-cli' ? (
            <span className="provider-fix-hint" data-testid="provider-user-settings-warning">
              <span className="provider-fix-hint-body">
                On a standard server this registers Chroxy's permission hook in your user-level Claude settings
                (<code>~/.claude/settings.json</code>), which affects Claude sessions outside Chroxy too.
                A server started with its own config directory keeps the hook inside that directory instead.
              </span>
            </span>
          ) : null}
          <SessionDefaultsNoticeBanner provider={provider} />

          {selectedProviderInfo?.connections?.length ? (
            <div className="form-group" data-testid="agent-connection-field">
              <label htmlFor="connection-select">Connection</label>
              <select
                id="connection-select"
                title={selectedConnection ? connectionOptionLabel(selectedConnection) : undefined}
                value={connectionId}
                onChange={e => setConnectionId(e.target.value)}
                aria-describedby={joinDescribedBy(...blockedConnectionIds, selectedConnectionUnready && 'connection-route')}
              >
                {connectionMissing && <option value={connectionId} disabled>No longer available, choose another</option>}
                {selectedProviderInfo.connections.map(connection => (
                  <option
                    key={connection.id}
                    value={connection.id}
                    title={connectionOptionLabel(connection)}
                    disabled={connection.readiness.state === 'blocked' || connection.readiness.state === 'unsupported'}
                  >
                    {connectionOptionLabel(connection)}
                  </option>
                ))}
              </select>
              {/* #8222: a blocked or unsupported connection is a disabled
                  <option>, which can never become the selection, so the line
                  below never shows its readiness message. List each one here.
                  Text is the daemon's, rendered as plain text. */}
              {blockedConnectionNotes.map((note, i) => (
                <DisabledReason
                  key={note.id}
                  id={`connection-blocked-${i}`}
                  reason={note.text}
                  testId="connection-blocked-note"
                />
              ))}
              {selectedConnection ? (
                <p id="connection-route" className="field-hint" data-testid="agent-connection-route">
                  {selectedConnection.runtime.id} · {selectedConnection.execution.inference} inference · {selectedRouteMessage}
                </p>
              ) : null}
            </div>
          ) : null}
          {/* Live auth detail from the server (#3404 audit F5) wins over the
              static date-gated fallback so the user sees the actual billing
              identity, not a generic "uses API credits" hint. The fallback
              itself is era-gated client-side (#5629) so a client that renders
              before the live provider list arrives still shows the right
              subscription-vs-credit-pool copy. Suppressed when the selected
              provider is unready — the fix-hint panel below replaces it so the
              user isn't reading billing copy for a provider they can't launch. */}
          {(() => {
            const live = availableProviders.find(p => p.name === provider)?.auth
            const text = selectedProviderUnready ? null : (connectionBillingText(selectedConnection) || live?.detail || providerBillingFallback(provider))
            if (text) {
              return (
                <span
                  className="provider-billing-hint"
                  data-testid="provider-billing-hint"
                  data-source={live?.source ?? 'static'}
                >
                  {text}
                </span>
              )
            }
            // #8231: one line saying what the chosen provider is, shown ONLY when
            // no billing hint is (the live auth detail is the better, current
            // statement and the static tooltip would duplicate or contradict it).
            // The same text the option title= carries, but visible without
            // hovering — a native <select> has no per-option description on
            // touch or keyboard.
            return (
              <span className="provider-description" data-testid="provider-description">
                {getProviderInfo(provider).tooltip}
              </span>
            )
          })()}
        </div>
        {/* #4340: richer fix-hint affordance for disabled providers. The
            pre-#4340 inline `<option>` label couldn't render long hints
            cleanly (truncation + literal backticks + hover-only title).
            This panel appears under the dropdown when the selected
            provider is unready, surfacing the full auth.detail / auth.hint
            with backtick-wrapped tokens promoted to `<code>` so commands
            like `codex login` look like commands. */}
        {selectedProviderUnready && (() => {
          const live = availableProviders.find(p => p.name === provider)?.auth
          const hint = live?.hint || 'credentials missing'
          const detail = live?.detail
          return (
            <div
              id="provider-fix-hint"
              className="provider-fix-hint"
              data-testid="provider-fix-hint"
              role="status"
              aria-live="polite"
            >
              <span className="provider-fix-hint-label">How to enable:</span>{' '}
              <span className="provider-fix-hint-body">
                {renderHintWithCode(hint).map((part, i) =>
                  typeof part === 'string'
                    ? <span key={i}>{part}</span>
                    : <code key={i}>{part.code}</code>,
                )}
              </span>
              {detail && detail !== hint && (
                <span className="provider-fix-hint-detail">
                  {renderHintWithCode(detail).map((part, i) =>
                    typeof part === 'string'
                      ? <span key={i}>{part}</span>
                      : <code key={i}>{part.code}</code>,
                  )}
                </span>
              )}
            </div>
          )
        })()}
        {availableProviders.length > 0 && (() => {
          const selected = availableProviders.find(p => p.name === provider)
          if (!selected?.capabilities) return null
          const badges = CAPABILITY_BADGES.filter(([key]) => selected.capabilities[key])
          if (badges.length === 0) return null
          return (
            <div className="provider-capabilities" data-testid="provider-capabilities">
              {badges.map(([key, label]) => (
                // #5026: data-capability lets CSS pick out the
                // containerized badge for a distinct chrome so the eye
                // reads "this provider is sandboxed" at a glance,
                // without changing how the other badges render.
                <span
                  key={label}
                  className="capability-badge"
                  data-capability={key}
                >{label}</span>
              ))}
            </div>
          )
        })()}
        {/* #6312: a non-blocking limitation note for a reduced-capability
            provider (notably claude-tui — no plan mode / streaming / model
            switch). Explains the absent affordances rather than leaving the
            user to infer the gap from a missing control. */}
        {availableProviders.length > 0 && (() => {
          const selected = availableProviders.find(p => p.name === provider)
          const note = buildProviderLimitationNote(selected?.capabilities)
          if (!note) return null
          return (
            <div className="provider-limitation-note" data-testid="provider-limitation-note">
              {note}
            </div>
          )
        })()}
        {/* #5026: when a containerized provider is selected and the
            user hasn't yet picked an environment, hint at the Environments
            panel as the path for customising image / memory / cpu /
            containerUser. The provider will fall back to its built-in
            defaults (node:22-slim, 2g, 2 cpus, chroxy user) when launched
            without an environmentId. Once an environment is selected we
            hide the hint — the Environment dropdown's own form-hint
            ("Connect to a persistent environment container") takes over
            and tells the user what they'll get. (#5036 Copilot review:
            without the !environmentId gate, the hint and the dropdown
            both ended up describing the same thing.) */}
        {availableProviders.length > 0 && selectedProviderInfo?.capabilities?.containerized && !selectedProviderUnready && !environmentId && (
          <div
            className="provider-container-hint"
            data-testid="provider-container-hint"
            role="note"
          >
            <span className="provider-container-hint-label">Container settings:</span>{' '}
            <span className="provider-container-hint-body">
              {environments.length > 0
                ? 'Pick an Environment in Advanced to use its image / memory / CPU. Otherwise the provider defaults apply (node:22-slim, 2g RAM, 2 CPUs).'
                : 'Uses the provider defaults (node:22-slim, 2g RAM, 2 CPUs). Open the Environments panel to create one with a custom image / memory / CPU / container user.'}
            </span>
          </div>
        )}
      </div>
      <div className="advanced-toggle">
        <button
          type="button"
          className="advanced-toggle-btn"
          onClick={() => setShowAdvanced(!showAdvanced)}
          aria-expanded={showAdvanced}
        >
          {showAdvanced ? '\u25BC' : '\u25B6'} Advanced
          {/* #8221/#9145: disclose every submitted choice even while its control is hidden. */}
          {!showAdvanced && advancedSummary && (
            <span data-testid="advanced-summary" className="advanced-summary">{` (${advancedSummary})`}</span>
          )}
        </button>
      </div>
      {showAdvanced && (
        <div className="advanced-section" data-testid="advanced-section">
          <div className="form-field">
            <label htmlFor="permission-mode-select">Permission mode</label>
            <select
              id="permission-mode-select"
              title={permissionMode ? (PERMISSION_MODE_LABELS[permissionMode] ?? permissionMode) : 'Server default'}
              value={permissionMode}
              onChange={e => setPermissionMode(e.target.value)}
              aria-label="Permission mode"
              // #8619: the reason Auto is disabled is part of the select's
              // description, so a screen reader announces it on focus.
              aria-describedby={autoUnavailableNote ? 'permission-mode-hint permission-mode-auto-note' : 'permission-mode-hint'}
            >
              <option value="" title="Server default">Server default</option>
              {/* #9729: one option per mode for the provider chosen in this
                  dialog; a mode it cannot honour is listed, disabled, with the
                  reason in its label. */}
              {permissionOptions.map((m) => {
                const unsupported = !m.supported
                // #8222: the same wording the session header uses, built once
                // in store-core: it names the provider the mode is missing from.
                const unsupportedLabel = unsupportedPermissionModeLabel(m.label, selectedProviderName)
                return (
                  <option key={m.id} value={m.id} disabled={!m.selectable} title={unsupported ? unsupportedLabel : m.gated ? `${m.label} (disabled on this server)` : m.label}>
                    {unsupported
                      ? unsupportedLabel
                      : m.gated
                        ? `${m.label} (disabled on this server)`
                        : m.label}
                  </option>
                )
              })}
            </select>
            {/* #8619: why Auto cannot be picked, in the Permissions section
                itself. A disabled <option>'s tooltip is not shown by most
                browsers and never before the picker is opened; this note is
                visible whichever mode is currently selected. */}
            {autoUnavailableNote && (
              <div
                id="permission-mode-auto-note"
                className="form-hint"
                role="note"
                data-testid="permission-mode-auto-note"
              >
                {autoUnavailableNote}
              </div>
            )}
            <span id="permission-mode-hint" className="form-hint">
              {/* #4019/#7845: use a server description only when its provider,
                  support bit, and enforcement metadata match the selected
                  provider. Otherwise derive conservative selected-provider
                  copy so an active session cannot lend its guarantee to the
                  session being created. */}
              {(() => {
                if (!permissionMode) {
                  return 'Uses whatever the server’s --default-permission-mode was set to (usually Approve).'
                }
                const picked = permissionOptions.find((m) => m.id === permissionMode)
                const enforcement = picked?.enforcement ?? 'unknown'
                const selected = picked?.rosterEntry
                const metadataMatchesSelectedProvider = selected !== null && selected !== undefined
                  && selected.supported === picked?.supported
                  && selected.enforcement === enforcement
                if (selected?.description && metadataMatchesSelectedProvider) return selected.description
                return selectedProviderPermissionModeDescription(provider, permissionMode, enforcement)
              })()}
            </span>
          </div>
          {/* #6689: Codex-only sandbox selector. Codex applies the sandbox at
              thread start, so this is a create-time choice; changing it later
              needs a new session (see docs/design/codex-permission-model.md §5).
              Hidden for every non-codex provider (they ignore the field). The
              options + labels are single-sourced from CODEX_SANDBOX_MODE_META so
              the picker can't drift from the wire enum. */}
          {provider === CODEX_PROVIDER && (
            <div className="form-field" data-testid="codex-sandbox-field">
              <label htmlFor="codex-sandbox-select">Codex sandbox</label>
              <select
                id="codex-sandbox-select"
                title={CODEX_SANDBOX_MODE_META.find(m => m.id === codexSandbox)?.label ?? codexSandboxDefaultLabel}
                data-testid="codex-sandbox-select"
                value={codexSandbox}
                onChange={e => setCodexSandbox(e.target.value as '' | CodexSandboxMode)}
                aria-label="Codex sandbox mode"
                aria-describedby="codex-sandbox-hint"
              >
                {/* #6903: "Default" forwards no codexSandbox, so the daemon's
                    CHROXY_CODEX_SANDBOX floor (else workspace-write) is honored
                    — matching the mobile app's Default-provider omit path. */}
                <option value="" title={codexSandboxDefaultLabel}>{codexSandboxDefaultLabel}</option>
                {CODEX_SANDBOX_MODE_META.map((m) => (
                  <option key={m.id} value={m.id} title={m.label}>{m.label}</option>
                ))}
              </select>
              <span id="codex-sandbox-hint" className="form-hint">
                {codexSandbox === ''
                  ? "Use the daemon's configured sandbox (CHROXY_CODEX_SANDBOX)."
                  : CODEX_SANDBOX_MODE_META.find((m) => m.id === codexSandbox)?.description
                    ?? 'Controls how much of the filesystem the Codex sandbox may write.'}
              </span>
            </div>
          )}
          <div className="form-field form-field--checkbox">
            <label className="checkbox-label">
              <input
                type="checkbox"
                id="worktree-checkbox"
                checked={effectiveWorktree}
                onChange={e => setWorktree(e.target.checked)}
                disabled={worktreeSwitch.disabled}
                aria-describedby="worktree-hint"
              />
              <span className="label-text">Isolate filesystem (worktree)</span>
            </label>
            {/* #7332: the checkbox is disabled only while the (optional-looking)
                Working directory is empty, so the hint states that blocker
                first. A `title` on the disabled input would never render. */}
            <span id="worktree-hint" className="form-hint">
              {worktreeSwitch.hint}
            </span>
          </div>
          {/* #4208/#4244: TUI-only opt-in to spawn `claude --dangerously-skip-permissions`.
              Hidden for non-TUI providers because:
                - claude-sdk / claude-byok don't accept the flag (different bin)
                - claude-cli already has its own `--dangerously-skip-permissions`
                  wiring on `chroxy resume`, not on create_session
                - docker-* and codex/gemini don't have a comparable concept
              Tri-state radio group (#4244) so the user can submit an explicit
              `false` to override a server launched with
              `chroxy start --dangerously-skip-permissions` (server-wide
              defaultSkipPermissions: true). The submit handler double-checks
              the provider before forwarding the flag. */}
          {provider === 'claude-tui' && (
            <div className="form-field" data-testid="skip-permissions-field" role="radiogroup" aria-labelledby="skip-permissions-legend" aria-describedby="skip-permissions-hint">
              <span id="skip-permissions-legend" className="form-field-label">
                Permission prompts
              </span>
              <label className="radio-label">
                <input
                  type="radio"
                  name="skip-permissions"
                  data-testid="skip-permissions-radio-inherit"
                  value="inherit"
                  checked={skipPermissions === 'inherit'}
                  onChange={() => setSkipPermissions('inherit')}
                />
                <span className="label-text">Use server default</span>
              </label>
              <label className="radio-label">
                <input
                  type="radio"
                  name="skip-permissions"
                  data-testid="skip-permissions-radio-off"
                  value="off"
                  checked={skipPermissions === 'off'}
                  onChange={() => setSkipPermissions('off')}
                />
                <span className="label-text">Require permission prompts (override server default)</span>
              </label>
              <label className="radio-label">
                <input
                  type="radio"
                  name="skip-permissions"
                  data-testid="skip-permissions-radio-on"
                  value="on"
                  checked={skipPermissions === 'on'}
                  onChange={() => setSkipPermissions('on')}
                />
                <span className="label-text">Skip permission prompts (dangerous)</span>
              </label>
              <span id="skip-permissions-hint" className="form-hint form-hint--warning">
                &ldquo;Skip&rdquo; spawns the claude TUI with <code>--dangerously-skip-permissions</code> and
                disables chroxy&rsquo;s tool-call gate entirely. Every tool runs with no
                prompt and no audit trail. Use only in trusted contexts (e.g. isolated
                workspace, throwaway worktree, or container).
              </span>
            </div>
          )}
          {environments.length > 0 && (
            <div className="form-field">
              <label htmlFor="env-select">Environment</label>
              <select
                id="env-select"
                title={environments.find(e => e.id === environmentId)?.name ?? 'None (ephemeral container)'}
                value={environmentId}
                onChange={e => setEnvironmentId(e.target.value)}
                aria-describedby="env-hint"
              >
                <option value="" title="None (ephemeral container)">None (ephemeral container)</option>
                {environments.filter(e => e.status === 'running').map(e => (
                  <option key={e.id} value={e.id} title={`${e.name} (${e.image})`}>{e.name} ({e.image})</option>
                ))}
              </select>
              <span id="env-hint" className="form-hint">
                Connect to a persistent environment container
              </span>
            </div>
          )}
        </div>
      )}
      {serverError && (
        <span className="form-error" role="alert">{serverError}</span>
      )}
      <div className="modal-buttons">
        <button className="btn-modal-cancel" onClick={onClose} type="button">
          Cancel
        </button>
        <button
          className="btn-modal-create"
          onClick={submit}
          type="button"
          disabled={isCreating || selectedProviderUnready || connectionMissing || providerNotChosen || cwdTooLong}
          // #8222: tie the disabled button to the reason already on screen:
          // the fix hint (provider/connection not ready) or the "choose a
          // provider" notice. Only while that element is rendered.
          aria-describedby={cwdTooLong ? 'cwd-too-long' : selectedProviderUnready ? 'provider-fix-hint' : providerNotChosen ? 'provider-not-offered-notice' : undefined}
          title={cwdTooLong ? 'The working directory path is too long' : providerNotChosen ? 'Choose a provider first' : selectedProviderUnready ? 'Selected provider is not configured — see fix-hint above' : undefined}
        >
          {isCreating ? 'Creating...' : 'Create'}
        </button>
      </div>
    </Modal>
  )
}
