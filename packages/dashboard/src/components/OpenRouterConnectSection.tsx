/**
 * Connect OpenRouter from the dashboard (#9579).
 *
 * Settings section: paste an OpenRouter key once, see "Connected: N models" (or the
 * daemon's actionable error), and disconnect again. The daemon validates the key
 * before saving it, stores it in the credential store (never config.json), and
 * registers the provider live, so no restart or terminal is needed.
 *
 * The raw key lives only in this component's input state; it is cleared once the daemon
 * accepts it (kept after a rejection so it can be corrected). The store keeps the value-free reply only.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useConnectionStore } from '../store/connection'

const PROVIDER = 'openrouter'
const WS_CLOSED_MESSAGE =
  'Not connected to the server — nothing was changed. Reconnect and try again.'
// An older daemon answers an unknown message with INVALID_MESSAGE and no requestId,
// which this section cannot correlate; stop saying "Checking…" after this long.
const STATUS_PROBE_TIMEOUT_MS = 15000
const MIN_TAP = { minHeight: 44, minWidth: 44 } as const

export function OpenRouterConnectSection({ isOpen }: { isOpen: boolean }) {
  const entry = useConnectionStore((s) => s.providerConnections?.[PROVIDER])
  const connectProvider = useConnectionStore((s) => s.connectProvider)
  const disconnectProvider = useConnectionStore((s) => s.disconnectProvider)
  const requestStatus = useConnectionStore((s) => s.requestProviderConnectionStatus)
  const connected = useConnectionStore((s) => s.connectionPhase === 'connected')

  const [value, setValue] = useState('')
  const [wsClosed, setWsClosed] = useState<string | null>(null)

  const [statusTimedOut, setStatusTimedOut] = useState(false)
  const known = entry?.connected != null || !!entry?.error

  // Ask the daemon where OpenRouter stands whenever the panel opens on a live
  // handshake (the same pairing ProviderCredentialsPane uses).
  useEffect(() => {
    if (!isOpen || !connected) return
    setStatusTimedOut(false)
    requestStatus?.(PROVIDER)
  }, [isOpen, connected, requestStatus])

  useEffect(() => {
    if (!isOpen || !connected || known) return
    const timer = setTimeout(() => setStatusTimedOut(true), STATUS_PROBE_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [isOpen, connected, known])

  const pending = !!entry?.pendingRequestId

  // Keep the typed key until the daemon accepts it, so a rejected key can be fixed
  // rather than pasted again. Cleared only when a connect settles successfully.
  const prevAction = useRef<string | null>(null)
  useEffect(() => {
    if (prevAction.current === 'connect' && !entry?.pendingAction && entry?.connected === true && !entry?.error) {
      setValue('')
    }
    prevAction.current = entry?.pendingAction ?? null
  }, [entry?.pendingAction, entry?.connected, entry?.error])
  const isConnected = entry?.connected === true

  const handleConnect = useCallback(() => {
    const key = value.trim()
    if (key.length === 0 || !connectProvider) return
    const sent = connectProvider(PROVIDER, key)
    setWsClosed(sent ? null : WS_CLOSED_MESSAGE)
  }, [value, connectProvider])

  const handleDisconnect = useCallback(() => {
    if (!disconnectProvider) return
    setWsClosed(disconnectProvider(PROVIDER) ? null : WS_CLOSED_MESSAGE)
  }, [disconnectProvider])

  let statusText = 'Not connected'
  if (pending) statusText = entry?.pendingAction === 'disconnect' ? 'Disconnecting…' : 'Checking your key…'
  else if (isConnected) {
    statusText = typeof entry?.modelCount === 'number'
      ? `Connected: ${entry.modelCount} models`
      : 'Connected'
  } else if (entry?.connected == null) statusText = entry?.error ? 'Unavailable' : statusTimedOut ? 'Unknown' : 'Checking…'

  return (
    <section className="settings-section" data-testid="openrouter-connect-section">
      <h3>OpenRouter</h3>
      <p className="settings-hint">
        Use hundreds of models through one OpenRouter key. Paste it here — it is checked
        with OpenRouter first, then stored on this machine (never in config.json) and
        never shown again.
      </p>

      <div data-testid="openrouter-status" role="status">
        Status: {statusText}
      </div>

      {entry?.envOverrides && (
        <p className="settings-hint" data-testid="openrouter-env-note">
          <code>OPENROUTER_API_KEY</code> is set in the daemon&apos;s environment and takes
          precedence over a key saved here. That variable cannot be removed from the dashboard.
        </p>
      )}

      {entry?.warning && (
        <p className="settings-hint" data-testid="openrouter-warning" style={{ color: 'var(--warning-fg)' }}>
          {entry.warning}
        </p>
      )}

      {entry?.error && (
        <p className="settings-hint" role="alert" data-testid="openrouter-error" style={{ color: 'var(--accent-red)' }}>
          {entry.error.message}
        </p>
      )}

      {statusTimedOut && !known && (
        <p className="settings-hint" role="alert" data-testid="openrouter-status-timeout" style={{ color: 'var(--accent-red)' }}>
          Could not get the OpenRouter status from this daemon
        </p>
      )}

      {wsClosed && (
        <p className="settings-hint" role="alert" data-testid="openrouter-ws-closed" style={{ color: 'var(--accent-red)' }}>
          {wsClosed}
        </p>
      )}

      <div className="settings-field">
        <label htmlFor="openrouter-key-input">{isConnected ? 'Replace OpenRouter key' : 'OpenRouter API key'}</label>
        <input
          id="openrouter-key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-or-…"
          value={value}
          disabled={pending}
          onChange={(e) => setValue(e.target.value)}
          style={{ minHeight: 44 }}
          data-testid="openrouter-key-input"
        />
      </div>
      <div className="settings-field">
        <button
          type="button"
          onClick={handleConnect}
          disabled={pending || value.trim().length === 0}
          style={MIN_TAP}
          data-testid="openrouter-connect-button"
        >
          {pending && entry?.pendingAction === 'connect' ? 'Connecting…' : isConnected ? 'Replace key' : 'Connect'}
        </button>
        {isConnected && (
          <button
            type="button"
            onClick={handleDisconnect}
            disabled={pending}
            style={MIN_TAP}
            data-testid="openrouter-disconnect-button"
          >
            Disconnect
          </button>
        )}
      </div>

      <p className="settings-hint" data-testid="openrouter-next-step">
        Then start a session with the OpenRouter provider and pick a model from the model picker.
      </p>
    </section>
  )
}
