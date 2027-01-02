// StartupDisplay (#5368 slice b) — extracted from server-cli.js's startCliServer.
//
// Owns the CLI headless-mode connection display: the QR render + manual
// connect block + `writeConnectionInfo` side-car (displayQr), the
// ephemeral-pairing-URL builder (buildPairingUrl), the current-URL/mode display
// state shared across modes (tunnel / external / LAN), and the QR re-render
// listeners that fire when the pairing id auto-refreshes or the API token
// rotates.
//
// The tunnel-lifecycle code (still inline in startCliServer; slice c) drives
// this object: it sets `currentWsUrl` / `currentTunnelMode` and calls
// `displayQr()` at each mode's success point. displayQr deliberately does NOT
// mutate the current-URL state — the call sites do, because the tunnel path
// must set `currentWsUrl` EARLY (before the first displayQr) so a
// `tunnel_recovered` event arriving mid-startup has a value to diff against.
//
// Constructor-injection seams (pairingManager / tokenManager / apiToken /
// showToken / logger) make the QR/connection-info rendering unit-testable with
// fakes + captured console output — impossible while it was a closure inside the
// god function.

import QRCode from 'qrcode'
import { createChildDiscovery, WRITE_RETRY_MS } from '../discovery-publisher.js'
import { CONNECTION_LIVENESS_UNVERIFIED, readConnectionState, writeConnectionInfo as defaultWriteConnectionInfo } from '../connection-info.js'

// #2339: the one token-masking helper, shared with supervisor.js and covered by
// mask-token.test.js. A token of eight characters or fewer is masked completely:
// showing four characters at each end would show all of it.
export const SHORT_TOKEN_MASK = '********'
export function maskToken(token) {
  if (!token) return ''
  if (token.length <= 8) return SHORT_TOKEN_MASK
  return `${token.slice(0, 4)}...${token.slice(-4)}`
}

/**
 * A URL as written to output that is not an interactive terminal: scheme, host,
 * port and path only. Userinfo, query and fragment are dropped (an
 * operator-supplied URL can carry credentials in any of them). Unparseable input
 * is not written at all.
 */
export function urlForNonTerminal(raw) {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return '(URL not shown)'
  }
}

/**
 * Has the supervisor told this child, for this run, that ITS stdout is an
 * interactive terminal? The supervisor always sets or clears
 * CHROXY_SUPERVISOR_STDOUT_TTY itself (never inherited), and the child must have
 * the supervisor's IPC channel; CHROXY_SUPERVISED alone proves nothing.
 */
export function supervisorReportsTerminal(env = process.env, hasIpc = typeof process.send === 'function') {
  return env.CHROXY_SUPERVISED === '1' && env.CHROXY_SUPERVISOR_STDOUT_TTY === '1' && hasIpc === true
}

// Written instead of a connect QR when stdout is not an interactive terminal
// (an installed service's stdout is a log file). Names the CLI command that
// prints a typeable pairing code and the dashboard form that takes it.
export const NON_TERMINAL_PAIRING_NOTE =
  'QR code not shown (output is not a terminal). To pair a device, run `chroxy pair-code` on this machine and enter the code under "Have a code?" in the dashboard.'

export class StartupDisplay {
  /**
   * @param {{
   *   pairingManager: ({ setWsUrl: Function, currentPairingUrl: string, refresh: Function, on: Function } | null),
   *   tokenManager: ({ on: Function } | null),
   *   apiToken: string,
   *   showToken: boolean,
   *   logger: { info: Function, warn: Function },
   *   writeConnectionInfo?: Function,
   *   supervised?: boolean,
   *   supervisorTerminal?: boolean,
   *   isTerminal?: () => boolean,
   *   port?: number,
   *   writeRetryMs?: number,
   * }} deps
   *   `writeConnectionInfo` is an optional injection seam (defaults to the real
   *   side-car writer) so tests can capture it without touching ~/.chroxy.
   *   `supervised`: running as the supervisor's child. Its stdout is a pipe that
   *   the supervisor re-logs, and the supervisor owns the connect display, so no
   *   QR is rendered. Discovery goes to the parent over IPC.
   *   `supervisorTerminal`: the supervisor reported that its own stdout is an
   *   interactive terminal ({@link supervisorReportsTerminal}); it then prints the
   *   child's --show-token lines raw to that terminal only.
   *   `isTerminal`: is this process's stdout an interactive terminal (defaults to
   *   `process.stdout.isTTY`). The full token is written only when this is true
   *   or `supervisorTerminal` is; URLs are written in full only when this is true.
   */
  constructor({ pairingManager, tokenManager, apiToken, showToken, logger, writeConnectionInfo, supervised, supervisorTerminal, isTerminal, port, writeRetryMs = WRITE_RETRY_MS }) {
    this._pairingManager = pairingManager || null
    this._tokenManager = tokenManager || null
    this._apiToken = apiToken
    this._port = port
    this._showToken = !!showToken
    this._log = logger
    this._supervised = !!supervised
    this._discovery = this._supervised && typeof process.send === 'function' ? createChildDiscovery() : null
    if (this._discovery) process.once('disconnect', () => this._discovery.close())
    this._writeConnectionInfo = writeConnectionInfo || this._discovery?.publish || defaultWriteConnectionInfo
    this._writeRetryMs = writeRetryMs
    this._writeRetryTimer = null
    this._writeFailed = false
    this._supervisorTerminal = supervisorTerminal === true
    this._isTerminal = typeof isTerminal === 'function' ? isTerminal : () => process.stdout.isTTY === true
    this._pairingNoteShown = false

    // Current WebSocket URL + mode label, tracked across all modes (tunnel,
    // external, LAN). Set by the mode branches in startCliServer and read by the
    // re-render listeners below.
    this._currentWsUrl = null
    this._currentTunnelMode = 'none'
  }

  discoveryReady() { return this._discovery?.ready() }

  get currentWsUrl() { return this._currentWsUrl }
  set currentWsUrl(v) { this._currentWsUrl = v }
  get currentTunnelMode() { return this._currentTunnelMode }
  set currentTunnelMode(v) { this._currentTunnelMode = v }

  /**
   * Build the QR connection URL using the ephemeral pairing id (never the
   * permanent token). Returns null when pairing is disabled (no-auth).
   */
  buildPairingUrl(wsUrlStr) {
    if (!this._pairingManager) return null
    this._pairingManager.setWsUrl(wsUrlStr)
    return this._pairingManager.currentPairingUrl
  }

  /**
   * Render the QR code + manual-connect block to the console and write the
   * connection-info side-car. Pure presentation: does NOT mutate
   * currentWsUrl/currentTunnelMode (the caller sets those — see class header).
   */
  async displayQr(wsUrlStr, httpUrlStr, modeLabel) {
    const apiToken = this._tokenManager?.currentToken ?? this._apiToken
    const pairingUrl = this.buildPairingUrl(wsUrlStr)
    if (pairingUrl) {
      // The QR encodes the pairing id; the --show-token lines carry the API token;
      // an operator-supplied URL can carry credentials. None of them is written to
      // a non-terminal stdout (see the constructor notes). A showToken loaded from
      // the config file is held to the same rule as the flag.
      const terminal = this._isTerminal()
      const showQr = terminal && !this._supervised
      const revealToken = this._showToken && (terminal || this._supervisorTerminal)
      const shownWsUrl = terminal ? wsUrlStr : urlForNonTerminal(wsUrlStr)
      const shownHttpUrl = httpUrlStr && (terminal ? httpUrlStr : urlForNonTerminal(httpUrlStr))
      console.log(`\n[✓] Server ready! (CLI headless mode, ${modeLabel})\n`)
      if (showQr) {
        console.log('📱 Scan this QR code with the Chroxy app:\n')
        const qrText = await QRCode.toString(pairingUrl, { type: 'terminal', small: true })
        process.stdout.write(qrText)
        console.log(`\nOr connect manually:`)
      } else {
        // Once per process: the pairing id refreshes often and would repeat it.
        if (!this._supervised && !this._pairingNoteShown) {
          console.log(NON_TERMINAL_PAIRING_NOTE)
          this._pairingNoteShown = true
        }
        console.log(`\nConnect manually:`)
      }
      const displayToken = revealToken ? apiToken : maskToken(apiToken)
      console.log(`   URL:   ${shownWsUrl}`)
      console.log(`   Token: ${displayToken}`)
      if (shownHttpUrl) {
        if (revealToken) {
          console.log(`   Dashboard: ${shownHttpUrl}/dashboard?token=${apiToken}`)
        } else if (this._showToken) {
          console.log(`   Dashboard: ${shownHttpUrl}/dashboard (full URL not shown: output is not a terminal)`)
        } else {
          console.log(`   Dashboard: ${shownHttpUrl}/dashboard (use --show-token to see full URL)`)
        }
      }
    }

    this._saveConnectionInfo({
      wsUrl: wsUrlStr,
      httpUrl: httpUrlStr,
      port: this._port || Number(new URL(wsUrlStr).port) || (wsUrlStr.startsWith('wss:') ? 443 : 80),
      apiToken,
      connectionUrl: pairingUrl || `chroxy://${wsUrlStr.replace(/^wss?:\/\//, '')}?token=${apiToken}`,
      tunnelMode: modeLabel,
      startedAt: new Date().toISOString(),
      pid: process.pid,
    })
  }

  // The server keeps serving when the file cannot be written (a full disk, or on
  // Windows a reader holding it open). The write is retried until it succeeds.
  _saveConnectionInfo(info) {
    clearTimeout(this._writeRetryTimer)
    try {
      this._writeConnectionInfo(info)
      this._writeFailed = false
    } catch (err) {
      if (!this._writeFailed) this._log.warn(`Could not save the connection details; trying again: ${err?.message || err}`)
      this._writeFailed = true
      this._scheduleWriteRetry(info)
    }
  }

  _scheduleWriteRetry(info) {
    this._writeRetryTimer = setTimeout(() => {
      const { info: record, reason } = readConnectionState()
      // Another running server has published in the meantime: its record stays.
      if (record && record.pid !== info.pid) return
      // It may still be running: look again later.
      if (reason === CONNECTION_LIVENESS_UNVERIFIED) this._scheduleWriteRetry(info)
      else this._saveConnectionInfo(info)
    }, this._writeRetryMs)
    this._writeRetryTimer.unref?.()
  }

  /**
   * Wire the QR re-render listeners: redraw the terminal QR when the pairing id
   * auto-refreshes (keeps it scannable) and when the API token rotates. Call
   * once after the mode branches have set the initial currentWsUrl.
   */
  wireReRenderListeners() {
    // Re-render QR code when pairing auto-refreshes (keeps terminal QR scannable)
    if (this._pairingManager) {
      this._pairingManager.on('pairing_refreshed', async () => {
        if (!this._currentWsUrl) return
        const httpBase = this._currentWsUrl.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://')
        await this.displayQr(this._currentWsUrl, httpBase, this._currentTunnelMode)
        this._log.info('QR code refreshed with new pairing ID.')
      })
    }

    // Regenerate QR code and update connection info when token rotates
    if (this._tokenManager) {
      this._tokenManager.on('token_rotated', async () => {
        if (!this._currentWsUrl) return // no-auth or localhost-only — no QR to update

        // Refresh pairing ID when token rotates (old session tokens remain valid).
        // The pairing_refreshed listener handles QR re-render; only call displayQr
        // directly when pairingManager is absent (no pairing_refreshed will fire).
        if (this._pairingManager) {
          this._pairingManager.refresh()
        } else {
          const httpBase = this._currentWsUrl.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://')
          await this.displayQr(this._currentWsUrl, httpBase, this._currentTunnelMode)
        }
        this._log.info('API token rotated. QR code updated.')
      })
    }
  }
}
