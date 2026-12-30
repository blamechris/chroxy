import { useEffect, useRef, useState } from 'react'
import { DevPreviewRequest } from './DevPreviewRequest'
import type { DevPreviewRequestState } from '@chroxy/store-core'
import type { ComponentProps } from 'react'
import { ChatSettingsDropdown } from './ChatSettingsDropdown'
import { NotificationsWidget } from './NotificationsWidget'
import { HeaderOverflowMenu, type HeaderOverflowItem } from './HeaderOverflowMenu'
import { StatusBar } from './StatusBar'
import { DevPreviewChip } from './DevPreviewChip'
import { SessionCiChip } from './SessionCiChip'
import { formatShortcutKeys } from '../utils/platform'
import { useCollapsedHeaderControls } from '../hooks/useCollapsedHeaderControls'
import type { ChatActivityState } from '@chroxy/store-core'
import type { DevPreview } from '../store/types'
import type { ServerSessionPrStatusMessage, DeclaredStatus } from '@chroxy/protocol'
import { DeclaredStatusStrip } from './DeclaredStatusStrip'

declare const __APP_VERSION__: string

/**
 * AppHeader — the two-row dashboard header (#5200, #5560).
 *
 * Pure presentational grouping extracted verbatim from App's JSX: row 1
 * (logo + version + status dot | model/permission/thinking dropdown | bell +
 * overflow menu) and row 2 (the cost/token StatusBar). A leaf header sibling of
 * the main content — extracting it does not touch the terminal / chat subtree.
 *
 * App owns all the state and the derived `context` string (App's `formatContext`
 * stays in App so the header, footer, and status-tooltip share one formatter).
 */
export interface AppHeaderProps {
  serverVersion: string | null
  /**
   * #8268 — the version baked into THIS bundle. The badge shows the server's version
   * (what the daemon runs); when this page's bundle is a different build, that hides
   * the staleness, so the client's version is shown beside it. Defaults to the
   * build-time constant.
   */
  clientVersion?: string | null
  /** #8268 — the page is a bundle from before the daemon's current build (same version or not). */
  bundleStale?: boolean
  connectionPhase: string
  /**
   * Chat redesign #6392: the canonical chat-activity state. When the dot is
   * genuinely connected, an active state (thinking/busy/waiting) makes it
   * breathe — the chrome shows life without overriding the connection colour.
   */
  chatActivityState?: ChatActivityState
  serverPhase: string | null
  isConnected: boolean
  tunnelReady: boolean
  // ChatSettingsDropdown
  showModelPicker: boolean
  availableModels: ComponentProps<typeof ChatSettingsDropdown>['availableModels']
  activeModel: ComponentProps<typeof ChatSettingsDropdown>['activeModel']
  modelTooltipTarget?: ComponentProps<typeof ChatSettingsDropdown>['modelTooltipTarget']
  defaultModelId: ComponentProps<typeof ChatSettingsDropdown>['defaultModelId']
  onModelChange: ComponentProps<typeof ChatSettingsDropdown>['onModelChange']
  readOnlyModel: ComponentProps<typeof ChatSettingsDropdown>['readOnlyModel']
  availablePermissionModes: ComponentProps<typeof ChatSettingsDropdown>['availablePermissionModes']
  permissionMode: ComponentProps<typeof ChatSettingsDropdown>['permissionMode']
  onPermissionModeChange: ComponentProps<typeof ChatSettingsDropdown>['onPermissionModeChange']
  showPermissionMode: boolean
  // #8619: the server's allowAutoPermissionMode gate (undefined = not advertised).
  autoPermissionModeAllowed?: ComponentProps<typeof ChatSettingsDropdown>['autoPermissionModeAllowed']
  // #6901: active codex session's resolved sandbox mode (read-only badge).
  codexSandbox: ComponentProps<typeof ChatSettingsDropdown>['codexSandbox']
  showThinkingLevel: boolean
  thinkingLevel: ComponentProps<typeof ChatSettingsDropdown>['thinkingLevel']
  // #7730: forwarded straight through — the levels the ACTIVE MODEL offers.
  thinkingLevels: ComponentProps<typeof ChatSettingsDropdown>['thinkingLevels']
  onThinkingLevelChange: (level: string) => void
  // #7786: forwarded to the picker's "Model default" entry (clear the override).
  onThinkingLevelClear?: () => void
  // #8700: the provider's applied-level report (capability + the session's
  // last reported value), forwarded to the read-only readout beside the picker.
  thinkingLevelEffective?: ComponentProps<typeof ChatSettingsDropdown>['thinkingLevelEffective']
  effectiveThinkingLevel?: ComponentProps<typeof ChatSettingsDropdown>['effectiveThinkingLevel']
  // NotificationsWidget
  sessionNotifications: ComponentProps<typeof NotificationsWidget>['notifications']
  onSwitchSession: ComponentProps<typeof NotificationsWidget>['onSwitchSession']
  // #7516 — the roster-membership predicate the widget's rows are gated on.
  // Named for the surface rather than the prop so it reads unambiguously beside
  // the header's other session props.
  isNotificationSessionListed: ComponentProps<typeof NotificationsWidget>['isSessionListed']
  /** #8875 — optional; see NotificationsWidget's `isSessionStarting`. */
  isNotificationSessionStarting: ComponentProps<typeof NotificationsWidget>['isSessionStarting']
  onMarkNotificationRead: ComponentProps<typeof NotificationsWidget>['onMarkRead']
  onMarkAllNotificationsRead: ComponentProps<typeof NotificationsWidget>['onMarkAllRead']
  onDismissNotification: ComponentProps<typeof NotificationsWidget>['onDismiss']
  // Overflow menu
  onNewSession: () => void
  // #5986 — create an embedded user-shell. Undefined when the server doesn't
  // advertise the `userShell` capability (flag off, or this client isn't the
  // primary token), which filters the "New Shell" row out of the menu entirely.
  onNewShell?: () => void
  // #6006 — operator panic button: revoke the API token now. Undefined unless
  // the server advertises the `tokenRevoke` capability (auth on AND this client
  // holds the primary token), which filters the "Revoke token" row out entirely.
  onRevokeToken?: () => void
  onToggleSkillsPanel: () => void
  // Show the device-pairing QR (same action as the footer "QR" button + the
  // Cmd+Shift+L shortcut). Undefined when disconnected, which filters the
  // "Pair a device" row out of the overflow menu entirely.
  onShowQr?: () => void
  showCopyTranscript: boolean
  transcriptCopied: boolean
  onCopyTranscript: () => void
  onOpenSettings: () => void
  // StatusBar (row 2)
  cost?: number
  context?: string
  // #6791: the user's own statusLine script output, rendered as an additive
  // strip in the StatusBar (does not replace the cost/context chips).
  statusLine?: string | null
  contextPercent: number | null
  // #6769: window occupancy in tokens from the provider's snapshot — drives
  // the header meter's `used / total` label. Absent = no occupancy signal
  // (the meter hides; honest dash state).
  contextTokens?: number
  // #6769: true when the snapshot is byok's final-round estimate rather than
  // the SDK's authoritative context-usage API — the tooltip says so.
  contextEstimated?: boolean
  inputTokens?: number
  outputTokens?: number
  contextWindow?: number
  isBusy: boolean
  agentCount: number
  provider?: string
  providerRuntimeInfo?: ComponentProps<typeof StatusBar>['providerRuntimeInfo']
  /** #8909 — model ids the backend refused for this session's client (shown disabled in the picker). */
  rejectedModelIds?: readonly string[]
  modelLabel?: string
  costBadgeMode: ComponentProps<typeof StatusBar>['costBadgeMode']
  /** #9580: the active session's billing class, so a subscription's cost reads as included. */
  billingClass?: ComponentProps<typeof StatusBar>['billingClass']
  /** #8706: the active session's declared status + last daemon activity, for the strip under the model line. */
  declaredStatus?: DeclaredStatus
  lastActivityAt?: number
  /** #8706: the last event this client saw for the active session. */
  clientActivityAt?: number | null
  /** #8706: the active session is observed working. */
  declaredStatusWorking?: boolean
  /** #9808: the active session's background work was stopped with its last turn. */
  declaredStatusBackgroundStopped?: boolean
  // Dev-server preview tunnels (#6790) — active session's live devPreviews
  // (explicitly requested and approved HTTP services). Empty array
  // renders nothing; DevPreviewChip self-gates.
  devPreviews: DevPreview[]
  previewSessionId?: string | null
  devPreviewRequests?: DevPreviewRequestState[]
  onCloseDevPreview: (port: number) => void
  onOpenDevPreview?: (port: number) => boolean
  // #7344 — the active session's pull-request / CI status. Null before the
  // first snapshot lands; SessionCiChip self-gates on it.
  sessionPrStatus: ServerSessionPrStatusMessage | null
  sessionPrStatusLoading?: boolean
  onRefreshSessionPrStatus: () => void
  // #7423 — stage the snapshot as a status line in the composer. PREFILL
  // ONLY; the user presses Enter. Optional so the chip is usable without it.
  onPrefillSessionPrStatus?: () => void
}

export function AppHeader(props: AppHeaderProps) {
  // #8629: the center column's controls that do not fit it are offered from the
  // overflow menu instead of being cut at the column edge. Priority is the row's
  // own order (permission, model, sandbox, thinking, effective): the last in the
  // row leaves first.
  const centerRef = useRef<HTMLDivElement>(null)
  const { collapsed: collapsedKinds, shedCaptions, overflowOffset } = useCollapsedHeaderControls(centerRef)
  // The model modal is owned by the inline ChatSettingsDropdown; the model
  // button may render in the overflow menu's instance, so the open state lives here.
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  // The menu-to-modal hand-off below is deferred one tick; drop it if the header unmounts first.
  const pickerTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (pickerTimer.current !== null) clearTimeout(pickerTimer.current) }, [])
  // Every prop the two instances share. The inline one measures; the menu one
  // renders only what the inline one hid.
  const settingsProps = {
    availableModels: props.showModelPicker ? props.availableModels : [],
    rejectedModelIds: props.rejectedModelIds,
    activeModel: props.activeModel,
    modelTooltipTarget: props.modelTooltipTarget,
    defaultModelId: props.defaultModelId,
    onModelChange: props.onModelChange,
    readOnlyModel: props.readOnlyModel,
    providerLabel: props.provider,
    availablePermissionModes: props.availablePermissionModes,
    permissionMode: props.permissionMode,
    onPermissionModeChange: props.onPermissionModeChange,
    showPermissionMode: props.showPermissionMode,
    autoPermissionModeAllowed: props.autoPermissionModeAllowed,
    codexSandbox: props.codexSandbox,
    showThinkingLevel: props.showThinkingLevel,
    thinkingLevel: props.thinkingLevel,
    thinkingLevels: props.thinkingLevels,
    // #7730: the cast this line used to carry — `level as` the
    // three-level Claude union — was one of the six frozen copies of the
    // vocabulary, and the one that was purely a lie to the compiler: the
    // <select> can emit any offered level, and asserting otherwise
    // type-checked while being false for every codex session.
    onThinkingLevelChange: (level: string) => props.onThinkingLevelChange(level),
    onThinkingLevelClear: props.onThinkingLevelClear,
    thinkingLevelEffective: props.thinkingLevelEffective,
    effectiveThinkingLevel: props.effectiveThinkingLevel,
  }
  return (
    <header id="header">
      {/* #5200: two-row header — row 1 (.header-main) is the 3-column main
          bar (logo/status | model+permission selects | bell + ⋯); the
          cost/token cluster moved to row 2 (.header-meta) so the main bar
          is never crowded and the permission selector isn't pushed out. */}
      <div className="header-main">
      <div className="header-left">
        <span className="logo">Chroxy</span>
        {/* #4630 — version + status-dot were bare spans with no
            discoverable label, leaving Tauri/WKWebView and SR users with
            nothing on hover. Pair `title` (browser hover tooltip) with
            `aria-label` (screen-reader announcement) so both surfaces
            get a label.
            #4873 — the status dot intentionally does NOT carry
            `role="status"`. role=status implies aria-live=polite,
            which made reconnect-storm churn (connecting →
            reconnecting → connected → reconnecting…) verbally hammer
            SR users with every intermediate transition. aria-label
            alone keeps the dot discoverable on focus/hover, and the
            page-level debounced ConnectionAnnouncer (mounted above)
            announces only the settled phase. */}
        {(() => {
          const clientVersion = props.clientVersion !== undefined
            ? props.clientVersion
            : (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : null)
          const shownVersion = props.serverVersion ?? clientVersion ?? ''
          const versionLabel = `Chroxy server v${shownVersion}`
          // #8268 — only meaningful once connected: a null serverVersion falls back
          // to the client's, which would compare it with itself.
          const differs = props.serverVersion != null && clientVersion != null && props.serverVersion !== clientVersion
          const clientLabel = differs
            ? `app v${clientVersion}`
            : props.bundleStale ? 'app outdated' : null
          const clientTitle = differs
            ? `This window is running the v${clientVersion} dashboard; the server is v${props.serverVersion}`
            : 'This window is running a dashboard build from before the server was last updated'
          return (
            <>
              <span
                className="version-badge"
                title={versionLabel}
                aria-label={versionLabel}
              >
                v{shownVersion}
              </span>
              {clientLabel && (
                <span
                  className="version-badge version-badge--client"
                  data-testid="client-version-badge"
                  title={clientTitle}
                  aria-label={clientTitle}
                >
                  {clientLabel}
                </span>
              )}
            </>
          )
        })()}
        {(() => {
          // #5182 (D1) — the top-bar dot reflects CONNECTED state (the
          // app's WS/tunnel connection), NOT a daemon "running" state.
          // It is driven purely by `connectionPhase` (the connected
          // signal) plus the tunnel-warming gate below, mirroring the
          // FooterBar's "Connected" dot exactly. The separate "Running"
          // indicator lives on the left projects/explorer header (#5192)
          // and is intentionally NOT wired here. The dot only turns
          // green (`.connected`) when `connectionPhase === 'connected'`
          // AND the tunnel is ready — i.e. genuinely connected end-to-end.
          const warming = props.serverPhase === 'tunnel_warming' || props.serverPhase === 'tunnel_verifying' || (props.isConnected && !props.tunnelReady && props.serverPhase == null)
          const phase = warming ? 'connecting' : props.connectionPhase
          const STATUS_LABELS: Record<string, string> = {
            connected: 'Connected to Chroxy server',
            connecting: warming ? 'Tunnel warming up…' : 'Connecting to Chroxy server…',
            reconnecting: 'Reconnecting to Chroxy server…',
            server_restarting: 'Server restarting…',
            server_down: 'Chroxy server appears to be down', // #5698 — terminal; don't leak the raw enum
            disconnected: 'Disconnected from Chroxy server',
          }
          const label = STATUS_LABELS[phase] ?? `Connection status: ${phase}`
          return (
            <span
              className={`status-dot ${phase}`}
              data-activity={phase === 'connected' ? props.chatActivityState : undefined}
              title={label}
              aria-label={label}
            />
          )
        })()}
      </div>
      <div className="header-settings">
      <div className="header-center" ref={centerRef} data-collapse="managed">
        <ChatSettingsDropdown
          {...settingsProps}
          collapsedKinds={collapsedKinds}
          shedCaptionKinds={shedCaptions}
          pickerOpen={modelPickerOpen}
          onPickerOpenChange={setModelPickerOpen}
        />
      </div>
      <div className="header-settings-overflow" data-header-settings-overflow style={{ left: overflowOffset }}>
        <HeaderOverflowMenu
          items={[]}
          testIdPrefix="header-settings"
          triggerLabel="More session settings"
          align="start"
          anchorOffset={overflowOffset}
          inlineControlsRef={centerRef}
          hasControls={collapsedKinds.size > 0}
          controls={({ close }) => (
            <ChatSettingsDropdown
              {...settingsProps}
              placement="menu"
              collapsedKinds={collapsedKinds}
              pickerOpen={modelPickerOpen}
              onPickerOpenChange={open => {
                if (!open) return setModelPickerOpen(false)
                // Restore the menu's focus before the model dialog takes it.
                close()
                if (pickerTimer.current !== null) clearTimeout(pickerTimer.current)
                pickerTimer.current = setTimeout(() => { pickerTimer.current = null; setModelPickerOpen(true) }, 0)
              }}
            />
          )}
        />
      </div>
      </div>
      <div className="header-right">
        {/* Approved previews show the target port and the close control. */}
        <DevPreviewRequest key={props.previewSessionId} requests={props.devPreviewRequests} onOpen={props.onOpenDevPreview} onClose={props.onCloseDevPreview} />
        <DevPreviewChip previews={props.devPreviews} onClose={props.onCloseDevPreview} />
        {/* #7344 — the session's PR + CI state. Before this the only signal that
            CI was running at all was prose the agent typed, so the user could
            not tell a finished session from one waiting on an external
            resource. Check state and merge state render as SEPARATE pills and
            are never collapsed into one "ready to merge?" badge — they diverge
            (21/21 green alongside mergeStateStatus BLOCKED is the case that
            motivated the issue). */}
        <SessionCiChip
          status={props.sessionPrStatus}
          loading={props.sessionPrStatusLoading}
          onRefresh={props.onRefreshSessionPrStatus}
          onPrefill={props.onPrefillSessionPrStatus}
        />
        {/* #4890 — Slack-style intervention notifications widget. Bell
            with unread badge → dropdown listing every intervention alert
            (read + unread) so the operator gets a durable "do I have
            outstanding interventions to deal with?" signal. The earlier
            transient banners (NotificationBanners — still rendered above
            the main content for unread alerts) keep their role as
            foreground popups; the widget owns the durable history. */}
        <NotificationsWidget
          notifications={props.sessionNotifications}
          onSwitchSession={props.onSwitchSession}
          isSessionListed={props.isNotificationSessionListed}
          isSessionStarting={props.isNotificationSessionStarting}
          onMarkRead={props.onMarkNotificationRead}
          onMarkAllRead={props.onMarkAllNotificationsRead}
          onDismiss={props.onDismissNotification}
        />
        {/* #4974: Skills / Copy / Settings collapsed behind a single
            "⋯" overflow trigger. Previously these three icon buttons
            lived inline in header-right alongside `+ New Session` and
            the StatusBar, which at ≤1400px widths overlapped the
            model selector chevron in header-center. Each item keeps
            its existing handler, aria-label, and data-testid via the
            HeaderOverflowMenu's `items[]` (testids still discoverable
            from inside the open menu so the existing test coverage
            for the underlying actions continues to apply).
            The filter pattern (truthy `onClick`) mirrors the
            SessionContextMenu capability gate — Copy is only present
            when the chat view is active and has at least one
            message, so the dropdown grows/shrinks naturally without
            dead rows. */}
        {(() => {
          const overflowItems: HeaderOverflowItem[] = [
            // #5062 — New Session moved INTO the overflow menu (was a
            // standalone `chrome-new-session-btn` in the header-right
            // zone). The Cmd+N shortcut still fires `handleNewSession`
            // via the global keymap and the macOS menu-bar "File >
            // New Session" item — this row is just the discoverable
            // chrome entry point now. Listed first so a user scanning
            // the menu top-to-bottom finds the most-used action
            // immediately.
            {
              id: 'new-session',
              label: 'New Session',
              icon: '+',
              title: `New session (${formatShortcutKeys('Cmd+N')})`,
              onClick: props.onNewSession,
            },
            // #5986 — embedded user-shell. `onNewShell` is undefined unless the
            // server advertises the userShell capability, so the menu filters
            // this row out (falsy onClick) on hosts where it isn't available.
            {
              id: 'new-shell',
              label: 'New Shell',
              icon: '\u{1F5A5}',
              title: 'Open an embedded terminal shell',
              onClick: props.onNewShell,
            },
            {
              id: 'skills',
              label: 'Skills',
              icon: '\u{1F9E9}',
              title: 'Skills',
              onClick: props.onToggleSkillsPanel,
            },
            // Pair a device — surfaces the linking QR in the discoverable "..."
            // menu (parity with the footer "QR" button). `onShowQr` is undefined
            // when disconnected, so the menu filters this row out (no server to
            // pair against). Mirrors the Cmd+Shift+L shortcut.
            {
              id: 'pair-device',
              label: 'Pair a device',
              icon: '\u{1F4F1}',
              title: `Pair a device — scan the QR with the Chroxy mobile app (${formatShortcutKeys('Cmd+Shift+L')})`,
              onClick: props.onShowQr,
            },
            props.showCopyTranscript
              ? {
                  id: 'copy-transcript',
                  label: props.transcriptCopied ? 'Transcript copied' : 'Copy transcript',
                  icon: props.transcriptCopied ? '✓' : '⎘',
                  title: props.transcriptCopied ? 'Copied!' : `Copy transcript (${formatShortcutKeys('Cmd+Shift+T')})`,
                  onClick: props.onCopyTranscript,
                }
              : { id: 'copy-transcript', label: 'Copy transcript' },
            {
              id: 'settings',
              label: 'Settings',
              icon: '⚙',
              title: `Settings (${formatShortcutKeys('Cmd+,')})`,
              // #5544 — redirect to the Control Room Settings tab (the
              // single home) instead of opening the legacy slide-out modal.
              onClick: props.onOpenSettings,
            },
            // #6006 — operator panic button. `onRevokeToken` is undefined unless
            // the server advertises the `tokenRevoke` capability (auth on + this
            // client is primary), so the menu filters this row out otherwise.
            // Listed last (destructive); App wraps it in a confirm dialog.
            {
              id: 'revoke-token',
              label: 'Revoke token',
              icon: '\u{1F6D1}',
              title: 'Immediately revoke the API token (severs shells, forces re-auth)',
              onClick: props.onRevokeToken,
            },
          ]
          return (
            <HeaderOverflowMenu
              items={overflowItems}
            />
          )
        })()}
      </div>
      </div>
      <div className="header-meta">
        <StatusBar
          cost={props.cost}
          context={props.context}
          statusLine={props.statusLine}
          contextPercent={props.contextPercent}
          contextTokens={props.contextTokens}
          contextEstimated={props.contextEstimated}
          inputTokens={props.inputTokens}
          outputTokens={props.outputTokens}
          // #5065: surface the absolute `used / total` token meter in
          // the header. We only pass the window when there's an active
          // model — that's the "no session selected" gate the meter
          // hides on (`showMeter` requires a positive window).
          // #5424: `activeContextWindow` is null when the window is
          // genuinely unknown (e.g. ollama) — the meter then hides and
          // the chip falls back to the raw token-count text.
          contextWindow={props.contextWindow}
          isBusy={props.isBusy}
          agentCount={props.agentCount}
          provider={props.provider}
          providerRuntimeInfo={props.providerRuntimeInfo}
          // #5184: model label + Settings-driven badge mode. The mode is
          // always defined (store default `provider-model`), so the
          // StatusBar always renders the configurable badge in the app.
          model={props.modelLabel}
          costBadgeMode={props.costBadgeMode}
          billingClass={props.billingClass}
        />
      </div>
      <DeclaredStatusStrip declaredStatus={props.declaredStatus} lastActivityAt={props.lastActivityAt} clientActivityAt={props.clientActivityAt} working={props.declaredStatusWorking} backgroundStopped={props.declaredStatusBackgroundStopped} />
    </header>
  )
}
