/**
 * Shared CLI utilities and option definitions.
 *
 * Dependency root for all CLI command modules — provides shared options,
 * config loading, and helper functions.
 */
import { existsSync, readFileSync } from 'fs'
import readline from 'readline'
import { validateConfig, mergeConfig, isFatalConfigWarning, DEFAULT_MAX_PAYLOAD_BYTES, resolveBinaryProvenanceMode, isBinarySignatureGateEnabled } from '../config.js'
import { configDir, configPath } from '../config-dir.js'
import { runProviderPreflight, buildBinaryProvenanceOptions } from '../utils/preflight.js'
import { BinaryProvenanceLedger } from '../binary-provenance-trust.js'

// Re-exported so CLI command modules keep importing their paths from one place.
export { configDir }

/** `<config dir>/config.json`, resolved per call so CHROXY_CONFIG_DIR is honored (#7052). */
export function configFile() {
  return configPath('config.json')
}

/**
 * Read a config file for an opt-in binary-provenance gate. Shared by every
 * CLI subcommand that gates a spawn but has no `SessionManager` instance to
 * read the gate's mode/signature-gate flags off of — `chroxy resume`
 * (#8061/#8065) and `chroxy tunnel setup` (#8066) both call this rather than
 * each keeping its own copy, so "how do we read the gate config file" is
 * defined once.
 *
 * A MISSING file (`ENOENT`) returns `{}` — gates default off, matching every
 * other soft config reader in this CLI (`worktree-gc-cmd.js`,
 * `schedule-cmd.js`). An EXISTING file that can't be read or parsed THROWS
 * instead — #8065 review S3: the prior soft-everything behaviour turned a
 * hand-edited config.json with a trailing comma into a silently ungated
 * resume, while `chroxy start` refuses to boot at all on that exact same
 * file (this module's own config validation). Misreading THIS file has
 * security consequences the worktree-gc/schedule precedent (repos, discovery
 * root) does not, so it does not get the same "soft" treatment.
 *
 * @param {string} configPath
 * @returns {object}
 */
export function readGateConfig(configPath) {
  let bytes
  try {
    bytes = readFileSync(configPath, 'utf-8')
  } catch (err) {
    if (err?.code === 'ENOENT') return {}
    throw gateConfigUnreadable(configPath, err)
  }
  try {
    return JSON.parse(bytes)
  } catch (err) {
    throw gateConfigUnreadable(configPath, err)
  }
}

function gateConfigUnreadable(configPath, cause) {
  const err = new Error(`cannot read ${configPath} to determine binaryProvenance mode (${cause.message})`)
  err.code = 'GATE_CONFIG_UNREADABLE'
  return err
}

/**
 * Resolve AND verify a CLI-invoked binary through the opt-in provenance gate,
 * for a standalone CLI subcommand with no daemon `SessionManager` instance to
 * read `_binaryProvenanceMode` / `_binarySignatureGate` / `binaryProvenanceLedger`
 * off of (#8061/#8065's `chroxy resume`, #8066's `chroxy tunnel setup`, and any
 * future CLI writer of this shape).
 *
 * #8076 review S2: `resolveVerifiedClaudeBinary` (session-cmd.js) and
 * `resolveVerifiedCloudflaredBinary` (tunnel-cmd.js) were a line-for-line copy
 * of this exact sequence — read config → mode → signatureGate → gateIsOn →
 * lazy ledger → `buildBinaryProvenanceOptions` → preflight → throw
 * `PROVIDER_BINARY_UNVERIFIED` — with only the `ProviderClass` default and the
 * error's provider label differing. Extracted here so a change to the
 * sequence (e.g. #8073's ledger-writer rework) lands once, not twice.
 *
 * @param {object} [deps] - test seams; production callers supply their own
 *   `ProviderClass` default and usually nothing else.
 * @param {string} [deps.configPath] - defaults to `configFile()`.
 * @param {Function} [deps.readConfig] - defaults to `readGateConfig(configPath)`.
 * @param {object} [deps.ledger] - defaults to a lazily-opened, default-path
 *   ledger; pass one explicitly to override, including `null`.
 * @param {Function} [deps.preflight] - defaults to `runProviderPreflight`.
 * @param {object} deps.ProviderClass - REQUIRED; the preflight-shaped class
 *   (or stand-in) to verify.
 * @param {string} [deps.providerLabel] - used in the `PROVIDER_BINARY_UNVERIFIED`
 *   error message; falls back to `ProviderClass.displayLabel` /
 *   `ProviderClass.name` / `'the requested provider'`.
 * @returns {string} the verified, spawnable absolute path.
 * @throws {Error} whatever `preflight` throws, or `PROVIDER_BINARY_UNVERIFIED`
 *   when it resolves no path at all.
 */
export function resolveVerifiedCliBinary({
  configPath = configFile(),
  readConfig = () => readGateConfig(configPath),
  ledger: ledgerOverride,
  preflight = runProviderPreflight,
  ProviderClass,
  providerLabel,
} = {}) {
  const config = readConfig()
  const mode = resolveBinaryProvenanceMode(config)
  const signatureGate = isBinarySignatureGateEnabled(config)
  const gateIsOn = mode !== 'off' || signatureGate === true
  const ledger = ledgerOverride !== undefined
    ? ledgerOverride
    : (gateIsOn ? new BinaryProvenanceLedger() : null)
  const provenance = buildBinaryProvenanceOptions({ mode, signatureGate, ledger })
  const result = preflight(ProviderClass, { provenance })
  if (!result.binaryPath) {
    const label = providerLabel || ProviderClass.displayLabel || ProviderClass.name || 'the requested provider'
    const err = new Error(`Could not verify a spawnable binary for provider "${label}".`)
    err.code = 'PROVIDER_BINARY_UNVERIFIED'
    throw err
  }
  return result.binaryPath
}

/**
 * Interactive prompt helper
 */
export function prompt(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

/**
 * Add shared server options to a Commander command.
 * Used by both `start` and `dev` commands.
 */
export function addServerOptions(cmd) {
  return cmd
    .option('-c, --config <path>', 'Path to config file', configFile())
    .option('--host <address>', 'Bind address (default: 0.0.0.0; use 127.0.0.1 for loopback-only). Auth stays enabled.')
    .option('--cwd <path>', 'Working directory for Claude')
    .option('--model <model>', 'Model to use')
    .option('--allowed-tools <tools>', 'Comma-separated tools to auto-approve')
    .option('--max-restarts <count>', 'Max supervisor restart attempts before exit (default: 10)')
    .option('--tunnel <mode>', 'Tunnel: quick (default), named, none, or provider:mode (e.g., cloudflare:named)')
    .option('--tunnel-name <name>', 'Named tunnel name (requires cloudflared login)')
    .option('--tunnel-hostname <host>', 'Named tunnel hostname (e.g., chroxy.example.com)')
    .option('--legacy-cli', 'Use legacy CLI process mode instead of Agent SDK')
    .option('--provider <name>', 'Session provider to use (e.g. claude-sdk, claude-cli)')
    .option('--max-messages <count>', 'Max messages retained per session (FIFO eviction, default: 1000)')
    // #7011 — interpolated, never hand-copied: Commander gets no defaultValue for
    // this option, so --help is the only place the default is advertised, and a
    // literal here drifted 10x from the WsServer fallback.
    .option('--max-payload <bytes>', `WebSocket max message size in bytes (default: ${DEFAULT_MAX_PAYLOAD_BYTES})`)
    .option('--max-tool-input <bytes>', 'Maximum tool input size in bytes (default: 262144)')
    .option('--session-timeout <duration>', 'Idle session timeout (e.g. 2h, 30m). Disabled by default')
    .option('--cost-budget <dollars>', 'Per-session cost budget in dollars (e.g., 5.00)')
    .option('--log-format <format>', 'Log output format: text (default) or json')
    .option('--dangerously-skip-permissions', 'TUI provider only: spawn claude with --dangerously-skip-permissions and disable chroxy permission gating (mirrors `chroxy resume` flag)')
    .option('-v, --verbose', 'Show detailed config sources and validation info')
    .option('--environments', 'Enable environment isolation providers (e.g. docker)')
    .option('--environment-backend <backend>', 'Environment backend: docker (default), k8s, or rancher')
}

/**
 * Parse extra overrides from common CLI option values.
 */
export function parseExtraOverrides(options) {
  const extra = {}
  if (options.maxMessages !== undefined) {
    const parsed = parseInt(options.maxMessages, 10)
    extra.maxMessages = Number.isNaN(parsed) ? options.maxMessages : parsed
  }
  if (options.maxPayload !== undefined) {
    const parsed = parseInt(options.maxPayload, 10)
    extra.maxPayload = Number.isNaN(parsed) ? options.maxPayload : parsed
  }
  if (options.maxToolInput !== undefined) {
    const parsed = parseInt(options.maxToolInput, 10)
    extra.maxToolInput = Number.isNaN(parsed) ? options.maxToolInput : parsed
  }
  if (options.costBudget !== undefined) {
    const parsed = parseFloat(options.costBudget)
    extra.costBudget = Number.isNaN(parsed) ? options.costBudget : parsed
  }
  if (options.sessionTimeout !== undefined) extra.sessionTimeout = options.sessionTimeout
  return extra
}

/**
 * Defaults `chroxy start` merges under flag > env > config file. Shared with
 * `resolveConfiguredPort` so `chroxy doctor` cannot drift from the port `start` binds.
 */
export const SERVER_CONFIG_DEFAULTS = Object.freeze({
  port: 8765,
  noAuth: false,
})

/**
 * #8233: the port `chroxy start` would bind, for `chroxy doctor` to probe.
 *
 * Runs the SAME mergeConfig + defaults as loadAndMergeConfig (flag > env > config
 * file > 8765), reading the file named by `-c/--config` (default: the
 * CHROXY_CONFIG_DIR-aware config.json). Unlike `start`, a missing or unparseable
 * config is not fatal here: doctor must still run on an uninitialised host. The
 * file's own problems are surfaced by runDoctorChecks, which reads the SAME path
 * (passed as `configFilePath`) and reports a Config row.
 *
 * A resolved port that is not an integer in 1-65535 (e.g. `"abc"`, which listen()
 * would treat as a pipe path) is returned as `problem` instead of being probed.
 *
 * @param {{ config?: string, port?: string|number }} options - Commander options
 * @returns {{ port: number, problem: string|null }}
 */
export function resolveConfiguredPort(options = {}) {
  const path = options.config ?? configFile()
  let fileConfig = {}
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fileConfig = parsed
    }
  } catch {
    fileConfig = {}
  }
  const cliOverrides = {}
  const flagPort = options.port !== undefined ? parseInt(options.port, 10) : NaN
  if (!Number.isNaN(flagPort)) cliOverrides.port = flagPort
  const { port } = mergeConfig({ fileConfig, cliOverrides, defaults: SERVER_CONFIG_DEFAULTS })
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      port: SERVER_CONFIG_DEFAULTS.port,
      problem: `invalid port ${JSON.stringify(port)} (must be an integer 1-65535)`,
    }
  }
  return { port, problem: null }
}

/**
 * Load config file, build CLI overrides, merge, validate, and set env vars.
 *
 * @param {object} options - Commander options object
 * @param {object} [extraOverrides] - Additional CLI overrides
 * @returns {object} Merged and validated config
 */
export function loadAndMergeConfig(options, extraOverrides = {}) {
  let fileConfig = {}
  if (existsSync(options.config)) {
    try {
      fileConfig = JSON.parse(readFileSync(options.config, 'utf-8'))
    } catch (err) {
      if (err instanceof SyntaxError) {
        console.error(`❌ Config file contains invalid JSON: ${options.config}`)
        console.error(`   ${err.message}`)
        console.error(`   Fix the file or delete it and run 'chroxy init' to recreate.`)
        process.exit(1)
      }
      throw err
    }
  } else if (options.config !== configFile()) {
    console.error(`❌ Config file not found: ${options.config}`)
    process.exit(1)
  } else {
    console.error('❌ No config found. Run \'chroxy init\' first.')
    process.exit(1)
  }

  validateConfig(fileConfig, options.verbose)

  const cliOverrides = { ...extraOverrides }
  if (options.host !== undefined) cliOverrides.host = options.host
  if (options.cwd !== undefined) cliOverrides.cwd = options.cwd
  if (options.model !== undefined) cliOverrides.model = options.model
  if (options.allowedTools !== undefined) {
    cliOverrides.allowedTools = options.allowedTools.split(',').map((t) => t.trim())
  }
  if (options.maxRestarts !== undefined) {
    cliOverrides.maxRestarts = parseInt(options.maxRestarts, 10)
  }
  if (options.tunnel !== undefined) cliOverrides.tunnel = options.tunnel
  if (options.tunnelName !== undefined) cliOverrides.tunnelName = options.tunnelName
  if (options.tunnelHostname !== undefined) cliOverrides.tunnelHostname = options.tunnelHostname
  if (options.legacyCli) cliOverrides.legacyCli = true
  if (options.provider !== undefined) cliOverrides.provider = options.provider
  if (options.logFormat !== undefined) cliOverrides.logFormat = options.logFormat
  // #5144: the `environments` key is an object whose sub-blocks (k8s, rancher,
  // workspace) normally live in the config file. mergeConfig replaces a whole
  // top-level key on CLI override, so a naive `cliOverrides.environments =
  // { enabled: true }` would WIPE a file-configured k8s/rancher block. Layer
  // the CLI-supplied environment sub-fields over a shallow copy of the file's
  // block instead, so `--environments` / `--environment-backend` compose with
  // file config rather than clobbering it.
  const fileEnv = (fileConfig.environments && typeof fileConfig.environments === 'object' && !Array.isArray(fileConfig.environments))
    ? fileConfig.environments
    : {}
  let envOverride = null
  if (options.environments) {
    envOverride = { ...fileEnv, enabled: true }
  }
  if (options.environmentBackend !== undefined) {
    envOverride = { ...(envOverride || fileEnv), backend: options.environmentBackend }
  }
  if (envOverride) cliOverrides.environments = envOverride
  // #4209 / #4246: only forward when the flag was explicitly passed.
  // Commander sets the property to `true` when present and leaves it
  // `undefined` when absent, so we never write a coerced `false` that
  // would mask a pre-existing `dangerouslySkipPermissions: true` (or
  // legacy `skipPermissions: true`) in the on-disk config file.
  //
  // #4246 — forward as the canonical `dangerouslySkipPermissions`
  // key. The legacy `skipPermissions` key is still read by
  // `resolveSkipPermissions()` for backwards compatibility with
  // existing config.json files.
  if (options.dangerouslySkipPermissions) cliOverrides.dangerouslySkipPermissions = true

  const defaults = SERVER_CONFIG_DEFAULTS

  const config = mergeConfig({
    fileConfig,
    configFilePath: options.config,
    cliOverrides,
    defaults,
    verbose: options.verbose,
  })

  const validation = validateConfig(config, options.verbose)
  if (!validation.valid) {
    // Fatality comes from the single policy in config.js (isFatalConfigWarning),
    // not an inlined string match here — see audit P1-9.
    const typeErrors = validation.warnings.filter(isFatalConfigWarning)
    if (typeErrors.length > 0) {
      console.error('❌ Configuration has type errors:')
      for (const err of typeErrors) {
        console.error(`   ${err}`)
      }
      console.error('   Fix your config file or CLI flags and try again.')
      process.exit(1)
    }
  }

  if (config.apiToken) process.env.API_TOKEN = config.apiToken
  if (config.port) process.env.PORT = String(config.port)

  return config
}
