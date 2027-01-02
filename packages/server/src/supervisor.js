import { execFileWithGitConfigSync } from './git-hardening.js'
import { fork } from 'child_process'
import { isWindows, forceKill, writeFileRestricted } from './platform.js'
import { createServer } from 'http'
import { dirname, resolve, join } from 'path'
import { createInterface } from 'readline'
import { fileURLToPath } from 'url'
import { readFileSync, unlinkSync, existsSync, mkdirSync, lstatSync } from 'fs'
import { EventEmitter } from 'events'
import { createTunnel, parseTunnelArg } from './tunnel/index.js'
import { QUICK_TUNNEL_DNS_SETTLE_MS, waitForTunnel } from './tunnel-check.js'
import { createLogger } from './logger.js'
import QRCode from 'qrcode'
import { DISCOVERY_PROTOCOL, connectionForEndpoint, watchDiscovery } from './discovery-publisher.js'
import { readBoundedFile, readBoundedJson } from './utils/small-file.js'
import { writeConnectionInfo, removeConnectionInfo, getConnectionInfoPath } from './connection-info.js'
import { NON_TERMINAL_PAIRING_NOTE, maskToken, urlForNonTerminal } from './server-cli/startup-display.js'
import { PushManager } from './push.js'
import { configDir, configPath } from './config-dir.js'
import { checkRollbackTarget } from './state-lock-protocol.js'
import { formatStateLockRefusal } from './daemon-exit-codes.js'
import { ISOLATED_GIT_ERROR } from './session-isolation.js'
import { isGitShaRef } from './utils/argv-safety.js'
import { removeChroxySecretsFromEnv } from './utils/spawn-env.js'
import { probeRuntime, formatRuntimeRefusal } from './runtime-preflight.js'
import { API_TOKEN_EXPLICIT, hashApiToken, normalizeReplacedTokenHashes } from './config.js'
import { getTokenStatus, isKeychainAvailable } from './keychain.js'

// #6566: the StartupDisplay connect-block lines that carry the API token —
// `   Token: <token>` and `   Dashboard: …?token=<token>`. Under --show-token the
// supervisor prints these RAW to the operator's terminal instead of letting the
// redacting logger scrub them back to [REDACTED] (the child's stdout is re-logged
// through that logger). Deliberately narrow — only the startup banner, never an
// arbitrary log line that happens to mention a token. Exported for the test.
export function isConnectBlockTokenLine(line) {
  return /^\s*Token:\s/.test(line) || /Dashboard:\s.*\?token=/.test(line)
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'))
const SUPERVISOR_VERSION = packageJson.version
function defaultPidFile() {
  return configPath('supervisor.pid')
}

const DRAIN_TIMEOUT = 30000
const PUBLISH_RETRY_MS = 5000
const RESTART_BACKOFFS = [2000, 2000, 3000, 3000, 5000, 5000, 8000, 8000, 10000, 10000]
const DEPLOY_STABLE_MS = 60000
const NO_EARLIER_VERSION = "There is no earlier working version to go back to. Chroxy keeps trying to start this one. If it doesn't recover, deploy a fixed version."
const MAX_DEPLOY_FAILURES = 3
const MAX_STANDBY_EADDRINUSE_RETRIES = 20
const STANDBY_EADDRINUSE_RETRY_DELAY_MS = 500

/**
 * Supervisor process: owns the tunnel, restarts the server child on crash.
 *
 * Architecture:
 *   [supervisor]           (long-lived)
 *     ├── cloudflared      (managed by TunnelManager)
 *     └── server-cli.js    (child — restarted on crash, tunnel=none)
 *
 * The child server runs with CHROXY_SUPERVISED=1 and tunnel=none since the
 * supervisor owns the tunnel. During child restart, the supervisor binds the
 * port to serve a health check that returns {"status":"restarting"}.
 */
const gitTimedOut = (err) => err?.code === 'ETIMEDOUT' || err?.cause?.code === 'ETIMEDOUT'

/** A fixed reason for a failed git call. Git's and Node's own text can quote config values; Chroxy's refusal can't. */
function gitFailureReason(err) {
  if (err?.message?.startsWith(ISOLATED_GIT_ERROR)) return err.message
  if (gitTimedOut(err)) return 'git took too long'
  const failure = err?.cause ?? err
  if (failure?.code === 'ENOENT') return 'git was not found'
  const stderr = String(failure?.stderr ?? '')
  if (/not a git repository/i.test(stderr)) return 'this folder is not a git repository'
  if (/dubious ownership/i.test(stderr)) return 'git does not trust the owner of this folder'
  if (/would be overwritten by checkout/i.test(stderr)) return 'changed files in this folder are in the way'
  if (failure?.code) return String(failure.code)
  return Number.isInteger(failure?.status) ? `git exited with ${failure.status}` : 'git could not be used here'
}

export class Supervisor extends EventEmitter {
  constructor(config) {
    super()
    this.config = config
    this._port = config.port || parseInt(process.env.PORT || '8765', 10)
    this._tokenExplicit = config[API_TOKEN_EXPLICIT] ?? !!(config.apiToken || process.env.API_TOKEN)
    this._explicitApiToken = this._tokenExplicit ? (config.apiToken || process.env.API_TOKEN) : null
    this._savedTokenAtStart = this._readSavedToken()
    this._hasStartupToken = !!(this._explicitApiToken || config.apiToken || this._savedTokenAtStart.value)
    this._childHasRun = false
    this._reportedToken = null
    this._shownToken = null
    this._apiToken = null
    this._tunnelMode = config.tunnel || 'quick'
    this._pidFilePath = config.pidFilePath || defaultPidFile()
    this._knownGoodFile = config.knownGoodFile || configPath('known-good-ref')
    this._maxRestarts = (typeof config.maxRestarts === 'number' && config.maxRestarts >= 0)
      ? config.maxRestarts
      : 10

    this._child = null
    this._restartCount = 0
    this._standbyServer = null
    this._standbyRetries = 0
    this._standbyRetryTimer = null
    // #6022: terminal-down state. When the restart budget is exhausted the
    // supervisor flips the standby server into a terminal `status:'down'`
    // response (reason `supervisor_gave_up`) and serves it for a bounded grace
    // window — long enough for a polling client to observe and latch the
    // terminal state — before exiting. Configurable: 0 keeps the prior
    // exit-immediately behaviour; a larger value extends the signal window.
    this._terminalDown = false
    this._terminalDownTimer = null
    this._terminalDownGraceMs =
      (typeof config.terminalDownGraceMs === 'number' && config.terminalDownGraceMs >= 0)
        ? config.terminalDownGraceMs
        : 15000
    this._shuttingDown = false
    this._draining = false
    this._preflighting = false
    this._childReady = false
    this._ownsDiscovery = false
    this._childConnectionInfo = null
    this._legacyDiscoveryWatcher = null
    this._pidPublication = null
    this._publishRetryTimer = null
    this._publishRetryMs = PUBLISH_RETRY_MS
    this._tunnel = null
    this._heartbeatInterval = null
    this._currentWsUrl = null
    // #6641: true while the tunnel is up but not routable — the server runs
    // local/LAN-only and advertises no remote/QR access. Read by the degrade
    // test; a natural gate for a future auto-reverify.
    this._tunnelDegraded = false
    this._signalsRegistered = false
    this._restartScheduledAt = null
    this._restartDelayMs = null
    this._restartTimer = null
    this._log = createLogger('supervisor')

    // Deploy rollback tracking
    this._nodeArgs = [...process.execArgv]
    this._deployAttempt = null
    this._noEarlierVersion = false
    this._rollbackHeads = new Set()
    this._rollbackHeadUnknown = new Set()
    this._startupHeadCapture = this._rememberDeployHead()
    this._pendingDeployHeadCapture = null

    this._metrics = {
      startedAt: Date.now(),
      childStartedAt: null,
      totalRestarts: 0,
      consecutiveRestarts: 0,
      lastExitReason: null,
      lastBackoffMs: 0,
    }

    this._pushStoragePath = config.pushStoragePath || configPath('push-tokens.json')
  }

  _rememberDeployHead(captures = [{}]) {
    try {
      const head = execFileWithGitConfigSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      if (!head) throw new Error('Missing HEAD')
      this._rollbackHeads.add(head)
      for (const capture of captures) this._rollbackHeadUnknown.delete(capture)
    } catch (err) {
      for (const capture of captures) this._rollbackHeadUnknown.add(capture)
      // Only an install that has used `chroxy deploy` can roll back.
      if (!existsSync(this._knownGoodFile)) return captures
      this._log.warn(`Couldn't read the current version from git (${gitFailureReason(err)}). If this keeps happening, rolling back stays off until Chroxy restarts.`)
    }
    return captures
  }

  _publishDiscovery() {
    if (!this._ownsDiscovery || !this._childReady || this._shuttingDown) return
    if (this._legacyDiscoveryWatcher) this._readLegacyDiscovery(this._child)
    const info = this._childConnectionInfo || {}
    this._apiToken = info.apiToken
    if (info.apiToken) this._reportedToken = info.apiToken
    clearTimeout(this._publishRetryTimer)
    this._publishPid()
    // A failed write must not stop the caller: the child is serving either way.
    // The previous record is no longer current, so it goes, and the write is retried.
    try {
      writeConnectionInfo(connectionForEndpoint(info, {
        wsUrl: this._tunnelDegraded ? null : this._currentWsUrl,
        httpUrl: this._tunnelDegraded ? null : this._currentHttpUrl,
        port: this._port,
        tunnelMode: this._modeLabel,
        tunnelDegraded: this._tunnelDegraded,
        startedAt: new Date(this._metrics.startedAt).toISOString(),
        pid: process.pid,
        supervisorRollbackFloor: 1,
      }))
    } catch (err) {
      this._log.error(`Failed to publish connection info: ${err?.message || err}`)
      const removeErr = removeConnectionInfo(process.pid)
      if (removeErr) this._log.error(`Failed to remove the earlier connection info: ${removeErr.message}`)
      this._schedulePublishRetry()
    }
    if (this._apiToken !== this._shownToken) this._showCurrentConnection().catch(err => this._log.error(`Failed to display connection info: ${err?.message || err}`))
  }

  _schedulePublishRetry() {
    clearTimeout(this._publishRetryTimer)
    this._publishRetryTimer = setTimeout(() => {
      const owner = this._discoveryOwner()
      if (owner === 'free') this._publishDiscovery()
      else if (owner === 'unknown') this._schedulePublishRetry()
      // Another process published in the meantime: its files stay.
    }, this._publishRetryMs)
    this._publishRetryTimer.unref?.()
  }

  // 'free' when both files are missing or carry this supervisor's PID.
  _discoveryOwner() {
    const own = String(process.pid)
    const pids = [
      readBoundedFile(this._pidFilePath),
      readBoundedJson(getConnectionInfoPath()),
    ].map((r) => r.state === 'none' ? own : r.state === 'ok' ? String(r.value ? r.value.pid : r.raw.trim()) : null)
    if (pids.some((pid) => pid !== null && pid !== own)) return 'other'
    return pids.includes(null) ? 'unknown' : 'free'
  }

  // Writes the PID file unless the one this supervisor wrote is still in place.
  _publishPid() {
    try {
      if (this._ownsPidFile()) return
      mkdirSync(dirname(this._pidFilePath), { recursive: true })
      writeFileRestricted(this._pidFilePath, String(process.pid))
      this._pidPublication = lstatSync(this._pidFilePath, { bigint: true })
    } catch (err) {
      this._log.error(`Failed to write PID file ${this._pidFilePath}: ${err?.message || err}`)
      this._schedulePublishRetry()
    }
  }

  _ownsPidFile() {
    const ours = this._pidPublication
    if (!ours) return false
    try {
      const record = readBoundedFile(this._pidFilePath)
      const stat = lstatSync(this._pidFilePath, { bigint: true })
      return record.state === 'ok' && record.raw === String(process.pid) &&
        stat.dev === ours.dev && stat.ino === ours.ino && stat.mtimeNs === ours.mtimeNs
    } catch { return false }
  }

  _removeDiscovery() {
    clearTimeout(this._publishRetryTimer)
    removeConnectionInfo(process.pid)
    try {
      if (this._ownsPidFile()) unlinkSync(this._pidFilePath)
    } catch {}
    this._pidPublication = null
  }

  _readLegacyDiscovery(child) {
    if (!this._ownsDiscovery || !child || this._child !== child) return false
    const record = readBoundedJson(getConnectionInfoPath())
    if (record.state !== 'ok' || record.value.pid !== child.pid) return false
    const query = new URLSearchParams(record.value.connectionUrl?.split('?')[1])
    const pairing = new URLSearchParams()
    for (const key of ['pair', 'idk']) {
      if (query.has(key)) pairing.set(key, query.get(key))
    }
    this._childConnectionInfo = {
      ...this._childConnectionInfo,
      apiToken: record.value.apiToken,
      connectionUrl: pairing.has('pair') ? `chroxy://localhost?${pairing}` : null,
    }
    return true
  }

  _readSavedToken() {
    try {
      const cfg = JSON.parse(readFileSync(configPath('config.json'), 'utf-8'))
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { status: 'error' }
      if (cfg.apiToken) return { status: 'found', value: cfg.apiToken, replacedTokenHashes: normalizeReplacedTokenHashes(cfg.replacedTokenHashes) }
    } catch (err) {
      if (err?.code !== 'ENOENT') return { status: 'error' }
    }
    try { return isKeychainAvailable() ? getTokenStatus() : { status: 'unavailable' } } catch { return { status: 'error' } }
  }

  // The explicit token for the next child, or null once a later token was seen.
  _explicitTokenForChild() {
    const explicit = this._explicitApiToken
    if (!this._childHasRun || !explicit) return explicit
    const before = this._savedTokenAtStart
    const saved = this._readSavedToken()
    const explicitHash = hashApiToken(explicit)
    if (saved.replacedTokenHashes?.includes(explicitHash) && !before.replacedTokenHashes?.includes(explicitHash)) {
      this._explicitApiToken = null
      return null
    }
    const unreadable = (status) => status === 'error' || status === 'unavailable'
    if (this._reportedToken && this._reportedToken !== explicit) this._explicitApiToken = null
    // An unchanged unreadable status keeps the explicit token until the child
    // reports a replacement or saved state becomes readable with another token.
    else if (unreadable(saved.status)) return saved.status === before.status ? explicit : null
    else if (saved.value && saved.value !== explicit && (unreadable(before.status) || saved.value !== before.value)) this._explicitApiToken = null
    else if (!saved.value && before.value) return null
    return this._explicitApiToken
  }

  async _showCurrentConnection() {
    if (!this._childReady || !this._apiToken) return
    this._shownToken = this._apiToken
    if (!this._tunnelDegraded && this._currentWsUrl) {
      const connectionUrl = `chroxy://${this._currentWsUrl.replace(/^wss?:\/\//, '')}?token=${this._apiToken}`
      await this._showConnectQr(connectionUrl, '📱 Scan this QR code with the Chroxy app:\n\n')
    }
    process.stdout.write(`   Token: ${maskToken(this._apiToken)}\n`)
  }

  /** Override point: fork a child process */
  _fork(script, args, opts) {
    return fork(script, args, opts)
  }

  /** Override point: create tunnel adapter instance */
  _createTunnel() {
    const tunnelArg = parseTunnelArg(this._tunnelMode)
    if (!tunnelArg) {
      throw new Error('Supervisor requires a tunnel (cannot use tunnel=none)')
    }
    return createTunnel({
      port: this._port,
      mode: tunnelArg.mode,
      tunnelConfig: this.config.tunnelConfig,
      tunnelName: this.config.tunnelName || null,
      tunnelHostname: this.config.tunnelHostname || null,
    })
  }

  /** Override point: wait for tunnel to be routable */
  _waitForTunnel(url, mode = this._tunnelMode) {
    const tunnelArg = parseTunnelArg(mode)
    return waitForTunnel(url, {
      initialDelay: tunnelArg?.mode === 'quick' ? QUICK_TUNNEL_DNS_SETTLE_MS : 0,
    })
  }

  /**
   * #5314 (WP-1.4) — last-resort handler for an uncaught error in the supervisor
   * process. Logs it; stays alive so the child keeps being supervised (killing
   * the supervisor would take down the whole service). Exits only if a shutdown
   * is already underway. Extracted so tests can drive it without real signals.
   */
  _onProcessError(kind, err) {
    // Reflect the actual action: during a deliberate shutdown we exit(1); the
    // rest of the time we stay alive and keep supervising.
    const action = this._shuttingDown ? 'exiting — shutdown in progress' : 'staying alive'
    this._log.error(`Supervisor ${kind} (${action}): ${err?.stack || err}`)
    if (this._shuttingDown) this._exit(1)
  }

  /**
   * #5314 (WP-1.4) — single cleanup path for a boot failure that occurs after
   * cloudflared has started but before the child is forked. Stops cloudflared so
   * it doesn't leak as an orphan, then exits(1). Best-effort stop — we're exiting
   * regardless.
   */
  async _failBoot(err) {
    this._log.error(`Supervisor boot failed before the child started: ${err?.message || err}`)
    try {
      await this._tunnel.stop()
    } catch (stopErr) {
      this._log.error(`Failed to stop cloudflared after boot failure: ${stopErr?.message || stopErr}`)
    }
    this._exit(1)
  }

  /** Override point: exit the process */
  _exit(code) {
    process.exit(code)
  }

  /** Override point: send a push notification */
  async _sendPushNotification(category, title, body) {
    // Create a fresh PushManager each time to reload tokens from disk.
    // The child process writes tokens after clients connect, so the supervisor
    // must re-read the file to pick up any tokens registered since startup.
    //
    // #5430: plumb the `notifications.discord` config block through, mirroring
    // server-cli.js — otherwise the Discord sink runs with default botName/
    // colors/throttle and a supervisor-emitted embed update ("Chroxy server is
    // down") looks different from every other update. The statePath default
    // matches the child server's so both processes converge on the same
    // status message; the sink persists that state atomically (temp+rename).
    //
    // prefsPath mirrors server-cli.js too: without it the per-send manager
    // falls back to default prefs, so supervisor-sent notifications would
    // ignore the operator's category mutes / quiet hours (both sinks gate on
    // prefs) while the child server honors them. Read-only here — the
    // supervisor never calls setPrefs/registerToken — and fresh-per-send
    // picks up prefs the child persisted after startup, same as the tokens.
    const push = new PushManager({
      storagePath: this._pushStoragePath,
      prefsPath: configPath('notification-prefs.json'),
      discord: {
        statePath: configPath('discord-webhook-state.json'),
        ...(this.config.notifications?.discord || {}),
      },
    })
    try {
      await push.send(category, title, body)
    } finally {
      // #5413: release sink resources (the Discord heartbeat interval) —
      // these per-send managers are short-lived by design, and without the
      // destroy a configured Discord sink would leak one live interval per
      // supervisor notification.
      push.destroy()
    }
  }

  /** Override point: display QR code */
  async _displayQr(url) {
    const qrText = await QRCode.toString(url, { type: 'terminal', small: true })
    process.stdout.write(qrText)
  }

  /** Override point: is stdout an interactive terminal? */
  _stdoutIsTerminal() {
    return process.stdout.isTTY === true
  }

  /** A URL in full on a terminal; scheme, host, port and path only otherwise. */
  _urlForStdout(url) {
    return this._stdoutIsTerminal() ? url : urlForNonTerminal(url)
  }

  /**
   * Show the connect QR only on an interactive terminal. The QR encodes the
   * primary token, and an installed service's stdout is a log file under the
   * config directory, so there a one-line pointer to `chroxy pair-code` is
   * written instead. Returns whether the QR was shown. The URL and masked token
   * lines around it stay: the URL is the bare tunnel host, with no token.
   */
  async _showConnectQr(connectionUrl, heading) {
    if (!this._stdoutIsTerminal()) {
      process.stdout.write(`${NON_TERMINAL_PAIRING_NOTE}\n`)
      return false
    }
    process.stdout.write(heading)
    await this._displayQr(connectionUrl)
    return true
  }

  /** Override point: register process signal handlers */
  _registerSignals() {
    if (this._signalsRegistered) return
    this._signalsRegistered = true

    if (!isWindows) {
      // Windows does not support SIGUSR2 — deploy restart is not available
      process.on('SIGUSR2', () => {
        if (this._draining || this._preflighting) {
          this._log.info('SIGUSR2 received during runtime check or drain, ignoring')
          return
        }
        if (!this._childReady) {
          this._log.info('SIGUSR2 received but child not ready yet, ignoring')
          return
        }
        this._log.info('SIGUSR2 received (deploy restart)')
        this.restartChild()
      })
    }

    process.on('SIGINT', () => this.shutdown('SIGINT'))
    process.on('SIGTERM', () => this.shutdown('SIGTERM'))

    // #5314 (WP-1.4) — the supervisor had no uncaughtException/unhandledRejection
    // handler, so a stray fault (e.g. the routine tunnel-DNS-settle rejection from
    // an async tunnel_recovered handler) silently killed the supervisor and
    // orphaned the child. Its job is uptime: log loudly and KEEP SUPERVISING.
    // Only let the process exit if we're already in a deliberate shutdown.
    process.on('uncaughtException', (err) => this._onProcessError('uncaughtException', err))
    process.on('unhandledRejection', (err) => this._onProcessError('unhandledRejection', err))
  }

  async start() {
    if (!this._hasStartupToken) {
      process.stderr.write('[!] No API token configured. Run \'chroxy init\' first.\n')
      this._exit(1)
      return
    }

    // Only an explicit launch token may be forwarded to the child.
    removeChroxySecretsFromEnv()

    const bannerText = `Chroxy Supervisor v${SUPERVISOR_VERSION}`
    const padded = bannerText.padEnd(36)
    process.stdout.write('\n')
    process.stdout.write('╔════════════════════════════════════════╗\n')
    process.stdout.write(`║   ${padded} ║\n`)
    process.stdout.write('╚════════════════════════════════════════╝\n')
    process.stdout.write('\n')

    // 1. Start the tunnel (supervisor owns it)
    this._tunnel = this._createTunnel()

    const { wsUrl, httpUrl } = await this._tunnel.start()
    this._currentWsUrl = wsUrl
    this._currentHttpUrl = httpUrl

    // Compute modeLabel early so tunnel_recovered handler can reference it
    const tunnelArg = parseTunnelArg(this._tunnelMode)
    this._modeLabel = tunnelArg ? `cloudflare:${tunnelArg.mode}` : this._tunnelMode

    this._tunnel.on('tunnel_recovered', async ({ httpUrl: newHttpUrl, wsUrl: newWsUrl, attempt }) => {
      // #5314 (WP-1.4) — this is an ASYNC event listener; an unhandled rejection
      // here (waitForTunnel throws on a routine DNS-settle failure) would crash
      // the supervisor. Contain it: log and let the next tunnel_recovered retry.
      try {
        this._log.info(`Tunnel recovered after ${attempt} attempt(s)`)
        const changed = newWsUrl !== this._currentWsUrl || this._tunnelDegraded
        if (changed) {
          this._currentWsUrl = newWsUrl
          this._currentHttpUrl = newHttpUrl
          this._tunnelDegraded = true
        }
        await this._waitForTunnel(newHttpUrl)
        if (!changed) return
        this._tunnelDegraded = false
        this._publishDiscovery()
        process.stdout.write('\nNew tunnel URL:\n\n')
        // Without a ready child there is nothing to show yet; its next ready shows the new URL.
        if (!this._childReady) this._shownToken = null
        await this._showCurrentConnection()
        process.stdout.write(`\n   URL:   ${this._urlForStdout(newWsUrl)}\n`)
        process.stdout.write('\n')
      } catch (err) {
        this._log.error(`tunnel_recovered handler failed (will retry on next recovery): ${err?.message || err}`)
      }
    })

    this._tunnel.on('tunnel_failed', ({ message }) => {
      this._log.error(message)
    })

    // 2. Wait for the tunnel to be routable. #6641 — a not-yet-routable tunnel
    // must NOT abort the whole daemon. The default `chroxy start` used to
    // exit(1) here whenever a warming quick-tunnel edge answered with a status
    // outside {502,530} (e.g. a bare 404 during route propagation), taking down
    // local + LAN access with it. Instead, degrade to local/LAN: start the
    // child anyway so the server is usable right now.
    //
    // Degraded mode does NOT auto-recover to remote: `tunnel_recovered` only
    // fires when the cloudflared PROCESS flaps (tunnel/base.js), not when an
    // alive-but-unroutable tunnel finishes propagating, and there is no
    // routability re-poll. So we advertise NO remote/QR access and tell the
    // operator to restart (or use --tunnel named) once the tunnel is routable,
    // rather than promising a QR that would never appear. (An auto re-verify in
    // degraded mode is a possible follow-up — see #6641.)
    //
    // #5314 (WP-1.4) note: on the SIGINT/SIGTERM path the no-orphan guarantee
    // still holds — shutdown() stops the tunnel and the supervised child
    // together. (The crash-loop give-up path, _serveTerminalDown(), does not
    // stop the tunnel — a pre-existing gap, not introduced here.) A
    // NON-routability error (an unexpected throw) still takes the old
    // stop-cloudflared-then-exit cleanup path via _failBoot().
    let tunnelRoutable = true
    try {
      await this._waitForTunnel(httpUrl)
    } catch (err) {
      if (err?.code !== 'TUNNEL_NOT_ROUTABLE') {
        await this._failBoot(err)
        return
      }
      tunnelRoutable = false
      this._tunnelDegraded = true
      this._log.warn(
        'Tunnel not routable — starting in local/LAN mode; remote access is ' +
        'unavailable. Restart once your network/tunnel is ready, or use ' +
        `--tunnel named for a stable URL. ${err.message}`
      )
    }

    // 3. Display connection info. The QR is shown ONLY for a routable
    // tunnel — a QR to a not-yet-routable endpoint just hangs the app (the exact
    // failure #6641 addresses), so in degraded mode we advertise local/LAN only.
    // A throw in this block (QR encode / disk write) still routes to _failBoot().
    try {
      if (tunnelRoutable) {
        // 3a. Display connection info
        this._log.info(`${this._modeLabel} ready`)
        process.stdout.write('\nConnect manually:\n')
        process.stdout.write(`   URL:   ${this._urlForStdout(wsUrl)}\n`)
        const dashboardBase = httpUrl || `http://localhost:${this._port}`
        process.stdout.write(`   Dashboard: ${this._urlForStdout(dashboardBase).replace(/\/+$/, '')}/dashboard\n`)
        process.stdout.write('\n')
      } else {
        // 3a. Degraded: local/LAN only, no QR to a dead endpoint, and no false
        // promise of auto-recovery (#6641 review).
        process.stdout.write('\n⚠️  Tunnel not routable — serving on local/LAN only (no remote/QR access).\n')
        process.stdout.write(`   Dashboard: http://localhost:${this._port}/dashboard\n`)
        process.stdout.write(`   LAN:       http://<this-machine-ip>:${this._port}/dashboard\n`)
        process.stdout.write('   For remote (phone) access, restart once the tunnel is routable, or use --tunnel named.\n\n')
      }
    } catch (err) {
      await this._failBoot(err)
      return
    }

    // 5. Start the first child
    this.startChild()

    // 6. Periodic heartbeat
    this._heartbeatInterval = setInterval(() => {
      if (!this._child || this._shuttingDown) return
      const childUptime = this._metrics.childStartedAt ? Math.round((Date.now() - this._metrics.childStartedAt) / 1000) : 0
      const totalUptime = Math.round((Date.now() - this._metrics.startedAt) / 1000)
      this._log.info(`Heartbeat: uptime=${totalUptime}s, childUptime=${childUptime}s, totalRestarts=${this._metrics.totalRestarts}`)
    }, 5 * 60 * 1000)
    this._heartbeatInterval.unref()

    // 7. Register signal handlers
    this._registerSignals()
  }

  startChild() {
    if (this._shuttingDown) return

    // Defensive: cancel any pending crash-backoff restart so two startChild()
    // calls can't fork two children. A child crash schedules
    // `_restartTimer = setTimeout(startChild, backoff)`; if a restartChild()
    // lands during that backoff window its `!this._child` branch calls
    // startChild() immediately — without this, the still-pending backoff timer
    // would later fire a SECOND startChild() and orphan the first child. The
    // SIGUSR2 `_childReady` guard makes the race rare, but a direct/extra caller
    // would otherwise double-fork. Clearing an already-fired timer is a no-op,
    // so the normal timer-driven restart path is unaffected.
    if (this._restartTimer) {
      clearTimeout(this._restartTimer)
      this._restartTimer = null
    }

    // Free the port BEFORE forking the replacement child. After a crash the
    // exit handler starts a standby health server bound to `this._port`; if it
    // is still listening when the new child forks, the child's own `listen()`
    // fails with EADDRINUSE and it exits before sending `ready` — so the
    // `_stopStandbyServer()` on `ready` (below) never runs, the standby stays
    // up, and every restart attempt hits the same EADDRINUSE until the restart
    // cap, silently bricking the daemon on the first crash. Stopping standby
    // here (idempotent when none is running, e.g. the first start) guarantees
    // the port is available for the child to bind. `close()` releases the
    // listening socket; the standby has no keep-alive clients to drain.
    this._stopStandbyServer()

    this._legacyDiscoveryWatcher?.()
    this._legacyDiscoveryWatcher = null

    const childScript = resolve(__dirname, 'server-cli-child.js')
    const childEnv = {
      ...process.env,
      CHROXY_SUPERVISED: '1',
      CHROXY_DISCOVERY_PROTOCOL: DISCOVERY_PROTOCOL,
      CHROXY_TUNNEL: 'none',
    }

    delete childEnv.API_TOKEN
    // A later saved token replaces the explicit one; the child reads it itself.
    const explicitToken = this._explicitTokenForChild()
    if (explicitToken) childEnv.API_TOKEN = explicitToken
    childEnv.CHROXY_TOKEN_EXPLICIT = this._tokenExplicit ? '1' : '0'
    if (this.config.port) childEnv.PORT = String(this.config.port)
    if (this.config.cwd) childEnv.CHROXY_CWD = this.config.cwd
    if (this.config.model) childEnv.CHROXY_MODEL = this.config.model
    // --show-token reveals the token only on an interactive terminal: otherwise
    // the child is not asked for it (an inherited setting is dropped too).
    if (this.config.showToken && this._stdoutIsTerminal()) childEnv.CHROXY_SHOW_TOKEN = '1'
    else delete childEnv.CHROXY_SHOW_TOKEN
    // Tell the child, for this run, whether this process's stdout is a terminal.
    // Always set here, never inherited: the child reveals a token only on its own
    // terminal or when this says '1'.
    childEnv.CHROXY_SUPERVISOR_STDOUT_TTY = this._stdoutIsTerminal() ? '1' : '0'
    this._log.info(`Starting server child (attempt ${this._restartCount + 1})`)
    this._metrics.childStartedAt = Date.now()
    const headCaptures = this._rememberDeployHead()
    if (!this._childHasRun) headCaptures.push(...this._startupHeadCapture)
    if (this._pendingDeployHeadCapture) headCaptures.push(...this._pendingDeployHeadCapture)
    this._pendingDeployHeadCapture = null

    this._child = this._fork(childScript, [], {
      env: childEnv,
      execArgv: this._nodeArgs,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    })
    this._childHasRun = true

    const child = this._child
    const deployAttempt = this._deployAttempt
    this._childConnectionInfo = null
    this._apiToken = null
    let stdoutRl, stderrRl
    if (this._child.stdout) {
      stdoutRl = createInterface({ input: this._child.stdout })
      stdoutRl.on('line', (line) => {
        // #6566: honour --show-token through the supervisor pipe. The child prints
        // the real token in the connect-block when --show-token is set, but the
        // logger's secret-redaction scrubs it on the way to the terminal. When the
        // operator explicitly asked to see it, print those lines RAW to the
        // terminal and log a REDACTED copy to the FILE only (toConsole:false), so
        // the token reaches the operator's terminal but never lands on disk. When
        // stdout is not a terminal the line takes the redacting path below.
        if (this.config.showToken && isConnectBlockTokenLine(line) && this._stdoutIsTerminal()) {
          process.stdout.write(`${line}\n`)
          this._log.info(`[child:out] ${line}`, { toConsole: false })
          return
        }
        this._log.info(`[child:out] ${line}`)
      })
    }
    if (this._child.stderr) {
      stderrRl = createInterface({ input: this._child.stderr })
      stderrRl.on('line', (line) => {
        this._log.error(`[child:err] ${line}`)
      })
    }

    this._child.on('message', (msg) => {
      // Also read from a child that has just exited: its queued messages can arrive after 'exit'.
      if (msg.type === 'startup_token_replacing') this._explicitApiToken = null
      if (this._child !== child || this._shuttingDown) return
      if (msg.type === 'connection_info') {
        this._childConnectionInfo = msg.info
        this._publishDiscovery()
      }
      if (msg.type === 'ready') {
        // Retry only this child's captures, once. Older unresolved captures still bind.
        if (headCaptures.some(capture => this._rollbackHeadUnknown.has(capture))) this._rememberDeployHead(headCaptures)
        headCaptures.length = 0
        this._log.info('Server child is ready')
        this._childReady = true
        this._ownsDiscovery = true
        if (msg.connectionInfo) this._childConnectionInfo = msg.connectionInfo
        if (msg.discoveryProtocol !== DISCOVERY_PROTOCOL) {
          this._readLegacyDiscovery(child)
          this._legacyDiscoveryWatcher?.()
          // The legacy bridge repairs discovery after the child's write.
          this._legacyDiscoveryWatcher = watchDiscovery(() => {
            if (this._readLegacyDiscovery(child)) this._publishDiscovery()
          })
        }
        this._publishDiscovery()
        this._restartCount = 0
        this._restartScheduledAt = null
        this._restartDelayMs = null
        this._metrics.consecutiveRestarts = 0
        this._stopStandbyServer()
        this.emit('child_ready')

        if (deployAttempt && this._deployAttempt === deployAttempt) {
          clearTimeout(deployAttempt.stableTimer)
          deployAttempt.stableTimer = setTimeout(() => {
            if (this._child !== child || this._deployAttempt !== deployAttempt) return
            this._deployAttempt = null
            this._log.info('Deploy child stayed ready for 60s, clearing validation')
          }, DEPLOY_STABLE_MS)
        }
      }

      if (msg.type === 'drain_complete') {
        this._log.info('Child drain complete, sending SIGTERM')
        this._draining = false
        try { this._child.kill('SIGTERM') } catch {}
      }
    })

    this._child.on('exit', (code, signal) => {
      // Use a non-async outer listener with a guarded inner async IIFE so that
      // any uncaught throw in the handler is logged rather than becoming an
      // unhandled promise rejection (EventEmitter does not observe returned promises).
      void (async () => {
        if (this._child !== child) return
        const wasReady = this._childReady
        this._ownsDiscovery = false
        this._apiToken = null
        this._legacyDiscoveryWatcher?.()
        this._legacyDiscoveryWatcher = null
        clearTimeout(this._publishRetryTimer)
        // The PID file stays: this supervisor is still running.
        removeConnectionInfo(process.pid)
        stdoutRl?.close()
        stderrRl?.close()
        if (deployAttempt) {
          clearTimeout(deployAttempt.stableTimer)
          deployAttempt.stableTimer = null
        }
        const childUptimeMs = this._metrics.childStartedAt ? Date.now() - this._metrics.childStartedAt : 0
        this._child = null
        this._childReady = false
        // A child that dies mid-drain never sends drain_complete. Its drain is over
        // either way, and a stale flag would refuse every later restart request.
        this._draining = false
        if (this._shuttingDown) return

        this._log.info(`Server child exited (code ${code}, signal ${signal})`)
        if (!wasReady && !signal) {
          const message = formatStateLockRefusal(code, configDir())
          if (message) {
            this._shuttingDown = true
            this._log.error(message)
            this._stopStandbyServer()
            try { await this._tunnel?.stop() } finally {
              this._removeDiscovery()
              this._exit(code)
            }
            return
          }
        }
        this._restartCount++
        this._metrics.totalRestarts++
        this._metrics.consecutiveRestarts = this._restartCount
        this._metrics.lastExitReason = { code, signal }
        this._metrics.childStartedAt = null
        this.emit('child_exit', { code, signal })

        // Deploy crash detection
        if (deployAttempt && this._deployAttempt === deployAttempt) {
          deployAttempt.failures++
          this._log.error(`Deploy crash detected (${deployAttempt.failures}/${deployAttempt.noEarlierVersion ? this._maxRestarts : MAX_DEPLOY_FAILURES}) — child lasted ${Math.round(childUptimeMs / 1000)}s`)

          if (deployAttempt.failures >= MAX_DEPLOY_FAILURES && !deployAttempt.noEarlierVersion) {
            this._log.error('Max deploy failures reached, attempting rollback')
            if (this._rollbackToKnownGood()) {
              this._deployAttempt = null
              this._restartCount = 0
              this._startStandbyServer()
              this._restartScheduledAt = Date.now()
              this._restartDelayMs = 2000
              this._restartTimer = setTimeout(() => this.startChild(), 2000)
              return
            }
            if (!this._noEarlierVersion) {
              this._log.error('Rollback failed — exiting to prevent crash loop')
              this._removeDiscovery()
              this._exit(1)
              return
            }
            // Nothing to go back to: keep starting this version up to the restart limit.
            deployAttempt.noEarlierVersion = true
          }
        }

        // A child that reports ready resets _restartCount, so a deployed version that
        // never stays up is counted by its own failures.
        const deployFailures = this._deployAttempt?.noEarlierVersion ? this._deployAttempt.failures : 0
        if (Math.max(this._restartCount, deployFailures) > this._maxRestarts) {
          this._log.error(`Max restarts (${this._maxRestarts}) exceeded, giving up`)
          this.emit('max_restarts_exceeded')
          try {
            // Cap the push wait at 5s so a slow network cannot delay process exit
            // meaningfully. The notification is best-effort.
            const pushTimeout = new Promise((_, reject) =>
              setTimeout(() => reject(new Error('push notification timed out')), 5000)
            )
            await Promise.race([
              this._sendPushNotification(
                'activity_error',
                'Chroxy server is down',
                'Maximum restart attempts exceeded. Restart the Chroxy daemon.',
              ),
              pushTimeout,
            ])
          } catch (pushErr) {
            this._log.error(`Failed to send push notification on supervisor exit: ${pushErr.message}`)
          }
          // #6022: serve a terminal-down signal before exiting. The crash-looping
          // child is dead, so there is no live WS path to broadcast a final
          // shutdown through (the "dead-child problem"). Instead the supervisor —
          // which still owns the port and the tunnel — flips the standby server
          // into a terminal `status:'down'` response and serves it for a bounded
          // grace window. A reconnecting client (local or remote, via the tunnel)
          // polling /health during that window sees an explicit terminal-down
          // status and can latch its "server appears down" state, instead of
          // reconnect-looping forever once the port goes silent. After the grace
          // window the supervisor exits(1) as before — freeing the port and
          // preserving any outer launchd/KeepAlive recovery semantics.
          this._serveTerminalDown()
          return
        }

        // Start standby health check server while child is down
        this._startStandbyServer()

        const delay = RESTART_BACKOFFS[Math.min(this._restartCount - 1, RESTART_BACKOFFS.length - 1)]
        this._metrics.lastBackoffMs = delay
        this._restartScheduledAt = Date.now()
        this._restartDelayMs = delay
        this._log.info(`Child ran for ${Math.round(childUptimeMs / 1000)}s | total restarts: ${this._metrics.totalRestarts} | next backoff: ${delay}ms`)
        this._restartTimer = setTimeout(() => this.startChild(), delay)
      })().catch((err) => this._log.error(`Unexpected error in child exit handler: ${err.message}`))
    })

    this._child.on('error', (err) => {
      this._log.error(`Child process error: ${err.message}`)
    })
  }

  /**
   * While the child is down, serve {"status":"restarting"} on the port
   * so the app knows the server is coming back (not permanently dead).
   */
  _startStandbyServer() {
    if (this._standbyServer) return

    if (this._standbyRetries >= MAX_STANDBY_EADDRINUSE_RETRIES) {
      this._log.error(`Standby server: giving up after ${MAX_STANDBY_EADDRINUSE_RETRIES} EADDRINUSE retries`)
      // Reset so future restart cycles can attempt standby again
      this._standbyRetries = 0
      return
    }

    this._standbyServer = createServer((req, res) => {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
        // #6022: terminal-down — the restart budget is exhausted and the
        // supervisor is about to exit. Report an explicit, non-transient down
        // status so a polling client distinguishes "gave up" from the
        // recoverable "restarting" state (and from a silent port = asleep).
        if (this._terminalDown) {
          // 200 (not 503) deliberately: the client health probe discards the
          // body on a non-2xx response (`if (!res.ok) throw`) and keys off the
          // `status` field — exactly as it does for the 200 `status:'restarting'`
          // signal. A 503 would make this terminal-down body invisible to the
          // reconnect ladder (#6023). The `status:'down'` field is the
          // discriminator; selection still keys off `status:'ok'`, so a 'down'
          // box is never mistaken for a healthy one.
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            status: 'down',
            reason: 'supervisor_gave_up',
            fatal: true,
            metrics: {
              supervisorUptimeS: Math.round((Date.now() - this._metrics.startedAt) / 1000),
              totalRestarts: this._metrics.totalRestarts,
              consecutiveRestarts: this._metrics.consecutiveRestarts,
              lastExitReason: this._metrics.lastExitReason,
              lastBackoffMs: this._metrics.lastBackoffMs,
            },
          }))
          return
        }
        // Calculate restart ETA: remaining backoff time + estimated child startup (~5s)
        // Uses actual scheduled time to account for elapsed wait since the restart was queued
        const STARTUP_ESTIMATE = 5000
        let restartEtaMs
        if (this._restartScheduledAt && this._restartDelayMs != null) {
          const elapsed = Date.now() - this._restartScheduledAt
          const remaining = Math.max(0, this._restartDelayMs - elapsed)
          restartEtaMs = remaining + STARTUP_ESTIMATE
        } else {
          // Fallback: estimate from backoff schedule (first request before tracking is set)
          const backoffIdx = Math.min(this._restartCount - 1, RESTART_BACKOFFS.length - 1)
          const nextBackoff = backoffIdx >= 0 ? RESTART_BACKOFFS[backoffIdx] : 2000
          restartEtaMs = nextBackoff + STARTUP_ESTIMATE
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          status: 'restarting',
          restartEtaMs,
          metrics: {
            supervisorUptimeS: Math.round((Date.now() - this._metrics.startedAt) / 1000),
            totalRestarts: this._metrics.totalRestarts,
            consecutiveRestarts: this._metrics.consecutiveRestarts,
            lastExitReason: this._metrics.lastExitReason,
            lastBackoffMs: this._metrics.lastBackoffMs,
          },
        }))
        return
      }
      res.writeHead(503)
      res.end()
    })

    this._standbyServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        this._standbyRetries++
        this._standbyRetryTimer = setTimeout(() => {
          this._standbyRetryTimer = null
          if (this._standbyServer) {
            this._standbyServer.close()
            this._standbyServer = null
            this._startStandbyServer()
          }
        }, STANDBY_EADDRINUSE_RETRY_DELAY_MS)
        return
      }
      this._log.error(`Standby server error: ${err.message}`)
    })

    this._standbyServer.listen(this._port, () => {
      this._standbyRetries = 0
      this._log.info(`Standby health check server on port ${this._port}`)
    })
  }

  _stopStandbyServer() {
    if (this._standbyRetryTimer) {
      clearTimeout(this._standbyRetryTimer)
      this._standbyRetryTimer = null
    }
    if (this._standbyServer) {
      this._standbyServer.close()
      this._standbyServer = null
    }
  }

  /**
   * #6022 — the restart budget is exhausted. Bind the port (reusing the standby
   * server, now in terminal-down mode) to serve an explicit
   * `status:'down' reason:'supervisor_gave_up'` health response, hold it for the
   * configured grace window so a polling client can observe and latch the
   * terminal state, then exit(1). A grace of 0 preserves the prior
   * exit-immediately behaviour (the terminal server is started and torn down on
   * the next tick).
   */
  _serveTerminalDown() {
    // Idempotent: the give-up branch is single-call by construction (the child
    // is dead and not respawned), but guard defensively against a future caller.
    if (this._terminalDown) return
    this._terminalDown = true
    // Reuse the standby server machinery (incl. its EADDRINUSE retry) — the
    // crash-looped child is dead, so the port is normally free. The handler
    // serves the terminal-down body while `_terminalDown` is set.
    this._startStandbyServer()
    this._terminalDownTimer = setTimeout(() => {
      this._terminalDownTimer = null
      this._stopStandbyServer()
      this._removeDiscovery()
      this._exit(1)
    }, this._terminalDownGraceMs)
    // Do NOT unref: this timer is the supervisor's last responsibility — the
    // process must stay alive serving the terminal-down status until it fires.
  }

  /**
   * Graceful restart: drain the child, wait for completion, then restart.
   * Used by the deploy command via SIGUSR2.
   */
  async restartChild() {
    if (this._draining || this._preflighting || this._shuttingDown) {
      this._log.info('Restart requested during runtime check, drain or shutdown, ignoring')
      return
    }
    if (!this._child) {
      this._log.info('Restart requested but no child running, starting fresh')
      this.startChild()
      return
    }

    const child = this._child
    this._preflighting = true
    try {
      this._probeAbort = new AbortController()
      const report = await (this._preflight ?? (() => (this._runtimeProbe = probeRuntime({
        exe: process.execPath, keeper: join(__dirname, 'state-keeper.js'), nodeOptions: process.env.NODE_OPTIONS, nodeArgs: this._nodeArgs, signal: this._probeAbort.signal,
      }))))()
      if (this._shuttingDown || this._child !== child) return
      if (!report.ok) {
        this._log.error(formatRuntimeRefusal(report, 'supervisor'))
        return
      }
    } catch (error) {
      if (!this._shuttingDown && this._child === child) {
        this._log.error(formatRuntimeRefusal({
          ok: false, code: 'unexpected', exe: process.execPath, detail: error.message,
        }, 'supervisor'))
      }
      return
    } finally {
      this._preflighting = false
      this._runtimeProbe = null
      this._probeAbort = null
    }

    this._pendingDeployHeadCapture = [...(this._pendingDeployHeadCapture ?? []), ...this._rememberDeployHead()]
    clearTimeout(this._deployAttempt?.stableTimer)
    this._deployAttempt = { failures: 0, stableTimer: null }
    this._draining = true
    this._log.info('Graceful restart: sending drain to child')
    this._child.send({ type: 'drain', timeout: DRAIN_TIMEOUT })

    const drainTimer = setTimeout(() => {
      if (this._draining && this._child) {
        this._log.info(`Drain timeout (${DRAIN_TIMEOUT}ms), force-killing child`)
        this._draining = false
        try { this._child.kill('SIGTERM') } catch {}
      }
    }, DRAIN_TIMEOUT)
    // #6043: fire-and-forget drain safety net — never gate process exit on it.
    // The supervisor stays alive via its own listening handles during a drain;
    // this timer is only the fallback SIGTERM if the child ignores drain.
    if (typeof drainTimer.unref === 'function') drainTimer.unref()

    if (this._child) {
      this._child.once('exit', () => clearTimeout(drainTimer))
    }
  }

  /**
   * Rollback to the last known-good git commit.
   *
   * Hardened against Adversary A9 (2026-04-11 audit): an attacker who
   * holds a session-capable WS token could previously create a
   * session with cwd=~/.chroxy, call `write_file` on `known-good-ref`
   * with an arbitrary git SHA, and wait for a crash-loop restart to
   * trigger the rollback — at which point the supervisor would check
   * out whatever commit the attacker chose (potentially an older,
   * exploitable version of the server).
   *
   * Two layers of defense now close this:
   *
   * 1. `validateCwdAllowed` refuses a session cwd inside the config/state
   *    root, so the attacker can't reach `known-good-ref` via `write_file`.
   *    Two checks back that: `~/.chroxy` is in FORBIDDEN_HOME_SUBDIRS by
   *    name, AND the resolved `configDir()` is denied outright. The second
   *    is what keeps this true once CHROXY_CONFIG_DIR relocates the root
   *    (#7052) — the name-based set alone would then be guarding an empty
   *    directory while the real one sat open.
   *
   * 2. This function validates that the ref resolves to the SAME
   *    commit as an existing `known-good-*` git tag. The tag is
   *    written by `chroxy deploy` immediately before the ref file, is
   *    never updated from the WS handlers, and lives in the git
   *    object database (not the filesystem). Even if layer 1 were
   *    bypassed, the attacker would need to also create a matching
   *    git tag — which requires filesystem access to `.git/refs/tags`
   *    or a local git invocation, both of which already imply full
   *    machine compromise.
   */
  _rollbackToKnownGood() {
    this._noEarlierVersion = false
    if (!existsSync(this._knownGoodFile)) {
      this._noEarlierVersion = true
      this._log.error(NO_EARLIER_VERSION)
      return false
    }

    try {
      const ref = readFileSync(this._knownGoodFile, 'utf-8').trim()
      // SHA-1 git commits are 40 hex chars; accept short SHAs
      // ≥ 7 chars to match historical behavior but require
      // hex-only content. Rejects arbitrary branch names, refspecs,
      // option flags (-rf, --help), etc.
      //
      // #7296: `chroxy deploy` reads the SAME file into a `git diff` argv, so
      // the predicate moved to utils/argv-safety.js and both call sites share
      // it. A second transcription of this regex is the drift this prevents.
      if (!isGitShaRef(ref)) {
        this._log.error(`Invalid known-good ref format: "${ref.slice(0, 64)}"`)
        return false
      }

      const repoRoot = execFileWithGitConfigSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf-8', timeout: 5000 }).trim()
      if (!repoRoot) {
        this._log.error('Failed to determine git repository root, cannot rollback')
        return false
      }

      // A9 defense: require the ref to match a `known-good-*` tag's
      // commit. This guarantees the ref was written by `chroxy deploy`
      // and not by a compromised WS handler — deploy creates the tag
      // before writing the ref file.
      let refFullSha
      try {
        refFullSha = execFileWithGitConfigSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf-8', timeout: 5000, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      } catch (err) {
        if (gitTimedOut(err)) throw err
        this._log.error(`Known-good ref "${ref}" does not resolve to a git commit; refusing rollback`)
        return false
      }

      const knownGoodTags = execFileWithGitConfigSync('git', ['tag', '--list', 'known-good-*'], { encoding: 'utf-8', timeout: 5000, cwd: repoRoot }).trim()
      const tags = knownGoodTags ? knownGoodTags.split('\n').filter(Boolean) : []
      let matched = false
      for (const tag of tags) {
        try {
          const tagSha = execFileWithGitConfigSync('git', ['rev-parse', '--verify', `${tag}^{commit}`], { encoding: 'utf-8', timeout: 5000, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
          if (tagSha === refFullSha) {
            matched = true
            break
          }
        } catch (err) {
          if (gitTimedOut(err)) throw err
          // Skip unresolvable tags — real known-good tags always resolve
        }
      }
      if (!matched) {
        this._log.error(`Known-good ref "${ref.slice(0, 8)}" does not match any known-good-* tag; refusing rollback (possible A9 poisoning attempt)`)
        return false
      }

      const git = (args) => execFileWithGitConfigSync('git', args, { encoding: 'utf-8', timeout: 5000, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
      const floor = this._rollbackHeadUnknown.size
        ? { ok: false, reason: 'cannot-tell' }
        : [...this._rollbackHeads].map(fromSha => checkRollbackTarget({ fromSha, toSha: refFullSha, git })).find(result => !result.ok)
      if (floor) {
        this._log.error(floor.reason === 'cannot-tell'
          ? `Can't roll back: git could not confirm that the earlier version is compatible. Chroxy stays on the current version. Check git in ${repoRoot}, then restart Chroxy or deploy a fixed version.`
          : "Can't roll back: the earlier version can't safely use this data folder. Deploy a fixed version instead.")
        return false
      }

      const head = execFileWithGitConfigSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf-8', timeout: 5000, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      if (head === refFullSha) {
        this._noEarlierVersion = true
        this._log.error(NO_EARLIER_VERSION)
        return false
      }

      let originalBranch = 'unknown'
      try {
        originalBranch = execFileWithGitConfigSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf-8', timeout: 5000, cwd: repoRoot }).trim()
      } catch {}

      this._log.info(`Rolling back to known-good commit: ${ref.slice(0, 8)}`)
      execFileWithGitConfigSync('git', ['checkout', ref], { stdio: 'pipe', cwd: repoRoot })
      const recoverHint = originalBranch && originalBranch !== 'HEAD'
        ? `git checkout ${originalBranch}`
        : 'git reflog  # find your previous HEAD and git checkout <ref>'
      this._log.info(`Rollback successful. To recover: ${recoverHint}`)
      return true
    } catch (err) {
      this._log.error(`Rollback failed: ${gitFailureReason(err)}`)
      return false
    }
  }

  async shutdown(signal) {
    if (this._shuttingDown) return
    this._shuttingDown = true
    this._probeAbort?.abort()
    if (this._runtimeProbe) await this._runtimeProbe.catch(() => {})
    if (this._heartbeatInterval) clearInterval(this._heartbeatInterval)
    if (this._restartTimer) clearTimeout(this._restartTimer)
    clearTimeout(this._deployAttempt?.stableTimer)
    // #6022: a SIGINT/SIGTERM during the terminal-down grace window pre-empts it
    // — drop the pending exit(1) timer; the shutdown path below exits(0) cleanly.
    if (this._terminalDownTimer) { clearTimeout(this._terminalDownTimer); this._terminalDownTimer = null }
    this._log.info(`${signal} received, shutting down...`)

    this._ownsDiscovery = false
    this._legacyDiscoveryWatcher?.()
    this._legacyDiscoveryWatcher = null
    this._removeDiscovery()

    this._stopStandbyServer()

    if (this._child) {
      const childRef = this._child
      childRef.send({ type: 'shutdown' })
      const forceKillTimer = setTimeout(() => {
        this._log.info('Force-killing child after 5s timeout')
        try { forceKill(childRef) } catch {}
      }, 5000)
      // #6043: fire-and-forget shutdown safety net — never gate process exit on
      // it. During shutdown the supervisor is held alive by the awaited
      // tunnel.stop() and remaining handles; the goal of this path is exit, so
      // if the loop is otherwise idle the process should exit, not be pinned for
      // 5s. The child is in this process group and is reaped on full exit.
      if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref()

      childRef.once('exit', () => clearTimeout(forceKillTimer))

      // Register the exit-driven _exit(0) call BEFORE awaiting the tunnel so
      // it is in place even if the child exits while the tunnel is stopping.
      // The 5s force-kill above ensures the child eventually exits even if it
      // ignores the shutdown message, so this listener always fires.
      childRef.once('exit', () => this._exit(0))

      if (this._tunnel) {
        await this._tunnel.stop()
      }
    } else {
      if (this._tunnel) {
        await this._tunnel.stop()
      }
      this._exit(0)
    }
  }
}

/**
 * Backward-compatible wrapper: create and start a Supervisor.
 */
export async function startSupervisor(config) {
  const supervisor = new Supervisor(config)
  await supervisor.start()
}
