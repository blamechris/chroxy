/**
 * Child process entry point for supervised mode.
 *
 * Spawned by supervisor.js via fork(). Runs the CLI server with tunnel=none
 * (supervisor owns the tunnel) and sends IPC messages back.
 *
 * IPC messages sent:
 *   { type: 'ready', discoveryProtocol, connectionInfo } — WsServer is listening
 *   { type: 'connection_info', info } — Current discovery metadata (IPC only)
 *   { type: 'drain_complete' } — All sessions idle, state serialized
 *
 * IPC messages received:
 *   { type: 'shutdown' }       — Immediate graceful shutdown
 *   { type: 'drain', timeout } — Drain in-flight work, serialize state, then ack
 */
import { exitAfterPreviewCleanup } from './server-cli/preview-shutdown.js'
import { awaitFinalStateWrite, FINAL_STATE_WRITE_TIMEOUT_MS, CRASH_STATE_WRITE_TIMEOUT_MS } from './server-cli/final-state-write.js'
import { existsSync, readFileSync } from 'fs'
import { isEntryPoint } from './utils/is-entry-point.js'
import { API_TOKEN_EXPLICIT, mergeConfig } from './config.js'
import { createLogger } from './logger.js'
import { configDir, configPath } from './config-dir.js'
import { StateLockRefusal } from './state-owner.js'
import { formatStateLockRefusal } from './daemon-exit-codes.js'

const log = createLogger('child')

function configFile() {
  return configPath('config.json')
}

/**
 * Re-read and merge config for each supervised child start. Exported so tests
 * can exercise the same restart-time path without booting a listener.
 *
 * @param {string} [path]
 * @returns {object}
 */
export function loadChildConfig(path = configFile()) {
  let fileConfig = {}
  if (existsSync(path)) {
    fileConfig = JSON.parse(readFileSync(path, 'utf-8'))
  }
  const config = mergeConfig({
    fileConfig,
    configFilePath: path,
    // An explicit forwarded token has already been chosen by the supervisor.
    cliOverrides: process.env.CHROXY_TOKEN_EXPLICIT === '1' ? { apiToken: process.env.API_TOKEN } : {},
    defaults: {
      port: 8765,
      noAuth: false,
    },
  })
  // New supervisors distinguish an explicit launch from a saved-state restart.
  if (process.env.CHROXY_TOKEN_EXPLICIT !== undefined) {
    return Object.defineProperty({ ...config }, API_TOKEN_EXPLICIT, {
      value: process.env.CHROXY_TOKEN_EXPLICIT === '1',
    })
  }
  return config
}

// Module-level references for drain handler access
let _sessionManager = null
let _wsServer = null

// Guards the flush/exit sequence so a crash arriving during an IPC shutdown
// (or vice-versa) doesn't double-run it.
let _shuttingDown = false
let _exitCode = 0
let _crashExitPending = false

/**
 * Wait for the one final snapshot before closing sockets and exiting.
 *
 * Exported (no process.exit) so it can be unit-tested with fakes. #5308 / WP-0.2.
 *
 * @param {object|null} sessionManager
 * @param {object|null} wsServer
 * @param {string} reason — broadcastShutdown reason ('shutdown' | 'crash')
 * @param {object} [logger]
 */
export async function flushAndDestroy(sessionManager, wsServer, reason, logger = log) {
  try { if (wsServer) wsServer.broadcastShutdown(reason, 0) } catch {}
  await awaitFinalStateWrite(sessionManager, {
    timeoutMs: reason === 'crash' ? CRASH_STATE_WRITE_TIMEOUT_MS : FINAL_STATE_WRITE_TIMEOUT_MS,
    log: logger,
  })
  try {
    if (wsServer) wsServer.close()
  } catch (err) {
    logger.error(`Failed to close WsServer during ${reason}: ${err?.stack || err}`)
  }
}

// Flush state, then exit. Idempotent via _shuttingDown. The 100ms defer lets the
// broadcastShutdown frame + socket close flush before the process goes away.
async function gracefulExit(code, reason) {
  _exitCode = Math.max(_exitCode, code)
  if (reason === 'crash') {
    if (_crashExitPending) return
    _crashExitPending = true
  }
  if (_shuttingDown) {
    if (reason !== 'crash') return
    // Reuse the existing final request with the shorter crash wait.
    await awaitFinalStateWrite(_sessionManager, { timeoutMs: CRASH_STATE_WRITE_TIMEOUT_MS, log })
    exitAfterPreviewCleanup(_wsServer, { exit: () => process.exit(_exitCode), ceilingMs: 1000, log })
    return
  }
  _shuttingDown = true
  await flushAndDestroy(_sessionManager, _wsServer, reason, log)
  // 100ms defer lets the broadcastShutdown frame + socket close flush first.
  exitAfterPreviewCleanup(_wsServer, { exit: () => process.exit(_exitCode), ceilingMs: 1000, log })
}

async function main() {
  // Load config (same as cli.js start command)
  const config = loadChildConfig()

  // Force tunnel=none — supervisor owns the tunnel
  config.tunnel = 'none'

  // Set environment variables for backward compatibility
  if (config.apiToken) process.env.API_TOKEN = config.apiToken
  if (config.port) process.env.PORT = String(config.port)

  const { startCliServer } = await import('./server-cli.js')
  const refs = await startCliServer(config)

  // Capture references for drain handler
  if (refs) {
    _sessionManager = refs.sessionManager || null
    _wsServer = refs.wsServer || null
  }

  // Notify supervisor that we're ready
  if (process.send) {
    process.send({ type: 'ready', ...refs?.startupDisplay?.discoveryReady() })
  }
}

/**
 * Handle drain request from supervisor.
 * 1. Broadcast server_shutdown to connected clients (reason + ETA)
 * 2. Set draining flag on WsServer (reject new input)
 * 3. Wait for all sessions to idle
 * 4. Await the final state write and destroy sessions
 * 5. Send drain_complete back to supervisor
 */
export async function handleDrain(timeout, {
  sessionManager = _sessionManager,
  wsServer = _wsServer,
  send = process.send?.bind(process),
} = {}) {
  log.info(`Drain requested (timeout: ${timeout}ms)`)

  // Broadcast structured shutdown event before draining
  // ETA: drain timeout (~30s) + ~5s for child startup
  if (wsServer) {
    wsServer.broadcastShutdown('restart', timeout + 5000)
    wsServer.setDraining(true)
  }

  // Wait for busy sessions to idle
  if (sessionManager) {
    const deadline = Date.now() + timeout - FINAL_STATE_WRITE_TIMEOUT_MS - 500
    while (!sessionManager.allIdle() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500))
    }

    if (!sessionManager.allIdle()) {
      log.warn('Drain timeout reached with sessions still busy, proceeding anyway')
    }

    await awaitFinalStateWrite(sessionManager, { log })
  }

  // Ack drain complete
  if (send) send({ type: 'drain_complete' })
}

// Only wire process-global handlers + run main() when this file is the forked
// entry point. When imported (e.g. unit tests of flushAndDestroy) these side
// effects must NOT fire — registering crash handlers or starting the server on
// import would corrupt the test runner. #5308 / WP-0.2.
// Shared helper: a symlinked invocation path made every hand-rolled
// version of this comparison read false (#7213).
const isModuleEntryPoint = isEntryPoint(import.meta.url)

if (isModuleEntryPoint) {
  // Listen for IPC messages from supervisor
  if (process.send) {
    process.on('message', async (msg) => {
      if (msg.type === 'shutdown') {
        // #5308 (WP-0.2) — the supervisor's stop path sends this IPC and only
        // escalates to an OS SIGTERM at the 5s force-kill fallback, so the
        // child's OS-signal flush handler never runs first. A bare process.exit(0)
        // here therefore lost ALL session state on every supervised stop/restart
        // (the #3697 data-loss class on the supervised hot path). Flush first.
        log.info('Shutdown requested by supervisor')
        gracefulExit(0, 'shutdown')
        return
      }

      if (msg.type === 'drain') {
        const timeout = msg.timeout || 30000
        await handleDrain(timeout)
      }
    })
  }

  // Crash and requested shutdown both use the single final write.
  process.on('uncaughtException', (err) => {
    log.error(`Uncaught exception: ${err?.stack || err}`)
    gracefulExit(1, 'crash')
  })

  process.on('unhandledRejection', (err) => {
    log.error(`Unhandled rejection: ${err?.stack || err}`)
    gracefulExit(1, 'crash')
  })

  main().catch((err) => {
    if (err instanceof StateLockRefusal) {
      log.error(formatStateLockRefusal(err.exitCode, configDir()))
      process.exit(err.exitCode)
    }
    log.error(`Fatal error: ${err?.stack || err}`)
    process.exit(1)
  })
}
