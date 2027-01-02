/**
 * SetupWizard — desktop first-run setup panel (#6787).
 *
 * Wires the three orphaned Tauri commands (`get_setup_state`,
 * `check_dependencies`, `save_setup_config`) to a minimal onboarding UI. On
 * mount inside the Tauri shell, checks whether this is a first run; if so,
 * shows a blocking panel with a dependency checklist (Node.js runtime / cloudflared,
 * plus the AI provider CLIs: Claude, Codex, Gemini) and the port + tunnel-mode choices `save_setup_config`
 * expects. Finishing saves the config (which clears the Rust-side
 * `IS_FIRST_RUN` flag so the panel never shows again) and starts the
 * embedded server, same as the existing "Start Server" affordance.
 *
 * Composes the shared <Modal> so focus management matches every other
 * dashboard dialog (#6814 review): focus moves into the dialog on open,
 * Tab is trapped inside while visible, and focus is restored on close. The
 * wizard is non-dismissible — `onClose` is a no-op (Escape does nothing)
 * and backdrop clicks are disabled — because a first run has nothing
 * useful behind the dialog until setup completes.
 *
 * Entirely self-contained: renders `null` outside Tauri (zero behavior
 * change for the plain web dashboard) and `null` once setup is complete, so
 * it can be mounted unconditionally at the top of <App/>.
 */
import { useCallback, useEffect, useState } from 'react'
import { getProviderLabel } from '@chroxy/store-core'
import { isTauri } from '../utils/tauri'
import { isMacPlatform } from '../utils/platform'
import { Modal } from './Modal'
import { useConnectionStore } from '../store/connection'
import {
  checkDependencies,
  getSetupState,
  saveSetupConfig,
  startServer,
  type DependencyCheckResult,
  type DependencyStatus,
} from '../hooks/useTauriIPC'
import './SetupWizard.css'

const TUNNEL_MODE_OPTIONS: { value: string; label: string }[] = [
  { value: 'none', label: 'None — local network only' },
  { value: 'quick', label: 'Quick — random public URL, no account needed' },
  { value: 'named', label: 'Named — stable URL, requires a Cloudflare account' },
]

type DepStatus = 'checking' | 'unknown' | 'error' | 'pass' | 'fail'

/**
 * Spoken state for a dependency row (#6814 review). The visual pass/fail
 * state is conveyed by color + glyph only, so the same information is
 * appended as visually-hidden (`.sr-only`) text for screen readers.
 */
const DEP_STATUS_TEXT: Record<DepStatus, string> = {
  checking: 'checking',
  unknown: 'not checked',
  error: 'check failed',
  pass: 'found',
  fail: 'missing',
}

/** Spoken/visible state wording for AI provider rows (ready / not found). */
const PROVIDER_STATUS_TEXT: Record<DepStatus, string> = {
  ...DEP_STATUS_TEXT,
  pass: 'ready',
  fail: 'not found',
}

/**
 * The provider CLIs `check_dependencies` probes. API-key providers (BYOK,
 * DeepSeek, OpenAI-compatible, Anthropic-compatible, Ollama) have no CLI to
 * probe and are configured later in Settings.
 */
type ProbedProvider = 'claude' | 'codex' | 'gemini'

const PROBED_PROVIDERS: { key: ProbedProvider; label: string; hint: string }[] = [
  { key: 'claude', label: getProviderLabel('claude-cli'), hint: 'Install with: npm install -g @anthropic-ai/claude-code' },
  { key: 'codex', label: getProviderLabel('codex'), hint: 'Install with: npm install -g @openai/codex' },
  { key: 'gemini', label: getProviderLabel('gemini'), hint: 'Install with: npm install -g @google/gemini-cli' },
]

/** Registry providers that spawn the `claude` binary (API-key Claude providers do not). */
const CLAUDE_BINARY_PROVIDERS = ['claude-cli', 'claude-tui', 'claude-sdk', 'claude-channel']

/** Map a registry provider id (`claude-sdk`, `codex`, `gemini`, ...) to its probed CLI, if it needs one. */
function probedKeyForProvider(provider: string): ProbedProvider | null {
  if (provider === 'codex' || provider === 'gemini') return provider
  if (CLAUDE_BINARY_PROVIDERS.includes(provider)) return 'claude'
  return null
}

interface DependencyRowProps {
  testId: string
  label: string
  found?: boolean
  detail?: string | null
  hint: string
  checking: boolean
  checkFailed?: boolean
  statusText?: Record<DepStatus, string>
  isDefault?: boolean
}

function DependencyRow({ testId, label, found, detail, hint, checking, checkFailed, statusText = DEP_STATUS_TEXT, isDefault }: DependencyRowProps) {
  const status: DepStatus = checking
    ? 'checking'
    : checkFailed
      ? 'error'
      : found === undefined
        ? 'unknown'
        : found
          ? 'pass'
          : 'fail'
  const icon = status === 'checking' ? '…' : status === 'pass' ? '✓' : status === 'unknown' ? '?' : '✕'
  return (
    <li className={`setup-wizard-dep-row setup-wizard-dep-row--${status}`} data-testid={testId}>
      <span className="setup-wizard-dep-icon" aria-hidden="true">{icon}</span>
      <span className="setup-wizard-dep-label">
        {label}
        <span className="sr-only">{`: ${statusText[status]}`}</span>
        {isDefault ? <span className="setup-wizard-dep-default"> (default)</span> : null}
        {detail ? <span className="setup-wizard-dep-detail"> ({detail})</span> : null}
      </span>
      {(status === 'fail' || status === 'unknown') && (
        <span className="setup-wizard-dep-hint">{hint}</span>
      )}
    </li>
  )
}

export function SetupWizard() {
  const [visible, setVisible] = useState(false)
  const [port, setPort] = useState(8765)
  const [tunnelMode, setTunnelMode] = useState('none')
  const [deps, setDeps] = useState<DependencyCheckResult | null>(null)
  const [depsError, setDepsError] = useState<string | null>(null)
  const [depsChecking, setDepsChecking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Only a provider the user chose (or the daemon reported) counts as
  // "configured"; the built-in fallback is not a configured default.
  const defaultProvider = useConnectionStore(s => s.defaultProvider)
  const defaultProviderSource = useConnectionStore(s => s.defaultProviderSource)
  const configuredDefault = defaultProviderSource === 'builtin' ? null : defaultProvider
  const defaultKey = configuredDefault ? probedKeyForProvider(configuredDefault) : null
  const orderedProviders = [...PROBED_PROVIDERS].sort(
    (a, b) => Number(b.key === defaultKey) - Number(a.key === defaultKey),
  )
  const noProviderReady = !!deps && !depsChecking
    && !PROBED_PROVIDERS.some(p => (deps[p.key] as DependencyStatus | undefined)?.found)

  const runDependencyCheck = useCallback(() => {
    setDepsChecking(true)
    setDepsError(null)
    checkDependencies()
      .then((result) => {
        setDeps(result)
        if (!result) setDepsError('Dependency check failed. Try Re-check.')
      })
      .catch(() => { setDeps(null); setDepsError('Dependency check failed. Try Re-check.') })
      .finally(() => setDepsChecking(false))
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    getSetupState().then((state) => {
      if (cancelled) return
      if (state?.isFirstRun) {
        setVisible(true)
        setPort(state.port || 8765)
        setTunnelMode(state.tunnelMode || 'none')
        runDependencyCheck()
      }
    })
    return () => {
      cancelled = true
    }
  }, [runDependencyCheck])

  const handleFinish = useCallback(() => {
    if (saving) return
    setSaving(true)
    setSaveError(null)
    saveSetupConfig(port, tunnelMode)
      .then(() => {
        setVisible(false)
        // Mirrors App's handleStartServer — fire-and-forget; useTauriEvents
        // already listens for server_ready/server_error and reconciles the
        // connection store once the embedded server actually comes up.
        startServer()
      })
      .catch((err: unknown) => {
        setSaveError(err instanceof Error ? err.message : 'Failed to save setup configuration.')
      })
      .finally(() => setSaving(false))
  }, [port, tunnelMode, saving])

  // The wizard is non-dismissible: setup either completes (handleFinish
  // hides it and clears the Rust-side first-run flag) or stays up. Escape
  // and backdrop clicks are intentionally inert.
  const handleClose = useCallback(() => {}, [])

  if (!isTauri() || !visible) return null

  return (
    <Modal
      open
      onClose={handleClose}
      title="Welcome to Chroxy"
      maxWidth="480px"
      closeOnBackdrop={false}
    >
      <div className="setup-wizard" data-testid="setup-wizard">
        <p className="setup-wizard-subtitle">
          Let&apos;s check your setup before the daemon starts.
        </p>

        {(depsError || deps?.serverError) && (
          <div className="setup-wizard-error" role="alert">{depsError || deps?.serverError}</div>
        )}
        <section className="setup-wizard-section">
          <div className="setup-wizard-section-header">
            <h3>Required to run Chroxy</h3>
            <button
              type="button"
              className="setup-wizard-recheck-btn"
              onClick={runDependencyCheck}
              disabled={depsChecking}
              data-testid="setup-wizard-recheck"
            >
              {depsChecking ? 'Checking…' : 'Re-check'}
            </button>
          </div>
          <ul className="setup-wizard-dep-list">
            <DependencyRow
              testId="setup-wizard-dep-node"
              label="Node.js"
              found={deps ? deps.node22.found && !deps.node22.error : undefined}
              detail={deps?.node22.version}
              hint={deps?.node22.error || 'Install Node.js 22.13 or later in the 22 line, or 23.4 or later. Then try again.'}
              statusText={deps?.node22.found && deps.node22.error ? { ...DEP_STATUS_TEXT, fail: 'check failed' } : DEP_STATUS_TEXT}
              checkFailed={!!depsError || deps?.node22.checked === false}
              checking={depsChecking}
            />
            <DependencyRow
              testId="setup-wizard-dep-cloudflared"
              label="cloudflared"
              found={deps?.cloudflared.found}
              // #6814 review — the app is cross-platform, so a Homebrew-only
              // hint is wrong off-Mac. Uses the dashboard's shared platform
              // detection; the non-Mac pointer matches the Rust side's
              // cloudflared_install_hint() fallback (pkg.cloudflare.com).
              hint={isMacPlatform()
                ? 'Install with: brew install cloudflared'
                : 'See the cloudflared install docs: https://pkg.cloudflare.com/'}
              checkFailed={!!depsError}
              checking={depsChecking}
            />
          </ul>
          <p className="setup-wizard-note" data-testid="setup-wizard-cloudflared-note">
            cloudflared is only needed for remote access through a Quick or Named tunnel; local network use works without it.
          </p>
        </section>

        <section className="setup-wizard-section" data-testid="setup-wizard-providers">
          <h3>AI providers (set up at least one)</h3>
          <ul className="setup-wizard-dep-list">
            {orderedProviders.map(p => {
              const status = deps ? (deps[p.key] as DependencyStatus | undefined) : undefined
              return (
                <DependencyRow
                  key={p.key}
                  testId={`setup-wizard-dep-${p.key}`}
                  label={p.label}
                  found={status?.found}
                  detail={status?.version}
                  hint={p.hint}
                  checkFailed={!!depsError}
                  checking={depsChecking}
                  statusText={PROVIDER_STATUS_TEXT}
                  isDefault={p.key === defaultKey}
                />
              )
            })}
          </ul>
          <p className="setup-wizard-note" data-testid="setup-wizard-api-providers">
            Providers that use an API key or endpoint (Anthropic-compatible, OpenAI-compatible, DeepSeek, Ollama and others) need no CLI: add the key or endpoint later in Settings.
            {configuredDefault && !defaultKey
              ? ` Your default provider (${getProviderLabel(configuredDefault)}) is one of these.`
              : ''}
          </p>
          {noProviderReady && (
            <p className="setup-wizard-note setup-wizard-note--warn" data-testid="setup-wizard-no-provider">
              No provider CLI was found. Set up at least one provider (install a CLI above, or add an API key in Settings) before starting a session. You can still finish setup now.
            </p>
          )}
        </section>

        <section className="setup-wizard-section">
          <h3>Configuration</h3>
          <label className="setup-wizard-field">
            <span>Port</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(Number(e.target.value) || 0)}
              data-testid="setup-wizard-port"
            />
          </label>
          <label className="setup-wizard-field">
            <span>Tunnel mode</span>
            <select
              value={tunnelMode}
              onChange={(e) => setTunnelMode(e.target.value)}
              data-testid="setup-wizard-tunnel-mode"
            >
              {TUNNEL_MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>
        </section>

        {saveError && (
          <div className="setup-wizard-error" role="alert" data-testid="setup-wizard-error">
            {saveError}
          </div>
        )}

        <div className="setup-wizard-actions">
          <button
            type="button"
            className="setup-wizard-finish-btn"
            onClick={handleFinish}
            disabled={saving || port < 1 || port > 65535}
            data-testid="setup-wizard-finish"
          >
            {saving ? 'Saving…' : 'Finish setup'}
          </button>
        </div>
      </div>
    </Modal>
  )
}
