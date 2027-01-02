/**
 * App smoke test (#1192)
 *
 * Verifies App renders without crashing by mocking the Zustand store.
 * Pattern: mock useConnectionStore to return default state + no-op actions,
 * avoiding real WebSocket connections.
 */
import { useEffect } from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { STOP_SIGNAL_GRACE_MS } from './hooks/useTurnCompleteNotification'
import { render, screen, cleanup, fireEvent, within, waitFor, act } from '@testing-library/react'
import type { CreateSessionData } from './components/CreateSessionModal'

vi.mock('./hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

// #4796 — capture the options the App passes into useVoiceInput so we can
// assert the store's `inputSettings.voiceInputMode` is threaded through.
// This closes audit Tester #2 (the wiring chain had zero test coverage —
// a store-selector typo or stale-closure bug would have silently broken
// the user-facing setting with green CI).
const voiceInputModeSpy = vi.fn<(opts: { mode?: 'continuous' | 'auto-pause' } | undefined) => void>()
vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: (opts?: { mode?: 'continuous' | 'auto-pause' }) => {
    voiceInputModeSpy(opts)
    return {
      isRecording: false,
      transcript: '',
      error: null,
      isAvailable: false,
      engine: 'none' as const,
      start: vi.fn(),
      stop: vi.fn(),
    }
  },
}))

// #4673 — control the clipboard helper per-test so we can assert that the
// "Copied!" check mark only fires when the helper actually wrote. Default
// to a successful write so the unrelated render-smoke tests stay green.
// #4629 — also expose an `addServerErrorMock` so the failure-path test
// can assert the dashboard surfaces a visible toast when the clipboard
// write fails (the original bug was a silent no-op + misleading
// "Copied!" tooltip). Both are declared via `vi.hoisted()` because
// `vi.mock()` factories are hoisted to the top of the file before any
// top-level `const`, so a plain const would hit a TDZ ReferenceError.
const { clipboardWriteTextMock, addServerErrorMock, requestSessionPrStatusMock } = vi.hoisted(() => ({
  clipboardWriteTextMock: vi.fn<(text: string) => Promise<boolean>>(() => Promise.resolve(true)),
  addServerErrorMock: vi.fn<(message: string, action?: unknown, severity?: unknown) => void>(),
  // #7344 — shared with the store mock below so the auto-pull effect's tests can
  // assert on it. Same TDZ reason as the two above.
  requestSessionPrStatusMock: vi.fn<(sessionId?: string) => boolean>(),
}))
vi.mock('./utils/clipboard', () => ({
  writeText: (text: string) => clipboardWriteTextMock(text),
}))

// #3608: capture the `onRestart` prop the App passes into StdinDisabledBanner
// so the no-op-guard test can invoke the recovery handler directly with a
// missing id (the real banner short-circuits its own render when the active
// id has no matching session, hiding the button — but we still want to
// exercise the handler-level `if (!session) return` guard).
let capturedOnRestart: ((sessionId: string) => void) | null = null

// #4305 — Chat and Output are now ALWAYS mounted (display:none toggle
// instead of conditional render) so user-set expand state on tool
// groups + chat scroll position survive a tab switch. That means
// `MultiTerminalView` mounts even in tests where `viewMode === 'chat'`,
// which previously hid it behind a conditional. xterm.js's real
// `Terminal.open()` (via `TerminalView`) calls `matchMedia` and other
// JSDOM-incompatible browser APIs and would throw on every test. A
// shallow stub keeps the App tests focused on App behaviour while
// MultiTerminalView's own tests cover its production wiring.
// #9234: counts stub mounts so a test can prove a session switch does not
// unmount/remount the terminal subtree.
let multiTerminalMountCount = 0
// #8312: the props App hands the terminal view, so a test can drive "Send to agent"
// the way the real view would (the view itself is covered by its own test file).
let terminalViewProps: {
  onSendSelection?: (args: { sourceSessionId: string; targetSessionId: string; selection: string; terminalName: string }) => { ok: true } | { ok: false; reason: string }
  registerSendSelection?: (run: (() => boolean) | null) => void
} | null = null
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: (props: { className?: string; visible?: boolean; onSendSelection?: NonNullable<typeof terminalViewProps>['onSendSelection']; registerSendSelection?: NonNullable<typeof terminalViewProps>['registerSendSelection'] }) => {
    terminalViewProps = props
    useEffect(() => {
      multiTerminalMountCount++
    }, [])
    return (
      <div
        data-testid="multi-terminal-view-mock"
        className={props.className}
        data-visible={String(props.visible)}
      />
    )
  },
}))

// #4685 — PermissionPrompt reads `availableProviders` and calls
// `isRuleEligibleProvider`, both of which need a richer store mock than the
// App smoke harness provides. The #4685 gate tests below mount a permission
// message (requestId + expiresAt + !answered) which would otherwise drive
// the real PermissionPrompt to crash on the missing helper. Stub it here so
// the gate tests stay focused on App-level derivation; PermissionPrompt has
// its own dedicated suite in PermissionPrompt.test.tsx.
vi.mock('./components/PermissionPrompt', () => ({
  PermissionPrompt: (props: { requestId: string; tool: string }) => (
    <div data-testid={`permission-prompt-mock-${props.requestId}`} data-tool={props.tool} />
  ),
}))

// #4695 / #5062 — CreateSessionModal pulls multiple store-callback selectors
// (setDirectoryListingCallback / requestDirectoryListing / …) that the
// App-test store mock doesn't enumerate. Stubbing the modal lets the
// New Session overflow-menu click assertion verify the `open` prop transition
// without dragging in directory-browser store wiring. Production
// behaviour is exercised by the CreateSessionModal*.test.tsx suites.
const createSessionModalData = vi.hoisted(() => ({
  current: { name: 'New Session', cwd: '/tmp/new' } as CreateSessionData,
}))
vi.mock('./components/CreateSessionModal', () => ({
  // #5218 — expose an `onCreate` seam so create-flow tests can drive the
  // confirm path (App.handleCreateSession) without dragging in the real
  // modal's directory-browser / store wiring. Existing tests only assert the
  // `open` transition via `create-session-modal-mock`, so the extra confirm
  // button is inert for them.
  CreateSessionModal: (props: {
    open: boolean
    onCreate?: (data: CreateSessionData) => void
    // #6301 — surface the create spinner + retryable error so the
    // #6285 App-layer branches (create-confirm effect / not-sent
    // else-branch) are directly assertable from the modal's DOM.
    isCreating?: boolean
    serverError?: string
    onClearError?: () => void
    onClose?: () => void
    initialCwd?: string
  }) =>
    props.open ? (
      <div data-testid="create-session-modal-mock" data-cwd={props.initialCwd}>
        <button type="button" data-testid="create-session-modal-cancel" onClick={props.onClose} />
        <button type="button" data-testid="create-session-modal-edit" onClick={props.onClearError} />
        <button
          type="button"
          data-testid="create-session-modal-confirm"
          onClick={() => props.onCreate?.(createSessionModalData.current)}
        />
        {props.isCreating ? <div data-testid="create-session-modal-creating" /> : null}
        {props.serverError ? (
          <div data-testid="create-session-modal-error">{props.serverError}</div>
        ) : null}
      </div>
    ) : null,
}))

// #7535 — intercept the OS notification DISPATCH so the tests below can hold on
// to the `onClick` the card carries and fire it later, which is exactly what an
// operator does: the notification is only sent while the window is UNfocused,
// so the click arrives minutes after the id was captured. The rest of the
// module is passed through — `useNotificationPermission` /
// `usePermissionNotification` read `getNotificationPermission` and
// `refreshNotificationPermission` from it, and stubbing those would change
// unrelated cases in this file.
const { sendNativeNotificationMock } = vi.hoisted(() => ({
  sendNativeNotificationMock: vi.fn<(title: string, options?: { onClick?: () => void }) => boolean>(
    () => true,
  ),
}))
vi.mock('./utils/native-notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/native-notifications')>()),
  sendNativeNotification: (title: string, options?: { onClick?: () => void }) =>
    sendNativeNotificationMock(title, options),
}))

// #6763 — the desktop Ctrl+V image shortcut reads the OS clipboard through Tauri;
// tests supply the image (null by default, which is also what the real reader
// returns outside Tauri).
const { readClipboardImageMock } = vi.hoisted(() => ({
  readClipboardImageMock: vi.fn<() => Promise<{ base64: string; mediaType: 'image/png'; name: string } | null>>(() => Promise.resolve(null)),
}))
vi.mock('./utils/clipboard-image', () => ({
  readClipboardImage: () => readClipboardImageMock(),
}))

// #8385 — the image-paste path decodes and re-encodes through a canvas, which JSDOM
// does not implement. Stub only that step; everything downstream (App's
// appendImageAttachments, the attachment state, the unsaved-work probe) is real.
vi.mock('./utils/image-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/image-utils')>()),
  processImageFiles: async (files: File[]) => ({
    accepted: [{ type: 'image' as const, mediaType: 'image/png', data: 'AAAA', name: files[0]?.name ?? 'shot.png' }],
    rejected: [],
  }),
}))

vi.mock('./components/StdinDisabledBanner', async importOriginal => {
  const { StdinDisabledBanner } = await importOriginal<typeof import('./components/StdinDisabledBanner')>()
  return {
    StdinDisabledBanner: (props: React.ComponentProps<typeof StdinDisabledBanner>) => {
      capturedOnRestart = props.onRestart
      return <StdinDisabledBanner {...props} />
    },
  }
})

import { UNTAGGED_MODELS_PROVIDER, getWsCloseMessage, WS_CLOSE_CREDENTIAL_INVALID, getHealthCheckErrorMessage } from '@chroxy/store-core'
import { App } from './App'
import { EMPTY_HINT_SETTLE_MS } from './components/ChatView'
import { SESSION_PR_STATUS_AUTO_PULL_MAX_AGE_MS } from './components/SessionCiChip'
import { createShortcutRegistry } from './shortcuts/registry'
import { DEFAULT_SHORTCUTS } from './shortcuts/defaults'
import { __setSharedRegistryForTesting } from './shortcuts/useShortcutRegistry'
import { persistSidebarRepoNames, persistSplitMode } from './store/persistence'

// Mutable state override — tests can change this before rendering
let stateOverrides: Record<string, unknown> = {}
// #9706 — whether the mocked store's retryConnection has somewhere to reconnect to.

// Mock the store module — return default state merged with overrides
const recoverySubscriptions = vi.hoisted(() => new Set<(state: any) => void>())
// #9706 — every selector App passed to the store hook, so a test can prove App subscribes to one.
const selectorsUsed = vi.hoisted(() => new Set<unknown>())
vi.mock('./store/connection', async () => {
  const { useStore } = await import('zustand')
  const baseState = {
    connectionPhase: 'disconnected',
    sessions: [],
    activeSessionId: null,
    sessionStates: {} as Record<string, unknown>,
    messages: [] as unknown[],
    viewMode: 'chat',
    availableProviders: [],
    // #7728 — rosters are keyed by the provider that broadcast them.
    modelsByProvider: {},
    permissionModesByProvider: {},
    serverErrors: [],
    createFailures: [],
    createConfirmedSessions: {},
    setDialogCreateId: vi.fn(),
    connectionRetryCount: 0,
    terminalRawBuffer: '',
    // #5206 — mirror the real default (session-close confirmation on).
    confirmSessionClose: true,
    getActiveSessionState: () => ({
      messages: [],
      streamingMessageId: null,
      activeModel: null,
      permissionMode: null,
      contextUsage: null,
      sessionCost: null,
      isIdle: true,
      activeAgents: [],
      isPlanPending: false,
    }),
    connect: vi.fn(),
    sendInput: vi.fn(),
    // #6295 — queued-send notice path. App.handleSend surfaces a transient
    // info notification when sendInput falls through to the offline queue.
    addInfoNotification: vi.fn(),
    sendInterrupt: vi.fn(),
    pendingInterruptConfirm: null,
    dismissInterruptConfirm: vi.fn(),
    sendPermissionResponse: vi.fn(),
    sendUserQuestionResponse: vi.fn(),
    markPromptAnswered: vi.fn(),
    switchSession: vi.fn(),
    destroySession: vi.fn(),
    renameSession: vi.fn(),
    createSession: vi.fn(() => true),
    setViewMode: vi.fn(),
    setModel: vi.fn(),
    setPermissionMode: vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' })),
    dismissServerError: vi.fn(),
    // #4629 — surfaced when the clipboard write fails so the user sees a
    // visible error instead of a silent no-op. Backed by the top-level
    // `addServerErrorMock` so tests can assert on the call args directly.
    addServerError: addServerErrorMock,
    dismissSessionNotification: vi.fn(),
    // #4890 — Slack-style intervention notifications widget read/unread
    // actions wired through the store. The widget consumes these
    // selectors at render time so the mock state needs them present.
    markSessionNotificationRead: vi.fn(),
    markAllSessionNotificationsRead: vi.fn(),
    markPromptAnsweredByRequestId: vi.fn(),
    sessionNotifications: [],
    setTerminalWriteCallback: vi.fn(),
    filePickerFiles: null,
    slashCommands: [],
    fetchFileList: vi.fn(),
    fetchSlashCommands: vi.fn(),
    defaultProvider: 'claude-sdk',
    inputSettings: { chatEnterToSend: true, terminalEnterToSend: false, voiceInputMode: 'continuous' },
    updateInputSettings: vi.fn(),
    conversationHistory: [],
    fetchConversationHistory: vi.fn(),
    resumeConversation: vi.fn(),
    // #6863 — read-only transcript viewer store slice + actions. Mirror the
    // real store's idle default so App/AppModals render without crashing.
    transcriptViewer: { conversationId: null, status: 'idle', messages: [], error: null },
    requestConversationTranscript: vi.fn(),
    closeTranscriptViewer: vi.fn(),
    connectedClients: [],
    // #5510 — pairing-approval primitive: host-level pending pair-request banner
    // slice + actions. Mirror the real store defaults so App renders the
    // (empty) PendingPairRequests banner without crashing on `.length`.
    pendingPairRequests: [],
    approvePairRequest: vi.fn(),
    denyPairRequest: vi.fn(),
    serverRegistry: [],
    activeServerId: null,
    addServer: vi.fn(),
    removeServer: vi.fn(),
    switchServer: vi.fn(),
    connectToServer: vi.fn(),
    updateServer: vi.fn(),
    // #5543 — Control Room auto-fetch: ControlRoomView's mount effect reads the
    // three snapshot/loading slices and calls the matching request action when
    // the active tab is stale and the WS is connected. Mirror the real store so
    // the effect doesn't crash on a missing action when CR tests run connected.
    hostStatus: null,
    runnerStatus: null,
    integrationStatus: null,
    hostStatusLoading: false,
    runnerStatusLoading: false,
    integrationStatusLoading: false,
    requestHostStatus: vi.fn(),
    requestRunnerStatus: vi.fn(),
    requestIntegrationStatus: vi.fn(),
    // #5998 — the App-level view-mode effect opts a PTY-backed session into the
    // live terminal mirror and forces the view-mode for terminal-only / non-PTY
    // providers. The base mock exposes the two mirror actions + the
    // serverCapabilities slice the effect (and the "New Shell" gate) read, so the
    // effect's selectors don't crash on a missing action when these tests run.
    subscribeTerminalMirror: vi.fn(),
    unsubscribeTerminalMirror: vi.fn(),
    serverCapabilities: null,
    // #7344 — the App-level effect pulls the session's PR/CI status once per
    // (session, connection) for the header chip. The base mock exposes the
    // action plus its two session-keyed slices so the effect's selectors don't
    // crash on a partial store shape. Hoisted (not an inline vi.fn()) so the
    // effect's own tests can assert it was called — deleting that effect used to
    // leave the whole suite green.
    requestSessionPrStatus: requestSessionPrStatusMock,
    sessionPrStatus: {},
    sessionPrStatusLoading: {},
  }
  let lastOverrides: any = null
  let cachedState: any
  const getState = () => {
    if (lastOverrides !== stateOverrides) { lastOverrides = stateOverrides; cachedState = { ...baseState, ...stateOverrides } }
    return cachedState
  }
  const subscribe = vi.fn((cb) => { recoverySubscriptions.add(cb); return () => recoverySubscriptions.delete(cb) })
  const api = { getState, getInitialState: getState, subscribe }
  const useConnectionStore = (selector?: any) => { const state = useStore(api); if (selector) selectorsUsed.add(selector); return selector ? selector(state) : state }
  useConnectionStore.getState = getState
  useConnectionStore.subscribe = subscribe
  // #6287 — useChatKeyboard (mounted by App) calls these rule-eligibility helpers
  // at render to decide whether the permission shortcut offers allow-for-session.
  // Stub them false in the smoke harness (real coverage lives in
  // useChatKeyboard.test.tsx + PermissionPrompt.test.tsx).
  const selectHasRetryTarget = (s: any) => s.noRetryTarget !== true
  return {
    useConnectionStore,
    isRuleEligibleTool: () => false,
    isRuleEligibleProvider: () => false,
    // #9706 — reads the mocked state, as the real selector reads the store's.
    selectHasRetryTarget,
  }
})

// Mock zustand/react/shallow — just pass through the selector
vi.mock('zustand/react/shallow', () => ({
  useShallow: (fn: unknown) => fn,
}))

beforeEach(() => {
  createSessionModalData.current = { name: 'New Session', cwd: '/tmp/new' }
  recoverySubscriptions.clear()
  stateOverrides = {}
  capturedOnRestart = null
  // #7344 — reset so each case only sees the auto-pull it triggered.
  requestSessionPrStatusMock.mockReset()
  // #4673 — reset the clipboard mock between tests so per-case rejection
  // overrides don't bleed through.
  clipboardWriteTextMock.mockReset()
  clipboardWriteTextMock.mockResolvedValue(true)
  // #4629 — reset between cases so the failure-path test only sees the
  // calls it triggered.
  addServerErrorMock.mockReset()
  // #4432 — reset the shared shortcut registry so per-test rebinds
  // don't bleed between cases. The registry persists overrides to
  // localStorage; clearing the key keeps loadOverrides() returning {}.
  try { localStorage.removeItem('chroxy_persist_shortcut_overrides_v1') } catch { /* jsdom always provides localStorage */ }
  __setSharedRegistryForTesting(createShortcutRegistry(DEFAULT_SHORTCUTS))
  // #4796 — reset between cases so per-test mode assertions only see the
  // current render's invocations.
  voiceInputModeSpy.mockReset()
  // #7535 — each case only sees the notification IT armed.
  sendNativeNotificationMock.mockClear()
})

afterEach(cleanup)

describe('App', () => {
  it('renders without crashing in disconnected state', () => {
    const { container } = render(<App />)
    expect(container.querySelector('#app')).toBeInTheDocument()
  })

  it('renders the input bar when disconnected', () => {
    render(<App />)
    expect(screen.getByTestId('input-bar')).toBeInTheDocument()
  })

  it('does not show reconnect banner when disconnected (not reconnecting)', () => {
    render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).not.toBeInTheDocument()
  })

  // #8268 — the wiring from the store into the banners and the unsaved-work probe.
  it('shows "retrying in Ns" and no attempt counter for an uncapped reconnect', () => {
    stateOverrides = { connectionPhase: 'reconnecting', reconnectUncapped: true, reconnectRetryAt: Date.now() + 8_000, connectionRetryCount: 30 }
    render(<App />)
    const text = screen.getByTestId('reconnect-banner').textContent ?? ''
    expect(text).toMatch(/retrying in \d+s/)
    expect(text).not.toContain('attempt')
  })

  it('keeps the attempt counter for a capped reconnect', () => {
    stateOverrides = { connectionPhase: 'reconnecting', reconnectUncapped: false, connectionRetryCount: 2 }
    render(<App />)
    expect(screen.getByTestId('reconnect-banner').textContent).toContain('attempt 2/5')
  })

  it('shows the persistent "Chroxy was updated" banner and the client version when the page is stale', () => {
    stateOverrides = {
      connectionPhase: 'connected', sessions: [], serverVersion: '99.0.0',
      staleBundle: { clientVersion: '0.11.4', clientBuildId: 'a', serverVersion: '99.0.0', serverBuildId: 'b' },
    }
    render(<App />)
    expect(screen.getByTestId('stale-bundle-banner')).toBeInTheDocument()
    expect(screen.getByTestId('client-version-badge')).toBeInTheDocument()
  })

  it('shows neither for a current page', () => {
    stateOverrides = { connectionPhase: 'connected', sessions: [], staleBundle: null }
    render(<App />)
    expect(screen.queryByTestId('stale-bundle-banner')).not.toBeInTheDocument()
  })

  // #8268 — App feeds its own refs and attachment state to the unsaved-work check the
  // stale-bundle auto-reload consults. composerHasUnsavedWork has the per-branch unit
  // tests; these pin that App passes the right data into it. In each, the visible
  // textarea is EMPTY at the moment of the check, so the DOM scan cannot be what
  // answers, and the ref is the only thing that knows.
  describe('the composer feeds the unsaved-work check (#8268)', () => {
    const mk = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null })
    const two = { connectionPhase: 'connected', sessions: [mk('s1'), mk('s2')] }

    it('is false for a clean composer', async () => {
      const { hasUnsavedWork } = await import('./utils/unsaved-work')
      stateOverrides = { ...two, activeSessionId: 's1' }
      render(<App />)
      expect(hasUnsavedWork()).toBe(false)
    })

    it('a draft for a session that is not the visible tab counts', async () => {
      const { hasUnsavedWork } = await import('./utils/unsaved-work')
      stateOverrides = { ...two, activeSessionId: 's1' }
      const { rerender } = render(<App />)
      fireEvent.change(screen.getByRole('textbox', { name: /message input/i }), { target: { value: 'unsent thought' } })
      stateOverrides = { ...two, activeSessionId: 's2' }
      rerender(<App />)
      expect((screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement).value).toBe('')
      expect(hasUnsavedWork()).toBe(true)
    })

    // #8385 — App passes `fileAttachments` / `imageAttachments` into
    // composerHasUnsavedWork. The unit tests cover each clause of that function; these
    // two pin the WIRING, so replacing either argument with `[]` goes red. The textarea
    // is empty when checked, so the DOM scan cannot be what answers.
    it('a staged file attachment counts (and blocks the auto-reload)', async () => {
      const { hasUnsavedWork } = await import('./utils/unsaved-work')
      stateOverrides = { ...two, activeSessionId: 's1', filePickerFiles: [{ path: 'src/index.ts', size: 10 }] }
      render(<App />)
      const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
      fireEvent.change(box, { target: { value: '@' } })
      fireEvent.click(await screen.findByRole('option', { name: /src\/index\.ts/ }))
      fireEvent.change(box, { target: { value: '' } })
      expect(box.value).toBe('')
      expect(hasUnsavedWork()).toBe(true)
    })

    it('a staged image attachment counts (and blocks the auto-reload)', async () => {
      const { hasUnsavedWork } = await import('./utils/unsaved-work')
      stateOverrides = { ...two, activeSessionId: 's1' }
      render(<App />)
      const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
      const png = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
      fireEvent.paste(box, { clipboardData: { getData: () => '', items: [], files: [png] } })
      await screen.findByTestId('image-thumbnails')
      expect(box.value).toBe('')
      expect(hasUnsavedWork()).toBe(true)
    })

    it('a pasted-text chip counts even after its marker was deleted from the textarea', async () => {
      const { hasUnsavedWork } = await import('./utils/unsaved-work')
      stateOverrides = { ...two, activeSessionId: 's1' }
      render(<App />)
      const box = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.paste(box, { clipboardData: { getData: (t: string) => (t === 'text/plain' ? 'line\n'.repeat(50) : ''), items: [], files: [] } })
      fireEvent.change(box, { target: { value: '' } })
      expect((box as HTMLTextAreaElement).value).toBe('')
      expect(hasUnsavedWork()).toBe(true)
    })
  })

  it('shows welcome screen when connected with no sessions', () => {
    stateOverrides = { connectionPhase: 'connected', sessions: [] }
    render(<App />)
    expect(screen.getByTestId('welcome-screen')).toBeInTheDocument()
    expect(screen.queryByTestId('input-bar')).not.toBeInTheDocument()
  })

  it('hides welcome screen when sessions exist', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }
    render(<App />)
    expect(screen.queryByTestId('welcome-screen')).not.toBeInTheDocument()
    expect(screen.getByTestId('input-bar')).toBeInTheDocument()
  })

  // #7344 — the auto-pull that makes the header CI chip appear without a click.
  // Deleting the effect entirely used to leave all 116 App tests green, so these
  // two pin both directions.
  describe('session PR/CI status auto-pull (#7344)', () => {
    const connectedWithSession = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    it('requests the active session\'s PR/CI status once connected', () => {
      stateOverrides = connectedWithSession
      render(<App />)
      // The second arg is the auto-pull freshness window — asserted explicitly,
      // because passing NO window here would turn every tab switch back into a
      // git + `gh pr list` spawn (the Copilot review finding).
      expect(requestSessionPrStatusMock).toHaveBeenCalledWith('s1', SESSION_PR_STATUS_AUTO_PULL_MAX_AGE_MS)
    })

    it('does NOT request it while disconnected', () => {
      // The negative half: without this, an effect that fired unconditionally
      // would satisfy the assertion above and spam a dead socket.
      stateOverrides = { ...connectedWithSession, connectionPhase: 'disconnected' }
      render(<App />)
      expect(requestSessionPrStatusMock).not.toHaveBeenCalled()
    })

    it('does NOT request it when there is no active session', () => {
      stateOverrides = { connectionPhase: 'connected', sessions: [], activeSessionId: null }
      render(<App />)
      expect(requestSessionPrStatusMock).not.toHaveBeenCalled()
    })
  })

  it('opens shortcut help when ? is pressed', () => {
    render(<App />)
    expect(screen.queryByText('Keyboard Shortcuts')).not.toBeInTheDocument()

    fireEvent.keyDown(window, { key: '?' })
    expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument()
  })

  it('reveals the counted decision when the pending badge is clicked (#9901)', () => {
    const decision = { id: 'decision:session', kind: 'decision', status: 'blocked', label: 'Choose a target', startedAt: 1 }
    const activity = { bySession: { s1: { byId: { [decision.id]: decision }, order: [decision.id] } } }
    const switchSession = vi.fn(() => true)
    stateOverrides = { connectionPhase: 'connected', sessions: [{ sessionId: 's1', name: 'Review', cwd: '/tmp', isBusy: false }], activeSessionId: 's1', activity, switchSession }
    const { rerender } = render(<App />)
    expect(screen.queryByText('Choose a target')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('pending-permission-total'))
    expect(switchSession).toHaveBeenCalledWith('s1')
    expect(screen.getByText('Choose a target')).toBeVisible()

    stateOverrides = { ...stateOverrides, activity: { bySession: {} } }
    rerender(<App />)
    expect(screen.queryByTestId('pending-permission-total')).not.toBeInTheDocument()
    expect(screen.queryByText('Choose a target')).not.toBeInTheDocument()
  })

  it('switches to the chat with a pending permission in a background tab (#9901)', () => {
    const switchSession = vi.fn(() => true)
    const setViewMode = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        { sessionId: 's1', name: 'Current', cwd: '/tmp', isBusy: false },
        { sessionId: 's2', name: 'Waiting', cwd: '/tmp', isBusy: false },
      ],
      activeSessionId: 's1',
      sessionStates: { s2: { activeAgents: [], messages: [{
        id: 'permission-1', type: 'prompt', content: 'Allow the operation?', requestId: 'req-1', expiresAt: Date.now() + 60_000,
      }] } },
      switchSession,
      setViewMode,
    }
    render(<App />)
    fireEvent.click(screen.getByTestId('pending-permission-total'))
    expect(switchSession).toHaveBeenCalledExactlyOnceWith('s2')
    expect(setViewMode).toHaveBeenCalledWith('chat')
  })

  it('lists the permission shortcuts in the help modal with platform-aware modifier (#2872, #2883)', () => {
    // jsdom's default userAgent does not match Mac — the modal should render
    // Ctrl+Y / Ctrl+Shift+Y instead of Cmd+...
    render(<App />)
    fireEvent.keyDown(window, { key: '?' })

    expect(screen.getByText('Ctrl+Y')).toBeInTheDocument()
    expect(screen.getByText('Allow current permission prompt')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+Shift+Y')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Allow current permission prompt for this session (rule-eligible tools)',
      ),
    ).toBeInTheDocument()
    // No `Cmd+...` label should remain on non-Mac platforms.
    expect(screen.queryByText('Cmd+Y')).not.toBeInTheDocument()
    expect(screen.queryByText('Cmd+Shift+Y')).not.toBeInTheDocument()
  })

  it('swaps Cmd for Ctrl across all shortcut rows on non-Mac platforms (#2883)', () => {
    render(<App />)
    fireEvent.keyDown(window, { key: '?' })

    // Spot-check entries that previously rendered as Cmd+... so a regression
    // which only rewrites Cmd+Y would still fail here.
    expect(screen.getByText('Ctrl+K')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+N')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+Enter')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+Shift+D')).toBeInTheDocument()
    expect(screen.queryByText('Cmd+K')).not.toBeInTheDocument()
    expect(screen.queryByText('Cmd+Enter')).not.toBeInTheDocument()
  })

  // #4941 — the sidebar drag-to-reorder shortcut was previously invisible
  // anywhere outside the source code. After landing the discoverability
  // follow-up, opening the `?` cheat sheet shows the two reorder entries
  // alongside their descriptions and a dedicated "Sidebar" section
  // heading, so users can find them.
  it('lists the sidebar reorder shortcuts in the cheat sheet under a Sidebar section (#4941)', () => {
    render(<App />)
    fireEvent.keyDown(window, { key: '?' })

    expect(screen.getByText('Alt+ArrowUp')).toBeInTheDocument()
    expect(screen.getByText('Alt+ArrowDown')).toBeInTheDocument()
    expect(screen.getByText('Move sidebar row up (when focused)')).toBeInTheDocument()
    expect(screen.getByText('Move sidebar row down (when focused)')).toBeInTheDocument()
    // Confirm the entries render under the new "Sidebar" group (h3),
    // not folded into another section.
    expect(screen.getByRole('heading', { level: 3, name: 'Sidebar' })).toBeInTheDocument()
  })

  // #4432 — the cheat sheet's tab-switch row used to be derived from
  // session.switch.1's binding alone, then string-replaced "1$" with
  // "1-9". When the other eight bindings still pointed at their
  // defaults, a rebind of just session.switch.1 to "Cmd+Q" produced a
  // misleading "Ctrl+Q-9" / "Cmd+Q-9" row that didn't describe any
  // real binding. The fix detects divergence and falls back to nine
  // individual rows when the bindings aren't aligned.
  describe('cheat sheet tab-switch divergence (#4432)', () => {
    it('renders a single collapsed Ctrl+1-9 row when all nine bindings are at their defaults', () => {
      render(<App />)
      fireEvent.keyDown(window, { key: '?' })

      // Default case: single collapsed row, no per-digit rows.
      expect(screen.getByText('Ctrl+1-9')).toBeInTheDocument()
      expect(screen.getByText('Switch to tab by number')).toBeInTheDocument()
      // None of the individual per-digit labels or descriptions
      // should appear — they're folded into the collapsed row.
      expect(screen.queryByText('Ctrl+1')).not.toBeInTheDocument()
      expect(screen.queryByText('Ctrl+2')).not.toBeInTheDocument()
      expect(screen.queryByText('Ctrl+9')).not.toBeInTheDocument()
      expect(screen.queryByText('Switch to tab 1')).not.toBeInTheDocument()
      expect(screen.queryByText('Switch to tab 9')).not.toBeInTheDocument()
    })

    it('splits into nine individual rows when only session.switch.1 is rebound to Cmd+Q', () => {
      // Install a fresh registry, then rebind session.switch.1 to
      // something that diverges from the digit pattern. The other
      // eight entries stay at their cmd+N defaults, so the cheat
      // sheet must NOT collapse into a single misleading row.
      const registry = createShortcutRegistry(DEFAULT_SHORTCUTS)
      registry.setBinding('session.switch.1', 'cmd+q')
      __setSharedRegistryForTesting(registry)

      render(<App />)
      fireEvent.keyDown(window, { key: '?' })

      // No collapsed row — the misleading "Ctrl+Q-9" label must NOT
      // appear, and neither should "Switch to tab by number".
      expect(screen.queryByText('Ctrl+Q-9')).not.toBeInTheDocument()
      expect(screen.queryByText('Switch to tab by number')).not.toBeInTheDocument()
      // Also guard against the original buggy "Ctrl+1-9" label
      // appearing alongside a rebound entry 1.
      expect(screen.queryByText('Ctrl+1-9')).not.toBeInTheDocument()

      // The nine entries each render with their own keys and
      // description. Entry 1 reflects the rebind; 2..9 reflect the
      // defaults.
      expect(screen.getByText('Ctrl+Q')).toBeInTheDocument()
      expect(screen.getByText('Switch to tab 1')).toBeInTheDocument()
      for (let n = 2; n <= 9; n += 1) {
        expect(screen.getByText(`Ctrl+${n}`)).toBeInTheDocument()
        expect(screen.getByText(`Switch to tab ${n}`)).toBeInTheDocument()
      }
    })
  })

  it('does not open shortcut help when ? is typed in an input', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }
    render(<App />)
    const textarea = screen.getByRole('textbox', { name: /message input/i })

    fireEvent.keyDown(textarea, { key: '?' })
    expect(screen.queryByText('Keyboard Shortcuts')).not.toBeInTheDocument()
  })

  it('does not open shortcut help when another modal overlay is open', () => {
    render(<App />)
    // Simulate another modal overlay being open
    const overlay = document.createElement('div')
    overlay.setAttribute('data-modal-overlay', '')
    overlay.classList.add('other-modal')
    document.body.appendChild(overlay)

    try {
      fireEvent.keyDown(window, { key: '?' })
      expect(screen.queryByText('Keyboard Shortcuts')).not.toBeInTheDocument()
    } finally {
      overlay.remove()
    }
  })

  it('prevents Backspace from navigating when target is not an input', () => {
    render(<App />)
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
    const spy = vi.spyOn(event, 'preventDefault')
    window.dispatchEvent(event)
    expect(spy).toHaveBeenCalled()
  })

  it('allows Backspace inside a textarea', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }
    render(<App />)
    const textarea = screen.getByRole('textbox', { name: /message input/i })
    const event = fireEvent.keyDown(textarea, { key: 'Backspace' })
    // fireEvent returns false if preventDefault was called; true means it was not prevented
    expect(event).toBe(true)
  })

  // ── #4412: migrated shortcuts fire through the registry-driven
  // dispatch table. Each test pins one branch end-to-end: a real
  // keydown event reaches the App handler, the registry matches it
  // to the id, the dispatch arm calls the right store action /
  // setter. We assert on the observable side-effect (store action
  // spy, modal text, or rendered state) rather than poking React
  // internals.
  describe('registry-driven shortcut dispatch (#4412)', () => {
    const oneSession = [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }]
    const twoSessions = [
      { sessionId: 's1', name: 'One', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      { sessionId: 's2', name: 'Two', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
    ]

    it('Cmd+. dispatches session.interrupt', () => {
      const sendInterrupt = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', sendInterrupt }
      render(<App />)
      fireEvent.keyDown(window, { key: '.', metaKey: true })
      expect(sendInterrupt).toHaveBeenCalled()
    })

    it('Cmd+Shift+D toggles between chat and terminal view', () => {
      const setViewMode = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', setViewMode, viewMode: 'chat' }
      render(<App />)
      fireEvent.keyDown(window, { key: 'd', metaKey: true, shiftKey: true })
      expect(setViewMode).toHaveBeenCalledWith('terminal')
    })

    it('Cmd+2 switches to the second session', () => {
      const switchSession = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', switchSession }
      render(<App />)
      fireEvent.keyDown(window, { key: '2', metaKey: true })
      expect(switchSession).toHaveBeenCalledWith('s2')
    })

    it('Cmd+1 with no sessions does NOT call switchSession (no preventDefault, OS gets the key)', () => {
      const switchSession = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: [], activeSessionId: null, switchSession }
      render(<App />)
      fireEvent.keyDown(window, { key: '1', metaKey: true })
      expect(switchSession).not.toHaveBeenCalled()
    })

    it('Cmd+Shift+] (next tab) wraps from last back to first', () => {
      const switchSession = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's2', switchSession }
      render(<App />)
      fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true })
      expect(switchSession).toHaveBeenCalledWith('s1')
    })

    it('Cmd+Shift+[ (prev tab) wraps from first back to last', () => {
      const switchSession = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', switchSession }
      render(<App />)
      fireEvent.keyDown(window, { key: '[', metaKey: true, shiftKey: true })
      expect(switchSession).toHaveBeenCalledWith('s2')
    })

    // #8084 — Shift+Tab used to be the default binding for
    // `session.togglePlanMode`, which broke reverse focus navigation for
    // every focusable control outside a text input (WCAG 2.1.1 / 2.4.3) and
    // silently flipped plan mode. Shift+Tab is no longer bound to anything:
    // it must reach the browser's native focus traversal untouched.
    //
    // jsdom does not implement native focus traversal (there is no "move
    // focus to the previous focusable element" to assert on), so the honest
    // test here is the one the issue calls for: dispatch Shift+Tab on a
    // focused NON-text-input control and assert (a) the plan toggle was not
    // invoked and (b) the event was not defaultPrevented — i.e. the
    // dashboard got out of the browser's way. Whether focus actually lands
    // on the previous control needs a live check in a real browser (see the
    // PR's "Needs live check" note).
    it('Shift+Tab does NOT toggle plan mode and is NOT prevented on a focused non-text-input control (#8084)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', setPermissionMode, permissionMode: 'approve' }
      render(<App />)
      const button = screen.getByTestId('header-overflow-trigger')
      button.focus()
      const notPrevented = fireEvent.keyDown(button, { key: 'Tab', shiftKey: true })
      // fireEvent's return value is `true` when preventDefault was NOT called.
      expect(notPrevented, 'Shift+Tab must not be defaultPrevented outside a text input').toBe(true)
      expect(setPermissionMode).not.toHaveBeenCalled()
    })

    it('Shift+Tab does NOT toggle plan mode while focus is in the textarea either (native reverse-tab still applies)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', setPermissionMode, permissionMode: 'approve' }
      render(<App />)
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      const notPrevented = fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true })
      expect(notPrevented).toBe(true)
      expect(setPermissionMode).not.toHaveBeenCalled()
    })

    it('Shift+Alt+P (the new default binding) cycles the permission mode when focus is outside a text input (#6761)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = {
        connectionPhase: 'connected', sessions: [{ ...oneSession[0]!, provider: 'claude-sdk' }], activeSessionId: 's1', setPermissionMode, permissionMode: 'approve',
        permissionModesByProvider: { 'claude-sdk': [{ id: 'approve', label: 'Approve' }, { id: 'plan', label: 'Plan' }] },
      }
      render(<App />)
      fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
      expect(setPermissionMode).toHaveBeenCalledWith('plan')
    })

    it('Shift+Alt+P does NOT toggle plan mode while focus is in the textarea (disabledInTextInput)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', setPermissionMode, permissionMode: 'approve' }
      render(<App />)
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.keyDown(textarea, { key: 'p', altKey: true, shiftKey: true })
      expect(setPermissionMode).not.toHaveBeenCalled()
    })

    it('Cmd+Shift+P (VSCode palette alias) opens the command palette', () => {
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1' }
      render(<App />)
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'p', metaKey: true, shiftKey: true })
      expect(screen.getByTestId('command-palette')).toBeInTheDocument()
    })

    it('Cmd+W does NOT close the only tab (lets the desktop window-close path take over)', () => {
      const destroySession = vi.fn()
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', destroySession }
      render(<App />)
      fireEvent.keyDown(window, { key: 'w', metaKey: true })
      expect(destroySession).not.toHaveBeenCalled()
    })

    describe('#8703 early-interrupt confirmation dialog', () => {
      it('renders nothing while no interrupt is pending', () => {
        stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1' }
        render(<App />)
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
      })

      it('shows the dialog when sendInterrupt parked a target, and Stop turn re-sends it confirmed for THAT session', () => {
        const sendInterrupt = vi.fn()
        const dismissInterruptConfirm = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', sendInterrupt, dismissInterruptConfirm, pendingInterruptConfirm: { sessionId: 's-target' } }
        render(<App />)
        expect(screen.getByText('Stop this turn?')).toBeInTheDocument()
        fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
        expect(sendInterrupt).toHaveBeenCalledTimes(1)
        expect(sendInterrupt).toHaveBeenCalledWith('s-target', { confirmed: true })
        expect(dismissInterruptConfirm).toHaveBeenCalled()
      })

      it('Keep running sends nothing and clears the pending confirm', () => {
        const sendInterrupt = vi.fn()
        const dismissInterruptConfirm = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', sendInterrupt, dismissInterruptConfirm, pendingInterruptConfirm: { sessionId: 's1' } }
        render(<App />)
        fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(sendInterrupt).not.toHaveBeenCalled()
        expect(dismissInterruptConfirm).toHaveBeenCalledTimes(1)
      })

      it('Escape cancels the dialog and does NOT confirm (a second Escape never stops the turn)', () => {
        const sendInterrupt = vi.fn()
        const dismissInterruptConfirm = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1', sendInterrupt, dismissInterruptConfirm, pendingInterruptConfirm: { sessionId: 's1' } }
        render(<App />)
        fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' })
        expect(sendInterrupt).not.toHaveBeenCalled()
        expect(dismissInterruptConfirm).toHaveBeenCalled()
      })
    })

    describe.each([false, true])('#9224 pending session tab (isBusy=%s)', (isBusy) => {
      beforeEach(({ onTestFinished }) => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
        onTestFinished(() => { confirm.mockRestore() })
      })

      function setup() {
        const switchSession = vi.fn(() => true)
        const destroySession = vi.fn()
        stateOverrides = {
          connectionPhase: 'connected', activeSessionId: 's1', switchSession, destroySession,
          sessions: twoSessions.map(s => s.sessionId === 's2' ? { ...s, isBusy } : s),
          sessionStates: { s2: { activeAgents: [], messages: [{
            id: 'pending', type: 'prompt', content: 'Example request', requestId: 'req-2', expiresAt: Date.now() + 60_000,
          }] } },
        }
        const { rerender } = render(<App />)
        const tab = () => screen.getByTestId('session-tab-s2')
        return { tab, rerender, switchSession, destroySession }
      }

      it.each(['badge', 'name', 'Enter'])('activating by %s only selects, even when already active', (target) => {
        const { tab, rerender, switchSession, destroySession } = setup()
        const activate = () => {
          const badge = within(tab()).getByTestId('tab-pending-permission')
          if (target === 'Enter') {
            tab().focus()
            expect(tab()).toHaveFocus()
            fireEvent.keyDown(tab(), { key: 'Enter' })
          } else {
            fireEvent.click(target === 'badge' ? badge : within(tab()).getByText('Two'))
          }
          expect(screen.queryByTestId('confirm-dialog')).toBeNull()
          expect(window.confirm).not.toHaveBeenCalled()
          expect(destroySession).not.toHaveBeenCalled()
        }
        activate()
        expect(switchSession).toHaveBeenCalledExactlyOnceWith('s2')
        // Simulate the store confirming the switch while the request is still pending.
        stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
        rerender(<App />)
        expect(tab()).toHaveAttribute('aria-selected', 'true')
        activate()
        expect(switchSession).toHaveBeenCalledTimes(1)
      })

      it('cancels Close, then confirms only the named background tab', () => {
        const { tab, switchSession, destroySession } = setup()
        const close = () => fireEvent.click(within(tab()).getByRole('button', { name: 'Close session Two' }))
        close()
        if (isBusy) {
          expect(window.confirm).toHaveBeenCalledTimes(1)
          expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/interrupt the current turn.*back up any uncommitted work/i))
          vi.mocked(window.confirm).mockReturnValueOnce(true)
        } else {
          expect(screen.getByTestId('confirm-dialog-message')).toHaveTextContent('Two')
          fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
        }
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
        expect(destroySession).not.toHaveBeenCalled()
        close()
        if (isBusy) {
          expect(window.confirm).toHaveBeenCalledTimes(2)
          expect(destroySession).toHaveBeenCalledExactlyOnceWith('s2', true)
        } else {
          fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
          expect(window.confirm).not.toHaveBeenCalled()
          expect(destroySession).toHaveBeenCalledExactlyOnceWith('s2')
        }
        expect(switchSession).not.toHaveBeenCalled()
      })
    })

    describe('#5206 session-close confirmation', () => {
      it.each([
        { name: 'Local chat', question: 'Close "Local chat"?' },
        { name: '', question: 'Close this session?' },
      ])('explains the shared effect of closing Ollama session "$name" (#10406)', ({ name, question }) => {
        const destroySession = vi.fn()
        const sessions = twoSessions.map(s => s.sessionId === 's2'
          ? { ...s, name, provider: 'ollama', hasTerminal: false }
          : s)
        stateOverrides = { connectionPhase: 'connected', sessions, activeSessionId: 's1', destroySession, confirmSessionClose: true }
        render(<App />)
        fireEvent.click(within(screen.getByTestId('session-tab-s2')).getByTestId('tab-close'))
        expect(screen.getByTestId('confirm-dialog-message').textContent).toBe(
          `${question} This will end the session on all connected devices.`,
        )
        fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
        expect(destroySession).not.toHaveBeenCalled()
      })

      it('clicking a tab × opens the confirm dialog instead of destroying immediately (default on)', () => {
        const destroySession = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', destroySession, confirmSessionClose: true }
        render(<App />)
        const tab = screen.getByTestId('session-tab-s2')
        fireEvent.click(within(tab).getByTestId('tab-close'))
        expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()
        expect(destroySession).not.toHaveBeenCalled()
      })

      it('confirming the dialog destroys the targeted session', () => {
        const destroySession = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', destroySession, confirmSessionClose: true }
        render(<App />)
        fireEvent.click(within(screen.getByTestId('session-tab-s2')).getByTestId('tab-close'))
        fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
        expect(destroySession).toHaveBeenCalledWith('s2')
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
      })

      it('cancelling the dialog keeps the session', () => {
        const destroySession = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', destroySession, confirmSessionClose: true }
        render(<App />)
        fireEvent.click(within(screen.getByTestId('session-tab-s2')).getByTestId('tab-close'))
        fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(destroySession).not.toHaveBeenCalled()
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
      })

      it('closes immediately without a dialog when the setting is off', () => {
        const destroySession = vi.fn()
        stateOverrides = { connectionPhase: 'connected', sessions: twoSessions, activeSessionId: 's1', destroySession, confirmSessionClose: false }
        render(<App />)
        fireEvent.click(within(screen.getByTestId('session-tab-s2')).getByTestId('tab-close'))
        expect(screen.queryByTestId('confirm-dialog')).toBeNull()
        expect(destroySession).toHaveBeenCalledWith('s2')
      })
    })
  })

  // #8084 — the permission-mode dropdown and the Shift+Alt+P toggle shortcut
  // must both honour the active provider's `planMode` capability. claude-tui
  // declares `planMode: false` (claude-tui-session.js); offering "Plan" there
  // (or letting the shortcut enter it) promises a mode the provider cannot
  // honour. Missing/unset capability is treated as capable — the same
  // `!== false` convention `dropdownFlags` already uses for
  // modelSwitch/permissionModeSwitch/thinkingLevel.
  describe('permission-mode dropdown + toggle honour the planMode capability (#8084)', () => {
    const permissionModes = [
      { id: 'approve', label: 'Approve' },
      { id: 'plan', label: 'Plan' },
    ]
    const sessionWithProvider = (provider: string) => [{
      sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, provider,
      hasTerminal: true, model: null, permissionMode: null, isBusy: false,
      createdAt: Date.now(), conversationId: null,
    }]

    it('hides the Plan option for a claude-tui session (planMode: false)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-tui'),
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-tui', capabilities: { planMode: false } }],
        permissionModesByProvider: { 'claude-tui': permissionModes },
        permissionMode: 'approve',
      }
      const { container } = render(<App />)
      const select = container.querySelector('select[data-kind="permission"]')
      expect(select, 'permission-mode select must render').toBeTruthy()
      expect(select!.querySelector('option[value="plan"]')).toBeNull()
      expect(select!.querySelector('option[value="approve"]')).toBeTruthy()
    })

    it('keeps the Plan option for a provider that supports planMode (positive control)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-sdk'),
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-sdk', capabilities: { planMode: true } }],
        permissionModesByProvider: { 'claude-sdk': permissionModes },
        permissionMode: 'approve',
      }
      const { container } = render(<App />)
      const select = container.querySelector('select[data-kind="permission"]')
      expect(select!.querySelector('option[value="plan"]')).toBeTruthy()
    })

    it('keeps the Plan option when the provider is unknown / omits the capability (missing = capable)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-sdk'),
        activeSessionId: 's1',
        availableProviders: [],
        permissionModesByProvider: { 'claude-sdk': permissionModes },
        permissionMode: 'approve',
      }
      const { container } = render(<App />)
      const select = container.querySelector('select[data-kind="permission"]')
      expect(select!.querySelector('option[value="plan"]')).toBeTruthy()
    })

    it('Shift+Alt+P is a no-op on a claude-tui session (planMode: false)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-tui'),
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-tui', capabilities: { planMode: false } }],
        permissionModesByProvider: { 'claude-tui': permissionModes },
        permissionMode: 'approve',
        setPermissionMode,
      }
      render(<App />)
      fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
      expect(setPermissionMode).not.toHaveBeenCalled()
    })

    it('Shift+Alt+P still toggles normally on a session whose provider supports planMode (positive control)', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-sdk'),
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-sdk', capabilities: { planMode: true } }],
        permissionModesByProvider: { 'claude-sdk': permissionModes },
        permissionMode: 'approve',
        setPermissionMode,
      }
      render(<App />)
      fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
      expect(setPermissionMode).toHaveBeenCalledWith('plan')
    })

    // #6761 — the cycle offers exactly what the select offers, and sends it
    // through the select's own handler (`setPermissionMode`).
    describe('Shift+Alt+P cycles the modes the select offers (#6761)', () => {
      const cycleModes = [
        { id: 'approve', label: 'Approve' },
        { id: 'acceptEdits', label: 'Accept edits' },
        { id: 'auto', label: 'Auto' },
        { id: 'plan', label: 'Plan' },
      ]
      const base = (provider: string, extra: Record<string, unknown> = {}) => ({
        connectionPhase: 'connected',
        sessions: sessionWithProvider(provider),
        activeSessionId: 's1',
        permissionModesByProvider: { [provider]: cycleModes },
        permissionMode: 'approve',
        ...extra,
      })

      it('sends the same call the select sends for the same target', () => {
        // Like the store, the setter writes the mode and returns its sent request.
        const setPermissionMode = vi.fn((m: string) => {
          (reviewStore.getState() as unknown as { permissionMode: string }).permissionMode = m
          return { status: 'sent' as const, requestId: 'app-test' }
        })
        stateOverrides = base('claude-sdk', { availableProviders: [{ name: 'claude-sdk', capabilities: { planMode: true } }], setPermissionMode })
        const { container } = render(<App />)
        const select = container.querySelector('select[data-kind="permission"]') as HTMLSelectElement
        fireEvent.change(select, { target: { value: 'acceptEdits' } })
        const viaSelect = setPermissionMode.mock.calls.map(c => [...c])
        setPermissionMode.mockClear()
        ;(reviewStore.getState() as unknown as { permissionMode: string }).permissionMode = 'approve'
        fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
        expect(setPermissionMode.mock.calls.map(c => [...c])).toEqual(viaSelect)
        expect(viaSelect).toEqual([['acceptEdits']])
      })

      it('skips Auto when the server gate is off and Plan when the provider has none', () => {
        const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
        stateOverrides = base('claude-tui', {
          availableProviders: [{ name: 'claude-tui', capabilities: { planMode: false } }],
          serverCapabilities: { autoPermissionMode: false },
          permissionMode: 'acceptEdits',
          setPermissionMode,
        })
        render(<App />)
        fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
        // acceptEdits -> (auto gated off, plan hidden) -> wraps to approve.
        expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('approve')
      })

      it('sends nothing when the permission select is not offered (provider has no mode switch)', () => {
        const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
        stateOverrides = base('claude-sdk', { availableProviders: [{ name: 'claude-sdk', capabilities: { permissionModeSwitch: false } }], setPermissionMode })
        render(<App />)
        fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
        expect(setPermissionMode).not.toHaveBeenCalled()
      })

      it('sends nothing while disconnected', () => {
        const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
        stateOverrides = base('claude-sdk', { connectionPhase: 'disconnected', setPermissionMode })
        render(<App />)
        fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
        expect(setPermissionMode).not.toHaveBeenCalled()
      })
    })

    // Sensible degrade path: a session can already BE in plan mode on a
    // planMode:false provider (e.g. the capability flips mid-session, or a
    // resumed session carries a stale mode). The toggle must still let the
    // user leave plan mode — only ENTERING it is blocked.
    it('still allows leaving plan mode on a claude-tui session that is somehow already in plan', () => {
      const setPermissionMode = vi.fn(() => ({ status: 'sent' as const, requestId: 'app-test' }))
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: sessionWithProvider('claude-tui'),
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-tui', capabilities: { planMode: false } }],
        permissionModesByProvider: { 'claude-tui': permissionModes },
        permissionMode: 'plan',
        setPermissionMode,
      }
      render(<App />)
      fireEvent.keyDown(window, { key: 'p', altKey: true, shiftKey: true })
      expect(setPermissionMode).toHaveBeenCalledWith('approve')
    })
  })

  it('shows session loading skeleton when connecting', () => {
    stateOverrides = { connectionPhase: 'connecting' }
    render(<App />)
    expect(screen.getByTestId('session-loading-skeleton')).toBeInTheDocument()
  })

  it('hides session loading skeleton when connected with sessions', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }
    render(<App />)
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
  })

  it('shows session loading skeleton briefly when switching sessions', async () => {
    // #7475 — `switchSession` now REPORTS whether the switch happened, and
    // handleSwitchSession latches the skeleton only on `true`. A bare `vi.fn()`
    // returns undefined, i.e. it models a REFUSED switch — so the mock has to
    // state the contract it is standing in for. The refusal case is its own test
    // directly below.
    const switchSessionFn = vi.fn(() => true)
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        { sessionId: 's1', name: 'Session 1', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
        { sessionId: 's2', name: 'Session 2', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
      switchSession: switchSessionFn,
    }
    const { rerender } = render(<App />)
    // Skeleton not shown before switch
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
    // Simulate clicking the s2 tab — triggers handleSwitchSession which sets isSwitchingSession=true
    // The mock switchSession does NOT update activeSessionId, so the skeleton stays visible
    fireEvent.click(screen.getByTestId('session-tab-s2'))
    expect(screen.getByTestId('session-loading-skeleton')).toBeInTheDocument()
    // Simulate activeSessionId changing (store confirms the switch)
    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    // Skeleton cleared once activeSessionId changes
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
  })

  // #9234 — the skeleton used to replace the chat/terminal subtree, remounting
  // every per-session xterm on each switch (scrollback lost). It must now show
  // while the content stays mounted (hidden); only the ChatView is per-session.
  it('keeps chat and terminals mounted while the switch skeleton shows (#9234)', () => {
    const sess = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null })
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [sess('s1'), sess('s2')],
      activeSessionId: 's1',
      switchSession: vi.fn(() => true),
    }
    multiTerminalMountCount = 0
    const { rerender } = render(<App />)
    const terminalBefore = screen.getByTestId('multi-terminal-view-mock')
    const chatPaneBefore = screen.getByTestId('chat-pane')
    const chatViewBefore = chatPaneBefore.firstElementChild
    expect(chatViewBefore).not.toBeNull()
    expect(multiTerminalMountCount).toBe(1)

    fireEvent.click(screen.getByTestId('session-tab-s2'))
    expect(screen.getByTestId('session-loading-skeleton')).toBeInTheDocument()
    expect(screen.getByTestId('session-content')).toHaveStyle({ display: 'none' })
    expect(screen.getByTestId('multi-terminal-view-mock')).toBe(terminalBefore)

    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
    expect(screen.getByTestId('session-content')).toHaveStyle({ display: 'contents' })
    expect(screen.getByTestId('multi-terminal-view-mock')).toBe(terminalBefore)
    expect(screen.getByTestId('chat-pane')).toBe(chatPaneBefore)
    expect(multiTerminalMountCount).toBe(1)
    // ...while the ChatView itself is keyed by session, so the new session gets a
    // fresh one (scroll position and "scrolled up" do not carry across).
    expect(chatPaneBefore.firstElementChild).not.toBe(chatViewBefore)
  })

  // #9234 — the same in split view: the SplitPane (and its terminal half) stays
  // mounted across a switch, but its chat half is a fresh ChatView per session.
  it('gives each session a fresh ChatView in split view too (#9234)', () => {
    const sess = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null })
    persistSplitMode('horizontal')
    // react-resizable-panels needs a constructible ResizeObserver (as in SplitPane.test).
    const realResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
    try {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [sess('s1'), sess('s2')],
        activeSessionId: 's1',
        switchSession: vi.fn(() => true),
      }
      multiTerminalMountCount = 0
      const splitChatView = () => {
        const content = screen.getByTestId('session-content')
        expect(within(content).queryByTestId('chat-pane')).toBeNull() // split branch, not the default panes
        return content.querySelector('.chat-view')
      }
      const { rerender } = render(<App />)
      const chatViewBefore = splitChatView()
      expect(chatViewBefore).not.toBeNull()
      const terminalBefore = screen.getByTestId('multi-terminal-view-mock')

      fireEvent.click(screen.getByTestId('session-tab-s2'))
      stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
      rerender(<App />)

      expect(screen.getByTestId('multi-terminal-view-mock')).toBe(terminalBefore)
      expect(multiTerminalMountCount).toBe(1)
      expect(splitChatView()).not.toBeNull()
      expect(splitChatView()).not.toBe(chatViewBefore)
    } finally {
      persistSplitMode(null)
      globalThis.ResizeObserver = realResizeObserver
    }
  })

  // #7475 — the wedge the membership check would otherwise have introduced.
  // `isSwitchingSession` blanks the ENTIRE content area and is cleared only by
  // an `activeSessionId` change, so latching it on a switch the store refused
  // would leave the dashboard on a skeleton forever, with no way out but
  // clicking another tab. That is the same shape of dead end #7475 is about,
  // recreated by its own fix — hence the boolean return and this test.
  it('does NOT latch the loading skeleton when switchSession refuses (#7475)', () => {
    const switchSessionFn = vi.fn(() => false)
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        { sessionId: 's1', name: 'Session 1', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
        { sessionId: 's2', name: 'Session 2', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
      switchSession: switchSessionFn,
    }
    render(<App />)
    fireEvent.click(screen.getByTestId('session-tab-s2'))
    // The store was asked...
    expect(switchSessionFn).toHaveBeenCalledWith('s2')
    // ...and refused, so the content area must stay usable rather than blanking.
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
  })

  // #4029: FooterBar cwd was static — set once at auth_ok and never updated
  // on tab switch. This regression test renders two sessions with different
  // cwds, asserts the footer tracks the active session's cwd, then flips
  // the active id and asserts the footer updates.
  it('FooterBar cwd updates when activeSessionId changes (#4029)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        { sessionId: 's1', name: 'Alpha', cwd: '/home/me/repo-alpha', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
        { sessionId: 's2', name: 'Beta', cwd: '/var/www/repo-beta', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
      sessionCwd: '/initial/auth_ok/cwd',
    }
    const { rerender } = render(<App />)
    // The footer span has the full cwd in its `title` attribute; the visible
    // text is abbreviated to the last two segments. Assert via title so the
    // assertion isn't coupled to the abbreviation rules.
    const footerBar = screen.getByTestId('footer-bar')
    expect(within(footerBar).getByTitle('/home/me/repo-alpha')).toBeInTheDocument()
    // Flip active id — same sessions list, just a different selection.
    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    const footerBarAfter = screen.getByTestId('footer-bar')
    expect(within(footerBarAfter).getByTitle('/var/www/repo-beta')).toBeInTheDocument()
    // Pre-#4029 the initial sessionCwd would have leaked through after the
    // switch — assert it's gone so a future revert can't pass this test.
    expect(within(footerBarAfter).queryByTitle('/initial/auth_ok/cwd')).not.toBeInTheDocument()
  })

  describe('Model selector onChange', () => {
    const modelsState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null, provider: 'claude-sdk' }],
      activeSessionId: 's1',
      // #7728 — the roster is keyed by the provider that broadcast it, and the
      // default model id travels inside that provider's roster.
      modelsByProvider: {
        'claude-sdk': {
          models: [
            { id: 'claude-sonnet', label: 'Sonnet' },
            { id: 'claude-opus', label: 'Opus' },
          ],
          defaultModelId: null,
        },
      },
    }

    // #6220 — the model picker is now a button that opens a modal; selecting a
    // model in the modal calls setModel with that model's id.
    it('calls setModel with the model id when a model is picked from the modal', () => {
      const setModelFn = vi.fn()
      stateOverrides = { ...modelsState, setModel: setModelFn }
      render(<App />)
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      fireEvent.click(screen.getByTestId('model-picker-item-claude-opus'))
      expect(setModelFn).toHaveBeenCalledWith('claude-opus')
    })

    it('calls setModel with the default model id when the default-marked model is picked', () => {
      const setModelFn = vi.fn()
      stateOverrides = {
        ...modelsState,
        setModel: setModelFn,
        modelsByProvider: {
          'claude-sdk': { ...modelsState.modelsByProvider['claude-sdk'], defaultModelId: 'claude-sonnet' },
        },
        getActiveSessionState: () => ({
          messages: [],
          streamingMessageId: null,
          activeModel: 'claude-opus',
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
      }
      render(<App />)
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      // The default model is rendered with a "(default)" marker; picking it
      // switches to it explicitly.
      fireEvent.click(screen.getByTestId('model-picker-item-claude-sonnet'))
      expect(setModelFn).toHaveBeenCalledWith('claude-sonnet')
    })
  })

  // #7722 / #7728 — `available_models` is a machine-wide broadcast tagged with
  // the registry that emitted it. It used to land in ONE slot, so a Claude
  // roster arriving while a codex session was open made the codex picker
  // DISAPPEAR (`modelsMatchProvider` went false) until reconnect. The store now
  // keeps one roster per provider and the header reads the ACTIVE session's, so
  // picker visibility no longer depends on a global provider match at all.
  describe('model picker visibility vs the provider-keyed roster (#7722 / #7728)', () => {
    const codexSession = { sessionId: 's1', name: 'Codex', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null, provider: 'codex' }
    const CODEX_ROSTER = { models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }], defaultModelId: null }
    const CLAUDE_ROSTER = { models: [{ id: 'opus', label: 'Opus' }], defaultModelId: null }
    const codexState = {
      connectionPhase: 'connected' as const,
      sessions: [codexSession],
      activeSessionId: 's1',
      availableProviders: [{ name: 'codex', capabilities: { modelSwitch: true } }],
    }

    it('keeps the picker POPULATED on a codex session after a LATER claude-sdk broadcast', () => {
      // The acceptance case: both rosters are in the store, claude's arrived
      // last, and the codex session still offers its own models.
      stateOverrides = {
        ...codexState,
        modelsByProvider: { codex: CODEX_ROSTER, 'claude-sdk': CLAUDE_ROSTER },
      }
      render(<App />)
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      expect(screen.getByTestId('model-picker-item-gpt-5.5')).toBeInTheDocument()
      // And never the other provider's ids, which is the other half of the bug.
      expect(screen.queryByTestId('model-picker-item-opus')).not.toBeInTheDocument()
    })

    it('offers NOTHING when only another provider has broadcast a roster', () => {
      // The control: the picker must not fall back to a roster that is not this
      // provider's. The dropdown drops the picker on an empty list, so the
      // trigger may not survive — click it only if it did.
      stateOverrides = { ...codexState, modelsByProvider: { 'claude-sdk': CLAUDE_ROSTER } }
      render(<App />)
      const trigger = screen.queryByTestId('chat-settings-trigger')
      if (trigger) fireEvent.click(trigger)
      expect(screen.queryByTestId('model-picker-item-opus')).not.toBeInTheDocument()
      expect(screen.queryByTestId('model-picker-item-gpt-5.5')).not.toBeInTheDocument()
    })

    it('serves an UNTAGGED roster to a session with NO provider (older daemons stay working)', () => {
      // A pre-provider daemon tags neither its rosters nor its session entries,
      // so the header asks for a null provider and the one registry it has is
      // global — exactly as it was before #7728.
      const { provider: _drop, ...untaggedSession } = codexSession
      void _drop
      stateOverrides = {
        ...codexState,
        sessions: [untaggedSession],
        modelsByProvider: { [UNTAGGED_MODELS_PROVIDER]: CODEX_ROSTER },
      }
      render(<App />)
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      expect(screen.getByTestId('model-picker-item-gpt-5.5')).toBeInTheDocument()
    })

    it('offers NOTHING to a NAMED provider whose only roster in play is untagged', () => {
      // PR #7758 re-review. The reachable leak: a client that connects post-auth
      // with no active session gets ONE roster — the untagged Claude one
      // `ws-history.js` sends for `provider: null` — and switchSession sets the
      // active session optimistically, so the header asks for 'codex' against
      // that map for a whole tunnel round trip. Serving it rendered Claude chips
      // into a codex session with `set_model` live on tap.
      stateOverrides = {
        ...codexState,
        modelsByProvider: { [UNTAGGED_MODELS_PROVIDER]: CLAUDE_ROSTER },
      }
      render(<App />)
      const trigger = screen.queryByTestId('chat-settings-trigger')
      if (trigger) fireEvent.click(trigger)
      expect(screen.queryByTestId('model-picker-item-opus')).not.toBeInTheDocument()
      expect(screen.queryByTestId('model-picker-item-gpt-5.5')).not.toBeInTheDocument()
    })
  })

  // #7725 — the composer's magic-keyword highlight and the thinking-level
  // dropdown are two DIFFERENT affordances that used to read one capability
  // (`thinkingLevel`). Flipping that on for codex (#7730) would have started
  // highlighting `ultrathink` for a provider whose server path never scans for
  // it. These two pin the split at the wiring level: the highlight follows
  // `capabilities.thinkingKeywords`, the select follows `thinkingLevel`.
  describe('thinking-keyword highlight is separate from thinking level (#7725)', () => {
    const sessionWithProvider = (provider: string) => ({
      sessionId: 's1',
      name: 'Test',
      cwd: '/tmp',
      type: 'cli' as const,
      provider,
      hasTerminal: true,
      model: null,
      permissionMode: null,
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
    })

    it('codex (thinkingLevel only) shows the thinking-level select and NO keyword overlay', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [sessionWithProvider('codex')],
        activeSessionId: 's1',
        availableProviders: [
          { name: 'codex', capabilities: { thinkingLevel: true, thinkingKeywords: false, thinkingLevelLegacyFallback: false } },
        ],
        // #7784: the select needs a roster row that ADVERTISES levels now — a
        // codex model that has advertised none is offered nothing (the picker
        // may not offer a roster the gate refuses), so pinning "codex gets the
        // select" against an empty roster would pin the bug.
        modelsByProvider: { codex: { models: [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5', reasoningLevels: ['low', 'high'] }], defaultModelId: null } },
        getActiveSessionState: () => ({
          messages: [], streamingMessageId: null, activeModel: 'gpt-5.5', permissionMode: null,
          contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [],
          isPlanPending: false, thinkingLevel: null,
        }),
      }
      render(<App />)
      // The dropdown is offered — codex does take a reasoning-effort setting…
      expect(screen.getByLabelText('Thinking level')).toBeInTheDocument()
      // …but the composer must not imply that typing `ultrathink` escalates.
      expect(screen.queryByTestId('thinking-keyword-overlay')).not.toBeInTheDocument()
    })

    it('claude-sdk (both) shows the thinking-level select AND the keyword overlay', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [sessionWithProvider('claude-sdk')],
        activeSessionId: 's1',
        availableProviders: [
          // #7784: claude-sdk's rows carry no reasoningLevels, so the legacy
          // fallback is what fills this select — and whether it applies is the
          // server's answer, not the client's.
          { name: 'claude-sdk', capabilities: { thinkingLevel: true, thinkingKeywords: true, thinkingLevelLegacyFallback: true } },
        ],
      }
      render(<App />)
      expect(screen.getByLabelText('Thinking level')).toBeInTheDocument()
      expect(screen.getByTestId('thinking-keyword-overlay')).toBeInTheDocument()
    })

    // The other direction, so the highlight cannot be satisfied by "always on":
    // a provider that scans for the keyword but exposes no budget dropdown
    // still gets the highlight.
    it('a provider with thinkingKeywords but no thinkingLevel still gets the overlay', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [sessionWithProvider('claude-sdk')],
        activeSessionId: 's1',
        availableProviders: [
          { name: 'claude-sdk', capabilities: { thinkingLevel: false, thinkingKeywords: true } },
        ],
      }
      render(<App />)
      expect(screen.getByTestId('thinking-keyword-overlay')).toBeInTheDocument()
      expect(screen.queryByLabelText('Thinking level')).not.toBeInTheDocument()
    })
  })

  // #7730 — the levels the header offers come from the ACTIVE MODEL's roster
  // row, not from a list in this repo. These pin the wiring end to end: the row
  // arrives on `modelsByProvider`, the header resolves it against the session's
  // active model, and the <select> renders whatever it says.
  describe('thinking levels come from the active model row (#7730)', () => {
    const codexSession = {
      sessionId: 's1', name: 'Codex', cwd: '/tmp', type: 'cli' as const, hasTerminal: true,
      model: null, permissionMode: null, isBusy: false, createdAt: Date.now(),
      conversationId: null, provider: 'codex',
    }

    // #7784: `thinkingLevelLegacyFallback: false` is what the server sends for
    // every non-Claude provider — the legacy triple is the Claude family's
    // roster, and the picker may not stand it in for a codex row that
    // advertised nothing, because the gate refuses all three there.
    function codexStateWith(models: unknown[], activeModel: string | null, legacyFallback = false) {
      return {
        connectionPhase: 'connected' as const,
        sessions: [codexSession],
        activeSessionId: 's1',
        availableProviders: [{ name: 'codex', capabilities: { thinkingLevel: true, thinkingKeywords: false, thinkingLevelLegacyFallback: legacyFallback } }],
        modelsByProvider: { codex: { models, defaultModelId: null } },
        getActiveSessionState: () => ({
          messages: [],
          streamingMessageId: null,
          activeModel,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
          thinkingLevel: null,
        }),
      }
    }

    function levelOptions() {
      const select = screen.getByLabelText('Thinking level') as HTMLSelectElement
      return Array.from(select.options).map(o => o.value)
    }

    it("offers the MODEL's own efforts — including one no list in this repo contains", () => {
      stateOverrides = codexStateWith(
        [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5', reasoningLevels: ['low', 'zzz', 'xhigh'], defaultReasoningLevel: 'zzz' }],
        'gpt-5.5',
      )
      render(<App />)
      // The trailing '' is the "Model default" entry (#7786): App wires the clear on a roster with no `default` of its own.
      expect(levelOptions()).toEqual(['low', 'zzz', 'xhigh', ''])
    })

    it('falls back to the legacy triple for a model row that advertises none WHERE THAT FALLBACK APPLIES', () => {
      // The control. Without it, "the picker offers the model's levels" would
      // also pass for a picker that offers everything it has ever seen.
      // `thinkingLevelLegacyFallback: true` is what the server sends for the
      // Claude family, whose rows carry no reasoningLevels at all — the triple
      // is that family's real roster and the gate accepts it there.
      stateOverrides = codexStateWith(
        [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        'gpt-5.5',
        true,
      )
      render(<App />)
      expect(levelOptions()).toEqual(['default', 'high', 'max'])
    })

    it('offers NOTHING — and drops the control — for a row that advertises none where it does NOT (#7784)', () => {
      // The shipped pre-catalog codex state. The picker used to offer the
      // Claude triple here while the server refused all three with
      // THINKING_LEVEL_NOT_APPLIED, so every selection snapped back. The
      // control disappearing is the honest answer: this model has claimed no
      // levels. Same shape as #7728 dropping the MODEL picker on an empty
      // roster — and this is the ONE pair of tests in this file that would both
      // pass if the fallback flag were ignored in either direction, so they are
      // kept adjacent.
      stateOverrides = codexStateWith(
        [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        'gpt-5.5',
        false,
      )
      render(<App />)
      expect(screen.queryByLabelText('Thinking level')).not.toBeInTheDocument()
    })

    it('drops the control while the roster is still in flight on a provider with no fallback', () => {
      // No row for the active model yet. The old memo resolved that to the
      // Claude triple too.
      stateOverrides = codexStateWith([], 'gpt-5.5', false)
      render(<App />)
      expect(screen.queryByLabelText('Thinking level')).not.toBeInTheDocument()
    })

    it('matches the roster row on the FULL id as well as the short id', () => {
      stateOverrides = codexStateWith(
        [{ id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4-6', reasoningLevels: ['low', 'zzz'] }],
        'claude-sonnet-4-6',
      )
      render(<App />)
      expect(levelOptions()).toEqual(['low', 'zzz', ''])
    })
  })

  // #8700 — the header's "Effective: <level>" readout, pinned at the wiring
  // level: the provider's `thinkingLevelEffective` capability gates it, and the
  // session's `effectiveThinkingLevel` (written by the shared dispatch from
  // `thinking_level_changed.effective`) feeds it. The component's own states are
  // pinned in ChatSettingsDropdown.test.tsx.
  describe('effective thinking level readout wiring (#8700)', () => {
    const claudeSession = {
      sessionId: 's1', name: 'Claude', cwd: '/tmp', type: 'cli' as const, hasTerminal: true,
      model: null, permissionMode: null, isBusy: false, createdAt: Date.now(),
      conversationId: null, provider: 'claude-sdk',
    }
    function claudeStateWith(capabilities: Record<string, boolean>, session: Record<string, unknown>) {
      return {
        connectionPhase: 'connected',
        sessions: [claudeSession],
        activeSessionId: 's1',
        availableProviders: [{ name: 'claude-sdk', capabilities: { thinkingLevel: true, thinkingKeywords: true, thinkingLevelLegacyFallback: true, ...capabilities } }],
        getActiveSessionState: () => ({
          messages: [], streamingMessageId: null, activeModel: null, permissionMode: null,
          contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [],
          isPlanPending: false, thinkingLevel: 'default', ...session,
        }),
      }
    }

    it('shows the applied level, flagged when it differs from the explicit request', () => {
      stateOverrides = claudeStateWith({ thinkingLevelEffective: true }, { thinkingLevel: 'high', effectiveThinkingLevel: 'medium' })
      render(<App />)
      const readout = screen.getByTestId('effective-thinking-level')
      expect(readout.textContent).toBe('Effective: Medium')
      expect(readout.getAttribute('data-mismatch')).toBe('true')
    })

    it('says unknown while the daemon has not reported an applied level', () => {
      stateOverrides = claudeStateWith({ thinkingLevelEffective: true }, { effectiveThinkingLevel: null })
      render(<App />)
      expect(screen.getByTestId('effective-thinking-level').textContent).toBe('Effective: unknown')
    })

    it('renders nothing for a provider that does not declare the capability', () => {
      stateOverrides = claudeStateWith({ thinkingLevelEffective: false }, { effectiveThinkingLevel: 'medium' })
      render(<App />)
      expect(screen.getByLabelText('Thinking level')).toBeInTheDocument()
      expect(screen.queryByTestId('effective-thinking-level')).not.toBeInTheDocument()
    })
  })

  // #6861 / PR #6878 (Copilot review thread) — the `#`-prefix quick-append must
  // be SKIPPED for PTY-backed sessions (claude-tui / user-shell): the composer
  // routes to the terminal there, where a leading `#` is a shell comment, not a
  // memory command. Mirrors the mobile SessionScreen `!hasTerminal` guard so a
  // `# note` in a shell/TUI session goes to the terminal instead of silently
  // being eaten as a CLAUDE.md append.
  describe('# quick-append terminal/PTY guard (#6861)', () => {
    const baseSession = {
      sessionId: 's1',
      name: 'Test',
      cwd: '/tmp',
      hasTerminal: true,
      model: null,
      permissionMode: null,
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
    }

    function sendHash(provider: string) {
      const appendMemory = vi.fn()
      const sendInput = vi.fn()
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [{ ...baseSession, type: 'cli', provider }],
        activeSessionId: 's1',
        appendMemory,
        sendInput,
      }
      render(<App />)
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.change(textarea, { target: { value: '# remember the port is 9876' } })
      fireEvent.keyDown(textarea, { key: 'Enter' })
      return { appendMemory, sendInput }
    }

    it('does NOT intercept for a user-shell (PTY) session — routes to the terminal', () => {
      const { appendMemory, sendInput } = sendHash('user-shell')
      expect(appendMemory).not.toHaveBeenCalled()
      expect(sendInput).toHaveBeenCalled()
    })

    it('does NOT intercept for a claude-tui (PTY) session — routes to the terminal', () => {
      const { appendMemory, sendInput } = sendHash('claude-tui')
      expect(appendMemory).not.toHaveBeenCalled()
      expect(sendInput).toHaveBeenCalled()
    })

    it('DOES intercept for a non-PTY chat session (claude-sdk) — appends to memory', () => {
      const { appendMemory, sendInput } = sendHash('claude-sdk')
      expect(appendMemory).toHaveBeenCalledWith('remember the port is 9876')
      expect(sendInput).not.toHaveBeenCalled()
    })
  })

  describe('System events tab', () => {
    const connectedState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    it('renders System tab button in view switcher', () => {
      stateOverrides = connectedState
      render(<App />)
      expect(screen.getByRole('button', { name: /system/i })).toBeInTheDocument()
    })

    it('clicking System tab sets viewMode to system', () => {
      const setViewModeFn = vi.fn()
      stateOverrides = { ...connectedState, setViewMode: setViewModeFn }
      render(<App />)
      fireEvent.click(screen.getByRole('button', { name: /system/i }))
      expect(setViewModeFn).toHaveBeenCalledWith('system')
    })

    it('filters system messages out of chat view', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [
            { id: 'msg-1', type: 'response', content: 'Hello from Claude', timestamp: 1 },
            { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 2 },
            { id: 'msg-2', type: 'user_input', content: 'Hi', timestamp: 3 },
          ],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode: 'chat',
      }
      render(<App />)
      // #4397 — the system-pane is now kept mounted (hidden) alongside the
      // chat-pane, so 'iPhone connected' renders into the hidden system
      // ChatView. Scope the assertion to the visible chat-pane so we still
      // pin the filtering contract for the chat tab specifically.
      const chatPane = screen.getByTestId('chat-pane')
      expect(within(chatPane).queryByText('iPhone connected')).not.toBeInTheDocument()
      expect(within(chatPane).getByText('Hello from Claude')).toBeInTheDocument()
    })

    it('shows system messages in system view', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [
            { id: 'msg-1', type: 'response', content: 'Hello from Claude', timestamp: 1 },
            { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 2 },
          ],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode: 'system',
      }
      render(<App />)
      expect(screen.getByText('iPhone connected')).toBeInTheDocument()
    })

    it('shows unread badge when system events arrive while on another tab', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [
            { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 1 },
          ],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode: 'chat',
      }
      render(<App />)
      const systemTab = screen.getByRole('button', { name: /system/i })
      expect(systemTab.querySelector('.system-badge')).toBeInTheDocument()
    })

    // #8461 -- a turn-outcome chip ("Reply cut off") belongs to the chat flow. It
    // is a `system` row, but it neither counts toward the System tab's badge nor
    // lists in its pane, whether it arrived live or in a replay (both land as the
    // same store row, so the filter is what keeps them in agreement).
    describe('turn-outcome markers stay off the System tab (#8461)', () => {
      const outcomeState = (messages: unknown[], viewMode: 'chat' | 'system') => ({
        ...connectedState,
        getActiveSessionState: () => ({
          messages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode,
      })
      const reply = { id: 'r1', type: 'response', content: 'half an answer', timestamp: 1 }
      const marker = { id: 'o1', type: 'system', content: 'Reply cut off', timestamp: 2, turnOutcome: 'truncated' }

      it('does not raise the unread badge for a marker alone', () => {
        stateOverrides = outcomeState([reply, marker], 'chat')
        render(<App />)
        const systemTab = screen.getByRole('button', { name: /system/i })
        expect(systemTab.querySelector('.system-badge')).not.toBeInTheDocument()
      })

      it('counts only the real system event when both are present', () => {
        stateOverrides = outcomeState([reply, marker, { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 3 }], 'chat')
        render(<App />)
        const badge = screen.getByRole('button', { name: /system/i }).querySelector('.system-badge')
        expect(badge).toBeInTheDocument()
        expect(badge?.textContent).toBe('1')
      })

      it('does not list the marker in the System pane, but keeps it in the chat', () => {
        stateOverrides = outcomeState([reply, marker, { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 3 }], 'system')
        render(<App />)
        expect(screen.getByText('iPhone connected')).toBeInTheDocument()
        const systemPane = screen.getByTestId('system-pane')
        expect(within(systemPane).queryByText('Reply cut off')).not.toBeInTheDocument()
        const chatPane = screen.getByTestId('chat-pane')
        expect(within(chatPane).getByText('Reply cut off')).toBeInTheDocument()
      })
    })

    // #8231 -- the first-run hint says "type a message below", which is only true
    // of the main chat. The System pane is mounted (hidden) beside it and has no
    // input box, so it must never carry the hint.
    describe('first-run hint is chat-only (#8231)', () => {
      it('shows in the chat pane and not in the System pane for an empty session', () => {
        vi.useFakeTimers()
        try {
          stateOverrides = {
            ...connectedState,
            getActiveSessionState: () => ({
              messages: [],
              streamingMessageId: null,
              activeModel: null,
              permissionMode: null,
              contextUsage: null,
              sessionCost: null,
              isIdle: true,
              activeAgents: [],
              isPlanPending: false,
            }),
            viewMode: 'chat',
          }
          render(<App />)
          act(() => { vi.advanceTimersByTime(EMPTY_HINT_SETTLE_MS * 4) })
          expect(within(screen.getByTestId('chat-pane')).queryByTestId('chat-empty-hint')).not.toBeNull()
          expect(within(screen.getByTestId('system-pane')).queryByTestId('chat-empty-hint')).toBeNull()
        } finally {
          vi.useRealTimers()
        }
      })
    })
  })

  // #4305 — switching between Chat and Output (terminal) tabs must not
  // unmount the ChatView. Pre-fix, the panes were rendered with
  // `{viewMode === 'chat' && <ChatView .../>}` / `{viewMode === 'terminal'
  // && <MultiTerminalView .../>}`, so a tab switch unmounted the inactive
  // pane and reset every ToolGroup/ToolBubble's local `expanded` state
  // (and the scroll position). The fix keeps both panes mounted at all
  // times and toggles visibility with display:none on a wrapper div, so
  // React's reconciler keeps the same component instances and their
  // hooks-local state survives the switch.
  describe('chat/output tab switch preserves mount (#4305)', () => {
    const connectedState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    it('keeps both chat-pane and terminal-pane mounted regardless of viewMode', () => {
      stateOverrides = { ...connectedState, viewMode: 'chat' }
      const { rerender } = render(<App />)
      expect(screen.getByTestId('chat-pane')).toBeInTheDocument()
      expect(screen.getByTestId('terminal-pane')).toBeInTheDocument()

      // Switch to terminal — both panes still mounted, just hidden/shown.
      stateOverrides = { ...connectedState, viewMode: 'terminal' }
      rerender(<App />)
      expect(screen.getByTestId('chat-pane')).toBeInTheDocument()
      expect(screen.getByTestId('terminal-pane')).toBeInTheDocument()
    })

    // #8254: the terminal pane stays mounted under display:none on the Chat tab,
    // and a hidden pane that measured itself resized the real claude PTY to 10x6.
    it('tells the terminal view it is hidden on the Chat tab and shown on the Output tab', () => {
      stateOverrides = { ...connectedState, viewMode: 'chat' }
      const { rerender } = render(<App />)
      const terminalPane = screen.getByTestId('terminal-pane')
      expect(within(terminalPane).getByTestId('multi-terminal-view-mock').dataset.visible).toBe('false')

      stateOverrides = { ...connectedState, viewMode: 'terminal' }
      rerender(<App />)
      expect(within(terminalPane).getByTestId('multi-terminal-view-mock').dataset.visible).toBe('true')
    })

    it('hides the inactive pane with display:none and shows the active one', () => {
      stateOverrides = { ...connectedState, viewMode: 'chat' }
      const { rerender } = render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      const terminalPane = screen.getByTestId('terminal-pane')
      // Active pane uses `display: contents` so its child participates
      // in the parent flex/grid layout exactly as the original
      // conditional render did; inactive pane is `display: none`.
      expect(chatPane.style.display).toBe('contents')
      expect(terminalPane.style.display).toBe('none')

      stateOverrides = { ...connectedState, viewMode: 'terminal' }
      rerender(<App />)
      // Same node references — proves React did NOT unmount/remount.
      expect(screen.getByTestId('chat-pane')).toBe(chatPane)
      expect(screen.getByTestId('terminal-pane')).toBe(terminalPane)
      expect(chatPane.style.display).toBe('none')
      expect(terminalPane.style.display).toBe('contents')
    })

    it('ChatView DOM persists across tab switch (no unmount/remount jump)', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [
            { id: 'msg-1', type: 'response', content: 'Hello from Claude', timestamp: 1 },
          ],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode: 'chat',
      }
      const { rerender } = render(<App />)
      // #4397 — system-pane is now also kept mounted, so `chat-view` is a
      // multi-match testid. Scope to the chat-pane wrapper to assert on
      // the chat tab's ChatView specifically.
      const chatPane = screen.getByTestId('chat-pane')
      const chatViewBefore = within(chatPane).getByTestId('chat-view')

      // Flip to terminal then back to chat.
      stateOverrides = { ...stateOverrides, viewMode: 'terminal' }
      rerender(<App />)
      // chat-view is still in the DOM (just hidden via the wrapper) —
      // pre-fix it was unmounted and so would be missing.
      expect(within(screen.getByTestId('chat-pane')).getByTestId('chat-view')).toBe(chatViewBefore)

      stateOverrides = { ...stateOverrides, viewMode: 'chat' }
      rerender(<App />)
      // And still the same node reference after coming back — no
      // remount happened across the round-trip.
      expect(within(screen.getByTestId('chat-pane')).getByTestId('chat-view')).toBe(chatViewBefore)
    })
  })

  // #4397 — same display:none kept-alive treatment for the System tab.
  // Pre-fix the system tab was a plain conditional render
  // (`{viewMode === 'system' && <ChatView .../>}`), so switching
  // chat → system → chat unmounted the system ChatView and dropped its
  // scroll position + any expand state on system-side tool groups.
  describe('system tab preserves mount (#4397)', () => {
    const connectedState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    it('keeps system-pane mounted whenever the connection is ready, regardless of viewMode', () => {
      stateOverrides = { ...connectedState, viewMode: 'chat' }
      const { rerender } = render(<App />)
      expect(screen.getByTestId('system-pane')).toBeInTheDocument()

      stateOverrides = { ...connectedState, viewMode: 'system' }
      rerender(<App />)
      expect(screen.getByTestId('system-pane')).toBeInTheDocument()

      stateOverrides = { ...connectedState, viewMode: 'terminal' }
      rerender(<App />)
      expect(screen.getByTestId('system-pane')).toBeInTheDocument()
    })

    it('hides system-pane with display:none unless viewMode === "system"', () => {
      stateOverrides = { ...connectedState, viewMode: 'chat' }
      const { rerender } = render(<App />)
      expect(screen.getByTestId('system-pane').style.display).toBe('none')

      stateOverrides = { ...connectedState, viewMode: 'system' }
      rerender(<App />)
      expect(screen.getByTestId('system-pane').style.display).toBe('contents')

      stateOverrides = { ...connectedState, viewMode: 'terminal' }
      rerender(<App />)
      expect(screen.getByTestId('system-pane').style.display).toBe('none')
    })

    it('system ChatView DOM node survives a chat → system → chat round-trip', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [
            { id: 'sys-1', type: 'system', content: 'iPhone connected', timestamp: 1 },
          ],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        viewMode: 'system',
      }
      const { rerender } = render(<App />)
      const systemPane = screen.getByTestId('system-pane')
      const systemViewBefore = within(systemPane).getByTestId('chat-view')

      // Switch to chat — system-pane stays mounted (hidden).
      stateOverrides = { ...stateOverrides, viewMode: 'chat' }
      rerender(<App />)
      expect(within(screen.getByTestId('system-pane')).getByTestId('chat-view')).toBe(systemViewBefore)

      // Switch back to system — same node, no remount.
      stateOverrides = { ...stateOverrides, viewMode: 'system' }
      rerender(<App />)
      expect(within(screen.getByTestId('system-pane')).getByTestId('chat-view')).toBe(systemViewBefore)
    })

    it('does not mount system-pane while connecting (no flicker before connection settles)', () => {
      stateOverrides = { connectionPhase: 'connecting' }
      render(<App />)
      expect(screen.queryByTestId('system-pane')).not.toBeInTheDocument()
    })
  })

  describe('tunnel warming banner (#2836)', () => {
    it('shows the banner when serverPhase is tunnel_warming', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'tunnel_warming',
        tunnelProgress: { attempt: 3, maxAttempts: 20 },
      }
      render(<App />)
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner).toBeInTheDocument()
      expect(banner).not.toHaveClass('tunnel-warming-banner--hidden')
      expect(banner.getAttribute('aria-hidden')).toBeNull()
      expect(banner.textContent).toMatch(/warming/i)
      expect(banner.textContent).toMatch(/3\/20/)
      expect(banner.textContent).toMatch(/QR will appear shortly/i)
    })

    it('shows the banner (no progress) when phase is set without attempt count', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'tunnel_warming',
        tunnelProgress: null,
      }
      render(<App />)
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner).toBeInTheDocument()
      expect(banner).not.toHaveClass('tunnel-warming-banner--hidden')
      expect(banner.textContent).toMatch(/warming/i)
      expect(banner.textContent).toMatch(/QR will appear shortly/i)
    })

    it('also shows the banner for the legacy tunnel_verifying phase', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'tunnel_verifying',
        tunnelProgress: { attempt: 1, maxAttempts: 20 },
      }
      render(<App />)
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner).toBeInTheDocument()
      expect(banner).not.toHaveClass('tunnel-warming-banner--hidden')
    })

    it('keeps the banner slot rendered but hidden when serverPhase is ready (#2915)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'ready',
      }
      render(<App />)
      // Reserved slot is always rendered to prevent layout shift — the banner
      // becomes visually hidden rather than unmounted so surrounding content
      // does not reflow when the tunnel finishes warming.
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner).toBeInTheDocument()
      expect(banner).toHaveClass('tunnel-warming-banner--hidden')
      expect(banner.getAttribute('aria-hidden')).toBe('true')
      expect(banner.textContent).toBe('')
    })

    it('keeps the banner slot rendered but hidden when serverPhase is null (#2915)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: null,
      }
      render(<App />)
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner).toBeInTheDocument()
      expect(banner).toHaveClass('tunnel-warming-banner--hidden')
      expect(banner.getAttribute('aria-hidden')).toBe('true')
      expect(banner.textContent).toBe('')
    })

    // Regression: when with-sidebar grid layout is active, the banner had
    // no explicit grid placement and was auto-placed into row 4 col 1 (under
    // the sidebar only), creating an asymmetric strip. The fix adds explicit
    // grid-row/grid-column rules so the banner spans full width above the
    // header in both flex (no sidebar) and grid (with sidebar) modes.
    it('keeps #app.with-sidebar > .tunnel-warming-banner full-width above the header (no asymmetric strip)', async () => {
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'tunnel_warming',
        tunnelProgress: { attempt: 1, maxAttempts: 20 },
        // Populate sessions with cwd so sidebarRepos > 0 → with-sidebar class
        sessions: [{ sessionId: 's1', name: 'S1', cwd: '/tmp/repo', isBusy: false, provider: 'claude-sdk' }],
      }
      const { container } = render(<App />)
      const app = container.querySelector('#app')
      expect(app).not.toBeNull()
      expect(app).toHaveClass('with-sidebar')

      // Banner must be a direct child of #app (so the > selector matches).
      const banner = screen.getByTestId('tunnel-warming-banner')
      expect(banner.parentElement).toBe(app)

      // The CSS rule that prevents the asymmetric strip must exist. jsdom
      // doesn't compute grid layout, so verify the rule is present in the
      // theme stylesheet (load directly from disk to avoid relying on jsdom's
      // CSS-loading behaviour). Both grid-row and grid-column matter — without
      // grid-row: 2 the banner could pass the column assertion but still land
      // in the wrong row. Extract the rule body and assert both properties.
      const fs = await import('node:fs')
      const path = await import('node:path')
      const cssPath = path.resolve(__dirname, 'theme/components.css')
      const css = fs.readFileSync(cssPath, 'utf8')
      const ruleMatch = css.match(
        /#app\.with-sidebar\s*>\s*\.tunnel-warming-banner\s*\{([^}]+)\}/,
      )
      expect(ruleMatch).not.toBeNull()
      const ruleBody = ruleMatch![1]
      expect(ruleBody).toMatch(/grid-row:\s*2\b/)
      expect(ruleBody).toMatch(/grid-column:\s*1\s*\/\s*-1/)
    })

    it('preserves identical banner slot geometry across warming ↔ connected transitions (#2915)', () => {
      // Warming state
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'tunnel_warming',
        tunnelProgress: { attempt: 3, maxAttempts: 20 },
      }
      const { rerender } = render(<App />)
      const warmingBanner = screen.getByTestId('tunnel-warming-banner')
      const warmingClasses = new Set(warmingBanner.classList)

      // Transition to connected/ready state
      stateOverrides = {
        connectionPhase: 'connected',
        serverPhase: 'ready',
      }
      rerender(<App />)
      const readyBanner = screen.getByTestId('tunnel-warming-banner')
      const readyClasses = new Set(readyBanner.classList)

      // DOM node identity: React must reuse the exact same element across the
      // transition (not unmount/remount). A replaced node — even one with the
      // same tagName and class — could still cause layout shift via CSS
      // transitions or micro reflow.
      expect(readyBanner).toBe(warmingBanner)
      expect(readyBanner.isSameNode(warmingBanner)).toBe(true)

      // Exact classList delta: only the --hidden modifier toggles. No other
      // classes appear or disappear, which would indicate extra styling churn.
      const added = [...readyClasses].filter((c) => !warmingClasses.has(c))
      const removed = [...warmingClasses].filter((c) => !readyClasses.has(c))
      expect(added).toEqual(['tunnel-warming-banner--hidden'])
      expect(removed).toEqual([])
      expect(readyBanner).toHaveClass('tunnel-warming-banner')
    })
  })

  describe('Retry resends the last SENT message (#9795)', () => {
    it('after a turn whose newest user bubble is a discarded follow-up, the container banner Retry sends the earlier, sent message', () => {
      const sendInput = vi.fn()
      const active = {
        messages: [
          { id: 'u-sent', type: 'user_input', content: 'the sent message', timestamp: 1 },
          { id: 'u-held', type: 'user_input', content: 'the discarded follow-up', timestamp: 2, notSent: 'interrupted' },
        ],
        streamingMessageId: null,
        activeModel: null,
        permissionMode: null,
        contextUsage: null,
        sessionCost: null,
        isIdle: true,
        activeAgents: [],
        isPlanPending: false,
      }
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [
          {
            sessionId: 's1', name: 'One', cwd: '/tmp/repo', type: 'cli', hasTerminal: true, model: null,
            permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null,
            provider: 'claude-sdk', worktree: false,
          },
        ],
        activeSessionId: 's1',
        sendInput,
        getActiveSessionState: () => active,
        sessionStates: { s1: { ...active, containerLostAt: Date.now() } },
      }
      render(<App />)
      fireEvent.click(screen.getByTestId('container-lost-banner-retry'))
      expect(sendInput).toHaveBeenCalledTimes(1)
      expect(sendInput).toHaveBeenCalledWith('the sent message')
    })
  })

  describe('StdinDisabledBanner recovery (#10476)', () => {
    const original = {
      sessionId: 's1', name: 'Notes', cwd: '/project', type: 'cli', hasTerminal: true,
      model: 'sample', permissionMode: 'default', isBusy: false, createdAt: 1,
      conversationId: null, provider: 'claude-sdk', worktree: false, stdinForwardingDisabled: true,
    }
    const docker = {
      ...original, provider: 'docker-sdk', isolation: 'container', repoCwd: null,
      plainDockerRecovery: true,
      capabilities: { containerized: true },
      agentConnection: {
        id: 'legacy:docker-sdk', provider: 'docker-sdk', runtime: { id: 'docker-sdk', version: null },
        execution: { host: 'container', inference: 'unknown' }, provenance: { source: 'legacy' },
      },
    }
    const configuredWorktree = (source: typeof original | typeof docker) => ({
      ...source, worktree: true, isolation: 'worktree', cwd: '/private/copy', repoCwd: '/project',
      agentConnection: {
        ...(source.provider === docker.provider ? docker.agentConnection : {}),
        id: 'configured-one', provenance: { source: 'configured' },
      },
    })
    const button = () => screen.getByTestId('stdin-disabled-restart-button')
    const expectAvailable = () => {
      expect(button()).toBeEnabled()
      expect(button()).not.toHaveAttribute('aria-disabled', 'true')
    }
    const banner = () => screen.getByTestId('stdin-disabled-banner')
    const destroySession = vi.fn()
    beforeEach(() => {
      destroySession.mockClear()
      stateOverrides = {
        connectionPhase: 'connected', sessions: [original], activeSessionId: 's1', destroySession,
        serverCapabilities: { createRequestIdV1: true },
      }
    })

    it('keeps the original and lets the user retry if submission failed', () => {
      const createSession = vi.fn().mockReturnValueOnce(null).mockReturnValue('second')
      stateOverrides = { ...stateOverrides, createSession }
      render(<App />)
      fireEvent.click(button())
      expect(createSession).toHaveBeenCalledOnce()
      expect(destroySession).not.toHaveBeenCalled()
      expect(banner()).toHaveTextContent(/could not send/i)
      expect(banner()).toHaveTextContent(/stays open/i)
      expect(banner()).toHaveTextContent(/may still be changing the same files/i)
      expect(banner()).toHaveTextContent(/environment settings are not copied/i)
      fireEvent.click(button())
      expect(createSession).toHaveBeenCalledTimes(2)
      expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({
        name: 'New 2 — Notes', cwd: original.cwd, provider: original.provider,
        model: original.model, permissionMode: original.permissionMode, worktree: false,
      }))
      expect(banner()).toHaveTextContent(/waiting/i)
      expect(destroySession).not.toHaveBeenCalled()
    })

    it('requests a fresh worktree once, distinguishes long names and times out without closing', () => {
      vi.useFakeTimers()
      const createSession = vi.fn(() => 'pending')
      stateOverrides = {
        ...stateOverrides, createSession,
        sessions: [
          { ...original, name: 'a'.repeat(191) + '😀', cwd: '/private/copy', worktree: true, repoCwd: '/project' },
          { ...original, sessionId: 's2', name: 'New 1 — Existing' },
        ],
      }
      const { unmount } = render(<App />)
      try {
        expect(banner()).toHaveTextContent(/unsaved changes stay/i)
        expect(button()).toHaveAccessibleName('Start new session')
        const press = capturedOnRestart!
        act(() => { press('s1'); press('s1') })
        expect(createSession).toHaveBeenCalledOnce()
        expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
          name: 'New 2 — ' + 'a'.repeat(191), cwd: '/project', worktree: true,
        }))
        expect(button()).toHaveAttribute('aria-disabled', 'true')
        act(() => { vi.advanceTimersByTime(15_000) })
        expect(banner()).toHaveTextContent(/check the session list before retrying/i)
        expectAvailable()
        expect(destroySession).not.toHaveBeenCalled()
      } finally {
        unmount()
        vi.useRealTimers()
      }
    })

    it.each([
      { worktree: true, repoCwd: null }, { worktree: true, repoCwd: ' ' },
      { worktree: true, repoCwd: original.cwd }, { cwd: '' },
      { worktree: true, repoCwd: '/project/' },
      { worktree: true, repoCwd: '/example/.chroxy/worktrees/other' },
      { cwd: '/example/.chroxy/worktrees/old', worktree: undefined },
      { provider: undefined }, { provider: 'docker-sdk' }, { isolation: 'sandbox' },
      { worktree: true, repoCwd: '/main', isolation: 'worktree', capabilities: { containerized: true } },
      { ...docker, isolation: 'sandbox' }, { ...docker, isolation: 'other' },
      { ...docker, isolation: 'worktree' }, { ...docker, provider: 'docker-cli' },
      { ...docker, provider: 'claude-sdk' }, { ...docker, capabilities: {} },
      { ...docker, agentConnection: undefined },
      { ...docker, agentConnection: { ...docker.agentConnection, provenance: { source: 'unknown' } } },
      { ...docker, agentConnection: { ...docker.agentConnection, provenance: { source: 'configured' } } },
      { ...docker, agentConnection: { ...docker.agentConnection, id: 'legacy:claude-sdk' } },
      { ...docker, agentConnection: { ...docker.agentConnection, runtime: { id: 'claude-sdk' } } },
      ...['daemon', 'remote', 'unknown'].map(host => ({
        ...docker, agentConnection: { ...docker.agentConnection, execution: { host } },
      })),
    ])('does not guess a folder or environment for %j', metadata => {
      const createSession = vi.fn()
      stateOverrides = { ...stateOverrides, createSession, sessions: [{ ...original, ...metadata }] }
      render(<App />)
      expect(banner()).toHaveTextContent(/use New Session/i)
      expect(button()).toBeDisabled()
      capturedOnRestart!('s1')
      expect(createSession).not.toHaveBeenCalled()
      expect(destroySession).not.toHaveBeenCalled()
    })

    it.each([docker, configuredWorktree(docker)])('requires affirmative plain Docker recovery for $isolation', source => {
      const createSession = vi.fn()
      stateOverrides = { ...stateOverrides, createSession, sessions: [source] }
      const { rerender } = render(<App />)
      expectAvailable()
      const press = capturedOnRestart!
      for (const plainDockerRecovery of [undefined, false, 'true']) {
        stateOverrides = { ...stateOverrides, sessions: [{ ...source, plainDockerRecovery }] }
        rerender(<App />)
        expect(button()).toBeDisabled()
        expect(banner()).toHaveTextContent(/stays open/i)
        expect(banner()).toHaveTextContent(/use New Session/i)
        expect(banner()).not.toHaveTextContent(/share a folder|this working folder|fresh working folder|default settings/i)
        press('s1')
        expect(createSession).not.toHaveBeenCalled()
        expect(destroySession).not.toHaveBeenCalled()
      }
    })

    it('keeps the request locked through a brief roster gap and forgets it on session replacement', () => {
      const createSession = vi.fn(() => 'first')
      const other = { ...original, sessionId: 's2' }
      stateOverrides = { ...stateOverrides, createSession, sessions: [original, other] }
      const { rerender } = render(<App />)
      fireEvent.click(button())
      stateOverrides = { ...stateOverrides, sessions: [other], activeSessionId: 's2' }
      rerender(<App />)
      expect(banner()).not.toHaveTextContent(/waiting/i)
      stateOverrides = { ...stateOverrides, sessions: [original, other], activeSessionId: 's1' }
      rerender(<App />)
      fireEvent.click(button())
      expect(createSession).toHaveBeenCalledOnce()
      expect(banner()).toHaveTextContent(/waiting/i)
      stateOverrides = {
        ...stateOverrides, sessions: [{ ...original, createdAt: 2 }],
        createConfirmedSessions: { first: 'late' },
      }
      rerender(<App />)
      expect(banner()).not.toHaveTextContent(/waiting|server created/i)
      expect(destroySession).not.toHaveBeenCalled()
    })

    it('ignores a late confirmation during retry and drops pending feedback on a server switch', () => {
      vi.useFakeTimers()
      const createSession = vi.fn().mockReturnValueOnce('old').mockReturnValueOnce('retry')
      stateOverrides = { ...stateOverrides, createSession, activeServerId: 'one' }
      const { rerender, unmount } = render(<App />)
      try {
        fireEvent.click(button())
        act(() => { vi.advanceTimersByTime(15_000) })
        fireEvent.click(button())
        expect(createSession).toHaveBeenCalledTimes(2)
        stateOverrides = {
          ...stateOverrides, createConfirmedSessions: { old: 'late' },
          sessions: [original, { ...original, name: 'New 2 — Notes', sessionId: 'another' }],
        }
        rerender(<App />)
        expect(banner()).toHaveTextContent(/waiting.*New 2/i)
        expect(button()).toHaveAttribute('aria-disabled', 'true')
        stateOverrides = { ...stateOverrides, createConfirmedSessions: {}, createFailures: [{ ids: ['old'], message: 'Late refusal' }] }
        rerender(<App />)
        expect(banner()).toHaveTextContent(/waiting.*New 2/i)
        stateOverrides = { ...stateOverrides, activeServerId: 'two', sessions: [original] }
        rerender(<App />)
        act(() => { vi.advanceTimersByTime(15_000) })
        expect(banner()).not.toHaveTextContent(/waiting|no confirmation|server created/i)
        expectAvailable()
        expect(destroySession).not.toHaveBeenCalled()
      } finally {
        unmount()
        vi.useRealTimers()
      }
    })

    it('retires a timed-out request even when the retry could not be sent', () => {
      vi.useFakeTimers()
      const createSession = vi.fn().mockReturnValueOnce('old').mockReturnValueOnce(null)
      stateOverrides = { ...stateOverrides, createSession }
      const { rerender, unmount } = render(<App />)
      try {
        fireEvent.click(button())
        act(() => { vi.advanceTimersByTime(15_000) })
        fireEvent.click(button())
        stateOverrides = { ...stateOverrides, createConfirmedSessions: { old: 'late' } }
        rerender(<App />)
        expect(banner()).toHaveTextContent(/could not send/i)
        expectAvailable()
        expect(destroySession).not.toHaveBeenCalled()
      } finally {
        unmount()
        vi.useRealTimers()
      }
    })

    it.each([
      { source: configuredWorktree(original), refusalDelay: 0, delay: 0 },
      { source: configuredWorktree(original), refusalDelay: 0, delay: 15_000 },
      { source: configuredWorktree(original), refusalDelay: 15_000, delay: 0 },
      { source: configuredWorktree(docker), refusalDelay: 15_000, delay: 15_000 },
      { source: docker, refusalDelay: 15_000, delay: 15_000 },
    ])('uses real create IDs for $source.provider in $source.isolation (refusal $refusalDelay ms, success $delay ms)', async ({ source, refusalDelay, delay }) => {
      const actual = await vi.importActual<typeof import('./store/connection')>('./store/connection')
      const { _testMessageHandler } = await import('./store/message-handler')
      const send = vi.fn()
      const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket
      const store = actual.useConnectionStore
      const initial = store.getState()
      store.setState({
        socket, sessionStates: {}, createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
      })
      _testMessageHandler.setContext({ url: 'ws://localhost:3000', token: 't', isReconnect: false, silent: false, socket })
      _testMessageHandler.handle({ type: 'session_list', sessions: [source] })
      const addInfoNotification = vi.fn()
      stateOverrides = {
        ...stateOverrides, createSession: store.getState().createSession, addInfoNotification,
        sessions: store.getState().sessions,
      }
      vi.useFakeTimers()
      const { rerender, unmount } = render(<App />)
      const sync = () => {
        const { createFailures, createConfirmedSessions } = store.getState()
        stateOverrides = { ...stateOverrides, createFailures, createConfirmedSessions }
        rerender(<App />)
      }
      try {
        fireEvent.click(button())
        expect(send).toHaveBeenCalledOnce()
        const first = JSON.parse(send.mock.calls[0]![0])
        expect(first).toMatchObject({
          type: 'create_session', requestId: expect.any(String), cwd: '/project',
          name: 'New 1 — Notes', provider: source.provider,
          model: original.model, permissionMode: original.permissionMode,
        })
        if (source.worktree) {
          expect(first).toMatchObject({ worktree: true, connectionId: 'configured-one' })
        } else {
          expect(first).not.toHaveProperty('worktree')
          expect(first).not.toHaveProperty('connectionId')
        }
        expect(first).not.toHaveProperty('environmentId')
        expect(banner()).toHaveTextContent(/waiting/i)
        const other = store.getState().createSession({ name: 'Other' })
        _testMessageHandler.handle({ type: 'session_error', requestId: other, message: 'Other refusal' })
        _testMessageHandler.handle({ type: 'session_error', message: 'Unrelated notice' })
        sync()
        expect(button()).toHaveAttribute('aria-disabled', 'true')
        expect(banner()).toHaveTextContent(/waiting/i)
        if (refusalDelay) {
          act(() => { vi.advanceTimersByTime(refusalDelay) })
          expect(banner()).toHaveTextContent(/no confirmation/i)
        }
        _testMessageHandler.handle({ type: 'session_error', requestId: first.requestId, message: 'Refused' })
        sync()
        expect(banner()).toHaveTextContent(/server declined/i)
        expectAvailable()

        send.mockClear()
        fireEvent.click(button())
        const second = JSON.parse(send.mock.calls[0]![0])
        expect(second.requestId).not.toEqual(first.requestId)
        expect(second.provider).toBe(source.provider)
        _testMessageHandler.handle({ type: 'session_switched', requestId: first.requestId, sessionId: 'late' })
        sync()
        expect(button()).toHaveAttribute('aria-disabled', 'true')
        expect(banner()).toHaveTextContent(/waiting/i)
        expect(addInfoNotification).not.toHaveBeenCalled()
        if (delay) {
          act(() => { vi.advanceTimersByTime(delay) })
          expect(banner()).toHaveTextContent(/no confirmation/i)
        }
        _testMessageHandler.handle({ type: 'session_switched', requestId: second.requestId, sessionId: 'created' })
        stateOverrides = { ...stateOverrides, activeSessionId: 'created' }
        sync()
        expect(addInfoNotification).toHaveBeenCalledWith('The server created “New 2 — Notes”.')
        stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
        sync()
        act(() => { vi.advanceTimersByTime(20_000) })
        expect(banner()).toHaveTextContent('The server created “New 2 — Notes”.')
        expect(addInfoNotification).toHaveBeenCalledOnce()
        expect(destroySession).not.toHaveBeenCalled()
      } finally {
        unmount()
        _testMessageHandler.clearContext()
        store.setState(initial, true)
        vi.useRealTimers()
      }
    })

    it('requests a fresh Docker container on the automatic route and updates late success in place', () => {
      vi.useFakeTimers()
      const createSession = vi.fn(() => 'automatic')
      stateOverrides = { ...stateOverrides, createSession, sessions: [docker] }
      const { rerender, unmount } = render(<App />)
      try {
        button().focus()
        fireEvent.click(button())
        fireEvent.click(button())
        expect(createSession).toHaveBeenCalledOnce()
        expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
          name: 'New 1 — Notes', provider: 'docker-sdk', connectionId: undefined,
          cwd: '/project', worktree: false, model: docker.model, permissionMode: docker.permissionMode,
        }))
        expect(banner()).toHaveTextContent(/new Docker container/i)
        expect(banner()).toHaveTextContent(/may still be changing the same files/i)
        expect(button()).toHaveFocus()
        expect(button()).toHaveAttribute('aria-disabled', 'true')
        act(() => { vi.advanceTimersByTime(15_000) })
        expectAvailable()
        expect(banner()).toHaveTextContent(/no confirmation/i)
        stateOverrides = { ...stateOverrides, createConfirmedSessions: { automatic: 'created' } }
        rerender(<App />)
        expect(banner()).toHaveTextContent('The server created “New 1 — Notes”.')
        expect(banner()).not.toHaveTextContent(/no confirmation/i)
        expect(button()).toHaveFocus()
        expect(destroySession).not.toHaveBeenCalled()
      } finally {
        unmount()
        vi.useRealTimers()
      }
    })

    it('only reports an exact new list entry on a legacy server and keeps the lock across tabs', () => {
      const other = { ...original, sessionId: 's2' }
      const createSession = vi.fn(() => 'legacy')
      stateOverrides = { ...stateOverrides, serverCapabilities: {}, sessions: [original, other], createSession }
      const { rerender } = render(<App />)
      fireEvent.click(button())
      stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
      rerender(<App />)
      expect(banner()).not.toHaveTextContent(/waiting/i)
      const renamed = { ...other, name: 'New 1 — Notes' }
      stateOverrides = { ...stateOverrides, activeSessionId: 's1', sessions: [original, renamed, { ...other, sessionId: 's3' }] }
      rerender(<App />)
      expect(button()).toHaveAttribute('aria-disabled', 'true')
      stateOverrides = { ...stateOverrides, sessions: [original, other, { ...renamed, sessionId: 's4' }] }
      rerender(<App />)
      expect(banner()).toHaveTextContent(/appeared in the session list/i)
      expectAvailable()
      expect(destroySession).not.toHaveBeenCalled()
    })

    // #3608: even a stale callback must not send a request for a missing session.
    it('is a no-op when activeSessionId does not match any session in sessions', () => {
      const createSessionFn = vi.fn()
      const destroySessionFn = vi.fn()
      stateOverrides = {
        connectionPhase: 'connected',
        // The wedged session exists but its id does NOT match activeSessionId,
        // so `sessions.find(s => s.sessionId === activeSessionId)` returns
        // undefined inside the handler — the exact branch the guard protects.
        sessions: [
          {
            sessionId: 's1',
            name: 'Wedged',
            cwd: '/tmp/repo',
            type: 'cli',
            hasTerminal: true,
            model: null,
            permissionMode: null,
            isBusy: false,
            createdAt: Date.now(),
            conversationId: null,
            provider: 'claude-sdk',
            worktree: false,
            stdinForwardingDisabled: true,
          },
        ],
        activeSessionId: 'missing-id',
        createSession: createSessionFn,
        destroySession: destroySessionFn,
      }
      render(<App />)

      // Visibility-layer assertion: banner must not appear since the active
      // id doesn't resolve to any session — the user has no button to click.
      expect(screen.queryByTestId('stdin-disabled-banner')).not.toBeInTheDocument()
      expect(screen.queryByTestId('stdin-disabled-restart-button')).not.toBeInTheDocument()

      // Handler-layer assertion: even if the banner *had* rendered (e.g. a
      // future refactor surfaces it via a different code path), the handler's
      // `if (!session) return` guard must short-circuit before either WS call.
      // `capturedOnRestart` was wired into App via the StdinDisabledBanner
      // mock at module top.
      expect(capturedOnRestart).toBeTypeOf('function')
      capturedOnRestart!('missing-id')

      expect(createSessionFn).not.toHaveBeenCalled()
      expect(destroySessionFn).not.toHaveBeenCalled()
    })
  })

  describe('Per-session composer state cleanup (#3800)', () => {
    // #3797 introduced per-session paste-collapse storage in three refs on
    // App: `inputDraftsRef`, `pastedTextBlocksRef`, `pastedTextNextIdRef`.
    // `handleSend` clears the entry for the active session, but
    // `handleCloseSession` only invoked the store's
    // `destroySession` and left the ref entries behind. For a long-running
    // dashboard with frequent session churn the maps would grow unbounded
    // (each holding the full pasted-text content) — see #3800. Evict only
    // when the roster confirms removal (#10415). These tests assert observable
    // proof of cleanup: a session whose composer had a paste chip, once
    // closed, must not "remember" it when its sessionId is later re-presented
    // to the dashboard.
    function bigText(lines: number, charsPerLine = 100): string {
      const line = 'x'.repeat(charsPerLine)
      return Array(lines).fill(line).join('\n')
    }

    const twoSessions = [
      {
        sessionId: 's1', name: 'One', cwd: '/tmp', type: 'cli' as const,
        hasTerminal: true, model: null, permissionMode: null, isBusy: false,
        createdAt: 1, conversationId: null, provider: 'claude-sdk', worktree: false,
      },
      {
        sessionId: 's2', name: 'Two', cwd: '/tmp', type: 'cli' as const,
        hasTerminal: true, model: null, permissionMode: null, isBusy: false,
        createdAt: 2, conversationId: null, provider: 'claude-sdk', worktree: false,
      },
    ]

    it('keeps a draft and pasted text across a refused close with confirmation off (#10415)', () => {
      const destroySession = vi.fn()
      stateOverrides = {
        connectionPhase: 'connected', activeSessionId: 's1', confirmSessionClose: false, destroySession,
        sessions: twoSessions.map(s => ({ ...s, worktree: true })),
      }
      const { rerender } = render(<App />)
      const composer = () => screen.getByRole('textbox', { name: /message input/i })
      fireEvent.change(composer(), { target: { value: 'Keep this draft' } })
      fireEvent.paste(composer(), {
        clipboardData: { files: [], items: [], getData: (type: string) => type === 'text/plain' ? bigText(30) : '' },
      })
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()
      // Close the background tab. A refusal leaves both sessions in the list.
      stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
      rerender(<App />)
      fireEvent.click(within(screen.getByTestId('session-tab-s1')).getByTestId('tab-close'))
      expect(destroySession).toHaveBeenCalledExactlyOnceWith('s1')
      stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
      rerender(<App />)
      expect((composer() as HTMLTextAreaElement).value).toContain('Keep this draft')
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()
    })

    it('evicts paste blocks for the closed session so re-presenting the id starts clean', () => {
      const destroySessionFn = vi.fn()
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: twoSessions,
        activeSessionId: 's1',
        destroySession: destroySessionFn,
      }
      const { rerender } = render(<App />)

      // Paste oversized text into the composer of session s1 — this calls
      // App.handleLargePaste which stashes a PastedTextBlock in
      // `pastedTextBlocksRef.current` under key 's1' and renders a chip.
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [],
          items: [],
          getData: (type: string) => (type === 'text/plain' ? bigText(30) : ''),
        },
      })
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()

      // Click the close (×) button on s1's tab. SessionBar hides the close
      // button when only one session remains, so we need ≥2 sessions for
      // this to render at all. #5206 — closing now opens the ConfirmDialog;
      // confirm it to proceed with the teardown.
      const s1Tab = screen.getByTestId('session-tab-s1')
      fireEvent.click(within(s1Tab).getByTestId('tab-close'))
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
      expect(destroySessionFn).toHaveBeenCalledWith('s1')

      // Simulate the store completing destruction: s1 is gone, s2 is active.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions.filter(s => s.sessionId !== 's1'),
        activeSessionId: 's2',
      }
      rerender(<App />)
      // Sanity: no chips for s2 (it never had a paste).
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()

      // Now re-present a session with id 's1' (proxy for the dashboard
      // rehydrating, or a new session that happened to receive the same
      // id). If handleCloseSession had not cleaned up `pastedTextBlocksRef`,
      // the stale block would re-appear here — exactly the memory-leak
      // failure mode #3800 describes.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      rerender(<App />)
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()
    })

    it('retains paste blocks through input recovery and evicts them only on actual removal', () => {
      const destroySessionFn = vi.fn()
      const createSessionFn = vi.fn(() => 'recovery')
      const wedged = [{
        sessionId: 's1', name: 'Wedged', cwd: '/tmp', type: 'cli' as const,
        hasTerminal: true, model: null, permissionMode: null, isBusy: false,
        createdAt: 1, conversationId: null, provider: 'claude-sdk',
        worktree: false, stdinForwardingDisabled: true,
      }]
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: wedged,
        activeSessionId: 's1',
        destroySession: destroySessionFn,
        createSession: createSessionFn,
      }
      const { rerender } = render(<App />)

      // Stage a collapsed paste in s1's composer.
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [],
          items: [],
          getData: (type: string) => (type === 'text/plain' ? bigText(30) : ''),
        },
      })
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('stdin-disabled-restart-button'))
      expect(createSessionFn).toHaveBeenCalledTimes(1)
      expect(destroySessionFn).not.toHaveBeenCalled()

      const replacement = { ...wedged[0]!, sessionId: 's1-restart', name: 'New 1 — Wedged', stdinForwardingDisabled: false }
      stateOverrides = {
        ...stateOverrides, sessions: [...wedged, replacement], activeSessionId: replacement.sessionId,
        createConfirmedSessions: { recovery: replacement.sessionId },
      }
      rerender(<App />)
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()
      stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
      rerender(<App />)
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()
      expect(destroySessionFn).not.toHaveBeenCalled()

      // A later, separate close removes the original. Reusing its ID must
      // still start with an empty draft (#3800).
      stateOverrides = { ...stateOverrides, sessions: [replacement], activeSessionId: replacement.sessionId }
      rerender(<App />)
      stateOverrides = {
        ...stateOverrides,
        sessions: [{ ...wedged[0]!, stdinForwardingDisabled: false }],
        activeSessionId: 's1',
      }
      rerender(<App />)
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()
    })
  })

  describe('Composer ref reconciliation against session_list (#3977)', () => {
    // #3977: the server can remove a session from `sessions[]` without the
    // dashboard having called `handleCloseSession` locally — another client
    // closes the session, the supervisor culls it, the server cold-restarts
    // and rebuilds session_list from disk without the dead entries, or the
    // user switches servers. In every one of those paths the per-session
    // composer refs (`inputDraftsRef`, `pastedTextBlocksRef`,
    // `pastedTextNextIdRef`) would leak the dead sessionId's entries for the
    // lifetime of <App />. The fix subscribes to `sessions[]` and reconciles
    // the refs whenever an entry disappears from the list. These tests prove
    // the eviction is observable: a session whose composer had a paste chip,
    // once removed from `sessions[]` by anything other than the local close
    // handler, must not "remember" it when its sessionId reappears.
    function bigText(lines: number, charsPerLine = 100): string {
      const line = 'x'.repeat(charsPerLine)
      return Array(lines).fill(line).join('\n')
    }

    const twoSessions = [
      {
        sessionId: 's1', name: 'One', cwd: '/tmp', type: 'cli' as const,
        hasTerminal: true, model: null, permissionMode: null, isBusy: false,
        createdAt: 1, conversationId: null, provider: 'claude-sdk', worktree: false,
      },
      {
        sessionId: 's2', name: 'Two', cwd: '/tmp', type: 'cli' as const,
        hasTerminal: true, model: null, permissionMode: null, isBusy: false,
        createdAt: 2, conversationId: null, provider: 'claude-sdk', worktree: false,
      },
    ]

    it('evicts paste blocks when a session vanishes from session_list (server-driven removal)', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      const { rerender } = render(<App />)

      // Stage a collapsed paste on s1.
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [],
          items: [],
          getData: (type: string) => (type === 'text/plain' ? bigText(30) : ''),
        },
      })
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()

      // Simulate a server-driven `session_list` broadcast that drops s1 —
      // NOT the local close handler. Active id moves to s2.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions.filter(s => s.sessionId !== 's1'),
        activeSessionId: 's2',
      }
      rerender(<App />)
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()

      // Re-present a session with id s1 (the dashboard rebinds to the same
      // id, or a new session happens to reuse it). If the ref entry leaked,
      // the stale paste chip would resurrect here — the failure mode #3977
      // describes for the broadcast-driven removal path.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      rerender(<App />)
      expect(screen.queryByTestId('pasted-text-chips')).not.toBeInTheDocument()
    })

    it('evicts the typed draft when a session vanishes from session_list', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      const { rerender } = render(<App />)

      // Type a draft into s1.
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.change(textarea, { target: { value: 'draft for s1' } })
      expect((textarea as HTMLTextAreaElement).value).toBe('draft for s1')

      // Server-driven removal of s1 (broadcast, not local close).
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions.filter(s => s.sessionId !== 's1'),
        activeSessionId: 's2',
      }
      rerender(<App />)

      // Re-present s1 — the draft must not resurrect from `inputDraftsRef`.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      rerender(<App />)
      const restored = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
      expect(restored.value).toBe('')
    })

    it('preserves composer state for sessions that remain in session_list', () => {
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: twoSessions,
        activeSessionId: 's1',
      }
      const { rerender } = render(<App />)

      // Paste in s1.
      const textarea = screen.getByRole('textbox', { name: /message input/i })
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [],
          items: [],
          getData: (type: string) => (type === 'text/plain' ? bigText(30) : ''),
        },
      })
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()

      // Server-driven removal of s2 — s1 stays in the list, so its paste
      // chip must survive the reconciliation pass.
      stateOverrides = {
        ...stateOverrides,
        sessions: twoSessions.filter(s => s.sessionId !== 's2'),
        activeSessionId: 's1',
      }
      rerender(<App />)
      expect(screen.getByTestId('pasted-text-chips')).toBeInTheDocument()
    })
  })

  // #4372 — a11y: handleSidebarContextMenu must move focus to the row before
  // opening the SessionContextMenu. PR #4369 added focus restoration on
  // menu unmount that returns focus to whatever was document.activeElement
  // at open time; a right-click does not move focus by default, so without
  // this the captured "trigger" is whatever was last clicked (often the
  // composer textarea) and Esc lands focus there, not on the row.
  describe('right-click focuses the sidebar row before opening the menu (#4372)', () => {
    const connectedState = {
      connectionPhase: 'connected' as const,
      sessions: [
        { sessionId: 's1', name: 'Alpha', cwd: '/tmp/repo', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
    }

    it('calls focus() on the right-clicked row before opening the menu', () => {
      // We can't assert `document.activeElement === row` after the contextMenu
      // event finishes — SessionContextMenu's mount effect focuses its first
      // item, so by the time the assertion runs the menu has stolen focus.
      // What we *can* pin down is that the handler invokes `focus()` on the
      // row element itself (so SessionContextMenu's mount-effect capture of
      // `document.activeElement` lands on the row). Spy on the row's focus.
      stateOverrides = connectedState
      render(<App />)
      const row = screen.getByTestId('session-item-s1')
      const focusSpy = vi.spyOn(row, 'focus')
      fireEvent.contextMenu(row)
      expect(focusSpy).toHaveBeenCalled()
    })

    it('returns focus to the row when the menu is dismissed (Esc)', () => {
      // End-to-end: the user right-clicks the row from the composer textarea,
      // navigates the menu, then dismisses with Esc. PR #4369 added the
      // focus-restoration cleanup; #4372 ensures the *captured* trigger is
      // the row (not the composer) by focusing it first in the handler. We
      // assert both halves: the menu opens, then Esc lands focus on the row.
      stateOverrides = connectedState
      render(<App />)
      const textarea = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
      textarea.focus()
      expect(document.activeElement).toBe(textarea)

      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      // Sanity: the menu is open and its first item should be focused.
      const menu = screen.getByRole('menu')
      expect(menu).toBeInTheDocument()

      // Esc dismisses the menu. SessionContextMenu listens at document scope
      // for keydown today; firing on the menu element (rather than directly
      // on `document`) lets the event bubble through the standard user-facing
      // path, so this test stays green if the listener is later scoped to
      // the menu itself.
      fireEvent.keyDown(menu, { key: 'Escape' })

      // The menu should be gone, and focus restored to the row (NOT the
      // textarea, which would indicate the pre-#4372 bug).
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(document.activeElement).toBe(row)
    })

    it.each(['?', 'shift+?'])('keeps focus in Shortcut Help when %s dismisses the menu and returns it to the row on Escape (#10341)', (binding) => {
      // KeybindCapture records Shift+/ as shift+? on a US keyboard.
      if (binding === 'shift+?') {
        const registry = createShortcutRegistry(DEFAULT_SHORTCUTS)
        registry.setBinding('help.toggle', binding)
        __setSharedRegistryForTesting(registry)
      }
      stateOverrides = connectedState
      render(<App />)
      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      const item = within(screen.getByRole('menu')).getAllByRole('menuitem')[0]!
      expect(item).toHaveFocus()

      fireEvent.keyDown(item, binding === 'shift+?' ? { key: '?', code: 'Slash', shiftKey: true } : { key: '?' })

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      const help = screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })
      const close = within(help).getByRole('button', { name: 'Close shortcuts' })
      expect(close).toHaveFocus()
      fireEvent.keyDown(close, { key: 'Escape' })
      expect(help).not.toBeInTheDocument()
      expect(row).toHaveFocus()
    })

    it('returns to the control that had focus if it left the menu before Help opened (#10341)', () => {
      stateOverrides = connectedState
      render(<App />)
      fireEvent.contextMenu(screen.getByTestId('session-item-s1'))
      const toggle = screen.getByTestId('sidebar-toggle')
      toggle.focus()
      fireEvent.keyDown(toggle, { key: '?' })
      const close = screen.getByRole('button', { name: 'Close shortcuts' })
      expect(close).toHaveFocus()
      fireEvent.keyDown(close, { key: 'Escape' })
      expect(toggle).toHaveFocus()
    })

    it('leaves deliberately moved focus alone when Shortcut Help closes (#10341)', () => {
      stateOverrides = connectedState
      render(<App />)
      fireEvent.contextMenu(screen.getByTestId('session-item-s1'))
      fireEvent.keyDown(document.activeElement!, { key: '?' })
      const close = screen.getByRole('button', { name: 'Close shortcuts' })
      expect(close).toHaveFocus()
      const input = screen.getByRole('textbox', { name: /message input/i })
      input.focus()
      fireEvent.click(close)
      expect(close).not.toBeInTheDocument()
      expect(input).toHaveFocus()
    })

    it('returns focus to the row on an outside press without a modal (#10341)', () => {
      stateOverrides = connectedState
      render(<App />)
      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true)
      fireEvent.mouseDown(document.body)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(row).toHaveFocus()
    })

    // Parallel to the session-row case above, but for repo headers — the
    // case the first pass of #4372 missed because the onContextMenu listener
    // used to be on the inner `.sidebar-repo-header` (no tabIndex, no role)
    // instead of the outer `.sidebar-repo` treeitem. Without the Sidebar
    // structural fix, this test would fail: focus would stay on the textarea
    // (because focus() on the unfocusable header is a no-op) and Esc would
    // land focus on document.body or the textarea, not the treeitem.
    it('returns focus to the repo treeitem when the menu is dismissed (Esc)', () => {
      stateOverrides = connectedState
      render(<App />)
      const textarea = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
      textarea.focus()
      expect(document.activeElement).toBe(textarea)

      // App derives repos from sessions; our s1 session cwd is /tmp/repo,
      // which produces a `repo-header-/tmp/repo` testid on the header.
      const header = screen.getByTestId('repo-header-/tmp/repo')
      const treeitem = header.closest('[role="treeitem"]') as HTMLElement | null
      expect(treeitem).not.toBeNull()

      // Right-click on the inner header. The listener now lives on the
      // outer treeitem, so the contextmenu event bubbles up and the
      // handler's event.currentTarget is the focusable treeitem.
      fireEvent.contextMenu(header)
      const menu = screen.getByRole('menu')
      expect(menu).toBeInTheDocument()

      fireEvent.keyDown(menu, { key: 'Escape' })

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(document.activeElement).toBe(treeitem)
    })
  })

  // #4673 — Tauri WKWebView's `navigator.clipboard.writeText` silently
  // resolves without writing to the OS clipboard, which made the "Copied!"
  // check mark flash on a transcript that was never actually copied. The
  // copy callback now routes through the `writeText` helper and only marks
  // the button as copied when the helper reports success.
  describe('handleCopyTranscript copy indicator (#4673)', () => {
    const connectedWithMessages = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
      getActiveSessionState: () => ({
        messages: [
          { id: 'msg-1', type: 'user_input', content: 'hello', timestamp: 1 },
          { id: 'msg-2', type: 'response', content: 'hi back', timestamp: 2 },
        ],
        streamingMessageId: null,
        activeModel: null,
        permissionMode: null,
        contextUsage: null,
        sessionCost: null,
        isIdle: true,
        activeAgents: [],
        isPlanPending: false,
      }),
    }

    // #4974 — Copy transcript moved into the header overflow menu. The
    // helper opens the menu and returns the "Copy transcript" item so
    // each test reads as: open → click → assert. We re-query the item
    // after the click because the App rerenders the menu when
    // `transcriptCopied` flips, which can rebind the DOM node.
    const openOverflowAndGetCopyItem = () => {
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      return screen.getByTestId('header-overflow-item-copy-transcript')
    }

    it('does NOT flash the check mark when the clipboard helper returns false', async () => {
      clipboardWriteTextMock.mockResolvedValue(false)
      stateOverrides = connectedWithMessages
      render(<App />)

      const item = openOverflowAndGetCopyItem()
      // Title before click reflects the not-copied state (no "Copied!").
      expect(item.getAttribute('title')).not.toContain('Copied!')

      fireEvent.click(item)
      await waitFor(() => {
        expect(clipboardWriteTextMock).toHaveBeenCalledTimes(1)
      })

      // Indicator must NOT flip — the OS clipboard was never written.
      // The menu closes after a click; re-open and re-read the item.
      const after = openOverflowAndGetCopyItem()
      expect(after.textContent).not.toContain('✓')
      expect(after.getAttribute('title')).not.toContain('Copied!')
    })

    it('DOES flash the check mark when the clipboard helper returns true', async () => {
      clipboardWriteTextMock.mockResolvedValue(true)
      stateOverrides = connectedWithMessages
      render(<App />)

      const item = openOverflowAndGetCopyItem()
      fireEvent.click(item)

      await waitFor(() => {
        expect(clipboardWriteTextMock).toHaveBeenCalledTimes(1)
      })
      // Re-open the menu — `transcriptCopied` flipped to true so the
      // item now renders the check glyph + "Copied!" title.
      const after = openOverflowAndGetCopyItem()
      await waitFor(() => {
        expect(after.textContent).toContain('✓')
      })
      expect(after.getAttribute('title')).toContain('Copied!')
    })

    // #4629 — the original bug was that a failed clipboard write would
    // silently swallow the failure and the "Copied!" tooltip flashed
    // anyway. PR #4676 (for #4673) fixed the misleading flash but the
    // user still got zero feedback when the write fell through. The third
    // acceptance criterion on #4629 explicitly calls this out: "If
    // clipboard write fails, user sees an error (not a misleading
    // 'Copied!' tooltip)". Surface a server-error toast so the user knows
    // the OS clipboard wasn't actually written.
    it('surfaces a server-error toast when the clipboard helper returns false (#4629)', async () => {
      clipboardWriteTextMock.mockResolvedValue(false)
      stateOverrides = connectedWithMessages
      render(<App />)

      const item = openOverflowAndGetCopyItem()
      fireEvent.click(item)

      await waitFor(() => {
        expect(addServerErrorMock).toHaveBeenCalledTimes(1)
      })
      const firstCall = addServerErrorMock.mock.calls[0]
      expect(firstCall).toBeDefined()
      const [message, action, severity] = firstCall!
      expect(message).toMatch(/clipboard/i)
      // #4870 — a failed clipboard write is non-destructive (the user just
      // needs to retry). Match the #4148 convention by tagging the toast
      // as a 'warning' so it renders yellow rather than the red 'error'
      // reserved for STREAM_ERROR / ABORT. The recovery `action` slot
      // stays undefined because we have nothing meaningful to wire a
      // one-click retry to from this call site.
      expect(action).toBeUndefined()
      expect(severity).toBe('warning')
      // Must NOT also flash the success indicator (that was the #4673 bug;
      // this test pins the negative too so a future regression on either
      // axis is caught). Re-open the menu to read the current row state.
      const after = openOverflowAndGetCopyItem()
      expect(after.textContent).not.toContain('✓')
    })

    it('does NOT surface a server-error toast on a successful copy (#4629)', async () => {
      clipboardWriteTextMock.mockResolvedValue(true)
      stateOverrides = connectedWithMessages
      render(<App />)

      const item = openOverflowAndGetCopyItem()
      fireEvent.click(item)

      // Wait for the clipboard write to resolve (state-only assertion —
      // keeps the waitFor callback side-effect-free per RTL guidance;
      // re-opening the menu inside the retry loop would toggle it open
      // and closed on each tick and make the test non-deterministic).
      await waitFor(() => {
        expect(clipboardWriteTextMock).toHaveBeenCalledTimes(1)
      })
      // `transcriptCopied` flipped to true — re-open the menu and read
      // the row's current glyph.
      const after = openOverflowAndGetCopyItem()
      expect(after.textContent).toContain('✓')
      expect(addServerErrorMock).not.toHaveBeenCalled()
    })
  })

  // A warning-severity notice lives in `serverErrors` like an error one, so its
  // close control must dismiss it from there (it used to be sent to the info list
  // and did nothing).
  describe('toast close control routes by list, not by colour', () => {
    const entry = (id: string, severity?: 'warning') => ({
      id, category: 'general', message: `message ${id}`, recoverable: true, timestamp: 1, ...(severity ? { severity } : {}),
    })

    it('a warning-severity entry is dismissed through dismissServerError', () => {
      const dismissServerError = vi.fn()
      const dismissInfoNotification = vi.fn()
      stateOverrides = { serverErrors: [entry('w1', 'warning')], dismissServerError, dismissInfoNotification }
      render(<App />)
      fireEvent.click(screen.getByTestId('toast-close-w1'))
      expect(dismissServerError).toHaveBeenCalledWith('w1')
      expect(dismissInfoNotification).not.toHaveBeenCalled()
    })

    it('an error entry still goes to dismissServerError', () => {
      const dismissServerError = vi.fn()
      const dismissInfoNotification = vi.fn()
      stateOverrides = { serverErrors: [entry('e1')], dismissServerError, dismissInfoNotification }
      render(<App />)
      fireEvent.click(screen.getByTestId('toast-close-e1'))
      expect(dismissServerError).toHaveBeenCalledWith('e1')
      expect(dismissInfoNotification).not.toHaveBeenCalled()
    })

    it('an info notification still goes to dismissInfoNotification', () => {
      const dismissServerError = vi.fn()
      const dismissInfoNotification = vi.fn()
      stateOverrides = { infoNotifications: [{ id: 'i1', message: 'info one' }], dismissServerError, dismissInfoNotification }
      render(<App />)
      fireEvent.click(screen.getByTestId('toast-close-i1'))
      expect(dismissInfoNotification).toHaveBeenCalledWith('i1')
      expect(dismissServerError).not.toHaveBeenCalled()
    })
  })

  // #4871 — the sidebar context-menu's copyToClipboard callback (used for
  // "Copy path" on session/repo rows and "Copy Conversation ID" on
  // resumable rows) routed through `clipboardWriteText` but explicitly
  // "fell through quietly" on failure — the same Tauri-WKWebView /
  // non-secure-context failure modes that motivated #4629 left the user
  // with zero feedback and a stale paste. PR #4857 fixed the
  // handleCopyTranscript path; this is the sibling fix. The callback now
  // surfaces a 'warning'-severity toast (per #4870 — a failed clipboard
  // write is non-destructive, not red-error-worthy).
  describe('sidebar copyToClipboard callback failure feedback (#4871)', () => {
    const connectedWithRepoSession = {
      connectionPhase: 'connected' as const,
      sessions: [{
        sessionId: 's1',
        name: 'Alpha',
        cwd: '/tmp/repo',
        type: 'cli' as const,
        hasTerminal: true,
        model: null,
        permissionMode: null,
        isBusy: false,
        createdAt: Date.now(),
        conversationId: null,
      }],
      activeSessionId: 's1',
    }

    it('surfaces a warning-severity toast when the clipboard helper returns false', async () => {
      clipboardWriteTextMock.mockResolvedValue(false)
      stateOverrides = connectedWithRepoSession
      render(<App />)

      // Right-click the session row to open the sidebar context menu, then
      // click "Copy path" — the same callback that wires "Copy Conversation
      // ID" on resumable rows. The session-row path is easier to bootstrap
      // (no conversationHistory fixture required).
      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      const menu = screen.getByRole('menu')
      expect(menu).toBeInTheDocument()

      const copyPath = within(menu).getByRole('menuitem', { name: /copy path/i })
      fireEvent.click(copyPath)

      await waitFor(() => {
        expect(clipboardWriteTextMock).toHaveBeenCalledWith('/tmp/repo')
      })
      await waitFor(() => {
        expect(addServerErrorMock).toHaveBeenCalledTimes(1)
      })
      const firstCall = addServerErrorMock.mock.calls[0]
      expect(firstCall).toBeDefined()
      const [message, action, severity] = firstCall!
      expect(message).toMatch(/clipboard/i)
      // Severity arg pinned to 'warning' (#4870 convention).
      expect(action).toBeUndefined()
      expect(severity).toBe('warning')
    })

    it('does NOT surface a toast on a successful copy (no green confirmation by design)', async () => {
      clipboardWriteTextMock.mockResolvedValue(true)
      stateOverrides = connectedWithRepoSession
      render(<App />)

      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      const menu = screen.getByRole('menu')
      const copyPath = within(menu).getByRole('menuitem', { name: /copy path/i })
      fireEvent.click(copyPath)

      await waitFor(() => {
        expect(clipboardWriteTextMock).toHaveBeenCalledWith('/tmp/repo')
      })
      // Resolve the microtask so the .then() handler runs.
      await Promise.resolve()
      expect(addServerErrorMock).not.toHaveBeenCalled()
    })
  })

  // #9546 — with sessions open the Welcome screen is gone, so outside
  // conversations (Claude transcripts and Codex threads) are taken over from the
  // sidebar's resumable rows, under the group of their project.
  describe('sidebar resumable rows: take over a conversation while sessions are open (#9546)', () => {
    const CONV_OPEN = '11111111-1111-4111-8111-111111111111'
    const CONV_CLAUDE = '22222222-2222-4222-8222-222222222222'
    const CONV_CODEX = '33333333-3333-4333-8333-333333333333'
    const CONV_OTHER = '44444444-4444-4444-8444-444444444444'
    const conv = (conversationId: string, cwd: string, extra: Record<string, unknown> = {}) => ({
      conversationId, project: null, projectName: 'p', modifiedAt: '2026-12-05T00:00:00.000Z',
      modifiedAtMs: Date.UTC(2026, 11, 5), sizeBytes: 1, preview: `preview ${conversationId.slice(0, 4)}`, cwd, ...extra,
    })
    const oneSession = (conversationId: string | null = CONV_OPEN) => ([{
      sessionId: 's1', name: 'Alpha', cwd: '/tmp/repo', type: 'cli' as const, hasTerminal: true,
      model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId,
    }])
    const connected = (extra: Record<string, unknown> = {}) => ({
      connectionPhase: 'connected' as const, sessions: oneSession(), hasSessionList: true, activeSessionId: 's1', ...extra,
    })

    it('lists a project\'s conversations under its open session, leaving out the one open here, and marks provider and in-use', () => {
      stateOverrides = connected({
        conversationHistory: [
          conv(CONV_OPEN, '/tmp/repo'),
          conv(CONV_CLAUDE, '/tmp/repo'),
          conv(CONV_CODEX, '/tmp/repo', { provider: 'codex', inUse: true, inUseBy: 'codex' }),
        ],
      })
      render(<App />)
      expect(screen.queryByTestId(`resumable-item-${CONV_OPEN}`)).not.toBeInTheDocument()
      expect(screen.getByTestId(`resumable-item-${CONV_CLAUDE}`)).toBeInTheDocument()
      expect(screen.getByTestId(`resumable-item-${CONV_CODEX}`)).toBeInTheDocument()
      expect(screen.getByTestId(`resumable-provider-${CONV_CODEX}`)).toHaveTextContent('Codex')
      expect(screen.getByTestId(`resumable-in-use-${CONV_CODEX}`)).toHaveTextContent('Open in Codex')
      expect(screen.queryByTestId(`resumable-provider-${CONV_CLAUDE}`)).not.toBeInTheDocument()
      expect(screen.queryByTestId(`resumable-in-use-${CONV_CLAUDE}`)).not.toBeInTheDocument()
    })

    it('gives a project with no open session its own group', () => {
      stateOverrides = connected({ conversationHistory: [conv(CONV_OTHER, '/tmp/other')] })
      render(<App />)
      expect(screen.getByTestId('sidebar-repo-/tmp/other')).toBeInTheDocument()
      expect(screen.getByTestId(`resumable-item-${CONV_OTHER}`)).toBeInTheDocument()
    })

    it('bounds the list: five per project, three projects without an open session', () => {
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
      const history = [
        ...Array.from({ length: 8 }, (_, i) => conv(id(i), '/tmp/repo', { modifiedAtMs: 9_000 - i })),
        ...Array.from({ length: 5 }, (_, i) => conv(id(100 + i), `/tmp/extra-${i}`, { modifiedAtMs: 5_000 - i })),
      ]
      stateOverrides = connected({ conversationHistory: history })
      const { container } = render(<App />)
      expect(container.querySelectorAll('[data-testid^="resumable-item-"]').length).toBe(5 + 3)
      expect(screen.getByTestId(`resumable-item-${id(0)}`)).toBeInTheDocument()
      expect(screen.queryByTestId(`resumable-item-${id(5)}`)).not.toBeInTheDocument()
      expect(screen.getByTestId('sidebar-repo-/tmp/extra-2')).toBeInTheDocument()
      expect(screen.queryByTestId('sidebar-repo-/tmp/extra-3')).not.toBeInTheDocument()
    })

    it('clicking a Codex row resumes it WITH its provider and cwd', () => {
      const resumeConversation = vi.fn()
      stateOverrides = connected({
        resumeConversation,
        conversationHistory: [conv(CONV_CODEX, '/tmp/repo', { provider: 'codex' })],
      })
      render(<App />)
      fireEvent.click(screen.getByTestId(`resumable-item-${CONV_CODEX}`))
      expect(resumeConversation).toHaveBeenCalledWith(CONV_CODEX, '/tmp/repo', 'codex')
    })

    it('a Claude row resumes without a provider', () => {
      const resumeConversation = vi.fn()
      stateOverrides = connected({ resumeConversation, conversationHistory: [conv(CONV_CLAUDE, '/tmp/repo')] })
      render(<App />)
      fireEvent.click(screen.getByTestId(`resumable-item-${CONV_CLAUDE}`))
      expect(resumeConversation).toHaveBeenCalledWith(CONV_CLAUDE, '/tmp/repo', null)
    })

    it('Enter on a focused row resumes it', () => {
      const resumeConversation = vi.fn()
      stateOverrides = connected({
        resumeConversation,
        conversationHistory: [conv(CONV_CODEX, '/tmp/repo', { provider: 'codex' })],
      })
      render(<App />)
      const row = screen.getByTestId(`resumable-item-${CONV_CODEX}`)
      row.focus()
      fireEvent.keyDown(row, { key: 'Enter' })
      expect(resumeConversation).toHaveBeenCalledWith(CONV_CODEX, '/tmp/repo', 'codex')
    })

    it('the context menu resumes a Codex row with its provider', () => {
      const resumeConversation = vi.fn()
      stateOverrides = connected({
        resumeConversation,
        conversationHistory: [conv(CONV_CODEX, '/tmp/repo', { provider: 'codex' })],
      })
      render(<App />)
      fireEvent.contextMenu(screen.getByTestId(`resumable-item-${CONV_CODEX}`))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /resume codex thread/i }))
      expect(resumeConversation).toHaveBeenCalledWith(CONV_CODEX, '/tmp/repo', 'codex')
    })

    it('re-requests the list on reconnect, and not while disconnected', () => {
      const fetchConversationHistory = vi.fn()
      stateOverrides = connected({ connectionPhase: 'disconnected', fetchConversationHistory })
      const { rerender } = render(<App />)
      expect(fetchConversationHistory).not.toHaveBeenCalled()
      stateOverrides = connected({ fetchConversationHistory })
      rerender(<App />)
      expect(fetchConversationHistory).toHaveBeenCalledTimes(1)
    })

    it('re-requests the list when a session is created or closed, not on every render', () => {
      const fetchConversationHistory = vi.fn()
      stateOverrides = connected({ fetchConversationHistory })
      const { rerender } = render(<App />)
      expect(fetchConversationHistory).toHaveBeenCalledTimes(1)
      rerender(<App />)
      expect(fetchConversationHistory).toHaveBeenCalledTimes(1)
      stateOverrides = connected({
        fetchConversationHistory,
        sessions: [...oneSession(), { ...oneSession()[0]!, sessionId: 's2', conversationId: null }],
      })
      rerender(<App />)
      expect(fetchConversationHistory).toHaveBeenCalledTimes(2)
      stateOverrides = connected({ fetchConversationHistory })
      rerender(<App />)
      expect(fetchConversationHistory).toHaveBeenCalledTimes(3)
    })
  })

  // #7329 — rename used to be double-click-on-the-tab only. The sidebar row's
  // context menu now offers Rename and drives the SAME inline editor in the
  // tab strip (one editor, two entry points).
  describe('sidebar row Rename starts the tab-strip inline rename (#7329)', () => {
    const twoSessionState = () => ({
      connectionPhase: 'connected' as const,
      sessions: [
        { sessionId: 's1', name: 'Alpha', cwd: '/tmp/repo', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
        { sessionId: 's2', name: 'Beta', cwd: '/tmp/repo', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
    })

    it('sidebar right-click → Rename opens the inline input on that session tab; Enter renames', () => {
      const renameSession = vi.fn()
      stateOverrides = { ...twoSessionState(), renameSession }
      render(<App />)
      fireEvent.contextMenu(screen.getByTestId('session-item-s2'))
      const menu = screen.getByRole('menu')
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      const input = within(screen.getByTestId('session-tab-s2')).getByDisplayValue('Beta')
      expect(document.activeElement).toBe(input)
      fireEvent.change(input, { target: { value: 'Gamma' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(renameSession).toHaveBeenCalledWith('s2', 'Gamma')
    })

    it('a consumed request does not re-open the editor when the tab strip remounts', () => {
      stateOverrides = { ...twoSessionState(), renameSession: vi.fn() }
      const { rerender } = render(<App />)
      fireEvent.contextMenu(screen.getByTestId('session-item-s2'))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' }))
      fireEvent.keyDown(within(screen.getByTestId('session-tab-s2')).getByDisplayValue('Beta'), { key: 'Escape' })
      // Tab strip unmounts with no sessions, then remounts when they return.
      stateOverrides = { ...twoSessionState(), sessions: [], activeSessionId: null, renameSession: vi.fn() }
      rerender(<App />)
      expect(screen.queryByTestId('session-bar')).toBeNull()
      stateOverrides = { ...twoSessionState(), renameSession: vi.fn() }
      rerender(<App />)
      expect(screen.getByTestId('session-tab-s2')).toBeInTheDocument()
      expect(document.querySelector('.tab-rename-input')).toBeNull()
    })

    it('a second sidebar Rename on the same session after cancelling re-opens the editor', () => {
      stateOverrides = { ...twoSessionState(), renameSession: vi.fn() }
      render(<App />)
      for (let i = 0; i < 2; i++) {
        fireEvent.contextMenu(screen.getByTestId('session-item-s2'))
        fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' }))
        const input = within(screen.getByTestId('session-tab-s2')).getByDisplayValue('Beta')
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(document.querySelector('.tab-rename-input')).toBeNull()
      }
    })
  })

  // #7330 — a repo group header's label is derived from the session cwd, so it
  // could not be renamed. The header's context menu (right-click, ContextMenu
  // key, Shift+F10) now offers Rename, which edits the label inline and stores
  // it by group path next to the sidebar orderings.
  describe('sidebar repo-group Rename (#7330)', () => {
    const REPO = '/tmp/fixture'
    const headerId = `repo-header-${REPO}`
    const repoState = () => ({
      connectionPhase: 'connected' as const,
      sessions: [
        { sessionId: 's1', name: 'Alpha', cwd: REPO, type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
      ],
      activeSessionId: 's1',
    })
    const groupLabel = () => screen.getByTestId(headerId).querySelector('.sidebar-repo-name')?.textContent
    const startRename = () => {
      fireEvent.contextMenu(screen.getByTestId(headerId))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' }))
      return screen.getByTestId(`repo-rename-input-${REPO}`) as HTMLInputElement
    }
    const resetNames = () => persistSidebarRepoNames({})
    beforeEach(resetNames)
    afterEach(resetNames)

    it('defaults to the label derived from the cwd', () => {
      stateOverrides = repoState()
      render(<App />)
      expect(groupLabel()).toBe('fixture')
    })

    it('right-click → Rename opens a focused inline input prefilled with the label; Enter commits', () => {
      stateOverrides = repoState()
      render(<App />)
      const input = startRename()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(input.value).toBe('fixture')
      expect(document.activeElement).toBe(input)
      fireEvent.change(input, { target: { value: '  Renamed  ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(screen.queryByTestId(`repo-rename-input-${REPO}`)).toBeNull()
      expect(groupLabel()).toBe('Renamed')
      // Focus returns to the group's treeitem so the keyboard user keeps place.
      expect(document.activeElement).toBe(screen.getByTestId(headerId).closest('[role="treeitem"]'))
    })

    it('Escape cancels without changing the label', () => {
      stateOverrides = repoState()
      render(<App />)
      const input = startRename()
      fireEvent.change(input, { target: { value: 'Discarded' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(screen.queryByTestId(`repo-rename-input-${REPO}`)).toBeNull()
      expect(groupLabel()).toBe('fixture')
      expect(Object.keys(localStorage).some(k => k.includes('sidebar_repo_names'))).toBe(false)
    })

    it('survives an app remount (reload)', () => {
      stateOverrides = repoState()
      const first = render(<App />)
      const input = startRename()
      fireEvent.change(input, { target: { value: 'Kept' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      first.unmount()
      render(<App />)
      expect(groupLabel()).toBe('Kept')
    })

    it('clearing the name restores the derived label, and that survives a remount too', () => {
      stateOverrides = repoState()
      const first = render(<App />)
      let input = startRename()
      fireEvent.change(input, { target: { value: 'Temp' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(groupLabel()).toBe('Temp')
      input = startRename()
      expect(input.value).toBe('Temp')
      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(groupLabel()).toBe('fixture')
      first.unmount()
      render(<App />)
      expect(groupLabel()).toBe('fixture')
    })

    it('the ContextMenu key on a focused group opens the menu; Rename then Enter works from the keyboard', () => {
      stateOverrides = repoState()
      render(<App />)
      const treeitem = screen.getByTestId(headerId).closest('[role="treeitem"]') as HTMLElement
      treeitem.focus()
      fireEvent.keyDown(treeitem, { key: 'ContextMenu' })
      const menu = screen.getByRole('menu')
      // Menu opens on its first item; arrow to Rename and activate with Enter.
      const rename = within(menu).getByRole('menuitem', { name: 'Rename' })
      let guard = 0
      while (document.activeElement !== rename && guard++ < 10) {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' })
      }
      expect(document.activeElement).toBe(rename)
      fireEvent.keyDown(rename, { key: 'Enter' })
      const input = screen.getByTestId(`repo-rename-input-${REPO}`) as HTMLInputElement
      expect(document.activeElement).toBe(input)
      fireEvent.change(input, { target: { value: 'ViaKeys' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(groupLabel()).toBe('ViaKeys')
    })

    it('Shift+F10 on a focused group opens the same menu', () => {
      stateOverrides = repoState()
      render(<App />)
      const treeitem = screen.getByTestId(headerId).closest('[role="treeitem"]') as HTMLElement
      treeitem.focus()
      fireEvent.keyDown(treeitem, { key: 'F10', shiftKey: true })
      expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    })

    it('typing in the input does not toggle the group or leak keys to the tree', () => {
      stateOverrides = repoState()
      render(<App />)
      const input = startRename()
      const row = screen.getByTestId(headerId).closest('[role="treeitem"]') as HTMLElement
      expect(row.getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(input)
      fireEvent.keyDown(input, { key: ' ' })
      fireEvent.keyDown(input, { key: 'ArrowLeft' })
      // Shift+F10 inside the input must not open the group's context menu.
      fireEvent.keyDown(input, { key: 'F10', shiftKey: true })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(row.getAttribute('aria-expanded')).toBe('true')
      expect(row.getAttribute('draggable')).toBe('false')
    })

    it('a worktree-grouped repo renames with no special case (keyed by the group path)', () => {
      const chroxy = '/Users/me/Projects/chroxy'
      stateOverrides = {
        connectionPhase: 'connected' as const,
        // Worktree-ONLY group: the group key (repoCwd) differs from the
        // session's cwd (opaque hex), so a name looked up by cwd would miss.
        sessions: [
          { sessionId: 's2', name: 'WT', cwd: '/Users/me/.chroxy/worktrees/34914672f8578ecdf71accf8f8aec47e', repoCwd: chroxy, type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: 2, conversationId: null, provider: 'claude-sdk', worktree: true },
        ],
        activeSessionId: 's2',
      }
      const first = render(<App />)
      fireEvent.contextMenu(screen.getByTestId(`repo-header-${chroxy}`))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' }))
      const input = screen.getByTestId(`repo-rename-input-${chroxy}`)
      fireEvent.change(input, { target: { value: 'Chroxy main' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(screen.getByTestId(`repo-header-${chroxy}`).querySelector('.sidebar-repo-name')?.textContent).toBe('Chroxy main')
      // The stored name must also be found again on a fresh mount.
      first.unmount()
      render(<App />)
      expect(screen.getByTestId(`repo-header-${chroxy}`).querySelector('.sidebar-repo-name')?.textContent).toBe('Chroxy main')
    })

    it('right-clicking inside the rename input leaves the native text menu alone', () => {
      stateOverrides = repoState()
      render(<App />)
      const input = startRename()
      fireEvent.contextMenu(input)
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.getByTestId(`repo-rename-input-${REPO}`)).toBe(input)
    })
  })

  // #4796 — wiring guard for `useVoiceInput({ mode })`. Audit Tester #2
  // flagged that the chain `SettingsPanel.tsx -> updateInputSettings ->
  // inputSettings.voiceInputMode -> App.tsx selector -> useVoiceInput({ mode })`
  // had zero test coverage. A store-selector typo (e.g. `inputSettings.mode`)
  // or stale closure in `modeRef` would silently break the user-facing
  // setting without any test failing — the bug would only show up in
  // manual QA, which is what happened in #4796. These tests pin the
  // store-to-hook contract.
  describe('voice input mode wiring (#4796)', () => {
    it('passes the store inputSettings.voiceInputMode through to useVoiceInput as the mode option', () => {
      stateOverrides = {
        inputSettings: { chatEnterToSend: true, terminalEnterToSend: false, voiceInputMode: 'auto-pause' as const },
      }
      render(<App />)
      // The hook must be invoked with the exact mode persisted in the store.
      // Use `mock.calls` rather than `toHaveBeenCalledWith` so we can spot
      // any extra "mode" call from a strict-mode double render.
      const modes = voiceInputModeSpy.mock.calls.map(c => c[0]?.mode)
      expect(modes).toContain('auto-pause')
    })

    it('passes "continuous" when the store has the default voiceInputMode', () => {
      stateOverrides = {
        inputSettings: { chatEnterToSend: true, terminalEnterToSend: false, voiceInputMode: 'continuous' as const },
      }
      render(<App />)
      const modes = voiceInputModeSpy.mock.calls.map(c => c[0]?.mode)
      expect(modes).toContain('continuous')
    })
  })

  // #4685 — App-level integration tests for the AskUserQuestion content
  // gate. The component-level tests in QuestionPrompt.test.tsx prove the
  // placeholder branch given a prop; these prove App.tsx ACTUALLY computes
  // `pendingPermission=true` when the active session has both an unresolved
  // `AskUserQuestion` permission_request AND a `user_question`-derived
  // prompt message, and that the gate flips OFF on allow / STAYS ON on
  // deny. A future change that renames `m.tool` or moves `requestId`
  // placement on the permission ChatMessage would silently regress the
  // fix — these tests pin the App-side derivation. Mirrors Copilot review
  // comment #2 on #4860.
  describe('AskUserQuestion content gate — App-level derivation (#4685)', () => {
    const connectedState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    // Two messages mirror the TUI race in the wild: the permission hook's
    // HTTP /permission broadcast creates a `permission_request` ChatMessage
    // (tool='AskUserQuestion', requestId set), and the in-process
    // user_question event creates a separate `prompt` ChatMessage carrying
    // the model-supplied question text + options (no requestId).
    const askUserQuestionMessages = [
      {
        id: 'perm-1',
        type: 'prompt',
        content: 'AskUserQuestion: pick your fighter',
        tool: 'AskUserQuestion',
        requestId: 'req-aq-1',
        // #8357: the id the daemon sends on both frames pairs the card with this permission.
        permissionToolUseId: 'toolu-aq-1',
        options: [
          { label: 'Allow', value: 'allow' },
          { label: 'Deny', value: 'deny' },
        ],
        expiresAt: Date.now() + 300_000,
        timestamp: 1,
      },
      {
        id: 'q-1',
        type: 'prompt',
        toolUseId: 'toolu-aq-1',
        content: 'Pick your fighter',
        options: [
          { label: 'Ryu', value: 'ryu' },
          { label: 'Ken', value: 'ken' },
        ],
        questions: [
          { question: 'Pick your fighter', options: [{ label: 'Ryu', value: 'ryu' }, { label: 'Ken', value: 'ken' }] },
        ],
        timestamp: 2,
      },
    ]

    it('renders the permission card alone (no pending stub, question card hidden) when the AskUserQuestion permission_request is unresolved', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: askUserQuestionMessages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: {},
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      // The permission card is the one pending-state surface (#8264: no
      // second "Pending permission…" stub beside it; PermissionPrompt is
      // mocked in this file)…
      expect(within(chatPane).getByTestId('permission-prompt-mock-req-aq-1')).toBeInTheDocument()
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      // …and the model-supplied question + option labels are NOT in the
      // chat pane (gate works end-to-end through App's derivation).
      expect(within(chatPane).queryByText('Pick your fighter')).not.toBeInTheDocument()
      expect(within(chatPane).queryByText('Ryu')).not.toBeInTheDocument()
      expect(within(chatPane).queryByText('Ken')).not.toBeInTheDocument()
    })

    it('flips OFF the gate (reveals content) when the permission resolves to `allow`', () => {
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: askUserQuestionMessages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: { 'req-aq-1': 'allow' },
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      // Placeholder is gone…
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      // …and the actual question + options are visible.
      expect(within(chatPane).getByText('Pick your fighter')).toBeInTheDocument()
      expect(within(chatPane).getByText('Ryu')).toBeInTheDocument()
      expect(within(chatPane).getByText('Ken')).toBeInTheDocument()
    })

    it('flips OFF the gate when the permission resolves to `allowSession`', () => {
      // Same behaviour as `allow` — both are "user explicitly approved
      // seeing the question content."
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: askUserQuestionMessages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: { 'req-aq-1': 'allowSession' },
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      expect(within(chatPane).getByText('Pick your fighter')).toBeInTheDocument()
    })

    it('KEEPS the gate ON when the permission resolves to `deny` (#4685 Copilot review)', () => {
      // Issue #4685 expected behavior: "(b) Question bubble renders only
      // after the permission flow completes (and shows the redacted/denied
      // state if user clicks Deny)". Pre-Copilot-review the gate flipped
      // off on ANY resolved entry, surfacing the model-supplied question
      // text + options after a denial — exactly defeating the gate. This
      // test pins the deny-keeps-gate-on rule end-to-end through App's
      // derivation.
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: askUserQuestionMessages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: { 'req-aq-1': 'deny' },
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      // Still gated — deny does not un-gate (and, #8264, still no stub).
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      // Question content stays hidden.
      expect(within(chatPane).queryByText('Pick your fighter')).not.toBeInTheDocument()
      expect(within(chatPane).queryByText('Ryu')).not.toBeInTheDocument()
    })

    it('KEEPS the gate ON when the cross-client permission_resolved set `m.answered = "deny"` on the permission message', () => {
      // The cross-client path lives on the per-message `answered` field
      // rather than the store's `resolvedPermissions` map (see
      // message-handler.ts:1705 — handlePermissionResolved sets answered
      // for the cross-client view, NOT resolvedPermissions). Mirror the
      // resolvedPermissions deny test for the per-message branch.
      const denyAnsweredMessages = [
        { ...askUserQuestionMessages[0], answered: 'deny' as const, answeredAt: Date.now() },
        askUserQuestionMessages[1],
      ]
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: denyAnsweredMessages,
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: {},
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      expect(within(chatPane).queryByText('Pick your fighter')).not.toBeInTheDocument()
    })

    it('does NOT activate the gate when there is no AskUserQuestion permission_request in the session', () => {
      // Defensive: a `user_question` without a paired permission_request
      // (e.g. SDK / CLI / BYOK / Codex / Gemini providers, which short-
      // circuit AskUserQuestion in PermissionManager — no permission_request
      // is ever broadcast) MUST render the QuestionPrompt content
      // immediately. The gate is TUI-specific by construction and a no-op
      // elsewhere; pin that here so a future change can't accidentally
      // gate every provider's AskUserQuestion.
      stateOverrides = {
        ...connectedState,
        getActiveSessionState: () => ({
          messages: [askUserQuestionMessages[1]], // user_question only, no permission_request
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
        }),
        resolvedPermissions: {},
        viewMode: 'chat',
      }
      render(<App />)
      const chatPane = screen.getByTestId('chat-pane')
      expect(within(chatPane).queryByTestId('question-prompt-pending-permission')).not.toBeInTheDocument()
      expect(within(chatPane).getByText('Pick your fighter')).toBeInTheDocument()
    })
  })

  describe('header tooltips (#4630)', () => {
    const connectedWithSession = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    // #4974 — Skills + Settings moved into the header overflow menu.
    // The trigger itself stays in the chrome with title + aria-label;
    // the underlying actions sit one click away inside the popover.
    it('Skills row inside the overflow menu carries a title', () => {
      stateOverrides = connectedWithSession
      render(<App />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const item = screen.getByTestId('header-overflow-item-skills')
      expect(item.getAttribute('title')).toBe('Skills')
      expect(item.textContent).toMatch(/Skills/)
    })

    it('Settings row inside the overflow menu carries a Settings title', () => {
      stateOverrides = connectedWithSession
      render(<App />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const item = screen.getByTestId('header-overflow-item-settings')
      expect(item.getAttribute('title')).toMatch(/Settings/)
      expect(item.textContent).toMatch(/Settings/)
    })

    it('header overflow trigger itself exposes title + aria-label (chrome affordance)', () => {
      stateOverrides = connectedWithSession
      render(<App />)
      const trigger = screen.getByTestId('header-overflow-trigger')
      expect(trigger.getAttribute('title')).toBeTruthy()
      expect(trigger.getAttribute('aria-label')).toBeTruthy()
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    })

    it('header status dot exposes both title and aria-label so it is discoverable', () => {
      stateOverrides = connectedWithSession
      const { container } = render(<App />)
      // The header's status-dot is rendered inside #header, distinct from
      // the per-tab status-dot inside SessionBar.
      const header = container.querySelector('#header')
      const dot = header!.querySelector('.status-dot')
      expect(dot, 'header status-dot must exist').toBeTruthy()
      expect(dot!.getAttribute('title'), 'status-dot needs title for browser hover').toBeTruthy()
      expect(dot!.getAttribute('aria-label'), 'status-dot needs aria-label for SR').toBeTruthy()
    })

    // #4873 — header status dot must NOT carry role="status" / aria-live.
    // The per-element live region announced every reconnect intermediate
    // (connecting → reconnecting → connected → reconnecting…), spamming
    // SR users. The page-level ConnectionAnnouncer (mounted in App)
    // handles settled-state announcements instead.
    it('header status dot does NOT carry role="status" (#4873)', () => {
      stateOverrides = connectedWithSession
      const { container } = render(<App />)
      const header = container.querySelector('#header')
      const dot = header!.querySelector('.status-dot')
      expect(dot, 'header status-dot must exist').toBeTruthy()
      expect(dot!.getAttribute('role'), 'status-dot must NOT be role=status').not.toBe('status')
      expect(dot!.getAttribute('aria-live'), 'status-dot must not be a live region').toBeNull()
    })

    // #4873 — the page-level live region IS rendered, so SR users still
    // get a settled-state announcement after the debounce window.
    it('renders a page-level ConnectionAnnouncer live region (#4873)', () => {
      stateOverrides = connectedWithSession
      const { container } = render(<App />)
      const announcer = container.querySelector('[data-testid="connection-announcer"]')
      expect(announcer, 'page-level connection announcer must exist').toBeTruthy()
      expect(announcer!.getAttribute('role')).toBe('status')
      expect(announcer!.getAttribute('aria-live')).toBe('polite')
    })

    it('version badge exposes both title and aria-label', () => {
      stateOverrides = connectedWithSession
      const { container } = render(<App />)
      const badge = container.querySelector('.version-badge')
      expect(badge, 'version-badge must exist').toBeTruthy()
      expect(badge!.getAttribute('title'), 'version-badge needs title').toBeTruthy()
      expect(badge!.getAttribute('aria-label'), 'version-badge needs aria-label').toBeTruthy()
    })
  })

  // #5182 (D1) — the top-bar status dot must track the CONNECTED state
  // (the app's WS/tunnel connection), not a daemon "running" state. It is
  // driven by `connectionPhase`: green `.connected` only when
  // connectionPhase === 'connected', and a non-connected class otherwise.
  // The separate "Running" indicator lives on the sidebar/explorer header
  // (#5192) and is deliberately not wired into this dot.
  describe('top status dot reflects Connected state (#5182)', () => {
    const oneSession = [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }]

    it('is .connected (green) when connectionPhase is connected', () => {
      stateOverrides = { connectionPhase: 'connected', sessions: oneSession, activeSessionId: 's1' }
      const { container } = render(<App />)
      const dot = container.querySelector('#header .status-dot')
      expect(dot, 'header status-dot must exist').toBeTruthy()
      expect(dot!.classList.contains('connected'), 'dot must be .connected when connected').toBe(true)
      expect(dot!.getAttribute('aria-label')).toMatch(/connected/i)
    })

    it('is NOT .connected when disconnected', () => {
      stateOverrides = { connectionPhase: 'disconnected', sessions: [], activeSessionId: null }
      const { container } = render(<App />)
      const dot = container.querySelector('#header .status-dot')
      expect(dot, 'header status-dot must exist').toBeTruthy()
      expect(dot!.classList.contains('connected'), 'dot must NOT be .connected when disconnected').toBe(false)
      expect(dot!.classList.contains('disconnected')).toBe(true)
    })

    it('shows the connecting state (not connected) while reconnecting', () => {
      stateOverrides = { connectionPhase: 'reconnecting', sessions: oneSession, activeSessionId: 's1' }
      const { container } = render(<App />)
      const dot = container.querySelector('#header .status-dot')
      expect(dot!.classList.contains('connected')).toBe(false)
      expect(dot!.classList.contains('reconnecting')).toBe(true)
    })
  })

  // #5180 (C2) — every control in the top bar must be present (and thus
  // not occluded into nonexistence) when connected: the model dropdown,
  // the permission (Approve) select, the notification bell, the ⋯
  // overflow trigger, the cost badge, and the token/status cluster. This
  // is the render-level guard that pairs with the CSS layout fix (the
  // right cluster is content-pinned and its children never shrink to
  // overlap one another).
  describe('top-bar controls all render without occlusion (#5180)', () => {
    const connectedModelState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: 'sonnet', permissionMode: 'approve', isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
      modelsByProvider: { 'claude-sdk': { models: [
          { id: 'sonnet', label: 'Sonnet 4.6', fullId: 'claude-sonnet-4-6', contextWindow: 200000 },
          { id: 'opus', label: 'Opus 4.7', fullId: 'claude-opus-4-7', contextWindow: 200000 },
          ], defaultModelId: null } },
      permissionModesByProvider: { 'claude-sdk': [
        { id: 'approve', label: 'Approve' },
        { id: 'auto', label: 'Auto Approve' },
      ] },
    }

    it('renders the model dropdown, permission select, bell, overflow, and cost slot together', () => {
      stateOverrides = connectedModelState
      const { container } = render(<App />)
      const header = container.querySelector('#header')
      expect(header, '#header must render').toBeTruthy()
      // Model dropdown (header-center)
      expect(within(header as HTMLElement).getByTestId('chat-settings-trigger')).toBeInTheDocument()
      // Permission-mode (Approve) select
      expect(header!.querySelector('select[data-kind="permission"]'), 'permission select must render').toBeTruthy()
      // Notification bell trigger
      expect(within(header as HTMLElement).getByTestId('notifications-widget-trigger')).toBeInTheDocument()
      // Overflow (⋯) trigger
      expect(within(header as HTMLElement).getByTestId('header-overflow-trigger')).toBeInTheDocument()
      // Cost slot (legacy .status-cost or configurable badge — at least one)
      const costSlot = header!.querySelector('.status-cost, [data-testid="sidebar-cost-badge"]')
      expect(costSlot, 'cost slot must render').toBeTruthy()
      // Status bar cluster (tokens live here)
      expect(within(header as HTMLElement).getByTestId('status-bar')).toBeInTheDocument()
    })
  })

  // #4695 / #5062 — discoverable chrome-level "New Session" entry point.
  //
  // The per-project sidebar button (`sidebar-new-session-<path>`) and the
  // command palette (`new-session` id) were the only two entry points
  // before #4695 — neither discoverable to a first-time user scanning
  // the dashboard chrome. #4695 added a standalone button in the
  // `header-right` zone; #5062 then folded that button INTO the header
  // overflow (⋯) menu so the right zone stops crowding the model
  // selector. The discoverable entry now lives as the first row of the
  // overflow menu, reusing the existing `handleNewSession` path
  // (setShowCreateSession → CreateSessionModal). The tests pin:
  //   1. The entry renders inside #header (always-visible chrome),
  //      reached by opening the overflow (⋯) menu.
  //   2. It has a visible "New Session" label and a title with the
  //      Cmd+N shortcut hint.
  //   3. Clicking it opens the Create Session modal (the modal renders
  //      its overlay only when open=true, mirrored on Modal.tsx's
  //      `if (!open) return null` guard).
  //   4. The standalone `chrome-new-session` button no longer renders —
  //      the affordance lives only inside the overflow menu now.
  describe('New Session in header overflow menu (#5062)', () => {
    const baseHeaderState = {
      connectionPhase: 'connected' as const,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli' as const, hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null }],
      activeSessionId: 's1',
    }

    it('no longer renders the standalone chrome-new-session button (#5062)', () => {
      stateOverrides = baseHeaderState
      render(<App />)
      expect(screen.queryByTestId('chrome-new-session')).not.toBeInTheDocument()
    })

    it('renders the New Session entry inside the header overflow menu', () => {
      stateOverrides = baseHeaderState
      const { container } = render(<App />)
      const header = container.querySelector('#header')
      expect(header, '#header must render').toBeTruthy()
      const trigger = within(header as HTMLElement).getByTestId('header-overflow-trigger')
      fireEvent.click(trigger)
      const item = screen.getByTestId('header-overflow-item-new-session')
      expect(item).toBeInTheDocument()
      expect(item.textContent).toMatch(/New Session/)
    })

    it('exposes a title attribute containing the Cmd+N shortcut hint', () => {
      stateOverrides = baseHeaderState
      render(<App />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const item = screen.getByTestId('header-overflow-item-new-session')
      // The HeaderOverflowMenu copies `item.title` straight onto the
      // <li>'s `title` attribute — assert the shortcut hint survives.
      // formatShortcutKeys() emits `Cmd+N` on macOS and `Ctrl+N`
      // elsewhere, so match either modifier joined to `N` by a `+`. The
      // earlier `/N/` was too loose — it would still pass if the
      // modifier disappeared and the title read just "New session (N)".
      expect(item.getAttribute('title')).toMatch(/New session/)
      expect(item.getAttribute('title')).toMatch(/(Cmd|Ctrl)\+N/)
    })

    it('opens the Create Session modal on click', () => {
      stateOverrides = baseHeaderState
      render(<App />)
      // Modal mock renders the testID node only when `open=true`.
      expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      fireEvent.click(screen.getByTestId('header-overflow-item-new-session'))
      expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
    })
  })

  // #9914: the restore notice (and the billing and "Decision needed" banners) was a bare grid
  // child of #app.with-sidebar with no placement, so it auto-placed into the sidebar's `auto`
  // column and stretched it to the banner's width. jsdom computes no layout, so assert the
  // contract instead: every in-flow direct child of the grid has explicit placement styles.
  it('places every banner that is a direct child of the sidebar grid (#9914)', async () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'S1', cwd: '/tmp/repo', isBusy: false, provider: 'claude-sdk' }],
      activeSessionId: 's1',
      startupRestoreReport: { id: 'c'.repeat(32), archivedInactive: 0, failedRestore: 2, unavailableDirectory: 0 },
      billingCanary: { warnings: [{ message: 'billing warning' }] },
      serverExposure: { lanBind: true, quickTunnel: true },
    }
    const { container } = render(<App />)
    const app = container.querySelector('#app')!
    expect(app).toHaveClass('with-sidebar')
    const fs = await import('node:fs')
    const path = await import('node:path')
    const css = fs.readFileSync(path.resolve(__dirname, 'theme/components.css'), 'utf8')
    const style = document.createElement('style')
    style.textContent = css
    document.head.append(style)
    try {
      // jsdom exposes grid shorthands without expanding their longhands.
      const placement = (el: Element) => {
        const computed = getComputedStyle(el)
        const area = computed.gridArea.split('/').map((part) => part.trim())
        const row = computed.gridRow.split('/').map((part) => part.trim())
        const column = computed.gridColumn.split('/').map((part) => part.trim())
        return {
          rowStart: computed.gridRowStart || row[0] || area[0],
          columnStart: computed.gridColumnStart || column[0] || area[1],
          columnEnd: computed.gridColumnEnd || column[1] || area[3],
        }
      }
      const unplaced = [...app.children].filter((el) => {
        const { position } = getComputedStyle(el)
        if (position === 'absolute' || position === 'fixed') return false
        const { rowStart, columnStart } = placement(el)
        return !rowStart || rowStart === 'auto' || !columnStart || columnStart === 'auto'
      }).map((el) => `${el.tagName}.${el.className}[${el.getAttribute('data-testid') ?? ''}]`)
      expect(unplaced).toEqual([])

      // Billing shares the exposure banner's class, so placement alone cannot
      // catch it moving out of this region and overlapping the exposure warning.
      expect(screen.getByTestId('exposure-warning-banner')).toBeInTheDocument()
      const region = screen.getByTestId('app-banner-region')
      expect(region).toHaveClass('app-banner-region')
      expect(region.parentElement).toBe(app)
      for (const id of ['startup-restore-notice', 'billing-warning-banner']) {
        expect(region, id).toContainElement(screen.getByTestId(id))
      }
      expect(placement(region)).toMatchObject({ columnStart: '1', columnEnd: '-1' })
    } finally {
      style.remove()
    }
  })

  for (const supported of [false, true]) {
    it(`#9956 startup dismiss acknowledges displayed ids only when supported: ${supported}`, () => {
      const sendFailedRestoreAction = vi.fn(() => true)
      stateOverrides = {
        connectionPhase: 'connected',
        sessions: [],
        serverCapabilities: supported ? { failedRestoreActions: true } : {},
        startupRestoreReport: { id: (supported ? 'd' : 'e').repeat(32), archivedInactive: 0, failedRestore: 37, unavailableDirectory: 2 },
        failedRestores: { generatedAt: 'now', restores: [{ sessionId: 'displayed-id', failureId: 'displayed-generation', fromStartup: true }] },
        sendFailedRestoreAction, requestFailedRestores: vi.fn(() => true),
      }
      const view = render(<App />)
      stateOverrides = { ...stateOverrides, failedRestores: { ...stateOverrides.failedRestores! } }
      view.rerender(<App />)
      fireEvent.click(within(screen.getByTestId('startup-restore-notice')).getByRole('button', { name: 'Dismiss' }))
      if (supported) expect(sendFailedRestoreAction).toHaveBeenCalledWith('acknowledge', { targets: [{ sessionId: 'displayed-id', failureId: 'displayed-generation' }] })
      else expect(sendFailedRestoreAction).not.toHaveBeenCalled()
      expect(screen.queryByTestId('startup-restore-notice')).toBeNull()
      localStorage.removeItem('chroxy.startupRestore.dismissed')
    })
  }

  it('requests a roster for a startup report and acknowledges only its boot failures when runtime failures arrive first', () => {
    const requestFailedRestores = vi.fn(() => true)
    const sendFailedRestoreAction = vi.fn(() => true)
    stateOverrides = {
      connectionPhase: 'connected', sessions: [], serverCapabilities: { failedRestoreActions: true },
      startupRestoreReport: { id: '9'.repeat(32), archivedInactive: 0, failedRestore: 1, unavailableDirectory: 0 },
      failedRestores: null, requestFailedRestores, sendFailedRestoreAction,
    }
    const view = render(<App />)
    expect(requestFailedRestores).toHaveBeenCalledOnce()
    expect(within(screen.getByTestId('startup-restore-notice')).getByRole('button', { name: 'Dismiss' })).toBeDisabled()
    stateOverrides = { ...stateOverrides, failedRestores: { generatedAt: 'now', restores: [{ sessionId: 'parked', failureId: 'first', fromStartup: true }, { sessionId: 'runtime', failureId: 'runtime-first', fromStartup: false }] } }
    view.rerender(<App />)
    stateOverrides = { ...stateOverrides, failedRestores: { generatedAt: 'later', restores: [{ sessionId: 'parked', failureId: 'replacement', fromStartup: false }] } }
    view.rerender(<App />)
    fireEvent.click(within(screen.getByTestId('startup-restore-notice')).getByRole('button', { name: 'Dismiss' }))
    expect(sendFailedRestoreAction).toHaveBeenCalledWith('acknowledge', { targets: [{ sessionId: 'parked', failureId: 'first' }] })
    localStorage.removeItem('chroxy.startupRestore.dismissed')
  })

  it('dismisses only the displayed startup identities when another failed restore arrives', () => {
    const sendFailedRestoreAction = vi.fn(() => true)
    const displayed = { id: 'f'.repeat(32), archivedInactive: 0, failedRestore: 1, unavailableDirectory: 0 }
    stateOverrides = { connectionPhase: 'connected', sessions: [], serverCapabilities: { failedRestoreActions: true }, startupRestoreReport: displayed, failedRestores: { generatedAt: 'now', restores: [{ sessionId: 'first-failure', failureId: 'old-generation', fromStartup: true }] }, sendFailedRestoreAction, requestFailedRestores: vi.fn(() => true) }
    const view = render(<App />)
    stateOverrides = { ...stateOverrides, failedRestores: { ...stateOverrides.failedRestores! } }
    view.rerender(<App />)
    stateOverrides = { ...stateOverrides, failedRestores: { generatedAt: new Date().toISOString(), restores: [{ sessionId: 'first-failure', failureId: 'new-generation', fromStartup: false }, { sessionId: 'unseen-failure', failureId: 'unseen', fromStartup: false }] } }
    view.rerender(<App />)
    fireEvent.click(within(screen.getByTestId('startup-restore-notice')).getByRole('button', { name: 'Dismiss' }))
    expect(sendFailedRestoreAction).toHaveBeenCalledWith('acknowledge', { targets: [{ sessionId: 'first-failure', failureId: 'old-generation' }] })
    localStorage.removeItem('chroxy.startupRestore.dismissed')
  })

  it('opens the existing recovery views from a startup report and keeps the restored tab (#9863)', () => {
    const requestArchivedSessions = vi.fn()
    const requestFailedRestores = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Recent control', cwd: '/tmp/a', isBusy: false }],
      activeSessionId: 's1',
      startupRestoreReport: { id: 'b'.repeat(32), archivedInactive: 1, failedRestore: 1, unavailableDirectory: 1 },
      requestArchivedSessions,
      requestFailedRestores,
    }
    try {
      render(<App />)
      const notice = within(screen.getByTestId('startup-restore-notice'))
      expect(notice.getByText(/archived due to inactivity.*working directory was unavailable/i)).toBeVisible()
      fireEvent.click(notice.getByRole('button', { name: 'Archived sessions' }))
      expect(screen.getByTestId('archived-sessions-section')).toBeInTheDocument()
      expect(requestArchivedSessions).toHaveBeenCalled()
      fireEvent.click(notice.getByRole('button', { name: 'Failed restores' }))
      expect(screen.getByTestId('failed-restores-section')).toBeInTheDocument()
      expect(requestFailedRestores).toHaveBeenCalled()
      expect(screen.getByRole('tab', { name: /Recent control/ })).toBeInTheDocument()
    } finally {
      localStorage.removeItem('chroxy_cr_tab')
    }
  })

  describe('#5211 Control Room view vs disconnected/startup screens', () => {
    const sessionWithCwd = [
      { sessionId: 's1', name: 'One', cwd: '/tmp/a', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null },
    ]

    it('keeps the CR view and suppresses the disconnected screen when the connection drops while CR is active', () => {
      stateOverrides = { connectionPhase: 'connected', sessions: sessionWithCwd, activeSessionId: 's1' }
      const { rerender } = render(<App />)
      // Open the Control Room via the sidebar launcher (sessions-with-cwd
      // render the sidebar, which hosts the launcher).
      fireEvent.click(screen.getByTestId('sidebar-panel-slot-launcher-control-room'))
      expect(screen.getByTestId('control-room-main')).toBeInTheDocument()

      // Connection drops with no sessions left — the disconnected screen would
      // normally render. controlRoomActive is local state and survives the
      // rerender, so the CR is still active.
      stateOverrides = { connectionPhase: 'disconnected', sessions: [], activeSessionId: null }
      rerender(<App />)

      // #5211 — the CR owns the main area; the disconnected screen does NOT
      // also render (mutually exclusive).
      expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
      expect(screen.queryByTestId('disconnected-screen')).not.toBeInTheDocument()
    })
  })

  // #5218 / #5214 — a stashed Investigate seed must not leak into a session
  // created by a *plain* opener. handleInvestigate stashes the repo's note as
  // the pending seed (openCreateSession({ seed })); every plain opener routes
  // through openCreateSession() with no seed, which clears the ref (#5215 /
  // #5217). If a clear regresses, the stale reason would seed an unrelated
  // session's composer. These tests lock that in: a positive control proves
  // the seed path is observable, then each plain opener must leave the
  // composer empty after create. The assertions are timing-agnostic — they
  // read the active session's composer after the create-confirm effect runs,
  // regardless of which session the effect targets.
  describe('#5218 Investigate seed does not leak into plain create-session openers', () => {
    const REASON = 'Investigate: 172 worktrees — likely a leak/runaway.'

    const oneSessionWithCwd = [{
      sessionId: 's1', name: 'One', cwd: '/tmp/work', type: 'cli' as const,
      hasTerminal: true, model: null, permissionMode: null, isBusy: false,
      createdAt: 1, conversationId: null, provider: 'claude-sdk', worktree: false,
    }]

    // host_status snapshot whose single repo carries an actionable
    // `investigate` verdict + a note (the reason that would be seeded).
    function snapshotWithInvestigate() {
      return {
        type: 'host_status_snapshot' as const,
        generatedAt: '2026-06-06T11:50:00.000Z',
        root: '/tmp',
        summary: { live: 0, onboarded: 0, abandoned: 0, investigate: 1, recent: 0 },
        repos: [{
          name: 'alpha', path: '/tmp/alpha', branch: 'main',
          verdict: 'investigate' as const, live: false,
          tree: { state: 'dirty' as const, untracked: 2, modified: 0, staged: 0 },
          worktrees: 172, ahead: null, behind: null, openPRs: null, prChecks: null,
          prsUrl: null, attribution: null, onboarding: 'skipped — dirty tree',
          lastTouched: '2026-06-01T00:00:00.000Z', note: REASON,
        }],
      }
    }

    function connectedState() {
      return {
        connectionPhase: 'connected' as const,
        sessions: oneSessionWithCwd,
        activeSessionId: 's1',
        hostStatus: snapshotWithInvestigate(),
        createSession: vi.fn(() => 'dialog-create'),
      }
    }

    // Open the Control Room and click the repo's dedicated Investigate row
    // action (#5608 — moved off the verdict badge onto an explicit button) —
    // this stashes the repo's note as the pending seed and opens the
    // create-session modal.
    function stashSeedViaInvestigate() {
      fireEvent.click(screen.getByTestId('sidebar-panel-slot-launcher-control-room'))
      fireEvent.click(screen.getByTestId('cr-action-investigate-alpha'))
      // Modal opened (mock renders its node only when open=true).
      expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
    }

    // Drive the mocked modal's onCreate seam → App.handleCreateSession, which
    // flips isCreatingSession and lets the create-confirm effect run.
    function confirmServerSession(rerender: ReturnType<typeof render>['rerender']) {
      stateOverrides = { ...stateOverrides, activeSessionId: 's-new', createConfirmedSessions: { 'dialog-create': 's-new' }, sessions: [
        ...oneSessionWithCwd, { ...oneSessionWithCwd[0], sessionId: 's-new', name: 'New' },
      ] }
      rerender(<App />)
    }
    function confirmCreate(rerender: ReturnType<typeof render>['rerender']) {
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
      confirmServerSession(rerender)
    }

    // After create, make sure we're viewing the session (not the Control Room)
    // so the composer renders. When a seed fires the effect deactivates the CR
    // for us; when it doesn't, we close the CR tab explicitly. Either way we
    // end up on the session view.
    function viewSessionComposer(): HTMLTextAreaElement {
      const crClose = screen.queryByTestId('control-room-tab-close')
      if (crClose) fireEvent.click(crClose)
      return screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    }

    it.each([0, 60_000])('keeps the dialog create tracked after eight other creates and stages its echoed session seed (%i ms before confirmation)', async (delay) => {
      const actual = await vi.importActual<typeof import('./store/connection')>('./store/connection')
      const { _testMessageHandler } = await import('./store/message-handler')
      const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket
      const store = actual.useConnectionStore
      store.setState({
        socket, createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
      })
      _testMessageHandler.setContext({ url: 'ws://localhost:3000', token: 't', isReconnect: false, silent: false, socket })
      const sendInput = vi.fn()
      stateOverrides = {
        ...connectedState(), createSession: store.getState().createSession,
        setDialogCreateId: store.getState().setDialogCreateId, sendInput,
      }
      vi.useFakeTimers()
      const { rerender, unmount } = render(<App />)
      try {
        stashSeedViaInvestigate()
        fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
        const dialogId = store.getState().createDialogId!
        expect(dialogId).toEqual(expect.any(String))
        for (let i = 0; i < 8; i++) store.getState().createSession({ name: `Palette ${i}` })
        act(() => { vi.advanceTimersByTime(delay) })
        expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
        expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
        expect(store.getState().createDialogId).toBe(dialogId)
        _testMessageHandler.handle({ type: 'session_switched', sessionId: 's-new', requestId: dialogId })
        stateOverrides = {
          ...stateOverrides, activeSessionId: 's-new',
          createConfirmedSessions: store.getState().createConfirmedSessions,
          sessions: [...oneSessionWithCwd, { ...oneSessionWithCwd[0], sessionId: 's-new', name: 'New' }],
        }
        rerender(<App />)
        expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
        expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
        expect(viewSessionComposer().value).toBe(REASON)
        expect(store.getState().createConfirmedSessions[dialogId]).toBe('s-new')
        expect(store.getState().createDialogId).toBeNull()
        expect(sendInput).not.toHaveBeenCalled()
      } finally {
        unmount()
        _testMessageHandler.clearContext()
        store.setState({ socket: null, createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [] })
        vi.useRealTimers()
      }
    })

    it.each([null, 'Repository template'])('#10238 leaves an unrelated switch alone, then stages the own create seed (%s)', (preset) => {
      const sendInput = vi.fn()
      const takePendingServerSeed = vi.fn((id: string) => id === 's-new' ? preset : 'Wrong-session preset')
      stateOverrides = { ...connectedState(), createSession: vi.fn(() => 'dialog-create'), sendInput, takePendingServerSeed }
      const { rerender } = render(<App />)
      stashSeedViaInvestigate()
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      stateOverrides = {
        ...stateOverrides,
        activeSessionId: 'unrelated',
        sessions: [...oneSessionWithCwd, { ...oneSessionWithCwd[0], sessionId: 'unrelated', name: 'Unrelated' }],
        createConfirmedSessions: { 'other-create': 'unrelated' },
      }
      rerender(<App />)
      expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
      expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
      expect(takePendingServerSeed).not.toHaveBeenCalled()
      expect(viewSessionComposer().value).toBe('')
      expect(sendInput).not.toHaveBeenCalled()

      stateOverrides = {
        ...stateOverrides,
        activeSessionId: 's-new',
        sessions: [...(stateOverrides.sessions as typeof oneSessionWithCwd), { ...oneSessionWithCwd[0], sessionId: 's-new', name: 'New' }],
        createConfirmedSessions: { 'other-create': 'unrelated', 'dialog-create': 's-new' },
      }
      rerender(<App />)
      expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
      expect(takePendingServerSeed).toHaveBeenCalledExactlyOnceWith('s-new')
      expect(viewSessionComposer().value).toBe(preset ?? REASON)
      fireEvent.change(viewSessionComposer(), { target: { value: 'Edited first message' } })
      expect(viewSessionComposer().value).toBe('Edited first message')
      expect(sendInput).not.toHaveBeenCalled()

      stateOverrides = { ...stateOverrides, activeSessionId: 'unrelated' }
      rerender(<App />)
      expect(viewSessionComposer().value).toBe('')
      stateOverrides = { ...stateOverrides, activeSessionId: 's-new' }
      rerender(<App />)
      expect(viewSessionComposer().value).toBe('Edited first message')
    })

    it('#10238 stages a confirmation only in its returned session when another session is currently active', () => {
      const sendInput = vi.fn()
      stateOverrides = { ...connectedState(), createSession: vi.fn(() => 'dialog-create'), sendInput }
      const { rerender } = render(<App />)
      stashSeedViaInvestigate()
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      // The create's reply and a subsequent switch were processed before React rendered.
      stateOverrides = {
        ...stateOverrides, activeSessionId: 'unrelated',
        sessions: [...oneSessionWithCwd, ...['unrelated', 's-new'].map(sessionId => ({ ...oneSessionWithCwd[0], sessionId, name: sessionId }))],
        createConfirmedSessions: { 'dialog-create': 's-new' },
      }
      rerender(<App />)
      expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
      expect(viewSessionComposer().value).toBe('')
      stateOverrides = { ...stateOverrides, activeSessionId: 's-new' }
      rerender(<App />)
      expect(viewSessionComposer().value).toBe(REASON)
      expect(sendInput).not.toHaveBeenCalled()
    })

    it('positive control: Investigate → create seeds the composer with the reason', () => {
      stateOverrides = connectedState()
      const { rerender } = render(<App />)
      stashSeedViaInvestigate()
      confirmCreate(rerender)
      // Seed landed in the active session's composer — proves the seed path is
      // observable, so the empty-composer assertions below are meaningful.
      expect(viewSessionComposer().value).toBe(REASON)
    })

    it('keeps repository preset precedence for ordinary Investigate creation', () => {
      stateOverrides = { ...connectedState(), takePendingServerSeed: vi.fn(() => 'Repository template') }
      const { rerender } = render(<App />)
      stashSeedViaInvestigate()
      confirmCreate(rerender)
      expect(viewSessionComposer().value).toBe('Repository template')
    })

    it('continues from the welcome screen after the first session is confirmed', async () => {
      const ts = Date.now()
      stateOverrides = { ...connectedState(), sessions: [], activeSessionId: null, apiToken: 'fixture-primary' }
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ continuations: [
        { id: 'seed-first', seedPath: '/vault/NEXT-demo.md', cwd: '/projects/demo', ts, available: true, unavailable: null },
      ] }))))
      try {
        const { rerender } = render(<App />)
        fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
        await screen.findByTestId('create-session-modal-mock')
        confirmCreate(rerender)
        expect(viewSessionComposer().value).toBe('/vault/NEXT-demo.md')
      } finally { vi.unstubAllGlobals() }
    })

    it.each([null, 'Repository first-message template'])('Continue stages its path after async confirmation, overriding preset %s', async (preset) => {
      const seedPath = '/vault/NEXT-demo.md'
      const ts = Date.now()
      const sendInput = vi.fn()
      const summarizeSession = vi.fn()
      const takePendingServerSeed = vi.fn(() => preset)
      stateOverrides = { ...connectedState(), apiToken: 'fixture-primary', sendInput, summarizeSession, takePendingServerSeed }
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ continuations: [
        { id: 'seed-demo', seedPath, cwd: '/projects/demo', ts, available: true, unavailable: null },
      ] }))))
      try {
        const { rerender } = render(<App />)
        fireEvent.change(viewSessionComposer(), { target: { value: 'Existing draft stays here' } })
        fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
        await screen.findByTestId('create-session-modal-mock')
        expect(screen.getByTestId('create-session-modal-mock')).toHaveAttribute('data-cwd', '/projects/demo')
        fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
        expect(viewSessionComposer().value).toBe('Existing draft stays here')
        expect(takePendingServerSeed).not.toHaveBeenCalled()
        expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
        confirmServerSession(rerender)
        const composer = viewSessionComposer()
        expect(composer.value).toBe(seedPath)
        fireEvent.change(composer, { target: { value: seedPath + ' edited' } })
        expect(composer.value).toBe(seedPath + ' edited')
        expect(sendInput).not.toHaveBeenCalled()
        expect(summarizeSession).not.toHaveBeenCalled()
        stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
        rerender(<App />)
        expect(viewSessionComposer().value).toBe('Existing draft stays here')
      } finally { vi.unstubAllGlobals() }
    })

    it('cancelled continuation cannot seed a later plain session', async () => {
      const ts = Date.now()
      stateOverrides = { ...connectedState(), apiToken: 'fixture-primary' }
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ continuations: [
        { id: 'seed-cancel', seedPath: '/vault/NEXT-demo.md', cwd: '/projects/demo', ts, available: true, unavailable: null },
      ] }))))
      try {
        const { rerender } = render(<App />)
        fireEvent.click(await screen.findByRole('button', { name: 'Continue from seed' }))
        await screen.findByTestId('create-session-modal-mock')
        fireEvent.click(screen.getByTestId('create-session-modal-cancel'))
        fireEvent.click(screen.getByTestId('header-overflow-trigger'))
        fireEvent.click(screen.getByTestId('header-overflow-item-new-session'))
        confirmCreate(rerender)
        expect(viewSessionComposer().value).toBe('')
      } finally { vi.unstubAllGlobals() }
    })

    it.each([
      ['header overflow "New Session"', () => {
        fireEvent.click(screen.getByTestId('header-overflow-trigger'))
        fireEvent.click(screen.getByTestId('header-overflow-item-new-session'))
      }],
      ['command palette "New Session"', () => {
        // Cmd+Shift+P opens the palette (VSCode alias); click the command.
        fireEvent.keyDown(window, { key: 'p', metaKey: true, shiftKey: true })
        fireEvent.click(screen.getByRole('option', { name: /new session/i }))
      }],
    ])('does not leak the seed when a plain session is opened via %s', (_label, openPlainSession) => {
      stateOverrides = connectedState()
      const { rerender } = render(<App />)
      stashSeedViaInvestigate()   // seed stashed
      openPlainSession()          // plain opener must CLEAR the seed ref
      confirmCreate(rerender)             // create — must NOT seed
      expect(viewSessionComposer().value).toBe('')
    })
  })
})

// #6301 — App-layer coverage for the #6285 create-spinner reset. #6285 made
// createSession return a boolean and added two App.tsx branches that the
// store-level tests only cover transitively:
//   (a) the create-confirm-window guard (#6285 effect): if the socket drops
//       mid-create (connectionPhase leaves 'connected' while isCreatingSession),
//       the stranded "Creating…" spinner is cleared and a retryable error is
//       surfaced — otherwise no session_switched/session_error reply ever clears
//       it and the spinner wedges forever.
//   (b) the not-sent else-branch in handleCreateSession: clicking Create while
//       the socket is closed (createSession returns false) surfaces the
//       'Connection lost' error WITHOUT latching the spinner.
// The modal mock surfaces `isCreating` / `serverError` as testID nodes so both
// branches are directly assertable.
describe('#6301 create-session spinner reset (#6285 App-layer branches)', () => {
  // Fresh-session create: connected, no sessions yet, no active session. The
  // WelcomeScreen renders its New Session button, and crucially activeSessionId
  // stays null so the create-confirm effect (which closes the modal once the
  // server adopts a session) does NOT fire — leaving the spinner observable.
  const freshConnectedState = (createSession: () => boolean) => ({
    connectionPhase: 'connected' as const,
    sessions: [],
    activeSessionId: null,
    createSession: vi.fn(createSession),
  })

  function openCreateViaWelcome() {
    fireEvent.click(screen.getByTestId('welcome-new-session'))
    expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
  }

  it.each(['refusal', 'phase change', 'close', 'unmount'])('releases the dialog create pin on %s', async (settlement) => {
    const actual = await vi.importActual<typeof import('./store/connection')>('./store/connection')
    const store = actual.useConnectionStore
    store.setState({
      socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket,
      createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
    })
    stateOverrides = {
      ...freshConnectedState(() => true), createSession: store.getState().createSession,
      setDialogCreateId: store.getState().setDialogCreateId,
    }
    const { rerender, unmount } = render(<App />)
    try {
      openCreateViaWelcome()
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      const dialogId = store.getState().createDialogId!
      expect(dialogId).toEqual(expect.any(String))
      if (settlement === 'refusal') {
        stateOverrides = { ...stateOverrides, createFailures: [{ ids: [dialogId], message: 'Refused' }] }
        rerender(<App />)
        expect(screen.getByTestId('create-session-modal-error')).toHaveTextContent('Refused')
      } else if (settlement === 'phase change') {
        stateOverrides = { ...stateOverrides, connectionPhase: 'reconnecting' }
        rerender(<App />)
        expect(screen.getByTestId('create-session-modal-error')).toHaveTextContent('Connection lost')
      } else if (settlement === 'close') {
        fireEvent.click(screen.getByTestId('create-session-modal-cancel'))
        expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
      } else {
        unmount()
      }
      expect(store.getState().createDialogId).toBeNull()
    } finally {
      unmount()
      vi.useRealTimers()
      store.setState({ socket: null, createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [] })
    }
  })

  it('forwards the selected session creation options exactly once', () => {
    createSessionModalData.current = {
      name: 'Selected session',
      nameExplicit: true,
      cwd: '/tmp/selected',
      provider: 'codex',
      connectionId: 'selected-connection',
      model: 'selected-model',
      permissionMode: 'approve',
      worktree: true,
      environmentId: 'selected-environment',
      codexSandbox: 'read-only',
      skipPermissions: false,
    }
    const createSession = vi.fn<(options: Record<string, unknown>) => boolean>(() => true)
    stateOverrides = { ...freshConnectedState(() => true), createSession }
    render(<App />)
    openCreateViaWelcome()

    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))

    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession).toHaveBeenCalledWith({
      name: 'Selected session',
      nameExplicit: true,
      cwd: '/tmp/selected',
      provider: 'codex',
      connectionId: 'selected-connection',
      model: 'selected-model',
      permissionMode: 'approve',
      worktree: true,
      environmentId: 'selected-environment',
      codexSandbox: 'read-only',
      skipPermissions: false,
    })
    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
  })

  it('preserves omitted default options and normalizes an empty working directory', () => {
    createSessionModalData.current = { name: 'Default session', cwd: '' }
    const createSession = vi.fn<(options: Record<string, unknown>) => boolean>(() => true)
    stateOverrides = { ...freshConnectedState(() => true), createSession }
    render(<App />)
    openCreateViaWelcome()

    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))

    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession).toHaveBeenCalledWith({ name: 'Default session', cwd: undefined })
    const options = createSession.mock.calls[0]?.[0]
    expect(options).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(options, 'codexSandbox')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(options, 'connectionId')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(options, 'environmentId')).toBe(false)
  })

  it('#10239 shows Connection lost immediately when the real OPEN socket send throws, and allows retry', async () => {
    const actual = await vi.importActual<typeof import('./store/connection')>('./store/connection')
    const send = vi.fn<() => void>(() => { throw new Error('socket is closing') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    actual.useConnectionStore.setState({
      socket: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
      createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
    })
    try {
      stateOverrides = { ...freshConnectedState(() => true), createSession: actual.useConnectionStore.getState().createSession }
      render(<App />)
      openCreateViaWelcome()
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      expect(screen.getByTestId('create-session-modal-error')).toHaveTextContent('Connection lost — try again')
      expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()
      expect(actual.useConnectionStore.getState().createInFlight).toEqual([])
      send.mockImplementation(() => {})
      fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
      expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
      expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
      expect(actual.useConnectionStore.getState().createInFlight).toHaveLength(1)
    } finally {
      actual.useConnectionStore.setState({ socket: null })
      warn.mockRestore()
    }
  })

  it('(a) clears the spinner and surfaces a retryable error when the socket drops mid-create', () => {
    stateOverrides = freshConnectedState(() => true)
    const { rerender } = render(<App />)
    openCreateViaWelcome()

    // Confirm — createSession returned true, so the spinner latches and no
    // error shows yet (the server reply is still pending).
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()

    // Socket drops before the server replies: connectionPhase leaves 'connected'
    // while isCreatingSession is still true. The #6285 effect must clear the
    // spinner and surface the retryable 'Connection lost' error.
    stateOverrides = { ...freshConnectedState(() => true), connectionPhase: 'reconnecting' as const }
    rerender(<App />)

    expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()
    expect(screen.getByTestId('create-session-modal-error').textContent).toMatch(/Connection lost/i)
  })

  // #9740 — the dialog's failure is the refusal that echoed THIS create's id
  // (`createSessionFailure`), never the newest entry of the shared notice list.
  const notice = (id: string, message: string, severity?: 'warning') => ({
    id, category: 'general' as const, message, recoverable: true, timestamp: 1, ...(severity ? { severity } : {}),
  })

  it('(c) a notice raised while a create is in flight is not shown as the create error (#9740)', () => {
    stateOverrides = freshConnectedState(() => true)
    const { rerender } = render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()

    // A client-side warning (e.g. a Stop that could not be sent) and a server
    // notice land in the list mid-create.
    stateOverrides = {
      ...freshConnectedState(() => true),
      serverErrors: [
        notice('w1', 'Could not send Stop: connection is not open', 'warning'),
        notice('e1', 'Tunnel is slow'),
      ],
    }
    rerender(<App />)

    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
  })

  it('(d) an entry already in the notice list when Create is clicked is not taken as the create error (#9740)', () => {
    stateOverrides = {
      ...freshConnectedState(() => true),
      serverErrors: [notice('old', 'An unrelated earlier error')],
    }
    render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))

    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
  })

  it('(e) the create\'s own refusal is shown and stops the spinner (#9740)', () => {
    // createSession returns the id of the create it sent; the dialog remembers it.
    stateOverrides = freshConnectedState(() => 'create-abc' as unknown as boolean)
    const { rerender } = render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()

    // A refusal attributed to some other caller's create changes nothing.
    stateOverrides = {
      ...freshConnectedState(() => 'create-abc' as unknown as boolean),
      createFailures: [{ ids: ['create-other'], message: 'Someone else was refused' }],
    }
    rerender(<App />)
    expect(screen.getByTestId('create-session-modal-creating')).toBeInTheDocument()
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()

    // The notice list is empty: only the attributed failure can show the reason.
    stateOverrides = {
      ...freshConnectedState(() => 'create-abc' as unknown as boolean),
      createFailures: [
        { ids: ['create-other'], message: 'Someone else was refused' },
        { ids: ['create-abc'], message: 'Working directory not allowed' },
      ],
    }
    rerender(<App />)

    expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()
    expect(screen.getByTestId('create-session-modal-error').textContent).toBe('Working directory not allowed')
  })

  it('clears the parent refusal on a field edit (#9787)', () => {
    stateOverrides = freshConnectedState(() => false)
    render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    expect(screen.getByTestId('create-session-modal-error')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('create-session-modal-edit'))
    expect(screen.queryByTestId('create-session-modal-error')).not.toBeInTheDocument()
  })

  it('closes for its confirmed create after an id-less error stopped the spinner (#9787)', () => {
    stateOverrides = freshConnectedState(() => 'dialog-create' as unknown as boolean)
    const { rerender } = render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    stateOverrides = { ...stateOverrides, createFailures: [{ ids: ['dialog-create'], message: 'Daemon-wide error' }] }
    rerender(<App />)
    expect(screen.getByTestId('create-session-modal-error')).toHaveTextContent('Daemon-wide error')
    expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()

    // Another caller's confirmed create must not dismiss this dialog.
    stateOverrides = { ...stateOverrides, activeSessionId: 'other', createConfirmedSessions: { 'other-create': 'other' } }
    rerender(<App />)
    expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()

    stateOverrides = { ...stateOverrides, activeSessionId: 'created', createConfirmedSessions: { 'other-create': 'other', 'dialog-create': 'created' } }
    rerender(<App />)
    expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
  })

  it('closes when only its confirmation arrives after the created session is already active (#9787)', () => {
    stateOverrides = freshConnectedState(() => 'dialog-create' as unknown as boolean)
    const { rerender } = render(<App />)
    openCreateViaWelcome()
    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))
    stateOverrides = { ...stateOverrides, createFailures: [{ ids: ['dialog-create'], message: 'Daemon-wide error' }] }
    rerender(<App />)
    expect(screen.getByTestId('create-session-modal-error')).toHaveTextContent('Daemon-wide error')
    expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()

    stateOverrides = { ...stateOverrides, activeSessionId: 'created', createConfirmedSessions: {} }
    rerender(<App />)
    expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()

    // No active-session or spinner change: confirmation alone must run the effect.
    stateOverrides = { ...stateOverrides, createConfirmedSessions: { 'dialog-create': 'created' } }
    rerender(<App />)
    expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
  })

  it('(b) shows the Connection lost error and does NOT latch the spinner when Create is clicked on a closed socket', () => {
    // createSession returns false (closed-socket no-op). The modal is still
    // open (it was opened while connected), but the confirm hits the not-sent
    // else-branch: surface the error, never latch the spinner.
    stateOverrides = freshConnectedState(() => false)
    render(<App />)
    openCreateViaWelcome()

    fireEvent.click(screen.getByTestId('create-session-modal-confirm'))

    expect(screen.queryByTestId('create-session-modal-creating')).not.toBeInTheDocument()
    expect(screen.getByTestId('create-session-modal-error').textContent).toMatch(/Connection lost/i)
  })
})

// #5424 — clients must not assume a 200k context window when a model's
// contextWindow is unknown. Ollama deliberately reports none (the effective
// window is the local model file's num_ctx), so the header meter must fall
// back to the raw token-count chip instead of rendering a fabricated
// "% of 200k". Claude-backed providers keep the 200k default — it's real.
describe('context meter — occupancy snapshot semantics (#5424 / #6769)', () => {
  function sessionState(activeModel: string, overrides: Record<string, unknown> = {}) {
    return {
      messages: [],
      streamingMessageId: null,
      activeModel,
      permissionMode: null,
      contextUsage: null,
      contextOccupancy: null,
      sessionCost: null,
      isIdle: true,
      activeAgents: [],
      isPlanPending: false,
      ...overrides,
    }
  }

  function session(provider: string) {
    return {
      sessionId: 's1',
      name: 'Test',
      cwd: '/tmp',
      type: 'cli' as const,
      hasTerminal: true,
      model: null,
      permissionMode: null,
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
      provider,
    }
  }

  /** byok-style final-round snapshot (no window/threshold on the snapshot). */
  const byokSnapshot = (totalTokens: number) => ({
    totalTokens,
    maxTokens: null,
    autoCompactThreshold: null,
    isAutoCompactEnabled: null,
    source: 'final-round-prompt' as const,
  })

  it('shows the raw occupancy count (no percent) when the window is unknown (#5424)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('ollama')],
      activeSessionId: 's1',
      modelsByProvider: { 'ollama': { models: [
          // Ollama models ship contextWindow: null on the wire; store-core
          // drops it, so the entry simply has no contextWindow here.
          { id: 'llama3:8b', label: 'llama3:8b', fullId: 'llama3:8b' },
          ], defaultModelId: null } },
      getActiveSessionState: () =>
        sessionState('llama3:8b', { contextOccupancy: byokSnapshot(12_500) }),
    }
    const { container } = render(<App />)
    // No used/total meter — there is no known total to meter against.
    expect(screen.queryByTestId('status-context-meter')).not.toBeInTheDocument()
    // The chip falls back to the raw occupancy count, no percent.
    const chip = container.querySelector('#header .status-context')
    expect(chip).toBeTruthy()
    expect(chip!.textContent).toContain('12.5k tokens')
  })

  it('meters a byok snapshot against the 200k claude default when the model entry lacks contextWindow', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-byok')],
      activeSessionId: 's1',
      modelsByProvider: { 'claude-byok': { models: [
          // Legacy servers can omit contextWindow on claude models — the
          // 200k default is genuine there.
          { id: 'sonnet', label: 'Sonnet 4.6', fullId: 'claude-sonnet-4-6' },
          ], defaultModelId: null } },
      getActiveSessionState: () =>
        sessionState('sonnet', { contextOccupancy: byokSnapshot(12_500) }),
    }
    render(<App />)
    const label = screen.getByTestId('status-context-label')
    expect(label.textContent).toContain('12.5k')
    expect(label.textContent).toContain('200.0k')
  })

  // #6769 core: an SDK snapshot meters at the SDK's own numbers — and the
  // BILLING aggregate sitting on the same session state must not leak in.
  it('meters the SDK snapshot against its real autoCompactThreshold, ignoring billing usage (#6769)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-sdk')],
      activeSessionId: 's1',
      modelsByProvider: { 'claude-sdk': { models: [
          { id: 'sonnet', label: 'Sonnet 4.6', fullId: 'claude-sonnet-4-6', contextWindow: 200_000 },
          ], defaultModelId: null } },
      getActiveSessionState: () =>
        sessionState('sonnet', {
          // The billing aggregate of an 8-round turn — ≈816k of cache_read.
          // Reading THIS as occupancy was the pre-review bug: the meter
          // pinned 100% red on every real multi-tool turn.
          contextUsage: {
            inputTokens: 3_200,
            outputTokens: 7_200,
            cacheRead: 800_000,
            cacheCreation: 6_000,
          },
          // The SDK's occupancy snapshot after the same turn.
          contextOccupancy: {
            totalTokens: 110_000,
            maxTokens: 200_000,
            autoCompactThreshold: 167_000,
            isAutoCompactEnabled: true,
            source: 'context-usage-api' as const,
          },
        }),
    }
    render(<App />)
    const label = screen.getByTestId('status-context-label')
    // Label reads the snapshot (110k / 200k), not the ≈816k aggregate.
    expect(label.textContent).toContain('110.0k')
    expect(label.textContent).toContain('200.0k')
    // Percent = 110k / 167k threshold ≈ 66% — sane, NOT clamped at 100%.
    const bars = screen.getAllByRole('progressbar', { name: /context window usage/i })
    expect(bars.length).toBeGreaterThan(0)
    for (const bar of bars) {
      const now = Number(bar.getAttribute('aria-valuenow'))
      expect(now).toBeGreaterThanOrEqual(65)
      expect(now).toBeLessThanOrEqual(67)
    }
  })

  // #6769: no occupancy snapshot → NO meter and NO chip, even when billing
  // usage exists (claude-cli / codex / gemini / claude-tui — the honest dash).
  it('renders the dash state when a session has billing usage but no occupancy snapshot (#6769)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-cli')],
      activeSessionId: 's1',
      modelsByProvider: { 'claude-cli': { models: [
          { id: 'sonnet', label: 'Sonnet 4.6', fullId: 'claude-sonnet-4-6', contextWindow: 200_000 },
          ], defaultModelId: null } },
      getActiveSessionState: () =>
        sessionState('sonnet', {
          contextUsage: {
            inputTokens: 3_200,
            outputTokens: 7_200,
            cacheRead: 800_000,
            cacheCreation: 6_000,
          },
          contextOccupancy: null,
        }),
    }
    const { container } = render(<App />)
    expect(screen.queryByTestId('status-context-meter')).not.toBeInTheDocument()
    expect(screen.queryByRole('progressbar', { name: /context window usage/i })).not.toBeInTheDocument()
    // The header chip stays the empty placeholder — no fabricated number.
    const chip = container.querySelector('#header .status-context')
    expect(chip?.textContent ?? '').not.toMatch(/tokens/)
  })

  it('prefers the snapshot maxTokens over the registry window for the meter label (#6769)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-sdk')],
      activeSessionId: 's1',
      modelsByProvider: { 'claude-sdk': { models: [
          // Registry thinks 200k; the SDK snapshot says the window is 1M.
          { id: 'sonnet', label: 'Sonnet 4.6', fullId: 'claude-sonnet-4-6', contextWindow: 200_000 },
          ], defaultModelId: null } },
      getActiveSessionState: () =>
        sessionState('sonnet', {
          contextOccupancy: {
            totalTokens: 110_000,
            maxTokens: 1_000_000,
            autoCompactThreshold: 900_000,
            isAutoCompactEnabled: true,
            source: 'context-usage-api' as const,
          },
        }),
    }
    render(<App />)
    const label = screen.getByTestId('status-context-label')
    expect(label.textContent).toContain('110.0k')
    expect(label.textContent).toContain('1M')
  })
})

// #5998 — App-level view-mode effect (App.tsx). The effect:
//   1. forces a user-shell (terminal-only) session's view to 'terminal'
//      when it's sitting on the now-hidden Chat tab;
//   2. forces a non-PTY (chat) provider back to 'chat' if it's stranded on
//      the Output tab — but ONLY once the provider is known (not null), the
//      #5838 null-provider guard, so a persisted Output view for a claude-tui
//      session isn't kicked away during the load/reconnect window;
//   3. opts a PTY-backed session (BOTH claude-tui AND user-shell) into the
//      live terminal mirror when on the Output tab + connected, re-subscribing
//      after a reconnect (connectionPhase flips back to 'connected').
describe('App-level view-mode effect (#5998)', () => {
  function session(provider: string) {
    return {
      sessionId: 's1',
      name: 'Test',
      cwd: '/tmp',
      type: 'cli' as const,
      hasTerminal: true,
      model: null,
      permissionMode: null,
      isBusy: false,
      createdAt: Date.now(),
      conversationId: null,
      provider,
    }
  }

  // AC1 — switching to a user-shell session forces viewMode to 'terminal'
  // (the Chat tab is hidden for a terminal-only provider, so a session sitting
  // on the persisted 'chat' default must snap to the Output terminal).
  it('forces viewMode to terminal for a user-shell session sitting on chat (AC1)', () => {
    const setViewMode = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('user-shell')],
      activeSessionId: 's1',
      viewMode: 'chat',
      serverCapabilities: { userShell: true },
      setViewMode,
    }
    render(<App />)
    expect(setViewMode).toHaveBeenCalledWith('terminal')
  })

  it('does NOT force a user-shell session away from a non-chat tab (System stays put) (AC1)', () => {
    // The effect only redirects from the now-hidden Chat tab — Files/System are
    // useful for a shell's cwd and must not be snapped back (#5997).
    const setViewMode = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('user-shell')],
      activeSessionId: 's1',
      viewMode: 'system',
      serverCapabilities: { userShell: true },
      setViewMode,
    }
    render(<App />)
    expect(setViewMode).not.toHaveBeenCalled()
  })

  // AC2 — a non-PTY (chat) provider stranded on the Output tab is forced back
  // to chat once the provider is known.
  it('forces viewMode to chat when a non-PTY provider is stranded on the Output tab (AC2)', () => {
    const setViewMode = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-sdk')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      setViewMode,
    }
    render(<App />)
    expect(setViewMode).toHaveBeenCalledWith('chat')
  })

  // AC2 — the #5838 null-provider guard: during the initial-load / reconnect
  // window the active session's provider is still null/unknown. Force-switching
  // then would kick the operator out of a persisted Output view for a
  // claude-tui session, so the effect must NOT force away from 'terminal'.
  it('does NOT force-switch from terminal while the provider is still null (#5838 guard) (AC2)', () => {
    const setViewMode = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      // No matching session for activeSessionId → activeSessionProvider is null
      // (the load/reconnect window before session_list resolves the provider).
      sessions: [],
      activeSessionId: 's1',
      viewMode: 'terminal',
      setViewMode,
    }
    render(<App />)
    expect(setViewMode).not.toHaveBeenCalled()
  })

  // AC3 — a PTY provider on the Output tab + connected subscribes to the mirror.
  // BOTH claude-tui and user-shell are PTY-backed (isPtyProvider = isTui ||
  // isUserShell), so both subscribe.
  it('subscribes to the terminal mirror for a claude-tui session on Output + connected (AC3)', () => {
    const subscribeTerminalMirror = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-tui')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      subscribeTerminalMirror,
    }
    render(<App />)
    expect(subscribeTerminalMirror).toHaveBeenCalledWith('s1')
  })

  it('subscribes to the terminal mirror for a user-shell session on Output + connected (AC3)', () => {
    const subscribeTerminalMirror = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('user-shell')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      serverCapabilities: { userShell: true },
      subscribeTerminalMirror,
    }
    render(<App />)
    expect(subscribeTerminalMirror).toHaveBeenCalledWith('s1')
  })

  it('does NOT subscribe for a non-PTY (chat) provider even on the Output tab (AC3)', () => {
    // A claude-sdk session has no PTY mirror; it's force-switched to chat
    // (AC2) and never subscribes.
    const subscribeTerminalMirror = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-sdk')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      subscribeTerminalMirror,
    }
    render(<App />)
    expect(subscribeTerminalMirror).not.toHaveBeenCalled()
  })

  it('does NOT subscribe while disconnected, then subscribes when the socket connects (AC3)', () => {
    // The opt-in is gated on a live socket (connectionPhase === 'connected').
    const subscribeTerminalMirror = vi.fn()
    stateOverrides = {
      connectionPhase: 'connecting',
      sessions: [session('claude-tui')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      subscribeTerminalMirror,
    }
    const { rerender } = render(<App />)
    expect(subscribeTerminalMirror).not.toHaveBeenCalled()

    stateOverrides = { ...stateOverrides, connectionPhase: 'connected' }
    rerender(<App />)
    expect(subscribeTerminalMirror).toHaveBeenCalledWith('s1')
  })

  it('re-subscribes to the terminal mirror after a reconnect (AC3)', () => {
    // A reconnect clears the server-side terminalSessionIds set, so the effect
    // must re-run on the connectionPhase change and re-subscribe — otherwise
    // the mirror silently stops updating (#5838).
    const subscribeTerminalMirror = vi.fn()
    const unsubscribeTerminalMirror = vi.fn()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [session('claude-tui')],
      activeSessionId: 's1',
      viewMode: 'terminal',
      subscribeTerminalMirror,
      unsubscribeTerminalMirror,
    }
    const { rerender } = render(<App />)
    expect(subscribeTerminalMirror).toHaveBeenCalledTimes(1)

    // Drop the connection (cleanup runs → unsubscribe), then reconnect.
    stateOverrides = { ...stateOverrides, connectionPhase: 'reconnecting' }
    rerender(<App />)
    expect(unsubscribeTerminalMirror).toHaveBeenCalledWith('s1')

    stateOverrides = { ...stateOverrides, connectionPhase: 'connected' }
    rerender(<App />)
    expect(subscribeTerminalMirror).toHaveBeenCalledTimes(2)
    expect(subscribeTerminalMirror).toHaveBeenLastCalledWith('s1')
  })
})

// ---------------------------------------------------------------------------
// #7466 — a banner whose answer never went on the wire must not vanish
// ---------------------------------------------------------------------------
describe('#7466 — cross-session permission banner, failed send', () => {
  const bannerSession = {
    sessionId: 's1', name: 'Chroxy', cwd: '/tmp', type: 'cli' as const,
    hasTerminal: true, model: null, permissionMode: null, isBusy: false,
    createdAt: Date.now(), conversationId: null,
  }

  const livePermissionBanner = {
    id: 'n-1',
    sessionId: 's1',
    sessionName: 'Chroxy',
    eventType: 'permission' as const,
    message: 'Bash: rm -rf /tmp/x',
    timestamp: Date.now(),
    requestId: 'req-abc',
  }

  function connectedWithBanner(overrides: Record<string, unknown> = {}) {
    return {
      connectionPhase: 'connected',
      sessions: [bannerSession],
      activeSessionId: 's1',
      // No prompt message for req-abc anywhere: the banner's staleness gate is
      // conservative on absence, so the buttons render. That keeps this case
      // about the SEND result and nothing else.
      sessionStates: {},
      sessionNotifications: [livePermissionBanner],
      ...overrides,
    }
  }

  it('keeps the banner when sendPermissionResponse reports the send failed', () => {
    // #6308/#5699: the socket can be OPEN at render and CLOSING by the click, and
    // sendPermissionResponse returns false rather than throwing. Dismissing anyway
    // deleted the row outright (dismissSessionNotification filters it out of the
    // store) — so the operator's only record of the request was destroyed by a
    // click that did nothing, and the banner stack collapsing under the cursor is
    // what invites the second, mis-aimed click.
    const sendPermissionResponse = vi.fn(() => false as const)
    const dismissSessionNotification = vi.fn()
    stateOverrides = connectedWithBanner({ sendPermissionResponse, dismissSessionNotification })
    render(<App />)

    fireEvent.click(screen.getByLabelText('Allow'))
    expect(sendPermissionResponse).toHaveBeenCalledWith('req-abc', 'allow')
    expect(dismissSessionNotification).not.toHaveBeenCalled()
  })

  it('keeps the banner when a Deny fails to send', () => {
    const sendPermissionResponse = vi.fn(() => false as const)
    const dismissSessionNotification = vi.fn()
    stateOverrides = connectedWithBanner({ sendPermissionResponse, dismissSessionNotification })
    render(<App />)

    fireEvent.click(screen.getByLabelText('Deny'))
    expect(sendPermissionResponse).toHaveBeenCalledWith('req-abc', 'deny')
    expect(dismissSessionNotification).not.toHaveBeenCalled()
  })

  it('POSITIVE CONTROL: dismisses the banner when the answer WAS sent', () => {
    const sendPermissionResponse = vi.fn(() => 'sent' as const)
    const dismissSessionNotification = vi.fn()
    stateOverrides = connectedWithBanner({ sendPermissionResponse, dismissSessionNotification })
    render(<App />)

    fireEvent.click(screen.getByLabelText('Allow'))
    expect(dismissSessionNotification).toHaveBeenCalledWith('n-1')
  })

  it("POSITIVE CONTROL: dismisses on 'queued' too — a queued answer is not a failure", () => {
    const sendPermissionResponse = vi.fn(() => 'queued' as const)
    const dismissSessionNotification = vi.fn()
    stateOverrides = connectedWithBanner({ sendPermissionResponse, dismissSessionNotification })
    render(<App />)

    fireEvent.click(screen.getByLabelText('Deny'))
    expect(dismissSessionNotification).toHaveBeenCalledWith('n-1')
  })

  // #7466 review finding 1 — the App->banner WIRING of the third gate. The
  // component's own behaviour is pinned in NotificationBannersStale.test.tsx;
  // this pins that App actually feeds it `connectionPhase`, which is the
  // "guard wired to only some of its callers" failure the component tests
  // cannot see.
  it('disables the banner buttons while the socket is down', () => {
    stateOverrides = connectedWithBanner({ connectionPhase: 'reconnecting' })
    render(<App />)
    expect(screen.getByLabelText('Allow')).toBeDisabled()
    expect(screen.getByLabelText('Deny')).toBeDisabled()
    expect(screen.getByTestId('notification-banner-disconnected-hint')).toBeInTheDocument()
  })

  it('POSITIVE CONTROL: the same banner is enabled while connected', () => {
    stateOverrides = connectedWithBanner()
    render(<App />)
    expect(screen.getByLabelText('Allow')).toBeEnabled()
    expect(screen.queryByTestId('notification-banner-disconnected-hint')).not.toBeInTheDocument()
  })

  // #7466 review nit 5 — an INERT permission row retires by mark-read, not by
  // deletion. Wiring-level: the component gets `onMarkRead`, and App must hand
  // it `markSessionNotificationRead` rather than the removing `onDismiss`.
  it('marks an inert permission row read instead of deleting it', () => {
    const markSessionNotificationRead = vi.fn()
    const dismissSessionNotification = vi.fn()
    stateOverrides = connectedWithBanner({
      markSessionNotificationRead,
      dismissSessionNotification,
      // A prompt the store has SEEN and knows is expired -> 'not-pending'.
      // The rest of the SessionState shape is present because App reads several
      // of these fields off the active session while rendering.
      sessionStates: {
        s1: {
          messages: [{
            id: 'm-1', type: 'prompt', content: 'Bash: rm -rf /tmp/x',
            timestamp: 1, requestId: 'req-abc', expiresAt: Date.now() - 1,
          }],
          streamingMessageId: null,
          activeModel: null,
          permissionMode: null,
          contextUsage: null,
          sessionCost: null,
          isIdle: true,
          activeAgents: [],
          isPlanPending: false,
          systemMessages: [],
          childAgentEvents: [],
          sessionRules: [],
          claudeReady: true,
        },
      },
    })
    render(<App />)

    expect(screen.getByTestId('notification-banner-stale')).toBeInTheDocument()
    expect(screen.queryByLabelText('Allow')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Dismiss'))
    expect(markSessionNotificationRead).toHaveBeenCalledWith('n-1')
    expect(dismissSessionNotification).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// #7516 — an operator-clicked session jump must not be a live-looking dead click
// ---------------------------------------------------------------------------
/**
 * These are the WIRING cells: that App actually derives the predicate from the
 * SAME `sessions` roster `switchSession` membership-checks against (#7511). The
 * components' own behaviour is pinned in `NotificationJumpGate.test.tsx`; this
 * file is the only place that can see the wiring, which is the
 * "guard wired to only some of its callers" half of the defect.
 */
describe('#7516 — the notification session-jump is gated on roster membership', () => {
  const CHROXY = {
    sessionId: 's1', name: 'Chroxy', cwd: '/tmp', type: 'cli' as const,
    hasTerminal: true, model: null, permissionMode: null, isBusy: false,
    createdAt: 1, conversationId: null,
  }
  const notification = {
    id: 'n-1',
    sessionId: 's1',
    sessionName: 'Chroxy',
    eventType: 'completed' as const,
    message: 'Turn finished',
    timestamp: 1,
  }

  function bannerStack() {
    const stack = document.querySelector('.notification-banners')
    expect(stack, 'the banner stack did not render at all').not.toBeNull()
    return within(stack as HTMLElement)
  }

  function withRoster(sessions: unknown[], over: Record<string, unknown> = {}) {
    return {
      connectionPhase: 'connected',
      sessions,
      activeSessionId: null,
      sessionNotifications: [notification],
      ...over,
    }
  }

  it('CONTROL: a LISTED session keeps its banner jump button, and it switches', () => {
    const switchSession = vi.fn(() => true)
    stateOverrides = withRoster([CHROXY], { switchSession })
    render(<App />)
    fireEvent.click(bannerStack().getByRole('button', { name: 'Chroxy' }))
    expect(switchSession).toHaveBeenCalledWith('s1')
  })

  it('an ABSENT session presents no jump affordance in the banner', () => {
    const switchSession = vi.fn(() => true)
    stateOverrides = withRoster([], { switchSession })
    render(<App />)
    const stack = bannerStack()
    // The RECORD survives — this is a gate, not a dismissal (#7353).
    expect(stack.getByText('Chroxy')).toBeInTheDocument()
    expect(stack.getByText('Turn finished')).toBeInTheDocument()
    // ...and it says WHY, rather than going silently affordance-less.
    expect(stack.getByTestId('notification-banner-session-gone')).toBeInTheDocument()
    // Nothing to aim at: the dead click is impossible, not merely harmless.
    expect(stack.queryByRole('button', { name: 'Chroxy' })).toBeNull()
    expect(switchSession).not.toHaveBeenCalled()
  })

  it('CONTROL: a LISTED session still jumps from the notifications widget row', () => {
    const switchSession = vi.fn(() => true)
    const markSessionNotificationRead = vi.fn()
    stateOverrides = withRoster([CHROXY], { switchSession, markSessionNotificationRead })
    render(<App />)
    fireEvent.click(screen.getByTestId('notifications-widget-trigger'))
    fireEvent.click(screen.getByTestId('notifications-widget-item-body-n-1'))
    expect(markSessionNotificationRead).toHaveBeenCalledWith('n-1')
    expect(switchSession).toHaveBeenCalledWith('s1')
  })

  it('an ABSENT session marks the widget row read WITHOUT jumping', () => {
    const switchSession = vi.fn(() => true)
    const markSessionNotificationRead = vi.fn()
    stateOverrides = withRoster([], { switchSession, markSessionNotificationRead })
    render(<App />)
    fireEvent.click(screen.getByTestId('notifications-widget-trigger'))
    expect(screen.getByTestId('notifications-widget-item-gone-n-1')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('notifications-widget-item-body-n-1'))
    // Not a dead click: the row is acknowledged and the panel closes.
    expect(markSessionNotificationRead).toHaveBeenCalledWith('n-1')
    // But no dead id reaches the choke point at all. (Since #7535 a dead id
    // that DID reach it would be inert rather than half-applied — the gate is
    // here because the row must not offer the jump, not because the handler
    // used to misbehave.)
    expect(switchSession).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// #7466 — the banner block's footprint outlives the LAST banner
// ---------------------------------------------------------------------------
/**
 * Wiring cell for `NotificationBannerLayoutHold.test.tsx`. The component can
 * only hold a retired banner's height if it is STILL MOUNTED when the list goes
 * empty, and that is App's decision: it used to mount the component only while
 * `sessionNotifications.length > 0`, which unmounted it (and the hold with it)
 * in the same commit that removed the last row (`dismissSessionNotification`
 * deletes outright). A component that holds perfectly under a parent that
 * unmounts it is the "guard wired to only some of its callers" failure.
 */
describe('#7466 — App keeps the banner slot mounted when the last notification is removed', () => {
  it('holds the stack height after the list empties', () => {
    const real = Element.prototype.getBoundingClientRect
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.getAttribute('role') === 'log' && this.classList.contains('notification-banners')) {
        return { height: 44, width: 300, top: 0, left: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} } as DOMRect
      }
      return real.call(this)
    })
    try {
      const note = {
        id: 'n-1', sessionId: 's1', sessionName: 'Chroxy',
        eventType: 'completed' as const, message: 'Turn finished', timestamp: 1,
      }
      stateOverrides = { connectionPhase: 'connected', sessions: [], activeSessionId: null, sessionNotifications: [note] }
      const { rerender } = render(<App />)
      expect(document.querySelector('.notification-banners')).not.toBeNull()
      stateOverrides = { connectionPhase: 'connected', sessions: [], activeSessionId: null, sessionNotifications: [] }
      rerender(<App />)
      expect(document.querySelector('.notification-banners')).toBeNull()
      const slot = screen.getByTestId('notification-banners-slot')
      expect(slot.style.minHeight).toBe('44px')
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// #7535 — a REFUSED session jump must apply NO part of a successful one
// ---------------------------------------------------------------------------
/**
 * `handleSwitchSession` is the shared handler behind four callers: the session
 * tabs, follow-mode, the permission auto-switch, and the OS turn-complete
 * notification's click. Only the last can hand it an id the roster has since
 * dropped — the tabs index into `sessions` itself, and the two RENDERED
 * notification surfaces are gated at render time by #7516/PR #7528.
 *
 * The OS one has no render surface to gate. PR #7528 left it on the grounds
 * that a stale click there "lands on `switchSession`'s silent refusal", but the
 * refusal was not silent: the handler ran `setControlRoomActive(false)` BEFORE
 * asking the store anything. So the entire observable outcome of clicking an OS
 * notification for a session that closed while the operator was away was that
 * the Control Room they were reading closed and the jump did not happen —
 * HALF of a switch, applied to a switch that was refused. PR #7528's own widget
 * comment names that as the reason a dead id must not reach this handler.
 *
 * The remedy is ORDERING, not noise. Every side effect now hangs off
 * `switchSession`'s boolean, and there is still exactly ONE membership
 * implementation — the store's. Silence on refusal is kept deliberately: what
 * #7511 got right was doing nothing, and what was broken was doing half of
 * something. See the PR body for the adjudication against a toast.
 *
 * These are App-level cells because `handleSwitchSession` is not exported and
 * `controlRoomActive` is local App state; nothing below App can see either.
 */
describe('#7535 — the OS turn-complete notification click applies no half-switch', () => {
  const SESSION = (id: string, name: string) => ({
    sessionId: id, name, cwd: '/tmp/work', type: 'cli' as const, hasTerminal: true,
    model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null,
  })
  const ALPHA = SESSION('s1', 'Alpha')
  const BETA = SESSION('s2', 'Beta')

  /**
   * The per-session slice App actually reads on this path. `messages` and
   * `activeAgents` are not padding — App derives `pendingPermissionCounts` and
   * the per-tab activity summary from EVERY session state, and the
   * turn-complete memo consumes the first of those to suppress a notification
   * for a session that stopped ON a permission prompt. A partial fixture
   * crashes the render rather than skipping the derivation, which is how this
   * came to be filled out.
   */
  const sessionState = (isIdle: boolean) => ({
    isIdle,
    messages: [],
    activeAgents: [],
    streamingMessageId: null,
  })

  let hasFocusSpy: ReturnType<typeof vi.spyOn> | null = null

  beforeEach(() => {
    // The hook only dispatches while the window is UNFOCUSED — which is
    // precisely why the click can land minutes later against a roster that has
    // moved on. jsdom reports focus by default, so without this the hook's own
    // gate suppresses every notification and all these cells pass vacuously
    // (the arming assertion below is the positive control for exactly that).
    hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    // The hook holds every "Finished" card for STOP_SIGNAL_GRACE_MS (#9272) so
    // a late Stop signal can still suppress it; fake timers let the arming
    // helper wait that grace out deterministically.
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    hasFocusSpy?.mockRestore()
    hasFocusSpy = null
  })

  /**
   * A stand-in for the real `switchSession` door, stating the contract it is
   * standing in for (the #7475 test's convention): the already-active id is
   * accepted without a roster reading, anything else must be listed. Read live
   * off `stateOverrides` so a roster change between arming and clicking is
   * reflected — that IS the scenario.
   */
  function realisticSwitchSession() {
    return vi.fn((sessionId: string) => {
      const s = stateOverrides as { sessions?: { sessionId: string }[]; activeSessionId?: string | null }
      if (sessionId === s.activeSessionId) return true
      return (s.sessions ?? []).some((x) => x.sessionId === sessionId)
    })
  }

  /**
   * Drive the REAL hook across a busy -> idle edge for s1 and hand back the
   * `onClick` the OS card carries. That callback is production code — the
   * `() => clickRef.current?.(session.sessionId)` arrow closed over App's
   * `handleSwitchSession` — so these cells exercise the wiring, not a stub.
   */
  function armTurnCompleteNotification(over: Record<string, unknown>) {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [ALPHA, BETA],
      activeSessionId: 's2',
      sessionStates: { s1: sessionState(false), s2: sessionState(true) },
      ...over,
    }
    const { rerender } = render(<App />)
    // s1 finishes its turn.
    stateOverrides = {
      ...stateOverrides,
      sessionStates: { s1: sessionState(true), s2: sessionState(true) },
    }
    rerender(<App />)
    // Wait out the Stop-signal grace: the card fires at fire time, not at the edge.
    act(() => { vi.advanceTimersByTime(STOP_SIGNAL_GRACE_MS + 1) })

    expect(
      sendNativeNotificationMock,
      'the turn-complete notification never fired — the rest of this cell would pass vacuously',
    ).toHaveBeenCalledWith('Chroxy: Alpha', expect.objectContaining({ tag: 'chroxy-turn-s1' }))
    // Indexed rather than `.at(-1)`: this package's `lib` predates ES2022, so
    // `Array.prototype.at` fails `tsc --noEmit` (the `Object.hasOwn` note in
    // store/utils.ts, same cause).
    const calls = sendNativeNotificationMock.mock.calls
    const onClick = calls[calls.length - 1]![1]?.onClick
    expect(typeof onClick, 'the notification carried no click callback').toBe('function')
    return { rerender, onClick: onClick! }
  }

  function openControlRoom() {
    fireEvent.click(screen.getByTestId('sidebar-panel-slot-launcher-control-room'))
    expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
  }

  it('announces the next turn when the previous interruption and restart render together (#10399)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [ALPHA, BETA],
      activeSessionId: 's2',
      sessionStates: { s1: sessionState(false), s2: sessionState(true) },
    }
    const { rerender } = render(<App />)
    const restart = { notificationTurn: { stopped: false }, lastTurnStoppedAt: Date.now() }
    for (const isIdle of [false, true]) {
      stateOverrides = {
        ...stateOverrides,
        sessionStates: { s1: { ...sessionState(isIdle), ...restart }, s2: sessionState(true) },
      }
      rerender(<App />)
    }
    act(() => { vi.advanceTimersByTime(STOP_SIGNAL_GRACE_MS + 1) })
    expect(sendNativeNotificationMock).toHaveBeenCalledOnce()
    expect(sendNativeNotificationMock).toHaveBeenCalledWith('Chroxy: Alpha', expect.objectContaining({ sessionId: 's1' }))
  })

  it('CONTROL: a LISTED session jumps, and the click closes the Control Room', () => {
    // The success path is unchanged, and it is asserted first so the two
    // refusal cells below cannot be satisfied by a handler that simply stopped
    // closing the Control Room for everyone.
    const switchSession = realisticSwitchSession()
    const { onClick } = armTurnCompleteNotification({ switchSession })
    openControlRoom()
    act(() => { onClick() })
    expect(switchSession).toHaveBeenCalledWith('s1')
    expect(screen.queryByTestId('control-room-main')).not.toBeInTheDocument()
  })

  it('an ABSENT session does NOT close the Control Room', () => {
    // The issue's first acceptance criterion. Red before the reorder: the
    // handler closed the Control Room and then asked.
    const switchSession = realisticSwitchSession()
    const { rerender, onClick } = armTurnCompleteNotification({ switchSession })
    openControlRoom()
    // The session closes while the operator is away — the notification card is
    // already sitting in the OS notification centre with s1's id baked in.
    stateOverrides = { ...stateOverrides, sessions: [BETA] }
    rerender(<App />)
    act(() => { onClick() })
    expect(switchSession).toHaveBeenCalledWith('s1')
    expect(switchSession).toHaveReturnedWith(false)
    expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
  })

  it('an ABSENT session does not latch the switching skeleton either', () => {
    // The handler's SECOND side effect, audited on the same rule. #7475 already
    // gated this one on the boolean, so this cell is a regression pin rather
    // than a red-first cell — stated here so "every side effect is downstream
    // of the boolean" is enumerated rather than asserted for the one that broke.
    const switchSession = realisticSwitchSession()
    const { rerender, onClick } = armTurnCompleteNotification({ switchSession })
    stateOverrides = { ...stateOverrides, sessions: [BETA] }
    rerender(<App />)
    act(() => { onClick() })
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
  })

  it('the STORE is still what refuses — App does not grow a second membership check', () => {
    // #7475 collapsed four call-site membership copies into one door. Fixing
    // this by re-asking `isSessionListed` inside the handler and never calling
    // `switchSession` would pass the cell above and reopen that hole, so the
    // question must still reach the choke point.
    const switchSession = realisticSwitchSession()
    const { rerender, onClick } = armTurnCompleteNotification({ switchSession })
    stateOverrides = { ...stateOverrides, sessions: [BETA] }
    rerender(<App />)
    act(() => { onClick() })
    expect(switchSession).toHaveBeenCalledWith('s1')
  })

  it('#5204 SURVIVES: clicking the already-active session tab still leaves the Control Room', () => {
    // The regression the reorder is most likely to cause. `setControlRoomActive`
    // sat first precisely so it ran for the already-active id, which #5204 needs
    // (the CR is overlaid ON TOP of that session, so its tab is the way back).
    // The ordering fix keeps it by hanging off the boolean, which the store
    // returns `true` for on the already-active id without touching anything.
    const switchSession = realisticSwitchSession()
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [ALPHA, BETA],
      activeSessionId: 's1',
      switchSession,
    }
    render(<App />)
    openControlRoom()
    fireEvent.click(screen.getByTestId('session-tab-s1'))
    expect(screen.queryByTestId('control-room-main')).not.toBeInTheDocument()
    // ...and it must not blank the content area, since activeSessionId never
    // changes and nothing would ever clear the flag (#7475's wedge).
    expect(screen.queryByTestId('session-loading-skeleton')).not.toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// #7538 — a Control Room session jump LEAVES the Control Room
// ---------------------------------------------------------------------------
/**
 * The orchestration Runs tab and the mission-control tab render INSIDE the
 * Control Room, which owns the whole main area (`controlRoomActive` is local App
 * state). Both used to call the store's `switchSession` directly, so a click on
 * "Open session" on a live node changed `activeSessionId` underneath and left the
 * operator on the Runs tab: the button reported success by doing nothing visible.
 *
 * They now go through App's `handleSwitchSession`, the handler every other
 * operator-aimed jump uses, which closes the Control Room on a successful switch
 * (#5204/#7535). These are App-level cells because nothing below App can see
 * `controlRoomActive`; the wiring is pinned separately in
 * `components/SwitchSessionCallSites.test.tsx`.
 */
describe('#7538 — an orchestration node\'s "Open session" leaves the Control Room', () => {
  const SESSION = (id: string, name: string) => ({
    sessionId: id, name, cwd: '/tmp/work', type: 'cli' as const, hasTerminal: true,
    model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null,
  })
  const ALPHA = SESSION('s1', 'Alpha')
  const BETA = SESSION('s2', 'Beta')
  const USAGE = {
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0.1, pricedCostUsd: 0, effectiveUsd: 0.1234, unknownCostTurns: 0,
  }
  const node = (nodeId: string, sessionId: string | null) => ({
    nodeId, runId: 'run_1', title: `Audit ${nodeId}`, role: 'worker.audit',
    provider: 'codex', model: 'm', status: 'done', attempt: 0, committeeIterations: 0,
    sessionId, worktreePath: null, branch: null, planSummary: null,
    resultSummary: null, usage: USAGE, createdAt: 1000, updatedAt: 1500,
  })
  const runDetail = (nodes: ReturnType<typeof node>[]) => ({
    runId: 'run_1', title: 'Repo audit', preset: 'repo-audit', status: 'done', cwd: '/repo',
    epicPromptPreview: 'Audit', epicPrompt: 'Audit the repo thoroughly',
    architect: { provider: 'claude-sdk', model: 'fable' },
    budget: { capUsd: 5, spentUsd: 0.1234, state: 'ok' }, usage: USAGE,
    nodeCounts: { total: nodes.length, running: 0, done: nodes.length, failed: 0 },
    pendingUserGates: 0, createdAt: 1000, updatedAt: 2000,
    nodes, gates: [], timeline: [],
    usageRollup: { total: USAGE, byRole: {}, byModel: {} },
    meteringGaps: [],
  })

  /** The store door's contract: the already-active id is accepted, anything else must be listed. */
  function realisticSwitchSession() {
    return vi.fn((sessionId: string) => {
      const s = stateOverrides as { sessions?: { sessionId: string }[]; activeSessionId?: string | null }
      if (sessionId === s.activeSessionId) return true
      return (s.sessions ?? []).some((x) => x.sessionId === sessionId)
    })
  }

  function runsStore(nodes: ReturnType<typeof node>[], over: Record<string, unknown> = {}) {
    const detail = runDetail(nodes)
    return {
      connectionPhase: 'connected',
      sessions: [ALPHA, BETA],
      activeSessionId: 's2',
      serverCapabilities: { orchestration: true },
      orchestrationRuns: { generatedAt: new Date(1_800_000_000_000).toISOString(), runs: [detail], error: null },
      orchestrationRunsLoading: false,
      orchestrationRunDetails: { run_1: { detail, seq: 3 } },
      orchestrationRunDetailLoading: new Set<string>(),
      orchestrationRunDetailErrors: {},
      orchestrationRunDetailStale: {},
      orchestrationPendingActions: {},
      orchestrationActionResults: {},
      selectedRunId: 'run_1',
      requestOrchestrationRuns: vi.fn(() => true),
      requestOrchestrationRunDetail: vi.fn(() => true),
      selectRun: vi.fn(),
      switchSession: realisticSwitchSession(),
      ...over,
    }
  }

  beforeEach(() => {
    // The Control Room restores its last tab from localStorage; landing on Runs
    // directly keeps this cell about the jump rather than about tab navigation.
    try { localStorage.setItem('chroxy_cr_tab', 'runs') } catch { /* jsdom always provides localStorage */ }
  })
  afterEach(() => {
    try { localStorage.removeItem('chroxy_cr_tab') } catch { /* jsdom always provides localStorage */ }
  })

  function openControlRoom() {
    fireEvent.click(screen.getByTestId('sidebar-panel-slot-launcher-control-room'))
    expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
  }

  it('a LIVE node: the click switches the session AND closes the Control Room', () => {
    stateOverrides = runsStore([node('st_a', 's1')])
    render(<App />)
    openControlRoom()
    // Positive control: the Runs tab really rendered the live node's button, so
    // the cell cannot pass by never finding anything to click.
    const button = screen.getByTestId('orch-node-open-session')
    fireEvent.click(button)
    expect((stateOverrides as { switchSession: ReturnType<typeof vi.fn> }).switchSession)
      .toHaveBeenCalledWith('s1')
    expect(
      screen.queryByTestId('control-room-main'),
      'the session switched underneath and the operator is still looking at the Runs tab (#7538)',
    ).not.toBeInTheDocument()
  })

  it('the #7536 membership gate still holds: a dead node offers no button and the Control Room stays', () => {
    stateOverrides = runsStore([node('st_a', 's_gone')])
    render(<App />)
    openControlRoom()
    expect(screen.queryByTestId('orch-node-open-session')).toBeNull()
    expect(screen.getByTestId('orch-node-session-gone')).toBeInTheDocument()
    expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
    expect((stateOverrides as { switchSession: ReturnType<typeof vi.fn> }).switchSession).not.toHaveBeenCalled()
  })

  it('a node whose session closes between render and click does not half-apply (#7535 still holds)', () => {
    const switchSession = realisticSwitchSession()
    stateOverrides = runsStore([node('st_a', 's1')], { switchSession })
    render(<App />)
    openControlRoom()
    const button = screen.getByTestId('orch-node-open-session')
    // The roster moves on after the render the button came from; the handler's
    // boolean is what decides, so a refused jump leaves the Control Room open.
    stateOverrides = { ...stateOverrides, sessions: [BETA] }
    fireEvent.click(button)
    expect(switchSession).toHaveReturnedWith(false)
    expect(screen.getByTestId('control-room-main')).toBeInTheDocument()
  })
})

describe('#7328 — worktree-aware session tab cwd badge', () => {
  it('threads session_list.repoCwd through to the SessionBar tab-cwd badge', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'Worktree session',
          cwd: '/Users/blamechris/.chroxy/worktrees/34914672f8578ecdf71accf8f8aec47e',
          repoCwd: '/Users/blamechris/Projects/chroxy',
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: true,
        },
      ],
      activeSessionId: 's1',
    }
    const { container } = render(<App />)
    const badge = container.querySelector('.tab-cwd')
    expect(badge, 'tab-cwd badge must render').toBeTruthy()
    expect(badge!.textContent).toBe('chroxy')
    expect(badge!.textContent).not.toContain('34914672f8578ecdf71accf8f8aec47e')
  })

  it('leaves a plain (non-worktree) session tab-cwd badge showing the cwd basename', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'Plain session',
          cwd: '/home/user/projects/api',
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: false,
        },
      ],
      activeSessionId: 's1',
    }
    const { container } = render(<App />)
    expect(container.querySelector('.tab-cwd')?.textContent).toBe('api')
  })
})

// #8123 — follow-up to #7328: the same opaque worktree-hex leak, on the
// sidebar repo GROUP (not just the tab badge). Sessions were grouped by raw
// `cwd`, so a worktree-isolated session landed in its own hex-named group
// instead of alongside its repo's other sessions — the grouping's whole
// purpose (see sessions belonging to the same project together) was lost.
describe('#8123 — sidebar groups worktree sessions under their repo', () => {
  const chroxyRepo = '/Users/blamechris/Projects/chroxy'
  const worktreeCwd = '/Users/blamechris/.chroxy/worktrees/34914672f8578ecdf71accf8f8aec47e'

  it('groups a worktree session and a plain session of the SAME repo into ONE sidebar group named after the repo', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'Normal',
          cwd: chroxyRepo,
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: false,
        },
        {
          sessionId: 's2',
          name: 'Worktree',
          cwd: worktreeCwd,
          repoCwd: chroxyRepo,
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 2,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: true,
        },
      ],
      activeSessionId: 's1',
    }
    const { container } = render(<App />)
    // Exactly one repo group — not two (one per distinct cwd, pre-fix).
    expect(container.querySelectorAll('.sidebar-repo-header').length).toBe(1)
    expect(container.querySelector('.sidebar-repo-name')?.textContent).toBe('chroxy')
    expect(screen.getByTestId(`repo-header-${chroxyRepo}`)).toBeInTheDocument()
    // The worktree hex must never surface as its own group key/testid.
    expect(screen.queryByTestId(`repo-header-${worktreeCwd}`)).not.toBeInTheDocument()
    // Both sessions rendered as rows (SessionBar tabs) — neither dropped by the regroup.
    expect(screen.getByTestId('session-tab-s1')).toBeInTheDocument()
    expect(screen.getByTestId('session-tab-s2')).toBeInTheDocument()
  })

  it('positive control: a non-worktree session without repoCwd still groups by its own cwd (unchanged)', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'API',
          cwd: '/home/user/projects/api',
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
        },
      ],
      activeSessionId: 's1',
    }
    const { container } = render(<App />)
    expect(container.querySelectorAll('.sidebar-repo-header').length).toBe(1)
    expect(container.querySelector('.sidebar-repo-name')?.textContent).toBe('api')
    expect(screen.getByTestId('repo-header-/home/user/projects/api')).toBeInTheDocument()
  })

  it('two DIFFERENT repos each keep their own group even when both have worktree sessions', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'Chroxy WT',
          cwd: worktreeCwd,
          repoCwd: chroxyRepo,
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: true,
        },
        {
          sessionId: 's2',
          name: 'Other WT',
          cwd: '/Users/blamechris/.chroxy/worktrees/aaaa1111bbbb2222cccc3333dddd4444',
          repoCwd: '/Users/blamechris/Projects/other-repo',
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 2,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: true,
        },
      ],
      activeSessionId: 's1',
    }
    const { container } = render(<App />)
    expect(container.querySelectorAll('.sidebar-repo-header').length).toBe(2)
    const names = [...container.querySelectorAll('.sidebar-repo-name')].map(n => n.textContent)
    expect(names.sort()).toEqual(['chroxy', 'other-repo'])
  })

  // "New session in this repo" (Sidebar's per-group `+` button) must still
  // work after the regroup — and now targets the REAL repo dir (repoCwd),
  // not a worktree hex path, which is the more useful behaviour anyway.
  it('the "new session in this repo" action still works for a worktree-grouped repo', () => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [
        {
          sessionId: 's1',
          name: 'Worktree',
          cwd: worktreeCwd,
          repoCwd: chroxyRepo,
          type: 'cli',
          hasTerminal: true,
          model: null,
          permissionMode: null,
          isBusy: false,
          createdAt: 1,
          conversationId: null,
          provider: 'claude-sdk',
          worktree: true,
        },
      ],
      activeSessionId: 's1',
    }
    render(<App />)
    expect(screen.queryByTestId('create-session-modal-mock')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId(`sidebar-new-session-${chroxyRepo}`))
    expect(screen.getByTestId('create-session-modal-mock')).toBeInTheDocument()
  })
})

// #9580: the model is named ONCE per surface — the header's model control. The
// status row and the footer no longer repeat it, so "consistent" now means
// "only one copy", with the actual target in that copy's tooltip.
describe('model labels across actual dashboard callers (#8260, #9580)', () => {
  const cases = [
    { provider: 'claude-sdk', model: 'claude-haiku-4-5-20251101', label: 'Haiku 4.5', modelSwitch: true },
    { provider: 'claude-sdk', model: 'default', label: 'Provider default', modelSwitch: true },
    { provider: 'claude-tui', model: 'claude-haiku-4-5-20251101', label: 'Haiku 4.5', modelSwitch: false },
    { provider: 'claude-tui', model: 'default', label: 'Provider default', modelSwitch: false },
  ]
  it.each(cases)('names the model once for $provider / $model with the actual target tooltip', ({ provider, model, label, modelSwitch }) => {
    stateOverrides = {
      connectionPhase: 'connected',
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null, provider }],
      activeSessionId: 's1',
      availableProviders: [{ name: provider, label: provider, capabilities: { modelSwitch, permissionModeSwitch: false } }],
      modelsByProvider: { [provider]: { models: [
        { id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' },
        { id: 'default', fullId: 'default', label: 'Default' },
      ], defaultModelId: 'default' } },
      getActiveSessionState: () => ({ messages: [], streamingMessageId: null, activeModel: model, permissionMode: null, contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [], isPlanPending: false }),
    }
    const { container } = render(<App />)
    const header = screen.getByTestId(modelSwitch ? 'chat-settings-trigger' : 'active-model-badge')
    expect(header.textContent).toBe(label)
    expect(header.getAttribute('title')).toContain(model)
    expect(container.querySelector('.footer-model')).toBeNull()
    expect(container.querySelector('.status-model')).toBeNull()
    if (!modelSwitch) expect(screen.queryByTestId('chat-settings-trigger')).toBeNull()
  })
})

describe('null active-model default presentation (#8260)', () => {
  it.each([true, false])('shows the known default and its target in the header when modelSwitch=%s without setting the model', (modelSwitch) => {
    const provider = 'codex'
    const setModel = vi.fn()
    stateOverrides = { connectionPhase: 'connected', setModel,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null, provider }],
      activeSessionId: 's1', availableProviders: [{ name: provider, capabilities: { modelSwitch, permissionModeSwitch: false } }],
      modelsByProvider: { [provider]: { models: [{ id: 'haiku', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' }], defaultModelId: 'haiku' } },
      getActiveSessionState: () => ({ messages: [], streamingMessageId: null, activeModel: null, permissionMode: null, contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [], isPlanPending: false }) }
    render(<App />)
    const header = screen.getByTestId(modelSwitch ? 'chat-settings-trigger' : 'active-model-badge')
    // #9580: the name once; "server default" is stated in the tooltip.
    expect(header.textContent).toBe('Haiku 4.5')
    expect(header.title).toContain('claude-haiku-4-5')
    // The read-only badge is handed no roster (the picker is hidden), so only the
    // switchable control can say which row is the server default.
    if (modelSwitch) expect(header.title).toContain('Server default for new sessions.')
    expect(setModel).not.toHaveBeenCalled()
  })
})

describe('null active-model default presentation (#8603)', () => {
  it.each([true, false])('keeps unknown Claude neutral then reports observed Fable, switching=%s', modelSwitch => {
    const provider = modelSwitch ? 'claude-sdk' : 'claude-tui'
    const setModel = vi.fn()
    let activeModel: string | null = null
    stateOverrides = { connectionPhase: 'connected', setModel,
      sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', hasTerminal: true, model: null, permissionMode: null, isBusy: false, createdAt: Date.now(), conversationId: null, provider }],
      activeSessionId: 's1', availableProviders: [{ name: provider, capabilities: { modelSwitch, permissionModeSwitch: false } }],
      modelsByProvider: { [provider]: { models: [
        { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
        { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
      ], defaultModelId: 'sonnet-5-5' } },
      getActiveSessionState: () => ({ messages: [], streamingMessageId: null, activeModel, permissionMode: null, contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [], isPlanPending: false }) }
    const { container, rerender } = render(<App />)
    const header = () => screen.getByTestId(modelSwitch ? 'chat-settings-trigger' : 'active-model-badge')
    expect(header().textContent).toBe('Provider default')
    expect(header().title).not.toContain('claude-sonnet')
    expect(container.querySelector('.footer-model')).toBeNull()
    activeModel = 'claude-fable-5-1'
    rerender(<App />)
    expect(header().textContent).toBe('Fable 5.1')
    expect(header().title).toContain('claude-fable-5-1')
    expect(container.querySelector('.footer-model')).toBeNull()
    expect(setModel).not.toHaveBeenCalled()
  })
})

import { useConnectionStore as reviewStore } from './store/connection'

describe('#8593 actual App recovery', () => {
  function setup() {
    vi.mocked(reviewStore.subscribe).mockClear()
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput,
      sessions: [{ sessionId: 's1', name: 'One', cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }],
      sessionStates: { s1: { messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} } } }
    const view = render(<App />)
    return { sendInput, view, box: screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement }
  }
  function reject(sendInput: ReturnType<typeof vi.fn>, active = 's1') {
    const id = sendInput.mock.calls[0]![2].clientMessageId
    const delivery = { clientMessageId: id, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 }
    const state = { ...reviewStore.getState(), activeSessionId: active, sessionStates: { s1: { messages: [], activeAgents: [], isIdle: true, inputDeliveries: { [id]: delivery } } } }
    act(() => {
      for (const callback of recoverySubscriptions) callback(state)
    })
  }
  it('preserves restored paste A when a new paste B is appended before resend', () => {
    const { box, sendInput } = setup()
    const a = 'ORIGINAL-A\n'.repeat(30), b = 'NEW-B\n'.repeat(30)
    const paste = (text: string) => fireEvent.paste(box, { clipboardData: { files: [], items: [], getData: (t: string) => t === 'text/plain' ? text : '' } })
    paste(a)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sendInput.mock.calls[0]![0]).toBe(a)
    reject(sendInput)
    expect(box.value).toContain('Pasted text #1')
    box.setSelectionRange(box.value.length, box.value.length)
    paste(b)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(String(sendInput.mock.calls[1]![0]).includes('ORIGINAL-A'), 'resend must preserve original pasted content').toBe(true)
    expect(sendInput.mock.calls[1]![0]).toContain('NEW-B')
  })
})

describe('#8593 actual App session lifecycle', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  it('keeps the proven unsent snapshot available if the restored original is then pruned', () => {
    vi.mocked(reviewStore.subscribe).mockClear()
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput, sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const { rerender } = render(<App />)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'valuable rejected draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const id = sendInput.mock.calls[0]![2].clientMessageId
    const delivery = { clientMessageId: id, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 }
    const state = { ...reviewStore.getState(), sessionStates: { s1: { ...ss(), inputDeliveries: { [id]: delivery } }, s2: ss() } }
    act(() => { for (const callback of recoverySubscriptions) callback(state) })
    expect(box.value).toBe('valuable rejected draft')
    stateOverrides = { ...stateOverrides, activeSessionId: 's2', sessions: [session('s2')], sessionStates: { s2: ss() } }
    rerender(<App />)
    expect(Boolean(screen.queryByTestId('composer-recovery')), 'closed-session snapshot must still be offered').toBe(true)
  })
  it('offers a snapshot when a render-stale restore callback refuses the newly active origin', () => {
    vi.mocked(reviewStore.subscribe).mockClear()
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput, sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const { rerender } = render(<App />)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'valuable rejected draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const id = sendInput.mock.calls[0]![2].clientMessageId
    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    const delivery = { clientMessageId: id, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 }
    // The store switches back to s1 then receives the ack before React commits s1.
    stateOverrides = { ...stateOverrides, activeSessionId: 's1', sessionStates: { s1: { ...ss(), inputDeliveries: { [id]: delivery } }, s2: ss() } }
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
    rerender(<App />)
    expect(box.value === 'valuable rejected draft' || Boolean(screen.queryByTestId('composer-recovery')), 'failed restore must retain an offer').toBe(true)
  })
})

it('#8593 actual App counts a retained recovery snapshot as unsaved work', async () => {
  vi.mocked(reviewStore.subscribe).mockClear()
  const { hasUnsavedWork } = await import('./utils/unsaved-work')
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
  stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput, sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
  const { rerender } = render(<App />)
  const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: 'valuable rejected draft' } })
  fireEvent.keyDown(box, { key: 'Enter' })
  const id = sendInput.mock.calls[0]![2].clientMessageId
  stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
  rerender(<App />)
  const delivery = { clientMessageId: id, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 }
  stateOverrides = { ...stateOverrides, sessionStates: { s1: { ...ss(), inputDeliveries: { [id]: delivery } }, s2: ss() } }
  act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
  expect(Boolean(screen.queryByTestId('composer-recovery'))).toBe(true)
  expect(box.value).toBe('')
  expect(hasUnsavedWork(), 'recovery snapshot must inhibit automatic stale-bundle reload').toBe(true)
})

describe('#8593 retained composer lifecycle', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  function setup() {
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput,
      sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const view = render(<App />)
    return { ...view, sendInput, box: screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement }
  }
  function acknowledge(sendInput: ReturnType<typeof vi.fn>, index = 0, sessionId = 's1', status = 'rejected', retrySafe = true) {
    const id = sendInput.mock.calls[index]![2].clientMessageId
    const state = reviewStore.getState()
    stateOverrides = { ...stateOverrides, sessionStates: { ...state.sessionStates,
      [sessionId]: { ...ss(), inputDeliveries: { [id]: { clientMessageId: id, sessionId,
        status, delivery: status === 'rejected' ? 'not_dispatched' : 'unknown', retrySafe, pendingContextItemIds: [], updatedAt: 1 } } } } }
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
  }
  it('offers the edited recovered draft with both paste blocks after origin pruning and restores here once', () => {
    const { box, sendInput, rerender } = setup()
    const a = 'ORIGINAL-A\n'.repeat(30), b = 'NEW-B\n'.repeat(30), c = 'LAST-C\n'.repeat(30)
    const paste = (text: string) => {
      box.setSelectionRange(box.value.length, box.value.length)
      fireEvent.paste(box, { clipboardData: { files: [], items: [], getData: (kind: string) => kind === 'text/plain' ? text : '' } })
    }
    paste(a)
    fireEvent.keyDown(box, { key: 'Enter' })
    acknowledge(sendInput)
    paste(b)
    stateOverrides = { ...stateOverrides, activeSessionId: 's2', sessions: [session('s2')], sessionStates: { s2: ss() } }
    rerender(<App />)
    expect(box.value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Restore draft here' }))
    expect(box.value).toContain('#1')
    expect(box.value).toContain('#2')
    paste(c)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sendInput.mock.calls).toHaveLength(2)
    expect(sendInput.mock.calls[1]![0]).toBe(a + b + c)
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
  })
  it('keeps an explicit paste removal when a recovered draft is later pruned', () => {
    const { box, sendInput, rerender } = setup()
    const pasted = 'REMOVE-ME\n'.repeat(30)
    fireEvent.paste(box, { clipboardData: { files: [], items: [], getData: (kind: string) => kind === 'text/plain' ? pasted : '' } })
    fireEvent.change(box, { target: { value: 'keep this text ' + box.value } })
    fireEvent.keyDown(box, { key: 'Enter' })
    acknowledge(sendInput)
    fireEvent.click(screen.getByRole('button', { name: /Remove Pasted text #1/ }))
    expect(box.value).toBe('keep this text ')
    stateOverrides = { ...stateOverrides, activeSessionId: 's2', sessions: [session('s2')], sessionStates: { s2: ss() } }
    rerender(<App />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore draft here' }))
    expect(box.value).toBe('keep this text ')
    expect(screen.queryByRole('button', { name: /Remove Pasted text/ })).toBeNull()
    expect(sendInput.mock.calls).toHaveLength(1)
  })
  it('counts pending and offered work in the actual probe, then releases on dismissal', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput, rerender } = setup()
    fireEvent.change(box, { target: { value: 'kept draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(hasUnsavedWork()).toBe(true)
    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    acknowledge(sendInput)
    expect(hasUnsavedWork()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(hasUnsavedWork()).toBe(false)
  })
  it('offers after pruning before the acknowledgement, and accepted explicit resend releases retained work', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput, rerender } = setup()
    fireEvent.change(box, { target: { value: 'draft from removed session' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    stateOverrides = { ...stateOverrides, activeSessionId: 's2', sessions: [session('s2')], sessionStates: { s2: ss() } }
    rerender(<App />)
    acknowledge(sendInput)
    expect(box.value).toBe('')
    expect(hasUnsavedWork()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Restore draft here' }))
    expect(box.value).toBe('draft from removed session')
    expect(sendInput.mock.calls).toHaveLength(1)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sendInput.mock.calls).toHaveLength(2)
    acknowledge(sendInput, 1, 's2', 'accepted')
    expect(hasUnsavedWork()).toBe(false)
  })
  it('keeps each of two rejected submissions until it is individually dismissed', () => {
    const { box, sendInput, rerender } = setup()
    fireEvent.change(box, { target: { value: 'first draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    stateOverrides = { ...stateOverrides, activeSessionId: 's2' }
    rerender(<App />)
    fireEvent.change(box, { target: { value: 'second draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.change(box, { target: { value: 'newer draft' } })
    acknowledge(sendInput)
    acknowledge(sendInput, 1, 's2')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(Boolean(screen.queryByTestId('composer-recovery'))).toBe(true)
    fireEvent.change(box, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore unsent draft' }))
    expect(box.value).toBe('second draft')
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
    expect(sendInput.mock.calls).toHaveLength(2)
  })
  // #10088: Edit on a "Not sent" bubble puts its text back, only into an empty composer.
  it('the Edit on a not-sent bubble restores its text into an empty composer and never over a draft', () => {
    const { box, rerender } = setup()
    const marked = { id: 'u1', type: 'user_input', content: 'the unsent text', timestamp: 1, notSent: 'refused' }
    const record = (extra: Record<string, unknown>) => ({ clientMessageId: 'u1', sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1, ...extra })
    const withRecord = (r: unknown) => { stateOverrides = { ...stateOverrides, sessionStates: { s1: { ...ss(), inputDeliveries: r ? { u1: r } : {} }, s2: ss() } } }
    stateOverrides = { ...stateOverrides, getActiveSessionState: () => ({ messages: [marked], streamingMessageId: null, activeModel: null, permissionMode: null, contextUsage: null, sessionCost: null, isIdle: true, activeAgents: [], isPlanPending: false }) }
    withRecord(null)
    rerender(<App />)
    expect(screen.queryByTestId('msg-not-sent-restore-u1')).toBeNull() // no local record: a peer's or a replayed bubble
    withRecord(record({ retrySafe: false, wasQueued: true }))
    rerender(<App />)
    expect(screen.queryByTestId('msg-not-sent-restore-u1')).toBeNull() // not retry-safe
    withRecord(record({ wasQueued: true, admitted: true }))
    rerender(<App />)
    fireEvent.click(screen.getByTestId('msg-not-sent-restore-u1'))
    expect(box.value).toBe('the unsent text')
    fireEvent.change(box, { target: { value: 'my new draft' } })
    fireEvent.click(screen.getByTestId('msg-not-sent-restore-u1'))
    expect(box.value).toBe('my new draft')
  })
  it.each([['uncertain', true], ['accepted', true], ['rejected', false]])('never restores or offers %s acknowledgement with retrySafe=%s', (status, retrySafe) => {
    const { box, sendInput } = setup()
    fireEvent.change(box, { target: { value: 'original draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    acknowledge(sendInput, 0, 's1', status as string, retrySafe as boolean)
    expect(box.value).toBe('')
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
    expect(sendInput.mock.calls).toHaveLength(1)
  })
})

describe('precommit recovery adversarial actual App', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  function setup() {
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput,
      sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const view = render(<App />)
    return { ...view, sendInput, box: screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement }
  }
  function ack(sendInput: ReturnType<typeof vi.fn>, index: number, status = 'rejected') {
    const id = sendInput.mock.calls[index]![2].clientMessageId
    const state = reviewStore.getState()
    stateOverrides = { ...stateOverrides, sessionStates: { ...state.sessionStates,
      s1: { ...ss(), inputDeliveries: { [id]: { clientMessageId: id, sessionId: 's1',
        status, delivery: status === 'rejected' ? 'not_dispatched' : 'dispatch_started', retrySafe: status === 'rejected', pendingContextItemIds: [], updatedAt: 1 } } } } }
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
  }
  it('precommit recovery remove the last restored paste releases automatic reload protection', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput } = setup()
    fireEvent.paste(box, { clipboardData: { files: [], items: [], getData: (t: string) => t === 'text/plain' ? 'PASTE-A\n'.repeat(30) : '' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    ack(sendInput, 0)
    expect(box.value).toContain('Pasted text #1')
    expect(hasUnsavedWork()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Remove Pasted text #1/ }))
    expect(box.value).toBe('')
    expect(screen.queryByRole('button', { name: /Remove Pasted text/ })).toBeNull()
    expect(hasUnsavedWork(), 'intentional removal must release the retained recovery').toBe(false)
  })
  it('precommit recovery reverse acknowledgements preserve both individual drafts', async () => {
    const { box, sendInput } = setup()
    for (const text of ['first', 'second']) { fireEvent.change(box, { target: { value: text } }); fireEvent.keyDown(box, { key: 'Enter' }) }
    fireEvent.change(box, { target: { value: 'newer' } })
    ack(sendInput, 1)
    ack(sendInput, 0)
    fireEvent.change(box, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore unsent draft' }))
    expect(box.value).toBe('second')
    expect(Boolean(screen.queryByTestId('composer-recovery'))).toBe(true)
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Restore unsent draft' }))
    expect(box.value).toBe('first')
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
  })
  it('precommit recovery false send return keeps the actual composer and registers no pending recovery', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput } = setup()
    sendInput.mockReturnValueOnce(false as never)
    fireEvent.change(box, { target: { value: 'keep this' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box.value).toBe('keep this')
    fireEvent.change(box, { target: { value: '' } })
    expect(hasUnsavedWork()).toBe(false)
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
  })
  it('precommit recovery preserves an image attachment staged before React commits its new occupancy', async () => {
    const { box, sendInput } = setup()
    fireEvent.change(box, { target: { value: 'rejected original' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const png = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    await act(async () => {
      fireEvent.paste(box, { clipboardData: { getData: () => '', items: [], files: [png] } })
      await Promise.resolve()
      ack(sendInput, 0)
    })
    expect(Boolean(screen.queryByTestId('image-thumbnails'))).toBe(true)
    expect(box.value).toBe('')
    expect(Boolean(screen.queryByTestId('composer-recovery'))).toBe(true)
  })
  it.each(['accepted', 'uncertain'])('precommit recovery %s control keeps the same precommit image stage', async (status) => {
    const { box, sendInput } = setup()
    fireEvent.change(box, { target: { value: 'original' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const png = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    await act(async () => {
      fireEvent.paste(box, { clipboardData: { getData: () => '', items: [], files: [png] } })
      await Promise.resolve()
      ack(sendInput, 0, status)
    })
    expect(Boolean(screen.queryByTestId('image-thumbnails'))).toBe(true)
    expect(box.value).toBe('')
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
  })
  it('precommit recovery counts current media before React commits when no pending delivery remains', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput } = setup()
    fireEvent.change(box, { target: { value: 'accepted original' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    ack(sendInput, 0, 'accepted')
    expect(hasUnsavedWork()).toBe(false)
    await act(async () => {
      fireEvent.paste(box, {clipboardData:{getData:()=>'',items:[],files:[new File([new Uint8Array([1])], 'newer.png', {type:'image/png'})]}})
      await Promise.resolve()
      expect(hasUnsavedWork(), 'staged media must protect automatic reload immediately').toBe(true)
    })
  })
  it('precommit recovery retains attachment-only snapshots before setters notify and through pruning', async () => {
    const { hasUnsavedWork } = await import('./utils/unsaved-work')
    const { box, sendInput, rerender } = setup()
    fireEvent.paste(box, {clipboardData:{getData:()=>'',items:[],files:[new File([new Uint8Array([1])], 'original.png', {type:'image/png'})]}})
    await screen.findByTestId('image-thumbnails')
    fireEvent.keyDown(box, {key:'Enter'})
    ack(sendInput, 0)
    stateOverrides = {...stateOverrides, activeSessionId:'s2',sessions:[session('s2')],sessionStates:{s2:ss()}}
    rerender(<App />)
    expect(screen.getByRole('button', {name:'Restore draft here'})).toBeTruthy()
    // Clear the tray shown in the new session. The removed origin's offer is
    // still separate unsent work, and must survive until explicitly dismissed.
    fireEvent.click(screen.getByRole('button', {name:'Remove original.png'}))
    expect(hasUnsavedWork()).toBe(true)
    fireEvent.click(screen.getByRole('button', {name:'Restore draft here'}))
    expect(screen.getByRole('button', {name:'Remove original.png'})).toBeTruthy()
    expect(sendInput).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', {name:'Remove original.png'}))
    expect(hasUnsavedWork()).toBe(false)
  })
  // #6763 — documents ride the same tray, wire path and recovery as images.
  it('a dropped document is sent as a document attachment', async () => {
    const { box, sendInput } = setup()
    const doc = new File(['a,b\n1,2'], 'table.csv', { type: '' })
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [doc] } })
    await screen.findByTestId('document-chip')
    fireEvent.change(box, { target: { value: 'summarise' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sendInput).toHaveBeenCalledOnce()
    const wire = sendInput.mock.calls[0]![1] as Array<Record<string, unknown>>
    expect(wire).toEqual([{ type: 'document', mediaType: 'text/csv', data: btoa('a,b\n1,2'), name: 'table.csv' }])
    expect(screen.queryByTestId('document-chip')).toBeNull()
  })
  it('a document survives a rejected send like an image does', async () => {
    const { box, sendInput } = setup()
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [new File(['x'], 'keep.md', { type: 'text/markdown' })] } })
    await screen.findByTestId('document-chip')
    fireEvent.change(box, { target: { value: 'hello' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    ack(sendInput, 0)
    expect(screen.getByRole('button', { name: 'Remove keep.md' })).toBeTruthy()
    expect(box.value).toBe('hello')
  })
  it('an unsupported dropped file is refused with a visible message', async () => {
    setup()
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [new File(['x'], 'run.exe', { type: 'application/x-msdownload' })] } })
    const notice = await screen.findByTestId('attach-notice')
    expect(notice.textContent).toContain('run.exe')
    expect(screen.queryByTestId('document-chip')).toBeNull()
  })
  // #6763 — two attaches that overlap while their files are still being read each
  // start from the same byte total; the room is re-checked when each is appended.
  it('refuses a document at append time when an overlapping attach already used the byte budget', async () => {
    setup()
    const big = (name: string) => {
      const f = new File(['x'], name, { type: 'text/plain' })
      Object.defineProperty(f, 'size', { value: 3 * 1024 * 1024 })
      return f
    }
    const bar = screen.getByTestId('input-bar')
    fireEvent.drop(bar, { dataTransfer: { files: [big('first.txt')] } })
    fireEvent.drop(bar, { dataTransfer: { files: [big('second.txt')] } })
    await waitFor(() => expect(screen.getByTestId('attach-notice').textContent).toContain('second.txt'))
    expect(screen.getByTestId('attach-notice').textContent).toContain('too much attached')
    expect(screen.getAllByTestId('document-chip')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Remove first.txt' })).toBeTruthy()
  })
  // The desktop Ctrl+V image shortcut appends through the same count and byte check.
  it('refuses a desktop-shortcut image paste when the tray is already full, with a notification', async () => {
    setup()
    const doc = (i: number) => new File(['x'], `d${i}.txt`, { type: 'text/plain' })
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [1, 2, 3, 4, 5].map(doc) } })
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(5))
    const info = reviewStore.getState().addInfoNotification as ReturnType<typeof vi.fn>
    info.mockClear()
    const w = window as unknown as Record<string, unknown>
    w.__TAURI_INTERNALS__ = {}
    const ua = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Macintosh')
    readClipboardImageMock.mockResolvedValueOnce({ base64: 'AAAA', mediaType: 'image/png', name: 'clip.png' })
    try {
      fireEvent.keyDown(document.body, { key: 'v', ctrlKey: true })
      await waitFor(() => expect(info.mock.calls.some(c => String(c[0]).includes('too many attachments'))).toBe(true))
      expect(String(info.mock.calls.find(c => String(c[0]).includes('too many'))![0])).toContain('clip.png')
      expect(screen.queryAllByTestId('image-thumbnail')).toHaveLength(0)
    } finally {
      ua.mockRestore()
      delete w.__TAURI_INTERNALS__
    }
  })
  it('precommit recovery safe acknowledgement does preserve a previously committed newer image', async () => {
    const { box, sendInput } = setup()
    fireEvent.change(box, { target: { value: 'original' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const png = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    fireEvent.paste(box, { clipboardData: { getData: () => '', items: [], files: [png] } })
    await screen.findByTestId('image-thumbnails')
    ack(sendInput, 0)
    expect(Boolean(screen.queryByTestId('image-thumbnails'))).toBe(true)
    expect(box.value).toBe('')
    expect(Boolean(screen.queryByTestId('composer-recovery'))).toBe(true)
  })
})

it('precommit recovery retains an attachment-only restored owner and releases it on removal', async () => {
  const { hasUnsavedWork } = await import('./utils/unsaved-work')
  const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
  stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput,
    sessions: [{sessionId:'s1', name:'s1', provider:'claude-sdk', hasTerminal:false, type:'cli'}],
    sessionStates: {s1:{messages:[],activeAgents:[],isIdle:true,inputDeliveries:{}}} }
  render(<App />)
  const box = screen.getByRole('textbox', { name: /message input/i })
  const file = new File([new Uint8Array([1])], 'A.png', {type:'image/png'})
  fireEvent.paste(box, {clipboardData:{getData:()=>'',items:[],files:[file]}})
  await screen.findByTestId('image-thumbnails')
  fireEvent.keyDown(box, {key:'Enter'})
  const id = sendInput.mock.calls[0]![2].clientMessageId
  stateOverrides = {...stateOverrides, sessionStates:{s1:{messages:[],activeAgents:[],isIdle:true,inputDeliveries:{[id]:{clientMessageId:id,sessionId:'s1',status:'rejected',delivery:'not_dispatched',retrySafe:true,pendingContextItemIds:[],updatedAt:1}}}}}
  act(() => {for(const cb of recoverySubscriptions) cb(reviewStore.getState())})
  expect(screen.getByTestId('image-thumbnails')).toBeTruthy()
  expect(hasUnsavedWork()).toBe(true)
  fireEvent.click(screen.getByRole('button', {name:'Remove A.png'}))
  expect(hasUnsavedWork()).toBe(false)
  expect(screen.queryByTestId('composer-recovery')).toBeNull()
  expect(sendInput).toHaveBeenCalledOnce()
})

// ---------------------------------------------------------------------------
// #8222 — the composer and Restore draft say why they are unavailable.
// ---------------------------------------------------------------------------
describe('composer says why it is disabled, per connection phase (#8222)', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  const withPhase = (connectionPhase: string) => {
    stateOverrides = { connectionPhase, activeSessionId: 's1', sessions: [session('s1')], sessionStates: { s1: ss() } }
  }
  const SENTENCES: Array<[string, string, string]> = [
    // Sessions are listed and a retry has a target, so the banner's Reconnect is on screen (#9706).
    ['disconnected', 'Disconnected — reconnect to send. Your draft is kept.', 'Disconnected'],
    ['connecting', 'Connecting — your draft is kept.', 'Connecting...'],
    ['reconnecting', 'Reconnecting — your draft is kept.', 'Reconnecting...'],
    ['server_restarting', 'Server restarting — your draft is kept.', 'Server restarting...'],
    ['server_down', 'Server appears to be down — reconnect to send. Your draft is kept.', 'Server appears to be down'],
  ]
  const describedTexts = (el: HTMLElement) =>
    (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent ?? `<missing ${id}>`)

  it.each(SENTENCES)('%s: one sentence in the status line, and the textarea, Send and Attach files point at it', (phase, sentence, placeholder) => {
    withPhase(phase)
    render(<App />)
    const status = screen.getByTestId('input-bar-send-status')
    expect(status.textContent).toBe(sentence)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    expect(box.disabled).toBe(true)
    expect(box.placeholder).toBe(placeholder)
    const send = screen.getByTestId('send-button') as HTMLButtonElement
    const attach = screen.getByTestId('attach-button') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(attach.disabled).toBe(true)
    expect(describedTexts(box)).toContain(sentence)
    expect(describedTexts(send)).toEqual([sentence])
    expect(describedTexts(attach)).toEqual([sentence])
  })

  it('while disconnected with sessions listed the Reconnect button the sentence names is on screen (#9706)', () => {
    withPhase('disconnected')
    render(<App />)
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Disconnected — reconnect to send. Your draft is kept.')
    expect(screen.getByTestId('reconnect-banner')).toBeTruthy()
    expect(screen.getByTestId('retry-button').textContent).toBe('Reconnect')
  })

  it('disconnected with sessions listed but nowhere to reconnect to: no button, so the sentence promises nothing', () => {
    withPhase('disconnected')
    stateOverrides = { ...stateOverrides, noRetryTarget: true }
    render(<App />)
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Disconnected from the server.')
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    expect(screen.queryByTestId('retry-button')).toBeNull()
  })

  it('server_down shows the banner Retry the sentence refers to', () => {
    withPhase('server_down')
    render(<App />)
    expect(screen.getByTestId('retry-button')).toBeTruthy()
    expect(screen.getByTestId('input-bar-send-status').textContent).toContain('reconnect to send')
  })

  it.each(SENTENCES)('%s: the line is not a live region (ConnectionAnnouncer owns the announcement)', (phase) => {
    withPhase(phase)
    render(<App />)
    const status = screen.getByTestId('input-bar-send-status')
    expect(status.hasAttribute('role')).toBe(false)
    expect(status.hasAttribute('aria-live')).toBe(false)
  })

  it('connected and ready: no sentence, nothing left pointing at one', () => {
    withPhase('connected')
    render(<App />)
    expect(screen.queryByTestId('input-bar-send-status')).toBeNull()
    expect(screen.getByTestId('send-button').hasAttribute('aria-describedby')).toBe(false)
    expect(screen.getByTestId('attach-button').hasAttribute('aria-describedby')).toBe(false)
    const box = screen.getByRole('textbox', { name: /message input/i })
    expect(describedTexts(box)).toHaveLength(1)
    expect((box as HTMLTextAreaElement).placeholder.startsWith('Type a message')).toBe(true)
  })

  it('a draft typed while connected is still there while disabled, and after reconnecting', () => {
    withPhase('connected')
    const { rerender } = render(<App />)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'half a thought' } })
    expect(box.value).toBe('half a thought')
    withPhase('reconnecting')
    rerender(<App />)
    expect(box.disabled).toBe(true)
    expect(box.value).toBe('half a thought')
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Reconnecting — your draft is kept.')
    withPhase('disconnected')
    rerender(<App />)
    expect(box.value).toBe('half a thought')
    withPhase('connected')
    rerender(<App />)
    expect(box.disabled).toBe(false)
    expect(box.value).toBe('half a thought')
    expect(screen.queryByTestId('input-bar-send-status')).toBeNull()
  })
})

describe('Disconnected with a chat on screen offers a Reconnect that keeps the draft (#9706)', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  const listed = (extra: Record<string, unknown> = {}) => ({
    connectionPhase: 'disconnected', activeSessionId: 's1', sessions: [session('s1')], sessionStates: { s1: ss() }, ...extra,
  })
  const banner = () => screen.getByTestId('reconnect-banner')

  // Every way into `disconnected` that leaves the session list in place, with the
  // text the store writes in `connectionError` for it (null: it writes none).
  const PATHS: Array<[string, string | null, string]> = [
    ['the restart wait gave up (onRestartGaveUp)', 'Server restart timed out', 'Server restart timed out'],
    ['a 401 on the health probe (onAuthFailed)', getHealthCheckErrorMessage({ message: 'HTTP 401' }), getHealthCheckErrorMessage({ message: 'HTTP 401' })],
    ['the probe ladder gave up (onProbeGaveUp)', 'Could not reach server', 'Could not reach server'],
    ['the server closed with the credential-invalid code', getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID), getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID) ?? ''],
    ['a refused server identity', 'The server identity changed since this device paired with it.', 'The server identity changed since this device paired with it.'],
    ['a server that must be updated before pairing', 'This server must be updated before pairing this device.', 'This server must be updated before pairing this device.'],
    ['the desktop server_error event', 'Server failed to start', 'Server failed to start'],
    ['an intentional Disconnect, or a stopped server: no error text', null, 'Disconnected from the server.'],
    ['an empty error string', '', 'Disconnected from the server.'],
  ]

  it.each(PATHS)('%s: the banner shows the reason and a Reconnect button', (_path, error, text) => {
    stateOverrides = listed({ connectionError: error, retryConnection: vi.fn() })
    render(<App />)
    expect(banner().textContent).toContain(text)
    expect(within(banner()).getByTestId('retry-button').textContent).toBe('Reconnect')
    // No attempt counter and no countdown: nothing is retrying.
    expect(banner().textContent).not.toMatch(/attempt|retrying|~\d/)
  })

  it('pressing Reconnect calls the store retry exactly once', () => {
    const retryConnection = vi.fn()
    stateOverrides = listed({ connectionError: 'Server restart timed out', retryConnection })
    render(<App />)
    fireEvent.click(screen.getByTestId('retry-button'))
    expect(retryConnection).toHaveBeenCalledTimes(1)
  })

  it('a draft typed while connected is still in the composer after Reconnect brings the connection back', () => {
    const retryConnection = vi.fn()
    stateOverrides = { ...listed({ connectionPhase: 'connected', retryConnection }) }
    const { rerender } = render(<App />)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'half a thought' } })
    stateOverrides = listed({ connectionError: getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID) ?? 'Credential invalid', retryConnection })
    rerender(<App />)
    expect(box.disabled).toBe(true)
    expect(box.value).toBe('half a thought')
    fireEvent.click(screen.getByTestId('retry-button'))
    expect(retryConnection).toHaveBeenCalledTimes(1)
    stateOverrides = listed({ connectionPhase: 'reconnecting', retryConnection })
    rerender(<App />)
    expect(box.value).toBe('half a thought')
    stateOverrides = listed({ connectionPhase: 'connected', retryConnection })
    rerender(<App />)
    expect(box.disabled).toBe(false)
    expect(box.value).toBe('half a thought')
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
  })

  it('a retry that fails again keeps the reason on screen and the button available', () => {
    const retryConnection = vi.fn()
    const reason = getHealthCheckErrorMessage({ message: 'HTTP 401' })
    stateOverrides = listed({ connectionError: reason, retryConnection })
    const { rerender } = render(<App />)
    fireEvent.click(screen.getByTestId('retry-button'))
    stateOverrides = listed({ connectionError: reason, retryConnection })
    rerender(<App />)
    expect(banner().textContent).toContain(reason)
    fireEvent.click(screen.getByTestId('retry-button'))
    expect(retryConnection).toHaveBeenCalledTimes(2)
  })

  it('no sessions and an error: the startup-error screen, no banner', () => {
    stateOverrides = { connectionPhase: 'disconnected', connectionError: 'boom', sessions: [], retryConnection: vi.fn() }
    render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    expect(screen.queryByTestId('startup-error-screen')).not.toBeNull()
  })

  it('no sessions and no error: the Disconnected screen, no banner', () => {
    stateOverrides = { connectionPhase: 'disconnected', sessions: [], retryConnection: vi.fn() }
    render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    expect(screen.queryByTestId('disconnected-screen')).not.toBeNull()
  })

  it('the full-screen states are not drawn with sessions listed: the banner is the one Reconnect', () => {
    stateOverrides = listed({ connectionError: 'boom', retryConnection: vi.fn() })
    render(<App />)
    expect(screen.queryByTestId('startup-error-screen')).toBeNull()
    expect(screen.queryByTestId('disconnected-screen')).toBeNull()
    expect(screen.getAllByTestId('retry-button')).toHaveLength(1)
  })

  it('nowhere to reconnect to: no banner even with an error and sessions listed', () => {
    stateOverrides = listed({ connectionError: 'Server restart timed out', retryConnection: vi.fn(), noRetryTarget: true })
    render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    expect(screen.queryByTestId('retry-button')).toBeNull()
  })

  it('the banner is a live region only when it carries a reason of its own (the announcer already says Disconnected)', () => {
    stateOverrides = listed({ connectionError: null, retryConnection: vi.fn() })
    const { rerender } = render(<App />)
    expect(banner().hasAttribute('role')).toBe(false)
    expect(banner().hasAttribute('aria-live')).toBe(false)
    stateOverrides = listed({ connectionError: 'Server restart timed out', retryConnection: vi.fn() })
    rerender(<App />)
    expect(banner().getAttribute('role')).toBe('status')
  })

  it('the other phases render as before: reconnecting, server_restarting and server_down', () => {
    stateOverrides = listed({ connectionPhase: 'reconnecting', connectionRetryCount: 2 })
    const view = render(<App />)
    expect(banner().textContent).toContain('attempt 2/5')
    expect(banner().getAttribute('role')).toBe('status')
    stateOverrides = listed({ connectionPhase: 'server_restarting' })
    view.rerender(<App />)
    expect(banner().textContent).toContain('Server restarting')
    stateOverrides = listed({ connectionPhase: 'server_down' })
    view.rerender(<App />)
    expect(banner().textContent).toContain('Server appears to be down')
    expect(banner().textContent).not.toContain('attempt')
    // server_down does not depend on a retry target: it always offered the button.
    stateOverrides = listed({ connectionPhase: 'server_down', noRetryTarget: true })
    view.rerender(<App />)
    expect(screen.getByTestId('retry-button')).toBeTruthy()
  })

  it('App reads the retry target through a store subscription, not a one-off getState read', async () => {
    // The mocked hook re-renders on every notification, so what proves the wiring is the
    // selector App hands to the hook: the real one re-renders App only when its value flips.
    const { selectHasRetryTarget } = await import('./store/connection')
    stateOverrides = listed({ retryConnection: vi.fn() })
    selectorsUsed.clear()
    render(<App />)
    expect(selectorsUsed.has(selectHasRetryTarget)).toBe(true)
  })

  it('the banner follows the store: the retry target going away after the first render removes it, with no other re-render', () => {
    stateOverrides = listed({ retryConnection: vi.fn() })
    render(<App />)
    expect(screen.getByTestId('retry-button')).toBeTruthy()
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Disconnected — reconnect to send. Your draft is kept.')
    // The registry / active server changes; only the store notifies subscribers.
    stateOverrides = listed({ retryConnection: vi.fn(), noRetryTarget: true })
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Disconnected from the server.')
  })

  it('and the reverse: a retry target appearing after the first render shows the banner and the promise', () => {
    stateOverrides = listed({ retryConnection: vi.fn(), noRetryTarget: true })
    render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    stateOverrides = listed({ retryConnection: vi.fn() })
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
    expect(screen.getByTestId('retry-button')).toBeTruthy()
    expect(screen.getByTestId('input-bar-send-status').textContent).toBe('Disconnected — reconnect to send. Your draft is kept.')
  })

  it('connecting and connected show no banner', () => {
    stateOverrides = listed({ connectionPhase: 'connecting' })
    const view = render(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
    stateOverrides = listed({ connectionPhase: 'connected' })
    view.rerender(<App />)
    expect(screen.queryByTestId('reconnect-banner')).toBeNull()
  })
})

describe('Restore draft says why it is disabled (#8222)', () => {
  const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = () => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {} })
  const SWITCH = 'Switch to the original session to restore this draft.'
  const CLEAR = 'Clear the composer first.'
  const OPEN = 'Open a session first.'

  /** Send 'kept draft' in s1, move to s2, then have the send rejected: an offer for s1 exists. */
  function setupOffer(sessions = [session('s1'), session('s2')]) {
    vi.mocked(reviewStore.subscribe).mockClear()
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: any) => 'sent')
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sendInput, sessions: [session('s1'), session('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const view = render(<App />)
    const box = screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'kept draft' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    stateOverrides = { ...stateOverrides, activeSessionId: 's2', sessions }
    view.rerender(<App />)
    const id = sendInput.mock.calls[0]![2].clientMessageId
    stateOverrides = { ...stateOverrides, sessionStates: { s1: { ...ss(), inputDeliveries: { [id]: { clientMessageId: id, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 } } }, s2: ss() } }
    act(() => { for (const callback of recoverySubscriptions) callback(reviewStore.getState()) })
    view.rerender(<App />)
    return { box, rerender: view.rerender }
  }
  const restoreButton = () => screen.getByRole('button', { name: /Restore (unsent )?draft/ }) as HTMLButtonElement
  const reasonEl = () => screen.queryByTestId('composer-recovery-reason')

  function expectReason(text: string) {
    const button = restoreButton()
    expect(button.disabled).toBe(true)
    expect(reasonEl()!.textContent).toBe(text)
    expect(button.getAttribute('aria-describedby')).toBe(reasonEl()!.id)
  }

  it('original open in another session: says to switch', () => {
    setupOffer()
    expectReason(SWITCH)
  })

  it('no active session: says to open one', () => {
    const { rerender } = setupOffer()
    stateOverrides = { ...stateOverrides, activeSessionId: null }
    rerender(<App />)
    expectReason(OPEN)
  })

  it('composer already holds text (the original is the active session): says to clear it', () => {
    const { box, rerender } = setupOffer()
    stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
    rerender(<App />)
    expect(restoreButton().disabled).toBe(false)
    fireEvent.change(box, { target: { value: 'something new' } })
    expectReason(CLEAR)
  })

  it('original closed, composer holds text: says to clear it, not to switch', () => {
    const { box } = setupOffer([session('s2')])
    expect(restoreButton().textContent).toBe('Restore draft here')
    expect(restoreButton().disabled).toBe(false)
    fireEvent.change(box, { target: { value: 'typed here' } })
    expectReason(CLEAR)
  })

  it('two causes at once: switching wins over clearing, because the text in the composer belongs to the other session', () => {
    const { box } = setupOffer()
    fireEvent.change(box, { target: { value: 'typed in s2' } })
    expectReason(SWITCH)
  })

  it('no session and a full composer: opening a session wins', () => {
    const { box, rerender } = setupOffer([session('s2')])
    fireEvent.change(box, { target: { value: 'typed here' } })
    stateOverrides = { ...stateOverrides, activeSessionId: null }
    rerender(<App />)
    expectReason(OPEN)
  })

  it('enabled: no reason element and no aria-describedby', () => {
    const { rerender } = setupOffer()
    stateOverrides = { ...stateOverrides, activeSessionId: 's1' }
    rerender(<App />)
    expect(restoreButton().disabled).toBe(false)
    expect(reasonEl()).toBeNull()
    expect(restoreButton().hasAttribute('aria-describedby')).toBe(false)
  })

  it('only the message is the alert, so the reason appearing or changing does not re-announce the row', () => {
    const { box } = setupOffer()
    const row = screen.getByTestId('composer-recovery')
    expect(row.hasAttribute('role')).toBe(false)
    const alerts = within(row).getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.textContent).toBe('Message was not sent; the draft was kept for its original session.')
    expect(alerts[0]!.contains(reasonEl())).toBe(false)
    fireEvent.change(box, { target: { value: 'typing more' } })
    expect(alerts[0]!.contains(reasonEl())).toBe(false)
    expect(within(row).getAllByRole('alert')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// #7801 — the sidebar cost badge shows the LIVE usage, falling back to the
// session_list snapshot. Behavioural, through App: a spelling guard over
// App.tsx survives a dropped fallback or a private selector.
// ---------------------------------------------------------------------------
describe('sidebar cost badge: live usage over snapshot (#7801)', () => {
  const usage = (costUsd: number) => ({
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd, turnsBilled: 1,
  })
  const session = (cumulativeUsage?: ReturnType<typeof usage> | null) => ({
    sessionId: 's1', name: 'Test', cwd: '/tmp/repo-a', type: 'cli', hasTerminal: true,
    model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null,
    cumulativeUsage,
  })
  const withLive = (u: ReturnType<typeof usage> | null | undefined) => ({
    s1: { messages: [], activeAgents: [], isIdle: true, cumulativeUsage: u },
  })
  const badge = () => screen.queryByLabelText(/^Session cost /)

  it('live usage wins over the snapshot', () => {
    stateOverrides = {
      connectionPhase: 'connected', sessions: [session(usage(1))], activeSessionId: 's1',
      sessionStates: withLive(usage(7)),
    }
    render(<App />)
    expect(badge()?.getAttribute('aria-label')).toBe('Session cost $7.00')
  })

  it('falls back to the snapshot when no live usage has arrived', () => {
    stateOverrides = {
      connectionPhase: 'connected', sessions: [session(usage(1))], activeSessionId: 's1',
      sessionStates: withLive(undefined),
    }
    render(<App />)
    expect(badge()?.getAttribute('aria-label')).toBe('Session cost $1.00')
  })

  it('shows no badge when neither source has usage', () => {
    stateOverrides = {
      connectionPhase: 'connected', sessions: [session()], activeSessionId: 's1',
      sessionStates: withLive(null),
    }
    render(<App />)
    expect(badge()).toBeNull()
  })
})

describe('#10421 background tab status', () => {
  async function withTabs(run: (tabs: {
    frame: (msg: Record<string, unknown>) => void
    switchTo: (id: string, acknowledge?: boolean) => void
    sendInput: () => void
    rosterIds: () => string[]
    working: (id?: string) => boolean
    text: () => string[]
    notices: () => string[]
    queries: () => string[]
  }) => void, supported = true) {
    const { useConnectionStore: store } = await vi.importActual<typeof import('./store/connection')>('./store/connection')
    const { _testMessageHandler, resetReplayFlags, clearDeltaBuffers } = await import('./store/message-handler')
    const initial = store.getState()
    const sent: { type: string; requestId: string }[] = []
    const socket = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(JSON.parse(data)) } as unknown as WebSocket
    vi.useFakeTimers()
    store.setState({
      socket, connectionPhase: 'connected', sessions: [], activeSessionId: null, sessionStates: {},
      serverCapabilities: { sessionRosterRequestIdV1: supported }, sessionNotifications: [],
      fetchCustomAgents: vi.fn(), fetchSlashCommands: vi.fn(),
    })
    _testMessageHandler.setContext({ url: 'wss://example.invalid', token: '', isReconnect: false, silent: false, socket })
    const frame = (msg: Record<string, unknown>) =>
      _testMessageHandler.handle(msg.type === 'session_list' ? msg : { sessionId: 'A', ...msg })
    const switchTo = (id: string, acknowledge = true) => {
      expect(store.getState().switchSession(id)).toBe(true)
      expect(sent[sent.length - 1]).toMatchObject({ type: 'switch_session', sessionId: id })
      if (acknowledge) frame({ type: 'session_switched', sessionId: id })
    }
    const view = render(<App />)
    try {
      frame(roster())
      frame({ type: 'session_switched' }) // connect restores A without a switch request
      run({
        frame, switchTo,
        sendInput: () => {
          expect(store.getState().sendInput('Next task')).toBe('sent')
          expect(sent[sent.length - 1]).toMatchObject({ type: 'input', sessionId: 'A' })
          expect(store.getState().sessionStates.A!.streamingMessageId).toBe('m')
        },
        rosterIds: () => store.getState().sessions.map(row => row.sessionId),
        working: (id = 'A') => {
          const { sessions, sessionStates, activeSessionId } = store.getState()
          stateOverrides = { connectionPhase: 'connected', sessions, sessionStates, activeSessionId }
          view.rerender(<App />)
          const dot = within(screen.getByTestId(`session-tab-${id}`)).getByTestId('status-dot')
          const busy = dot.classList.contains('status-working')
          expect(dot).toHaveAttribute('aria-label', expect.stringContaining(busy ? 'Session working' : 'Session idle'))
          return busy
        },
        text: () => store.getState().sessionStates.A!.messages.map(m => m.content),
        notices: () => store.getState().sessionNotifications.filter(n => n.eventType === 'completed').map(n => n.message),
        queries: () => sent.filter(m => m.type === 'list_sessions').map(m => m.requestId),
      })
      expect(sent.some(m => m.type === 'subscribe_sessions')).toBe(false)
      expect(sent.some(m => m.type === 'request_full_history')).toBe(false)
    } finally {
      view.unmount()
      clearDeltaBuffers()
      resetReplayFlags()
      _testMessageHandler.clearContext()
      store.setState(initial, true)
      vi.useRealTimers()
    }
  }

  function roster(requestId?: string, busy = false) {
    return { type: 'session_list', requestId, sessions: ['A', 'B'].map(sessionId => ({
      sessionId, name: sessionId, provider: 'claude-sdk', cwd: '/project', createdAt: 1, lastActivityAt: Date.now(),
      isBusy: sessionId === 'A' && busy,
    })) }
  }

  function stream(frame: (msg: Record<string, unknown>) => void) {
    frame({ type: 'session_activity', isBusy: true, lastCost: null })
    frame({ type: 'stream_start', messageId: 'm' })
    frame({ type: 'stream_delta', messageId: 'm', delta: 'part' })
    act(() => { vi.advanceTimersByTime(500) })
  }

  it.each([false, true])('shows idle without losing text (explicit switch to A: %s)', async explicit => {
    await withTabs(({ frame, switchTo, working, text, notices, queries }) => {
      if (explicit) { switchTo('B'); switchTo('A') }
      stream(frame)
      switchTo('B')
      expect(working()).toBe(true)
      if (explicit) {
        frame({ type: 'stream_delta', messageId: 'm', delta: ' two' })
        frame({ type: 'stream_end', messageId: 'm' })
      }
      frame({ type: 'session_activity', isBusy: false, lastCost: null })
      if (explicit) {
        frame({ type: 'result' })
        frame({ type: 'agent_idle' })
      }
      frame(roster())
      if (!explicit) {
        expect(working()).toBe(true) // unsolicited idle does not identify a stream
        frame({ type: 'session_activity', isBusy: false, lastCost: null })
        frame(roster(queries()[0]))
      }
      expect(working()).toBe(false)
      expect(queries()).toHaveLength(explicit ? 0 : 1)
      expect(text()).toEqual([explicit ? 'part two' : 'part'])
      expect(notices()).toEqual(explicit ? ['Task completed'] : [])
      switchTo('A')
      frame({ type: 'history_replay_start', fullHistory: true, latestSeq: 2 })
      frame({ type: 'message', messageType: 'response', messageId: 'm', content: 'part two', historySeq: 1, timestamp: 1 })
      frame({ type: 'result', historySeq: 2, replayed: true })
      frame({ type: 'agent_idle' })
      frame({ type: 'history_replay_end', latestSeq: 2 })
      expect(text()).toEqual(['part two'])
      expect(working()).toBe(false)
      expect(notices()).toHaveLength(explicit ? 1 : 0)
    })
  })

  it('ignores a delayed idle reply across new work, even with a reused message ID', async () => {
    await withTabs(({ frame, switchTo, working, queries }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      const [old] = queries()
      expect(old).toEqual(expect.any(String))
      stream(frame)
      frame({ type: 'session_activity', isBusy: false }) // stale unsolicited idle
      frame(roster(old))
      expect(working()).toBe(true)
      expect(queries()).toHaveLength(2)
      frame(roster(queries()[1], true))
      frame(roster(queries()[1])) // duplicate after a busy answer
      expect(working()).toBe(true)
    })
  })

  it('retires confirmed idle when another live delta arrives on the same stream', async () => {
    await withTabs(({ frame, switchTo, working, queries, text }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      frame(roster(queries()[0]))
      expect(working()).toBe(false)
      frame({ type: 'stream_delta', messageId: 'm', delta: ' more' })
      frame(roster(queries()[0]))
      act(() => { vi.advanceTimersByTime(500) })
      expect(text()).toEqual(['part more'])
      expect(working()).toBe(true)
    })
  })

  it('a confirmed idle answer outranks an older busy roster row, until newer work', async () => {
    await withTabs(({ frame, switchTo, working, queries }) => {
      stream(frame)
      frame(roster(undefined, true))
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false }) // updates the tab, not the roster row
      expect(working()).toBe(true)
      frame(roster(queries()[0]))
      expect(working()).toBe(false)
      frame(roster(undefined, true))
      expect(working()).toBe(true)
    })
  })

  it('does not reuse a delayed answer after reopening the tab', async () => {
    await withTabs(({ frame, switchTo, working, queries }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      expect(queries()).toHaveLength(1)
      switchTo('A')
      switchTo('B')
      frame(roster(queries()[0]))
      expect(working()).toBe(true)
    })
  })

  it.each([false, true])('rechecks once on an idle roster after a busy answer (still busy: %s)', async stillBusy => {
    await withTabs(({ frame, switchTo, working, queries, text, notices, rosterIds }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      const [first] = queries()
      expect(first).toEqual(expect.any(String))
      frame(roster(first, true))
      frame(roster('other-request')) // a direct reply is not an idle broadcast
      expect(queries()).toHaveLength(1)
      expect(working()).toBe(true)
      for (let i = 0; i < 5; i++) frame(roster())
      expect(queries()).toHaveLength(2)
      const second = queries()[1]
      expect(second).not.toBe(first)
      for (const requestId of [first, 'tab-idle-unmatched']) {
        frame({ type: 'session_list', requestId, sessions: [roster().sessions[0]] })
        expect(rosterIds()).toEqual(['A', 'B'])
        expect(working()).toBe(true)
      }
      frame(roster(second, stillBusy))
      for (let i = 0; i < 5; i++) frame(roster())
      expect(queries()).toHaveLength(2)
      expect(working()).toBe(stillBusy)
      expect(text()).toEqual(['part'])
      expect(notices()).toEqual([])
    })
  })

  it('can confirm a busy-to-idle roster transition without a result or idle broadcast', async () => {
    await withTabs(({ frame, switchTo, working, queries, text, notices }) => {
      stream(frame)
      switchTo('B')
      frame(roster(undefined, true))
      frame(roster())
      expect(queries()).toHaveLength(1)
      expect(working()).toBe(true)
      frame(roster(queries()[0]))
      expect(working()).toBe(false)
      expect(text()).toEqual(['part'])
      expect(notices()).toEqual([])
    })
  })

  it.each([false, true])('shares one query across idle rows and checks each stream (new delta: %s)', async newDelta => {
    await withTabs(({ frame, switchTo, working, queries }) => {
      const list = roster()
      list.sessions.push({ ...list.sessions[0]!, sessionId: 'C', name: 'C' })
      frame(list)
      stream(frame)
      switchTo('B')
      stream(msg => frame({ ...msg, sessionId: 'C' }))
      frame(list)
      expect(queries()).toHaveLength(1)
      expect(working()).toBe(true)
      expect(working('C')).toBe(true)
      if (newDelta) frame({ type: 'stream_delta', sessionId: 'C', messageId: 'm', delta: ' more' })
      frame({ ...list, requestId: queries()[0] })
      expect(working()).toBe(false)
      expect(working('C')).toBe(newDelta)
    })
  })

  it.each([false, true])('retires idle on optimistic switch before a send and delayed echoes (confirmed: %s)', async confirmed => {
    await withTabs(({ frame, switchTo, sendInput, working, queries, rosterIds, text, notices }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      const [old] = queries()
      expect(old).toEqual(expect.any(String))
      if (confirmed) frame(roster(old))
      expect(working()).toBe(!confirmed)
      switchTo('A', false)
      sendInput()
      switchTo('B', false)
      frame({ type: 'session_list', requestId: old, sessions: [roster().sessions[0]] })
      expect(rosterIds()).toEqual(['A', 'B'])
      expect(working()).toBe(true)
      expect(text()).toEqual(['part', 'Next task'])
      expect(notices()).toEqual([])
    })
  })

  it('keeps the stream indicator when the server cannot correlate roster replies', async () => {
    await withTabs(({ frame, switchTo, working, queries }) => {
      stream(frame)
      switchTo('B')
      frame({ type: 'session_activity', isBusy: false })
      frame(roster())
      expect(queries()).toEqual([])
      expect(working()).toBe(true)
    }, false)
  })
})

// #8706 — a `session_status` push lands only in sessionStates[id]; the list row
// is unchanged until the next session_list. The rings and the header strip must
// follow the pushed status at the App level (the store here is the static mock,
// so the push is modelled by re-rendering with the per-session state patched and
// the row untouched; the real message handler is covered in message-handler.test.ts).
// This re-renders with a patched mock store, so it proves the three places read the
// per-session status and recompute, not that the real store notifies.
describe('#8706 declared status follows a session_status push', () => {
  const row = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
  const ss = (declaredStatus?: unknown) => ({ messages: [], activeAgents: [], isIdle: true, inputDeliveries: {}, ...(declaredStatus ? { declaredStatus } : {}) })
  const declared = (summary: string, ageMin: number) => ({ state: 'blocked', summary, updatedAt: Date.now() - ageMin * 60_000 - 30_000, source: 'api' })

  it('shows the ring on the tab and the sidebar row and the header strip with no new list', () => {
    stateOverrides = { connectionPhase: 'connected', activeSessionId: 's1', sessions: [row('s1'), row('s2')], sessionStates: { s1: ss(), s2: ss() } }
    const { rerender } = render(<App />)
    expect(screen.queryByTestId('declared-status-strip')).toBeNull()
    expect(document.querySelector('[data-declared-ring]')).toBeNull()

    // The push: only the per-session state changes. `sessions` keeps the same row objects.
    stateOverrides = { ...stateOverrides, sessionStates: { s1: ss(declared('waiting on review', 3)), s2: ss(declared('never opened', 7)) } }
    rerender(<App />)

    const strip = screen.getByTestId('declared-status-strip')
    expect(strip.getAttribute('data-declared-ring')).toBe('blocked')
    expect(screen.getByTestId('declared-status-summary').textContent).toBe('waiting on review')
    expect(screen.getByTestId('declared-status-ages').textContent!.startsWith('declared 3 min ago')).toBe(true)
    const tabDot = within(screen.getByTestId('session-tab-s1')).getByTestId('status-dot')
    expect(tabDot.getAttribute('data-declared-ring')).toBe('blocked')
    expect(tabDot.getAttribute('title')!.includes('"waiting on review"')).toBe(true)
    const rowDot = screen.getByTestId('session-item-s2').querySelector('.sidebar-session-dot')!
    expect(rowDot.getAttribute('data-declared-ring')).toBe('blocked')
    expect(rowDot.getAttribute('title')!.includes('declared 7 min ago')).toBe(true)
  })
})

// #8312 (epic #8306): "Send to agent" on a terminal selection reaches the composer of
// the right session as a labelled chip, and nothing is sent until the operator sends.
describe('Send terminal selection to the agent (#8312)', () => {
  const mk = (id: string, name: string, provider: string, extra: Record<string, unknown> = {}) => ({
    sessionId: id, name, cwd: '/tmp', type: 'cli' as const, provider, hasTerminal: provider === 'claude-tui' || provider === 'user-shell',
    model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null, ...extra,
  })
  const SELECTION = 'ls: cannot access /nonexistent: No such file or directory'
  const HEADER = '[Terminal output from "Shell", captured 2026-12-11 14:03:22]'

  afterEach(() => { vi.useRealTimers() })

  function setup(sessions: ReturnType<typeof mk>[], active: string) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 11, 14, 3, 22))
    const sendInput = vi.fn((_text: string, _files?: unknown, _options?: unknown) => 'sent')
    const sendTerminalInput = vi.fn()
    const switchSession = vi.fn((id: string) => {
      stateOverrides = { ...stateOverrides, activeSessionId: id }
      return true
    })
    stateOverrides = { connectionPhase: 'connected', sessions, activeSessionId: active, sendInput, sendTerminalInput, switchSession }
    const view = render(<App />)
    const box = () => screen.getByRole('textbox', { name: /message input/i }) as HTMLTextAreaElement
    const send = (args: { source: string; target: string; selection?: string; name?: string }) => {
      let result: unknown
      act(() => {
        result = terminalViewProps!.onSendSelection!({
          sourceSessionId: args.source, targetSessionId: args.target,
          selection: args.selection ?? SELECTION, terminalName: args.name ?? 'Shell',
        })
      })
      view.rerender(<App />)
      return result as { ok: boolean; reason?: string }
    }
    return { sendInput, sendTerminalInput, switchSession, view, box, send }
  }

  it('from a user shell with one chat session: switches there, adds a labelled chip, focuses the composer, sends nothing', () => {
    const { sendInput, sendTerminalInput, switchSession, box, send } = setup(
      [mk('sh', 'Shell', 'user-shell'), mk('c1', 'Chat One', 'claude-sdk')], 'sh',
    )
    const result = send({ source: 'sh', target: 'c1' })
    expect(result.ok).toBe(true)
    expect(switchSession).toHaveBeenCalledWith('c1')
    const chip = screen.getByTestId('pasted-text-chip-1')
    expect(chip.textContent).toContain('Terminal excerpt #1 · Shell · 2026-12-11 14:03:22')
    expect(box().value).toBe('[Pasted text #1 +2 lines]')
    expect(document.activeElement).toBe(box())
    // the action itself sent nothing, and wrote nothing to any PTY
    expect(sendInput).not.toHaveBeenCalled()
    expect(sendTerminalInput).not.toHaveBeenCalled()
    // the operator sends: the chip expands to its label plus the text, nothing else
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(sendInput).toHaveBeenCalledTimes(1)
    expect(sendInput.mock.calls[0]![0]).toBe(`${HEADER}\n${SELECTION}`)
    expect(sendTerminalInput).not.toHaveBeenCalled()
  })

  it('inspecting a terminal excerpt preserves its chip label in the dialog', () => {
    const ctx = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    expect(ctx.send({ source: 'tui', target: 'tui' }).ok).toBe(true)
    fireEvent.click(screen.getByTestId('pasted-text-chip-view-1'))
    expect(screen.getByRole('dialog')).toHaveAccessibleName(/^Terminal excerpt #1 · Shell · 2026-12-11 14:03:22 · /)
    expect(screen.getByTestId('pasted-text-modal-body').textContent).toBe(`${HEADER}\n${SELECTION}`)
  })

  it('inspecting an MCP resource preserves its chip label and resource name in the dialog', () => {
    const settlers: Array<(o: unknown) => void> = []
    const ctx = setup([mk('c1', 'Chat One', 'claude-sdk')], 'c1')
    stateOverrides = {
      ...stateOverrides,
      filePickerFiles: [],
      mcpResources: [{ uri: 'file:///notes.md', name: 'notes', server: 'stub' }],
      requestMcpResourceRead: vi.fn((_args: unknown, onSettled: (o: unknown) => void) => { settlers.push(onSettled); return { requestId: 'r1', sessionId: 'c1' } }),
    }
    ctx.view.rerender(<App />)
    fireEvent.change(ctx.box(), { target: { value: '@notes' } })
    fireEvent.keyDown(ctx.box(), { key: 'Enter' })
    expect(settlers).toHaveLength(1)
    act(() => settlers[0]!({ ok: true, text: 'Resource content', omittedBinaryParts: 0 }))
    ctx.view.rerender(<App />)
    expect(screen.getByTestId('pasted-text-chip-view-1')).toHaveTextContent('MCP resource #1 · stub · notes · 2 lines')
    fireEvent.click(screen.getByTestId('pasted-text-chip-view-1'))
    expect(screen.getByRole('dialog')).toHaveAccessibleName(/^MCP resource #1 · stub · notes · 2 lines · \d+ chars$/)
    expect(screen.getByTestId('pasted-text-modal-body')).toHaveTextContent('Resource content')
  })

  it('from a session that has its own composer: stays there, keeps what was typed, no session switch', () => {
    const { sendInput, switchSession, box, send } = setup([mk('tui', 'Shell', 'claude-tui'), mk('c1', 'Chat One', 'claude-sdk')], 'tui')
    fireEvent.change(box(), { target: { value: 'why does this fail' } })
    expect(send({ source: 'tui', target: 'tui' }).ok).toBe(true)
    expect(switchSession).not.toHaveBeenCalled()
    expect(box().value).toBe('why does this fail [Pasted text #1 +2 lines]')
    expect(document.activeElement).toBe(box())
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(sendInput.mock.calls[0]![0]).toBe(`why does this fail ${HEADER}\n${SELECTION}`)
  })

  it('lands in the session the operator picked and leaves every other composer alone', () => {
    const { switchSession, view, box, send } = setup(
      [mk('sh', 'Shell', 'user-shell'), mk('c1', 'Chat One', 'claude-sdk'), mk('c2', 'Chat Two', 'claude-sdk')], 'sh',
    )
    expect(send({ source: 'sh', target: 'c2' }).ok).toBe(true)
    expect(switchSession).toHaveBeenCalledTimes(1)
    expect(switchSession).toHaveBeenCalledWith('c2')
    expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
    // c1 has nothing
    stateOverrides = { ...stateOverrides, activeSessionId: 'c1' }
    view.rerender(<App />)
    expect(screen.queryByTestId('pasted-text-chips')).toBeNull()
    expect(box().value).toBe('')
    // and c2 still has its chip
    stateOverrides = { ...stateOverrides, activeSessionId: 'c2' }
    view.rerender(<App />)
    expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
  })

  it('removing the chip removes the text, and a send carries none of it', () => {
    const { sendInput, box, send } = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    send({ source: 'tui', target: 'tui' })
    fireEvent.click(screen.getByTestId('pasted-text-chip-remove-1'))
    expect(screen.queryByTestId('pasted-text-chips')).toBeNull()
    expect(box().value).toBe('')
    fireEvent.change(box(), { target: { value: 'plain' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(sendInput.mock.calls[0]![0]).toBe('plain')
  })

  it('an oversize selection adds nothing, switches nowhere and says why', () => {
    const { sendInput, switchSession, box, send } = setup([mk('sh', 'Shell', 'user-shell'), mk('c1', 'Chat One', 'claude-sdk')], 'sh')
    const result = send({ source: 'sh', target: 'c1', selection: 'x'.repeat(50_001) })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('too large')
    expect(switchSession).not.toHaveBeenCalled()
    expect(sendInput).not.toHaveBeenCalled()
    expect(screen.queryByTestId('pasted-text-chips')).toBeNull()
    expect(box().value).toBe('')
  })

  it('refuses when the excerpts together would exceed what one message can carry', () => {
    const { send, box } = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    const big = 'a'.repeat(49_000)
    expect(send({ source: 'tui', target: 'tui', selection: big }).ok).toBe(true)
    expect(send({ source: 'tui', target: 'tui', selection: big }).ok).toBe(true)
    const third = send({ source: 'tui', target: 'tui', selection: big })
    expect(third.ok).toBe(false)
    expect(box().value.match(/Pasted text #/g)).toHaveLength(2)
  })

  // The message is: the draft as sent, plus a separating space when the draft does not
  // end in whitespace, plus header, newline and selection. 100,000 is the server cap.
  describe('length check at the exact boundary', () => {
    const H = HEADER.length + 1
    const SEL = 50_000
    const attempt = (draft: string) => {
      const ctx = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
      fireEvent.change(ctx.box(), { target: { value: draft } })
      return ctx.send({ source: 'tui', target: 'tui', selection: 'x'.repeat(SEL) })
    }

    it('with a separator: total 100,000 fits, 100,001 is refused', () => {
      const D = 100_000 - 1 - H - SEL
      expect(attempt('a'.repeat(D)).ok).toBe(true)
      cleanup()
      expect(attempt('a'.repeat(D + 1)).ok).toBe(false)
    })

    it('without a separator (draft ends in whitespace): total 100,000 fits, 100,001 is refused', () => {
      const D = 100_000 - H - SEL
      expect(attempt(`${'a'.repeat(D - 1)} `).ok).toBe(true)
      cleanup()
      expect(attempt(`${'a'.repeat(D)} `).ok).toBe(false)
    })
  })

  // #6975: an attached block fits when it is added, then the person types past the
  // cap. Send checks the message that would really go out (blocks expanded).
  describe('Send checks the expanded message against the input cap (#6975)', () => {
    // Exercise the real shared send action while keeping the surrounding UI
    // smoke harness mocked. Socket assertions pin the actual send boundary.
    const socketSend = vi.fn()
    let realSendInput: import('./store/connection').ConnectionState['sendInput']
    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('./store/connection')>('./store/connection')
      socketSend.mockClear()
      actual.useConnectionStore.setState({
        socket: { readyState: WebSocket.OPEN, send: socketSend } as unknown as WebSocket,
        activeSessionId: 'c1',
        sessions: [mk('c1', 'Chat One', 'claude-sdk')],
        sessionStates: { c1: actual.createEmptySessionState() },
        addServerError: addServerErrorMock,
      })
      realSendInput = actual.useConnectionStore.getState().sendInput
    })
    const H = HEADER.length + 1
    const SEL = 50_000
    const SEND_CAP = 100_000
    const cases = (extra: number) => {
      const ctx = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
      expect(ctx.send({ source: 'tui', target: 'tui', selection: 'x'.repeat(SEL) }).ok).toBe(true)
      ctx.sendInput.mockImplementation(realSendInput as typeof ctx.sendInput)
      const marker = ctx.box().value
      const typed = 'a'.repeat(SEND_CAP - 1 - H - SEL + extra)
      fireEvent.change(ctx.box(), { target: { value: `${typed} ${marker}` } })
      addServerErrorMock.mockClear()
      return { ...ctx, marker, draft: ctx.box().value }
    }

    it('over the cap: nothing reaches the socket, the draft and chip stay, one reason with both numbers', () => {
      const { sendInput, box, draft } = cases(1)
      fireEvent.keyDown(box(), { key: 'Enter' })
      expect(sendInput).toHaveBeenCalledTimes(1)
      expect(socketSend.mock.calls.length).toBe(0)
      expect(box().value).toBe(draft)
      expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
      expect(addServerErrorMock).toHaveBeenCalledTimes(1)
      const msg = addServerErrorMock.mock.calls[0]![0]
      expect(msg).toContain('100,001')
      expect(msg).toContain('100,000')
    })

    it('over the cap with a PASTED block: nothing is sent and the composer is unchanged', () => {
      const ctx = setup([mk('c1', 'Chat One', 'claude-sdk')], 'c1')
      ctx.sendInput.mockImplementation(realSendInput as typeof ctx.sendInput)
      fireEvent.paste(ctx.box(), { clipboardData: { files: [], items: [], getData: (t: string) => (t === 'text/plain' ? 'p\n'.repeat(40) : '') } })
      expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
      const marker = ctx.box().value
      fireEvent.change(ctx.box(), { target: { value: `${'a'.repeat(100_000)} ${marker}` } })
      const draft = ctx.box().value
      addServerErrorMock.mockClear()
      fireEvent.keyDown(ctx.box(), { key: 'Enter' })
      expect(ctx.sendInput).toHaveBeenCalledTimes(1)
      expect(socketSend.mock.calls.length).toBe(0)
      expect(ctx.box().value).toBe(draft)
      expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
      expect(addServerErrorMock).toHaveBeenCalledTimes(1)
    })

    it('over the cap with an MCP RESOURCE block: nothing is sent and the composer is unchanged', () => {
      const settlers: Array<(o: unknown) => void> = []
      const ctx = setup([mk('c1', 'Chat One', 'claude-sdk')], 'c1')
      ctx.sendInput.mockImplementation(realSendInput as typeof ctx.sendInput)
      stateOverrides = {
        ...stateOverrides,
        filePickerFiles: [],
        mcpResources: [{ uri: 'file:///notes.md', name: 'notes', server: 'stub' }],
        requestMcpResourceRead: vi.fn((_args: unknown, onSettled: (o: unknown) => void) => { settlers.push(onSettled); return { requestId: 'r1', sessionId: 'c1' } }),
      }
      ctx.view.rerender(<App />)
      fireEvent.change(ctx.box(), { target: { value: '@notes' } })
      fireEvent.keyDown(ctx.box(), { key: 'Enter' })
      expect(settlers).toHaveLength(1)
      act(() => settlers[0]!({ ok: true, text: 'r'.repeat(50_000), omittedBinaryParts: 0 }))
      ctx.view.rerender(<App />)
      expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
      const marker = ctx.box().value.trim()
      fireEvent.change(ctx.box(), { target: { value: `${'a'.repeat(60_000)} ${marker}` } })
      const draft = ctx.box().value
      addServerErrorMock.mockClear()
      fireEvent.keyDown(ctx.box(), { key: 'Enter' })
      expect(ctx.sendInput).toHaveBeenCalledTimes(1)
      expect(socketSend.mock.calls.length).toBe(0)
      expect(ctx.box().value).toBe(draft)
      expect(screen.getByTestId('pasted-text-chip-1')).toBeInTheDocument()
      expect(addServerErrorMock).toHaveBeenCalledTimes(1)
    })

    it('exactly at the cap: sent, with the block expanded', () => {
      const { sendInput, box } = cases(0)
      fireEvent.keyDown(box(), { key: 'Enter' })
      expect(sendInput).toHaveBeenCalledTimes(1)
      expect(sendInput.mock.calls[0]![0]).toHaveLength(SEND_CAP)
      expect(socketSend).toHaveBeenCalledTimes(1)
      expect(addServerErrorMock).not.toHaveBeenCalled()
    })
  })

  // #6975: a `# ` draft that holds an attached block is a message, not a memory note.
  describe('the # memory shortcut and attached blocks (#6975)', () => {
    it('a # draft holding a block is sent as one expanded message and saves nothing to memory', () => {
      const appendMemory = vi.fn(() => true)
      const ctx = setup([mk('sh', 'Shell', 'user-shell'), mk('c1', 'Chat One', 'claude-sdk')], 'sh')
      stateOverrides = { ...stateOverrides, appendMemory }
      expect(ctx.send({ source: 'sh', target: 'c1' }).ok).toBe(true)
      const marker = ctx.box().value
      fireEvent.change(ctx.box(), { target: { value: `# summarize ${marker}` } })
      fireEvent.keyDown(ctx.box(), { key: 'Enter' })
      expect(appendMemory).not.toHaveBeenCalled()
      expect(ctx.sendInput).toHaveBeenCalledTimes(1)
      expect(ctx.sendInput.mock.calls[0]![0]).toBe(`# summarize ${HEADER}\n${SELECTION}`)
    })

    it('a plain # note still goes to memory and sends nothing', () => {
      const appendMemory = vi.fn(() => true)
      const ctx = setup([mk('c1', 'Chat One', 'claude-sdk')], 'c1')
      stateOverrides = { ...stateOverrides, appendMemory }
      ctx.view.rerender(<App />)
      fireEvent.change(ctx.box(), { target: { value: '# remember the port' } })
      fireEvent.keyDown(ctx.box(), { key: 'Enter' })
      expect(appendMemory).toHaveBeenCalledWith('remember the port')
      expect(ctx.sendInput).not.toHaveBeenCalled()
    })
  })

  it('warns on secret-shaped text before send and never rewrites it', () => {
    const { sendInput, box, send } = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    // Assembled at run time: no credential-looking literal in the source.
    const secret = `API_KEY=${['sk', 'ant', 'api03', 'fixture'.repeat(7)].join('-')}`
    send({ source: 'tui', target: 'tui', selection: secret })
    expect(screen.getByTestId('pasted-text-chip-warning-1')).toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(sendInput.mock.calls[0]![0]).toBe(`${HEADER}\n${secret}`)
  })

  it('shows no warning for ordinary output', () => {
    const { send } = setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    send({ source: 'tui', target: 'tui' })
    expect(screen.queryByTestId('pasted-text-chip-warning-1')).toBeNull()
  })

  it('refuses a target that is gone, or that the switch will not open', () => {
    const { switchSession, send } = setup([mk('sh', 'Shell', 'user-shell'), mk('c1', 'Chat One', 'claude-sdk')], 'sh')
    expect(send({ source: 'sh', target: 'ghost' }).ok).toBe(false)
    switchSession.mockImplementation(() => false)
    const refused = send({ source: 'sh', target: 'c1' })
    expect(refused.ok).toBe(false)
    expect(screen.queryByTestId('pasted-text-chips')).toBeNull()
  })

  it('Cmd/Ctrl+Shift+E runs the registered action and suppresses the key only when it took it', () => {
    setup([mk('tui', 'Shell', 'claude-tui')], 'tui')
    const run = vi.fn(() => true)
    act(() => { terminalViewProps!.registerSendSelection!(run) })
    const press = () => fireEvent.keyDown(document.body, { key: 'E', metaKey: true, shiftKey: true })
    expect(press()).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
    run.mockReturnValue(false)
    expect(press()).toBe(true)
    act(() => { terminalViewProps!.registerSendSelection!(null) })
    expect(press()).toBe(true)
  })
})
