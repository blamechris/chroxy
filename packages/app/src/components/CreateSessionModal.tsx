import React, { useState, useEffect, useRef, useCallback, useContext } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Switch,
  Modal,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useConnectionStore } from '../store/connection';
import { useConnectionLifecycleStore } from '../store/connection-lifecycle';
import { FolderBrowser } from './FolderBrowser';
import { COLORS } from '../constants/colors';
import { getProviderLabel } from '../constants/providers';
import { buildProviderLimitationNote, connectionBillingText, deriveBlockedConnectionNotes, deriveCreateBlockedByConnectionReason, deriveUnreadyProviderNotes, deriveWorktreeSwitch, resolveConnectionChoice } from '@chroxy/store-core';
import {
  DEFAULT_PROVIDER,
  CODEX_PROVIDER,
  CODEX_SANDBOX_MODE_META,
  FOLDER_PATH_MAX_LENGTH,
  SESSION_NAME_MAX_LENGTH,
  agentConnectionTerms,
  type CodexSandboxMode,
} from '@chroxy/protocol';

const PROVIDERS_TIMEOUT_MS = 5000;

interface CreateSessionModalProps {
  visible: boolean;
  onClose: () => void;
}

// '' means "use server default provider"; always shown as the first chip.
const DEFAULT_PROVIDER_CHIP = { id: '', label: 'Default' };

// #6903: "Default" forwards no `codexSandbox`, so the daemon's configured
// sandbox (CHROXY_CODEX_SANDBOX floor, else workspace-write) is honored
// instead of being silently overridden — mirrors the dashboard's Default
// sandbox option (packages/dashboard/src/components/CreateSessionModal.tsx).
// Always shown as the first chip, same as DEFAULT_PROVIDER_CHIP above.
const CODEX_SANDBOX_DEFAULT_CHIP = { id: '' as const, label: 'Default' };
const CODEX_SANDBOX_CHIPS: ReadonlyArray<{ id: '' | CodexSandboxMode; label: string }> = [
  CODEX_SANDBOX_DEFAULT_CHIP,
  ...CODEX_SANDBOX_MODE_META,
];

// #8972: request ids for check_git_repo are unique across mounts (module-level
// counter + per-load random prefix), so a delayed reply from an earlier mount
// can never match a later mount's request.
const gitCheckPrefix = Math.random().toString(36).slice(2, 8);
let gitCheckSeq = 0;
// #10055 — the unready note starts with the provider label; drop it so a screen reader says it once.
function providerNotReadyHint(label: string, note: string | undefined): string {
  if (!note) return 'not ready';
  const prefix = `${label}: `;
  return note.startsWith(prefix) ? note.slice(prefix.length) : note;
}

function nextGitCheckRequestId(): string {
  return `gitcheck-${gitCheckPrefix}-${++gitCheckSeq}`;
}

export function CreateSessionModal({ visible, onClose }: CreateSessionModalProps) {
  const [name, setName] = useState('');
  const [cwd, setCwd] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [provider, setProvider] = useState('');
  const [connectionId, setConnectionId] = useState('');
  // #6689/#6903 — per-session Codex sandbox mode. '' is the "Default" option —
  // it forwards no `codexSandbox`, so the daemon's CHROXY_CODEX_SANDBOX floor
  // (else workspace-write) is honored, matching the dashboard's Default-omit
  // path. Only surfaced/forwarded for the codex provider.
  const [codexSandbox, setCodexSandbox] = useState<'' | CodexSandboxMode>('');
  const createSession = useConnectionStore((s) => s.createSession);
  const sessions = useConnectionStore((s) => s.sessions);
  const availableProviders = useConnectionStore((s) => s.availableProviders);
  const serverDefaultProvider = useConnectionStore((s) => s.serverDefaultProvider);
  const fetchProviders = useConnectionStore((s) => s.fetchProviders);
  const [showBrowser, setShowBrowser] = useState(false);
  // #9952: set when Create was tapped but nothing was sent (socket not open).
  const [sendError, setSendError] = useState<string | null>(null);
  const connectionPhase = useConnectionLifecycleStore((s) => s.connectionPhase);
  // #9624: <Modal> can render outside the app's SafeAreaProvider, so fall back
  // to the window metrics captured at startup (same pattern as HintPressable).
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersTimedOut, setProvidersTimedOut] = useState(false);
  const providersTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startProvidersTimeout = useCallback(() => {
    if (providersTimeoutRef.current) {
      clearTimeout(providersTimeoutRef.current);
    }
    setProvidersLoading(true);
    setProvidersTimedOut(false);
    providersTimeoutRef.current = setTimeout(() => {
      setProvidersLoading(false);
      setProvidersTimedOut(true);
    }, PROVIDERS_TIMEOUT_MS);
  }, []);

  const handleRetryProviders = useCallback(() => {
    fetchProviders();
    startProvidersTimeout();
  }, [fetchProviders, startProvidersTimeout]);

  // Reset state when modal opens and refresh provider list from server.
  // Cancel timeout and clear loading state when modal closes or on unmount.
  useEffect(() => {
    if (visible) {
      setSendError(null);
      setShowBrowser(false);
      setWorktree(false);
      setProvider('');
      setConnectionId('');
      setCodexSandbox('');
      fetchProviders();
      startProvidersTimeout();
    } else {
      if (providersTimeoutRef.current) {
        clearTimeout(providersTimeoutRef.current);
        providersTimeoutRef.current = null;
      }
      setProvidersLoading(false);
      setProvidersTimedOut(false);
    }
    return () => {
      // Unmount cleanup — prevent setState on unmounted component
      if (providersTimeoutRef.current) {
        clearTimeout(providersTimeoutRef.current);
        providersTimeoutRef.current = null;
      }
    };
  }, [visible, fetchProviders, startProvidersTimeout]);

  // #9952: a stale "Not connected" message must not outlive the reconnect.
  useEffect(() => {
    if (connectionPhase === 'connected') setSendError(null);
  }, [connectionPhase]);

  // Cancel timeout once providers have loaded; also clears timed-out state if
  // providers arrive late (after the timeout already fired).
  useEffect(() => {
    if (availableProviders.length > 0) {
      if (providersTimeoutRef.current) {
        clearTimeout(providersTimeoutRef.current);
        providersTimeoutRef.current = null;
      }
      setProvidersLoading(false);
      setProvidersTimedOut(false);
    }
  }, [availableProviders.length]);

  // #6689/#6903 — reset the codex sandbox to "Default" on every provider
  // change so a stale (e.g. danger-full-access) selection can't survive a
  // provider round-trip and silently apply to a fresh codex session.
  useEffect(() => {
    setCodexSandbox('');
  }, [provider]);

  // #9747: the connection decides who pays, so only a provider change picks a
  // new one. A provider list that empties on a reconnect, or comes back without
  // the choice, keeps the choice and blocks Create instead.
  const connectionProviderRef = useRef(provider);
  useEffect(() => {
    const providerChanged = connectionProviderRef.current !== provider;
    connectionProviderRef.current = provider;
    const connections = provider ? availableProviders.find((p) => p.name === provider)?.connections : [];
    setConnectionId((current) => resolveConnectionChoice(current, connections, providerChanged));
  }, [provider, availableProviders]);

  const providerChips = [
    { ...DEFAULT_PROVIDER_CHIP, ready: true, detail: '' },
    ...availableProviders.map((p) => ({
      id: p.name,
      label: getProviderLabel(p.name),
      // #3404 audit F5: ready=false providers stay visible but get disabled
      // styling. Default to true so older servers without an `auth` field
      // continue to work as before.
      // #9747: a connection with its own credential is enough.
      ready: p.auth?.ready !== false || !!p.connections?.some((c) => c.readiness.state === 'ready'),
      // #3404 audit F6: surface the server's billing-identity detail so
      // mobile users see what wallet the chip will charge.
      detail: p.auth?.detail ?? '',
    })),
  ];

  const selectedProviderConnections = availableProviders.find(
    (p) => provider && p.name === provider,
  )?.connections || [];
  const selectedConnection = selectedProviderConnections.find((c) => c.id === connectionId);
  const selectedConnectionTerms = selectedConnection ? agentConnectionTerms(selectedConnection) : [];
  const selectedProviderDetail = connectionBillingText(selectedConnection)
    ?? providerChips.find((p) => p.id === provider)?.detail ?? '';
  const selectedConnectionUnavailable = (connectionId !== '' && !selectedConnection) || selectedConnection?.readiness.state === 'blocked' || selectedConnection?.readiness.state === 'unsupported';
  // #9689: why a chip or Create is disabled, as text. The wording is store-core's, shared with the
  // dashboard. The selected connection's own message is the Create reason, so the notes skip it.
  const providerById = new Map(availableProviders.map((p) => [p.name, p]));
  const unreadyProviderNotes = deriveUnreadyProviderNotes(
    providerChips.map((p) => ({ id: p.id, label: p.label, ready: p.ready, auth: providerById.get(p.id)?.auth })),
  );
  const unreadyProviderNoteById = new Map(unreadyProviderNotes.map((n) => [n.id, n.text]));
  const blockedConnectionNotes = deriveBlockedConnectionNotes(selectedProviderConnections, connectionId);
  const blockedConnectionNoteById = new Map(blockedConnectionNotes.map((n) => [n.id, n.text]));
  const createDisabledReason = deriveCreateBlockedByConnectionReason({ connectionId, selectedConnection });

  // #6312 / #6352 — mobile parity with the dashboard's session-creation limitation
  // note. When the selected provider reports a capability as `false` (notably
  // claude-tui: no plan mode / streaming / model switch), surface a concise
  // non-blocking note rather than leaving the user to infer the gap from an absent
  // control. Default uses the daemon's advertised provider for notes only;
  // older daemons fall back to DEFAULT_PROVIDER. Creation still omits provider.
  const selectedProviderCaps = availableProviders.find(
    (p) => p.name === (provider || serverDefaultProvider || DEFAULT_PROVIDER),
  )?.capabilities;
  const providerLimitationNote = buildProviderLimitationNote(selectedProviderCaps);

  // #8972: ask the daemon whether the chosen directory is a git repo so the
  // switch is refused up front, not after Create. Only an answer that belongs
  // to the CURRENT cwd counts; no answer yet or `null` (server cannot tell)
  // leaves the switch enabled and the daemon's refusal on create is the backstop.
  const requestGitRepoCheck = useConnectionStore((s) => s.requestGitRepoCheck);
  const setGitRepoCheckCallback = useConnectionStore((s) => s.setGitRepoCheckCallback);
  const [gitCheck, setGitCheck] = useState<{ path: string; isGitRepo: boolean | null } | null>(null);
  const trimmedCwd = cwd.trim();
  useEffect(() => {
    if (!visible || !trimmedCwd || typeof requestGitRepoCheck !== 'function' || typeof setGitRepoCheckCallback !== 'function') return;
    const requestId = nextGitCheckRequestId();
    setGitRepoCheckCallback((result) => {
      // Superseded request, or a reply for a different path than the one sent
      // (the server echoes the path verbatim).
      if (result.requestId !== requestId || result.path !== trimmedCwd) return;
      setGitCheck({ path: trimmedCwd, isGitRepo: result.isGitRepo });
    });
    const t = setTimeout(() => requestGitRepoCheck(trimmedCwd, requestId), 300);
    return () => {
      clearTimeout(t);
      setGitRepoCheckCallback(null);
    };
  }, [visible, trimmedCwd, requestGitRepoCheck, setGitRepoCheckCallback]);
  const knownIsGitRepo = gitCheck && gitCheck.path === trimmedCwd ? gitCheck.isGitRepo : null;
  const worktreeSwitch = deriveWorktreeSwitch(cwd, worktree, knownIsGitRepo);

  const handleCreate = () => {
    if (selectedConnectionUnavailable) return;
    // Nothing typed: send NO name and let the daemon name the session ("<project> <n>", or
    // "Session <n>" on a daemon that predates project naming). Inventing "Session N" here would
    // be an explicit name that always wins over the daemon's.
    const sessionName = name.trim() || undefined;
    const sessionCwd = cwd.trim() || undefined;
    const sent = createSession({
      name: sessionName,
      ...(sessionName ? { nameExplicit: true } : {}),
      cwd: sessionCwd,
      worktree: worktreeSwitch.effectiveWorktree || undefined,
      provider: provider || undefined,
      connectionId: provider ? connectionId || undefined : undefined,
      // #6689/#6903 — only forward the sandbox mode for codex, and only when
      // the user explicitly picked one — '' is the "Default" option → omit so
      // the daemon's CHROXY_CODEX_SANDBOX floor (else workspace-write) is
      // honored instead of being silently overridden. Other providers never
      // forward it.
      codexSandbox: provider === CODEX_PROVIDER && codexSandbox ? codexSandbox : undefined,
    });
    // #9952: only a create that was actually sent discards the form. A false
    // result means nothing left the device (socket not open): keep the form
    // populated and let the user retry deliberately — never resend automatically.
    if (sent === false) {
      setSendError('Not connected — session not created. Reconnect and try again.');
      return;
    }
    setSendError(null);
    setName('');
    setCwd('');
    setWorktree(false);
    setProvider('');
    setConnectionId('');
    setCodexSandbox('');
    onClose();
  };

  const handleCancel = () => {
    setSendError(null);
    setName('');
    setCwd('');
    setWorktree(false);
    setProvider('');
    setConnectionId('');
    setCodexSandbox('');
    onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      // #9952: the Android close/back request while Browse is open means "leave
      // Browse" (same as the picker's Cancel), not "cancel New Session".
      onRequestClose={showBrowser ? () => setShowBrowser(false) : handleCancel}
    >
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {showBrowser ? (
          <View
            testID="browse-directory-sheet"
            style={[
              styles.modal,
              styles.browseSheet,
              { marginTop: insets?.top ?? 0, marginBottom: insets?.bottom ?? 0 },
            ]}
          >
            <Text style={styles.title}>Select Directory</Text>
            <FolderBrowser
              visible={showBrowser}
              initialPath={cwd || '~'}
              onSelectPath={(path) => {
                setCwd(path);
                setShowBrowser(false);
              }}
              onClose={() => setShowBrowser(false)}
            />
          </View>
        ) : (
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.scrollContent}
          bounces={false}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.modal}>
            <Text style={styles.title}>New Session</Text>

            <Text style={styles.label}>Session Name</Text>
            <TextInput
              style={styles.input}
              testID="session-name-input"
              placeholder="Optional"
              placeholderTextColor="#555"
              value={name}
              maxLength={SESSION_NAME_MAX_LENGTH}
              onChangeText={setName}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
            />

            <Text style={styles.label}>Working Directory</Text>
            <View style={styles.cwdRow}>
              <TextInput
                style={[styles.input, styles.cwdInput]}
                testID="cwd-input"
                placeholder="Server default"
                placeholderTextColor="#555"
                value={cwd}
                maxLength={FOLDER_PATH_MAX_LENGTH}
                onChangeText={setCwd}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity style={styles.browseButton} onPress={() => setShowBrowser(true)}>
                <Text style={styles.browseButtonText}>Browse</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.hint}>Leave empty to use the server's default directory</Text>

            <View style={styles.toggleRow}>
              <View style={styles.toggleLabel}>
                <Text style={styles.label}>Isolate filesystem (git worktree)</Text>
                <Text style={styles.toggleHint} testID="worktree-switch-hint">
                  {worktreeSwitch.hint}
                </Text>
              </View>
              <Switch
                testID="worktree-switch"
                value={worktreeSwitch.effectiveWorktree}
                onValueChange={setWorktree}
                disabled={worktreeSwitch.disabled}
                trackColor={{ false: COLORS.borderPrimary, true: COLORS.accentBlue }}
                thumbColor={COLORS.textPrimary}
                accessibilityLabel="Isolate filesystem in a git worktree"
                accessibilityState={{ disabled: worktreeSwitch.disabled, checked: worktreeSwitch.effectiveWorktree }}
                accessibilityHint={
                  worktreeSwitch.disabledReason
                    ? `Unavailable. ${worktreeSwitch.disabledReason}`
                    : 'When enabled, the session runs in an isolated git worktree'
                }
              />
            </View>

            <Text style={styles.label}>Provider</Text>
            <View style={styles.providerRow}>
              {providerChips.map((p) => (
                <TouchableOpacity
                  key={p.id || '__default__'}
                  style={[
                    styles.providerChip,
                    provider === p.id && styles.providerChipActive,
                    !p.ready && styles.providerChipDisabled,
                  ]}
                  onPress={() => p.ready && setProvider(p.id)}
                  disabled={!p.ready}
                  accessibilityRole="button"
                  accessibilityLabel={`Provider: ${p.label}${p.ready ? '' : ` (${providerNotReadyHint(p.label, unreadyProviderNoteById.get(p.id))})`}`}
                  accessibilityState={{ selected: provider === p.id, disabled: !p.ready }}
                >
                  <Text style={[
                    styles.providerChipText,
                    provider === p.id && styles.providerChipTextActive,
                    !p.ready && styles.providerChipTextDisabled,
                  ]}>
                    {p.label}
                  </Text>
                </TouchableOpacity>
              ))}
              {unreadyProviderNotes.map((note) => (
                <Text key={note.id} style={styles.disabledReasonNote} testID={`provider-unready-note-${note.id}`}>
                  {note.text}
                </Text>
              ))}
              {availableProviders.length === 0 && providersLoading && (
                <Text style={styles.providerHint}>Loading providers…</Text>
              )}
              {availableProviders.length === 0 && providersTimedOut && (
                <View style={styles.providersEmptyRow}>
                  <Text style={styles.providerHint}>No additional providers available</Text>
                  <TouchableOpacity
                    onPress={handleRetryProviders}
                    accessibilityLabel="Retry loading providers"
                    accessibilityRole="button"
                  >
                    <Text style={styles.retryText}>Retry</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
            {/* #3404 audit F6: billing-identity detail under the chip row so
                mobile users see what wallet they're picking. */}
            {selectedProviderDetail ? (
              <Text
                style={styles.providerBillingHint}
                accessibilityLabel={`Billing: ${selectedProviderDetail}`}
              >
                {selectedProviderDetail}
              </Text>
            ) : null}

            {selectedProviderConnections.length > 0 ? (
              <View testID="agent-connection-field">
                <Text style={styles.label}>Connection</Text>
                <View style={styles.providerRow}>
                  {selectedProviderConnections.map((connection) => {
                    const unavailable = connection.readiness.state === 'blocked' || connection.readiness.state === 'unsupported';
                    return (
                      <TouchableOpacity
                        key={connection.id}
                        testID={`agent-connection-chip-${connection.id}`}
                        style={[
                          styles.providerChip,
                          connectionId === connection.id && styles.providerChipActive,
                          unavailable && styles.providerChipDisabled,
                        ]}
                        disabled={unavailable}
                        onPress={() => setConnectionId(connection.id)}
                        accessibilityRole="button"
                        accessibilityLabel={connection.label}
                        accessibilityHint={unavailable ? (blockedConnectionNoteById.get(connection.id) ?? createDisabledReason ?? undefined) : undefined}
                        accessibilityState={{ selected: connectionId === connection.id, disabled: unavailable }}
                      >
                        <Text style={[
                          styles.providerChipText,
                          connectionId === connection.id && styles.providerChipTextActive,
                        ]}>
                          {connection.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
                {blockedConnectionNotes.map((note) => (
                  <Text key={note.id} style={styles.disabledReasonNote} testID={`connection-blocked-note-${note.id}`}>
                    {note.text}
                  </Text>
                ))}
                {selectedConnectionTerms.length > 0 ? (
                  <Text style={[styles.providerBillingHint, styles.connectionRouteLine]} testID="agent-connection-route">
                    {selectedConnectionTerms.join(' · ')}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {/* #6312 / #6352 — non-blocking capability-limitation note for a
                reduced-capability provider (notably claude-tui). Additive copy
                explaining the absent affordances; behaviour is unchanged. */}
            {providerLimitationNote ? (
              <Text style={styles.providerLimitationNote} testID="provider-limitation-note">
                {providerLimitationNote}
              </Text>
            ) : null}

            {/* #6689/#6903 — Codex-only sandbox selector. Codex applies the
                sandbox at thread start, so this is a create-time choice.
                Hidden for every non-codex provider (they ignore the field).
                "Default" (the first chip, '') forwards no codexSandbox so the
                daemon's CHROXY_CODEX_SANDBOX floor (else workspace-write) is
                honored — mirrors the dashboard's Default option. The concrete
                modes are single-sourced from CODEX_SANDBOX_MODE_META. */}
            {provider === CODEX_PROVIDER ? (
              <View testID="codex-sandbox-field">
                <Text style={styles.label}>Codex sandbox</Text>
                <View style={styles.providerRow}>
                  {CODEX_SANDBOX_CHIPS.map((m) => (
                    <TouchableOpacity
                      key={m.id || '__default__'}
                      testID={`codex-sandbox-chip-${m.id || 'default'}`}
                      style={[
                        styles.providerChip,
                        codexSandbox === m.id && styles.providerChipActive,
                      ]}
                      onPress={() => setCodexSandbox(m.id)}
                      accessibilityRole="button"
                      accessibilityLabel={`Codex sandbox: ${m.label}`}
                      accessibilityState={{ selected: codexSandbox === m.id }}
                    >
                      <Text style={[
                        styles.providerChipText,
                        codexSandbox === m.id && styles.providerChipTextActive,
                      ]}>
                        {m.label}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <Text style={styles.toggleHint} testID="codex-sandbox-hint">
                  {codexSandbox === ''
                    ? "Use the daemon's configured sandbox (CHROXY_CODEX_SANDBOX, else workspace-write)."
                    : CODEX_SANDBOX_MODE_META.find((m) => m.id === codexSandbox)?.description
                      ?? 'Controls how much of the filesystem the Codex sandbox may write.'}
                </Text>
              </View>
            ) : null}

            {sendError ? (
              <Text
                style={styles.sendError}
                testID="create-session-error"
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                {sendError}
              </Text>
            ) : null}

            {createDisabledReason ? (
              <Text style={styles.disabledReasonNote} testID="create-disabled-reason">
                {createDisabledReason}
              </Text>
            ) : null}

            <View style={styles.buttons}>
              <TouchableOpacity style={styles.cancelButton} onPress={handleCancel}>
                <Text style={styles.cancelButtonText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.createButton, selectedConnectionUnavailable && styles.createButtonDisabled]}
                onPress={handleCreate}
                disabled={selectedConnectionUnavailable}
                accessibilityRole="button"
                accessibilityLabel="Create session"
                accessibilityHint={createDisabledReason ?? undefined}
                accessibilityState={{ disabled: selectedConnectionUnavailable }}
              >
                <Text style={styles.createButtonText}>Create</Text>
              </TouchableOpacity>
            </View>

          </View>
        </ScrollView>
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    // Centering lives here (not on the overlay) so when the keyboard pops up
    // and content overflows, the ScrollView can actually scroll instead of
    // letting the centered modal clip off the top of the screen on Android.
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  modal: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 16,
    padding: 20,
    borderWidth: 1,
    borderColor: COLORS.borderPrimary,
  },
  // #9624: the browse branch renders straight in the overlay, without the
  // form branch's centering ScrollView. Fill the height so FolderBrowser's
  // flex:1 list lives inside the card, and centre it horizontally.
  browseSheet: {
    flex: 1,
    alignSelf: 'center',
  },
  title: {
    color: COLORS.textPrimary,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 16,
  },
  label: {
    color: COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '500',
    marginBottom: 6,
  },
  input: {
    backgroundColor: COLORS.backgroundInput,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: COLORS.textPrimary,
    fontSize: 15,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: COLORS.borderPrimary,
  },
  cwdRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'flex-start',
  },
  cwdInput: {
    flex: 1,
  },
  browseButton: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: COLORS.backgroundCard,
    borderWidth: 1,
    borderColor: COLORS.borderSecondary,
    minHeight: 44,
    justifyContent: 'center',
  },
  browseButtonText: {
    color: COLORS.accentBlue,
    fontSize: 14,
    fontWeight: '600',
  },
  hint: {
    color: COLORS.textDisabled,
    fontSize: 12,
    marginTop: -8,
    marginBottom: 16,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44, // 44pt touch-target floor for the switch rows
    marginBottom: 16,
    gap: 12,
  },
  toggleLabel: {
    flex: 1,
  },
  toggleHint: {
    // #8972: this text explains a disabled control, so it must stay legible —
    // textDisabled (#555 on the dark card) was the hardest text on the screen.
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  sendError: {
    color: COLORS.accentRed,
    fontSize: 13,
    marginTop: 8,
  },
  buttons: {
    flexDirection: 'row',
    gap: 10,
  },
  cancelButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: COLORS.backgroundCard,
    alignItems: 'center',
  },
  cancelButtonText: {
    color: COLORS.textMuted,
    fontSize: 15,
    fontWeight: '600',
  },
  providerRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
    flexWrap: 'wrap',
  },
  providerChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: COLORS.backgroundInput,
    borderWidth: 1,
    borderColor: COLORS.borderPrimary,
    minHeight: 48,
    minWidth: 48,
    justifyContent: 'center',
  },
  providerChipActive: {
    backgroundColor: COLORS.accentBlue,
    borderColor: COLORS.accentBlue,
  },
  providerChipText: {
    color: COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '500',
  },
  providerChipTextActive: {
    color: COLORS.textPrimary,
  },
  providerChipDisabled: {
    // #3676: Opacity is the disabled signal. RN's `borderStyle: 'dashed'`
    // silently falls back to solid on Android whenever borderRadius != 0
    // (chip uses borderRadius: 10), so we don't bother with it — opacity is
    // the cross-platform indicator and the accessibility label already says
    // "(credentials missing)" for screen readers.
    opacity: 0.5,
  },
  providerChipTextDisabled: {
    color: COLORS.textDisabled,
  },
  providerHint: {
    color: COLORS.textDisabled,
    fontSize: 12,
    paddingVertical: 8,
  },
  // #9689 — the visible reason a chip or Create is disabled.
  disabledReasonNote: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginBottom: 8,
    flexBasis: '100%',
  },
  // #10055 — the route line is about the selected connection; keep it apart from the
  // blocked-connection notes above it (overrides the billing hint's negative margin).
  connectionRouteLine: {
    marginTop: 8,
  },
  providerBillingHint: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: -8,
    marginBottom: 16,
    fontStyle: 'italic',
  },
  // #6312 / #6352 — capability-limitation note; subtle, sits under the provider row.
  providerLimitationNote: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: -8,
    marginBottom: 16,
  },
  providersEmptyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  retryText: {
    color: COLORS.accentBlue,
    fontSize: 12,
    fontWeight: '600',
    paddingVertical: 8,
  },
  createButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: COLORS.accentBlue,
    alignItems: 'center',
  },
  // Same dimming as the disabled provider chip (#3676).
  createButtonDisabled: {
    opacity: 0.5,
  },
  createButtonText: {
    color: COLORS.textPrimary,
    fontSize: 15,
    fontWeight: '600',
  },
});
