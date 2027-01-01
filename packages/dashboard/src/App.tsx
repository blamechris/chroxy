/**
 * App — root component wiring all dashboard components to the Zustand store.
 *
 * Auto-connects to the server on mount using the injected config + auth cookie.
 * Layout: header → session bar → view switcher → main content → input bar.
 */
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  deriveSessionVisualStatus,
  formatPasteMarker,
  formatTokensCompact,
  expandPasteMarkers,
  parseMemoryAppend,
  resolveContextWindow,
  formatActiveModelLabel,
  modelDisplayTarget,
  contextOccupancyTokens,
  contextFillPercent,
  providerSupportsMultiQuestion,
  formatToolName,
  getToolPresentation,
  deriveChatActivity,
  approvePlanWithAcceptEdits,
  // #7728 — the model roster is keyed by PROVIDER; this reads the one the
  // active session's provider offers (never "whichever roster arrived last").
  selectModelsForProvider,
  // #8224 — the permission-mode roster is keyed by PROVIDER too.
  selectPermissionModesForProvider,
  // #8461 — the System tab excludes turn-outcome chips (they belong to the chat).
  isSystemTabMessage,
  deriveComposerReadiness,
  providerInputReadinessFallback,
  recoverRejectedComposer,
  uncertainDeliveryIds as uncertainDeliveryIdsOf,
  restorableNotSentIds as restorableNotSentIdsOf,
  ComposerRecoveryQueue,
  nextMessageId,
  isSessionStarting,
  deriveGatedQuestionIds,
  deriveAwaitingPermissionQuestionIds,
  msUntilAwaitingPermissionRelease,
  conversationInUseLabel,
  conversationHolderName,
  deriveComposerDisabledReason,
  deriveStopDisabledReason,
  deriveComposerDisabledPlaceholder,
  DISCONNECTED_BANNER_FALLBACK,
  deriveRestoreDraftReason,
  lastSentUserInput,
  type SessionInfo,
} from '@chroxy/store-core'
import { useConnectionStore, selectHasRetryTarget } from './store/connection'
import { resolveSessionUsage, useLiveCumulativeUsage } from './store/live-usage'
import { findCreateFailure } from './store/create-failure'
import type { ContextOccupancy } from '@chroxy/store-core'
import type { SessionNotification } from './store/types'
import { isSessionListed } from './store/utils'

import { findConversation } from './utils/findConversation'
import { Sidebar, type RepoNode, type ContextMenuTarget } from './components/Sidebar'
import { toActiveSessionNode } from './lib/sidebar-session-node'
import { pickDeclaredStatus } from './lib/declared-status'
import { resolveActivePrimaryClientId } from './components/ViewersIndicator'
import { type ContextMenuItem } from './components/SessionContextMenu'
import { buildSidebarContextMenuItems } from './sidebarContextMenuItems'
import { useCommands, recordMruCommand, getMruCommands } from './store/commands'
import { ChatView, type ChatViewMessage } from './components/ChatView'
import { MultiTerminalView } from './components/MultiTerminalView'
import { DisabledReason, describedBy } from './components/DisabledReason'
import { InputBar, type FileAttachment } from './components/InputBar'
import { processComposerFiles, attachmentBytes, trayRefusal, type MediaAttachment } from './utils/attachment-intake'
import { useVoiceInput } from './hooks/useVoiceInput'
import { useReplayInProgress } from './hooks/useReplayInProgress'
import { useHeldConversationRecheck } from './hooks/useHeldConversationRecheck'
import { toWireAttachments } from './utils/attachment-utils'
import { toMessageAttachments } from './utils/attachment-preview'
import { firstLivePermissionPrompt, pendingSessionDecision, totalPendingPermissions, selectNextPendingSession } from './utils/pendingPermissions'
import { usePendingPermissionCounts } from './hooks/usePendingPermissionCounts'
import { processImageFiles, filterImageFiles } from './utils/image-utils'
import { getLocalConnectionToken } from './utils/local-auth'
import { SessionBar, type SessionTabData, type SessionStatus } from './components/SessionBar'
import { formatTranscript } from './lib/transcript'
import { extractRowSearchText } from './lib/transcriptSearch'
import { runQueuedEdit, rememberTextOnlySend } from './lib/edit-queued'
import { runCiPrefill } from './lib/ci-prefill'
import { buildTerminalExcerpt } from './lib/terminal-excerpt'
import type { SendSelectionResult } from './components/MultiTerminalView'
import { inputBarBusyProps } from './lib/session-busy'
import { ActivityIndicator, findInFlightToolUse } from './components/ActivityIndicator'
import { CheckInChip } from './components/CheckInChip'
import { EvaluatorClarifyPrompt } from './components/EvaluatorPrompts'
import { SessionNotFoundChip } from './components/SessionNotFoundChip'
import { ContainerLostBanner } from './components/ContainerLostBanner'
import { FolderTrustBanner } from './components/FolderTrustBanner'
import { PlanApproval } from './components/PlanApproval'
import { ReconnectBanner } from './components/ReconnectBanner'
import { ExposureWarningBanner } from './components/ExposureWarningBanner'
import { DaemonUpdateBanner } from './components/DaemonUpdateBanner'
import { StartupRestoreNotice } from './components/StartupRestoreNotice'
import { StaleBundleBanner } from './components/StaleBundleBanner'
import { BillingWarningBanner } from './components/BillingWarningBanner'
import { ConnectionAnnouncer } from './components/ConnectionAnnouncer'
import { StdinDisabledBanner } from './components/StdinDisabledBanner'
import { WelcomeScreen } from './components/WelcomeScreen'
import { NotificationBanners, permissionNotificationStatus } from './components/NotificationBanners'
import { ContinuationOpportunities } from './components/ContinuationOpportunities'
import { focusComposer } from './utils/focus-composer'
import { useMentionAgent } from './hooks/useMentionAgent'
import { useMcpResourceAttach, type McpResourceAttach } from './hooks/useMcpResourceAttach'
import { PendingPairRequests } from './components/PendingPairRequests'
import { type ToastItem } from './components/Toast'
import { FileBrowserPanel } from './components/FileBrowserPanel'
import { GitPanel } from './components/GitPanel'
import { MemoryPanel } from './components/MemoryPanel'
import { CheckpointTimeline } from './components/CheckpointTimeline'
import { FooterBar } from './components/FooterBar'
import { type ShortcutEntry } from './components/ShortcutHelp'
import { formatShortcutKeys, isMacPlatform } from './utils/platform'
import { useShortcutRegistry } from './shortcuts/useShortcutRegistry'
import { buildShortcutEntries } from './shortcuts/buildShortcutEntries'
import { writeText as clipboardWriteText } from './utils/clipboard'
import { useTauriEvents } from './hooks/useTauriEvents'
import { useTrayBadgeSync } from './hooks/useTrayBadgeSync'
import { useChatKeyboard } from './hooks/useChatKeyboard'
import { useTauriMenuWiring } from './hooks/useTauriMenuWiring'
import { isTauri } from './utils/tauri'
import { composerHasUnsavedWork, registerUnsavedWorkProbe } from './utils/unsaved-work'
import { getClientVersion, reloadPage } from './utils/stale-bundle'
import { startServer, revealInFinder } from './hooks/useTauriIPC'
import { usePermissionNotification, type PermissionPromptInfo } from './hooks/usePermissionNotification'
import { useNotificationPermission } from './hooks/useNotificationPermission'
import { useInterventionPing } from './hooks/useInterventionPing'
import { useTurnCompleteNotification, type TurnCompleteSession } from './hooks/useTurnCompleteNotification'
import { sessionStopStamp } from './utils/turn-ended-by-stop'
import { useShortcutDispatch } from './hooks/useShortcutDispatch'
import { FileOpenPalette } from './components/FileOpenPalette'
import { toastDismissList } from './lib/toast-dismiss'
import { SymbolSearchPalette } from './components/SymbolSearchPalette'
import { CodeSearchPalette } from './components/CodeSearchPalette'
import { ReferencesPalette } from './components/ReferencesPalette'
import { useChatMessages, toChatViewMessage } from './hooks/useChatMessages'
import { useTunnelReady } from './hooks/useTunnelReady'
import { useQrModal } from './hooks/useQrModal'
import { useSidebarOrdering } from './hooks/useSidebarOrdering'
import { useControlRoomState } from './hooks/useControlRoomState'
import { useMessageRenderer } from './hooks/useMessageRenderer'
import { SplitPane } from './components/SplitPane'
import { ViewSwitcher } from './components/ViewSwitcher'
import { USER_SHELL_PROVIDER, thinkingLevelOptions } from '@chroxy/protocol'
import { persistSidebarWidth, loadPersistedSidebarWidth, persistSplitMode, persistShowConsoleTab, loadPersistedShowConsoleTab, persistInterventionPing, loadPersistedInterventionPing, persistTurnCompleteNotification, loadPersistedTurnCompleteNotification, persistCompactChatFilter, loadPersistedCompactChatFilter, loadPersistedSidebarPanelHeight, loadPersistedSidebarPanelView, loadPersistedSidebarPanelCollapsed } from './store/persistence'
import { applyOrderById } from './utils/reorderById'
import { repoDisplayName, sessionGroupKey } from './utils/repoLabel'
import { buildResumableGroups } from './utils/sidebarResumable'
import { DiffViewerPanel } from './components/DiffViewerPanel'
import { AgentMonitorPanel } from './components/AgentMonitorPanel'
import { SessionLoadingSkeleton } from './components/SessionLoadingSkeleton'
import { StartupErrorScreen } from './components/StartupErrorScreen'
import { ConsolePage } from './components/ConsolePage'
import { SnapshotsPanel } from './components/SnapshotsPanel'
import { PoolStatsPanel } from './components/PoolStatsPanel'
import { PagesPanel } from './components/PagesPanel'
import { PairedDevicesPanel } from './components/PairedDevicesPanel'
import { type RepoInvestigateRequest, type RepoOpenSessionRequest } from './components/ControlRoomSection'
import { ControlRoomView } from './components/ControlRoomView'
import { AppModals } from './components/AppModals'
import type { CreateSessionData } from './components/CreateSessionModal'
import { AppHeader } from './components/AppHeader'
import { SESSION_PR_STATUS_AUTO_PULL_MAX_AGE_MS } from './components/SessionCiChip'
import { SetupWizard } from './components/SetupWizard'

/** Server-injected config from <meta name="chroxy-config"> tag */
interface ChroxyConfig {
  port: number
  noEncrypt: boolean
  /** false when the daemon runs with --no-auth (#9033); absent on older servers */
  authRequired?: boolean
}

declare const __APP_VERSION__: string

/** Read server-injected config from meta tag (CSP-safe, no inline scripts) */
export function getChroxyConfig(): ChroxyConfig | undefined {
  const meta = document.querySelector('meta[name="chroxy-config"]')
  if (!meta) return undefined
  try {
    return JSON.parse(meta.getAttribute('content') || '') as ChroxyConfig
  } catch {
    return undefined
  }
}


/**
 * Format the context chip label from the occupancy SNAPSHOT (#6769).
 *
 * The total is `ContextOccupancy.totalTokens` — the end-of-turn window
 * occupancy reported by the provider (SDK getContextUsage() / byok
 * final-round prompt). NEVER derived from the billing `contextUsage`
 * aggregate, which sums across agent-loop rounds and over-reads ≈N× on an
 * N-round turn. Undefined (chip hidden — the honest dash state) when the
 * provider has no occupancy signal.
 *
 * Delegates the number formatting to the canonical `formatTokensCompact`
 * helper in `@chroxy/store-core` (#5094) so the chip label, the header
 * meter, and the status-tooltip summary all share one casing/decimal
 * rule and one (correct) 1M rollover.
 */
function formatContext(occupancy: ContextOccupancy | null): string | undefined {
  const total = contextOccupancyTokens(occupancy)
  if (total == null || total === 0) return undefined
  return `${formatTokensCompact(total)} tokens`
}

export function App() {
  // #3852: customizable keyboard-shortcut registry. The same instance
  // drives both the keydown matcher below and the cheat-sheet display
  // — when a user rebinds Cmd+K in Settings, both surfaces update.
  const shortcutRegistry = useShortcutRegistry()
  // Store selectors — subscribe to specific slices to avoid re-renders
  const connectionPhase = useConnectionStore(s => s.connectionPhase)
  const serverVersion = useConnectionStore(s => s.serverVersion)
  const sessionCwd = useConnectionStore(s => s.sessionCwd)
  // #4029: FooterBar cwd was static — set once at auth_ok and never updated
  // on tab switch. Subscribe to the active session's cwd from the sessions
  // list so the footer tracks the selected tab. Falls back to sessionCwd
  // (the initial auth_ok value) when no sessions list has landed yet,
  // then to undefined.
  const activeSessionCwd = useConnectionStore(s =>
    s.sessions.find(sess => sess.sessionId === s.activeSessionId)?.cwd ?? null,
  )
  // #8123: the active session's original repo dir (worktree-isolated
  // sessions only), so the FooterBar cwd breadcrumb can show the repo name
  // instead of the opaque `~/.chroxy/worktrees/<hex>` basename — same field
  // #7328 already threads into the SessionBar tab badge.
  const activeSessionRepoCwd = useConnectionStore(s =>
    s.sessions.find(sess => sess.sessionId === s.activeSessionId)?.repoCwd ?? null,
  )
  // #4603: active session's provider name (e.g. `'claude-sdk'`,
  // `'claude-cli'`) so the StreamStallChip can prefix its headline
  // with the provider short label for one-glance triage. Subscribed
  // here so a tab switch updates the chip's variant on the next render
  // without a full message-map rebuild.
  const activeSessionProvider = useConnectionStore(s =>
    s.sessions.find(sess => sess.sessionId === s.activeSessionId)?.provider ?? null,
  )
  const activeProviderRuntimeInfo = useConnectionStore(s =>
    s.activeSessionId ? s.sessionStates[s.activeSessionId]?.providerRuntimeInfo ?? null : null,
  )
  const composerReadiness = useMemo(
    () => deriveComposerReadiness(
      activeProviderRuntimeInfo,
      providerInputReadinessFallback(activeSessionProvider),
    ),
    [activeProviderRuntimeInfo, activeSessionProvider],
  )
  // #6901: active session's resolved Codex sandbox mode (only codex sessions
  // carry it — session_list omits the field for every other provider). Drives
  // the read-only sandbox badge in the header settings dropdown so a running
  // codex session shows its current sandbox. Display-only: changing it needs a
  // new session (Codex applies the sandbox once at thread start).
  const activeSessionCodexSandbox = useConnectionStore(s =>
    s.sessions.find(sess => sess.sessionId === s.activeSessionId)?.codexSandbox ?? null,
  )
  // #5986 (epic #5982): the embedded user-shell terminal. The server advertises
  // `userShell` in auth_ok.capabilities only when config.userShell.enabled is on
  // AND the connecting client holds the primary token class, so gating the "New
  // shell" affordance on it means paired devices / disabled hosts never see a
  // dead button.
  const userShellSupported = useConnectionStore(s => s.serverCapabilities?.userShell === true)
  // #6473 — gate the Cmd+P quick-open palette on the opt-in `ide` capability.
  const ideEnabled = useConnectionStore(s => s.serverCapabilities?.ide === true)
  // #8619 — the server's `allowAutoPermissionMode` opt-in, so the header's
  // mode picker can disable Auto with the real reason. Deliberately NOT
  // coerced with `=== true`: `undefined` (a daemon that predates the flag)
  // must stay distinguishable from `false` (gate off) — the picker leaves an
  // unadvertised gate alone, because that daemon still enforces it itself.
  const autoPermissionModeAllowed = useConnectionStore(s => s.serverCapabilities?.autoPermissionMode)
  // #6006 — the operator panic button (Revoke token) is available only when the
  // server has a rotating TokenManager (auth on) AND this client holds the
  // primary token, both reflected in the `tokenRevoke` capability. Gating on it
  // keeps paired / --no-auth clients from seeing a button they can't use.
  const tokenRevokeSupported = useConnectionStore(s => s.serverCapabilities?.tokenRevoke === true)
  // Providers backed by a real PTY get the live Output terminal. claude-tui
  // mirrors its TUI PTY alongside the parsed Chat view; user-shell is
  // terminal-ONLY — a raw $SHELL with no Claude chat/tools/permissions
  // semantics, so its session renders the terminal and hides the Chat tab.
  const isTui = activeSessionProvider === 'claude-tui'
  const isUserShell = activeSessionProvider === USER_SHELL_PROVIDER
  const isPtyProvider = isTui || isUserShell
  const defaultCwd = useConnectionStore(s => s.defaultCwd)
  const sessions = useConnectionStore(s => s.sessions)
  // #5665 — machine-wide monthly programmatic-credit meter (sidebar token view).
  const monthlyBudget = useConnectionStore(s => s.monthlyBudget)
  const sessionStates = useConnectionStore(s => s.sessionStates)
  const activeSessionId = useConnectionStore(s => s.activeSessionId)
  const viewMode = useConnectionStore(s => s.viewMode)
  // #5835 (PR2): live claude-tui PTY mirror — the Output tab is the authenticity
  // surface only for claude-tui (the only provider with a real PTY).
  const subscribeTerminalMirror = useConnectionStore(s => s.subscribeTerminalMirror)
  const unsubscribeTerminalMirror = useConnectionStore(s => s.unsubscribeTerminalMirror)
  // #7728 — every provider's roster; the active session's is derived below.
  const modelsByProvider = useConnectionStore(s => s.modelsByProvider)
  // #7728 — the roster the ACTIVE session's provider offers. `available_models`
  // is a machine-wide broadcast tagged with the registry that emitted it, so a
  // single global slot meant the last broadcast decided what every session saw:
  // the picker showed Claude models to a codex session, or vanished from it.
  // Empty while that provider's roster has not arrived — the picker then renders
  // nothing rather than another provider's ids.
  const activeProviderModels = useMemo(
    () => selectModelsForProvider(modelsByProvider, activeSessionProvider),
    [modelsByProvider, activeSessionProvider],
  )
  const availableModels = activeProviderModels.models
  const defaultModelId = activeProviderModels.defaultModelId
  const permissionModesByProvider = useConnectionStore(s => s.permissionModesByProvider)
  // #8224 — the permission-mode roster the ACTIVE session's provider offers,
  // derived here at read time. The server used to refresh one flat list only on
  // an explicit session switch, so a session created beside an active
  // claude-tui one inherited that roster's "Plan (unavailable)" until the tab
  // was re-selected; keyed by provider, there is no refresh to miss.
  const availablePermissionModes = useMemo(
    () => selectPermissionModesForProvider(permissionModesByProvider, activeSessionProvider),
    [permissionModesByProvider, activeSessionProvider],
  )
  // #5184: header cost-badge display mode (Settings-driven, persisted).
  const costBadgeMode = useConnectionStore(s => s.costBadgeMode)
  const availableProviders = useConnectionStore(s => s.availableProviders)
  const serverErrors = useConnectionStore(s => s.serverErrors)
  const createFailures = useConnectionStore(s => s.createFailures)
  const setDialogCreateId = useConnectionStore(s => s.setDialogCreateId)
  const createConfirmedSessions = useConnectionStore(s => s.createConfirmedSessions)
  const infoNotifications = useConnectionStore(s => s.infoNotifications ?? [])
  const connectionError = useConnectionStore(s => s.connectionError)
  const credentialRecoveryRequired = useConnectionStore(s => s.credentialRecoveryRequired)
  const serverPhase = useConnectionStore(s => s.serverPhase)
  const tunnelProgress = useConnectionStore(s => s.tunnelProgress)
  // #5356: exposure snapshot from auth_ok + per-connection dismissal flag.
  const serverExposure = useConnectionStore(s => s.serverExposure)
  const exposureBannerDismissed = useConnectionStore(s => s.exposureBannerDismissed)
  const dismissExposureBanner = useConnectionStore(s => s.dismissExposureBanner)
  // #8331 — the daily daemon's queued update. Null for every client but a
  // strict-primary one (the server only sends it to those).
  const daemonUpdate = useConnectionStore(s => s.daemonUpdate)
  const failedRestoreActionsSupported = useConnectionStore(s => s.serverCapabilities?.failedRestoreActions === true)
  const sendFailedRestoreAction = useConnectionStore(s => s.sendFailedRestoreAction)
  const requestStartupFailedRestores = useConnectionStore(s => s.requestFailedRestores)
  const failedRestoreRoster = useConnectionStore(s => s.failedRestores)
  const startupRestoreReport = useConnectionStore(s => s.startupRestoreReport)
  const daemonUpdateAction = useConnectionStore(s => s.daemonUpdateAction)
  const daemonUpdateConfirm = useConnectionStore(s => s.daemonUpdateConfirm)
  const daemonUpdateError = useConnectionStore(s => s.daemonUpdateError)
  const requestDaemonUpdateAction = useConnectionStore(s => s.requestDaemonUpdateAction)
  const cancelDaemonUpdateConfirm = useConnectionStore(s => s.cancelDaemonUpdateConfirm)
  const clearDaemonUpdateError = useConnectionStore(s => s.clearDaemonUpdateError)
  // #5821: billing-canary banner state.
  const billingCanary = useConnectionStore(s => s.billingCanary)
  const billingBannerDismissed = useConnectionStore(s => s.billingBannerDismissed)
  const dismissBillingBanner = useConnectionStore(s => s.dismissBillingBanner)
  const serverStartupLogs = useConnectionStore(s => s.serverStartupLogs)
  const connectionRetryCount = useConnectionStore(s => s.connectionRetryCount)
  // #8268 — no retry budget for the daemon that served this page; show when the next attempt is.
  const reconnectUncapped = useConnectionStore(s => s.reconnectUncapped)
  const reconnectRetryAt = useConnectionStore(s => s.reconnectRetryAt)
  // #8268 — this page's bundle is not what the daemon serves now.
  const staleBundle = useConnectionStore(s => s.staleBundle)
  // #5556 — restart-countdown parity with mobile: feed the ETA/anchor/reason
  // through to ReconnectBanner so it can render a live ~M:SS countdown.
  const shutdownReason = useConnectionStore(s => s.shutdownReason)
  const restartEtaMs = useConnectionStore(s => s.restartEtaMs)
  const restartingSince = useConnectionStore(s => s.restartingSince)
  const filePickerFiles = useConnectionStore(s => s.filePickerFiles)
  const mcpResources = useConnectionStore(s => s.mcpResources)
  const sessionNotifications = useConnectionStore(s => s.sessionNotifications)
  // #5510 (epic #5509): pairing-approval primitive — host-surface pending queue.
  const pendingPairRequests = useConnectionStore(s => s.pendingPairRequests)
  const approvePairRequest = useConnectionStore(s => s.approvePairRequest)
  const denyPairRequest = useConnectionStore(s => s.denyPairRequest)
  const inputSettings = useConnectionStore(s => s.inputSettings)
  const connectedClients = useConnectionStore(s => s.connectedClients)
  // #5281 ①.3 — global primary (last-driver) fallback for the pre-session /
  // 'default' case; per-session primary is read from sessionStates below.
  const globalPrimaryClientId = useConnectionStore(s => s.primaryClientId)
  // #5589 / #5281 — this client's explicit role for the active session, derived
  // from the server's `session_role` broadcast. Drives the ViewersIndicator's
  // observer state + take-over affordance.
  const activeSessionRole = useConnectionStore(s => {
    const id = s.activeSessionId
    return id && s.sessionStates[id] ? s.sessionStates[id].sessionRole : null
  })
  const claimPrimary = useConnectionStore(s => s.claimPrimary)
  const pairingRefreshedCount = useConnectionStore(s => s.pairingRefreshedCount)
  // #4497: server-advertised stream-stall window — threaded into the
  // StreamStallChip render path so the headline humanises to e.g.
  // "No response for 5 minutes — retry?" instead of a static phrase.
  // Null for older servers (server PR #4483 / #4477); chip falls back
  // to the static copy in that case.
  const streamStallTimeoutMs = useConnectionStore(s => s.streamStallTimeoutMs)

  // Listen for Tauri desktop events (no-op in browser context)
  useTauriEvents()

  // Voice input mode is persisted on inputSettings (#4785). Default is
  // 'continuous' — click to start, click to stop, mic stays lit across
  // silence gaps. Pre-#4785 behaviour ('auto-pause' on silence) available
  // via the Voice input section of SettingsPanel.
  const voiceInputMode = useConnectionStore(s => s.inputSettings.voiceInputMode)
  const voiceInput = useVoiceInput({ mode: voiceInputMode })

  // Session-level state via useShallow — includes messages from sessionStates.
  // stream_end/result handlers force a new messages[] reference so useShallow
  // detects the change even when delta flush was already completed by the timer.
  const {
    messages: storeMessages,
    streamingMessageId,
    // #5939 (epic #5935 ④): per-session send-while-busy queue, surfaced as a
    // "Queued" badge on the matching optimistic bubble.
    queuedMessages,
    activeModel,
    permissionMode,
    contextUsage,
    // #6769: occupancy snapshot — the context meter's only input.
    contextOccupancy,
    sessionCost,
    isIdle,
    activeAgents,
    isPlanPending,
    thinkingLevel,
    // #8700: what the provider reports it applied (vs `thinkingLevel`, what the
    // operator asked for). Undefined until a provider that reports it says so.
    effectiveThinkingLevel,
    skills: activeSkills,
    mismatchedSkillNames: activeMismatched,
    pendingCommunitySkills: activePendingCommunitySkills,
    pendingTrustGrants: activePendingTrustGrants,
    refusedSkillToggles: activeRefusedSkillToggles,
    pendingEvaluatorClarify,
    // #4653: surface chroxy-side interventions (currently only the
    // multi-question AskUserQuestion deny shipped in #4648) in the
    // FooterBar counter chip so users can tell when chroxy intervened.
    interventions,
    // #6790: active dev-server preview tunnels for the header DevPreviewChip.
    devPreviews,
    devPreviewRequests,
    // #6791: the user's own statusLine script output, shown as an additive
    // strip in the header StatusBar.
    statusLine,
  } = useConnectionStore(useShallow(s => s.getActiveSessionState()))

  // #7378: the ONE place this file decides "busy". Every `isBusy=` /
  // `isStreaming=` prop below spreads or reads this object; none of them
  // recompute the expression. That matters because `isStreaming || isBusy` is
  // what the InputBar renders as busy, and `isSessionBusy` — which decides
  // whether an optimistic send draws as "Queued" or as a fresh turn (#5952) —
  // has to agree with it exactly. Deriving both from one helper makes them agree
  // by construction instead of by everyone spelling it the same way.
  //
  // The six sites previously wrote `isBusy={!isIdle}` by hand, which is NOT
  // equivalent to the `isIdle === false` the other two copies use: they invert
  // when the field is nullish. See session-busy.ts for that decision.
  const busyProps = useMemo(
    () => inputBarBusyProps({ streamingMessageId, isIdle }),
    [streamingMessageId, isIdle],
  )

  // #3205: stable Set for SkillsPanel mismatch indicator. useMemo
  // keyed by the array reference so the Set only re-derives when the
  // store actually mutated the list (skill_changed event fired).
  const mismatchedSet = useMemo(
    () => new Set(activeMismatched || []),
    [activeMismatched],
  )

  // #5939 (epic #5935 ④): the ids of currently-queued send-while-busy
  // follow-ups, as a stable Set so ChatView can render a "Queued" badge on the
  // matching optimistic bubble. Only entries carrying a clientMessageId can be
  // matched to a bubble (and cancelled); a server-confirmed entry with no local
  // id is rare (another device) and simply renders without a badge here.
  // (`onCancelQueued` is derived below, once the store action is bound.)
  // #10088: the bubbles that may offer Edit: this client's own queued sends turned away retry-safe.
  const activeInputDeliveries = useConnectionStore(s => (s.activeSessionId ? s.sessionStates[s.activeSessionId]?.inputDeliveries : undefined))
  const uncertainDeliveryIds = useMemo(() => uncertainDeliveryIdsOf(activeInputDeliveries), [activeInputDeliveries])
  const restorableNotSentIds = useMemo(() => restorableNotSentIdsOf(activeInputDeliveries), [activeInputDeliveries])
  const queuedIds = useMemo(
    () => new Set((queuedMessages || []).map(m => m.clientMessageId).filter((id): id is string => !!id)),
    [queuedMessages],
  )

  // #5953 (epic #5951): label for the in-chat "Agent is working" indicator.
  // Surfaces the current in-flight tool ("Running Bash…") using the same
  // detection the ActivityIndicator uses; falls back to undefined so the
  // indicator shows its generic default ("Agent is working…"). The walk is
  // O(1) in practice (the unresolved tool is at the tail) and the label string
  // is stable across response tokens (it only changes when the tool changes).
  const workingLabel = useMemo(() => {
    const inFlight = findInFlightToolUse(storeMessages)
    return inFlight ? `Running ${formatToolName(inFlight.tool, inFlight.serverName)}…` : undefined
  }, [storeMessages])

  // #6392 — color the presence rail by the in-flight tool's kind (Read=cyan,
  // Bash=purple, Edit=orange…) via the shared tool-presentation registry, rather
  // than the generic 'busy' purple. A `var(--token)` string when a tool is
  // mid-flight, undefined otherwise → the rail falls back to its activity-state
  // colour. Same findInFlightToolUse walk as workingLabel, so it's stable across
  // response tokens (only changes when the tool changes).
  const inFlightToolColor = useMemo(() => {
    const inFlight = findInFlightToolUse(storeMessages)
    if (!inFlight) return undefined
    return `var(--${getToolPresentation(inFlight.tool, inFlight.serverName).colorToken})`
  }, [storeMessages])

  // #4735 / #4731: the multi-question AskUserQuestion form is gated per
  // session type. TUI / CLI sessions (`claude-tui` / `claude-cli`) keep
  // the #4666 deferred notice because the permission-hook (#4648) denies
  // multi-question tool_uses there and answers would misroute through
  // `_pendingUserAnswer`. SDK / BYOK / Codex / Gemini sessions support
  // per-question delivery natively (#4731) via the in-process
  // `canUseTool` flow (`packages/server/src/sdk-session.js:30`), so the
  // dashboard renders the interactive `MultiQuestionForm` for them and
  // submits per-question answers (including multi-select arrays) on the
  // widened wire. Reuses the `activeSessionProvider` selector declared
  // above (#4603) so we don't re-derive the same value.
  // #5795 — provider capability lives in @chroxy/store-core (single source of
  // truth, keyed off the registered provider `type`), not a hand-rolled
  // name check duplicated across the app + dashboard.
  const allowMultiQuestionForm = useMemo(
    () => providerSupportsMultiQuestion(activeSessionProvider),
    [activeSessionProvider],
  )

  // #4685 — track resolved permissions from the store so the QuestionPrompt
  // gate can flip off the moment the user clicks Allow on a pending
  // AskUserQuestion permission_request. The store keeps a per-requestId
  // map keyed by decision (`allow` | `deny` | `allowSession`); combined
  // with the per-message `answered` flag this gives us the full
  // "is there an unresolved-or-denied AskUserQuestion permission?" view.
  //
  // #4685 Copilot review: ONLY `allow` / `allowSession` un-gate the
  // content. `deny` keeps the gate ON — issue #4685's expected behavior
  // says "and shows the redacted/denied state if user clicks Deny". A
  // permission denial means the user explicitly refused to see the
  // question; revealing the model-supplied text and options post-deny
  // defeats the whole point of the gate.
  const resolvedPermissions = useConnectionStore(s => s.resolvedPermissions)

  // #4685 — boolean: is there an unresolved-or-denied AskUserQuestion
  // permission prompt in the active session's chat? When true, the
  // QuestionPrompt for any `user_question`-derived `prompt` message MUST
  // gate its content behind a placeholder so the model-supplied question
  // text and options stay hidden. A permission prompt counts as
  // "unresolved-or-denied" when EITHER (a) it has not been answered on
  // this client (no `m.answered === 'allow' | 'allowSession'`) AND (b)
  // no other client has allowed it (`resolvedPermissions[requestId]`
  // not in {`allow`, `allowSession`}). `deny` on either signal keeps the
  // gate ON — Copilot review (#4685) caught the pre-fix bug where deny
  // un-gated the content, contradicting issue #4685's expected behavior.
  // Multiple pending AskUserQuestion permissions in the same session are
  // rare but any single un-allowed one is enough to gate every question
  // render in that session — the bug is content leak before consent, not
  // which specific question got which specific permission decision.
  // #8357 — superseded by a per-card derivation shared with the mobile app
  // (store-core): each question card is paired with its own permission, so one
  // denied or expired permission no longer hides every later question. The
  // allow-only rule above still holds for the paired permission.
  // #9072 — a question the server marked `awaitingPermission` waits for its
  // permission only for a bounded time; both derivations are pure in `now`, so a
  // timer bumps `questionClock` when the earliest wait ends and they re-run.
  const [questionClock, setQuestionClock] = useState(0)
  useEffect(() => {
    const ms = msUntilAwaitingPermissionRelease(storeMessages, resolvedPermissions, Date.now())
    if (ms === null) return
    const t = setTimeout(() => setQuestionClock((n) => n + 1), ms + 20)
    return () => clearTimeout(t)
  }, [storeMessages, resolvedPermissions, questionClock])
  const gatedQuestionIds = useMemo(
    () => deriveGatedQuestionIds(storeMessages, resolvedPermissions, Date.now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storeMessages, resolvedPermissions, questionClock],
  )
  const waitingQuestionIds = useMemo(
    () => deriveAwaitingPermissionQuestionIds(storeMessages, resolvedPermissions, Date.now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storeMessages, resolvedPermissions, questionClock],
  )

  // #7730: the thinking levels the ACTIVE MODEL offers, from its own roster row
  // (`reasoningLevels` / `defaultReasoningLevel`, put on the wire by
  // #7723/#7726). A row that advertises none — every Claude provider today —
  // resolves to the legacy Auto / High / Max triple, so nothing about the
  // Claude header changes.
  //
  // #7784 — ONE source for the offered roster, shared with the server's gate.
  //
  // Two things used to differ between this memo and
  // `resolveSessionThinkingLevels`, and either one alone offers a level the gate
  // refuses:
  //
  //   1. THE ROW. The gate called `ProviderClass.getModelMetadata(id)` while
  //      this reads the broadcast roster. They disagree by construction after a
  //      codex `model/list` that answers with zero rows — the catalog records
  //      the empty answer, nothing is broadcast for it, so these rows stay and
  //      that lookup starts returning null. The gate now reads the roster row
  //      too (`getRosterModelRow`, models.js), i.e. this same row.
  //   2. THE FALLBACK. A row advertising no levels resolved to the legacy
  //      triple here unconditionally, while the gate refused that fallback on
  //      any non-Claude provider — so a pre-catalog codex session got a working
  //      Auto/High/Max dropdown whose every selection bounced with
  //      THINKING_LEVEL_NOT_APPLIED. Whether the fallback applies is a
  //      per-provider fact only the server can derive, and it arrives as the
  //      `thinkingLevelLegacyFallback` capability. Answering it here from a list
  //      of provider names would re-create, on the client, the hardcoded roster
  //      #7730 removed.
  //
  // `activeModel` arrives as either a short id or a full id (the #5628 trap the
  // model <select> hit), so the row is matched on both — the same dual match
  // `getRosterModelRow` performs. An unmatched row (roster still in flight, a
  // model the roster does not carry) resolves to the provider's fallback: the
  // Claude triple where it applies, nothing where it does not, which drops the
  // control rather than offering a roster nobody claimed (`showThinkingLevel`
  // below), exactly as #7728 drops the MODEL picker on an empty roster.
  const activeModelThinkingLevels = useMemo(() => {
    const row = availableModels.find(m => m.fullId === activeModel || m.id === activeModel) ?? null
    const caps = availableProviders.find(p => p.name === activeSessionProvider)?.capabilities
    return thinkingLevelOptions(row, { legacyFallback: caps?.thinkingLevelLegacyFallback !== false })
  }, [availableModels, activeModel, availableProviders, activeSessionProvider])

  // #3839: dropdown-gating flags derived from the active session's provider
  // capabilities. Hoisted out of the JSX so the lookups don't re-run on every
  // render of <App>, which fires on most WS messages.
  const dropdownFlags = useMemo(() => {
    const activeProvider = activeSessionProvider
    const providerInfo = availableProviders.find(p => p.name === activeProvider)
    const caps = providerInfo?.capabilities
    // #7728 — visibility no longer depends on a GLOBAL provider match. The
    // roster is read per provider (`activeProviderModels` above), so a session
    // whose provider has no roster yet is handed an EMPTY list and the dropdown
    // drops the picker on its own — without a Claude broadcast being able to
    // hide the picker on a codex session that has a perfectly good roster.
    return {
      showModelPicker: caps?.modelSwitch !== false,
      // #4464: render a non-interactive badge in the picker's slot when the
      // active provider permanently lacks mid-session model switching (TUI).
      readOnlyModel: caps?.modelSwitch === false
        ? formatActiveModelLabel(availableModels, activeModel, defaultModelId, activeSessionProvider) : null,
      showPermissionMode: caps?.permissionModeSwitch !== false,
      // #8084: the active provider's `planMode` capability (claude-tui reports
      // `false` — claude-tui-session.js). Gates BOTH the "Plan" option in the
      // permission-mode dropdown (filteredPermissionModes below) and the
      // Shift+Alt+P toggle shortcut (passed to useShortcutDispatch as
      // `planModeSupported`), so a provider that says it cannot honour plan
      // mode never offers it. Missing/unset capability is treated as capable,
      // same `!== false` convention as showModelPicker/showPermissionMode above.
      showPlanMode: caps?.planMode !== false,
      // #7784: the capability says the provider HAS a reasoning control; the
      // resolved roster says whether this model has advertised anything for it
      // to offer. Both are required, because the dropdown's own empty-list
      // fallback is the legacy triple — rendering it with nothing to show would
      // put the Claude roster back on a codex session by the back door, which is
      // the bug this issue is about. Same shape as #7728 dropping the MODEL
      // picker on an empty roster.
      showThinkingLevel: !!caps?.thinkingLevel && activeModelThinkingLevels.length > 0,
      // #8700: the provider REPORTS the level it applied (claude-sdk family).
      // Strict `=== true`, not the `!== false` convention above: an older
      // daemon omits the capability, and the readout must then stay hidden
      // rather than claim an "unknown" nothing will ever resolve.
      thinkingLevelEffective: caps?.thinkingLevelEffective === true,
      // #7725: the composer's magic-keyword highlight is a SEPARATE question
      // from "does this provider take a thinking budget". It reads the
      // capability the server sets only where it actually scans the prompt
      // (detect-thinking-keyword.js), so a provider with a reasoning-effort
      // dropdown but no keyword scan (codex, #7730) gets the dropdown and no
      // highlight.
      highlightThinkingKeywords: !!caps?.thinkingKeywords,
    }
  }, [activeSessionProvider, availableProviders, activeModel, activeModelThinkingLevels, availableModels, defaultModelId])

  // #8084 — hide the "Plan" entry from the permission-mode dropdown when the
  // active provider's capability says it cannot honour plan mode
  // (`dropdownFlags.showPlanMode`). Exception: if the session is SOMEHOW
  // already in plan mode (a capability flip mid-session, or a resumed
  // session carrying a stale mode), keep the entry so the <select> doesn't
  // silently show a value that isn't among its own <option>s — the same
  // trap `thinkingLevelChoices` guards against above. It disappears again
  // as soon as the user picks a different mode.
  const filteredPermissionModes = useMemo(() => {
    if (dropdownFlags.showPlanMode || permissionMode === 'plan') return availablePermissionModes
    return availablePermissionModes.filter(m => m.id !== 'plan')
  }, [availablePermissionModes, dropdownFlags.showPlanMode, permissionMode])

  // Fire native notifications for permission requests when window is not focused
  const permissionPrompts = useMemo<PermissionPromptInfo[]>(() =>
    storeMessages
      .filter(m => m.requestId && m.expiresAt && m.type === 'prompt' && !m.answered)
      .map(m => ({
        id: m.id,
        requestId: m.requestId!,
        tool: m.tool || 'Unknown',
        description: m.content,
        expiresAt: m.expiresAt!,
        answered: m.answered,
      })),
    [storeMessages],
  )
  // #7351 — own the OS-notification permission lifecycle. `autoRequest` is
  // gated on a session existing so the first-run prompt lands when
  // notifications actually become useful, not the instant the app opens. The
  // request itself is Tauri-only; in a browser it needs a click, which is what
  // the Settings → Dashboard "Enable notifications" button provides.
  const notificationPermission = useNotificationPermission({ autoRequest: sessions.length > 0 })
  usePermissionNotification(permissionPrompts, notificationPermission.permission)
  // #4891 — audible intervention ping enable/mute. Defaults on; persisted
  // per-device in localStorage. Toggled via Settings → Dashboard.
  const [interventionPingEnabled, setInterventionPingEnabled] = useState(() => {
    return loadPersistedInterventionPing()
  })
  // #4891 — audible ping on incoming intervention (permission request /
  // question / blocked-on-input). Reuses the same derived prompt list as the
  // OS-notification hook so both surfaces fire on identical events. The hook
  // dedupes by requestId and throttles bursts; `enabled` honors the operator
  // mute toggle (Settings → Dashboard, persisted per-device).
  useInterventionPing(permissionPrompts, { enabled: interventionPingEnabled })
  // #7347 — turn-complete OS-notification enable/mute. Defaults on; persisted
  // per-device. Separate from the intervention ping and from the OS permission
  // itself so muting "the session finished" does not also mute "the session
  // needs permission" — the hook is wired further down, next to `isConnected`.
  const [turnCompleteNotificationEnabled, setTurnCompleteNotificationEnabled] = useState(() => {
    return loadPersistedTurnCompleteNotification()
  })

  // #3698 — derive the user-message history for the InputBar's terminal-
  // style Up/Down navigation. Oldest-first (matches the natural arrival
  // order of `messages`), and trims out empty bodies so a stray no-op
  // user_input never recalls a blank string.
  //
  // `storeMessages` re-references on every streaming delta flush (the
  // delta-batch path rebuilds the array even when no user_input was added),
  // so a naive `[storeMessages]` dep would rebuild `userMessageHistory` on
  // every assistant token and trip InputBar's array-identity reset, wiping
  // the user's in-flight Up/Down cycle. We memoise on a stable fingerprint
  // (count + last user_input id) so a fresh array is only produced when the
  // actual user-message slice changes (new send, session switch, history
  // replay on reconnect). Equal-content updates reuse the previous array
  // reference, keeping InputBar's cycling state stable.
  const userMessageHistoryFingerprint = useMemo(() => {
    let count = 0
    let lastId = ''
    for (const m of storeMessages) {
      if (m.type === 'user_input' && typeof m.content === 'string' && m.content.length > 0) {
        count++
        lastId = m.id
      }
    }
    return `${count}\x1f${lastId}`
  }, [storeMessages])
  const userMessageHistory = useMemo(
    () => storeMessages
      .filter(m => m.type === 'user_input' && typeof m.content === 'string' && m.content.length > 0)
      .map(m => m.content),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userMessageHistoryFingerprint],
  )

  const slashCommands = useConnectionStore(s => s.slashCommands)

  // Chat redesign #6391 (slice 8): order slash commands by source so the picker
  // renders clean Built-in / Project / User groups (and the "builtins pinned
  // above" intent in the SlashCommand docstring is actually enforced). Stable
  // within each group; the parent's keyboard nav (InputBar `filteredCommands`)
  // reads this same ordering, so selection stays coherent across the grouped
  // display.
  const orderedSlashCommands = useMemo(() => {
    // #6823: MCP-server prompts (source 'mcp') sort last, after user skills —
    // matches the server's computeSlashCommands ordering.
    const rank = (s: string) => (s === 'builtin' ? 0 : s === 'project' ? 1 : s === 'user' ? 2 : 3)
    return [...slashCommands].sort((a, b) => rank(a.source) - rank(b.source))
  }, [slashCommands])

  // Store actions (stable refs)
  const connect = useConnectionStore(s => s.connect)
  const retryConnection = useConnectionStore(s => s.retryConnection)
  const sendInput = useConnectionStore(s => s.sendInput)
  const appendMemory = useConnectionStore(s => s.appendMemory)
  const addInfoNotification = useConnectionStore(s => s.addInfoNotification)
  const sendInterrupt = useConnectionStore(s => s.sendInterrupt)
  // #8703: set by sendInterrupt when a Stop would land before the turn's first output.
  const pendingInterruptConfirm = useConnectionStore(s => s.pendingInterruptConfirm)
  const dismissInterruptConfirm = useConnectionStore(s => s.dismissInterruptConfirm)
  const sendCancelQueued = useConnectionStore(s => s.sendCancelQueued)
  // #5939: stable cancel callback so the memoized message rows skip re-render.
  const onCancelQueued = useCallback(
    (id: string) => { sendCancelQueued(id) },
    [sendCancelQueued],
  )
  // #5780 — nonce bumped on the explicit "jump to latest" user action. Those
  // actions are: send (handleSend), approving a permission/plan, and answering
  // an AskUserQuestion (#5786). Passed to every ChatView so it snaps to the
  // bottom even when the user had scrolled up to read history — see ChatView's
  // scrollToBottomSignal effect.
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0)
  // #6788 — nonce bumped by the Cmd/Ctrl+F shortcut to summon the ChatView's
  // in-session find bar. A nonce (not a boolean) re-opens it reliably and keeps
  // ChatView's memo wrapper intact. Only passed to the primary chat panes.
  const [openSearchSignal, setOpenSearchSignal] = useState(0)
  const evaluateDraft = useConnectionStore(s => s.evaluateDraft)
  const sendPermissionResponse = useConnectionStore(s => s.sendPermissionResponse)
  const switchSession = useConnectionStore(s => s.switchSession)
  // #4982 — banner rendered when the server rejects a stale sessionId.
  // The message-handler clears activeSessionId on SESSION_NOT_FOUND so
  // the next user send doesn't loop the same toast; this banner gives
  // the operator a calm explanation while pointing at the sidebar.
  const sessionNotFoundError = useConnectionStore(s => s.sessionNotFoundError)
  const dismissSessionNotFoundError = useConnectionStore(s => s.dismissSessionNotFoundError)
  // #7603 — the active session's container-health state. Subscribed as two
  // primitives rather than the session object so a tab switch (or any other
  // field on that session moving) doesn't re-render the whole App shell.
  const activeContainerLostAt = useConnectionStore(s =>
    s.activeSessionId ? (s.sessionStates[s.activeSessionId]?.containerLostAt ?? null) : null,
  )
  const activeContainerReattachError = useConnectionStore(s =>
    s.activeSessionId
      ? (s.sessionStates[s.activeSessionId]?.containerReattachError ?? null)
      : null,
  )
  const dismissContainerLost = useConnectionStore(s => s.dismissContainerLost)
  // Per-folder trust for the active session's project settings.
  const activeFolderTrust = useConnectionStore(s => (s.activeSessionId ? s.folderTrust?.[s.activeSessionId] : undefined))
  const activeFolderTrustPending = useConnectionStore(s => (s.activeSessionId ? Boolean(s.folderTrustPending?.[s.activeSessionId]) : false))
  const activeFolderTrustError = useConnectionStore(s => (s.activeSessionId ? (s.folderTrustError?.[s.activeSessionId] ?? null) : null))
  const activeFolderTrustNotice = useConnectionStore(s => (s.activeSessionId ? (s.folderTrustNotice?.[s.activeSessionId] ?? null) : null))
  const trustFolder = useConnectionStore(s => s.trustFolder)
  const untrustFolder = useConnectionStore(s => s.untrustFolder)
  // #7603 — content of the most recent user turn, for the banner's Retry.
  // Same "resend the last user message" contract StreamStallChip already uses
  // (#4476): a fresh turn either succeeds — which clears the banner via the
  // `result` path — or re-surfaces the vanish. Null when the session has no
  // user turn yet, which hides the button rather than rendering a dead one.
  const lastUserInputContent = useMemo(() => {
    // #9795: a follow-up a Stop discarded was never sent; Retry resends the last SENT message.
    return lastSentUserInput(storeMessages)?.content ?? null
  }, [storeMessages])
  const destroySession = useConnectionStore(s => s.destroySession)
  const renameSession = useConnectionStore(s => s.renameSession)
  const createSession = useConnectionStore(s => s.createSession)
  const revokeToken = useConnectionStore(s => s.revokeToken)
  const confirmSessionClose = useConnectionStore(s => s.confirmSessionClose)
  const setViewMode = useConnectionStore(s => s.setViewMode)
  // #5835 (PR2) / #5986: drive the live PTY mirror's opt-in. While the Output
  // tab is shown for a PTY-backed session (claude-tui OR user-shell — see
  // isPtyProvider), opt into terminal_output; opt out on leave / session switch
  // / provider change. If the Output tab is somehow active on a session with no
  // PTY mirror (e.g. after switching to a chat provider), fall back to chat —
  // the tab is hidden there, so the user shouldn't be stranded on it.
  useEffect(() => {
    // #5986/#5997 — user-shell has no Chat view (the tab is hidden). Redirect
    // the operator to the Output terminal ONLY from the now-hidden Chat tab
    // (e.g. a persisted 'chat' viewMode carried over from a prior session). We
    // deliberately do NOT force away from other tabs (Files / System / Diff /
    // Envs are useful for a shell's cwd) — snapping back from every non-terminal
    // view trapped the operator on the terminal (#5997).
    if (isUserShell && viewMode === 'chat') {
      setViewMode('terminal')
      return
    }
    // Only force away from the Output tab once we KNOW the active session has no
    // PTY mirror. During the initial-load / reconnect window the provider is
    // still null/unknown — force-switching then would kick the operator out of a
    // persisted Output view for a claude-tui session (Copilot #5838).
    if (viewMode === 'terminal' && activeSessionProvider != null && !isPtyProvider) {
      setViewMode('chat')
      return
    }
    // Gate the opt-in on a live socket and depend on connectionPhase, so a
    // reconnect (which clears the server-side terminalSessionIds set) re-runs
    // this effect and re-subscribes — otherwise the mirror silently stops
    // updating until the user toggles tabs (Copilot #5838). Both claude-tui and
    // user-shell expose a live PTY mirror, so subscribe for either (#5986).
    if (viewMode === 'terminal' && isPtyProvider && activeSessionId && connectionPhase === 'connected') {
      subscribeTerminalMirror(activeSessionId)
      return () => unsubscribeTerminalMirror(activeSessionId)
    }
  }, [viewMode, activeSessionId, activeSessionProvider, isUserShell, isPtyProvider, connectionPhase, subscribeTerminalMirror, unsubscribeTerminalMirror, setViewMode])
  const setModel = useConnectionStore(s => s.setModel)
  const setPermissionMode = useConnectionStore(s => s.setPermissionMode)
  const setThinkingLevel = useConnectionStore(s => s.setThinkingLevel)
  // setPromptEvaluator now consumed directly by SettingsPanel — moved out
  // of the header in fix/auto-evaluate-to-settings (avoids the wrapping
  // "Auto-" / "evaluate" header label and gives the toggle a hint line).
  // #3209: skills runtime API
  const requestListSkills = useConnectionStore(s => s.requestListSkills)
  const activateSkill = useConnectionStore(s => s.activateSkill)
  const deactivateSkill = useConnectionStore(s => s.deactivateSkill)
  // #3270: 'Accept new content' affordance — pairs with skill_trust_accept
  // server handler (#3235/#3269).
  const acceptSkillTrust = useConnectionStore(s => s.acceptSkillTrust)
  // #3272: gate the Accept button on (a) the server's advertised
  // capability AND (b) an actually-connected socket. Without the
  // connection check, capability state surviving from a previous
  // connection could leave the button rendered while disconnected /
  // reconnecting — clicks would then silently no-op. Treat missing
  // flag as false — fail-closed.
  const skillTrustAcceptSupported = useConnectionStore(s =>
    s.connectionPhase === 'connected' && !!s.serverCapabilities?.skillTrustAccept,
  )
  // #3298: community-skill first-activation trust grant. Gate on (a)
  // server capability AND (b) connected socket — same pattern as
  // skillTrustAcceptSupported above.
  const grantCommunitySkillTrust = useConnectionStore(s => s.grantCommunitySkillTrust)
  const skillTrustGrantSupported = useConnectionStore(s =>
    s.connectionPhase === 'connected' && !!s.serverCapabilities?.skillTrustGrant,
  )
  const [skillsPanelOpen, setSkillsPanelOpen] = useState(false)
  const dismissServerError = useConnectionStore(s => s.dismissServerError)
  const dismissInfoNotification = useConnectionStore(s => s.dismissInfoNotification)
  const dismissSessionNotification = useConnectionStore(s => s.dismissSessionNotification)
  // #4890 — Slack-style notifications widget read/unread actions. Pulled
  // as discrete selectors so a notifications-only state change doesn't
  // re-render unrelated chrome.
  const markSessionNotificationRead = useConnectionStore(s => s.markSessionNotificationRead)
  const markAllSessionNotificationsRead = useConnectionStore(s => s.markAllSessionNotificationsRead)
  // #6790 — dismiss an active dev-server preview tunnel from the header chip.
  const closeDevPreview = useConnectionStore(s => s.closeDevPreview)
  const openDevPreview = useConnectionStore(s => s.openDevPreview)
  // #7344 — the active session's pull-request / CI status for the header chip.
  // Selected by session id rather than through getActiveSessionState(), because
  // the snapshot lives in its own session-keyed slice (a reply can land after a
  // tab switch and must stay filed under the session it describes).
  const requestSessionPrStatus = useConnectionStore(s => s.requestSessionPrStatus)
  // Optional-chained on the SLICES, not just the keys: several App-level test
  // fixtures mock the store with partial shapes that predate these fields (the
  // same reason DevPreviewChip's `previews` prop is optional), so the record can
  // genuinely arrive undefined — treated the same as "no snapshot yet".
  const sessionPrStatus = useConnectionStore(s => (s.activeSessionId ? s.sessionPrStatus?.[s.activeSessionId] ?? null : null))
  const sessionPrStatusLoading = useConnectionStore(s => (s.activeSessionId ? s.sessionPrStatusLoading?.[s.activeSessionId] === true : false))
  // #7430 — the same session's unresolved review-thread count, on its own
  // request and its own clock. Optional-chained on the SLICE for the same
  // partial-store-fixture reason as the two selectors above.
  const requestSessionPrThreads = useConnectionStore(s => s.requestSessionPrThreads)
  const sessionPrThreads = useConnectionStore(s => (s.activeSessionId ? s.sessionPrThreads?.[s.activeSessionId] ?? null : null))
  // No window: an explicit Refresh must always go to the wire, or the button
  // silently does nothing within the auto-pull window.
  //
  // #7430: the thread count is pulled HERE and from the prefill click, and
  // nowhere else. It deliberately does NOT ride the auto-pull effect below —
  // that effect re-fires on every tab switch, and the entire reason the count
  // is not on the daemon's CI sweep is that a `gh` subprocess must not be spent
  // on a schedule. A click is a schedule of one.
  const refreshSessionPrStatus = useCallback(() => {
    requestSessionPrStatus()
    requestSessionPrThreads()
  }, [requestSessionPrStatus, requestSessionPrThreads])

  // #7344: pull the session's PR/CI status so the header chip has something to
  // show without the user clicking Refresh first. Deliberately NOT a poll — the
  // automatic completion event that wakes the agent is the follow-on slice;
  // here a recent reading plus a visible Refresh beats no reading at all.
  //
  // This re-fires on every tab switch, which is what we want (returning to a
  // tab is exactly when a stale CI answer is worth re-checking) but would spawn
  // a git + `gh pr list` pair per switch. AUTO_PULL_MAX_AGE_MS bounds that rate
  // in the store; the chip's Refresh passes no window and always re-fetches.
  useEffect(() => {
    if (activeSessionId && connectionPhase === 'connected') requestSessionPrStatus(activeSessionId, SESSION_PR_STATUS_AUTO_PULL_MAX_AGE_MS)
  }, [activeSessionId, connectionPhase, requestSessionPrStatus])
  const conversationHistory = useConnectionStore(s => s.conversationHistory)
  const fetchConversationHistory = useConnectionStore(s => s.fetchConversationHistory)
  const resumeConversation = useConnectionStore(s => s.resumeConversation)
  // #6863 — read-only transcript viewer.
  const transcriptViewer = useConnectionStore(s => s.transcriptViewer)
  const requestConversationTranscript = useConnectionStore(s => s.requestConversationTranscript)
  const closeTranscriptViewer = useConnectionStore(s => s.closeTranscriptViewer)
  const takeOverViewedConversation = useConnectionStore(s => s.takeOverViewedConversation)
  const sendUserQuestionResponse = useConnectionStore(s => s.sendUserQuestionResponse)
  const markPromptAnswered = useConnectionStore(s => s.markPromptAnswered)
  const fetchFileList = useConnectionStore(s => s.fetchFileList)
  const fetchSlashCommands = useConnectionStore(s => s.fetchSlashCommands)
  const searchResults = useConnectionStore(s => s.searchResults)
  const searchLoading = useConnectionStore(s => s.searchLoading)
  const searchQuery = useConnectionStore(s => s.searchQuery)
  const searchConversations = useConnectionStore(s => s.searchConversations)
  const clearSearchResults = useConnectionStore(s => s.clearSearchResults)

  // Command palette
  const commands = useCommands(isPtyProvider)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [fileOpenPaletteOpen, setFileOpenPaletteOpen] = useState(false)
  const [symbolSearchOpen, setSymbolSearchOpen] = useState(false)
  const [codeSearchOpen, setCodeSearchOpen] = useState(false)
  // #6477 — the references palette is opened by alt+click (store-driven), not a shortcut.
  const referencesOpen = useConnectionStore(s => s.referencesOpen)

  // Local state
  const [showCreateSession, setShowCreateSession] = useState(false)
  const [pendingCwd, setPendingCwd] = useState<string | null>(null)
  // #5553 — the open per-repo settings drawer target (path + name), or null.
  const [repoPresetDrawer, setRepoPresetDrawer] = useState<{ path: string; name: string } | null>(null)
  const [isCreatingSession, setIsCreatingSession] = useState(false)
  // #9740: the correlation id of the create the dialog sent (null when none).
  const dialogCreateIdRef = useRef<string | null>(null)
  const [sessionCreateError, setSessionCreateError] = useState<string | null>(null)
  const [fileAttachments, renderFileAttachments] = useState<FileAttachment[]>([])
  const [imageAttachments, renderImageAttachments] = useState<MediaAttachment[]>([])
  const fileAttachmentsRef = useRef<FileAttachment[]>([])
  const imageAttachmentsRef = useRef<MediaAttachment[]>([])
  const composerMediaChangedRef = useRef<() => void>(() => {})
  // Attachment writers own the live value. Never overwrite it from a render:
  // async paste/drop completion can precede an acknowledgement in the same batch.
  const setFileAttachments = useCallback((update: React.SetStateAction<FileAttachment[]>) => {
    const next = typeof update === 'function' ? update(fileAttachmentsRef.current) : update
    fileAttachmentsRef.current = next
    renderFileAttachments(next)
    composerMediaChangedRef.current()
  }, [])
  const setImageAttachments = useCallback((update: React.SetStateAction<MediaAttachment[]>) => {
    const next = typeof update === 'function' ? update(imageAttachmentsRef.current) : update
    imageAttachmentsRef.current = next
    renderImageAttachments(next)
    composerMediaChangedRef.current()
  }, [])
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(() => loadPersistedSidebarWidth() ?? 240)
  const [sidebarFilter, setSidebarFilter] = useState('')
  // #4045: sidebar right-click context menu state. `null` when closed.
  const [sidebarContextMenu, setSidebarContextMenu] = useState<{
    target: ContextMenuTarget
    x: number
    y: number
  } | null>(null)
  const [checkpointsOpen, setCheckpointsOpen] = useState(false)
  // #5560 — Control Room tab (#5204), converged Settings redirect (#5544), the
  // legacy settings modal + shortcut-help flags, and split-view mode all live
  // in `useControlRoomState` (split-view is co-located because openControlRoom
  // clears it).
  const {
    controlRoomOpen,
    controlRoomActive,
    setControlRoomActive,
    controlRoomRedirect,
    controlRoomInitialTab,
    settingsOpen,
    setSettingsOpen,
    shortcutHelpOpen,
    setShortcutHelpOpen,
    splitMode,
    setSplitMode,
    openControlRoom,
    openControlRoomAt,
    openSettings,
    closeControlRoom,
  } = useControlRoomState()
  // #5997 — split view is a chat|terminal pane pair; it makes no sense for a
  // terminal-only user-shell session (the chat half renders empty). The Split
  // button is hidden for user-shell in ViewSwitcher, but a split carried over
  // from a prior chat session would persist — clear it when a user-shell
  // session becomes active so the operator is never left with an empty pane.
  useEffect(() => {
    if (isUserShell && splitMode) {
      setSplitMode(null)
      persistSplitMode(null)
    }
  }, [isUserShell, splitMode, setSplitMode])
  // #5206 — the session id awaiting close-confirmation, or null when no
  // confirm is pending. Drives the ConfirmDialog rendered near the modals.
  const [closeConfirmSessionId, setCloseConfirmSessionId] = useState<string | null>(null)
  // #5202 — when an Investigate verdict launches a session, the reason note is
  // stashed here at click time and seeded into the new session's composer once
  // the server confirms the session (the create-confirm effect). A ref (not
  // state) so it survives without re-renders and is read at the transition.
  const pendingSeedPromptRef = useRef<string | null>(null)
  const pendingSeedIsExplicitRef = useRef(false)

  // #5217 — single owner of the create-session picker open path. Every opener
  // routes through this so none can diverge on the three things that must stay
  // in lockstep: the pre-filled cwd, the Investigate seed ref (#5202 — only the
  // Investigate opener passes a non-null seed; everyone else clears it so a
  // stale reason can't leak into an unrelated session, #5214), and showing the
  // modal. Stable identity ([] deps) so effects/handlers can depend on it freely.
  const openCreateSession = useCallback(({ cwd = null, seed = null, preferSeed = false }: { cwd?: string | null; seed?: string | null; preferSeed?: boolean } = {}) => {
    pendingSeedPromptRef.current = seed || null
    pendingSeedIsExplicitRef.current = preferSeed
    setPendingCwd(cwd)
    setShowCreateSession(true)
  }, [])
  const continueFromSeed = useCallback((options: { cwd: string; seed: string }) => {
    openCreateSession({ ...options, preferSeed: true })
  }, [openCreateSession])

  // #3073: copy chat transcript to clipboard with brief "Copied" feedback.
  const [transcriptCopied, setTranscriptCopied] = useState(false)
  const transcriptResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleCopyTranscript = useCallback(() => {
    const text = formatTranscript(storeMessages)
    if (!text) return
    // #4673: route through the clipboard helper so Tauri builds use the
    // native plugin (navigator.clipboard.writeText silently no-ops in
    // WKWebView). Only flash the "Copied!" check mark if the helper actually
    // wrote — otherwise the indicator lies about an empty OS clipboard.
    void clipboardWriteText(text).then((ok) => {
      if (!ok) {
        // #4629: when the helper reports failure (Tauri plugin rejected,
        // navigator.clipboard missing in a non-secure context, etc.) the
        // OS clipboard was NOT written. The original bug was that the
        // dashboard swallowed this silently and the "Copied!" tooltip
        // still flashed, so the user pasted the wrong content into the
        // next app. PR #4676 stopped the misleading flash; this surfaces
        // a visible toast so the user knows to retry instead of being
        // left guessing why Cmd+V pasted stale data.
        // #4870: tag as 'warning' (yellow) rather than the default
        // 'error' (red). Per the #4148 convention, red is reserved
        // for destructive failures like STREAM_ERROR / ABORT; a
        // failed clipboard write is non-destructive — the user just
        // needs to retry — so warning is the visually honest level.
        useConnectionStore.getState().addServerError(
          'Failed to copy transcript to clipboard. Please try again.',
          undefined,
          'warning',
        )
        return
      }
      setTranscriptCopied(true)
      if (transcriptResetTimerRef.current) clearTimeout(transcriptResetTimerRef.current)
      transcriptResetTimerRef.current = setTimeout(() => setTranscriptCopied(false), 1500)
    })
  }, [storeMessages])
  useEffect(() => () => {
    if (transcriptResetTimerRef.current) clearTimeout(transcriptResetTimerRef.current)
  }, [])

  // #5547: copy a SPECIFIC session's transcript (the sidebar right-click
  // action). Unlike handleCopyTranscript (which copies the ACTIVE session via
  // `storeMessages`), this reads the target session's messages straight from
  // the store so it works without switching sessions first. Routes through the
  // same clipboard helper + warning-toast-on-failure path.
  const handleCopySessionTranscript = useCallback((sessionId: string) => {
    const ss = useConnectionStore.getState().sessionStates[sessionId]
    const text = ss ? formatTranscript(ss.messages) : ''
    if (!text) {
      useConnectionStore.getState().addInfoNotification('No transcript to copy for this session yet.')
      return
    }
    void clipboardWriteText(text).then((ok) => {
      if (!ok) {
        useConnectionStore.getState().addServerError(
          'Failed to copy transcript to clipboard. Please try again.',
          undefined,
          'warning',
        )
        return
      }
      useConnectionStore.getState().addInfoNotification('Transcript copied to clipboard.')
    })
  }, [])

  // #5547: cross-session /compact. Ask the server to summarize the session's
  // persisted history, then open the create-session modal with the session's
  // cwd prefilled and the brief seeded EDITABLE in the composer (never
  // auto-sent — reuses the Investigate seed path). Progress + failures surface
  // as info / error toasts; a per-session in-flight latch disables re-entry so
  // a double right-click can't fire two model calls.
  const summarizingSessionsRef = useRef<Set<string>>(new Set())
  const handleSummarizeAndCreateSession = useCallback((sessionId: string) => {
    if (summarizingSessionsRef.current.has(sessionId)) return
    const store = useConnectionStore.getState()
    const session = store.sessions.find(s => s.sessionId === sessionId)
    const cwd = session?.cwd || null
    summarizingSessionsRef.current.add(sessionId)
    store.addInfoNotification('Summarizing session…')
    void store.summarizeSession(sessionId)
      .then(({ summary }) => {
        // Open the create-session modal pre-filled, with the brief staged as
        // the first (editable) composer message. Mirrors handleInvestigate.
        openCreateSession({ cwd, seed: summary })
      })
      .catch((err: unknown) => {
        useConnectionStore.getState().addServerError(
          err instanceof Error ? err.message : 'Could not summarize this session.',
          undefined,
          'warning',
        )
      })
      .finally(() => {
        summarizingSessionsRef.current.delete(sessionId)
      })
  }, [openCreateSession])

  const [showConsoleTab, setShowConsoleTab] = useState(() => {
    return loadPersistedShowConsoleTab()
  })
  // #6799 — global compact chat filter (hide tool calls + thinking, mobile
  // parity). Seeded from the persisted preference so the choice survives a
  // reload; the filter is applied in the shared `buildChatViewMessages` pass
  // via useChatMessages below.
  const [compactChatFilter, setCompactChatFilter] = useState(() => loadPersistedCompactChatFilter())
  const toggleCompactChatFilter = useCallback((enabled: boolean) => {
    setCompactChatFilter(enabled)
    persistCompactChatFilter(enabled)
  }, [])
  const [isSwitchingSession, setIsSwitchingSession] = useState(false)
  // #8231 — the active session's history replay is still arriving (hint gate).
  const activeReplayInProgress = useReplayInProgress(activeSessionId)

  // Clear the switching flag once the active session actually changes
  useEffect(() => {
    setIsSwitchingSession(false)
  }, [activeSessionId])

  const [pendingJump, setPendingJump] = useState<{ sessionId: string; permission?: { id: string } } | null>(null)
  const handleSwitchSession = useCallback((sessionId: string) => {
    // #7535 — ASK FIRST, ACT AFTER. Every side effect below hangs off
    // `switchSession`'s boolean, so a refused jump applies NO PART of a
    // successful one.
    //
    // This used to open with an unconditional `setControlRoomActive(false)`,
    // which made the whole observable outcome of a refused jump "the Control
    // Room closed and nothing else happened". For the session tabs that is
    // unreachable (they index into `sessions`), and for the two rendered
    // notification surfaces #7516/#7528 gates it at render time — but the OS
    // turn-complete notification has no render surface to gate. Its card sits
    // in the notification centre with the id baked in and is only ever
    // dispatched while the window is UNfocused, so the click lands minutes
    // later against a roster that has moved on. PR #7528 read that as landing
    // on a silent refusal; it was not silent, it was HALF-APPLIED.
    //
    // Deliberately still SILENT on refusal, not a toast: what #7511 got right
    // was doing nothing, and what was broken was doing half of something.
    //
    // Be accurate about what that choice does and does not cost, because the
    // first draft of this comment was not (PR #7539 review F1). EVERY caller of
    // this handler is an operator action — tab click, sidebar row, Cmd+N and
    // the tab-cycle shortcuts, the SessionBar jump-to-pending button, the
    // notification banner, the notifications-widget row, the OS card. The two
    // MACHINE callers do not come through here at all: follow-mode
    // (`store/message-handler.ts`) and the permission auto-switch
    // (`store/connection.ts`) both call the raw store action directly, so
    // `switchSession`'s own "do nothing rather than log noise" argument is
    // theirs and does not constrain this handler. Nor would surfacing a refusal
    // here need a second membership reading: the boolean is in hand one line
    // below, and the message would be written beside it.
    //
    // So the silence is a choice on its merits, not a constraint: (1) #7511's
    // precedent — a refusal reachable through ordinary use is honestly answered
    // by doing nothing, and the bug was the half-applied state, not the quiet;
    // (2) the honest surface already exists and is already reached — clicking a
    // native notification focuses the window, and the widget row and banner for
    // that session are gated by #7516/#7528 and already read "No longer open";
    // (3) this click path does not exist on every surface — it works on the web
    // backend and bundled macOS desktop builds, but a Windows / Linux desktop
    // notification cannot report a click (#7367) — so a toast here would cover
    // only part of the surface. If a later change makes a refusal worth SAYING, say it here off
    // the boolean; nothing structural is in the way.
    //
    // #8875 — the store door also refuses a LISTED session that is still
    // `starting`. The notification surfaces read "Starting…" for it instead of
    // "No longer open", and that refusal is just as inert here (the `false`
    // return below).
    //
    // ONE membership implementation, and it stays the store's (#7475/#7511).
    // The handler does not re-ask `isSessionListed`: a second reading here is
    // the copy that drifts from the door it mirrors.
    if (!switchSession(sessionId)) return false
    setPendingJump(null)
    // #5204 — clicking any session tab returns from the Control Room view, and
    // that must hold when the clicked session is ALREADY the active one (the CR
    // is overlaid on top of it, so its own tab is the way back). It survives the
    // reorder because `switchSession` returns `true` for the already-active id
    // before it reads the roster or writes anything — the early-return branch
    // this line used to sit above.
    setControlRoomActive(false)
    // #7475 — latch the switching state only when the switch actually happened.
    // `isSwitchingSession` blanks the whole content area until `activeSessionId`
    // changes, so latching it for the already-active id — whose `activeSessionId`
    // never changes — would wedge the dashboard on a "switching" placeholder
    // forever. Same contract as createSession's (#6285).
    if (sessionId !== activeSessionId) setIsSwitchingSession(true)
    return true
  }, [switchSession, activeSessionId])

  // #7516 — the RENDER-time reading of `switchSession`'s own membership check,
  // for the two operator-clicked controls that source their ids from
  // `sessionNotifications` (an append-only record that outlives the sessions it
  // describes). Deliberately the same `isSessionListed` the store calls, over
  // the same `sessions` array, so a jump that is offered is a jump that works.
  //
  // The refusal is surfaced HERE and not inside `handleSwitchSession`, and the
  // reason is NOT the one this comment used to give (PR #7539 review F1): it
  // said the handler is shared with follow-mode and the permission auto-switch,
  // whose silence must be preserved. Neither goes through the handler — both
  // call the raw store action — so no machine caller was ever being protected.
  //
  // The real reason is what each vantage point can express. A RENDER gate can
  // remove the affordance, which is what #7516 asks for: "looks clickable" and
  // "will work" must not disagree. The handler runs after the operator has
  // already aimed and clicked, so the best it can do is be INERT — which is
  // what #7535 fixed, separately from silence. The door stays SILENT on its own
  // merits (see the adjudication on `handleSwitchSession` above) and is now
  // also side-effect-FREE; those are two different properties and only the
  // second was broken. The OS notification has no render surface, so inert is
  // all that is available to it.
  const sessionIsListed = useCallback(
    (sessionId: string) => isSessionListed(sessions, sessionId),
    [sessions],
  )
  // #8875 — the render gates' reading of "listed but its provider start has not
  // settled", over the same `sessions` array `switchSession` refuses on, so a
  // row never offers a jump the door will decline (#7516).
  const sessionIsStarting = useCallback(
    (sessionId: string) => isSessionStarting(sessions, sessionId),
    [sessions],
  )

  // The actual session teardown, shared by the confirm path and the
  // no-confirm path (#5206).
  const performCloseSession = useCallback((sessionId: string, force?: boolean) => {
    // #3800: evict the per-session composer state (draft + collapsed-paste
    // blocks + next-id counter) so the refs further down don't leak the
    // pasted-text content for the lifetime of <App />. `handleSend` already
    // evicts on send; this closes the parallel path on session teardown.
    // The sessions-list reconciliation effect (#3977) is the belt-and-braces
    // backstop for server-driven removals, but evicting synchronously here
    // keeps the cleanup tied to the click.
    evictSessionComposerState(sessionId)
    // Only thread `force` when set, so the normal close path stays a single-arg
    // call (no spurious `undefined` second argument).
    if (force) destroySession(sessionId, true)
    else destroySession(sessionId)
  }, [destroySession])

  const handleCloseSession = useCallback((sessionId: string) => {
    // #5710 — a busy/running session is rejected by the server's #5695 guard
    // ("interrupt it first"). For a WEDGED session that never reports turn-end
    // that's a dead end, so offer an explicit force-delete confirm here that
    // sends `force: true`. `isBusy` is the client-visible proxy for the server's
    // `isRunning`. window.confirm is synchronous and matches the auto-mode
    // confirm pattern used elsewhere in the dashboard.
    const session = sessions.find(s => s.sessionId === sessionId)
    if (session?.isBusy) {
      const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm('This session is still running. Delete it anyway? The in-flight turn will be interrupted and any uncommitted work in its worktree may be lost.')
        : true
      if (!ok) return
      performCloseSession(sessionId, true)
      return
    }
    // #5206 — gate the teardown behind a styled confirm dialog when the
    // setting is enabled (the default). When disabled, close immediately.
    // The Control Room tab closes via its own non-session path and never
    // reaches here, so it stays exempt from the confirmation.
    if (confirmSessionClose) {
      setCloseConfirmSessionId(sessionId)
      return
    }
    performCloseSession(sessionId)
  }, [sessions, confirmSessionClose, performCloseSession])

  // #3567 / #3602: dedicated restart handler for the StdinDisabledBanner.
  // Creates a replacement session FIRST and then destroys the broken one so
  // the swap never leaves the user with zero sessions. The server's
  // `destroy_session` handler rejects "Cannot destroy the last session" (see
  // `packages/server/src/handlers/session-handlers.js`), so a destroy-first
  // ordering would fail in the common case where the wedged session is the
  // only one open. Creating first also avoids an intermediate
  // `session_switched` away from the restarted session when the active
  // session is destroyed. The replacement keeps the same cwd / name /
  // provider / model / permissionMode so the user lands back where they
  // started without going through the create-session modal. No confirm
  // dialog — destruction is implicit in "restart" and any in-flight Claude
  // work was already wedged behind the broken stdin pipe.
  const handleRestartSession = useCallback((sessionId: string) => {
    const session = sessions.find(s => s.sessionId === sessionId)
    if (!session) return
    createSession({
      name: session.name,
      cwd: session.cwd || undefined,
      provider: session.provider,
      model: session.model || undefined,
      permissionMode: session.permissionMode || undefined,
      worktree: session.worktree,
    })
    // #3800: same per-session composer eviction as handleCloseSession. The
    // restart path also tears down the old session via destroySession, so
    // its draft / collapsed-paste entries would otherwise linger keyed by
    // the now-defunct sessionId. The #3977 reconciliation effect would
    // also catch this once `sessions[]` rebroadcasts without the old id,
    // but evicting here keeps the cleanup tied to the click.
    evictSessionComposerState(sessionId)
    destroySession(sessionId)
  }, [sessions, destroySession, createSession])

  // #4045: sidebar right-click context menu open + dismiss handlers. The
  // open path stashes the click target + viewport coordinates so the
  // SessionContextMenu can render at the cursor. Dismiss clears state.
  // #4372: move focus to the row before opening the menu. A right-click
  // does not move focus by default, so without this the SessionContextMenu's
  // `previouslyFocused` capture (PR #4369) lands on whatever the user last
  // clicked (often the composer textarea) and Esc returns focus there
  // instead of to the row.
  const handleSidebarContextMenu = useCallback((target: ContextMenuTarget, event: React.MouseEvent) => {
    if (event.currentTarget instanceof HTMLElement) {
      event.currentTarget.focus()
    }
    setSidebarContextMenu({ target, x: event.clientX, y: event.clientY })
  }, [])
  const dismissSidebarContextMenu = useCallback(() => {
    setSidebarContextMenu(null)
  }, [])
  // Close the menu in the same update so its cleanup restores the row
  // before Help captures its opener. The menu item itself is about to disappear.
  const setHelpFromShortcut = useCallback<typeof setShortcutHelpOpen>((update) => {
    dismissSidebarContextMenu()
    setShortcutHelpOpen(update)
  }, [dismissSidebarContextMenu, setShortcutHelpOpen])

  // #7329: sidebar row → Rename. The inline editor lives in the SessionBar tab,
  // so the sidebar only raises a request (new object per request so renaming
  // the same session twice re-fires); SessionBar consumes it and clears it.
  const [renameRequest, setRenameRequest] = useState<{ sessionId: string; nonce: number } | null>(null)
  const requestRenameSession = useCallback((sessionId: string) => {
    setRenameRequest(prev => ({ sessionId, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])
  const clearRenameRequest = useCallback(() => setRenameRequest(null), [])
  // #7330: sidebar repo-group header → Rename. Same shape as the session
  // request above, except the inline editor lives in the Sidebar header itself.
  const [repoRenameRequest, setRepoRenameRequest] = useState<{ path: string; nonce: number } | null>(null)
  const requestRenameRepo = useCallback((path: string) => {
    setRepoRenameRequest(prev => ({ path, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])
  const clearRepoRenameRequest = useCallback(() => setRepoRenameRequest(null), [])

  // #4045/#4249: build the menu item list for the currently-targeted sidebar
  // row. Branching by target.type and capability-gating ("Open in Finder"
  // only under Tauri; resumable "Open in Finder" only when the conversation
  // record carries a cwd) lives in buildSidebarContextMenuItems so the
  // per-branch logic is unit-testable without rendering App.
  const sidebarContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!sidebarContextMenu) return []
    return buildSidebarContextMenuItems({
      target: sidebarContextMenu.target,
      sessions,
      conversationHistory,
      isTauri: isTauri(),
      createSession,
      resumeConversation,
      viewConversation: requestConversationTranscript,
      revealInFinder,
      onRevealError: (message) => {
        useConnectionStore.getState().addServerError(message)
      },
      copyToClipboard: (text) => {
        // #4673: route through the clipboard helper so Tauri builds use the
        // native plugin instead of navigator.clipboard (which silently
        // no-ops in WKWebView).
        // #4871: surface a visible warning toast on failure so the user
        // knows the OS clipboard was NOT written (Tauri plugin rejected,
        // navigator.clipboard missing in a non-secure context, etc.).
        // Mirrors the #4857 / #4629 pattern applied to handleCopyTranscript
        // above. Severity is 'warning' (not the default 'error') per #4870 —
        // a failed clipboard write is non-destructive, the user just retries.
        void clipboardWriteText(text).then((ok) => {
          if (!ok) {
            useConnectionStore.getState().addServerError(
              'Failed to copy to clipboard. Please try again.',
              undefined,
              'warning',
            )
          }
        })
      },
      openCreateSessionAt: (cwd) => {
        // #5214/#5217 — context-menu opener; not an Investigate launch (seed
        // cleared by the shared helper).
        openCreateSession({ cwd })
      },
      copySessionTranscript: handleCopySessionTranscript,
      summarizeAndCreateSession: handleSummarizeAndCreateSession,
      confirmCloseSession: handleCloseSession,
      requestRenameSession,
      requestRenameRepo,
    })
  }, [
    sidebarContextMenu,
    sessions,
    conversationHistory,
    createSession,
    resumeConversation,
    requestConversationTranscript,
    handleCloseSession,
    openCreateSession,
    handleCopySessionTranscript,
    handleSummarizeAndCreateSession,
    requestRenameSession,
    requestRenameRepo,
  ])

  /**
   * Append processed image attachments to the composer's pending-image
   * tray. Hoisted above the keydown listener so the Ctrl+V Tauri path
   * (which produces a single base64-decoded attachment) and the File-based
   * paste/drop paths in `handleImagePaste` / `handleImageDrop` (which
   * produce arrays from `processImageFiles`) all share one append point
   * (#3796 review).
   */
  const appendImageAttachments = useCallback((attachments: MediaAttachment[]) => {
    if (attachments.length === 0) return
    setImageAttachments(prev => [...prev, ...attachments])
  }, [])

  // #6763 — the room left in the tray, read from the live refs at the moment of
  // the append (not from a count taken before an await). One check for the
  // attach path and the desktop Ctrl+V shortcut: count (with `@` file refs) and bytes.
  const refusalForTray = useCallback((att: MediaAttachment): string | null => {
    const tray = imageAttachmentsRef.current
    return trayRefusal(
      att,
      fileAttachmentsRef.current.length + tray.length,
      tray.reduce((sum, a) => sum + attachmentBytes(a), 0),
    )
  }, [])

  const appendCheckedAttachments = useCallback((attachments: MediaAttachment[]) => {
    for (const att of attachments) {
      const refusal = refusalForTray(att)
      if (refusal) {
        useConnectionStore.getState().addInfoNotification(refusal)
        continue
      }
      appendImageAttachments([att])
    }
  }, [appendImageAttachments, refusalForTray])

  // Latest-handler ref for the Cmd+Shift+L device-pairing shortcut. `handleShowQr`
  // (from useQrModal) and `isConnected` are declared BELOW this dispatch call, so
  // the shortcut reads them through a ref rather than forcing a hook reorder. The
  // ref is assigned once both are in scope (search: showQrRef.current =).
  const showQrRef = useRef<(() => void) | null>(null)
  // #8312 — the "Send to agent" action of whichever terminal view is mounted; the
  // Cmd/Ctrl+Shift+E shortcut runs it. Registered by <MultiTerminalView>.
  const sendTerminalSelectionRef = useRef<(() => boolean) | null>(null)
  const registerSendTerminalSelection = useCallback((run: (() => boolean) | null) => {
    sendTerminalSelectionRef.current = run
  }, [])

  // #4770: keydown dispatch (Backspace prevention + Tauri Ctrl+V image
  // paste + registry-routed shortcuts) lives in useShortcutDispatch so
  // App stays under the SRP threshold and the dispatch ladder is
  // independently testable.
  useShortcutDispatch({
    shortcutRegistry,
    sessions,
    activeSessionId,
    viewMode,
    setViewMode,
    setSplitMode,
    // #5997 — gate the chat/terminal toggle + split shortcuts off for a
    // terminal-only user-shell session (no chat surface to toggle/split).
    terminalOnly: isUserShell,
    setPaletteOpen,
    setSidebarOpen,
    setSettingsOpen,
    // #5544 — Cmd+, redirects to the Control Room Settings tab.
    openSettings,
    setShowCreateSession,
    setShortcutHelpOpen: setHelpFromShortcut,
    handleSwitchSession,
    handleCloseSession,
    handleCopyTranscript,
    sendInterrupt,
    setPermissionMode,
    // #6761 — Shift+Alt+P cycles through the modes the header select offers:
    // the same roster, the same Auto gate, usable only while the select is.
    permissionModes: filteredPermissionModes,
    autoPermissionModeAllowed,
    permissionModeCycleEnabled: dropdownFlags.showPermissionMode && !!activeSessionId && connectionPhase === 'connected',
    appendImageAttachments: appendCheckedAttachments,
    openFilePalette: () => { if (ideEnabled) setFileOpenPaletteOpen(true) },
    openSymbolSearch: () => { if (ideEnabled) setSymbolSearchOpen(true) },
    openCodeSearch: () => { if (ideEnabled) setCodeSearchOpen(true) },
    // Cmd+Shift+L → device-pairing QR. Stable closure over a ref, since
    // handleShowQr/isConnected are declared below; the ref no-ops when null
    // (disconnected), so the shortcut only opens the modal when there's a server.
    showQr: () => showQrRef.current?.(),
    // #6788 — Cmd/Ctrl+F summons the in-session find bar. Only intercept the
    // browser's native find when a chat transcript is on screen (chat view, or a
    // split whose first pane is chat); elsewhere the event falls through.
    chatTranscriptVisible: viewMode === 'chat' || splitMode !== null,
    openTranscriptSearch: () => setOpenSearchSignal(n => n + 1),
    sendTerminalSelection: () => sendTerminalSelectionRef.current?.() ?? false,
  })

  const trackedCommands = useMemo(
    () => commands.map(cmd => ({
      ...cmd,
      action: () => {
        recordMruCommand(cmd.id)
        // Override commands that need App-level state
        if (cmd.id === 'new-session') {
          // #5217 — plain new session via the shared opener (resets cwd +
          // clears any stashed Investigate seed).
          openCreateSession()
        } else if (cmd.id === 'toggle-sidebar') {
          setSidebarOpen(prev => !prev)
        } else {
          cmd.action()
        }
      },
    })),
    [commands],
  )

  // Auto-connect on mount — use page token (served by local server),
  // or fall back to the last active server from the registry.
  // Reads registry via getState() to avoid reactive deps (mount-only effect).
  //
  // NOTE: precedence here (local-first) is intentionally the inverse of
  // retryConnection's (active-server-first). A fresh page load returns to the
  // local "home" daemon; a manual Retry resumes whatever you were connected to.
  // The two don't collide in practice — connectLocal nulls activeServerId.
  useEffect(() => {
    // #9033 — '' (not null) when the daemon runs with --no-auth: no token is needed.
    const token = getLocalConnectionToken()
    if (token !== null) {
      // Served by a local daemon — connect to "this machine" (scope null).
      useConnectionStore.getState().connectLocal()
      return
    }
    const { activeServerId: savedId, serverRegistry: registry, connectToServer: connectSrv } = useConnectionStore.getState()
    if (savedId && registry.some(s => s.id === savedId)) {
      connectSrv(savedId)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connect])

  // Close on confirmation even if an earlier error stopped the spinner (#9787).
  useEffect(() => {
    const sessionId = dialogCreateIdRef.current ? createConfirmedSessions?.[dialogCreateIdRef.current] : undefined
    if (sessionId) {
      dialogCreateIdRef.current = null
      setDialogCreateId(null)
      setShowCreateSession(false)
      setIsCreatingSession(false)
      setSessionCreateError(null)
      // #5202 — if this create was launched from an Investigate verdict, seed
      // the freshly-created session's composer with the reason note and drop
      // out of the Control Room so the operator lands in the new session. We
      // write the per-session draft ref too so the draft-restore effect (which
      // runs after this one on the same activeSessionId change) reads the seed
      // rather than clobbering it with an empty draft.
      // #5553: a server-provided repo-preset SEED (delivered on session_switched
      // and stashed in the store keyed by sessionId) takes precedence — it's the
      // repo's intentional first-message template. An explicit continuation path
      // selected by the operator takes priority over that default; other openers
      // keep the existing preset precedence. Falls back to the client-side
      // Investigate/summarize seed (#5202/#5547). Either way the seed is staged
      // EDITABLE (never auto-sent) via the same draft-ref path.
      const takeSeed = useConnectionStore.getState().takePendingServerSeed
      const serverSeed = typeof takeSeed === 'function' ? takeSeed(sessionId) : null
      const seed = pendingSeedIsExplicitRef.current ? pendingSeedPromptRef.current : serverSeed || pendingSeedPromptRef.current
      pendingSeedIsExplicitRef.current = false
      if (seed) {
        inputDraftsRef.current.set(sessionId, seed)
        if (activeSessionId === sessionId) {
          syncRestoredComposer(sessionId)
          setInputDraftValue(seed)
        }
        setControlRoomActive(false)
        pendingSeedPromptRef.current = null
      }
    }
  }, [activeSessionId, isCreatingSession, createConfirmedSessions, setDialogCreateId])

  // Show the create's own refusal in the modal when creating (#9740). Only a
  // refusal the store attributed to THIS dialog's create counts (see
  // store/create-failure.ts): the notice list also holds client-side warnings and
  // earlier errors, none of which say why the create failed.
  useEffect(() => {
    if (!isCreatingSession) return
    const message = findCreateFailure(createFailures, dialogCreateIdRef.current)
    if (message !== null) {
      setDialogCreateId(null)
      setSessionCreateError(message)
      setIsCreatingSession(false)
    }
  }, [createFailures, isCreatingSession, setDialogCreateId])

  // #6285 — clear a stranded "Creating…" spinner if the socket drops mid-create.
  // The socket onclose only resets ~12 transient flags, NOT isCreatingSession, and
  // a closed-socket createSession is a silent no-op — so a drop between Create-click
  // and the server's session_switched/session_error reply would wedge the spinner
  // forever. Reset it and surface a retryable error the moment connectionPhase
  // leaves 'connected' while a create is in flight.
  useEffect(() => {
    if (connectionPhase !== 'connected') setDialogCreateId(null)
    if (isCreatingSession && connectionPhase !== 'connected') {
      setIsCreatingSession(false)
      setSessionCreateError('Connection lost — try again')
    }
  }, [connectionPhase, isCreatingSession, setDialogCreateId])

  useEffect(() => () => setDialogCreateId(null), [setDialogCreateId])

  // #4770: chat-message pipeline (filter system events + group activity
  // runs + apply streaming overlay + flatten to ChatViewMessage[]) is
  // extracted to `useChatMessages` so the derivations are independently
  // testable. The hook also exposes `storeMsgMap` (O(1) renderMessage
  // lookup) and `stalledPromptIds` (#4615 — prompts invalidated by a
  // subsequent ASK_USER_QUESTION_STALL) because both are pure
  // storeMessages derivations that only the renderer consumes.
  const {
    chatMessages,
    chatToolGroupPayloads,
    chatTailMessageId,
    storeMsgMap,
    stalledPromptIds,
    permissionExpiredSummaries,
    permissionPromptGroups,
  } = useChatMessages({
    storeMessages,
    streamingMessageId,
    // #6799 — global compact chat filter: drop tool_use + thinking rows
    // session-wide when the header toggle is on (mobile parity).
    hideToolAndThinking: compactChatFilter,
    // #7365 (review round 2) — the same server-authoritative `isIdle` flag
    // (#4639) `isSessionBusy` reads elsewhere in this file; `?? true` matches
    // the existing fallback convention at this file's other `isIdle` read
    // (below, in the ActivityTree wiring) for an unknown/not-yet-reported
    // value. Gates the still-running (trailing) turn's summary until it
    // actually ends. (`stillQueuedMessageIds`, round 1's fix, is gone —
    // turns are now delimited by `turnBoundary` marks, which a queued
    // follow-up's `user_input` row never affects either way.)
    isSessionIdle: isIdle ?? true,
  })

  // #6788 — searchable-text extractor for the ChatView in-session find bar.
  // Delegates to the pure `extractRowSearchText` helper (unit-tested in
  // lib/transcriptSearch.test.ts): collapsed `tool_group` rows join their inner
  // tool summaries + results from the group payload, and a SINGLETON `tool_use`
  // row appends the store message's `toolResult` (#6811 review — a lone tool's
  // stdout lives on the store message, not in the row's `content`, and must be
  // just as findable as the same output inside a 2+ group; mobile searches
  // content || toolResult on every row). Memoized on the two lookup maps so
  // ChatView's memoized searchable-row list stays stable.
  const chatSearchText = useCallback(
    (msg: ChatViewMessage): string =>
      extractRowSearchText(msg, chatToolGroupPayloads, storeMsgMap),
    [chatToolGroupPayloads, storeMsgMap],
  )

  // System events for the System tab — uses the same toChatViewMessage
  // mapping the chat pipeline does so both surfaces present rows in the
  // same shape. A turn-outcome chip is NOT one: it belongs to the chat flow, so
  // it neither lists here nor counts toward the unread badge (#8461).
  const systemMessages = useMemo(
    () => storeMessages.filter(isSystemTabMessage).map(toChatViewMessage),
    [storeMessages],
  )

  // Track unread system events per session so switching sessions or message
  // trimming does not leave a stale global count.
  const lastSeenSystemCountRef = useRef<Map<string | null | undefined, number>>(new Map())
  const lastSeenForSession = lastSeenSystemCountRef.current.get(activeSessionId) ?? 0
  const rawUnreadSystemCount = viewMode === 'system'
    ? 0
    : systemMessages.length - lastSeenForSession
  const unreadSystemCount = rawUnreadSystemCount > 0 ? rawUnreadSystemCount : 0

  // Update last-seen count when entering System tab; clamp when messages are trimmed
  useEffect(() => {
    const map = lastSeenSystemCountRef.current
    const previous = map.get(activeSessionId) ?? 0

    // Clamp if messages were trimmed below previously-seen count
    if (previous > systemMessages.length) {
      map.set(activeSessionId, systemMessages.length)
    }

    if (viewMode === 'system') {
      map.set(activeSessionId, systemMessages.length)
    }
  }, [viewMode, systemMessages.length, activeSessionId])

  // #3619: `sessionActivityNow` is compared against `lastActivityAt` /
  // `createdAt` from `session_list`, which are server-issued wall-clock
  // timestamps. Wall-clock-against-wall-clock is the only coherent path
  // here; `performance.now()` would subtract a process-local monotonic
  // clock from a remote wall clock. The minute-tick granularity tolerates
  // any small wall-clock drift between the two machines.
  const [sessionActivityNow, setSessionActivityNow] = useState(() => Date.now())

  useEffect(() => {
    const intervalId = window.setInterval(() => setSessionActivityNow(Date.now()), 60_000)
    return () => window.clearInterval(intervalId)
  }, [])

  const getSessionVisualStatus = useCallback((session: SessionInfo): SessionStatus => {
    const state = sessionStates[session.sessionId]
    return deriveSessionVisualStatus({
      isBusy: session.isBusy,
      isIdle: state?.isIdle,
      streamingMessageId: state?.streamingMessageId,
      activeAgentCount: state?.activeAgents.length ?? 0,
      lastActivityAt: session.lastActivityAt ?? session.createdAt,
      now: sessionActivityNow,
    })
  }, [sessionStates, sessionActivityNow])

  // #5560 — the three user-defined ordering overlays (SessionBar tab order
  // #4831; sidebar repo + per-repo session orders #4832) plus their
  // server-switch refresh effects (#4831 / #4940) live in `useSidebarOrdering`.
  const {
    tabOrder,
    sidebarRepoOrder,
    sidebarSessionOrder,
    sidebarRepoNames,
    handleReorderTabs,
    handleReorderRepos,
    handleReorderSidebarSessions,
    handleRenameRepo,
  } = useSidebarOrdering()

  // Map sessions to SessionTabData[] with unified status indicators.
  //
  // #4831: apply the persisted `tabOrder` overlay. Sessions present in
  // `tabOrder` render in that order; sessions added by the server since
  // the last reorder (new tabs, restored conversations) fall through to
  // the server's natural order at the end. Stale ids in `tabOrder` (server
  // removed the session) are harmlessly ignored because we filter against
  // the live `sessions` list.
  // #5667 — which sessions have an unanswered, still-live permission prompt,
  // across ALL sessions (not just the active one). Now that the server routes a
  // prompt to its owning session, a background session's prompt no longer lands
  // in the focused tab — without a per-tab indicator it would be invisible until
  // the operator switched to that session. Shallow-equal Record so this only
  // re-renders a tab when its pending state actually flips, not on every stream
  // delta. The `expiresAt > now` check (inside the helper) clears the indicator
  // on expiry/timeout, which set `options: undefined` but not `answered`.
  // #9485: the hook also re-renders when a prompt's `expiresAt` passes, so the
  // count drops with no store update (the disconnected case).
  const pendingPermissionCounts = usePendingPermissionCounts()

  const sessionTabs: SessionTabData[] = useMemo(
    () => {
      const byId = new Map(sessions.map(s => [s.sessionId, s]))
      const ordered: SessionInfo[] = []
      const seen = new Set<string>()
      for (const id of tabOrder) {
        const s = byId.get(id)
        if (s && !seen.has(id)) {
          ordered.push(s)
          seen.add(id)
        }
      }
      for (const s of sessions) {
        if (!seen.has(s.sessionId)) ordered.push(s)
      }
      return ordered.map(s => ({
        sessionId: s.sessionId,
        name: s.name,
        isBusy: s.isBusy,
        isActive: s.sessionId === activeSessionId,
        // #8875: a tab whose provider start has not settled is not openable.
        starting: s.starting === true ? true : undefined,
        cwd: s.cwd,
        // #7328: the original repo dir for a worktree-isolated session, so
        // the tab-cwd badge can show the repo name instead of the opaque
        // `~/.chroxy/worktrees/<hex>` basename.
        repoCwd: s.repoCwd,
        model: s.model ?? undefined,
        provider: s.provider,
        status: getSessionVisualStatus(s),
        // #3567: surface latched stdin-disabled flag from session_list.
        stdinForwardingDisabled: s.stdinForwardingDisabled,
        // #5667: flag tabs with an unanswered permission prompt so a
        // background session's request is visible without switching to it.
        // #5693: also carry the count so the tab can show `!2`.
        pendingPermission: (pendingPermissionCounts[s.sessionId] ?? 0) > 0,
        pendingPermissionCount: pendingPermissionCounts[s.sessionId] ?? 0,
        // #8706: agent-declared status ring on the tab dot.
        declaredStatus: pickDeclaredStatus(s.declaredStatus, sessionStates[s.sessionId]?.declaredStatus),
        lastActivityAt: s.lastActivityAt,
        clientActivityAt: sessionStates[s.sessionId]?.lastClientActivityAt,
        // #9808: background work stopped with the last turn; no turn since.
        backgroundStopped: s.backgroundStopped === true ? true : undefined,
      }))
    },
    [sessions, activeSessionId, getSessionVisualStatus, sessionStates, tabOrder, pendingPermissionCounts],
  )

  // #5693 (PR-3) — aggregate "N pending" badge + jump-to-next-waiting-session.
  // Containment keeps each prompt in its own tab; this gives one place to see
  // the total and one click to reach the next waiting session (cyclically, in
  // visual tab order).
  const pendingPermissionTotal = totalPendingPermissions(pendingPermissionCounts)
  // #6184/#6225: mirror the cross-session "needs me" count on the desktop dock
  // badge (no-op in a plain browser tab). Reuses the pending total derived above
  // for the header indicator so we don't scan every session's messages twice;
  // the badge adds crashed-session count on top (failed slice, inside the hook).
  useTrayBadgeSync(pendingPermissionTotal)

  // Chat redesign #6391 (slice 3): the dashboard's canonical per-session chat
  // activity (idle/thinking/busy/waiting/error), replacing the ad-hoc binary
  // isBusy. Feeds the store's raw signals into store-core's deriveChatActivity
  // — the SAME machine the mobile app uses (#6396) — so the composer's live
  // hairline + state-lozenge (slices 4-5) read one source instead of N
  // independent isBusy/isStreaming derivations. Exposed to the composer as a
  // data attribute; startedAt continuity is wired when slice 6 (footer-stat
  // thinking) consumes it.
  const chatActivity = deriveChatActivity({
    isIdle: isIdle ?? true,
    streamingMessageId: streamingMessageId ?? null,
    isPlanPending: isPlanPending ?? false,
    pendingPermission: (pendingPermissionCounts[activeSessionId ?? ''] ?? 0) > 0,
  })

  const handleJumpToPending = useCallback(() => {
    // #8875: skip starting tabs — the door would refuse them, leaving the button inert.
    const orderedIds = sessionTabs.filter(t => !t.starting).map(t => t.sessionId)
    const next = selectNextPendingSession(orderedIds, pendingPermissionCounts, activeSessionId)
    if (!next) return
    const state = useConnectionStore.getState()
    const prompt = firstLivePermissionPrompt(state.sessionStates[next]?.messages ?? [], Date.now())
    const decision = pendingSessionDecision(state.activity?.bySession[next])
    if ((!prompt && !decision) || !handleSwitchSession(next)) return
    setPendingJump({ sessionId: next, ...(prompt ? { permission: { id: prompt.id } } : {}) })
    setViewMode('chat')
  }, [sessionTabs, pendingPermissionCounts, activeSessionId, handleSwitchSession, setViewMode])
  const activePendingJump = pendingJump?.sessionId === activeSessionId ? pendingJump : null
  const revealedDecision = useConnectionStore(s =>
    activePendingJump && !activePendingJump.permission ? pendingSessionDecision(s.activity?.bySession[activePendingJump.sessionId]) : undefined,
  )

  // Derive sidebar repo tree from sessions
  // #4120/#7801: shared shallow-equal live-usage selector (store/live-usage.ts),
  // so sidebarRepos below recomputes only when a usage value changes, not on
  // every stream chunk.
  const sidebarCumulativeUsage = useLiveCumulativeUsage()

  const sidebarRepos: RepoNode[] = useMemo(() => {
    const repoMap = new Map<string, RepoNode>()

    // Group active sessions by repo (skip sessions without a cwd).
    // #8123: the group KEY is `repoCwd` when the session is worktree-isolated,
    // falling back to `cwd` otherwise — not raw `cwd` unconditionally. Before
    // this, every worktree session's opaque `~/.chroxy/worktrees/<hex>` cwd
    // formed its OWN group, so a repo's normal and worktree sessions never
    // appeared together and the grouping's whole purpose was lost. `repo.path`
    // (this key) also feeds "new session in this repo" (Sidebar's `+` button)
    // and drag/collapse state, so a worktree-grouped repo's new-session action
    // now targets the real repo dir instead of a worktree path — the more
    // useful behaviour, not just a side effect.
    //
    // Review follow-up on PR #8180 (Critical #1): this key is computed via
    // the shared `sessionGroupKey` helper (`utils/repoLabel.ts`), not an
    // inline `s.repoCwd || s.cwd` — `sidebarContextMenuItems.ts`'s repo-group
    // "Summarize" filter needs the IDENTICAL rule, and a hand-copied
    // expression in each place is exactly how that filter drifted out of
    // sync with this memo the first time.
    for (const s of sessions) {
      if (!s.cwd) continue
      const groupKey = sessionGroupKey(s)
      let repo = repoMap.get(groupKey)
      if (!repo) {
        // #7330: the derived label stays the default; a user-chosen label
        // (keyed by the same group path as the orderings) overrides it.
        const defaultName = repoDisplayName(s.cwd, s.repoCwd)
        const name = sidebarRepoNames[groupKey] || defaultName
        repo = { path: groupKey, name, defaultName, source: 'auto', exists: true, activeSessions: [], resumableSessions: [] }
        repoMap.set(groupKey, repo)
      }
      // #4073 / #4120: the live per-session usage (session_usage events) is read from the
      // shallow-equal selector above, falling back to the session_list snapshot, so this
      // memo only recomputes when a cumulativeUsage value actually changes.
      repo.activeSessions.push(toActiveSessionNode(
        s,
        getSessionVisualStatus(s),
        resolveSessionUsage(sidebarCumulativeUsage, s),
        sessionStates[s.sessionId]?.lastClientActivityAt,
        sessionStates[s.sessionId]?.declaredStatus,
      ))
    }

    // If no repos from sessions, create a default
    if (repoMap.size === 0) {
      return []
    }

    // #9546: outside conversations a user can take over, under the group of
    // their project (same key rule as the sessions above). A project with no
    // open session gets a group of its own, bounded in buildResumableGroups.
    for (const g of buildResumableGroups(conversationHistory, sessions)) {
      let repo = repoMap.get(g.key)
      if (!repo) {
        const defaultName = repoDisplayName(g.cwd, null)
        repo = { path: g.key, name: sidebarRepoNames[g.key] || defaultName, defaultName, source: 'auto', exists: true, activeSessions: [], resumableSessions: [] }
        repoMap.set(g.key, repo)
      }
      repo.resumableSessions = g.conversations
    }

    // #4832 — apply user-defined ordering. Repo groups are reordered
    // by saved cwd order (unknown ids dropped, new repos appended at
    // tail). Sessions within each repo are reordered by the per-repo
    // saved order. `applyOrderById` keeps unsaved sessions / repos at
    // the end so newly-created entries don't shuffle the existing list.
    //
    // #8123 migration note: `sidebarRepoOrder` / `sidebarSessionOrder[path]`
    // entries saved before this change are keyed by the OLD group key (a
    // worktree session's raw hex cwd). Since that key can no longer appear
    // as a `repo.path` (the group key is now `repoCwd || cwd`), those old
    // entries just never match anything — `applyOrderById` already silently
    // drops unmatched saved ids and appends the real (now-merged) group at
    // its natural position. No explicit migration step is needed; the old
    // per-worktree order entry is simply dead weight that ages out the next
    // time the user drags that repo group (which re-persists under the new
    // key).
    const ordered = applyOrderById([...repoMap.values()], sidebarRepoOrder, r => r.path)
    return ordered.map(repo => {
      const savedSessionOrder = sidebarSessionOrder[repo.path]
      if (!savedSessionOrder || savedSessionOrder.length === 0) return repo
      return {
        ...repo,
        activeSessions: applyOrderById(repo.activeSessions, savedSessionOrder, s => s.sessionId),
      }
    })
  }, [sessions, conversationHistory, getSessionVisualStatus, sessionStates, sidebarCumulativeUsage, sidebarRepoOrder, sidebarSessionOrder, sidebarRepoNames])

  // Known CWDs for CreateSessionModal suggestions
  const knownCwds = useMemo(
    () => [...sidebarRepos.map(r => r.path), ...(defaultCwd ? [defaultCwd] : []), ...(sessionCwd ? [sessionCwd] : [])],
    [sidebarRepos, defaultCwd, sessionCwd],
  )

  // Derive plan content from the last assistant message (plan text is streamed
  // before plan_ready fires — the WS protocol doesn't include plan content separately)
  const planHtml = useMemo(() => {
    if (!isPlanPending) return ''
    for (let i = storeMessages.length - 1; i >= 0; i--) {
      const m = storeMessages[i]!
      if (m.type === 'response' || m.type === 'thinking') {
        const escaped = m.content
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\n/g, '<br/>')
        return `<p>${escaped}</p>`
      }
    }
    return '<p>Claude has prepared a plan for your review.</p>'
  }, [isPlanPending, storeMessages])

  // Toast items from server errors + info notifications
  // #3587: pass through optional `action` so INVALID_AUTHOR errors with
  // a corrected `actualAuthor` render an inline "Try as <author>" button
  // that re-issues skill_trust_grant. Info notifications never carry
  // actions today, so the spread covers only the error path.
  // #3603: when the WS socket isn't open (reconnecting, restarting,
  // or fully disconnected), action callbacks like `grantCommunitySkillTrust`
  // silently no-op — the operator clicks the button, sees the toast
  // dismiss, and gets no feedback that nothing happened. Flag the
  // action as disabled and swap the label to "Reconnecting…" so the
  // state is visible. The Toast also pauses its 5s auto-dismiss timer
  // while `actionDisabled` is true (and restarts a fresh 5s window on
  // reconnect), so the toast survives the entire disconnect and stays
  // clickable once the socket recovers.
  const isSocketConnected = connectionPhase === 'connected'
  // #4075: surface the active session's cost-threshold warning as a Toast
  // when set and not yet dismissed. The server fires the event ONCE per
  // session; renderer-side dismissal is per-session via `dismissedAt`.
  const activeCostWarning = activeSessionId
    ? sessionStates[activeSessionId]?.costThresholdWarning ?? null
    : null
  const toastItems: ToastItem[] = useMemo(
    () => [
      ...serverErrors
        .filter(e => !e.sessionId || e.sessionId === activeSessionId)
        .map(e => ({
          id: e.id,
          message: e.message,
          // #4148: thread severity through. Default to 'error' for any
          // ServerError that doesn't set the field — preserves the
          // existing red-toast behavior for STREAM_ERROR / ABORT and
          // every pre-#4148 call site of addServerError.
          level: (e.severity === 'warning' ? 'warning' : 'error') as 'warning' | 'error',
          ...(e.action
            ? {
                action: e.action,
                actionDisabled: !isSocketConnected,
                actionDisabledLabel: 'Reconnecting…',
              }
            : {}),
          // #5039: optional partial-cost sub-line surfaced under the
          // main toast message when PR #5037 folded any parent + Task
          // subagent rounds onto the error envelope before the error
          // fired. Undefined for every error path that didn't carry
          // partials, so the existing message-only toast is unchanged.
          ...(e.partialCostLine ? { subMessage: e.partialCostLine } : {}),
        })),
      ...infoNotifications
        .map(e => ({ id: e.id, message: e.message, level: 'info' as const })),
      ...(activeCostWarning && activeCostWarning.dismissedAt == null
        ? [{
            id: `cost-threshold-${activeSessionId}`,
            message: `Session has used $${activeCostWarning.costUsd.toFixed(2)}. (Threshold: $${activeCostWarning.thresholdUsd.toFixed(2)}).`,
            level: 'info' as const,
          }]
        : []),
    ],
    [serverErrors, infoNotifications, activeSessionId, isSocketConnected, activeCostWarning],
  )

  // Per-session input draft persistence.
  //
  // Reconciliation invariant (#3977): every key in `inputDraftsRef`,
  // `pastedTextBlocksRef`, and `pastedTextNextIdRef` MUST correspond to a
  // sessionId present in `sessions[]`. Any per-session ref added below must
  // be added to `evictSessionComposerState()` so the `sessions[]`
  // reconciliation effect can clean it up on server-driven removal.
  const inputDraftsRef = useRef<Map<string, string>>(new Map())
  // #7423 — the EXACT text the CI prefill last staged per session. Its only job
  // is to let a second prefill click refresh a line the user has not touched;
  // any edit makes the draft theirs and the action refuses again. Per-session,
  // so it obeys the #3977 reconciliation invariant below.
  const ciPrefillStagedRef = useRef<Map<string, string>>(new Map())
  const [inputDraftValue, setInputDraftValue] = useState('')
  const handleDraftChange = useCallback((text: string) => {
    setInputDraftValue(text)
    if (activeSessionId) {
      inputDraftsRef.current.set(activeSessionId, text)
      syncRestoredComposer(activeSessionId)
    }
  }, [activeSessionId])

  // Refs #6907: ids this client sent with no files. Edit (cancel-and-reopen) restores
  // text only, so any queued message outside this set — files, a peer's, replayed —
  // is offered Cancel but not Edit.
  const textOnlySendIdsRef = useRef<Set<string>>(new Set())

  // #6628 — edit a still-queued follow-up before it flushes. Cancel-and-reopen:
  // cancel the queued entry FIRST (its own optimistic-drop clears the bubble +
  // badge), then reopen the message text in the composer so the user can amend
  // and re-send. The decision logic (draft-clobber guard + fail-closed bail)
  // lives in `runQueuedEdit`; here we wire the dashboard's effects:
  //   - guard: queue-while-processing is a multi-message flow, so if the
  //     composer already holds a non-empty draft (a second follow-up mid-type)
  //     we surface a notice and leave the queued entry intact rather than
  //     silently discarding the draft.
  //   - `sendCancelQueued` returns `false` on a closed socket without dropping
  //     the entry — the helper bails then so we neither clobber the current
  //     draft nor strand a queued message the cancel never reached. The race
  //     where the entry has already flushed is handled the same way plain cancel
  //     handles it: the server's `cancelQueuedMessage` is a no-op and the badge
  //     (with these controls) is already gone once `message_dequeued` lands.
  const onEditQueued = useCallback(
    (id: string, text: string) => {
      runQueuedEdit(id, text, {
        getDraft: () =>
          (activeSessionId ? inputDraftsRef.current.get(activeSessionId) : '') ?? '',
        // Refs #6907: a composer holding only files or pasted blocks is occupied too.
        composerHasAttachments: () =>
          fileAttachmentsRef.current.length > 0
          || imageAttachmentsRef.current.length > 0
          || (activeSessionId ? (pastedTextBlocksRef.current.get(activeSessionId)?.length ?? 0) > 0 : false),
        canEditQueued: (mid) => textOnlySendIdsRef.current.has(mid),
        // sendCancelQueued returns `false` on a closed socket (fail-closed, the
        // entry is NOT dropped) or `'sent'` otherwise — normalize to the
        // helper's boolean contract where `false` means fail-closed.
        cancelQueued: (mid) => sendCancelQueued(mid) !== false,
        reopenComposer: (next) => {
          setInputDraftValue(next)
          if (activeSessionId) {
            inputDraftsRef.current.set(activeSessionId, next)
            syncRestoredComposer(activeSessionId)
          }
        },
        notify: addInfoNotification,
      })
    },
    [sendCancelQueued, activeSessionId, addInfoNotification],
  )

  // #10088 — a send the daemon queued and then turned away stays in the transcript marked
  // "Not sent"; Edit puts its text back in the composer. Text only (attachments are not
  // restored), and never over a draft: a non-empty composer is left alone.
  const onRestoreNotSent = useCallback(
    (_id: string, text: string) => {
      const draft = (activeSessionId ? inputDraftsRef.current.get(activeSessionId) : '') ?? ''
      if (!activeSessionId || draft.length > 0 || fileAttachmentsRef.current.length > 0 || imageAttachmentsRef.current.length > 0) {
        addInfoNotification('Send or clear the message you are writing first, then edit the unsent one.')
        return
      }
      setInputDraftValue(text)
      inputDraftsRef.current.set(activeSessionId, text)
      syncRestoredComposer(activeSessionId)
    },
    [activeSessionId, addInfoNotification],
  )

  // #7423 — stage the session's verified CI status as a composer line. The
  // decision logic (format + draft-clobber guard) lives in `runCiPrefill`; this
  // supplies the same effects `onEditQueued` does, and deliberately shares its
  // refusal shape. It NEVER sends: the user presses Enter, which is the whole
  // point — #7426 already tells the agent unprompted when it witnessed the run
  // settle, and this is the path for every case it structurally cannot cover
  // (a run it never saw pending, a non-claude-tui session, a busy session whose
  // wake was dropped, or simply asking a second time).
  //
  // #7430: the click also pulls a fresh thread count. The line is staged from
  // whatever count is already in the store — which on the first click of a
  // freshly-opened tab is none, and the line then makes no thread claim at all
  // rather than an unverified one. That is the honest shape: staging is
  // synchronous, the count is a round trip, and a line that waited for it would
  // either block the composer or silently rewrite what the user is about to
  // send. The chip's Refresh pulls both together, so the count is normally
  // already there.
  const handlePrefillSessionPrStatus = useCallback(() => {
    requestSessionPrThreads()
    runCiPrefill(sessionPrStatus, sessionPrThreads, {
      getDraft: () =>
        (activeSessionId ? inputDraftsRef.current.get(activeSessionId) : '') ?? '',
      getLastStaged: () =>
        (activeSessionId ? ciPrefillStagedRef.current.get(activeSessionId) : null) ?? null,
      setDraft: (next) => {
        setInputDraftValue(next)
        if (activeSessionId) {
          inputDraftsRef.current.set(activeSessionId, next)
          syncRestoredComposer(activeSessionId)
          ciPrefillStagedRef.current.set(activeSessionId, next)
        }
      },
      notify: addInfoNotification,
    })
  }, [sessionPrStatus, sessionPrThreads, requestSessionPrThreads, activeSessionId, addInfoNotification])

  // #6777 — the sidebar's custom-agent list puts `@name ` into the active
  // session's draft. Same outside-write route as the CI prefill above (it never
  // sends); the hook inserts at the caret and focuses the composer.
  const handleMentionAgent = useMentionAgent({
    draftValue: inputDraftValue,
    getDraft: () => (activeSessionId ? inputDraftsRef.current.get(activeSessionId) : '') ?? '',
    setDraft: (next) => {
      if (!activeSessionId) return
      setInputDraftValue(next)
      inputDraftsRef.current.set(activeSessionId, next)
      syncRestoredComposer(activeSessionId)
    },
  })

  // Per-session collapsed-paste storage (#3797). Each composer paste that
  // crosses the size threshold is stashed by id; the textarea sees only
  // the marker. Mirrors the draft-text per-session storage so switching
  // sessions preserves both the marker text and its associated content —
  // expanding back to the original payload on send.
  type PastedTextBlock = { id: number; content: string; label?: string; source?: 'mcp-resource'; secretWarning?: boolean }
  const pastedTextBlocksRef = useRef<Map<string, PastedTextBlock[]>>(new Map())
  const pastedTextNextIdRef = useRef<Map<string, number>>(new Map())
  const [pastedTextBlocks, setPastedTextBlocks] = useState<PastedTextBlock[]>([])
  const [inspectedPastedTextId, setInspectedPastedTextId] = useState<number | null>(null)
  // #6975: the `@`-picker's MCP resource attach (set below, once its composer helpers exist).
  const mcpAttachRef = useRef<McpResourceAttach | null>(null)
  type ComposerSubmission = {
    clientMessageId: string
    sessionId: string
    text: string
    files: FileAttachment[]
    images: MediaAttachment[]
    pastedBlocks: PastedTextBlock[]
  }
  const pendingComposerSubmissionsRef = useRef<Map<string, ComposerSubmission>>(new Map())
  const [composerRecovery, setComposerRecovery] = useState<ComposerSubmission | null>(null)
  const recoveredComposersRef = useRef(new ComposerRecoveryQueue<ComposerSubmission>())

  const restoreComposerSubmission = useCallback((submission: ComposerSubmission): boolean => {
    if (activeSessionId !== submission.sessionId) return false
    const currentDraft = inputDraftsRef.current.get(submission.sessionId) ?? ''
    if (currentDraft.length > 0 || fileAttachmentsRef.current.length > 0 || imageAttachmentsRef.current.length > 0) return false
    inputDraftsRef.current.set(submission.sessionId, submission.text)
    pastedTextBlocksRef.current.set(submission.sessionId, submission.pastedBlocks)
    pastedTextNextIdRef.current.set(submission.sessionId, Math.max(0, ...submission.pastedBlocks.map(block => block.id)))
    fileAttachmentsRef.current = submission.files
    imageAttachmentsRef.current = submission.images
    recoveredComposersRef.current.retain(submission, true)
    setInputDraftValue(submission.text)
    setPastedTextBlocks(submission.pastedBlocks)
    setFileAttachments(submission.files)
    setImageAttachments(submission.images)
    setComposerRecovery(recoveredComposersRef.current.offer)
    return true
  }, [activeSessionId])

  const syncRestoredComposer = (sessionId: string) => {
    const text = inputDraftsRef.current.get(sessionId) ?? ''
    recoveredComposersRef.current.updateRestored(sessionId, snapshot =>
      text.length > 0 || fileAttachmentsRef.current.length > 0 || imageAttachmentsRef.current.length > 0
        ? { ...snapshot, text, pastedBlocks: pastedTextBlocksRef.current.get(sessionId) ?? [],
            files: [...fileAttachmentsRef.current], images: [...imageAttachmentsRef.current] }
        : null)
  }
  composerMediaChangedRef.current = () => {
    const sid = useConnectionStore.getState().activeSessionId
    if (sid) syncRestoredComposer(sid)
  }

  const composerRecoveryOriginalExists = composerRecovery
    ? sessions.some(session => session.sessionId === composerRecovery.sessionId)
    : false
  // #8222: the one place that decides whether Restore draft is available; the
  // button's `disabled` and its visible reason both come from it.
  const restoreDraftReason = composerRecovery
    ? deriveRestoreDraftReason({
        hasActiveSession: !!activeSessionId,
        originalExists: composerRecoveryOriginalExists,
        originalIsActive: activeSessionId === composerRecovery.sessionId,
        composerHasContent: inputDraftValue.length > 0 || fileAttachments.length > 0 || imageAttachments.length > 0,
      })
    : null
  const restoreComposerRecovery = useCallback((): boolean => {
    if (!composerRecovery || !activeSessionId) return false
    if (composerRecoveryOriginalExists && activeSessionId !== composerRecovery.sessionId) return false
    return restoreComposerSubmission(composerRecoveryOriginalExists
      ? composerRecovery
      : { ...composerRecovery, sessionId: activeSessionId })
  }, [activeSessionId, composerRecovery, composerRecoveryOriginalExists, restoreComposerSubmission])

  useEffect(() => {
    return useConnectionStore.subscribe((state) => {
      for (const [clientMessageId, submission] of pendingComposerSubmissionsRef.current) {
        const delivery = state.sessionStates[submission.sessionId]?.inputDeliveries[clientMessageId]
        if (!delivery || delivery.status === 'uncertain') continue
        pendingComposerSubmissionsRef.current.delete(clientMessageId)
        const result = recoverRejectedComposer(delivery, submission, {
          originalSessionActive: state.activeSessionId === submission.sessionId,
          composerUnchanged: (inputDraftsRef.current.get(submission.sessionId) ?? '').length === 0
            && fileAttachmentsRef.current.length === 0 && imageAttachmentsRef.current.length === 0,
          restore: restoreComposerSubmission,
        })
        if (result === 'offer') {
          recoveredComposersRef.current.retain(submission)
          setComposerRecovery(recoveredComposersRef.current.offer)
        }
      }
    })
  }, [restoreComposerSubmission])

  // #8268 — composer drafts live in these refs and attachments in state, none of it
  // persisted, so the stale-bundle auto-reload must know about them. Read through a
  // ref so the probe registers once and always sees the latest values.
  const unsavedComposerRef = useRef<() => boolean>(() => false)
  unsavedComposerRef.current = () => pendingComposerSubmissionsRef.current.size > 0
    || recoveredComposersRef.current.hasWork
    || composerHasUnsavedWork({
    drafts: inputDraftsRef.current.values(),
    pastedBlocks: pastedTextBlocksRef.current.values(),
    fileAttachments: fileAttachmentsRef.current,
    imageAttachments: imageAttachmentsRef.current,
  })
  useEffect(() => registerUnsavedWorkProbe(() => unsavedComposerRef.current()), [])

  // #3800 / #3977: single eviction point for the three per-session composer
  // refs above. Called from `handleCloseSession` / `handleRestartSession` /
  // `handleSend` (synchronous user actions) AND from the sessions-list
  // reconciliation effect below (server-driven removals such as another
  // client closing the session, supervisor culling, cold restart, or
  // multi-server switching). Defined as a non-memoised closure because the
  // refs themselves are stable and the helper has no other deps — adding
  // useCallback here would only buy a stable identity that no consumer
  // currently requires.
  const evictSessionComposerState = (sessionId: string, preserveRecovery = false) => {
    if (!preserveRecovery) recoveredComposersRef.current.releaseRestored(sessionId)
    inputDraftsRef.current.delete(sessionId)
    pastedTextBlocksRef.current.delete(sessionId)
    pastedTextNextIdRef.current.delete(sessionId)
    ciPrefillStagedRef.current.delete(sessionId)
    // #6975: a resource still being fetched for this composer has nowhere to go now.
    mcpAttachRef.current?.discardSession(sessionId)
  }

  // #3977: reconcile per-session composer refs against the live `sessions[]`
  // list. PR #3973 closed the two user-initiated removal paths
  // (`handleCloseSession`, `handleRestartSession`); this effect closes the
  // larger surface where the server (or another client) removes a session
  // from `session_list` without <App /> having any local hook to react —
  // see store/message-handler.ts `case 'session_list'`. Any ref entry whose
  // sessionId is no longer present in `sessions` was destroyed by that
  // path; evict it so the maps don't grow unbounded over a long-lived
  // dashboard process. The user-initiated handlers still call
  // `evictSessionComposerState` directly so the cleanup is synchronous with
  // the click — this effect is the belt-and-braces backstop, not the
  // primary path.
  //
  // Deps: only `sessions` — `evictSessionComposerState` reads stable refs
  // and is intentionally not memoised. Building the Set inside the effect
  // (not in a useMemo) keeps the diff cheap; the loop runs once per
  // sessions-array change, which is O(refs) and dominated by O(sessions)
  // on a single Set build.
  useEffect(() => {
    const liveIds = new Set(sessions.map(s => s.sessionId))
    // Some explicit composer actions (paste removal, queued edit, CI prefill)
    // write the draft ref directly. Capture the live value before eviction too.
    for (const [id, text] of inputDraftsRef.current) {
      recoveredComposersRef.current.updateRestored(id, snapshot =>
        text.length > 0 || snapshot.files.length > 0 || snapshot.images.length > 0
          ? { ...snapshot, text, pastedBlocks: pastedTextBlocksRef.current.get(id) ?? [] }
          : null)
    }
    recoveredComposersRef.current.prune(liveIds)
    setComposerRecovery(recoveredComposersRef.current.offer)
    for (const id of inputDraftsRef.current.keys()) {
      if (!liveIds.has(id)) evictSessionComposerState(id, true)
    }
    // pastedTextBlocksRef / pastedTextNextIdRef may hold ids without a
    // matching draft entry (paste-without-typing), so they need their own
    // pass. The helper is idempotent so re-evicting an id that was already
    // removed above is a no-op.
    for (const id of pastedTextBlocksRef.current.keys()) {
      if (!liveIds.has(id)) evictSessionComposerState(id, true)
    }
    for (const id of pastedTextNextIdRef.current.keys()) {
      if (!liveIds.has(id)) evictSessionComposerState(id, true)
    }
    // #7423: sending clears the draft entry while this ref still holds the text
    // that was sent, so it can outlive its draft and needs its own pass too.
    for (const id of ciPrefillStagedRef.current.keys()) {
      if (!liveIds.has(id)) evictSessionComposerState(id, true)
    }
  }, [sessions])

  // Restore draft + paste blocks when switching sessions
  useEffect(() => {
    if (activeSessionId) {
      setInputDraftValue(inputDraftsRef.current.get(activeSessionId) ?? '')
      setPastedTextBlocks(pastedTextBlocksRef.current.get(activeSessionId) ?? [])
      setInspectedPastedTextId(null)
    }
  }, [activeSessionId])

  // What one session's draft expands to when sent (collapsed pastes and chips
  // expanded, plus the separator a new chip would add), against the server's
  // per-message cap.
  const composerExpandedChars = (target: string): number => {
    const draft = inputDraftsRef.current.get(target) ?? ''
    const blocks = pastedTextBlocksRef.current.get(target) ?? []
    const needsSeparator = draft.length > 0 && !/\s$/.test(draft)
    return expandPasteMarkers(draft, new Map(blocks.map(b => [b.id, b.content]))).length + (needsSeparator ? 1 : 0)
  }

  // Add one labelled block to a session's composer and its marker to the draft
  // (#8312 terminal excerpts, #6975 MCP resources). It writes the session's own
  // refs, so it is right for a session that is not the one showing; the screen
  // state follows only when the target is the active session (the switch effect
  // above loads the refs for any other).
  const stashComposerBlock = (target: string, block: Omit<PastedTextBlock, 'id'>, targetIsActive: boolean) => {
    const draft = inputDraftsRef.current.get(target) ?? ''
    const blocks = pastedTextBlocksRef.current.get(target) ?? []
    const needsSeparator = draft.length > 0 && !/\s$/.test(draft)
    const nextId = (pastedTextNextIdRef.current.get(target) ?? 0) + 1
    pastedTextNextIdRef.current.set(target, nextId)
    const updated = [...blocks, { ...block, id: nextId }]
    pastedTextBlocksRef.current.set(target, updated)
    const marker = formatPasteMarker(nextId, block.content)
    const nextDraft = needsSeparator ? `${draft} ${marker}` : `${draft}${marker}`
    inputDraftsRef.current.set(target, nextDraft)
    syncRestoredComposer(target)
    if (targetIsActive) {
      setPastedTextBlocks(updated)
      setInputDraftValue(nextDraft)
    }
  }

  const mcpAttach = useMcpResourceAttach({
    shownSessionId: activeSessionId,
    getActiveSessionId: () => useConnectionStore.getState().activeSessionId,
    sessionExists: id => useConnectionStore.getState().sessions.some(s => s.sessionId === id),
    composerUsedChars: composerExpandedChars,
    stashBlock: stashComposerBlock,
    request: (args, onSettled) => useConnectionStore.getState().requestMcpResourceRead(args, onSettled),
    cancelRequest: id => useConnectionStore.getState().cancelMcpResourceRead(id),
    notifyError: message => useConnectionStore.getState().addServerError(message),
  })
  mcpAttachRef.current = mcpAttach

  const handleLargePaste = useCallback((text: string): string => {
    const sid = activeSessionId
    if (!sid) return text
    const nextId = (pastedTextNextIdRef.current.get(sid) ?? 0) + 1
    pastedTextNextIdRef.current.set(sid, nextId)
    const block: PastedTextBlock = { id: nextId, content: text }
    const updated = [...(pastedTextBlocksRef.current.get(sid) ?? []), block]
    pastedTextBlocksRef.current.set(sid, updated)
    setPastedTextBlocks(updated)
    syncRestoredComposer(sid)
    return formatPasteMarker(nextId, text)
  }, [activeSessionId])

  const handleRemovePastedText = useCallback((id: number) => {
    const sid = activeSessionId
    if (!sid) return
    const updated = (pastedTextBlocksRef.current.get(sid) ?? []).filter(b => b.id !== id)
    pastedTextBlocksRef.current.set(sid, updated)
    setPastedTextBlocks(updated)
    // Strip the marker for this id from the draft. Build a per-id regex so
    // we only target the matching marker (not other ids' markers).
    const markerRe = new RegExp(`\\[Pasted text #${id} \\+\\d+ (?:lines|chars)\\]`, 'g')
    const currentDraft = inputDraftsRef.current.get(sid) ?? ''
    const cleaned = currentDraft.replace(markerRe, '')
    inputDraftsRef.current.set(sid, cleaned)
    syncRestoredComposer(sid)
    setInputDraftValue(cleaned)
    if (inspectedPastedTextId === id) setInspectedPastedTextId(null)
  }, [activeSessionId, inspectedPastedTextId])

  const handleInspectPastedText = useCallback((id: number) => {
    setInspectedPastedTextId(id)
  }, [])

  // #8312 (epic #8306) — "Send to agent" on a terminal selection. The excerpt is
  // stashed as a labelled paste block in the TARGET session's composer, exactly
  // like a large paste, so it travels inside the operator's own message and
  // nothing is sent here: no `terminal_input`, no `user_input`, no PTY write. The
  // operator reviews the chip, types around it and presses Send. Refusals (too
  // large, session gone) add nothing and come back as a visible reason.
  const [composerFocusRequest, setComposerFocusRequest] = useState(0)
  useEffect(() => {
    if (composerFocusRequest > 0) focusComposer()
  }, [composerFocusRequest])
  const handleSendTerminalSelection = useCallback((args: {
    sourceSessionId: string
    targetSessionId: string
    selection: string
    terminalName: string
  }): SendSelectionResult => {
    const target = args.targetSessionId
    const targetInfo = sessions.find(s => s.sessionId === target)
    if (!targetInfo) return { ok: false, reason: 'That session is no longer open.' }
    const usedChars = composerExpandedChars(target)
    const built = buildTerminalExcerpt({
      selection: args.selection,
      terminalName: args.terminalName,
      capturedAt: new Date(),
      usedChars,
    })
    if (built === null) return { ok: false, reason: 'Nothing is selected.' }
    if (!built.ok) return built
    // A different session: go there first, and only add the chip if we really got
    // there (the switch refuses a session that is gone or still starting).
    if (target !== activeSessionId) {
      handleSwitchSession(target)
      if (useConnectionStore.getState().activeSessionId !== target) {
        return { ok: false, reason: 'That session cannot be opened right now.' }
      }
      setViewMode('chat')
    }
    stashComposerBlock(target, {
      content: built.content,
      label: built.label,
      ...(built.secretShaped ? { secretWarning: true } : {}),
    }, target === activeSessionId)
    // For another session the switch effect above loads the refs just written.
    setComposerFocusRequest(n => n + 1)
    return { ok: true }
  }, [sessions, activeSessionId, handleSwitchSession, setViewMode])

  // Handlers
  const handleSend = useCallback((text: string, files?: FileAttachment[]) => {
    if (!composerReadiness.canSend) return false
    // #6975: a resource still being fetched would be left out of this message.
    if (mcpAttachRef.current && mcpAttachRef.current.pending.length > 0) return false
    const imageAttachments = imageAttachmentsRef.current
    const allFiles = files || fileAttachmentsRef.current
    // #6861 — `#`-prefix quick-append. A leading `# ` (hash + space) routes the
    // note to the project CLAUDE.md instead of sending a chat turn. Skipped when
    // attachments are pending (they can't go to memory) and for PTY-backed
    // sessions (claude-tui / user-shell) where the composer writes to the
    // terminal and a leading `#` is a shell comment, not a memory command —
    // mirrors the mobile SessionScreen `!hasTerminal` guard. The confirmation
    // lands via the `append_memory_result` ack.
    // A draft that holds an attached block (paste, terminal excerpt, MCP resource)
    // is a message, not a note: saving it would store the literal marker and then
    // drop the block's text (#6975). It goes on to the expansion and the cap check.
    const draftSid = activeSessionId
    const draftBlocks = draftSid ? pastedTextBlocksRef.current.get(draftSid) ?? [] : []
    const holdsBlock = draftBlocks.length > 0
      && expandPasteMarkers(text, new Map(draftBlocks.map(b => [b.id, b.content]))) !== text
    if (!isPtyProvider && !holdsBlock && allFiles.length === 0 && imageAttachments.length === 0) {
      const memory = parseMemoryAppend(text)
      if (memory.isMemory) {
        const sent = appendMemory(memory.note)
        if (sent === false) {
          // #6308/#6309 — disconnected: appendMemory is NOT offline-queued, so
          // KEEP the draft (don't clear) and surface a notice rather than
          // silently losing the note.
          addInfoNotification('Not connected — memory note not saved. Try again once reconnected.')
          return false
        }
        const memSid = activeSessionId
        if (memSid) evictSessionComposerState(memSid)
        setInputDraftValue('')
        setPastedTextBlocks([])
        setInspectedPastedTextId(null)
        return true
      }
    }
    const wire = toWireAttachments(
      allFiles.length > 0 ? allFiles : undefined,
      imageAttachments.length > 0 ? imageAttachments : undefined,
    )
    // #3797: expand `[Pasted text #N +M lines]` markers to their original
    // content before the message hits the wire. Build the lookup from
    // the active session's stashed blocks; markers without a match (e.g.
    // user manually typed something marker-shaped) pass through unchanged.
    const sid = activeSessionId
    const blocks = sid ? pastedTextBlocksRef.current.get(sid) ?? [] : []
    const blockMap = new Map(blocks.map(b => [b.id, b.content]))
    const expanded = blockMap.size > 0 ? expandPasteMarkers(text, blockMap) : text
    // #6632: build transcript previews (composer images → data: URIs, files →
    // chips) so the sent bubble shows what was attached.
    const previews = toMessageAttachments(
      imageAttachments.length > 0 ? imageAttachments : undefined,
      allFiles.length > 0 ? allFiles : undefined,
    )
    const clientMessageId = nextMessageId('user')
    // Recorded before the send so the optimistic bubble renders with Edit decided.
    const textOnly = wire.length === 0 && previews.length === 0
    if (textOnly) rememberTextOnlySend(textOnlySendIdsRef.current, clientMessageId)
    const sendResult = sendInput(
      expanded,
      wire.length > 0 ? wire : undefined,
      { clientMessageId, ...(previews.length > 0 ? { previewAttachments: previews } : {}) },
    )
    if (sendResult === false) {
      textOnlySendIdsRef.current.delete(clientMessageId)
      return false
    }
    if (sid) {
      if (pendingComposerSubmissionsRef.current.size >= 128) {
        const oldest = pendingComposerSubmissionsRef.current.keys().next().value
        if (oldest) pendingComposerSubmissionsRef.current.delete(oldest)
      }
      pendingComposerSubmissionsRef.current.set(clientMessageId, {
        clientMessageId,
        sessionId: sid,
        text: inputDraftsRef.current.get(sid) ?? text,
        files: [...allFiles],
        images: [...imageAttachments],
        pastedBlocks: [...blocks],
      })
    }
    // #6295 — parity with the mobile app (SessionScreen handleSend): when the
    // socket is closed the send falls through to the offline queue and returns
    // 'queued'. Surface a transient info notice so the operator knows the
    // message will go out on reconnect, rather than seeing a plain "sent"-
    // looking bubble during the disconnected window.
    if (sendResult === 'queued') {
      addInfoNotification('Message queued — will send on reconnect.')
    }
    // #5780 — sending is an explicit "show me the latest" action: snap the
    // chat to the bottom even if the user had scrolled up before typing.
    setScrollToBottomSignal(n => n + 1)
    setFileAttachments([])
    setImageAttachments([])
    // Clear draft + pasted-text blocks for the session that sent the message.
    // Unlike the close / restart paths, the session itself is still alive —
    // we're just resetting the composer after a successful send. The next
    // paste or draft change for this sid will repopulate the maps.
    if (sid) {
      evictSessionComposerState(sid)
    }
    setInputDraftValue('')
    setPastedTextBlocks([])
    setInspectedPastedTextId(null)
    return true
  }, [sendInput, appendMemory, addInfoNotification, fileAttachments, imageAttachments, activeSessionId, isPtyProvider, composerReadiness.canSend])

  const handleInterrupt = useCallback(() => {
    sendInterrupt()
  }, [sendInterrupt])

  // #9708: a "Stop this turn?" dialog cannot outlive the connection it would send over. When the phase
  // leaves `connected` it closes by itself; the composer's Stop sentence says why Stop is unavailable.
  useEffect(() => {
    if (pendingInterruptConfirm != null && connectionPhase !== 'connected') dismissInterruptConfirm()
  }, [pendingInterruptConfirm, connectionPhase, dismissInterruptConfirm])

  const handleNewSession = useCallback(() => {
    // #5217 — plain new session via the shared opener (no investigation seed).
    openCreateSession()
  }, [openCreateSession])

  // #5986 (epic #5982) — create an embedded user-shell directly. Unlike a chat
  // session this skips the provider-picker modal: user-shell is HIDDEN from the
  // chat provider list and server-gated on the primary token + the userShell
  // capability, so there are no per-session options to pick. The session lands
  // terminal-only (see the isUserShell branch — forces the Output view, hides
  // Chat). cwd falls back to the host default when no repo is selected.
  const handleNewShell = useCallback(() => {
    createSession({ name: 'Shell', cwd: defaultCwd ?? undefined, provider: USER_SHELL_PROVIDER })
  }, [createSession, defaultCwd])

  // #6006 — operator panic button. Revoke is destructive (it invalidates the
  // current token with no grace, severs every live user-shell, and forces ALL
  // connections — including this dashboard — to re-authenticate with the new
  // token, obtained out-of-band). Confirm before firing.
  const handleRevokeToken = useCallback(() => {
    const ok = window.confirm(
      'Revoke the API token now?\n\n' +
      'This immediately invalidates the current token (no grace period), closes every embedded shell, ' +
      'and signs out all connected devices — including this dashboard. You will need to re-pair with the ' +
      'new token to reconnect.\n\nUse this only if the token may be compromised.',
    )
    if (ok) revokeToken()
  }, [revokeToken])

  // #5202 — open the create-session picker pre-filled for an Investigate
  // action: cwd = the repo path, and the reason note seeded into the new
  // session's composer once it's created. The user still picks
  // model/provider/options in the modal before creating.
  const handleInvestigate = useCallback((req: RepoInvestigateRequest) => {
    openCreateSession({ cwd: req.cwd, seed: req.reason })
  }, [openCreateSession])

  // #5507 — open the create-session picker pre-filled for an "Open session"
  // row action: cwd = the repo path. Same plumbing as Investigate minus the
  // composer seeding (no reason note) — the modal suggests + dedupes the
  // session name from the repo's basename, and the user picks
  // model/provider/permission/worktree before creating.
  const handleOpenSession = useCallback((req: RepoOpenSessionRequest) => {
    openCreateSession({ cwd: req.cwd })
  }, [openCreateSession])

  // #5553 — the per-repo settings drawer (gear on a Control Room repo row). One
  // drawer open at a time; the target repo path+name is stashed in state.
  const handleConfigureRepo = useCallback((req: { path: string; name: string }) => {
    setRepoPresetDrawer(req)
  }, [])

  // #4695 / #4942 — bridge the macOS menu bar items to App-state
  // handlers. See the `useTauriMenuEvents` call below `handleShowQr`
  // (further down in this file) for the actual wiring — we can't
  // invoke it inline here because the View > Show QR item reuses
  // `handleShowQr`, which depends on `fetchQrInto`, which is declared
  // further down. The hook is a no-op outside Tauri (web dashboard).

  const handleCreateSession = useCallback((data: CreateSessionData) => {
    setSessionCreateError(null)
    setDialogCreateId(null)
    // A sent request is not a confirmation. Keep the old composer's draft
    // intact until the server confirms this request id and its session id.
    // #6285 — only latch the "Creating…" spinner when the request actually went
    // on the wire. createSession is a silent no-op when the socket is closed; if
    // we latched unconditionally the spinner would wedge forever (no
    // session_switched / session_error reply ever arrives to clear it). On a
    // closed socket, surface a retryable error instead.
    const sent = createSession({ ...data, cwd: data.cwd || undefined })
    if (sent) {
      // #9740: remember THIS create's id; other callers (palette, Shell, restart)
      // create too, and the store keeps one entry per create.
      dialogCreateIdRef.current = typeof sent === 'string' ? sent : null
      setDialogCreateId(dialogCreateIdRef.current)
      setIsCreatingSession(true)
    } else {
      dialogCreateIdRef.current = null
      setSessionCreateError('Connection lost — try again')
    }
  }, [createSession, setDialogCreateId])

  const handlePlanApprove = useCallback(() => {
    sendInput('approve')
    // #5786 — approving a plan is an explicit "show me the latest" action: snap
    // to the bottom so the follow-up response scrolls into view.
    setScrollToBottomSignal(n => n + 1)
  }, [sendInput])

  // #6774 — combined "approve + auto-accept edits": switch the session into
  // acceptEdits AND approve the plan in one step so the implementation turn runs
  // with edits auto-accepted. `approvePlanWithAcceptEdits` dispatches the mode
  // switch BEFORE the approval — the server drops a mid-turn mode change, so it
  // has to land while the session is idle (awaiting approval). Reuses
  // handlePlanApprove unchanged as the approve step (send 'approve' + scroll).
  const handlePlanApproveAcceptEdits = useCallback(() => {
    approvePlanWithAcceptEdits({ setPermissionMode, approve: handlePlanApprove })
  }, [setPermissionMode, handlePlanApprove])

  const handlePlanFeedback = useCallback(() => {
    // Focus the input bar so the user can type feedback
    focusComposer()
  }, [])

  const handleFileSelect = useCallback((path: string) => {
    setFileAttachments(prev => {
      if (prev.some(f => f.path === path)) return prev
      const name = path.split('/').pop() || path
      return [...prev, { path, name }]
    })
  }, [])

  const handleRemoveAttachment = useCallback((path: string) => {
    setFileAttachments(prev => prev.filter(f => f.path !== path))
  }, [])

  const handleImagePaste = useCallback(async (files: File[]) => {
    const images = filterImageFiles(files)
    if (images.length === 0) return
    const { accepted } = await processImageFiles(images)
    appendImageAttachments(accepted)
  }, [appendImageAttachments])

  const handleImageDrop = useCallback(async (files: File[]) => {
    const images = filterImageFiles(files)
    if (images.length === 0) return
    const { accepted } = await processImageFiles(images)
    appendImageAttachments(accepted)
  }, [appendImageAttachments])

  // #6763 — the one intake for the attach button, paste and drop: images and
  // documents share the tray, the count limit (with `@`-mention file refs) and
  // the byte budget. Returns the refusal lines the composer shows.
  const handleAttachFiles = useCallback(async (files: File[]): Promise<{ rejected: string[] }> => {
    const tray = imageAttachmentsRef.current
    const overflow: string[] = []
    const { rejected } = await processComposerFiles(files, {
      existingCount: fileAttachmentsRef.current.length + tray.length,
      existingBytes: tray.reduce((sum, att) => sum + attachmentBytes(att), 0),
      // Stage each file the moment it is accepted. Another attach may have landed
      // while this one was reading, so count and bytes are re-checked at append time.
      onAccept: (att) => {
        const refusal = refusalForTray(att)
        if (refusal) {
          overflow.push(refusal)
          return
        }
        appendImageAttachments([att])
      },
    })
    return { rejected: [...rejected, ...overflow] }
  }, [appendImageAttachments, refusalForTray])

  const handleRemoveImage = useCallback((index: number) => {
    setImageAttachments(prev => prev.filter((_, i) => i !== index))
  }, [])

  // #5560 — the QR-modal surface (linking-mode QR, per-session "Share" QR,
  // typeable pairing code, Discord pairing-link delivery) lives in `useQrModal`.
  // `handleShowQr` is consumed by the Tauri menu wiring directly below, so the
  // hook is called here (not lower with the rest of the modal handlers).
  const {
    qrModalOpen,
    setQrModalOpen,
    qrSvg,
    qrLoading,
    qrError,
    qrPairingCode,
    qrShareMode,
    handleShowQr,
    handleShareSession,
    handlePostPairLinkToDiscord,
  } = useQrModal(activeSessionId, pairingRefreshedCount)

  // #5560 — the macOS menu-bar wiring (#4695 / #4942) lives in
  // `useTauriMenuWiring`. No-op outside Tauri.
  useTauriMenuWiring({
    onNewSession: handleNewSession,
    onShowQr: handleShowQr,
    openSettings,
    setSidebarOpen,
    setPermissionMode,
    // #6761 — the menu's "Cycle Permission Mode" item shares the shortcut's
    // roster, Auto gate, usability rule and status line.
    permissionModes: filteredPermissionModes,
    autoPermissionModeAllowed,
    permissionModeCycleEnabled: dropdownFlags.showPermissionMode && !!activeSessionId && connectionPhase === 'connected',
  })

  // #5786 — approving a permission/plan or answering an AskUserQuestion is, like
  // sending, an explicit "show me the latest" action: snap the chat to the
  // bottom so the follow-up response scrolls into view even if the user had
  // scrolled up to read history. These wrappers forward to the underlying store
  // actions unchanged (same args, same return) and bump the same nonce
  // handleSend does — but AFTER the action runs and only when it was accepted
  // (sendPermissionResponse / sendUserQuestionResponse return false when the
  // socket isn't OPEN; review #5786). Bumping after the call lets the action's
  // store updates land first, so ChatView's RAF scroll runs once the follow-up
  // has rendered. A non-false result (incl. 'queued') still bumps — the message
  // will send and produce a response.
  const respondToPermission = useCallback<typeof sendPermissionResponse>((...args) => {
    const result = sendPermissionResponse(...args)
    if (result !== false) setScrollToBottomSignal(n => n + 1)
    return result
  }, [sendPermissionResponse])

  // #6287 — a SINGLE document-level keyboard listener for the permission
  // shortcuts, scoped to the FIRST unanswered prompt in the active session.
  // Replaces the per-instance keydown effect that PermissionPrompt used to
  // register: with multiple live prompts, Cmd+Y / Cmd+Shift+Y / Escape fired on
  // EVERY mounted prompt at once, answering all pending requests from one
  // keystroke (a security hazard). Answering the primary advances to the next.
  useChatKeyboard({
    storeMessages,
    resolvedPermissions,
    sendPermissionResponse: respondToPermission,
    activeSessionProvider,
    availableProviders,
    connected: connectionPhase === 'connected',
  })

  const respondToUserQuestion = useCallback<typeof sendUserQuestionResponse>((...args) => {
    const result = sendUserQuestionResponse(...args)
    if (result !== false) setScrollToBottomSignal(n => n + 1)
    return result
  }, [sendUserQuestionResponse])

  // #7466 — the banner's staleness + connectivity gate. `sessionStates` is the
  // store's own record of every prompt, and `isLivePermissionPrompt` (inside the
  // helper) is the SAME signal the tab badge and jump-to-pending already use, so
  // this adds no second notion of "still pending". Read at render time:
  // `sessionStates` is replaced on every WS event, so a prompt the server retires
  // (#7335 stamps `expiresAt`) disarms its banner on the next event, and a prompt
  // that simply times out disarms on the next render past its deadline — the same
  // way the inline PermissionPrompt's own countdown retires its buttons. The
  // CLICK-time re-check lives in NotificationBanners itself (it calls this again
  // inside onClick): one place to gate, and reachable from a component test.
  //
  // `connectionPhase === 'connected'` is the third gate, matching
  // PermissionPrompt's `connected` — without it the banner showed ENABLED
  // Allow/Deny over a dead socket, and since the handlers below correctly refuse
  // to dismiss when the send fails, that click produced no observable change at
  // all.
  const permissionStatus = useCallback(
    (n: SessionNotification) =>
      permissionNotificationStatus(n, sessionStates, Date.now(), connectionPhase === 'connected'),
    [sessionStates, connectionPhase],
  )

  // #6222/#6224: respondToPermission (sendPermissionResponse) now marks the
  // prompt answered with the canonical decision token itself — only when the
  // answer actually went over the wire (after the disconnected-socket guard).
  // The previous explicit markPromptAnsweredByRequestId(requestId, 'Allowed')
  // here was both wrong-format (a display label, not the 'allow'/'deny' token
  // consumers expect) and unconditional (it ran even when the send was refused
  // while disconnected, falsely clearing the prompt). Dropped in favour of the
  // single choke point.
  // #7466 — dismiss ONLY when the answer actually went on the wire.
  // `sendPermissionResponse` returns false without throwing when the socket is
  // down or flipped OPEN -> CLOSING mid-send (#5699 / #6308), and
  // `dismissSessionNotification` REMOVES the row from the store outright. So a
  // click that achieved nothing used to delete the operator's only record of
  // the request, and the banner stack collapsing under the cursor is what
  // invites the second, mis-aimed click. 'queued' is not a failure — the
  // message will send — so only an explicit `false` holds the row.
  const handleBannerApprove = useCallback((requestId: string, notificationId: string) => {
    if (respondToPermission(requestId, 'allow') === false) return
    dismissSessionNotification(notificationId)
  }, [respondToPermission, dismissSessionNotification])

  const handleBannerDeny = useCallback((requestId: string, notificationId: string) => {
    if (respondToPermission(requestId, 'deny') === false) return
    dismissSessionNotification(notificationId)
  }, [respondToPermission, dismissSessionNotification])

  // Retry reconnects to the *active* server (remote registry entry or local),
  // not unconditionally to local — see retryConnection / #5284.
  const handleRetry = useCallback(() => {
    retryConnection()
  }, [retryConnection])

  const handleStartServer = useCallback(() => {
    startServer()
  }, [])

  // #5791 — the active provider's advertised capabilities, so the renderer can
  // gate the claude-tui single-multiSelect form on the server's
  // `multiSelectReinject` bit (the CHROXY_TUI_MULTISELECT_REINJECT flag) rather
  // than the provider name alone — the client must not offer a form the server
  // would refuse.
  const activeSessionCaps = useMemo(
    () => availableProviders.find(p => p.name === activeSessionProvider)?.capabilities ?? null,
    [availableProviders, activeSessionProvider],
  )

  // #5560 — the custom chat-message renderer (permission prompts, question
  // prompts, tool bubbles/groups, evaluator banner, stall / resume chips) is
  // built by `useMessageRenderer`. Same deps array, same per-branch JSX.
  const renderMessage = useMessageRenderer({
    storeMsgMap,
    chatToolGroupPayloads,
    permissionExpiredSummaries,
    // #6894 — synthetic `permission-group` row payloads (resolved-prompt runs).
    permissionPromptGroups,
    chatTailMessageId,
    // #5786 — wrapped so approve/answer also snaps the chat to the bottom.
    sendPermissionResponse: respondToPermission,
    sendUserQuestionResponse: respondToUserQuestion,
    markPromptAnswered,
    storeMessages,
    sendInput,
    streamStallTimeoutMs,
    allowMultiQuestionForm,
    activeSessionProvider,
    activeSessionCaps,
    setViewMode,
    stalledPromptIds,
    gatedQuestionIds,
    waitingQuestionIds,
    sessions,
  })

  // #4412: registry-driven cheat sheet. Recomputed on every render —
  // not memoised, by design. The shortcut registry hook re-renders
  // whenever a binding changes, so reading registry.list() inside
  // the body picks up the new combos automatically. Memoising on
  // [shortcutRegistry] would silently skip rebinds because the
  // registry reference is stable. The work is cheap (constant-size
  // arrays, simple map) so re-running it per render is fine.
  // #5560 — the registry-driven cheat-sheet rows are built by the pure
  // `buildShortcutEntries` helper. Still called on every render (not memoised)
  // by design — see the helper's docblock (#4412).
  const SHORTCUTS: ShortcutEntry[] = buildShortcutEntries(shortcutRegistry, isMacPlatform(), isMacPlatform())

  // #5424: resolve the active model's context window once for the header
  // meter, the footer meter, and the percent computation. `null` when the
  // window is genuinely unknown (e.g. ollama deliberately reports none) —
  // the 200k fallback only applies to claude-backed providers, where it's
  // a real default rather than a fabricated number.
  const activeContextWindow = useMemo(() => {
    const modelInfo = availableModels.find(m => m.id === activeModel || m.fullId === activeModel)
    return resolveContextWindow(modelInfo, activeSessionProvider)
  }, [availableModels, activeModel, activeSessionProvider])

  // #6769: the context meter reads the OCCUPANCY SNAPSHOT, never the billing
  // `contextUsage` aggregate (which sums cache_read across agent-loop rounds
  // and over-reads window fill ≈N× on an N-round turn — the #6816 review
  // finding). The snapshot persists across turns and steps DOWN after a
  // compaction; providers with no snapshot (claude-cli / claude-tui / codex /
  // gemini — plus any byok-loop subclass, e.g. ollama, whose endpoint
  // reports no usage) yield null → the chips render their honest dash state.
  // (Compaction *markers* are #6768, a separate issue.)
  const contextTokens = useMemo(
    () => contextOccupancyTokens(contextOccupancy),
    [contextOccupancy],
  )

  // #6769: percent of the meter ceiling the conversation fills. The ceiling
  // is the SDK's real autoCompactThreshold when the snapshot carries one
  // (desktop /context parity); byok snapshots fall back to the documented
  // reserve below the registry-resolved window. Null when either the
  // snapshot or every window source is unknown — the chips then fall back
  // to the raw token-count text (#5424) or hide entirely.
  const contextPercent = useMemo(
    () => contextFillPercent(contextOccupancy, activeContextWindow),
    [contextOccupancy, activeContextWindow],
  )

  // Window total for the header meter label: prefer the snapshot's own
  // maxTokens (authoritative, SDK) over the registry-resolved window.
  const contextWindowForMeter = useMemo(
    () => contextOccupancy?.maxTokens ?? activeContextWindow,
    [contextOccupancy, activeContextWindow],
  )

  // #5184: human-readable model label for the `provider-model` cost-badge
  // mode. Prefer the server-supplied `label`; fall back to the raw model id
  // so a model missing from `availableModels` still shows something.
  const activeModelLabel = useMemo(() => {
    if (!activeModel && !defaultModelId) return undefined
    return formatActiveModelLabel(availableModels, activeModel, defaultModelId, activeSessionProvider)
  }, [activeModel, availableModels, defaultModelId, activeSessionProvider])

  const activeModelDisplayTarget = modelDisplayTarget(availableModels, activeModel, defaultModelId, activeSessionProvider)

  const isConnected = connectionPhase === 'connected'
  // Point the Cmd+Shift+L shortcut at the live QR handler, gated on connection
  // (mirrors the footer/overflow `onShowQr={isConnected ? handleShowQr : undefined}`
  // surfaces). Assigning a ref during render is the standard latest-callback idiom
  // — no state update, no re-render.
  showQrRef.current = isConnected ? handleShowQr : null
  const isReconnecting = connectionPhase === 'reconnecting' || connectionPhase === 'server_restarting'
  // #5698 — the reconnect ladder gave up; terminal state, manual reconnect only.
  const isServerDown = connectionPhase === 'server_down'
  const isStartupError = connectionPhase === 'disconnected' && !!connectionError && sessions.length === 0
  // #9706 — the connection ended in `disconnected` while a chat is on screen
  // (a 401 on the health probe, the restart wait giving up, a close the dashboard
  // will not retry, an intentional Disconnect). The two full-screen states above
  // and below own the empty-session case, so this is exactly the case they leave
  // without a Reconnect. Only offered where `retryConnection` has a target: a
  // button that does nothing is worse than none. One flag drives the banner AND
  // the composer's sentence, so the sentence cannot promise a button that is not there.
  // Subscribed (not read through getState): it follows the registry and the active server.
  const retryTargetAvailable = useConnectionStore(selectHasRetryTarget)
  const showDisconnectedBanner = connectionPhase === 'disconnected' && sessions.length > 0 && (retryTargetAvailable || credentialRecoveryRequired)
  const showWelcome = isConnected && sessions.length === 0
  // #9715: even without a session/repo, the named pairing and token-entry
  // controls must be reachable. Reuse the sidebar's existing ServerPicker.
  const showSidebar = sidebarRepos.length > 0 || (connectionPhase === 'disconnected' && credentialRecoveryRequired)

  // Track whether a configured tunnel is fully ready (connection info
  // available). Extracted to `useTunnelReady` (#5560).
  const tunnelReady = useTunnelReady(isConnected)

  // #7347 — native notification when a session finishes its turn and is left
  // waiting on the user. Sits here rather than beside the other notification
  // hooks (~L470) because it needs `isConnected`, declared just above; the
  // call is unconditional, so hook order stays stable.
  //
  // `busy` comes from the per-session server-authoritative `isIdle` (#4639) in
  // `sessionStates`, which `session_activity` maintains for EVERY session
  // (broadcast on stream_start and on result). Two nearby signals are wrong
  // here and both are easy to reach for: `sessions[].isBusy` is only a
  // `session_list` snapshot and is not rebroadcast on a turn boundary, and the
  // top-level flat `isIdle` mirrors the ACTIVE session only. Shallow-equal so
  // the record keeps its identity — and the hook's effect stays put — unless a
  // session's busy state actually flips.
  const sessionBusyById = useConnectionStore(
    useShallow((s) => {
      const out: Record<string, boolean> = {}
      for (const id in s.sessionStates) out[id] = s.sessionStates[id]!.isIdle === false
      return out
    }),
  )
  // #9272: per-session "the last turn was ended by a Stop" — see
  // `sessionStopStamp`. A selector of primitives, so it re-renders only when a
  // Stop is recorded.
  const sessionStopStampById = useConnectionStore(
    useShallow((s) => {
      const out: Record<string, number> = {}
      for (const id in s.sessionStates) out[id] = sessionStopStamp(s.sessionStates[id])
      return out
    }),
  )
  const notificationTurnById = useConnectionStore(
    useShallow((s) => {
      const out: Record<string, TurnCompleteSession['notificationTurn']> = {}
      for (const id in s.sessionStates) out[id] = s.sessionStates[id]!.notificationTurn
      return out
    }),
  )
  const turnCompleteSessions = useMemo<TurnCompleteSession[]>(
    () =>
      sessions.map(s => ({
        sessionId: s.sessionId,
        name: s.name,
        busy: sessionBusyById[s.sessionId] ?? false,
        awaitingPermission: (pendingPermissionCounts[s.sessionId] ?? 0) > 0,
        stopStamp: sessionStopStampById[s.sessionId] ?? 0,
        notificationTurn: notificationTurnById[s.sessionId],
      })),
    [sessions, sessionBusyById, sessionStopStampById, notificationTurnById, pendingPermissionCounts],
  )
  useTurnCompleteNotification(turnCompleteSessions, {
    enabled: turnCompleteNotificationEnabled,
    connected: isConnected,
    onNotificationClick: handleSwitchSession,
  })

  // #10356: Welcome and the sidebar share one list. Load immediately, even
  // without session_list. The first roster replaces an empty or cached count.
  // Later changes refresh the list on session creation and closure (#9546).
  const socket = useConnectionStore(s => s.socket)
  const openSessionCount = useConnectionStore(s => s.hasSessionList ? s.sessions.length : null)
  const lastRoster = useRef<{ socket: WebSocket | null; count: number | null } | null>(null)
  useEffect(() => {
    if (!isConnected) {
      lastRoster.current = null
      return
    }
    const previous = lastRoster.current
    lastRoster.current = { socket, count: openSessionCount }
    if (!previous || previous.socket !== socket || (previous.count !== null && previous.count !== openSessionCount)) {
      fetchConversationHistory()
    }
  }, [isConnected, socket, openSessionCount, fetchConversationHistory])

  // #9649: the read-only viewer's holder banner / Take over control come from the
  // viewed conversation's list entry. While it is held by another process the
  // list is re-checked (focus, visibility, every 15 s) so the viewer notices
  // when the holder lets go.
  const viewedConversationId = transcriptViewer.conversationId
  const viewedProvider = transcriptViewer.provider ?? null
  const viewedConversation = useMemo(() => {
    if (!viewedConversationId) return undefined
    return findConversation(conversationHistory, viewedConversationId, viewedProvider)
  }, [viewedConversationId, viewedProvider, conversationHistory])
  const viewedConversationHeld = viewedConversation?.inUse === true
  useHeldConversationRecheck(!!viewedConversationId && viewedConversationHeld, fetchConversationHistory)
  const transcriptViewerTakeover = useMemo(() => ({
    canTakeOver: !!viewedConversation,
    // #7828: the listing's provider (else the one the viewer was opened with).
    provider: viewedConversation?.provider ?? transcriptViewer.provider ?? null,
    held: viewedConversationHeld,
    holderName: conversationHolderName(viewedConversation?.inUseBy),
    takeoverPending: transcriptViewer.takeoverPending,
    takeoverRefusal: transcriptViewer.takeoverRefusal,
    onTakeOver: takeOverViewedConversation,
    onRecheck: fetchConversationHistory,
  }), [viewedConversation, viewedConversationHeld, transcriptViewer.provider, transcriptViewer.takeoverPending, transcriptViewer.takeoverRefusal, takeOverViewedConversation, fetchConversationHistory])

  // Convert ConversationSummary[] to RecentSession[] for WelcomeScreen
  const recentSessions = useMemo(
    () => conversationHistory
      .filter(c => c.preview && c.cwd)
      .map(c => ({
        conversationId: c.conversationId,
        preview: c.preview!,
        cwd: c.cwd!,
        updatedAt: c.modifiedAtMs,
        inUseLabel: conversationInUseLabel(c),
        provider: c.provider ?? null,
      })),
    [conversationHistory],
  )

  // #2836: show a soft banner during the Cloudflare DNS-propagation
  // window so the user knows why the QR isn't up yet.
  const isTunnelWarming =
    serverPhase === 'tunnel_warming' || serverPhase === 'tunnel_verifying'

  return (
    <div id="app" className={showSidebar ? 'with-sidebar' : ''}>
      {/* #6787 — desktop first-run setup wizard. Self-contained: resolves
          get_setup_state itself and renders null outside Tauri or once
          setup is complete, so it can sit unconditionally at the root. */}
      <SetupWizard />
      {/* #4873 — single page-level live region that announces only the
          SETTLED connection phase after a debounce. Replaces the
          per-status-dot role=status announcements that flooded SR
          users during reconnect storms. */}
      <ConnectionAnnouncer phase={connectionPhase} />
      {/* Reconnect banner */}
      <ReconnectBanner
        visible={isReconnecting || isServerDown || showDisconnectedBanner}
        attempt={connectionRetryCount}
        maxAttempts={reconnectUncapped ? null : 5}
        nextRetryAt={reconnectRetryAt}
        message={
          isServerDown
            ? 'Server appears to be down'
            : showDisconnectedBanner
              ? connectionError || DISCONNECTED_BANNER_FALLBACK
              : connectionPhase === 'server_restarting' ? 'Server restarting...' : undefined
        }
        terminal={isServerDown || showDisconnectedBanner}
        announce={!showDisconnectedBanner || !!connectionError}
        restartEtaMs={connectionPhase === 'server_restarting' ? restartEtaMs : null}
        restartingSince={connectionPhase === 'server_restarting' ? restartingSince : null}
        shutdownReason={connectionPhase === 'server_restarting' ? shutdownReason : null}
        onRetry={showDisconnectedBanner && !retryTargetAvailable ? undefined : handleRetry}
        onStartServer={isTauri() ? handleStartServer : undefined}
      />

      {/* Tunnel warming banner — shown during Cloudflare DNS propagation (#2836).
          Always rendered as a fixed-height slot to avoid layout shift when toggled (#2915). */}
      <div
        className={`tunnel-warming-banner${isTunnelWarming ? '' : ' tunnel-warming-banner--hidden'}`}
        data-testid="tunnel-warming-banner"
        role="status"
        aria-live="polite"
        aria-hidden={isTunnelWarming ? undefined : true}
      >
        {isTunnelWarming ? (
          <>
            Tunnel warming up
            {tunnelProgress
              ? `… attempt ${tunnelProgress.attempt}/${tunnelProgress.maxAttempts}`
              : '…'}{' '}
            (QR will appear shortly)
          </>
        ) : null}
      </div>

      {/* Exposure warning banner (#5356) — server reported a non-loopback
          bind and/or a public quick tunnel in auth_ok. Dismissible per
          connection; no defaults are changed by this banner. */}
      {serverExposure && !exposureBannerDismissed && (
        <ExposureWarningBanner
          lanBind={serverExposure.lanBind}
          quickTunnel={serverExposure.quickTunnel}
          onDismiss={dismissExposureBanner}
        />
      )}

      {/* #8268 — this window runs a bundle from before the daemon's last update and
          could not reload itself without losing work: persistent Reload prompt. */}
      <StaleBundleBanner stale={staleBundle} onReload={reloadPage} />

      {/* #8331 — "update ready" for the daily daemon (Restart now / Postpone 1h),
          the confirm dialog for busy sessions, and the one-time "Updated to
          <sha>" notice. Renders nothing for a client the server did not tell. */}
      <DaemonUpdateBanner
        status={daemonUpdate}
        busy={Boolean(daemonUpdateAction)}
        confirm={daemonUpdateConfirm ?? null}
        error={daemonUpdateError ?? null}
        onRestartNow={(target) => { requestDaemonUpdateAction('restart-now', target) }}
        onPostpone={(target) => { requestDaemonUpdateAction('postpone', target) }}
        onConfirmRestart={(target) => { requestDaemonUpdateAction('restart-now', target, { confirmBusy: true }) }}
        onCancelConfirm={cancelDaemonUpdateConfirm}
        onDismissError={clearDaemonUpdateError}
      />
      {/* #9914 — the one placed grid child that holds every cross-session banner. A banner
          rendered as a bare child of #app.with-sidebar auto-places into the sidebar's `auto`
          column and stretches it. Put new banners in here, not directly under #app. */}
      <div className="app-banner-region" data-testid="app-banner-region">
        {revealedDecision && !controlRoomActive && (
          <div className="notification-banner notification-banner--permission" role="status">
            <strong>Decision needed</strong>
            <span>{revealedDecision.label}</span>
          </div>
        )}

        <StartupRestoreNotice key={startupRestoreReport?.id} report={startupRestoreReport} onOpen={openControlRoomAt}
          roster={failedRestoreRoster}
          onRequestTargets={requestStartupFailedRestores}
          onAcknowledge={failedRestoreActionsSupported ? targets => sendFailedRestoreAction('acknowledge', { targets }) : undefined} />

        {/* #5821 — billing-canary warnings (silent metered default; claude-tui
            reclassification tripwire) during the 2026-06-15 credit window. */}
        {billingCanary && billingCanary.warnings.length > 0 && (
          <BillingWarningBanner
            warnings={billingCanary.warnings}
            dismissed={billingBannerDismissed}
            onDismiss={dismissBillingBanner}
          />
        )}
      </div>

      {/* #5560 — the two-row header (#5200) is grouped into the presentational
          <AppHeader>. App owns the state + the shared `formatContext`. */}
      <AppHeader
        serverVersion={serverVersion}
        clientVersion={getClientVersion()}
        bundleStale={staleBundle !== null}
        connectionPhase={connectionPhase}
        chatActivityState={chatActivity.state}
        serverPhase={serverPhase}
        isConnected={isConnected}
        tunnelReady={tunnelReady}
        showModelPicker={dropdownFlags.showModelPicker}
        availableModels={availableModels}
        activeModel={activeModel}
        modelTooltipTarget={activeModelDisplayTarget}
        defaultModelId={defaultModelId}
        onModelChange={setModel}
        readOnlyModel={dropdownFlags.readOnlyModel}
        availablePermissionModes={filteredPermissionModes}
        permissionMode={permissionMode}
        onPermissionModeChange={setPermissionMode}
        showPermissionMode={dropdownFlags.showPermissionMode}
        autoPermissionModeAllowed={autoPermissionModeAllowed}
        codexSandbox={activeSessionCodexSandbox}
        showThinkingLevel={dropdownFlags.showThinkingLevel}
        thinkingLevel={thinkingLevel}
        thinkingLevels={activeModelThinkingLevels}
        thinkingLevelEffective={dropdownFlags.thinkingLevelEffective}
        effectiveThinkingLevel={effectiveThinkingLevel}
        // #7730: no cast. `setThinkingLevel` takes the open string the
        // model's own roster offers; the `as`-to-a-three-level-union that
        // stood here compiled and was false for every codex session.
        onThinkingLevelChange={(level) => setThinkingLevel(level)}
        onThinkingLevelClear={() => setThinkingLevel(null)}
        sessionNotifications={sessionNotifications}
        onSwitchSession={handleSwitchSession}
        isNotificationSessionListed={sessionIsListed}
        isNotificationSessionStarting={sessionIsStarting}
        onMarkNotificationRead={markSessionNotificationRead}
        onMarkAllNotificationsRead={markAllSessionNotificationsRead}
        onDismissNotification={dismissSessionNotification}
        onNewSession={handleNewSession}
        onNewShell={userShellSupported ? handleNewShell : undefined}
        onRevokeToken={tokenRevokeSupported ? handleRevokeToken : undefined}
        onToggleSkillsPanel={() => {
          setSkillsPanelOpen(prev => {
            const next = !prev
            if (next) requestListSkills()
            return next
          })
        }}
        onShowQr={isConnected ? handleShowQr : undefined}
        showCopyTranscript={viewMode === 'chat' && storeMessages.length > 0}
        transcriptCopied={transcriptCopied}
        onCopyTranscript={handleCopyTranscript}
        onOpenSettings={openSettings}
        cost={sessionCost ?? undefined}
        context={formatContext(contextOccupancy)}
        statusLine={statusLine ?? undefined}
        contextPercent={contextPercent}
        contextTokens={contextTokens ?? undefined}
        contextEstimated={contextOccupancy?.source === 'final-round-prompt'}
        inputTokens={contextUsage?.inputTokens}
        outputTokens={contextUsage?.outputTokens}
        contextWindow={activeModel ? contextWindowForMeter ?? undefined : undefined}
        isBusy={busyProps.isBusy}
        agentCount={activeAgents.length}
        provider={sessions.find(s => s.sessionId === activeSessionId)?.provider}
        providerRuntimeInfo={activeProviderRuntimeInfo}
        rejectedModelIds={activeProviderRuntimeInfo?.rejectedModels}
        modelLabel={activeModelLabel}
        costBadgeMode={costBadgeMode}
        billingClass={sessions.find(s => s.sessionId === activeSessionId)?.billingClass ?? null}
        declaredStatus={pickDeclaredStatus(
          sessions.find(s => s.sessionId === activeSessionId)?.declaredStatus,
          activeSessionId ? sessionStates[activeSessionId]?.declaredStatus : undefined,
        )}
        lastActivityAt={sessions.find(s => s.sessionId === activeSessionId)?.lastActivityAt}
        clientActivityAt={activeSessionId ? sessionStates[activeSessionId]?.lastClientActivityAt : undefined}
        declaredStatusWorking={(() => {
          const active = sessions.find(s => s.sessionId === activeSessionId)
          return active ? getSessionVisualStatus(active) === 'working' : false
        })()}
        declaredStatusBackgroundStopped={sessions.find(s => s.sessionId === activeSessionId)?.backgroundStopped === true}
        devPreviews={devPreviews}
        devPreviewRequests={devPreviewRequests}
        previewSessionId={activeSessionId}
        onCloseDevPreview={closeDevPreview}
        onOpenDevPreview={openDevPreview}
        sessionPrStatus={sessionPrStatus}
        sessionPrStatusLoading={sessionPrStatusLoading}
        onRefreshSessionPrStatus={refreshSessionPrStatus}
        onPrefillSessionPrStatus={handlePrefillSessionPrStatus}
      />

      {/* Sidebar */}
      {showSidebar && (
        <Sidebar
          repos={sidebarRepos}
          activeSessionId={activeSessionId}
          isOpen={sidebarOpen}
          width={sidebarWidth}
          filter={sidebarFilter}
          serverStatus={isConnected ? 'connected' : isReconnecting ? 'reconnecting' : 'disconnected'}
          chatActivityState={chatActivity.state}
          tunnelUrl={null}
          connectedClients={connectedClients}
          activePrimaryClientId={resolveActivePrimaryClientId(activeSessionId, sessionStates, globalPrimaryClientId)}
          activeSessionRole={activeSessionRole}
          onTakeOverPrimary={() => { if (activeSessionId) claimPrimary(activeSessionId, { force: true }) }}
          onFilterChange={setSidebarFilter}
          onSessionClick={handleSwitchSession}
          onResumeSession={resumeConversation}
          onViewConversation={requestConversationTranscript}
          onOpenControlRoom={openControlRoom}
          onNewSession={(cwd) => openCreateSession({ cwd: cwd || null })}
          onToggle={() => setSidebarOpen(prev => !prev)}
          onWidthChange={(w: number) => { setSidebarWidth(w); persistSidebarWidth(w) }}
          onContextMenu={handleSidebarContextMenu}
          searchResults={searchResults}
          conversationHistory={conversationHistory}
          searchLoading={searchLoading}
          searchQuery={searchQuery}
          searchConversations={searchConversations}
          clearSearchResults={clearSearchResults}
          sessions={sessions}
          monthlyBudget={monthlyBudget}
          initialPanelHeight={loadPersistedSidebarPanelHeight() ?? 200}
          initialPanelView={loadPersistedSidebarPanelView()}
          initialPanelCollapsed={loadPersistedSidebarPanelCollapsed()}
          onReorderRepos={handleReorderRepos}
          onReorderSessions={handleReorderSidebarSessions}
          onRenameRepo={handleRenameRepo}
          repoRenameRequest={repoRenameRequest}
          onRepoRenameRequestHandled={clearRepoRenameRequest}
          onMentionAgent={handleMentionAgent}
        />
      )}

      {/* Main content wrapper (when sidebar present) */}
      <div className={showSidebar ? 'main-wrapper' : undefined}>
        {/* Session bar. #5204 — also rendered when the Control Room tab is
            open even if there are no sessions, so the pinned CR tab (and its
            close) is always reachable. */}
        {(sessionTabs.length > 0 || controlRoomOpen) && (
          <SessionBar
            sessions={sessionTabs}
            onSwitch={handleSwitchSession}
            onClose={handleCloseSession}
            onRename={renameSession}
            onNewSession={handleNewSession}
            onReorder={handleReorderTabs}
            controlRoom={{
              open: controlRoomOpen,
              active: controlRoomActive,
              onActivate: openControlRoom,
              onClose: closeControlRoom,
            }}
            pendingPermissionTotal={pendingPermissionTotal}
            onJumpToPending={handleJumpToPending}
            renameRequest={renameRequest}
            onRenameRequestHandled={clearRenameRequest}
          />
        )}

        {/* Stdin forwarding lost banner (#3567) — render the latched
            `stdinForwardingDisabled` flag from session_list metadata for the
            currently-active session. The flag persists across server restarts
            (#3540 / #3564), so this banner appears immediately after a
            cold-restart reconnect without needing a fresh `error` event. */}
        <StdinDisabledBanner
          visible={!!sessions.find(s => s.sessionId === activeSessionId)?.stdinForwardingDisabled}
          sessionId={activeSessionId}
          onRestart={handleRestartSession}
        />

        {/* Startup error screen — shown when server failed to start (Tauri).
            #5211 — suppressed while the Control Room tab is active so the two
            don't double-render; the CR shows its own not-connected affordance
            (disabled Refresh + hint) and the operator can close it to reach
            this screen. */}
        {isStartupError && !controlRoomActive && (
          <StartupErrorScreen
            error={connectionError}
            credentialRecoveryRequired={credentialRecoveryRequired}
            logs={serverStartupLogs}
            onRetry={credentialRecoveryRequired && !retryTargetAvailable ? undefined : handleRetry}
            onStartServer={isTauri() ? handleStartServer : undefined}
          />
        )}

        {/* Disconnected screen — shown when not connected with no error (e.g.
            server stopped). #5211 — suppressed while the Control Room tab is
            active (mutually exclusive with the CR view, which renders its own
            not-connected state). */}
        {connectionPhase === 'disconnected' && !connectionError && !isConnected && sessions.length === 0 && !controlRoomActive && (
          <div className="startup-error-screen" data-testid="disconnected-screen">
            <div className="startup-error-content">
              <h2 className="startup-error-title">Disconnected</h2>
              <p className="startup-error-message">Not connected to a Chroxy server.</p>
              <div className="startup-error-actions">
                {isTauri() && (
                  <button
                    className="startup-error-retry-btn startup-error-start-btn"
                    onClick={handleStartServer}
                    type="button"
                    data-testid="disconnected-start-server-button"
                  >
                    Start Server
                  </button>
                )}
                <button
                  className="startup-error-retry-btn"
                  onClick={handleRetry}
                  type="button"
                >
                  Reconnect
                </button>
              </div>
            </div>
          </div>
        )}

        {/* #5204 — Control Room top-level view. Session-independent: it
            renders in place of the session UI / welcome screen while active,
            and switching back to a session restores it untouched. Takes
            precedence over the welcome screen so the operator can open the CR
            even with zero sessions. */}
        {/* #5211 — the CR owns the main area whenever active (any connection
            phase). It renders its own empty/loading + not-connected states, so
            it stays put across reconnects instead of blanking or
            double-rendering with the disconnected/startup screens. */}
        {controlRoomActive && (
          <div className="main-content" data-testid="control-room-main">
            <ControlRoomView
              onInvestigate={handleInvestigate}
              onOpenSession={handleOpenSession}
              onConfigureRepo={handleConfigureRepo}
              // #7538 — every Control Room jump to a session (an orchestration
              // node's "Open session", mission-control's jump-to-intervene) goes
              // through the SAME handler the tabs and notifications use, so a
              // successful jump leaves the Control Room.
              onSwitchSession={handleSwitchSession}
              initialTab={controlRoomInitialTab}
              forceTab={controlRoomRedirect?.tab}
              forceTabNonce={controlRoomRedirect?.nonce}
              showConsoleTab={showConsoleTab}
              onToggleConsoleTab={(show) => {
                setShowConsoleTab(show)
                persistShowConsoleTab(show)
              }}
              interventionPingEnabled={interventionPingEnabled}
              onToggleInterventionPing={(enabled) => {
                setInterventionPingEnabled(enabled)
                persistInterventionPing(enabled)
              }}
              turnCompleteNotificationEnabled={turnCompleteNotificationEnabled}
              onToggleTurnCompleteNotification={(enabled) => {
                setTurnCompleteNotificationEnabled(enabled)
                persistTurnCompleteNotification(enabled)
              }}
              notificationPermission={notificationPermission}
            />
          </div>
        )}

        {/* Welcome screen — shown when connected but no sessions */}
        {showWelcome && !controlRoomActive && (
          <WelcomeScreen
            onNewSession={handleNewSession}
            recentSessions={recentSessions}
            onResumeSession={resumeConversation}
            onViewConversation={requestConversationTranscript}
            className="main-content"
          />
        )}

        {/* #5510 (epic #5509): pairing-approval primitive — host-level
            approve/deny banner for camera-less device pair requests. */}
        <PendingPairRequests
          requests={pendingPairRequests}
          onApprove={approvePairRequest}
          onDeny={denyPairRequest}
        />

        {/* Cross-session notification banners. Always mounted (it renders
            nothing when empty): #7466 — it must outlive the last banner so it
            can hold that banner's footprint and keep the view-tab strip from
            sliding under the pointer. */}
        <NotificationBanners
          notifications={sessionNotifications}
          onApprove={handleBannerApprove}
          onDeny={handleBannerDeny}
          onDismiss={dismissSessionNotification}
          onMarkRead={markSessionNotificationRead}
          onSwitchSession={handleSwitchSession}
          isSessionListed={sessionIsListed}
          isSessionStarting={sessionIsStarting}
          permissionStatus={permissionStatus}
        />
        <ContinuationOpportunities connected={isConnected} onContinue={continueFromSeed} onEmptied={focusComposer} />

        {/* Normal session UI. #5204 — suppressed while the Control Room tab
            is active (the CR view above takes the main content area). */}
        {!showWelcome && !controlRoomActive && (
          <>
            {/* View switcher */}
            <ViewSwitcher
              viewMode={viewMode}
              setViewMode={setViewMode}
              splitMode={splitMode}
              setSplitMode={setSplitMode}
              persistSplitMode={persistSplitMode}
              showChatTab={!isUserShell}
              showTerminalTab={isPtyProvider}
              showConsoleTab={showConsoleTab}
              unreadSystemCount={unreadSystemCount}
              checkpointsOpen={checkpointsOpen}
              setCheckpointsOpen={setCheckpointsOpen}
              compactChatFilter={compactChatFilter}
              onToggleCompactChatFilter={toggleCompactChatFilter}
            />

            {/* Main content */}
            <div className={`main-content${checkpointsOpen ? ' with-checkpoint-panel' : ''}`}>
              <div className="main-content-primary">
                {/* #4982 — banner for session_error{code:'SESSION_NOT_FOUND'}.
                    Sits above whatever pane is showing (loading skeleton,
                    chat view, empty state) so the operator sees it on the
                    first frame after the lost-id rejection. Cleared by
                    Dismiss OR by switchSession (the operator picked a new
                    live id). */}
                {sessionNotFoundError && (
                  <SessionNotFoundChip
                    message={sessionNotFoundError.message}
                    attemptedSessionId={sessionNotFoundError.attemptedSessionId}
                    onDismiss={dismissSessionNotFoundError}
                  />
                )}
                {/* #7603 — per-session container-stopped banner. Sits in the
                    same slot as the SESSION_NOT_FOUND chip so it is visible on
                    the first frame regardless of which pane is showing. Driven
                    off the active session's own state, so a background
                    session's outage does not banner the session in view. */}
                {activeContainerLostAt !== null && (
                  <ContainerLostBanner
                    reattachError={activeContainerReattachError}
                    onRetry={
                      lastUserInputContent
                        ? () => sendInput(lastUserInputContent)
                        : undefined
                    }
                    onDismiss={() => {
                      if (activeSessionId) dismissContainerLost(activeSessionId)
                    }}
                  />
                )}
                <FolderTrustBanner
                  entry={activeFolderTrust}
                  pending={activeFolderTrustPending}
                  error={activeFolderTrustError}
                  notice={activeFolderTrustNotice?.text ?? null}
                  sessionId={activeSessionId}
                  folderPath={activeSessionCwd ?? undefined}
                  onTrust={(digest, options) => { if (activeSessionId) trustFolder(activeSessionId, digest, options) }}
                  onUntrust={(scope) => { if (activeSessionId) untrustFolder(activeSessionId, scope) }}
                />
                {connectionPhase === 'connecting' ? (
                  <SessionLoadingSkeleton label="Connecting..." />
                ) : (
                <>
                {isSwitchingSession && (
                  <SessionLoadingSkeleton label="Switching session..." />
                )}
                {/* #9234 / #4305 — the skeleton used to REPLACE this subtree, so
                    every switch unmounted ChatView and every per-session xterm
                    (dropping terminal scrollback; a deferred xterm timer then threw
                    after dispose). Keep it mounted and hide it instead. */}
                <div
                  data-testid="session-content"
                  style={{ display: isSwitchingSession ? 'none' : 'contents' }}
                >
                {splitMode ? (
                  <SplitPane
                    direction={splitMode}
                    first={
                      <ChatView
                        key={activeSessionId ?? ''}
                        messages={chatMessages}
                        isStreaming={busyProps.isStreaming}
                        isBusy={busyProps.isBusy}
                        loading={connectionPhase !== 'connected'}
                        replaying={activeReplayInProgress}
                        showEmptyHint
                        settleKey={`${activeSessionId ?? ''}|${connectionPhase}`}
                        chatActivityState={chatActivity.state}
                        renderMessage={renderMessage}
                        scrollToBottomSignal={scrollToBottomSignal}
                        revealMessage={activePendingJump?.permission}
                        queuedIds={queuedIds}
                        onCancelQueued={onCancelQueued}
                        queuedMessages={queuedMessages}
                        onEditQueued={onEditQueued}
                        queuedEditableIds={textOnlySendIdsRef.current}
                        onRestoreNotSent={onRestoreNotSent}
                        restorableNotSentIds={restorableNotSentIds}
                        uncertainDeliveryIds={uncertainDeliveryIds}
                        workingLabel={workingLabel}
                        inFlightToolColor={inFlightToolColor}
                        openSearchSignal={openSearchSignal}
                        getSearchText={chatSearchText}
                      />
                    }
                    second={
                      <MultiTerminalView
                        sessions={sessions}
                        activeSessionId={activeSessionId}
                        className="terminal-container"
                        onSendSelection={handleSendTerminalSelection}
                        registerSendSelection={registerSendTerminalSelection}
                      />
                    }
                    onReset={() => {
                      /* double-click resets to 50/50 — handled by react-resizable-panels */
                    }}
                  />
                ) : (
                  <>
                    {/*
                      #4305 — Chat and Output stay mounted; the inactive
                      pane is hidden with display:none rather than
                      unmounted. Previously each tab switch unmounted
                      ChatView, which reset every ToolGroup/ToolBubble's
                      local `expanded` state (and dropped scroll position)
                      causing the visible "re-fold jump" the issue
                      describes. Keeping both mounted preserves
                      user-toggled expand state, the isTail-driven
                      tail-expanded state, and the chat scroll position
                      across tab switches. Mirrors the same pattern
                      MultiTerminalView already uses to preserve per-
                      session terminal state.
                    */}
                    <div
                      data-testid="chat-pane"
                      style={{
                        display: viewMode === 'chat' ? 'contents' : 'none',
                      }}
                    >
                      {/* #9234 — keyed by session: the pane stays mounted across a
                          switch (so the terminals keep their xterms), but each
                          session still gets a fresh ChatView — scroll position,
                          "scrolled up" and the find bar must not carry over. */}
                      <ChatView
                        key={activeSessionId ?? ''}
                        messages={chatMessages}
                        isStreaming={busyProps.isStreaming}
                        isBusy={busyProps.isBusy}
                        loading={connectionPhase !== 'connected'}
                        replaying={activeReplayInProgress}
                        showEmptyHint
                        settleKey={`${activeSessionId ?? ''}|${connectionPhase}`}
                        chatActivityState={chatActivity.state}
                        renderMessage={renderMessage}
                        hidden={viewMode !== 'chat'}
                        scrollToBottomSignal={scrollToBottomSignal}
                        revealMessage={activePendingJump?.permission}
                        queuedIds={queuedIds}
                        onCancelQueued={onCancelQueued}
                        queuedMessages={queuedMessages}
                        onEditQueued={onEditQueued}
                        queuedEditableIds={textOnlySendIdsRef.current}
                        onRestoreNotSent={onRestoreNotSent}
                        restorableNotSentIds={restorableNotSentIds}
                        uncertainDeliveryIds={uncertainDeliveryIds}
                        workingLabel={workingLabel}
                        inFlightToolColor={inFlightToolColor}
                        openSearchSignal={openSearchSignal}
                        getSearchText={chatSearchText}
                      />
                    </div>
                    <div
                      data-testid="terminal-pane"
                      style={{
                        display: viewMode === 'terminal' ? 'contents' : 'none',
                      }}
                    >
                      <MultiTerminalView
                        sessions={sessions}
                        activeSessionId={activeSessionId}
                        className="terminal-container"
                        // #8254: this pane is display:none unless the Output tab is
                        // showing; a hidden pane must not size the real PTY.
                        visible={viewMode === 'terminal'}
                        onSendSelection={handleSendTerminalSelection}
                        registerSendSelection={registerSendTerminalSelection}
                      />
                    </div>
                  </>
                )}
                </div>
                </>
                )}
                {viewMode === 'files' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <FileBrowserPanel />
                )}
                {/* #6780 — stage/unstage/commit UI on top of the existing git
                    status/diff wiring. */}
                {viewMode === 'git' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <GitPanel />
                )}
                {/* #6867 (epic #6760) — dashboard memory panel: merged
                    CLAUDE.md hierarchy with per-file provenance, plus the
                    auto-generated MEMORY.md browsable read view. */}
                {viewMode === 'memory' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <MemoryPanel />
                )}
                {/*
                  #4397 — system tab uses the same display:none kept-alive
                  pattern as the chat/output toggle above (#4305). Pre-fix,
                  switching chat → system → chat unmounted the system
                  ChatView and dropped its scroll position + any expand
                  state on system-side tool groups. The wrapper is mounted
                  whenever the connection is ready, so React preserves the
                  ChatView instance (and its hooks-local scroll state)
                  across tab switches in either direction.
                */}
                {connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <div
                    data-testid="system-pane"
                    style={{
                      display: viewMode === 'system' ? 'contents' : 'none',
                    }}
                  >
                    {/* busy-wiring-exempt: the system pane is a static view of
                        system-side messages — it never streams and shows no
                        input, so both flags are inert here rather than derived
                        (#7378). */}
                    <ChatView
                      messages={systemMessages}
                      isStreaming={false}
                      isBusy={false}
                      renderMessage={renderMessage}
                      hidden={viewMode !== 'system'}
                    />
                  </div>
                )}
                {viewMode === 'console' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <ConsolePage />
                )}
                {viewMode === 'snapshots' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <SnapshotsPanel />
                )}
                {viewMode === 'pool' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <PoolStatsPanel />
                )}
                {viewMode === 'pages' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <PagesPanel />
                )}
                {viewMode === 'devices' && connectionPhase !== 'connecting' && !isSwitchingSession && (
                  <PairedDevicesPanel />
                )}
                {/* #5204 — the Control Room moved out of the per-session view
                    area into a dedicated top-level tab (rendered above). */}
              </div>
              {checkpointsOpen && (
                <div className="checkpoint-panel">
                  <CheckpointTimeline />
                </div>
              )}
              {viewMode === 'diff' && connectionPhase !== 'connecting' && !isSwitchingSession && <DiffViewerPanel />}
            </div>

            {/* Agent monitor — shows when agents are active */}
            {activeAgents.length > 0 && <AgentMonitorPanel />}

            {/* Plan approval */}
            {isPlanPending && (
              <PlanApproval
                planHtml={planHtml}
                onApprove={handlePlanApprove}
                onApproveAcceptEdits={handlePlanApproveAcceptEdits}
                showAcceptEdits={dropdownFlags.showPermissionMode}
                onFeedback={handlePlanFeedback}
              />
            )}

            {/* #3188 auto-evaluator clarify prompt. Inline block above
              the input bar; submitting fires sendInput (a fresh
              user_input round-trip) — the addUserMessage path clears
              pendingEvaluatorClarify so the block disappears, and the
              server re-evaluates the new draft. */}
            {pendingEvaluatorClarify && (
              <EvaluatorClarifyPrompt
                evaluatorIteration={pendingEvaluatorClarify.evaluatorIteration}
                originalDraft={pendingEvaluatorClarify.originalDraft}
                clarification={pendingEvaluatorClarify.clarification}
                reasoning={pendingEvaluatorClarify.reasoning}
                onSubmit={(answer) => sendInput(answer) !== false}
              />
            )}

            {/* Activity indicator (#3758) — "Working… last activity Ns ago"
                so users can distinguish a still-active long turn from a
                stalled one. Self-gates on busy/idle; renders nothing when
                idle. Sits immediately above the input bar. */}
            <ActivityIndicator />

            {/* Check-in chip (#3899) — soft inactivity prompt with a one-
                click "Status update?" follow-up. Self-gates on the active
                session's inactivityWarning slot; renders nothing when none
                is outstanding. Stacks below the activity indicator so the
                user sees "still working, but quiet" with a single
                actionable affordance. */}
            <CheckInChip />

            {composerRecovery && (
              <div className="composer-recovery" data-testid="composer-recovery">
                {/* #8222: only the message is the alert. The reason below changes as
                    the user types or switches session, and sitting inside an alert
                    it would announce the whole row again each time. */}
                <div className="composer-recovery-text">
                  <span role="alert">{composerRecoveryOriginalExists
                    ? 'Message was not sent; the draft was kept for its original session.'
                    : 'Message was not sent and its session closed; restore the kept draft here.'}</span>
                  <DisabledReason id="composer-recovery-reason" reason={restoreDraftReason} testId="composer-recovery-reason" />
                </div>
                <button
                  type="button"
                  onClick={restoreComposerRecovery}
                  disabled={restoreDraftReason !== null}
                  aria-describedby={describedBy('composer-recovery-reason', restoreDraftReason)}
                >
                  {composerRecoveryOriginalExists ? 'Restore unsent draft' : 'Restore draft here'}
                </button>
                <button type="button" onClick={() => {
                  recoveredComposersRef.current.dismiss(composerRecovery.clientMessageId)
                  setComposerRecovery(recoveredComposersRef.current.offer)
                }}>Dismiss</button>
              </div>
            )}

            {/* Input bar */}
            <InputBar
              onSend={handleSend}
              onInterrupt={handleInterrupt}
              disabled={!isConnected}
              sendInhibited={isConnected && (!composerReadiness.canSend || mcpAttach.pending.length > 0)}
              // #8222: not connected, the line says why every composer control
              // is disabled, per phase; connected but not ready, the two
              // existing sentences.
              sendStatus={isConnected
                ? (!composerReadiness.canSend
                    ? (composerReadiness.status === 'initializing'
                        ? 'Session initializing — your draft is kept.'
                        : 'Session synchronizing — your draft is kept.')
                    // #6975: Send waits for the resource so it is not left out of the message.
                    : mcpAttach.pending.length > 0
                      ? 'Fetching an MCP resource — Send is paused until it arrives. Cancel it to send without it.'
                      : undefined)
                : deriveComposerDisabledReason(connectionPhase, { reconnectOffered: showDisconnectedBanner && retryTargetAvailable }) ?? undefined}
              // #9708: Stop cannot reach the server while not connected; its own sentence.
              interruptStatus={isConnected ? undefined : deriveStopDisabledReason(connectionPhase) ?? undefined}
              isBusy={busyProps.isBusy}
              isStreaming={busyProps.isStreaming}
              chatActivityState={chatActivity.state}
              queuedCount={queuedIds.size}
              placeholder={isConnected ? `Type a message... (${inputSettings.chatEnterToSend ? 'Enter' : formatShortcutKeys('Cmd+Enter')} to send)` : (deriveComposerDisabledPlaceholder(connectionPhase) ?? 'Connecting...')}
              controlledValue={inputDraftValue}
              onValueChange={handleDraftChange}
              filePickerFiles={filePickerFiles}
              mcpResources={mcpResources}
              onAttachMcpResource={mcpAttach.attach}
              pendingMcpResources={mcpAttach.pending}
              onCancelMcpResource={mcpAttach.cancel}
              onFileTrigger={fetchFileList}
              attachments={fileAttachments}
              onRemoveAttachment={handleRemoveAttachment}
              slashCommands={orderedSlashCommands}
              onSlashTrigger={fetchSlashCommands}
              onImagePaste={handleImagePaste}
              onImageDrop={handleImageDrop}
              onAttachFiles={handleAttachFiles}
              imageAttachments={imageAttachments}
              onRemoveImage={handleRemoveImage}
              onFileAttach={handleFileSelect}
              sendOnEnter={inputSettings.chatEnterToSend}
              voiceInput={voiceInput.isAvailable ? voiceInput : undefined}
              onEvaluate={isConnected ? evaluateDraft : undefined}
              onLargePaste={handleLargePaste}
              pastedTextBlocks={pastedTextBlocks}
              onInspectPastedText={handleInspectPastedText}
              onRemovePastedText={handleRemovePastedText}
              userMessageHistory={userMessageHistory}
              // #4306 / #7725 — only highlight when the active provider
              // actually honours the magic thinking keyword. Driven by
              // `capabilities.thinkingKeywords`, which the server sets true
              // only on the classes that run detect-thinking-keyword.js. It
              // used to reuse `showThinkingLevel` (capabilities.thinkingLevel),
              // but those are two different affordances: a provider can take a
              // reasoning-effort setting without honouring the keywords, and
              // highlighting there promises an escalation that never happens.
              highlightThinkingKeywords={dropdownFlags.highlightThinkingKeywords}
            />
          </>
        )}
      </div>

      {/* Footer bar */}
      <FooterBar
        connectionPhase={connectionPhase}
        chatActivityState={chatActivity.state}
        tunnelReady={tunnelReady}
        serverPhase={serverPhase}
        tunnelProgress={tunnelProgress}
        serverVersion={serverVersion}
        cwd={activeSessionCwd ?? sessionCwd ?? undefined}
        // #8123: only meaningful for the active-session cwd above (no
        // equivalent field on the auth_ok-time `sessionCwd` fallback).
        repoCwd={activeSessionCwd != null ? activeSessionRepoCwd : undefined}
        // #9580: model, cost and context are shown once, in the header; the
        // footer keeps the percent only to offer /compact.
        contextPercent={contextPercent}
        isBusy={busyProps.isBusy}
        agentCount={activeAgents.length}
        onShowQr={isConnected ? handleShowQr : undefined}
        onShareSession={isConnected && activeSessionId ? handleShareSession : undefined}
        // #3857: surface a clickable "/compact" suggestion past 80% so the
        // user gets a remedy hint rather than just a red bar. Only enabled
        // when there's an active session to route the input through — without
        // that, the chip would have nowhere to send /compact to.
        onCompact={isConnected && activeSessionId ? () => sendInput('/compact') : undefined}
        // #4653: the active session's chroxy-side intervention ring. Empty
        // by default — the chip hides itself when nothing has fired.
        interventions={interventions}
        // #4653: threaded so the panel collapses on session switch (the
        // FooterBar instance is shared across sessions, so without this
        // the open panel would persist with stale entries).
        activeSessionId={activeSessionId}
      />

      {/* #5560 — the top-level overlay / modal stack is grouped into the
          presentational <AppModals>. App still owns all the state; these are
          leaf overlays separate from the main-content / terminal subtree. */}
      <AppModals
        settingsOpen={settingsOpen}
        onSettingsClose={() => setSettingsOpen(false)}
        showConsoleTab={showConsoleTab}
        onToggleConsoleTab={(show) => { setShowConsoleTab(show); persistShowConsoleTab(show) }}
        interventionPingEnabled={interventionPingEnabled}
        onToggleInterventionPing={(enabled) => { setInterventionPingEnabled(enabled); persistInterventionPing(enabled) }}
        turnCompleteNotificationEnabled={turnCompleteNotificationEnabled}
        onToggleTurnCompleteNotification={(enabled) => { setTurnCompleteNotificationEnabled(enabled); persistTurnCompleteNotification(enabled) }}
        notificationPermission={notificationPermission}
        shortcutHelpOpen={shortcutHelpOpen}
        onShortcutHelpClose={() => setShortcutHelpOpen(false)}
        shortcuts={SHORTCUTS}
        inspectedPastedTextId={inspectedPastedTextId}
        pastedTextBlocks={pastedTextBlocks}
        onPastedTextClose={() => setInspectedPastedTextId(null)}
        onRemovePastedText={handleRemovePastedText}
        qrModalOpen={qrModalOpen}
        onQrClose={() => setQrModalOpen(false)}
        qrSvg={qrSvg}
        qrLoading={qrLoading}
        qrError={qrError}
        qrShareMode={qrShareMode}
        qrPairingCode={qrPairingCode}
        onPostPairLinkToDiscord={handlePostPairLinkToDiscord}
        skillsPanelOpen={skillsPanelOpen}
        skills={activeSkills}
        skillsCanToggle={!!sessions.find(s => s.sessionId === activeSessionId)?.capabilities?.skillToggle}
        mismatchedSkillNames={mismatchedSet}
        onActivateSkill={activateSkill}
        onDeactivateSkill={deactivateSkill}
        onAcceptSkillTrust={skillTrustAcceptSupported ? acceptSkillTrust : undefined}
        pendingCommunitySkills={activePendingCommunitySkills}
        onGrantSkillTrust={skillTrustGrantSupported ? grantCommunitySkillTrust : undefined}
        skillsPanelCapabilities={{ skillTrustGrant: skillTrustGrantSupported }}
        pendingTrustGrants={activePendingTrustGrants}
        refusedSkillToggles={activeRefusedSkillToggles}
        onSkillsPanelClose={() => setSkillsPanelOpen(false)}
        sidebarContextMenu={sidebarContextMenu}
        sidebarContextMenuItems={sidebarContextMenuItems}
        onDismissSidebarContextMenu={dismissSidebarContextMenu}
        transcriptViewer={transcriptViewer}
        transcriptViewerTakeover={transcriptViewerTakeover}
        onTranscriptViewerClose={closeTranscriptViewer}
        onTranscriptViewerRetry={requestConversationTranscript}
        showCreateSession={showCreateSession}
        onCreateSessionClose={() => { setDialogCreateId(null); setShowCreateSession(false); setIsCreatingSession(false); setSessionCreateError(null); dialogCreateIdRef.current = null; pendingSeedPromptRef.current = null; pendingSeedIsExplicitRef.current = false }}
        onCreateSessionClearError={() => setSessionCreateError(null)}
        onCreateSession={handleCreateSession}
        createSessionInitialCwd={pendingCwd}
        knownCwds={knownCwds}
        existingSessionNames={sessions.map(s => s.name)}
        sessionCreateError={sessionCreateError ?? undefined}
        isCreatingSession={isCreatingSession}
        repoPresetDrawer={repoPresetDrawer}
        onRepoPresetDrawerClose={() => setRepoPresetDrawer(null)}
        closeConfirmOpen={closeConfirmSessionId !== null}
        closeConfirmMessage={(() => {
          const name = sessions.find(s => s.sessionId === closeConfirmSessionId)?.name
          return name
            ? `Close "${name}"? This will end the session on all connected devices.`
            : 'Close this session? This will end the session on all connected devices.'
        })()}
        onCloseConfirm={() => {
          if (closeConfirmSessionId) performCloseSession(closeConfirmSessionId)
          setCloseConfirmSessionId(null)
        }}
        onCloseConfirmCancel={() => setCloseConfirmSessionId(null)}
        interruptConfirmOpen={pendingInterruptConfirm != null}
        onInterruptConfirm={() => {
          const target = pendingInterruptConfirm
          if (target) sendInterrupt(target.sessionId, { confirmed: true })
          dismissInterruptConfirm()
        }}
        onInterruptConfirmCancel={dismissInterruptConfirm}
        toastItems={toastItems}
        onToastDismiss={(id) => {
          // #4075: cost-threshold toast IDs are routed via the per-session
          // dismissedAt latch; everything else falls through to the
          // existing server-error / info-notification dismissal paths.
          if (id.startsWith('cost-threshold-')) {
            const sid = id.slice('cost-threshold-'.length)
            const states = useConnectionStore.getState().sessionStates
            const ss = states[sid]
            if (ss?.costThresholdWarning) {
              useConnectionStore.setState({
                sessionStates: {
                  ...states,
                  [sid]: {
                    ...ss,
                    costThresholdWarning: { ...ss.costThresholdWarning, dismissedAt: Date.now() },
                  },
                },
              })
            }
            return
          }
          const item = toastItems.find(t => t.id === id)
          if (!item) return
          // By the list the entry is in, not by colour: a warning-severity
          // entry is stored in `serverErrors` too.
          if (toastDismissList(id, serverErrors) === 'server-error') {
            dismissServerError(id)
          } else {
            dismissInfoNotification(id)
          }
        }}
        commands={trackedCommands}
        paletteOpen={paletteOpen}
        onPaletteClose={() => setPaletteOpen(false)}
        mruList={paletteOpen ? getMruCommands() : undefined}
      />
      <FileOpenPalette
        isOpen={fileOpenPaletteOpen}
        onClose={() => setFileOpenPaletteOpen(false)}
      />
      <SymbolSearchPalette
        isOpen={symbolSearchOpen}
        onClose={() => setSymbolSearchOpen(false)}
      />
      <CodeSearchPalette
        isOpen={codeSearchOpen}
        onClose={() => setCodeSearchOpen(false)}
      />
      <ReferencesPalette
        isOpen={ideEnabled && referencesOpen}
        onClose={() => useConnectionStore.setState({ referencesOpen: false })}
      />
    </div>
  )
}
