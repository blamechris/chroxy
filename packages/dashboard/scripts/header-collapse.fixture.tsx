import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { formatThinkingLevelLabel } from '@chroxy/protocol'
import { AppHeader, type AppHeaderProps } from '../src/components/AppHeader'
import { ReconnectBanner, type ReconnectBannerProps } from '../src/components/ReconnectBanner'

// #8629: mount the REAL AppHeader (every zone: logo/version/status dot, the
// model/permission/sandbox/thinking/effective controls, the dev-preview and CI
// chips, the bell and the overflow menu) with the production stylesheet, at
// whatever width the test gives the page. The layout test measures what the
// header really does with a crowded center column: which controls stay inline,
// which move into the overflow menu, and whether the right-hand group stays on
// screen.
//
// The thinking roster is the codex binary's own and arrives on the query string
// (`?levels=a,b,c&selected=c`), for the same reason as header-layout.fixture.tsx:
// scripts/lint-thinking-level-roster.sh keeps a hand-written roster out of every
// source file but a test.
const params = new URLSearchParams(window.location.search)
const LEVEL_IDS = (params.get('levels') ?? '').split(',').filter(Boolean)
const SELECTED_LEVEL = params.get('selected') ?? ''
if (LEVEL_IDS.length === 0 || !LEVEL_IDS.includes(SELECTED_LEVEL)) {
  throw new Error('header-collapse fixture: the test must pass ?levels=<ids>&selected=<id>')
}
// ?sandbox=none drops the codex sandbox badge; ?ci=none drops the CI chip.
const SANDBOX = params.get('sandbox') === 'none' ? null : 'workspace-write' as const
const WITH_CI = params.get('ci') !== 'none'
// ?ciReason=<text> renders the CI chip as "CI unavailable" with that reason (no GitHub
// remote), whatever the provider: header-layout.test.mjs uses a reason with an unbreakable
// word, whose minimum width is what decides whether the right-hand group must wrap (#9420).
const CI_REASON = params.get('ciReason')
// ?variant=acp is a non-Claude provider with no model switch (the smoke-acp stub):
// the read-only model badge instead of selects, the widest CI chip state ("CI
// unavailable" with its reason, no GitHub remote), and nothing else in the center.
const ACP = params.get('variant') === 'acp'
// ?mode=<id> picks the selected permission mode (default: acceptEdits).
const MODE = params.get('mode') ?? 'acceptEdits'
// ?gateOff=1 is the default configuration's permission list (#9713): Auto is advertised but the daemon
// has no `allowAutoPermissionMode`, so the dropdown renders it "Auto (disabled on this server)", and
// Plan is "Plan (unavailable)". Neither can be selected, so neither may widen the select.
const GATE_OFF = params.get('gateOff') === '1'
// ?provider=<id> picks the session's provider (default: codex). A provider label with parentheses
// (`claude-tui`: "Claude Code (TUI)") gives an unsupported mode its widest, nested-parenthesis label (#8222).
const PROVIDER = params.get('provider') ?? 'codex'

const noop = () => {}
const LEVELS = LEVEL_IDS.map(id => ({ id, label: formatThinkingLevelLabel(id) }))
const MODES = [
  { id: 'approve', label: 'Approve', description: 'Approve', supported: true, enforcement: 'unknown' as const },
  { id: 'acceptEdits', label: 'Accept Edits', description: 'Accept Edits', supported: true, enforcement: 'unknown' as const },
  { id: 'auto', label: 'Auto', description: 'Auto', supported: true, enforcement: 'unknown' as const },
]
const GATE_OFF_MODES = [
  ...MODES,
  { id: 'plan', label: 'Plan (unavailable)', description: 'Unavailable', supported: false, enforcement: 'unsupported' as const },
]
const NO_REMOTE_STATUS = {
  type: 'session_pr_status',
  requestId: null,
  sessionId: 's1',
  generatedAt: '2026-08-27T00:00:00.000Z',
  branch: null,
  repo: null,
  pr: null,
  checks: null,
  merge: null,
  reason: CI_REASON ?? 'no GitHub remote',
} as unknown as AppHeaderProps['sessionPrStatus']
const CI_STATUS = {
  type: 'session_pr_status',
  requestId: null,
  sessionId: 's1',
  generatedAt: '2026-08-27T00:00:00.000Z',
  branch: 'feat/x',
  repo: { owner: 'o', name: 'r' },
  pr: { number: 8629, title: 'fixture', url: 'https://example.invalid/pull/8629', headRefOid: 'abc1234def', isDraft: false },
  checks: { state: 'success', counts: { total: 21, passed: 21, failed: 0, pending: 0, skipped: 0, unknown: 0 } },
  merge: { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' },
  reason: null,
} as unknown as AppHeaderProps['sessionPrStatus']

const props = {
  serverVersion: '0.11.10',
  clientVersion: params.get('clientVersion') ?? '0.11.10',
  connectionPhase: 'connected',
  serverPhase: null,
  isConnected: true,
  tunnelReady: true,
  showModelPicker: !ACP,
  availableModels: ACP ? [] : [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
  activeModel: 'gpt-5.5',
  defaultModelId: 'gpt-5.5',
  onModelChange: noop,
  readOnlyModel: ACP ? 'Provider default' : null,
  availablePermissionModes: GATE_OFF ? GATE_OFF_MODES : MODES,
  autoPermissionModeAllowed: GATE_OFF ? false : undefined,
  permissionMode: MODE,
  onPermissionModeChange: noop,
  showPermissionMode: !ACP,
  codexSandbox: ACP ? null : SANDBOX,
  showThinkingLevel: !ACP,
  thinkingLevel: SELECTED_LEVEL,
  thinkingLevels: LEVELS,
  onThinkingLevelChange: noop,
  // The effective readout with nothing reported yet: the "Effective: unknown"
  // text #9076 saw cut to "Effective: unkn...".
  thinkingLevelEffective: true,
  effectiveThinkingLevel: null,
  sessionNotifications: [],
  onSwitchSession: noop,
  isNotificationSessionListed: () => true,
  isNotificationSessionStarting: () => false,
  onMarkNotificationRead: noop,
  onMarkAllNotificationsRead: noop,
  onDismissNotification: noop,
  onNewSession: noop,
  onToggleSkillsPanel: noop,
  showCopyTranscript: false,
  transcriptCopied: false,
  onCopyTranscript: noop,
  onOpenSettings: noop,
  contextPercent: null,
  isBusy: false,
  agentCount: 0,
  provider: ACP ? 'smoke-acp' : PROVIDER,
  costBadgeMode: 'provider-model',
  devPreviews: [],
  onCloseDevPreview: noop,
  sessionPrStatus: WITH_CI ? (ACP || CI_REASON !== null ? NO_REMOTE_STATUS : CI_STATUS) : null,
  // The "Preview HTTP service" disclosure the real header carries beside the chips.
  onOpenDevPreview: () => true,
  onRefreshSessionPrStatus: noop,
} as unknown as AppHeaderProps

// The header is a grid item of the real shell (`#app.with-sidebar`): its width and
// minimum size are decided by the shell's grid, and the default 240px sidebar takes a
// phone's width before the header does, so the header is mounted in that grid.
//
// ?banner=<state> also mounts the REAL ReconnectBanner as the grid's first row, in one of the
// states the dashboard puts it in (#9707): `reconnecting` (attempt counter), `restarting`
// (countdown and detail line), `down` (server_down, one control), `disconnected` (a long
// connection error as the message) and `start-server` (a second control, as in the desktop app).
const BANNER = params.get('banner')
const noopRetry = () => {}
const BANNERS: Record<string, ReconnectBannerProps> = {
  reconnecting: { visible: true, attempt: 2, maxAttempts: 5, onRetry: noopRetry },
  restarting: { visible: true, attempt: 1, maxAttempts: 5, message: 'Server restarting...', restartEtaMs: 600000, restartingSince: Date.now(), shutdownReason: 'restart', onRetry: noopRetry },
  down: { visible: true, attempt: 5, maxAttempts: 5, terminal: true, message: 'Server appears to be down', onRetry: noopRetry },
  disconnected: {
    visible: true, attempt: 0, maxAttempts: 5, terminal: true,
    message: 'The connection was closed by the server before the handshake finished, and the dashboard could not tell why.',
    onRetry: noopRetry,
  },
  'start-server': { visible: true, attempt: 5, maxAttempts: 5, terminal: true, message: 'Server appears to be down', onRetry: noopRetry, onStartServer: noopRetry },
}
if (BANNER !== null && !Object.prototype.hasOwnProperty.call(BANNERS, BANNER)) {
  throw new Error(`header-collapse fixture: unknown ?banner=${BANNER}`)
}

createRoot(document.getElementById('root')!).render(
  <div id="app" className="with-sidebar">
    {BANNER !== null && <ReconnectBanner {...BANNERS[BANNER]!} />}
    <AppHeader {...props} />
    <aside className="sidebar" style={{ width: 240 }} />
    <div className="main-wrapper" />
  </div>,
)
